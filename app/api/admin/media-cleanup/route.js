// Media cleanup (Josh 12/7/2026, mockup approved).
// GET  → { due: [...], history: [...], waiting }  projects 90+ days past their event
// POST { action: 'approve' | 'postpone' | 'keep', clientId }
//   approve  → deletes the client's UPLOADS (photos, videos, crops) from R2 and
//              the portal. Rough cuts, finals, account and character build stay.
//   postpone → asks again in 30 days.   keep → never asks about this client again.
import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabaseAdmin';
import { requireAdmin } from '@/lib/adminAuth';
import { deleteFiles } from '@/lib/r2';
import { cleanupState, todayPT, addDays } from '@/lib/mediaCleanup';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(request) {
  const auth = await requireAdmin(request);
  if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status });
  try {
    const s = await cleanupState(createServiceClient());
    return NextResponse.json({ ...s, waiting: s.due.length });
  } catch (e) {
    return NextResponse.json({ error: `Could not load media cleanup: ${e.message}` }, { status: 500 });
  }
}

export async function POST(request) {
  const auth = await requireAdmin(request);
  if (auth.error) return NextResponse.json({ error: auth.error }, { status: auth.status });
  let body; try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }); }
  const { action, clientId } = body || {};
  if (!clientId || !['approve', 'postpone', 'keep'].includes(action)) return NextResponse.json({ error: 'Missing action or clientId' }, { status: 400 });

  const db = createServiceClient();
  const who = auth.user?.email || 'admin';
  const now = new Date().toISOString();

  // Only act on a client that is actually due (guards against a stale page).
  let s; try { s = await cleanupState(db); } catch (e) { return NextResponse.json({ error: e.message }, { status: 500 }); }
  const item = s.due.find((d) => d.clientId === clientId);
  if (!item) return NextResponse.json({ error: 'That project is not waiting for cleanup any more — reload the page.' }, { status: 409 });

  if (action === 'postpone' || action === 'keep') {
    const row = action === 'postpone'
      ? { client_id: clientId, status: 'postponed', ask_after: addDays(todayPT(), 30), decided_by: who, decided_at: now }
      : { client_id: clientId, status: 'kept', ask_after: null, decided_by: who, decided_at: now };
    const { error } = await db.from('studio_media_cleanup').upsert(row, { onConflict: 'client_id' });
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true });
  }

  // approve → delete the uploads.
  const media = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from('studio_media')
      .select('id, r2_key, crop_key, size_bytes').eq('client_id', clientId).eq('kind', 'client_upload')
      .range(from, from + 999);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    media.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  const keys = [];
  for (const m of media) { if (m.r2_key) keys.push(m.r2_key); if (m.crop_key) keys.push(m.crop_key); }
  let failed = [];
  try { failed = keys.length ? await deleteFiles(keys) : []; }
  catch (e) { return NextResponse.json({ error: `Storage delete failed, nothing removed from the portal: ${e.message}` }, { status: 502 }); }
  const failedSet = new Set(failed);
  // Remove the portal rows whose files are gone; keep any whose file R2 refused.
  const gone = media.filter((m) => !failedSet.has(m.r2_key) && !(m.crop_key && failedSet.has(m.crop_key)));
  for (let i = 0; i < gone.length; i += 200) {
    const { error } = await db.from('studio_media').delete().in('id', gone.slice(i, i + 200).map((m) => m.id));
    if (error) return NextResponse.json({ error: `Files deleted from storage, but the portal list could not be cleared: ${error.message}` }, { status: 500 });
  }
  const bytes = gone.reduce((n, m) => n + (Number(m.size_bytes) || 0), 0);
  const left = media.length - gone.length;
  const { error: upErr } = await db.from('studio_media_cleanup').upsert({
    client_id: clientId, status: left ? 'pending' : 'deleted', ask_after: null,
    decided_by: who, decided_at: now, files_deleted: gone.length, bytes_deleted: bytes,
  }, { onConflict: 'client_id' });
  if (upErr) return NextResponse.json({ error: upErr.message }, { status: 500 });
  return NextResponse.json({ ok: true, deleted: gone.length, bytes, left });
}
