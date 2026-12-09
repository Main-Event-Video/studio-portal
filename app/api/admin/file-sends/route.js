// Send files (Josh 12/9/2026, mockup approved).
// GET  ?clientId=  → { sends: [...] } this client's earlier sends, newest first
// POST { clientId, title, note, askPick, sendTo, ccClient, files: [{ key, filename, contentType, size, label }] }
//   → saves the send, emails the client one link to a no-login page (/f/<token>)
//     where every file plays or downloads; with askPick, each has "Choose this one".
import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabaseAdmin';
import { requireAdmin } from '@/lib/adminAuth';
import { sendFilesReady } from '@/lib/email';
import { makeShareToken } from '@/lib/shareLink';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_FILES = 20;

function resolveRecipients(sendToRaw, ccClient, client) {
  const typed = String(sendToRaw || '').split(/[,;]+/).map((s) => s.trim()).filter((s) => /\S+@\S+\.\S+/.test(s));
  if (!typed.length) return '';
  const list = ccClient ? [...typed, client.email] : typed;
  const seen = new Set(); const out = [];
  for (const e of list) { const k = e.toLowerCase(); if (e && !seen.has(k)) { seen.add(k); out.push(e); } }
  return out.join(', ');
}
const linkFor = (id) => {
  const base = process.env.SHARE_BASE_URL || process.env.NEXT_PUBLIC_SITE_URL || 'https://clients.maineventstudio.com';
  return `${base}/f/${makeShareToken(id)}`;
};

export async function GET(request) {
  const auth = await requireAdmin(request);
  if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status });
  const clientId = new URL(request.url).searchParams.get('clientId');
  if (!clientId) return NextResponse.json({ error: 'Missing clientId' }, { status: 400 });
  const db = createServiceClient();
  const { data: sends, error } = await db.from('studio_file_sends')
    .select('id, title, ask_pick, sent_to, created_at, opened_at, picked_item_id, picked_at')
    .eq('client_id', clientId).order('created_at', { ascending: false });
  if (error) return NextResponse.json({ error: /studio_file_sends/.test(error.message) ? 'Send files needs its database table — run sql/022_file_sends.sql.' : error.message }, { status: 500 });
  const ids = (sends || []).map((s) => s.id);
  let items = [];
  if (ids.length) {
    const { data } = await db.from('studio_file_send_items').select('id, send_id, label').in('send_id', ids);
    items = data || [];
  }
  return NextResponse.json({
    sends: (sends || []).map((s) => {
      const mine = items.filter((i) => i.send_id === s.id);
      return { ...s, count: mine.length, pickedLabel: mine.find((i) => i.id === s.picked_item_id)?.label || null, link: linkFor(s.id) };
    }),
  });
}

export async function POST(request) {
  const auth = await requireAdmin(request);
  if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status });
  let body; try { body = await request.json(); } catch { return NextResponse.json({ error: 'Bad request' }, { status: 400 }); }
  const { clientId, files } = body || {};
  const title = String(body?.title || '').trim().slice(0, 120);
  if (!clientId || !Array.isArray(files) || !files.length) return NextResponse.json({ error: 'Missing client or files' }, { status: 400 });
  if (!title) return NextResponse.json({ error: 'Give it a title (e.g. "Music Options").' }, { status: 400 });
  if (files.length > MAX_FILES) return NextResponse.json({ error: `Too many files at once (max ${MAX_FILES}).` }, { status: 400 });

  const db = createServiceClient();
  const { data: client, error: cErr } = await db.from('studio_clients')
    .select('id, display_name, email, portal_token, archived').eq('id', clientId).single();
  if (cErr || !client) return NextResponse.json({ error: 'Client not found' }, { status: 404 });

  const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 4000) : null;
  const askPick = !!body.askPick && files.length > 1;
  const to = resolveRecipients(body.sendTo, body.ccClient, client);

  const { data: send, error: sErr } = await db.from('studio_file_sends')
    .insert({ client_id: client.id, title, note, ask_pick: askPick, sent_to: to || client.email || null })
    .select('id').single();
  if (sErr) return NextResponse.json({ error: /studio_file_sends/.test(sErr.message) ? 'Send files needs its database table — run sql/022_file_sends.sql.' : sErr.message }, { status: 500 });

  const rows = files.filter((f) => f && f.key).map((f, i) => ({
    send_id: send.id, ord: i,
    label: String(f.label || f.filename || `File ${i + 1}`).trim().slice(0, 160) || `File ${i + 1}`,
    filename: f.filename || null, r2_key: f.key, content_type: f.contentType || null,
    size_bytes: Number.isFinite(f.size) ? f.size : null,
  }));
  const { error: iErr } = await db.from('studio_file_send_items').insert(rows);
  if (iErr) {
    await db.from('studio_file_sends').delete().eq('id', send.id);
    return NextResponse.json({ error: `Could not save the files: ${iErr.message}` }, { status: 500 });
  }

  const link = linkFor(send.id);
  try {
    await db.from('studio_messages').insert({ client_id: client.id, subject: `${title} sent (${rows.length} file${rows.length === 1 ? '' : 's'})${to ? ` to ${to}` : ''}`, note });
  } catch { /* log only */ }

  let emailed = false, emailError = null;
  try { await sendFilesReady({ client, title, note: note || '', to, link, count: rows.length, askPick }); emailed = true; }
  catch (e) { emailError = e?.message || 'Email failed'; }
  return NextResponse.json({ ok: true, emailed, emailError, count: rows.length, link, sendId: send.id });
}
