'use client';

// SEND FILES (Josh 12/9/2026, mockup approved) — a client-workspace tool beside
// Send a cut. Send ANY files (songs, videos, photos, PDFs, zips) on one no-login
// page. Optional "Ask the client to pick one" adds a Choose button to each file;
// their pick is emailed to info@ and shows in "Previously sent".
// Files upload straight to R2 with a presigned PUT, so big WAVs/videos are fine.

import { useCallback, useEffect, useRef, useState } from 'react';

const BLUE = '#3d7bff', OK = '#37d99a', GOLD = '#ffc93d';
const TYPE_BY_EXT = { wav: 'audio/wav', mp3: 'audio/mpeg', m4a: 'audio/mp4', aif: 'audio/aiff', aiff: 'audio/aiff', flac: 'audio/flac', mp4: 'video/mp4', mov: 'video/quicktime', pdf: 'application/pdf', zip: 'application/zip', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png' };
const typeOf = (f) => f.type || TYPE_BY_EXT[(f.name.split('.').pop() || '').toLowerCase()] || 'application/octet-stream';
const icon = (t) => (t.startsWith('audio') ? '♪' : t.startsWith('video') ? '▶' : t.startsWith('image') ? '▣' : '▤');
const mb = (b) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : `${Math.max(0.1, b / 1048576).toFixed(1)} MB`);
const day = (iso) => { try { return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }); } catch { return ''; } };
const baseName = (n) => n.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim();

function putWithProgress(url, file, type, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('Content-Type', type);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100)); };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`Upload failed (${xhr.status})`)));
    xhr.onerror = () => reject(new Error('Upload failed (network)'));
    xhr.send(file);
  });
}

export default function SendFiles({ api, client }) {
  const [title, setTitle] = useState('');
  const [items, setItems] = useState([]); // { file, label }
  const [askPick, setAskPick] = useState(false);
  const [sendTo, setSendTo] = useState('');
  const [ccClient, setCcClient] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [drag, setDrag] = useState(false);
  const [sent, setSent] = useState(null);
  const fileRef = useRef(null);

  const load = useCallback(async () => {
    try { const j = await api(`/api/admin/file-sends?clientId=${client.id}`); setSent(j.sends || []); }
    catch (e) { setSent([]); setErr(e.message); }
  }, [api, client.id]);
  useEffect(() => { load(); }, [load]);

  const add = (list) => setItems((prev) => [...prev, ...[...list].map((file) => ({ file, label: baseName(file.name) }))]);

  async function send(e) {
    e.preventDefault(); setErr(''); setMsg('');
    if (!title.trim()) return setErr('Give it a title, e.g. "Music Options".');
    if (!items.length) return setErr('Add at least one file.');
    setBusy(true);
    try {
      const uploaded = [];
      for (let i = 0; i < items.length; i++) {
        const { file, label } = items[i];
        const type = typeOf(file);
        setMsg(`Uploading ${i + 1} of ${items.length}: ${file.name} (0%)`);
        const { url, key } = await api('/api/admin/upload-url', { method: 'POST', body: JSON.stringify({ clientId: client.id, contentType: type }) });
        await putWithProgress(url, file, type, (p) => setMsg(`Uploading ${i + 1} of ${items.length}: ${file.name} (${p}%)`));
        uploaded.push({ key, filename: file.name, contentType: type, size: file.size, label });
      }
      setMsg('Sending…');
      const r = await api('/api/admin/file-sends', { method: 'POST', body: JSON.stringify({ clientId: client.id, title, note, askPick, sendTo, ccClient, files: uploaded }) });
      setMsg(r.emailed ? `✓ Sent: ${r.count} file${r.count === 1 ? '' : 's'}. The client has an email with the link.` : `Saved, but the email did not send${r.emailError ? ` (${r.emailError})` : ''}. Link: ${r.link}`);
      setItems([]); setTitle(''); setNote(''); setAskPick(false); setSendTo(''); setCcClient(false);
      await load();
    } catch (e2) { setErr(e2.message || 'Something went wrong.'); setMsg(''); }
    finally { setBusy(false); }
  }

  return (
    <form onSubmit={send} style={{ marginTop: 12, maxWidth: 720 }}>
      <label htmlFor="sf_title">Title (shows on the client's page and in the email subject)</label>
      <input id="sf_title" type="text" value={title} onChange={(e) => setTitle(e.target.value)} placeholder='e.g. Music Options' />

      <label>Files: any kind (songs, videos, photos, PDFs, zips)</label>
      <div role="button" tabIndex={0}
        onClick={() => fileRef.current?.click()}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') fileRef.current?.click(); }}
        onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
        onDragLeave={(e) => { e.preventDefault(); setDrag(false); }}
        onDrop={(e) => { e.preventDefault(); setDrag(false); if (e.dataTransfer.files?.length) add(e.dataTransfer.files); }}
        style={{ border: `2px dashed ${drag ? BLUE : 'var(--line)'}`, borderRadius: 10, padding: '16px', textAlign: 'center', cursor: 'pointer', color: 'var(--muted)', fontSize: 14, background: drag ? 'rgba(61,123,255,0.06)' : 'transparent' }}>
        {items.length ? <span style={{ color: 'var(--text)' }}>{items.length} file{items.length === 1 ? '' : 's'}. Click or drop to add more</span> : <>Drag &amp; drop files here, or <span style={{ color: 'var(--text)', textDecoration: 'underline' }}>click to choose</span></>}
      </div>
      <input ref={fileRef} type="file" multiple style={{ display: 'none' }} onChange={(e) => { if (e.target.files?.length) add(e.target.files); e.target.value = ''; }} />
      {items.map((it, i) => (
        <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 8, background: 'var(--panel2, #1e242c)', border: '1px solid var(--line)', borderRadius: 8, padding: '6px 10px', marginTop: 6 }}>
          <span aria-hidden="true" style={{ width: 24, textAlign: 'center' }}>{icon(typeOf(it.file))}</span>
          <input type="text" value={it.label} onChange={(e) => setItems((p) => p.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} style={{ flex: 1, margin: 0 }} title="What the client sees" />
          <span style={{ color: 'var(--muted)', fontSize: 11.5, whiteSpace: 'nowrap' }}>{mb(it.file.size)}</span>
          <button type="button" onClick={() => setItems((p) => p.filter((_, j) => j !== i))} style={{ background: 'transparent', border: 0, color: 'var(--muted)', cursor: 'pointer', fontSize: 16 }} title="Remove">×</button>
        </div>
      ))}
      {items.length > 0 && <p style={{ color: 'var(--muted)', fontSize: 11.5, marginTop: 6 }}>Each label is what the client sees. Edit it to say what the file is.</p>}

      <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', background: 'rgba(61,123,255,0.07)', border: '1px solid rgba(61,123,255,0.3)', borderRadius: 10, padding: '10px 12px', marginTop: 12, cursor: 'pointer' }}>
        <input type="checkbox" checked={askPick} onChange={(e) => setAskPick(e.target.checked)} style={{ marginTop: 3 }} />
        <span><b>Ask the client to pick one</b><br /><span style={{ color: 'var(--muted)', fontSize: 12 }}>Adds a "Choose this one" button to each file. Their pick is emailed to info@ and shows below. Needs 2 or more files.</span></span>
      </label>

      <label htmlFor="sf_to">Send to</label>
      <input id="sf_to" type="text" value={sendTo} onChange={(e) => setSendTo(e.target.value)} placeholder="Blank = the client · or name@email.com, another@email.com" />
      {sendTo.trim() && (
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, margin: '2px 0 8px' }}>
          <input type="checkbox" checked={ccClient} onChange={(e) => setCcClient(e.target.checked)} /> Also send to the client
        </label>
      )}

      <label htmlFor="sf_note">Note to the client (shown on the page and in the email)</label>
      <textarea id="sf_note" value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Here are 4 song options for the entrance. Tap Choose this one on your favorite!" />

      <button type="submit" className="btn-primary" disabled={busy} style={{ marginTop: 12 }}>{busy ? 'Working…' : 'Send to client'}</button>
      {msg && <p style={{ color: msg.startsWith('✓') ? OK : 'var(--muted)', fontSize: 13, marginTop: 8, wordBreak: 'break-all' }}>{msg}</p>}
      {err && <p className="msg-error">{err}</p>}

      {sent && sent.length > 0 && (
        <div style={{ marginTop: 18 }}>
          <span className="field-label">Previously sent</span>
          <div style={{ border: '1px solid var(--line)', borderRadius: 9, overflow: 'hidden', marginTop: 6 }}>
            {sent.map((s) => {
              const tag = s.ask_pick ? (s.picked_item_id ? ['PICKED', OK] : ['WAITING FOR PICK', GOLD]) : ['SENT', '#7fb0ff'];
              return (
                <div key={s.id} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '8px 11px', fontSize: 13, borderTop: '1px solid var(--line)', flexWrap: 'wrap' }}>
                  <span style={{ fontWeight: 700, fontSize: 10.5, color: tag[1], border: `1px solid ${tag[1]}`, borderRadius: 20, padding: '1px 8px' }}>{tag[0]}</span>
                  <b>{s.title}</b>
                  <span style={{ color: 'var(--muted)' }}>· {s.count} file{s.count === 1 ? '' : 's'} · {day(s.created_at)}{s.pickedLabel ? ` · picked "${s.pickedLabel}"` : ''}</span>
                  <span style={{ marginLeft: 'auto', display: 'flex', gap: 10, alignItems: 'center' }}>
                    {s.opened_at && <span style={{ color: 'var(--muted)', fontSize: 12 }}>opened ✓</span>}
                    <a href={`${s.link}${s.link.includes('?') ? '&' : '?'}studio=1`} target="_blank" rel="noopener" className="linklike" style={{ fontSize: 12 }}>View page</a>
                    <button type="button" className="linklike" style={{ fontSize: 12 }} onClick={() => { navigator.clipboard?.writeText(s.link); setMsg('✓ Link copied.'); }}>Copy link</button>
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </form>
  );
}
