// Daily media-cleanup check (Josh 12/7/2026). Vercel Cron calls this once a day
// (vercel.json). It only EMAILS info@ about projects that newly reached 90 days
// after their event; it never deletes. Approval happens in the admin panel.
// If CRON_SECRET is set in Vercel, Vercel sends it and we require it.
import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabaseAdmin';
import { cleanupState } from '@/lib/mediaCleanup';
import { sendMediaCleanupNotice } from '@/lib/email';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request) {
  const secret = process.env.CRON_SECRET;
  const authz = request.headers.get('authorization') || '';
  const ua = request.headers.get('user-agent') || '';
  if (secret ? authz !== `Bearer ${secret}` : !/vercel-cron/i.test(ua)) {
    return NextResponse.json({ error: 'Not authorized' }, { status: 401 });
  }
  const db = createServiceClient();
  let s; try { s = await cleanupState(db); } catch (e) { return NextResponse.json({ error: e.message }, { status: 500 }); }
  // New = never emailed, or a postponed one whose 30 days are up.
  const fresh = s.due.filter((d) => !d.notifiedAt || (d.status === 'postponed' && d.askAfter && d.notifiedAt.slice(0, 10) < d.askAfter));
  if (!fresh.length) return NextResponse.json({ ok: true, due: s.due.length, emailed: 0 });
  const sent = await sendMediaCleanupNotice({ items: fresh });
  if (sent) {
    const now = new Date().toISOString();
    for (const d of fresh) {
      await db.from('studio_media_cleanup').upsert({ client_id: d.clientId, status: 'pending', notified_at: now, ask_after: null }, { onConflict: 'client_id' });
    }
  }
  return NextResponse.json({ ok: true, due: s.due.length, emailed: sent ? fresh.length : 0 });
}
