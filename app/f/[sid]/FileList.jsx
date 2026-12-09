'use client';
// Send files page body: players + Download, and "Choose this one" when asked.
import { useState } from 'react';

const PINK = '#ff2e93', OK = '#37d99a';

export default function FileList({ token, files, askPick, initialPick }) {
  const [picked, setPicked] = useState(initialPick);
  const [busy, setBusy] = useState(null);
  const [err, setErr] = useState('');

  async function choose(id) {
    setBusy(id); setErr('');
    try {
      const r = await fetch('/api/site/file-pick', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token, itemId: id }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'Could not save your choice');
      setPicked(id);
    } catch (e) { setErr(e.message); }
    finally { setBusy(null); }
  }

  return (
    <div>
      {askPick && (
        <p style={{ textAlign: 'center', color: picked ? OK : 'var(--muted)', fontSize: 14, margin: '0 0 16px', fontWeight: picked ? 700 : 400 }}>
          {picked ? `✓ Thanks! You picked "${files.find((f) => f.id === picked)?.label || ''}". You can change it anytime.` : 'Tap "Choose this one" on your favorite.'}
        </p>
      )}
      {err && <p className="msg-error" style={{ textAlign: 'center' }}>{err}</p>}
      {files.map((f) => {
        const isPick = picked === f.id;
        return (
          <div key={f.id} style={{ marginBottom: 18, padding: 14, borderRadius: 12, border: `1px solid ${isPick ? OK : 'var(--line)'}`, boxShadow: isPick ? `0 0 0 1px ${OK}` : 'none', background: 'rgba(255,255,255,0.02)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '0 0 10px' }}>
              <p style={{ flex: 1, color: 'var(--text)', fontSize: 15, fontWeight: 700, margin: 0, wordBreak: 'break-word' }}>{f.label}</p>
              {isPick && <span style={{ color: OK, fontWeight: 700, fontSize: 13 }}>✓ Your pick</span>}
            </div>
            {f.type === 'audio' && <audio src={f.viewUrl} controls preload="none" style={{ width: '100%', display: 'block' }} />}
            {f.type === 'video' && <video src={f.viewUrl} controls playsInline preload="metadata" style={{ width: '100%', maxHeight: '70vh', borderRadius: 10, background: '#000', display: 'block' }} />}
            {f.type === 'image' && <img src={f.viewUrl} alt={f.label} style={{ width: '100%', borderRadius: 10, display: 'block' }} />}
            {f.type === 'doc' && <p style={{ color: 'var(--muted)', fontSize: 13, margin: 0 }}>{f.filename || 'File'}</p>}
            <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
              {askPick && (
                <button type="button" disabled={!!busy} onClick={() => choose(f.id)}
                  style={{ background: isPick ? OK : PINK, color: isPick ? '#06150f' : '#fff', border: 0, borderRadius: 999, padding: '9px 18px', fontWeight: 700, fontSize: 14, cursor: 'pointer' }}>
                  {busy === f.id ? 'Saving…' : isPick ? 'Chosen ✓' : 'Choose this one'}
                </button>
              )}
              <a href={f.downloadUrl} style={{ border: '1px solid var(--line)', color: 'var(--text)', borderRadius: 999, padding: '9px 18px', fontSize: 14, textDecoration: 'none' }}>⤓ Download</a>
            </div>
          </div>
        );
      })}
    </div>
  );
}
