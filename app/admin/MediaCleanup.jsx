'use client';

// MEDIA CLEANUP (Josh 12/7/2026, mockup approved) — under the "Media cleanup"
// pill. Projects 90+ days past their event date that still hold client uploads.
// Nothing is deleted until an admin clicks Approve delete and confirms.
// Deleted: the client's photos, videos and crops. Kept: rough cuts, finals,
// the account and the character build. Postpone = ask again in 30 days.
// Keep = never ask about that client again.

import { useCallback, useEffect, useState } from 'react';

const OK = '#37d99a', RED = '#ff2e4c';
const btn = (c = 'var(--line)', fg = 'var(--text)') => ({ background: 'transparent', border: `1px solid ${c}`, color: fg, borderRadius: 8, padding: '6px 11px', fontSize: 12, fontWeight: 600, cursor: 'pointer' });
const kicker = { fontSize: 11, letterSpacing: '.16em', textTransform: 'uppercase', color: 'var(--muted)', margin: '20px 0 8px' };
const th = { textAlign: 'left', fontSize: 11, letterSpacing: '.08em', textTransform: 'uppercase', color: 'var(--muted)', fontWeight: 600, padding: '8px 10px', borderBottom: '1px solid var(--line)' };
const td = { padding: '10px', borderBottom: '1px solid var(--line)', verticalAlign: 'middle' };
const size = (b) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : `${Math.max(1, Math.round((b || 0) / 1048576))} MB`);
const day = (ymd) => { try { return new Date(`${String(ymd).slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }); } catch { return ymd || ''; } };

export default function MediaCleanup({ api, onCount }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(null); // clientId being worked on

  const load = useCallback(async () => {
    try { const j = await api('/api/admin/media-cleanup'); setData(j); setErr(''); onCount?.(j.waiting || 0); }
    catch (e) { setErr(e.message); }
  }, [api, onCount]);
  useEffect(() => { load(); }, [load]);

  async function act(d, action) {
    if (action === 'approve' && !window.confirm(
      `Delete ${d.name}'s uploads?\n\n${d.files} files · ${size(d.bytes)}\n\n• Photos, videos and crops the client uploaded\n• Rough cuts and finished videos are kept\n\nThis can't be undone.`)) return;
    setBusy(d.clientId); setErr(''); setMsg('');
    try {
      const j = await api('/api/admin/media-cleanup', { method: 'POST', body: JSON.stringify({ action, clientId: d.clientId }) });
      if (action === 'approve') setMsg(j.left ? `Deleted ${j.deleted} files for ${d.name}; ${j.left} could not be deleted and are still listed.` : `✓ Deleted ${j.deleted} files (${size(j.bytes)}) for ${d.name}.`);
      await load();
    } catch (e) { setErr(e.message); }
    finally { setBusy(null); }
  }

  const due = data?.due || [];
  const hist = data?.history || [];
  return (
    <div style={{ marginTop: 14 }}>
      <p style={{ color: 'var(--muted)', fontSize: 13, margin: '0 0 10px' }}>
        Projects 90 days past their event date. Nothing is deleted until you click <b>Approve delete</b>. Rough cuts and finished videos are always kept.
      </p>
      {err && <p className="msg-error">{err}</p>}
      {msg && <p style={{ color: OK, fontSize: 13, margin: '0 0 10px' }}>{msg}</p>}
      {!data && !err && <p style={{ color: 'var(--muted)' }}>Loading…</p>}
      {data && !due.length && <p style={{ color: 'var(--muted)', fontSize: 13 }}>Nothing waiting. The portal checks every morning and emails info@ when a project reaches 90 days.</p>}
      {due.length > 0 && (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13.5 }}>
            <thead><tr><th style={th}>Client</th><th style={th}>Event date</th><th style={th}>Days since</th><th style={th}>Uploads</th><th style={th}>Size</th><th style={th}></th></tr></thead>
            <tbody>
              {due.map((d) => (
                <tr key={d.clientId}>
                  <td style={td}><b>{d.name}</b>{d.status === 'postponed' ? <span style={{ color: 'var(--muted)', fontSize: 11.5 }}> · postponed earlier</span> : null}</td>
                  <td style={td}>{day(d.eventDate)}</td>
                  <td style={td}>{d.daysSince}</td>
                  <td style={td}>{d.files}</td>
                  <td style={td}>{size(d.bytes)}</td>
                  <td style={{ ...td, textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <button type="button" style={btn()} disabled={!!busy} onClick={() => act(d, 'postpone')}>Postpone 30 days</button>{' '}
                    <button type="button" style={btn()} disabled={!!busy} onClick={() => act(d, 'keep')}>Keep</button>{' '}
                    <button type="button" style={btn(RED, RED)} disabled={!!busy} onClick={() => act(d, 'approve')}>{busy === d.clientId ? 'Working…' : 'Approve delete'}</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {hist.length > 0 && (<>
        <div style={kicker}>Decided</div>
        <ul style={{ margin: 0, paddingLeft: 18, color: 'var(--muted)', fontSize: 13, lineHeight: 1.7 }}>
          {hist.map((h) => (
            <li key={h.clientId}>
              <b style={{ color: 'var(--text)' }}>{h.name || 'Deleted client'}</b>{' — '}
              {h.status === 'deleted' && `deleted ${h.files ?? ''} files (${size(h.bytes)})`}
              {h.status === 'kept' && 'kept: won’t ask again'}
              {h.status === 'postponed' && `postponed: asks again ${day(h.askAfter)}`}
              {h.decidedAt ? ` · ${day(h.decidedAt)}` : ''}{h.decidedBy ? ` · ${h.decidedBy}` : ''}
            </li>
          ))}
        </ul>
      </>)}
    </div>
  );
}
