// Media cleanup (Josh 12/7/2026): which clients are 90+ days past their event
// date and still have uploads, and what has already been decided about them.
// Used by the admin panel (GET /api/admin/media-cleanup) and the daily email
// (/api/cron/media-cleanup). Never deletes anything itself.
export const CLEANUP_DAYS = 90;

function todayPT() {
  // Event dates are calendar days; judge "today" in California.
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }); // YYYY-MM-DD
}
function addDays(ymd, n) {
  const d = new Date(`${ymd}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function daysBetween(a, b) {
  return Math.round((new Date(`${b}T12:00:00Z`) - new Date(`${a}T12:00:00Z`)) / 86400000);
}

// → { today, due: [...], history: [...] }
export async function cleanupState(db) {
  const today = todayPT();
  const cutoff = addDays(today, -CLEANUP_DAYS); // event_date <= cutoff  ⇔  90+ days ago
  const { data: clients, error: cErr } = await db.from('studio_clients')
    .select('id, display_name, last_name, event_date, event_type')
    .not('event_date', 'is', null)
    .lte('event_date', cutoff);
  if (cErr) throw new Error(cErr.message);
  const { data: rows, error: rErr } = await db.from('studio_media_cleanup').select('*');
  if (rErr) throw new Error(rErr.message);
  const byClient = new Map((rows || []).map((r) => [r.client_id, r]));

  const ids = (clients || []).map((c) => c.id);
  const counts = new Map();
  if (ids.length) {
    // Page through in case a client has thousands of files.
    for (let from = 0; ; from += 1000) {
      const { data: media, error: mErr } = await db.from('studio_media')
        .select('client_id, size_bytes').eq('kind', 'client_upload').in('client_id', ids)
        .range(from, from + 999);
      if (mErr) throw new Error(mErr.message);
      for (const m of media || []) {
        const c = counts.get(m.client_id) || { files: 0, bytes: 0 };
        c.files += 1; c.bytes += Number(m.size_bytes) || 0;
        counts.set(m.client_id, c);
      }
      if (!media || media.length < 1000) break;
    }
  }

  const due = [];
  for (const c of clients || []) {
    const r = byClient.get(c.id);
    const n = counts.get(c.id) || { files: 0, bytes: 0 };
    if (!n.files) continue;                                   // nothing left to delete
    if (r && (r.status === 'kept' || r.status === 'deleted')) continue;
    if (r && r.status === 'postponed' && r.ask_after && r.ask_after > today) continue;
    due.push({
      clientId: c.id, name: c.display_name, lastName: c.last_name, eventDate: c.event_date,
      eventType: c.event_type, daysSince: daysBetween(c.event_date, today),
      files: n.files, bytes: n.bytes, notifiedAt: r?.notified_at || null,
      status: r?.status || null, askAfter: r?.ask_after || null,
    });
  }
  due.sort((a, b) => (a.eventDate < b.eventDate ? -1 : 1));

  const names = new Map((clients || []).map((c) => [c.id, c.display_name]));
  const history = (rows || []).filter((r) => r.status !== 'pending' && !(r.status === 'postponed' && due.some((d) => d.clientId === r.client_id)))
    .map((r) => ({ clientId: r.client_id, name: names.get(r.client_id) || null, status: r.status, askAfter: r.ask_after,
      decidedBy: r.decided_by, decidedAt: r.decided_at, files: r.files_deleted, bytes: r.bytes_deleted }))
    .sort((a, b) => String(b.decidedAt || '').localeCompare(String(a.decidedAt || '')));
  return { today, due, history };
}

export { todayPT, addDays };
