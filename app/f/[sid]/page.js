// Send files — the client's no-login page (Josh 12/9/2026, mockup approved).
// The HMAC token resolves to one studio_file_sends row. Every file gets a
// player (audio/video/image) or a document row, plus Download. When the send
// asks for a pick, each file has "Choose this one" (see PickButtons).
import Image from 'next/image';
import { headers } from 'next/headers';
import { verifyShareToken } from '@/lib/shareLink';
import { createServiceClient } from '@/lib/supabaseAdmin';
import { getViewUrl, getDownloadUrl } from '@/lib/r2';
import { sendCutOpenedNotice } from '@/lib/email';
import FileList from './FileList';

export const dynamic = 'force-dynamic';

const BOT_RE = /(bot|crawl|spider|slurp|facebookexternalhit|slackbot|twitterbot|whatsapp|telegrambot|discordbot|linkedinbot|embedly|redditbot|applebot|bingbot|googlebot|duckduckbot|yandexbot|mediapartners|proofpoint|mimecast|barracuda|skypeuripreview|preview|curl|wget|python|axios|node-fetch|go-http|headless|phantom|puppeteer|pingdom|uptimerobot|monitor|scanner)/i;

export async function generateMetadata() {
  const base = process.env.NEXT_PUBLIC_SITE_URL || 'https://clients.maineventstudio.com';
  const title = 'Files from Main Event Studio';
  const image = `${base}/og-share.png`;
  return {
    title, description: title,
    openGraph: { title, description: title, siteName: 'Main Event Studio', type: 'website', images: [{ url: image, width: 1200, height: 630 }] },
    twitter: { card: 'summary_large_image', title, description: title, images: [image] },
  };
}

export default async function FilesPage({ params, searchParams }) {
  const token = params?.sid;
  const sendId = verifyShareToken(token);
  const db = createServiceClient();
  let send = null, items = [];
  if (sendId) {
    const { data } = await db.from('studio_file_sends').select('id, client_id, title, note, ask_pick, opened_at, picked_item_id').eq('id', sendId).single();
    send = data || null;
    if (send) {
      const { data: it } = await db.from('studio_file_send_items').select('id, label, filename, r2_key, content_type').eq('send_id', send.id).order('ord');
      items = (it || []).filter((m) => m.r2_key);
    }
  }

  // First-open notice to info@ (bot-filtered, not for the studio's own copy).
  if (send && !send.opened_at && searchParams?.studio !== '1') {
    try {
      const ua = headers().get('user-agent') || '';
      if (ua && !BOT_RE.test(ua)) {
        const { data: upd } = await db.from('studio_file_sends').update({ opened_at: new Date().toISOString() }).eq('id', send.id).is('opened_at', null).select('id');
        if (upd && upd.length) {
          const { data: c } = await db.from('studio_clients').select('display_name').eq('id', send.client_id).single();
          await sendCutOpenedNotice({ filename: send.title, kind: 'files', clientName: c?.display_name || '' });
        }
      }
    } catch { /* never block the page */ }
  }

  const files = await Promise.all(items.map(async (m) => {
    const t = m.content_type || '';
    return {
      id: m.id, label: m.label, filename: m.filename,
      type: t.startsWith('audio') ? 'audio' : t.startsWith('video') ? 'video' : t.startsWith('image') ? 'image' : 'doc',
      viewUrl: await getViewUrl(m.r2_key, 43200),
      downloadUrl: await getDownloadUrl(m.r2_key, m.filename || m.label || 'main-event-studio', 43200),
    };
  }));

  return (
    <main className="wrap" style={{ maxWidth: 760, margin: '0 auto', padding: '28px 18px 48px' }}>
      <div style={{ textAlign: 'center', marginBottom: 12 }}>
        <Image src="/logo.png" alt="Main Event Studio" width={220} height={148} priority />
      </div>
      {!send || !files.length ? (
        <div style={{ textAlign: 'center' }}>
          <h1 className="neon neon-blue" style={{ fontSize: 24, margin: '6px 0 8px' }}>Link not available</h1>
          <p style={{ color: 'var(--muted)' }}>This link is invalid or the files are no longer available.</p>
        </div>
      ) : (
        <>
          <p className="eyebrow" style={{ textAlign: 'center' }}>Shared with you</p>
          <h1 className="neon neon-blue" style={{ textAlign: 'center', fontSize: 24, margin: '4px 0 10px' }}>{send.title}</h1>
          {send.note && <p style={{ color: 'var(--text)', fontSize: 15, lineHeight: 1.6, textAlign: 'center', margin: '0 auto 22px', maxWidth: 600, whiteSpace: 'pre-wrap' }}>{send.note}</p>}
          <FileList token={token} files={files} askPick={!!send.ask_pick} initialPick={send.picked_item_id || null} />
          <p style={{ textAlign: 'center', color: 'var(--muted)', fontSize: 13, marginTop: 8 }}>
            Shared via <a href="https://www.maineventstudio.com" style={{ color: 'var(--blue, #3d7bff)', textDecoration: 'none' }}>Main Event Studio</a>
          </p>
        </>
      )}
    </main>
  );
}
