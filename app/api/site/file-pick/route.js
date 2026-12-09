// Send files: the client taps "Choose this one" (Josh 12/9/2026).
// POST { token, itemId } → records the pick and emails info@. No login: the
// HMAC token in the page link is the permission, and the item must belong to it.
import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabaseAdmin';
import { verifyShareToken } from '@/lib/shareLink';
import { sendFilePickNotice } from '@/lib/email';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request) {
  let body; try { body = await request.json(); } catch { return NextResponse.json({ error: 'Bad request' }, { status: 400 }); }
  const sendId = verifyShareToken(body?.token);
  if (!sendId || !body?.itemId) return NextResponse.json({ error: 'Link not valid' }, { status: 400 });
  const db = createServiceClient();
  const { data: send } = await db.from('studio_file_sends').select('id, client_id, title, ask_pick, picked_item_id').eq('id', sendId).single();
  if (!send || !send.ask_pick) return NextResponse.json({ error: 'Link not valid' }, { status: 400 });
  const { data: item } = await db.from('studio_file_send_items').select('id, label').eq('id', body.itemId).eq('send_id', send.id).single();
  if (!item) return NextResponse.json({ error: 'That file is not part of this link' }, { status: 400 });
  if (send.picked_item_id === item.id) return NextResponse.json({ ok: true, pickedId: item.id });
  const { error } = await db.from('studio_file_sends').update({ picked_item_id: item.id, picked_at: new Date().toISOString() }).eq('id', send.id);
  if (error) return NextResponse.json({ error: 'Could not save your choice — please try again.' }, { status: 500 });
  try {
    const { data: c } = await db.from('studio_clients').select('display_name').eq('id', send.client_id).single();
    await sendFilePickNotice({ clientName: c?.display_name || '', title: send.title, label: item.label, changed: !!send.picked_item_id });
  } catch { /* best-effort */ }
  return NextResponse.json({ ok: true, pickedId: item.id });
}
