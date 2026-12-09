'use client';

import { useEffect, useState, useCallback, useRef, Fragment } from 'react';
import Image from 'next/image';
import { createClient } from '@supabase/supabase-js';
import { parsePhotoSpec } from '@/lib/montage';
import { resolveBorder, borderSource, borderIsOn, albumKey, normalizeStyleBorder, NO_BORDER_STYLES, BORDER_MIN, BORDER_MAX, BORDER_DEFAULT } from '@/lib/photoBorder';
import { DUO_PALETTES, DUO_TREATMENTS } from '@/lib/montage';
import { buildTimeline } from '@/lib/timelineOrder';
import StillsPanel from './StillsPanel';
import NeonControls from './NeonControls';
import CropEditor from './CropEditor';
import SiteAnalytics from './SiteAnalytics';
import SampleLinks from './SampleLinks';
import Reviews from './Reviews';
import MediaCleanup from './MediaCleanup';
import SendFiles from './SendFiles'; // Josh 12/9/2026: send any files to a client
import ReviewRequest from './ReviewRequest';

// Clients move unwanted / duplicate files into this folder; only the admin
// actually deletes them ("Empty Trash"). Must match the portal's constant.
const TRASH_FOLDER = 'Trash';

// Read-only intake display: field groups + how each value renders.
const INTAKE_SECTIONS = [
  {
    title: 'Contact & logistics',
    fields: [
      ['first_name', 'First name'],
      ['last_name', 'Last name'],
      ['main_contact_name', 'Main contact (if different)'],
      ['email', 'Email (as they entered)'],
      ['contact_number', 'Contact number'],
      ['contact_number_type', 'Number type'],
      ['event_date', 'Event date (their estimate)'],
      ['venue', 'Venue'],
      ['dj_contact', 'DJ (name & contact)'],
      ['planner_contact', 'Planner (name & contact)'],
      ['preferred_contact_method', 'Preferred contact method'],
      ['preferred_language', 'Preferred language'],
      ['preferred_language_other', 'Language (other)'],
      ['news_signup', 'Newsletter sign-up'],
    ],
  },
  {
    title: 'Event & creative direction',
    fields: [
      ['honoree_names', 'Honoree name(s)'],
      ['age_milestone', 'Age / milestone'],
      ['has_logo', 'Has a logo'],
      ['event_description', 'Event description'],
      ['vibe', 'Vibe'],
      ['color_palette', 'Color palette'],
      ['inspiration_links', 'Inspiration links'],
      ['songs', 'Songs'],
      ['must_include', 'Must include'],
      ['avoid_content', 'Avoid'],
      ['hobbies', 'Hobbies'],
      ['favorite_media', 'Favorite shows / movies / brands'],
      ['favorite_quotes', 'Favorite quotes'],
      ['anything_else', 'Anything else'],
    ],
  },
];

function intakeValue(key, v) {
  if (key === 'vibe') return Array.isArray(v) && v.length ? v.join(', ') : '—';
  if (key === 'news_signup') return v ? 'Yes' : 'No';
  if (key === 'has_logo') return v === true ? 'Yes' : v === false ? 'No' : '—';
  if (v == null || v === '') return '—';
  return String(v);
}

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
);

async function api(path, options = {}) {
  const { data } = await supabase.auth.getSession();
  const token = data?.session?.access_token;
  const res = await fetch(path, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
  // Carried back so the generate summary can say what the engine emitted — see
  // the note on `built` in the montage route.
  return json;
}

// Read a video file's duration in the browser (it's already loaded for upload),
// so the server knows whether to watermark the first 90s only or the whole cut.
async function readVideoDuration(file) {
  return new Promise((resolve) => {
    try {
      const v = document.createElement('video');
      v.preload = 'metadata';
      v.onloadedmetadata = () => {
        const d = v.duration;
        try { URL.revokeObjectURL(v.src); } catch { /* noop */ }
        resolve(Number.isFinite(d) && d > 0 ? d : null);
      };
      v.onerror = () => resolve(null);
      v.src = URL.createObjectURL(file);
    } catch {
      resolve(null);
    }
  });
}

// Branded default note that pre-fills the "note to the client" field for every cut.
// Version-aware and editable — Josh can overwrite it per send.
function brandNote(kind, v) {
  if (kind === 'final') {
    const lbl = v && String(v).trim() && String(v).trim().toUpperCase() !== 'FINAL' ? ` (${String(v).trim()})` : '';
    return `Main Event Studio proudly presents your finished video${lbl}! It's been a pleasure bringing your celebration to the screen. Enjoy! We know the ones you share it with will love it too.  ·  www.maineventstudio.com`;
  }
  const tag = v && String(v).trim() ? ` — presenting ${String(v).trim()}` : '';
  return `Main Event Studio${tag}. Here's your latest cut — take a look and let us know what you think!  ·  www.maineventstudio.com`;
}

// Roster of a client's characters (multi-character, #9).
async function fetchCharacterList(clientId) {
  const { data } = await supabase.auth.getSession();
  const token = data?.session?.access_token;
  const res = await fetch(`/api/admin/character-sheet?list=1&clientId=${clientId}`, {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  if (!res.ok) return [];
  const j = await res.json().catch(() => ({}));
  return Array.isArray(j.characters) ? j.characters : [];
}

// Fetch ONE character's captured shots (with signed view URLs) + saved program,
// for the admin build panel gallery.
async function fetchCharacterDetail(characterId) {
  const { data } = await supabase.auth.getSession();
  const token = data?.session?.access_token;
  const res = await fetch(`/api/admin/character?characterId=${characterId}`, {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

// ONE WRITER AT A TIME for a render's `params`. review / visibility / adjust
// all do a read-modify-write of the same jsonb column on the server, so two in
// flight at once — Save a rename, then click Show Preview (which marks it
// viewed) before the first has landed — lets the second write back the params
// it read BEFORE the rename, and the name is gone. Josh: "it doesn't always
// keep my rename even when I hit save". Every params write from this page goes
// through this chain, so the next one starts only after the last one landed.
let paramsChain = Promise.resolve();
function apiParams(path, options) {
  const run = () => api(path, options);
  const p = paramsChain.then(run, run);
  paramsChain = p.catch(() => {});
  return p;
}

// Save which AI tool this character is being built for.
async function saveCharacterProgram(characterId, program) {
  const { data } = await supabase.auth.getSession();
  const token = data?.session?.access_token;
  const res = await fetch('/api/admin/character', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ characterId, program: program || null }),
  });
  return res.ok;
}

// Download one character's build sheet by character id (optionally stamped for a
// target AI program).
async function downloadCharacterSheetById(characterId, name, regenerate = false, program = '') {
  const { data } = await supabase.auth.getSession();
  const token = data?.session?.access_token;
  const q = `${name ? `&name=${encodeURIComponent(name)}` : ''}${program ? `&program=${encodeURIComponent(program)}` : ''}${regenerate ? '&regenerate=1' : ''}`;
  const res = await fetch(`/api/admin/character-sheet?characterId=${characterId}&download=1${q}`, {
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  if (!res.ok) {
    let msg = 'Failed';
    try { msg = (await res.json()).error || msg; } catch { /* ignore */ }
    return { ok: false, error: msg };
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `character-build-${String(name || 'client').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}.png`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  return { ok: true };
}

// AI tools the studio exports characters for (value + label). Keep in sync with
// PROGRAMS in the API and PROGRAM_INFO in lib/characterSheet.js.
const PROGRAM_OPTS = [
  ['', 'Choose a program…'],
  ['openart', 'OpenArt — Character'],
  ['higgsfield', 'Higgsfield — Soul ID'],
  ['midjourney', 'Midjourney — cref / oref'],
  ['lora', 'LoRA training'],
];

// Admin "Character builds" panel: pick a character (a client may have several),
// see all their captured reference shots like the client's review page, choose
// the target AI program, then export the ready-to-use sheet.
function CharacterSheetPicker({ client, onZoom }) {
  const [chars, setChars] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState('');
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [program, setProgram] = useState('');
  const [savingProg, setSavingProg] = useState(false);
  const [regen, setRegen] = useState(false);
  const [busyExport, setBusyExport] = useState(false);
  const [err, setErr] = useState('');

  // Load the roster; auto-select the first character.
  useEffect(() => {
    let alive = true;
    setLoading(true); setSelectedId(''); setDetail(null);
    fetchCharacterList(client.id).then((list) => {
      if (!alive) return;
      setChars(list);
      setSelectedId(list[0]?.id || '');
      setLoading(false);
    });
    return () => { alive = false; };
  }, [client.id]);

  // Load the selected character's shots + saved program.
  useEffect(() => {
    if (!selectedId) { setDetail(null); return undefined; }
    let alive = true;
    setDetailLoading(true); setErr('');
    fetchCharacterDetail(selectedId).then((d) => {
      if (!alive) return;
      setDetail(d);
      setProgram(d?.program || '');
      setDetailLoading(false);
    });
    return () => { alive = false; };
  }, [selectedId]);

  const selected = chars.find((c) => c.id === selectedId) || null;

  async function changeProgram(p) {
    setProgram(p); setSavingProg(true);
    await saveCharacterProgram(selectedId, p);
    setSavingProg(false);
  }

  async function exportSheet() {
    if (!selectedId) return;
    setBusyExport(true); setErr('');
    const r = await downloadCharacterSheetById(selectedId, selected?.name || detail?.name || '', regen, program);
    setBusyExport(false);
    if (!r.ok) setErr(r.error || 'Failed');
  }

  if (loading) return <p style={{ fontSize: 13, color: 'var(--muted)' }}>Loading…</p>;
  if (!chars.length) return <p style={{ fontSize: 13, color: 'var(--muted)' }}>No character builds yet.</p>;

  const shots = detail?.shots || [];
  const extras = detail?.extras || [];
  const doneCount = detail?.done ?? selected?.done ?? 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* character selector — a client may have several */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {chars.map((ch) => {
          const on = ch.id === selectedId;
          return (
            <button
              key={ch.id}
              type="button"
              onClick={() => setSelectedId(ch.id)}
              style={{
                display: 'inline-flex', alignItems: 'center', gap: 8, padding: '6px 12px',
                borderRadius: 999, cursor: 'pointer', fontWeight: 600, fontSize: 14, color: 'var(--text)',
                border: '1px solid ' + (on ? '#3d7bff' : 'rgba(127,127,127,0.35)'),
                background: on ? 'rgba(61,123,255,0.14)' : 'transparent',
              }}
            >
              {ch.name || 'Unnamed'}
              <span style={{ fontSize: 12, opacity: 0.7 }}>{ch.done}/{ch.total}{ch.done >= ch.total ? ' ✓' : ''}</span>
            </button>
          );
        })}
      </div>

      {detailLoading && <p style={{ fontSize: 13, color: 'var(--muted)', margin: 0 }}>Loading photos…</p>}

      {!detailLoading && detail && (
        <>
          {/* photo gallery — canonical pose order, like the client's review page */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))', gap: 10 }}>
            {shots.map((s) => (
              <div key={s.slot} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{
                  position: 'relative', aspectRatio: '1 / 1', borderRadius: 10, overflow: 'hidden',
                  border: '1px solid rgba(127,127,127,0.3)',
                  background: s.has ? '#0b0713' : 'rgba(127,127,127,0.08)',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                }}>
                  {s.has && s.url ? (
                    <img src={s.url} alt={s.label}
                      style={{ width: '100%', height: '100%', objectFit: 'cover', cursor: 'zoom-in' }}
                      onClick={() => onZoom && onZoom({ type: 'image', url: s.url, filename: s.label })} />
                  ) : (
                    <span style={{ fontSize: 11, color: 'var(--muted)', textAlign: 'center', padding: 6 }}>not taken yet</span>
                  )}
                </div>
                <span style={{ fontSize: 11, color: 'var(--muted)', textAlign: 'center' }}>{s.label}</span>
              </div>
            ))}
            {extras.map((e, i) => (e.url ? (
              <div key={`x${i}`} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ aspectRatio: '1 / 1', borderRadius: 10, overflow: 'hidden', border: '1px solid rgba(127,127,127,0.3)', background: '#0b0713' }}>
                  <img src={e.url} alt="Own photo" style={{ width: '100%', height: '100%', objectFit: 'cover', cursor: 'zoom-in' }}
                    onClick={() => onZoom && onZoom({ type: 'image', url: e.url, filename: e.filename || 'Own photo' })} />
                </div>
                <span style={{ fontSize: 11, color: 'var(--muted)', textAlign: 'center' }}>Own photo</span>
              </div>
            ) : null))}
          </div>

          {/* program + export controls */}
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, paddingTop: 4 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
              <span style={{ fontWeight: 700 }}>Exporting for</span>
              <select value={program} onChange={(e) => changeProgram(e.target.value)}
                style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid rgba(127,127,127,0.4)', background: 'var(--panel, #0e0a16)', color: 'var(--text)', fontSize: 14 }}>
                {PROGRAM_OPTS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
              {savingProg && <span style={{ fontSize: 12, color: 'var(--muted)' }}>saving…</span>}
            </label>
            <span style={{ flex: 1 }} />
            <label style={{ fontSize: 12, opacity: 0.8, display: 'flex', alignItems: 'center', gap: 6 }}>
              <input type="checkbox" checked={regen} onChange={(e) => setRegen(e.target.checked)} /> Fresh write-up
            </label>
            <button type="button" className="btn-primary" disabled={busyExport || doneCount === 0}
              title={doneCount === 0 ? 'No shots captured yet' : 'Export this character sheet (PNG) to drag into your AI tool'}
              onClick={exportSheet}>
              {busyExport ? 'Building…' : 'Export character sheet'}
            </button>
          </div>
          {doneCount === 0 && <span style={{ fontSize: 12, color: 'var(--muted)' }}>This character has no shots yet.</span>}
          {err && <span style={{ color: '#ff6b6b', fontSize: 12 }}>{err}</span>}
        </>
      )}
    </div>
  );
}

// ---- per-client private admin info sheet (#new) ----
const INFO_FIELDS = [
  { k: 'client_name', label: 'Client Name' },
  { k: 'honoree_names', label: 'Honoree Name(s)' },
  { k: 'instructing_party', label: 'Instructing Party' },
  { k: 'event_date', label: 'Event Date', type: 'date' },
  { k: 'event_type', label: 'Event Type' },
  { k: 'address', label: 'Address', type: 'area' },
  { k: 'billing_address', label: 'Billing Address (if different)', type: 'area' },
  { k: 'contract_amount', label: 'Contract Amount', type: 'money' },
  { k: 'deposit_amount', label: 'Deposit Amount', type: 'money' },
  { k: 'deposit_paid_date', label: 'Date Deposit Paid', type: 'date' },
  { k: 'outstanding_amount', label: 'Outstanding Amount', type: 'money' },
  { k: 'balance_due_date', label: 'Balance Amount Due Date', type: 'date' },
  { k: 'balance_paid_date', label: 'Date Balance Paid', type: 'date' },
  { k: 'contract_details', label: 'Contract Details', type: 'area' },
  { k: 'contract_in_portal', label: 'Contract (in portal?)' },
  { k: 'portal_link', label: 'Portal Link' },
  { k: 'portal_pw', label: 'Portal PW' },
  { k: 'image_use_optout', label: 'Image Use / Opt Out' },
  { k: 'dj_contact', label: 'DJ Name and Contact' },
  { k: 'venue', label: 'Venue' },
  { k: 'planner_contact', label: 'Planner Name and Contact' },
  { k: 'referral', label: 'Referral / How Did They Hear About Us', type: 'area' },
  { k: 'referral_code', label: 'Referral Thank-You / Discount MEV Code Sent' },
  { k: 'special_details', label: 'Special Details', type: 'area' },
  { k: 'notes', label: 'Notes', type: 'area' },
];

function portalPw(c) {
  if (!c?.last_name || !c?.event_date) return '';
  const [, mm, dd] = String(c.event_date).split('-');
  return `${String(c.last_name).toLowerCase().replace(/[^a-z]/g, '')}${mm || ''}${dd || ''}`;
}
function infoDefaults(c, siteUrl) {
  return {
    client_name: c.display_name || '',
    event_date: c.event_date || '',
    event_type: c.event_type || '',
    portal_link: c.portal_token ? `${siteUrl}/p/${c.portal_token}` : '',
    portal_pw: portalPw(c),
  };
}
function infoValues(c, siteUrl) {
  return { ...infoDefaults(c, siteUrl), ...(c.admin_info || {}) };
}

async function saveAdminInfo(clientId, info) {
  const { data } = await supabase.auth.getSession();
  const token = data?.session?.access_token;
  const res = await fetch(`/api/admin/clients/${clientId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ action: 'set_admin_info', admin_info: info }),
  });
  if (!res.ok) { let m = 'Save failed'; try { m = (await res.json()).error || m; } catch { /* non-json */ } throw new Error(m); }
  return true;
}

function csvCell(v) {
  const s = v == null ? '' : String(v);
  return `"${s.replace(/"/g, '""')}"`;
}
function exportInfoCsv(clients, siteUrl, stamp) {
  const header = INFO_FIELDS.map((f) => csvCell(f.label)).join(',');
  const rows = clients.map((c) => {
    const v = infoValues(c, siteUrl);
    return INFO_FIELDS.map((f) => csvCell(v[f.k])).join(',');
  });
  const csv = [header, ...rows].join('\r\n');
  const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `mev-client-info-${stamp || 'export'}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
}

function ClientInfoForm({ client, siteUrl, onSaved }) {
  const [form, setForm] = useState(() => infoValues(client, siteUrl));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const set = (k, val) => setForm((f) => ({ ...f, [k]: val }));
  const fs = { width: '100%', padding: '7px 9px', borderRadius: 8, border: '1px solid #c2c2c2', background: '#ffffff', color: '#111111', fontSize: 14 };
  return (
    <div style={{ background: '#ffffff', color: '#111111', padding: '14px 14px 16px', borderRadius: 10, border: '1px solid #dddddd', marginTop: 4 }}>
      <p style={{ fontSize: 12, color: '#555555', margin: '0 0 12px' }}>Private studio notes — never shown to the client. Name, event date/type, portal link, and password are pre-filled; edit anything and Save.</p>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 12 }}>
        {INFO_FIELDS.map((f) => (
          <label key={f.k} style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: '#333333', gridColumn: f.type === 'area' ? '1 / -1' : 'auto' }}>
            <span style={{ fontWeight: 700, letterSpacing: 0.3, color: '#111111' }}>{f.label}</span>
            {f.type === 'area' ? (
              <textarea rows={2} value={form[f.k] || ''} onChange={(e) => set(f.k, e.target.value)} style={{ ...fs, resize: 'vertical' }} />
            ) : (
              <input type={f.type === 'date' ? 'date' : 'text'} inputMode={f.type === 'money' ? 'decimal' : undefined} placeholder={f.type === 'money' ? '$' : ''} value={form[f.k] || ''} onChange={(e) => set(f.k, e.target.value)} style={fs} />
            )}
          </label>
        ))}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 12 }}>
        <button
          type="button"
          className="btn-primary"
          disabled={busy}
          onClick={async () => {
            setBusy(true); setMsg('');
            try { await saveAdminInfo(client.id, form); setMsg('Saved ✓'); onSaved?.(); }
            catch (e) { setMsg(e.message || 'Save failed'); }
            setBusy(false);
            setTimeout(() => setMsg(''), 2500);
          }}
        >
          {busy ? 'Saving…' : 'Save details'}
        </button>
        {msg && <span style={{ fontSize: 13, fontWeight: 700, color: msg.includes('✓') ? '#15803d' : '#b91c1c' }}>{msg}</span>}
      </div>
    </div>
  );
}

function CopyButton({ text, label = 'Copy' }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="btn-ghost"
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? 'Copied' : label}
    </button>
  );
}

// "2026-07-12T18:03:00Z" → "Jul 12, 2026". Date only; safe on null.
function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

// Green "loaded" ring for a client-workspace tab: intake submitted, files
// uploaded, or a character build finished. Layered on top of btn-ghost/btn-primary
// so the tab reads as "there's something in here" at a glance.
const TAB_DONE_STYLE = { borderColor: '#37d99a', boxShadow: '0 0 0 1px #37d99a, 0 0 10px rgba(55,217,154,0.30)' };
// True when this client-workspace tab has content worth the green ring.
function tabLoaded(c, tool) {
  if (!c) return false;
  if (tool === 'intake') return !!c.intake_submitted;
  if (tool === 'files') return !!c.has_files;
  if (tool === 'character') return !!c.character_done;
  return false;
}

export default function AdminPage() {
  const [session, setSession] = useState(null);
  const [checked, setChecked] = useState(false);

  // login form
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loginError, setLoginError] = useState('');
  const [loggingIn, setLoggingIn] = useState(false);
  const [showPw, setShowPw] = useState(false);

  // create form
  const [form, setForm] = useState({
    honoree: '', // Josh 12/2: Honoree asked at New client; saved to admin_info.honoree_names
    display_name: '',
    last_name: '',
    email: '',
    event_date: '',
    event_type: '',
  });
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');
  const [ticket, setTicket] = useState(null); // { credentials, portal_link, client }

  // list
  const [clients, setClients] = useState([]);
  const [listError, setListError] = useState('');

  // accordion: which client's workspace is open, and which tool inside it.
  const [openClientId, setOpenClientId] = useState(null);
  const [activeTool, setActiveTool] = useState(null); // 'montage' | 'cut' | null

  // Fixing a setup typo. Holds a working copy of the client being edited
  // ({ id, display_name, last_name, email, event_date, event_type }) or null.
  const [editing, setEditing] = useState(null);
  const [editError, setEditError] = useState('');
  const [editBusy, setEditBusy] = useState(false);

  // montage generator (spine v1)
  const MONTAGE_STYLES = [
    { value: 'hollywood', label: 'Hollywood — gold on black, slow + cinematic' },
    { value: 'timeless', label: 'Timeless — ivory, elegant, gentle' },
    { value: 'party', label: 'Party — fast, punchy, high energy' },
    // party2.mp4 is a 2026-09-11 engine capture on the Dylan stills (the
    // simulator, not a Creatomate render) showing all four moves incl. the
    // straight wipe. Josh: "create the Party 2 thumbnail using the Dylan images".
    { value: 'party2', label: 'Party 2 — energetic drift; slide + circular-wipe + wipe + fade' },
    { value: 'duotone', label: 'Duotone Split — dual-tint bg + true-colour hero' },
    { value: 'duotone2', label: 'Duotone Split 2 — frantic, bg & hero transition separately' },
    { value: 'duotone_pastel', label: 'Duotone Split Pastel — soft rainbow bg + true-colour hero' },
    { value: 'polaroid', label: 'Polaroid Drop — square print, thick white bottom' },
    { value: 'photo_drop', label: 'Photo Drop — whole photo, even white border' },
    { value: 'collage_classic', label: 'Collage Wall Classic — uniform photo grid, camera glides across' },
    { value: 'collage_featured', label: 'Collage Wall Featured — big hero photos + smaller tiles' },
    { value: 'gallery150', label: 'Gallery 150 — scattered tilted prints, camera flies over' },
    { value: 'epic_vintage', label: 'Epic Vintage — one hero print, blurred bokeh, heavy light leaks' },
    { value: 'story_builder', label: 'Story Builder — one at a time, builds a story wall (green screen)' },
    { value: 'trendy', label: 'Trendy Photo Wall — 3D angled grid of matte prints' },
    { value: 'multi_page', label: 'Multi Page — green screen, images pop on one by one' },
    { value: 'multi_page_record', label: 'Multi Page Record — green screen, page pivots then reveals' },
    { value: 'two_panel', label: 'Two Panel — green screen, 2 photos per card, sides alternate' },
    { value: 'photo_slide', label: 'Photo Slide — bordered prints slide across, each cut to its own shape' },
    { value: 'sliding_images', label: 'Sliding Images — native-shape photos push in; the next photo sets the direction' },
    { value: 'multi_slide', label: 'Multi Slide — several photos at once; one swaps at a time, left to right' },
    { value: 'basic_cut', label: 'Basic cut — green screen; whole photo, hard cuts, no movement' },
    { value: 'framed_box', label: 'Framed Box — a white-framed sharp print drifting over a blurred blow-up of the same photo; dust and light leaks' },
    { value: 'photo_ribbon', label: 'Photo Ribbon — one strip of native-shape photos, the next one always in view' },
    { value: 'comic_book', label: 'Comic Book — moves happen in comic, the real photo is the reveal' },
    { value: 'glass', label: 'Glass — lit panes in a bright room; the room reflows to each photo’s shape' },
    { value: 'neon_frame', label: 'Neon Frame — a light runs around each photo\u2019s own edge, dark backdrop' },
    // Party 3 retired 2026-09-11: its wipe moved into Party 2. The id still
    // renders (alias in lib/montage.js) so old rows keep working; not offered.
    // MEvid Stills (9/9): the MEvid transition engine — one photo at a time
    // (or 2/3/4-up screens), cycling all 26 transitions; per-photo picks and
    // manual screens in the "Open MEvid Stills" panel under the segment's Style.
    { value: 'stills', label: 'MEvid Stills — one at a time, 26 transitions, screens' },
  ];

  // Styles that have never been through a real Creatomate render. The "Try the
  // new styles" button in Finish fires one short cheap draft of each. Prune this
  // list once a style has been seen and signed off.
  // REFERENCE STILLS. `/style-previews/<style>.mp4` shows what the engine
  // currently PRODUCES; a reference shows what it is AIMING AT. For most styles
  // those are the same thing — the reference is a frame of a render Josh signed
  // off. For Glass they are deliberately different: its reference is a frame of
  // the prototype (glass_progression_v6), which is the look being built toward
  // and which the engine does not yet match. A style with no file here simply
  // shows no ref button.
  const STYLE_REFS = ['photo_slide', 'sliding_images', 'multi_slide', 'basic_cut', 'photo_ribbon',
    'neon_frame', 'comic_book', 'two_panel', 'duotone_pastel', 'glass', 'framed_box'];
  const NEW_STYLES = ['photo_slide', 'sliding_images', 'multi_slide', 'basic_cut', 'framed_box', 'photo_ribbon', 'neon_frame', 'comic_book', 'two_panel', 'duotone_pastel'];

  // ---- Studio background library -------------------------------------------
  // Imported backdrops — images AND videos — shared across every client, so a
  // look is uploaded once and reused. Files go browser -> R2 directly via a
  // presigned PUT; a 400MB background video never passes through Vercel.
  const [bgLib, setBgLib] = useState(null);      // null = not loaded yet
  const [bgLibErr, setBgLibErr] = useState('');
  const [bgLibBusy, setBgLibBusy] = useState(false);
  // How long each backdrop CLIP runs, in seconds, keyed by its R2 key. The
  // engine needs this to cross-dissolve each loop: a clip that was not built to
  // loop wraps with a visible jump, so copies are laid end to end and blended
  // at the seam — which is only placeable if we know where the seam is. Read in
  // the browser, from the file on upload and from the gallery thumbnails
  // otherwise, so backdrops imported before this existed still get it.
  const [bgDur, setBgDur] = useState({});
  const noteBgDur = (key, d) => {
    const secs = Number(d);
    if (!key || !(secs > 0) || !Number.isFinite(secs)) return;
    setBgDur((m) => (m[key] ? m : { ...m, [key]: Math.round(secs * 1000) / 1000 }));
  };
  // Duration straight from the chosen file, before it is uploaded.
  const readVideoDuration = (file) => new Promise((resolve) => {
    if (!file || !String(file.type || '').startsWith('video/')) return resolve(null);
    const v = document.createElement('video');
    const url = URL.createObjectURL(file);
    const done = (d) => { URL.revokeObjectURL(url); resolve(Number.isFinite(d) && d > 0 ? d : null); };
    v.preload = 'metadata';
    v.onloadedmetadata = () => done(v.duration);
    v.onerror = () => done(null);
    v.src = url;
  });
  const bgFileRef = useRef(null);
  const bgTargetSeg = useRef(null);

  const loadBgLib = async () => {
    setBgLibBusy(true);
    setBgLibErr('');
    try {
      const { backgrounds } = await api('/api/admin/backgrounds');
      setBgLib(backgrounds || []);
    } catch (e) {
      setBgLibErr(e.message);
    } finally {
      setBgLibBusy(false);
    }
  };

  const uploadBackground = async (file, segKeyForSelect) => {
    if (!file) return;
    setBgLibBusy(true);
    setBgLibErr('');
    try {
      const { url, key, kind } = await api('/api/admin/backgrounds', {
        method: 'POST',
        body: JSON.stringify({ filename: file.name, contentType: file.type }),
      });
      const put = await fetch(url, { method: 'PUT', headers: { 'Content-Type': file.type }, body: file });
      if (!put.ok) throw new Error(`Upload failed (${put.status})`);
      const clipS = await readVideoDuration(file);
      if (clipS) noteBgDur(key, clipS);
      await loadBgLib();
      // Select what was just uploaded on the segment that asked for it.
      if (segKeyForSelect) updateSegment(segKeyForSelect, { bgKey: key, bgKind: kind, bgClipS: clipS || null });
    } catch (e) {
      setBgLibErr(e.message);
    } finally {
      setBgLibBusy(false);
    }
  };

  const deleteBackground = async (key) => {
    setBgLibErr('');
    try {
      await api(`/api/admin/backgrounds?key=${encodeURIComponent(key)}`, { method: 'DELETE' });
      setSegments((arr) => arr.map((x) => (x.bgKey === key ? { ...x, bgKey: '', bgKind: '' } : x)));
      await loadBgLib();
    } catch (e) {
      setBgLibErr(e.message);
    }
  };

  // ---- Creatomate template porting tool (READ-ONLY dev utility) -------------
  // Lists the templates in the Creatomate project this app already renders with,
  // and downloads any one's source JSON (its RenderScript) so the look can be
  // rebuilt as a montage style in lib/montage.js. We never render FROM a hosted
  // template — the engine builds its own source — so this is purely a way to read
  // a design out of the Creatomate editor. Uses the existing server-side API key;
  // nothing about the render integration changes.
  const [cmTemplates, setCmTemplates] = useState(null); // null = not loaded yet
  const [cmTplErr, setCmTplErr] = useState('');
  const [cmTplBusy, setCmTplBusy] = useState(false);
  const loadCmTemplates = async () => {
    setCmTplBusy(true);
    setCmTplErr('');
    try {
      const { templates } = await api('/api/admin/creatomate/templates');
      setCmTemplates(templates || []);
    } catch (e) {
      setCmTplErr(e.message);
    } finally {
      setCmTplBusy(false);
    }
  };
  const downloadCmTemplate = async (t) => {
    setCmTplErr('');
    try {
      const { template } = await api(`/api/admin/creatomate/templates?id=${encodeURIComponent(t.id)}`);
      const slug = String(t.name || t.id).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || t.id;
      const blob = new Blob([JSON.stringify(template, null, 2)], { type: 'application/json' });
      const href = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = href;
      a.download = `creatomate-${slug}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(href), 4000);
    } catch (e) {
      setCmTplErr(e.message);
    }
  };
  const [mClientId, setMClientId] = useState('');
  const [mClientName, setMClientName] = useState('');
  const [mTitle, setMTitle] = useState('');       // honoree — used on any segment with cards
  const [mSubtitle, setMSubtitle] = useState('');
  const [mWatermark, setMWatermark] = useState(true);
  const [mMsg, setMMsg] = useState('');
  const [mErr, setMErr] = useState(false);
  const [montages, setMontages] = useState([]);

  // multi-segment montage builder. One montage per segment; typed photo order.
  const segKey = useRef(1);
  const newSegment = () => ({ key: `seg${segKey.current++}`, photos: '', album: '', style: 'hollywood', speed: '', paceMode: 'perphoto', tMin: '', tSec: '', tFrames: '', cards: false, green: false, bgMode: 'default', bgUrl: '', bgKey: '', bgKind: '', bgClipS: null, bgTint: '#102040', bgOpacity: '50', mpTransition: 'record-fwd', mpStagger: '', mpHold: '', duoPalette: '', duoTreatment: '', glassLight: true, fbAtmosphere: true, fbFrameW: null, fbFrameColor: '#FFFFFF', keyColor: '#00FF00', bgBlur: '0', sbMode: 'none', sbW: BORDER_DEFAULT.w, sbColor: BORDER_DEFAULT.color, atmoOn: false, atmoI: 100, atmoDust: 100, atmoLeak: 100, neonOn: false, neonI: 100, neonT: 100, neonColor: '#00E5FF', neonColors: ['#00E5FF'], stillsMode: 'cycle', stillsScreens: 'off', stillsShadow: true, stillsMix: [], stillsOpen: false });
  const [segments, setSegments] = useState([]);          // seeded when a client's montage tool opens
  const [projPhotos, setProjPhotos] = useState([]);      // [{ index, key, filename, url }]
  // Videos are kept OUT of projPhotos on purpose. Roughly twenty places treat
  // that array as "the photos" — counts, the 1..N selection maths, the prev/next
  // arrows, "Photo 4 of 30" — and a video sitting in it would quietly wrong
  // every one of them. They live here and are merged back only where they are
  // drawn, by their timeline position.
  const [projVideos, setProjVideos] = useState([]);
  // "Fix HEIC photos" — Josh circled back after declining it once: a grey
  // .HEIC tile showed up in a second project. Holds the last result text.
  const [heicFix, setHeicFix] = useState({ busy: false, msg: '' });
  // "Swap pic for pic" — Josh 9/20: clients send notes like "swap image X with
  // image Y". Typed by the ORANGE import numbers (permanent, bottom-left of each
  // tile), never the white play-order numbers. mode 'trade' = the two photos
  // change slots; 'remove' = Y takes X's slot and X goes to a "Removed images"
  // album, marked removed so it never renders. Same panel at the top of Edit
  // Photos and inside the photo editor (there, X is the photo being edited).
  const [swapUI, setSwapUI] = useState({ open: false, from: '', to: '', mode: 'trade', msg: '', busy: false });
  const [edSwap, setEdSwap] = useState({ to: '', mode: 'trade', msg: '', busy: false });
  const REMOVED_ALBUM = 'Removed images';
  // Photos whose <img> failed to load — a file the browser cannot show. Keyed
  // by r2 key; the tile explains itself instead of sitting there grey.
  const [brokenImgs, setBrokenImgs] = useState({});
  const [fixingKey, setFixingKey] = useState(null);   // per-tile "Fix this photo" in flight
  // When the strip's signed links were minted. They last 12 hours; a tile that
  // fails to load after that is an expired link, not a broken photo.
  const projPhotosAtRef = useRef(0);
  const photosReloadingRef = useRef(false);
  const [projPhotosClientId, setProjPhotosClientId] = useState(null);
  const [projPhotosLoading, setProjPhotosLoading] = useState(false);
  const [showRef, setShowRef] = useState(false);         // numbered reference strip
  const [genBusy, setGenBusy] = useState(false);
  const [showHidden, setShowHidden] = useState(false); // reveal hidden renders
  const [montageSort, setMontageSort] = useState('new'); // new|old|high|low|style
  const [montageStep, setMontageStep] = useState(1); // 1 edit · 2 style · 3 finish
  const [refOpen, setRefOpen] = useState(null); // style key whose reference still is open
  // Which style's settings box is OPEN. Josh 2026-09-08: single click picks the
  // style, DOUBLE click opens its settings — the same gesture the photo editor
  // already uses ("Double click it opens"), so the picker behaves like the grid
  // next to it. Selecting a style no longer opens anything by itself: with a
  // panel on all 28 cards, auto-opening made choosing a look feel like being
  // handed a form. Resets on load, and closes itself if you pick another style.
  const [styleSettingsFor, setStyleSettingsFor] = useState(null);

  // Photo Editor (per-client): per-photo framing/fit/size/removed + global
  // colorCorrect. Persisted on the client row and applied to EVERY style render.
  const [photoEdits, setPhotoEdits] = useState({ photos: {}, colorCorrect: false, albumBorders: {} });
  // New client folds away. It is the first thing on the page and rarely used, so
  // open by default it pushed the client list down every single visit. Closed on
  // every load, by Josh's choice — no remembered state.
  const [newOpen, setNewOpen] = useState(false);
  // Site analytics (Josh 10/20): maineventstudio.com traffic, folded under its own
  // pill beside New client. Closed on load like New client — except when arriving
  // from MEvid's "Main Event Studio Analytics" pill (?analytics=1), which opens it.
  const [saOpen, setSaOpen] = useState(false);
  // Sample links (Josh 11/11): clip library + trackable links for prospects.
  // Closed on load like the other pills. Josh 11/14: Sample links and Site
  // analytics are one-at-a-time — opening one closes the other, because a panel
  // opened under the long analytics panel landed off-screen and looked broken.
  const [slOpen, setSlOpen] = useState(false);
  // Reviews (Josh + Robyn 11/17): approve client reviews before they post on
  // /testimonials. Same one-at-a-time rule as Site analytics / Sample links.
  // rvWaiting = the red count on the pill, fetched once the admin is signed in.
  const [rvOpen, setRvOpen] = useState(false);
  const [rvWaiting, setRvWaiting] = useState(0);
  // Media cleanup (Josh 12/7/2026): projects 90 days past the event, waiting for
  // an admin to approve deleting the client's uploads. Same one-at-a-time rule.
  const [mcOpen, setMcOpen] = useState(false);
  const [mcWaiting, setMcWaiting] = useState(0);
  // Which client row has its "★ Request Review" box open (one at a time).
  const [reqFor, setReqFor] = useState(null);
  useEffect(() => {
    try { if (new URLSearchParams(window.location.search).get('analytics') === '1') setSaOpen(true); } catch {}
  }, []);
  // Archived clients live in their own row at the bottom, also closed each load.
  const [archOpen, setArchOpen] = useState(false);
  // Which albums are showing filenames under their thumbnails. Josh: "just want
  // to see occasional names" — so it is PER ALBUM, and it is a way of reading
  // the screen rather than an edit: it never touches photoEdits, is not saved,
  // and does not reach a render. Resets on load like the other folds.
  const [nameAlbums, setNameAlbums] = useState(() => new Set());
  const toggleNames = (k) => setNameAlbums((prev) => {
    const next = new Set(prev);
    if (next.has(k)) next.delete(k); else next.add(k);
    return next;
  });
  // Sorting the client list. Josh: "allow me to sort the clients by Alphabetical
  // client name / Event Date / Last Upload", and "lets have event date be
  // default". Newest event first, which is exactly what one click on the Event
  // header gives — the default is deliberately not a special order, or the list
  // would rearrange itself the first time you touched the header it was already
  // sorted by.
  const [sortKey, setSortKey] = useState('event');
  const [sortDir, setSortDir] = useState(-1);
  // Josh 11/23: (a) a NOTES column right of Files — free text per client, saved
  // into the client's admin_info (same store as the info sheet, so Robyn sees
  // it; no migration); (b) spreadsheet-style column widths — drag a header's
  // right edge, double-click to reset; remembered per browser in localStorage.
  // Josh 12/2: HONOREE column right of Client — edits admin_info.honoree_names
  // (the same field as the info sheet's "Honoree Name(s)"), saved on blur.
  const COL_KEYS = ['name', 'honoree', 'email', 'event', 'upload', 'files', 'notes', 'actions'];
  const COL_DEFAULT = { name: 200, honoree: 180, email: 200, event: 130, upload: 120, files: 60, notes: 260, actions: 420 };
  const [colW, setColW] = useState({ ...COL_DEFAULT });
  useEffect(() => { // after mount, so the server-rendered table and the browser agree
    try { const j = JSON.parse(localStorage.getItem('studio_admin_colw') || 'null'); if (j && typeof j === 'object') setColW({ ...COL_DEFAULT, ...j }); }
    catch { /* no storage */ }
  }, []);
  const colDrag = useRef(null);
  const setColWidth = (k, w) => setColW((cur) => {
    const next = { ...cur, [k]: w };
    try { localStorage.setItem('studio_admin_colw', JSON.stringify(next)); } catch { /* private mode */ }
    return next;
  });
  const colGrip = (k) => (
    <span
      title="Drag to resize · double-click to reset"
      onMouseDown={(e) => {
        e.preventDefault(); e.stopPropagation();
        const start = { x: e.clientX, w: colW[k] || COL_DEFAULT[k] };
        colDrag.current = k;
        const mv = (ev) => setColWidth(k, Math.max(50, start.w + ev.clientX - start.x));
        const up = () => { colDrag.current = null; window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); };
        window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
      }}
      onDoubleClick={(e) => { e.stopPropagation(); setColWidth(k, COL_DEFAULT[k]); }}
      onClick={(e) => e.stopPropagation()}
      style={{ position: 'absolute', top: 0, right: 0, width: 10, height: '100%', cursor: 'col-resize', zIndex: 2,
        // a visible grab line, so it reads as "drag me" (Josh 11/23: "I don't see how to slide the boxes")
        borderRight: colDrag.current === k ? '3px solid #38b6ff' : '2px solid rgba(56,182,255,.45)', boxSizing: 'border-box' }}
      onMouseEnter={(e) => { e.currentTarget.style.borderRight = '3px solid #38b6ff'; }}
      onMouseLeave={(e) => { if (colDrag.current !== k) e.currentTarget.style.borderRight = '2px solid rgba(56,182,255,.45)'; }}
    />
  );
  const thStyle = (k, extra = {}) => ({ position: 'relative', width: colW[k], maxWidth: colW[k], overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', paddingRight: 14, ...extra });
  // Notes: draft per client while typing, saved on blur (merged into admin_info).
  const [noteDraft, setNoteDraft] = useState({});
  const [noteSaved, setNoteSaved] = useState({});
  const [honDraft, setHonDraft] = useState({});
  const [honSaved, setHonSaved] = useState({});
  async function saveClientHonoree(c, text) {
    const cur = (c.admin_info && typeof c.admin_info === 'object') ? c.admin_info : {};
    const v = text.trim();
    if ((cur.honoree_names || '') === v) return;
    try {
      await saveAdminInfo(c.id, { ...cur, honoree_names: v });
      setClients((list) => list.map((x) => (x.id === c.id ? { ...x, admin_info: { ...cur, honoree_names: v } } : x)));
      setHonSaved((m) => ({ ...m, [c.id]: 'Saved' }));
      setTimeout(() => setHonSaved((m) => { const n = { ...m }; delete n[c.id]; return n; }), 1500);
    } catch (e) {
      setHonSaved((m) => ({ ...m, [c.id]: `Not saved: ${e.message}` }));
    }
  }
  async function saveClientNote(c, text) {
    const cur = (c.admin_info && typeof c.admin_info === 'object') ? c.admin_info : {};
    if ((cur.notes || '') === text) return;
    try {
      await saveAdminInfo(c.id, { ...cur, notes: text });
      setClients((list) => list.map((x) => (x.id === c.id ? { ...x, admin_info: { ...cur, notes: text } } : x)));
      setNoteSaved((m) => ({ ...m, [c.id]: 'Saved' }));
      setTimeout(() => setNoteSaved((m) => { const n = { ...m }; delete n[c.id]; return n; }), 1500);
    } catch (e) {
      setNoteSaved((m) => ({ ...m, [c.id]: `Not saved: ${e.message}` }));
    }
  }
  const sortVal = (c) => (sortKey === 'name' ? String(c.display_name || '').toLowerCase()
    : sortKey === 'event' ? (c.event_date || '')
      : (c.last_upload_at || ''));
  const bySort = (a, b) => {
    const ka = sortVal(a); const kb = sortVal(b);
    // BLANKS ALWAYS LAST, whichever way the arrow points. A client with no event
    // date yet, or who has never uploaded, is not "earliest" — sorting them to
    // the top would open the list with a wall of empty rows every time.
    const ea = !ka; const eb = !kb;
    if (ea && eb) return 0;
    if (ea) return 1;
    if (eb) return -1;
    if (ka < kb) return -sortDir;
    if (ka > kb) return sortDir;
    return 0;
  };
  // First click picks the direction that column is actually wanted in — names
  // A-Z, dates newest first — instead of always starting ascending and making
  // you click twice.
  const sortBy = (k) => {
    if (sortKey === k) setSortDir((d) => -d);
    else { setSortKey(k); setSortDir(k === 'name' ? 1 : -1); }
  };
  const sortHead = (k, label) => (
    <th onClick={() => sortBy(k)} title={`Sort by ${label.toLowerCase()}`}
      style={thStyle(k, { cursor: 'pointer', userSelect: 'none', color: sortKey === k ? 'var(--blue)' : undefined })}>
      {label}{' '}
      <span aria-hidden="true" style={{ fontSize: 9, opacity: 0.85 }}>
        {sortKey === k ? (sortDir === 1 ? '\u25B2' : '\u25BC') : ''}
      </span>
      {colGrip(k)}
    </th>
  );
  // The one row that gathers every archived client. Rendered at the boundary
  // between the live list and the archived tail, so it holds its place whether
  // the fold is open or shut and the rows above it never move.
  const archivedToggleRow = (arr) => {
    const n = arr.filter((c) => c.archived).length;
    return (
      <tr key="__archived_toggle">
        <td colSpan={8} style={{ background: 'rgba(255,46,76,0.04)' }}>
          <button type="button" onClick={() => setArchOpen((v) => !v)} aria-expanded={archOpen}
            style={{ background: 'transparent', border: '1px solid var(--red)', borderRadius: 999,
              padding: '5px 14px', color: 'var(--red)', fontWeight: 700, fontSize: 12.5,
              letterSpacing: '.05em', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <span aria-hidden="true" style={{ fontSize: 11 }}>{archOpen ? '▾' : '▸'}</span>
            ARCHIVED
            <span style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 400, letterSpacing: 0 }}>
              {n} client{n === 1 ? '' : 's'}
            </span>
          </button>
        </td>
      </tr>
    );
  };
  // Which album's border panel is expanded in Edit Photos ('' = the loose photos).
  const [borderPanel, setBorderPanel] = useState(null);
  // Albums collapsed in Edit Photos, by album key. A long shoot is hundreds of
  // photos and you are usually working inside one album at a time.
  const [collapsedAlbums, setCollapsedAlbums] = useState({});
  // Which render is being renamed, and the text so far.
  const [renamingId, setRenamingId] = useState(null);
  const [renameText, setRenameText] = useState('');
  // Each photo's true pixel shape, learned from the <img> as it loads. The border
  // preview needs it to place the frame on a Fit photo's real edge rather than the
  // slot's, and the browser already knows it — no extra server round-trip.
  const [photoDims, setPhotoDims] = useState({});
  const [editsClientId, setEditsClientId] = useState(null);
  const [showEditor, setShowEditor] = useState(false);
  const [editsSaving, setEditsSaving] = useState(false);
  const [editsSaved, setEditsSaved] = useState(false);
  const editsTimer = useRef(null);
  const replaceInputRef = useRef(null);
  const replaceKeyRef = useRef(null);
  const [replacing, setReplacing] = useState(null); // r2_key currently uploading
  const [rotatingKey, setRotatingKey] = useState(null); // r2_key currently rotating
  // Admin timeline reorder (same order the client arranges; writes back to the
  // shared timeline so admin<->client stays in sync).
  const [roOpen, setRoOpen] = useState(false);        // reorder panel shown?
  const [roClientId, setRoClientId] = useState(null);
  const [roTl, setRoTl] = useState([]);               // buildTimeline structure
  const [roPick, setRoPick] = useState(null);         // { scope:'top'|'album', album, id }
  const [roOpenAlbums, setRoOpenAlbums] = useState(() => new Set());
  const [roLoading, setRoLoading] = useState(false);
  const [roSaving, setRoSaving] = useState(false);
  const [roMsg, setRoMsg] = useState('');
  // Drag-to-reorder in the Photo editor grid (and reorder track): the natural
  // "grab a photo and drop it where you want it" gesture. Writes the same shared
  // timeline, so it syncs to the client's portal.
  const pcDrag = useRef(null);                        // { id, key } currently dragged
  const [pcOver, setPcOver] = useState(null);         // { key, id, album, side } hovered
  const pcOverRef = useRef(null);                     // same, synchronous (read on drop)
  // ALBUM drag (whole section by its grip). Separate from the photo drag so the
  // two can never be confused mid-gesture. Josh: "allow me to click and drag
  // albums to re-order them."
  const albumDrag = useRef(null);                     // { album, ids } being dragged
  const [albumOver, setAlbumOver] = useState(null);   // { gi, side: 'before'|'after' }
  const [pcMsg, setPcMsg] = useState('');
  // Undo / redo for reorder moves. Stacks hold whole-timeline arrangements
  // ({top,albums}); lastArrRef is the currently-applied one. Reset per client.
  const [undoStack, setUndoStack] = useState([]);
  const [redoStack, setRedoStack] = useState([]);
  const lastArrRef = useRef(null);
  const histClientRef = useRef(null);
  // Cached full timeline order (photos + videos) so drags apply instantly with no
  // per-drop fetch; saves run in the background, chained so they never race.
  const fullOrderRef = useRef(null);      // [{ id, album }] in play order
  const fullOrderClientRef = useRef(null);
  const saveChainRef = useRef(null);
  const [selKey, setSelKey] = useState(null);        // photo open in the big editor
  const bigDragRef = useRef(null);                   // drag-to-position state
  // The drag-to-crop window (the client portal's tool, now in admin too —
  // Josh 9/9). Writes a cropped sibling file; the original is never touched.
  const [cropFor, setCropFor] = useState(null);      // projPhotos entry being cropped
  const [cropBusy, setCropBusy] = useState(false);
  const cropPhoto = async (clientId, p, rect, ratio) => {
    setCropBusy(true);
    try {
      await api('/api/admin/media', { method: 'POST', body: JSON.stringify(ratio ? { clientId, action: 'crop', id: p.id, rect, ratio } : { clientId, action: 'uncrop', id: p.id }) });
      setCropFor(null);
      await loadProjPhotos(clientId, true);
    } catch (err) { setMErr(true); setMMsg(err.message); }
    setCropBusy(false);
  };

  // client intake (read-only view in the workspace)
  const [intake, setIntake] = useState(null);
  const [intakeClientId, setIntakeClientId] = useState(null);
  const [intakeLoading, setIntakeLoading] = useState(false);

  // send-a-cut drag-and-drop
  const [dragOver, setDragOver] = useState(false);

  // client file manager (reorder / rename / move / delete / download)
  const [mediaFiles, setMediaFiles] = useState([]);
  const [mediaClientId, setMediaClientId] = useState(null);
  const [mediaLoading, setMediaLoading] = useState(false);
  const [mediaBusy, setMediaBusy] = useState(false);
  const [pendingDelete, setPendingDelete] = useState(null);
  const [pendingEmpty, setPendingEmpty] = useState(false);
  // Multi-select (checkbox / shift-range / lasso) for bulk download in the files tool.
  const [selIds, setSelIds] = useState(() => new Set());
  const [zipBusy, setZipBusy] = useState(false);
  const [zipMsg, setZipMsg] = useState(''); // download status/error, shown in the Files tool
  const [lightbox, setLightbox] = useState(null); // { type:'image'|'video', url, filename } — click a thumbnail to enlarge
  useEffect(() => {
    if (!lightbox) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') setLightbox(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightbox]);
  const [pendingHide, setPendingHide] = useState(null); // album name awaiting hide-confirm
  // Josh 9/22: hidden albums fold to one line in Files (and sink to the bottom)
  // so a client's "delete everything so I can re-upload" doesn't leave a wall of
  // greyed-out rows. Names of hidden albums he has unfolded this session.
  const [hiddenOpen, setHiddenOpen] = useState(() => new Set());
  const lastPickRef = useRef(null);

  // deliver a cut (step 6)
  const [dKind, setDKind] = useState('rough_cut');
  // Rough cut WITHOUT the watermark render. Josh 9/14, after a watermark render
  // hung for two hours with the client waiting: "can we add a button to turn
  // off the watermark on a rough cut". Off by default; resets after each send.
  const [dNoWatermark, setDNoWatermark] = useState(true); // Josh 9/17: no-watermark is the default rough cut
  const [dNote, setDNote] = useState('');
  const [dFiles, setDFiles] = useState([]);          // one or more video files staged to send
  const [dPct, setDPct] = useState(0);
  const [dPhase, setDPhase] = useState('idle'); // idle | uploading | saving | done | error
  const [dMsg, setDMsg] = useState('');
  const [dVersion, setDVersion] = useState('V1');   // version for the next cut (auto-advances)
  const [dNextV, setDNextV] = useState('V1');       // the auto-picked V# (kept while Final is selected)
  const [dSendTo, setDSendTo] = useState('');        // '' = the client; else override recipient(s), comma-separated
  const [dCcClient, setDCcClient] = useState(false); // when Send-to is used, also include the client
  const [rowSendId, setRowSendId] = useState(null);  // which sent-cut row has its "Send to…" field open
  const [rowSendEmail, setRowSendEmail] = useState('');
  const [copiedId, setCopiedId] = useState(null);    // sent-cut row whose share link was just copied
  const [dCustomOpen, setDCustomOpen] = useState(false);
  const [sentCuts, setSentCuts] = useState([]);      // this client's already-sent cuts (red/green + resend)
  const [dNoteAuto, setDNoteAuto] = useState(true);  // true = note is the auto brand default (safe to refresh)
  const dFileRef = useRef(null);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setChecked(true);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => sub.subscription.unsubscribe();
  }, []);

  const loadClients = useCallback(async () => {
    try {
      const { clients } = await api('/api/admin/clients');
      setClients(clients);
      setListError('');
    } catch (e) {
      setListError(e.message);
    }
  }, []);

  const loadMontages = useCallback(async () => {
    try {
      const { montages } = await api('/api/admin/montage');
      // Preserve the previously-presigned video URL for each render we already
      // had. The GET mints a FRESH presigned URL every call, so without this the
      // <video> src changes on every auto-refresh poll and an open preview snaps
      // back to 0:00 (the "previews won't play" bug). Same URL → React reuses the
      // element and playback continues.
      // …but not forever. The kept URL is presigned for 12 hours; a tab left
      // open longer than that was holding a dead link, so the previews played
      // yesterday and not today. Remember when each URL was first seen and let
      // a fresh one through once it is 11 hours old — one restart per 11h of an
      // open tab, instead of a preview that never plays again.
      const now = Date.now();
      const FRESH_MS = 11 * 60 * 60 * 1000;
      setMontages((prev) => {
        const prevUrl = new Map(prev.map((m) => [m.id, { url: m.url, at: m.urlAt || now }]));
        return montages.map((m) => {
          const old = prevUrl.get(m.id);
          const keep = old && old.url && m.url && (now - old.at) < FRESH_MS;
          return keep ? { ...m, url: old.url, urlAt: old.at } : { ...m, urlAt: now };
        });
      });
    } catch {
      /* panel shows empty; refresh button retries */
    }
  }, []);

  useEffect(() => {
    if (session) {
      loadClients();
      loadMontages();
      api('/api/admin/reviews').then((j) => setRvWaiting(j.waiting || 0)).catch(() => {});
      api('/api/admin/media-cleanup').then((j) => setMcWaiting(j.waiting || 0)).catch(() => {});
    }
  }, [session, loadClients, loadMontages]);

  // Auto-refresh the renders list while anything is still queued/rendering, so
  // the admin doesn't have to keep hitting Refresh. Polls every 7s and stops on
  // its own once everything is Ready/Failed.
  useEffect(() => {
    if (!session) return undefined;
    const pendingIds = montages.filter((m) => m.status === 'queued' || m.status === 'rendering').map((m) => m.id);
    if (!pendingIds.length) return undefined;
    // Actively POLL Creatomate (via /sync) for each pending render, then reload.
    // A plain GET only reflects the DB, which is updated by Creatomate's webhook —
    // if that webhook doesn't fire, the status never flips. Polling sync makes the
    // auto-check work regardless of the webhook.
    const iv = setInterval(async () => {
      await Promise.all(pendingIds.map((id) =>
        api('/api/admin/montage/sync', { method: 'POST', body: JSON.stringify({ montageId: id }) }).catch(() => {})));
      loadMontages();
    }, 8000);
    return () => clearInterval(iv);
  }, [session, montages, loadMontages]);

  // While the Files tool is open, auto-refresh every few seconds so the admin
  // can watch a client organize in near-real-time (e.g. guiding them on a call).
  // Paused during the admin's own edits so a poll can't clobber a field mid-type.
  useEffect(() => {
    if (activeTool !== 'files' || !openClientId) return undefined;
    const id = setInterval(() => {
      if (!mediaBusy) loadMedia(openClientId, true);
    }, 5000);
    return () => clearInterval(id);
  }, [activeTool, openClientId, mediaBusy]); // eslint-disable-line react-hooks/exhaustive-deps

  // Prime the shared work forms for a specific client. One selection drives
  // BOTH the montage generator and Send a cut inside that client's workspace.
  function pickClient(c) {
    setMClientId(c.id);
    setMClientName(c.display_name);
    setMTitle(c.display_name);
    setMSubtitle('');
    setMMsg('');
    setMErr(false);
    setDMsg('');
    setDPhase('idle');
    setSegments([newSegment()]); // fresh one-segment plan for this client
    setShowRef(false);
  }

  // Click the client's name pill: toggle their workspace open/closed.
  function openClient(c) {
    if (openClientId === c.id) {
      setOpenClientId(null);
      setActiveTool(null);
      return;
    }
    pickClient(c);
    setOpenClientId(c.id);
    setActiveTool(null); // show the two tool buttons first; user picks one
  }

  // Inside an open workspace: pick Montage or Send a cut (toggles the window).
  function chooseTool(c, tool) {
    const next = activeTool === tool ? null : tool;
    setActiveTool(next);
    if (next === 'montage') { loadProjPhotos(c.id); loadPhotoEdits(c.id); } // photos + saved edits
    if (next === 'intake') loadIntake(c.id);
    if (next === 'files') loadMedia(c.id);
    if (next === 'cut') loadSentCuts(c.id);
  }

  // Load this client's already-sent cuts and auto-pick the next version
  // (highest sent V# + 1; V1 if none). Custom labels don't affect the count.
  async function loadSentCuts(clientId) {
    // Nudge any in-flight watermark renders to complete before reading the list, so
    // reopening the tool recovers a cut whose Creatomate webhook never fired.
    try { await api(`/api/admin/cut-status?clientId=${clientId}`); } catch { /* best-effort */ }
    try {
      const { cuts } = await api(`/api/admin/deliver?clientId=${clientId}`);
      const list = Array.isArray(cuts) ? cuts : [];
      setSentCuts(list);
      const nums = list
        .map((cut) => /^V(\d+)$/i.exec(String(cut.version || '').trim()))
        .filter(Boolean)
        .map((m) => parseInt(m[1], 10));
      const nextV = `V${nums.length ? Math.max(...nums) + 1 : 1}`;
      setDNextV(nextV);
      // Finals are marked FINAL, not a version number (Josh 9/17); Custom covers "FINAL Revised".
      const startV = dKind === 'final' ? 'FINAL' : nextV;
      setDVersion(startV);
      setDNote(brandNote(dKind, startV));
      setDNoteAuto(true);
      setDCustomOpen(false);
      setDSendTo('');
      setDCcClient(false);
    } catch {
      setSentCuts([]);
      setDVersion('V1');
      setDNote(brandNote(dKind, 'V1'));
      setDNoteAuto(true);
      setDCustomOpen(false);
      setDSendTo('');
      setDCcClient(false);
    }
  }

  // Resend an already-delivered cut (no re-upload) — to the client or the
  // address typed in "Send to".
  async function resendCut(cut) {
    setDMsg('');
    const to = dSendTo.trim();
    try {
      const r = await api('/api/admin/deliver', {
        method: 'POST',
        body: JSON.stringify({ clientId: mClientId, resendId: cut.id, sendTo: dSendTo, ccClient: dCcClient, note: dNote }),
      });
      setDPhase(r.emailed ? 'done' : 'error');
      setDMsg(
        r.emailed
          ? `Resent ${cut.version || 'cut'}${to ? ` to ${to}${dCcClient ? ' + the client' : ''}` : ' to the client'}.`
          : `Could not email the resend${r.emailError ? ` (${r.emailError})` : ''}.`
      );
    } catch (e) {
      setDPhase('error');
      setDMsg(e.message || 'Resend failed.');
    }
  }

  // Send an already-delivered version to a specific address (anyone, not the client).
  async function resendCutTo(cut, toEmail) {
    const to = String(toEmail || '').trim();
    if (!to) return;
    setDMsg('');
    try {
      const r = await api('/api/admin/deliver', {
        method: 'POST',
        body: JSON.stringify({ clientId: mClientId, resendId: cut.id, sendTo: to, note: dNote }),
      });
      setDPhase(r.emailed ? 'done' : 'error');
      setDMsg(r.emailed ? `Sent ${cut.version || 'cut'} to ${to}.` : `Could not send${r.emailError ? ` (${r.emailError})` : ''}.`);
      setRowSendId(null);
      setRowSendEmail('');
    } catch (e) {
      setDPhase('error');
      setDMsg(e.message || 'Send failed.');
    }
  }

  // Copy the durable, no-login share link for a sent version so it can be forwarded.
  async function copyShareLink(cut) {
    if (!cut.shareUrl) return;
    try {
      await navigator.clipboard.writeText(cut.shareUrl);
      setCopiedId(cut.id);
      setTimeout(() => setCopiedId((id) => (id === cut.id ? null : id)), 1600);
    } catch {
      setDMsg(`Copy failed — here's the link: ${cut.shareUrl}`);
    }
  }

  // After a rough-cut send, poll the status endpoint until it's delivered or failed.
  // This DRIVES completion (not just watches), so delivery works even if Creatomate's
  // webhook never fires. Idempotent server-side, so it's safe to run alongside it.
  async function pollCutStatus(cutRenderId, clientId, attempt = 0) {
    try {
      const { cuts } = await api(`/api/admin/cut-status?clientId=${clientId}`);
      const c = (cuts || []).find((x) => x.id === cutRenderId);
      if (c && c.status === 'ready') {
        setDPhase('done');
        setDMsg('✓ Delivered — the client has the watermarked cut and the email is on its way.');
        loadSentCuts(clientId);
        return;
      }
      if (c && c.status === 'failed') {
        setDPhase('error');
        setDMsg(`⚠ Not sent — watermarking failed${c.error ? `: ${c.error}` : ''}. Nothing un-watermarked went out; check your alert email.`);
        return;
      }
      // 10/13: the render finished but the copy/save step keeps failing — show
      // the recorded reason instead of "watermarking…" forever.
      if (c && c.error) {
        setDMsg(`Watermark delivery is stuck — ${c.error}. Still retrying; or resend with "Skip the watermark" to get it out now.`);
        setTimeout(() => pollCutStatus(cutRenderId, clientId, attempt + 1), 15000);
        return;
      }
    } catch { /* keep trying */ }
    // A 9-minute cut renders in ~5 minutes and then takes a while to copy, so
    // the poll (which DRIVES completion) keeps going for 20 minutes: every 4s
    // for the first 3, then every 15s.
    if (attempt >= 45 + 68) { // ~3 min + ~17 min
      setDMsg('Still watermarking after 20 minutes — it will deliver on its own when the render finishes; reopen this tool later to confirm, or resend with "Skip the watermark".');
      return;
    }
    setDMsg(attempt < 45
      ? 'Watermarking… this can take a minute or two. Leave this open and it delivers automatically when done.'
      : 'Still watermarking — a long cut takes several minutes to render and copy. Leave this open; it delivers automatically when done.');
    setTimeout(() => pollCutStatus(cutRenderId, clientId, attempt + 1), attempt < 45 ? 4000 : 15000);
  }

  // Client file manager. Reload after each change so the view can't drift.
  async function loadMedia(clientId, force = false) {
    if (!force && mediaClientId === clientId) return;
    setMediaLoading(true);
    try {
      const { files } = await api(`/api/admin/media?clientId=${clientId}`);
      setMediaFiles(files || []);
      if (mediaClientId !== clientId) { setSelIds(new Set()); lastPickRef.current = null; }
      setMediaClientId(clientId);
    } catch (err) {
      setMErr(true);
      setMMsg(err.message);
    }
    setMediaLoading(false);
  }

  async function mediaAction(clientId, payload) {
    setMediaBusy(true);
    try {
      await api('/api/admin/media', { method: 'POST', body: JSON.stringify({ clientId, ...payload }) });
      await loadMedia(clientId, true);
    } catch (err) {
      setMErr(true);
      setMMsg(err.message);
    }
    setMediaBusy(false);
  }

  // ---- Multi-select + bulk ZIP download (files tool) ----
  const filesBoxRef = useRef(null);
  const lassoRef = useRef(null);
  const [lassoBox, setLassoBox] = useState(null);
  // Drag a rectangle over the photos to select them (adds to the current
  // selection; hold nothing to start fresh, shift to keep what's selected).
  function lassoDown(e) {
    if (e.button !== 0 || e.target.closest('input,button,a,textarea,select')) return;
    const sx = e.pageX, sy = e.pageY;
    lassoRef.current = { active: true };
    if (!e.shiftKey) clearSel();
    const move = (ev) => {
      if (!lassoRef.current?.active) return;
      const x = Math.min(ev.pageX, sx), y = Math.min(ev.pageY, sy), w = Math.abs(ev.pageX - sx), h = Math.abs(ev.pageY - sy);
      setLassoBox({ x, y, w, h });
      const r = { left: x, top: y, right: x + w, bottom: y + h };
      const el = filesBoxRef.current; if (!el) return;
      const hits = [];
      el.querySelectorAll('[data-fid]').forEach((row) => {
        const b = row.getBoundingClientRect();
        const bb = { left: b.left + window.scrollX, top: b.top + window.scrollY, right: b.right + window.scrollX, bottom: b.bottom + window.scrollY };
        if (!(bb.right < r.left || bb.left > r.right || bb.bottom < r.top || bb.top > r.bottom)) hits.push(row.getAttribute('data-fid'));
      });
      if (hits.length) selectIds(hits, true);
    };
    const up = () => { lassoRef.current = null; setLassoBox(null); window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    e.preventDefault();
  }
  function clearSel() { setSelIds(new Set()); lastPickRef.current = null; }
  // Toggle one file; shift+click selects the range from the last picked, using the
  // current on-screen order (what `orderedIds` passes in).
  function toggleSel(id, shift, orderedIds) {
    setSelIds((prev) => {
      const next = new Set(prev);
      if (shift && lastPickRef.current && orderedIds) {
        let a = orderedIds.indexOf(lastPickRef.current), b = orderedIds.indexOf(id);
        if (a > -1 && b > -1) { if (a > b) [a, b] = [b, a]; for (let i = a; i <= b; i++) next.add(orderedIds[i]); }
      } else {
        next.has(id) ? next.delete(id) : next.add(id);
      }
      return next;
    });
    lastPickRef.current = id;
  }
  function selectIds(ids, on = true) {
    setSelIds((prev) => { const next = new Set(prev); ids.forEach((id) => (on ? next.add(id) : next.delete(id))); return next; });
  }
  // Zip a set of files server-side and save them. On Chrome/Edge we open a native
  // "Save As" dialog so you CHOOSE the folder (e.g. a folder on your Desktop) — and
  // it must open on the click, BEFORE the (possibly slow) zip fetch, or the browser
  // blocks the picker. On other browsers (Safari) it falls back to Downloads.
  async function downloadZip(clientId, ids, filename) {
    const list = [...ids];
    if (!list.length) { setZipMsg('No files to download.'); return; }
    // 12/7/2026 Josh: "Entrance Video" (11 files, ~428MB) saved an EMPTY zip.
    // Vercel caps a function's response at ~4.5MB, so a server zip of videos
    // can never arrive — and Chrome's Save-As had already made the 0-byte file.
    // Over ~4MB we skip the zip and the picker and download each file straight
    // from R2 with its signed link, 1.5s apart (closer, Chrome drops some).
    const files = list.map((id) => mediaFiles.find((m) => m.id === id)).filter(Boolean);
    const totalBytes = files.reduce((n, m) => n + (Number(m.sizeBytes) || 0), 0);
    if (totalBytes > 4 * 1024 * 1024 || files.some((m) => m.isVideo)) {
      const direct = files.filter((m) => m.downloadUrl || m.url);
      if (!direct.length) { setZipMsg('Download failed: no download links — reload the page and try again.'); return; }
      setZipMsg(`Downloading ${direct.length} files one by one to your Downloads folder (${(totalBytes / (1024 * 1024)).toFixed(0)} MB — too big for one ZIP). If Chrome asks, choose "Allow" for multiple downloads.`);
      direct.forEach((m, i) => setTimeout(() => {
        const a = document.createElement('a');
        a.href = m.downloadUrl || m.url; a.download = m.filename || ''; a.rel = 'noopener';
        document.body.appendChild(a); a.click(); a.remove();
      }, i * 1500));
      return;
    }
    // Open the folder chooser FIRST — it must fire within the click gesture. On
    // Chrome/Edge this is a native "Save As" so you pick any folder (Desktop, etc.);
    // Safari has no picker, so there it falls back to the Downloads folder.
    let handle = null;
    if (typeof window !== 'undefined' && window.showSaveFilePicker) {
      try {
        handle = await window.showSaveFilePicker({
          suggestedName: filename,
          types: [{ description: 'ZIP archive', accept: { 'application/zip': ['.zip'] } }],
        });
      } catch (e) { if (e && e.name === 'AbortError') return; handle = null; } // cancelled → stop
    }
    setZipMsg('Zipping…'); setZipBusy(true);
    try {
      // Admin endpoints need the Supabase bearer token (same as the api() helper).
      const { data: sess } = await supabase.auth.getSession();
      const token = sess?.session?.access_token;
      const res = await fetch('/api/admin/media/download-zip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ clientId, ids: list }),
      });
      if (!res.ok) {
        let d = '';
        try { d = (await res.json()).error; } catch { try { d = await res.text(); } catch {} }
        throw new Error(`${(d || 'server error').slice(0, 200)} (HTTP ${res.status})`);
      }
      const blob = await res.blob();
      if (!blob || blob.size === 0) throw new Error('the server sent an empty file (0 bytes)');
      if (handle) {
        const w = await handle.createWritable(); await w.write(blob); await w.close();
      } else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = filename; a.rel = 'noopener';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 8000);
      }
      setZipMsg(`✓ Downloaded ${filename} (${(blob.size / (1024 * 1024)).toFixed(1)} MB)${handle ? '' : ' to your Downloads folder'}.`);
    } catch (err) {
      setZipMsg(`Download failed: ${err && err.message}`);
    }
    setZipBusy(false);
  }
  function downloadSelectedZip(clientId) {
    const ids = [...selIds];
    return downloadZip(clientId, ids, `photos_${ids.length}.zip`);
  }
  // Whole album/folder in one click.
  function downloadAlbumZip(clientId, name, list) {
    const safe = String(name || 'files').replace(/[^a-z0-9._-]+/gi, '_').replace(/^_+|_+$/g, '') || 'files';
    return downloadZip(clientId, list.map((m) => m.id), `${safe}.zip`);
  }

  // Reorder within a folder: swap two neighbours, then renumber the folder 1..n.
  function mediaMove(clientId, folderKey, id, dir) {
    const ids = mediaFiles.filter((m) => (m.folderPath || '') === folderKey).map((m) => m.id);
    const i = ids.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= ids.length) return;
    const next = ids.slice();
    [next[i], next[j]] = [next[j], next[i]];
    mediaAction(clientId, { action: 'renumber', ids: next });
  }

  // The client's submitted questionnaire. Cached per client; Refresh forces it.
  async function loadIntake(clientId, force = false) {
    if (!force && intakeClientId === clientId) return; // already have it (even if null)
    setIntakeLoading(true);
    try {
      const { intake } = await api(`/api/admin/intake?clientId=${clientId}`);
      setIntake(intake || null);
      setIntakeClientId(clientId);
    } catch (err) {
      setMErr(true);
      setMMsg(err.message);
    }
    setIntakeLoading(false);
  }

  // This client's photos (numbered 1..N in montage order) — powers range
  // validation, the live per-segment preview, and the numbered reference strip.
  async function loadProjPhotos(clientId, force = false) {
    if (!force && projPhotosClientId === clientId && projPhotos.length) return; // already have them
    // Switching to a different client → clear the reorder undo/redo history so a
    // move from one client can never be applied to another.
    if (projPhotosClientId !== clientId) { setUndoStack([]); setRedoStack([]); lastArrRef.current = null; histClientRef.current = clientId; }
    setProjPhotosLoading(true);
    try {
      const { photos } = await api(`/api/admin/montage/photos?clientId=${clientId}`);
      setProjPhotos((photos || []).filter((p) => !p.video));
      setProjVideos((photos || []).filter((p) => p.video));
      // Fresh links: whatever was flagged as unloadable gets another chance.
      projPhotosAtRef.current = Date.now();
      photosReloadingRef.current = false;
      setBrokenImgs({});
      setProjPhotosClientId(clientId);
      // Refresh + warm the cached full order (so the first drag is instant too).
      fullOrderRef.current = null; fullOrderClientRef.current = null;
      ensureFullOrder(clientId).catch(() => {});
    } catch (err) {
      setMErr(true);
      setMMsg(err.message);
    }
    setProjPhotosLoading(false);
  }

  // Turn a flat, ordered list of { id, album } into the shared-timeline payload
  // (top-level order + per-album order). An album becomes ONE top-level slot at
  // the position of its first photo; its photos keep the order they appear in.
  function arrangementFromFlat(items) {
    const top = [];
    const albums = {};
    const seen = new Set();
    for (const it of items) {
      if (it.album) {
        if (!seen.has(it.album)) { seen.add(it.album); top.push({ type: 'album', name: it.album }); }
        (albums[it.album] = albums[it.album] || []).push(it.id);
      } else {
        top.push({ type: 'media', id: it.id });
      }
    }
    return { top, albums };
  }

  // Which half of the hovered cell the cursor is over → where the clip lands.
  // Left half = drop BEFORE this clip; right half = drop AFTER it.
  function dropSide(e) {
    try { const r = e.currentTarget.getBoundingClientRect(); return (e.clientX - r.left) > r.width / 2 ? 'after' : 'before'; }
    catch { return 'before'; }
  }
  // Record the clip currently hovered while dragging (drives the green indicator
  // AND the drop). Kept in a ref too so the drop reads the freshest value even if
  // the release lands in a gap between cells.
  function setDropHover(o) { pcOverRef.current = o; setPcOver(o); }
  // Commit wherever the cursor last hovered a real clip — so a drop in the gap
  // between two clips still lands exactly beside the clip you were pointing at,
  // instead of falling through to "append to the end".
  function commitDrop(clientId, fallbackAlbum) {
    if (!pcDrag.current) return;
    const o = pcOverRef.current;
    if (o && o.id != null && o.id !== pcDrag.current.id) reorderByDrag(clientId, o.album || null, o.id, o.side);
    else reorderByDrag(clientId, fallbackAlbum || null, null); // nothing hovered → end of that group
  }

  // Move a whole ALBUM (every photo and video in it, in their order) so it sits
  // before or after another group. Same machinery as a photo drag: the cached
  // full timeline is edited locally, the screen updates at once, the save is
  // queued, and the move goes on the undo stack.
  async function reorderAlbumByDrag(clientId, drag, targetGroup, side) {
    albumDrag.current = null; setAlbumOver(null);
    if (!drag || !drag.ids || !drag.ids.length || !targetGroup || !targetGroup.photos.length) return;
    let full;
    try { full = (await ensureFullOrder(clientId)).slice(); }
    catch { setPcMsg('Could not load the order — try again.'); return; }
    const before = arrangementFromFlat(full);
    const moving = new Set(drag.ids);
    const block = full.filter((x) => moving.has(x.id));
    const rest = full.filter((x) => !moving.has(x.id));
    if (!block.length) { fullOrderRef.current = null; fullOrderClientRef.current = null; loadProjPhotos(clientId, true); return; }
    const tIds = targetGroup.photos.map((ph) => ph.id).filter((id) => !moving.has(id));
    let ti;
    if (side === 'before') { ti = rest.findIndex((x) => x.id === tIds[0]); if (ti < 0) ti = 0; }
    else { ti = rest.findIndex((x) => x.id === tIds[tIds.length - 1]); ti = ti < 0 ? rest.length : ti + 1; }
    rest.splice(ti, 0, ...block);
    fullOrderRef.current = rest; fullOrderClientRef.current = clientId;
    const after = arrangementFromFlat(rest);
    histClientRef.current = clientId;
    setUndoStack((st) => [...st, before].slice(-50));
    setRedoStack([]);
    lastArrRef.current = after;
    applyOrderToProjPhotos(rest);
    if (roOpen && roClientId === clientId) loadReorder(clientId, true);
    queueSave(clientId, after);
  }

  // Photo by its orange import number. Returns null for a blank/unknown number.
  function photoBySeq(seq) {
    const n = Number(String(seq).trim());
    if (!Number.isFinite(n) || n <= 0) return null;
    return projPhotos.find((ph) => Number(ph.importSeq) === n) || null;
  }

  // Swap pic for pic. Same machinery as a drag: edit the cached full timeline,
  // update the screen at once, queue the save, push undo. A photo "takes a
  // slot" = position AND album of that slot.
  async function swapPhotos(clientId, fromSeq, toSeq, mode) {
    const X = photoBySeq(fromSeq), Y = photoBySeq(toSeq);
    if (!X) return `No photo #${fromSeq}`;
    if (!Y) return `No photo #${toSeq}`;
    return swapPhotoObjs(clientId, X, Y, mode);
  }
  // Y = null → just move X to the Removed images album (Revise "Remove").
  async function swapPhotoObjs(clientId, X, Y, mode) {
    if (!X) return 'Photo not found';
    if (Y && X.id === Y.id) return 'Same photo twice';
    let full;
    try { full = (await ensureFullOrder(clientId)).slice(); }
    catch { return 'Could not load the order — try again.'; }
    const before = arrangementFromFlat(full);
    const xi = full.findIndex((x) => x.id === X.id);
    const yi = Y ? full.findIndex((x) => x.id === Y.id) : -1;
    if (xi < 0 || (Y && yi < 0)) {
      fullOrderRef.current = null; fullOrderClientRef.current = null;
      loadProjPhotos(clientId, true);
      return 'Order was stale — reloaded, try again.';
    }
    const xa = full[xi].album || null, ya = Y ? (full[yi].album || null) : null;
    if (!Y) {
      full.splice(xi, 1);
      full.push({ id: X.id, album: REMOVED_ALBUM });
    } else if (mode === 'remove') {
      full[xi] = { id: Y.id, album: xa };
      full.splice(yi, 1);
      full.push({ id: X.id, album: REMOVED_ALBUM });
    } else {
      full[xi] = { id: Y.id, album: xa };
      full[yi] = { id: X.id, album: ya };
    }
    fullOrderRef.current = full; fullOrderClientRef.current = clientId;
    const after = arrangementFromFlat(full);
    histClientRef.current = clientId;
    setUndoStack((st) => [...st, before].slice(-50));
    setRedoStack([]);
    lastArrRef.current = after;
    applyOrderToProjPhotos(full);
    if (roOpen && roClientId === clientId) loadReorder(clientId, true);
    queueSave(clientId, after);
    if (!Y || mode === 'remove') editPhoto(clientId, X.key, { removed: true });
    // No reload needed: applyOrderToProjPhotos carries each photo's new album,
    // so the grid regroups at once (Removed images appears as its own group).
    return '';
  }

  const PHOTO_DEF_E = { anchor: 'top', fit: 'fit', size: 100, removed: false, colorCorrect: false, mode: 'color', contrast: 100, saturation: 100, posX: null, posY: null };
  const photoStyleFor = (e) => {
            const pos = e.fit === 'fill'
              ? ((Number.isFinite(e.posX) && Number.isFinite(e.posY)) ? `${e.posX}% ${e.posY}%`
                 : e.anchor === 'top' ? '50% 0%' : e.anchor === 'bottom' ? '50% 100%' : e.anchor === 'left' ? '0% 50%' : e.anchor === 'right' ? '100% 50%' : '50% 50%')
              : 'center';
            // Auto color = one-tap enhance (a starting point to fine-tune with the
            // sliders): a brightness + contrast + saturation lift, multiplied on top
            // of the manual contrast/saturation. Now shown in the preview so On/Off
            // is visibly different (was omitted here → toggling looked identical).
            const cc = e.colorCorrect ? { b: 1.08, c: 1.14, s: 1.20 } : { b: 1, c: 1, s: 1 };
            let f = e.mode === 'bw' ? 'grayscale(1) ' : e.mode === 'sepia' ? 'sepia(.8) ' : '';
            const contrast = ((e.contrast || 100) / 100) * cc.c;
            const sat = (e.mode === 'bw' ? 0 : (e.saturation || 100) / 100) * cc.s;
            f += `brightness(${cc.b}) contrast(${contrast.toFixed(3)}) saturate(${sat.toFixed(3)})`;
            return { objectFit: e.fit === 'fill' ? 'cover' : 'contain', objectPosition: pos, transform: `scale(${(e.size || 100) / 100})`, filter: f };
          };
          // Learn a photo's real shape once, the first time its <img> decodes.
  const noteDimsFor = (key) => (ev) => {
            const t = ev.currentTarget;
            if (!t || !t.naturalWidth || !t.naturalHeight) return;
            setPhotoDims((d) => (d[key] ? d : { ...d, [key]: { w: t.naturalWidth, h: t.naturalHeight } }));
          };
          // The inline editor for ONE photo — opens directly under its
          // thumbnail on double-click. ‹ › move to the previous/next photo.
  // THE BIG PHOTO EDITOR, shared. Plain call = Edit Photos (edits persist on the
  // client). opts.rev = inside Revise (Josh 10/3: "when I select revise … could
  // I double click an image and crop, resize or color it?"): the edits live on
  // that revision's slot, go to the re-render, and ALSO to Edit Photos when
  // "Also apply to albums" is ticked. Crop / swap / rotate / replace / remove
  // are library actions, so they stay out of the Revise flavour.
  const photoEditorPanel = (selP, opts = {}) => {
            const rev = !!opts.rev;
            const clientId = opts.clientId;
            const e = rev ? { ...PHOTO_DEF_E, ...(opts.edits || {}) } : { ...PHOTO_DEF_E, ...(photoEdits.photos[selP.key] || {}) };
            const setE = (patch) => (rev ? opts.onEdit(patch) : editPhoto(clientId, selP.key, patch));
            const idx = rev ? opts.index : projPhotos.findIndex((p) => p.key === selP.key);
            const total = rev ? opts.total : projPhotos.length;
            const goto = (j) => { if (rev) { if (opts.goto) opts.goto(j); return; } if (j >= 0 && j < projPhotos.length) setSelKey(projPhotos[j].key); };
            const startDrag = (ev) => {
              if (e.fit !== 'fill') return;
              const r = ev.currentTarget.getBoundingClientRect();
              const px = Number.isFinite(e.posX) ? e.posX : (e.anchor === 'top' ? 0 : e.anchor === 'bottom' ? 100 : 50);
              const py = Number.isFinite(e.posY) ? e.posY : 50;
              bigDragRef.current = { sx: ev.clientX, sy: ev.clientY, px, py, w: r.width, h: r.height };
              try { ev.currentTarget.setPointerCapture(ev.pointerId); } catch (_) {}
            };
            const moveDrag = (ev) => {
              const d = bigDragRef.current; if (!d) return;
              const nx = Math.max(0, Math.min(100, d.px - (ev.clientX - d.sx) / d.w * 140));
              const ny = Math.max(0, Math.min(100, d.py - (ev.clientY - d.sy) / d.h * 140));
              setE({ posX: Math.round(nx), posY: Math.round(ny) });
            };
            const endDrag = () => { bigDragRef.current = null; };
            const arrow = (dir, disabled) => (
              <button type="button" onClick={() => goto(idx + dir)} disabled={disabled} aria-label={dir < 0 ? 'Previous photo' : 'Next photo'}
                style={{ position: 'absolute', top: '50%', [dir < 0 ? 'left' : 'right']: 8, transform: 'translateY(-50%)', zIndex: 4, width: 40, height: 40, borderRadius: '50%', border: 'none', background: disabled ? 'rgba(0,0,0,.25)' : 'rgba(0,0,0,.6)', color: '#fff', fontSize: 22, lineHeight: 1, cursor: disabled ? 'default' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{dir < 0 ? '‹' : '›'}</button>
            );
            return (
              <div style={{ gridColumn: '1 / -1', border: '1px solid var(--line)', borderRadius: 10, padding: 12, margin: '4px 0 8px', background: 'rgba(127,127,127,0.04)' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 10 }}>
                  <strong style={{ fontSize: 13 }}>{rev ? 'Editing slot' : 'Editing photo'} {selP.index}{' '}
                    <span style={{ color: 'var(--muted)', fontWeight: 400 }}>· {selP.filename}</span></strong>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                    <span style={{ fontSize: 12, color: 'var(--muted)' }}>{rev ? (opts.alsoAlbums ? 'This revision + Edit Photos' : 'This revision only') : editsSaving ? 'Saving…' : editsSaved ? 'Saved' : ''}</span>
                    <button type="button" className="linklike" onClick={() => (rev ? opts.onClose() : setSelKey(null))}>Close ✕</button>
                  </span>
                </div>
                <div
                  onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag}
                  style={{ position: 'relative', width: '100%', maxWidth: 720, margin: '0 auto', aspectRatio: '16 / 9', background: '#000', borderRadius: 10, overflow: 'hidden', containerType: 'size', cursor: e.fit === 'fill' ? 'grab' : 'default' }}
                >
                  <img src={(selP.clientCrop && e.useOriginal && selP.originalUrl) ? selP.originalUrl : selP.url}
                    alt={selP.filename} draggable={false} onLoad={noteDimsFor(selP.key)}
                    style={{ width: '100%', height: '100%', userSelect: 'none', ...photoStyleFor(e) }} />
                  {arrow(-1, idx <= 0)}
                  {arrow(1, idx >= total - 1)}
                  <span style={{ position: 'absolute', top: 8, left: 8, fontSize: 11, background: 'rgba(0,0,0,.6)', color: '#fff', padding: '2px 8px', borderRadius: 6 }}>Photo {selP.index} of {total}</span>
                  <span style={{ position: 'absolute', bottom: 8, left: '50%', transform: 'translateX(-50%)', fontSize: 11, background: 'rgba(0,0,0,.6)', color: '#e9dcc0', padding: '3px 10px', borderRadius: 6 }}>
                    {e.fit === 'fill' ? 'Fill — drag the photo to position it' : 'Fit — whole photo, nothing cropped'}
                  </span>
                </div>
                {/* THE CLIENT CROPPED THIS ONE. Josh wanted to know before he
                    starts reframing it — "so that I know not to change it and the
                    montage knows to keep it as is" — with a way out for a look
                    that needs the full frame. The override is PER MONTAGE: it
                    never touches what the client saved, so their crop is still
                    there for the next one. */}
                {!rev && selP.clientCrop && (
                  <div style={{ maxWidth: 720, margin: '12px auto 0', border: '1px solid rgba(255,212,121,0.45)',
                    background: 'rgba(255,212,121,0.07)', borderRadius: 9, padding: '9px 12px' }}>
                    <div style={{ fontSize: 12, color: '#ffd479', fontWeight: 600 }}>
                      {selP.cropBy === 'admin' ? 'Cropped by you' : 'Cropped by the client'}{selP.cropRatio ? ` to ${selP.cropRatio}` : ''}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 7, flexWrap: 'wrap' }}>
                      <button type="button" className={!e.useOriginal ? 'btn-primary' : 'btn-ghost'} style={{ padding: '4px 10px', fontSize: 11 }}
                        onClick={() => setE({ useOriginal: false })}>Use their crop</button>
                      <button type="button" className={e.useOriginal ? 'btn-primary' : 'btn-ghost'} style={{ padding: '4px 10px', fontSize: 11 }}
                        onClick={() => setE({ useOriginal: true })}>Use the full original</button>
                      <span style={{ fontSize: 11, color: 'var(--muted)' }}>
                        This montage only — the crop itself is untouched.
                      </span>
                    </div>
                  </div>
                )}
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center', maxWidth: 720, margin: '12px auto 0', fontSize: 12, color: 'var(--muted)' }}>
                  {!rev && (
                  <div style={{ border: '1px solid var(--line)', borderRadius: 9, padding: '7px 10px', display: 'flex', alignItems: 'center', gap: 8 }}>Crop
                    <button type="button" className={selP.clientCrop ? 'btn-primary' : 'btn-ghost'} style={{ padding: '4px 8px', fontSize: 11 }}
                      title="Drag a 16:9 or 9:16 window over the photo. The original is kept."
                      onClick={() => setCropFor(selP)}>{selP.clientCrop ? `Cropped${selP.cropRatio ? ` ${selP.cropRatio}` : ''} · edit ⤢` : 'Drag to crop ⤢'}</button>
                  </div>
                  )}
                  <div style={{ border: '1px solid var(--line)', borderRadius: 9, padding: '7px 10px', display: 'flex', alignItems: 'center', gap: 8 }}>Framing
                    {['top', 'center', 'bottom'].map((a) => (
                      <button key={a} type="button" className={e.anchor === a && e.fit === 'fill' && !Number.isFinite(e.posX) ? 'btn-primary' : 'btn-ghost'} style={{ padding: '4px 8px', fontSize: 11 }}
                        onClick={() => setE({ anchor: a, fit: 'fill', posX: null, posY: null })}>{a[0].toUpperCase() + a.slice(1)}</button>
                    ))}
                  </div>
                  <div style={{ border: '1px solid var(--line)', borderRadius: 9, padding: '7px 10px', display: 'flex', alignItems: 'center', gap: 8 }}>Fit
                    <button type="button" className={e.fit === 'fill' ? 'btn-primary' : 'btn-ghost'} style={{ padding: '4px 8px', fontSize: 11 }} onClick={() => setE({ fit: 'fill' })}>Fill</button>
                    <button type="button" className={e.fit === 'fit' ? 'btn-primary' : 'btn-ghost'} style={{ padding: '4px 8px', fontSize: 11 }} onClick={() => setE({ fit: 'fit' })}>Fit</button>
                    <span style={{ marginLeft: 6 }}>Size</span>
                    <input type="range" min="60" max="140" step="5" value={e.size || 100} style={{ width: 110 }} onChange={(ev) => setE({ size: Number(ev.target.value) })} />
                    <span style={{ display: 'inline-block', minWidth: 40 }}>{e.size || 100}%</span>
                  </div>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center', maxWidth: 720, margin: '10px auto 0', fontSize: 12, color: 'var(--muted)' }}>
                  <div style={{ border: '1px solid var(--line)', borderRadius: 9, padding: '7px 10px', display: 'flex', alignItems: 'center', gap: 8 }}>Look
                    {[['color', 'Colour'], ['bw', 'B&W'], ['sepia', 'Sepia']].map((mm) => (
                      <button key={mm[0]} type="button" className={e.mode === mm[0] ? 'btn-primary' : 'btn-ghost'} style={{ padding: '4px 8px', fontSize: 11 }} onClick={() => setE({ mode: mm[0] })}>{mm[1]}</button>
                    ))}
                  </div>
                  <div style={{ border: '1px solid var(--line)', borderRadius: 9, padding: '7px 10px', display: 'flex', alignItems: 'center', gap: 8 }}>Contrast
                    <input type="range" min="50" max="200" step="2" value={e.contrast || 100} style={{ width: 100 }} onChange={(ev) => setE({ contrast: Number(ev.target.value) })} />
                    <span style={{ display: 'inline-block', minWidth: 40 }}>{e.contrast || 100}%</span>
                    <span style={{ marginLeft: 8 }}>Saturation</span>
                    <input type="range" min="0" max="200" step="5" value={e.saturation || 100} style={{ width: 100 }} onChange={(ev) => setE({ saturation: Number(ev.target.value) })} />
                    <span style={{ display: 'inline-block', minWidth: 40 }}>{e.saturation || 100}%</span>
                  </div>
                  <div style={{ border: '1px solid var(--line)', borderRadius: 9, padding: '7px 10px', display: 'flex', alignItems: 'center', gap: 8 }}>Auto color
                    <button type="button" className={!e.colorCorrect ? 'btn-primary' : 'btn-ghost'} style={{ padding: '4px 8px', fontSize: 11 }} onClick={() => setE({ colorCorrect: false })}>Off</button>
                    <button type="button" className={e.colorCorrect ? 'btn-primary' : 'btn-ghost'} style={{ padding: '4px 8px', fontSize: 11 }} onClick={() => setE({ colorCorrect: true })}>On</button>
                  </div>
                  {/* BORDER LIVES IN CHOOSE STYLE ONLY. Josh 2026-09-11: "I think
                      I've made it too confusing on myself. Let's remove the Border
                      button from Edit Photos and only have it in the montage maker"
                      — one place to set it, per montage, so a chosen colour can no
                      longer be silently outranked by a setting somewhere else. */}
                  {!rev && selP.importSeq != null && (() => {
                    const Y = photoBySeq(edSwap.to);
                    const ready = Y && Y.id !== selP.id && !edSwap.busy;
                    const go = async () => {
                      if (!ready) return;
                      setEdSwap((u) => ({ ...u, busy: true, msg: '' }));
                      const err = await swapPhotos(clientId, selP.importSeq, edSwap.to, edSwap.mode);
                      setEdSwap((u) => ({ ...u, busy: false, to: err ? u.to : '', msg: err || 'Done' }));
                      if (!err) setSelKey(Y.key); // follow the photo now in this slot
                    };
                    return (
                      <div style={{ border: '1px solid #1e4fd6', borderRadius: 8, padding: '6px 10px', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
                        <span style={{ letterSpacing: '.06em', color: 'var(--muted)', fontSize: 11 }}>REPLACE THIS PHOTO (#{String(selP.importSeq).padStart(3, '0')})</span>
                        <span>with #</span>
                        <input value={edSwap.to} onChange={(e) => setEdSwap((u) => ({ ...u, to: e.target.value, msg: '' }))} onKeyDown={(e) => { if (e.key === 'Enter') go(); }} placeholder="087" style={{ width: 60, fontWeight: 900, color: '#f5a623', textAlign: 'center' }} />
                        <button type="button" className="btn-primary" style={{ padding: '4px 10px', fontSize: 12 }} disabled={!ready} onClick={go}>{edSwap.busy ? 'Working…' : 'Replace'}</button>
                        {Y && <img src={Y.url} alt="" style={{ width: 44, height: 32, objectFit: 'cover', borderRadius: 4, border: '1px solid var(--line)' }} />}
                        {Y && <span style={{ color: 'var(--muted)', maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{Y.filename}{Y.album ? ` · ${Y.album}` : ''}</span>}
                        <label style={{ cursor: 'pointer' }}><input type="radio" name="edswapmode" checked={edSwap.mode === 'trade'} onChange={() => setEdSwap((u) => ({ ...u, mode: 'trade' }))} /> Trade places</label>
                        <label style={{ cursor: 'pointer' }}><input type="radio" name="edswapmode" checked={edSwap.mode === 'remove'} onChange={() => setEdSwap((u) => ({ ...u, mode: 'remove' }))} /> Remove original → <span style={{ color: '#ff6b6b' }}>{REMOVED_ALBUM}</span></label>
                        {edSwap.msg && <span style={{ color: edSwap.msg === 'Done' ? '#22c55e' : '#f5a623' }}>{edSwap.msg}</span>}
                      </div>
                    );
                  })()}
                  {!rev && (
                  <div style={{ marginLeft: 'auto', display: 'flex', gap: 12 }}>
                    <button type="button" className="linklike" style={{ fontSize: 12 }} disabled={rotatingKey === selP.key} title="Rotate this photo 90°" onClick={() => rotateProjPhoto(clientId, selP.key)}>{rotatingKey === selP.key ? 'Rotating…' : 'Rotate ↻'}</button>
                    <a href={selP.downloadUrl || selP.url} download={selP.filename} className="linklike" style={{ fontSize: 12 }}>Download</a>
                    <button type="button" className="linklike" style={{ fontSize: 12 }} disabled={replacing === selP.key} onClick={() => { replaceKeyRef.current = selP.key; if (replaceInputRef.current) replaceInputRef.current.click(); }}>{replacing === selP.key ? 'Uploading…' : 'Replace'}</button>
                    <button type="button" className="linklike" style={{ fontSize: 12 }} onClick={() => setE({ removed: !e.removed })}>{e.removed ? 'Restore' : 'Remove'}</button>
                  </div>
                  )}
                </div>
              </div>
            );
          };

  // Load the client's FULL timeline order (photos + videos) once and cache it.
  // Everything after is done locally, so drags are instant.
  async function ensureFullOrder(clientId) {
    if (fullOrderClientRef.current === clientId && fullOrderRef.current) return fullOrderRef.current;
    const { files, boxes } = await api(`/api/admin/media?clientId=${clientId}`);
    const media = (files || []).filter((f) => !f.hidden);
    const bx = (boxes || []).filter((b) => !b.hidden_at).map((b) => ({ name: b.name, position: b.position }));
    const { structure } = buildTimeline(media, bx);
    const list = [];
    for (const n of structure) {
      if (n.type === 'media') list.push({ id: n.item.id, album: null });
      else for (const it of n.items) list.push({ id: it.id, album: n.name });
    }
    fullOrderRef.current = list; fullOrderClientRef.current = clientId;
    return list;
  }

  // Flatten an arrangement back into an ordered [{id, album}] list.
  function flattenArrangement(arr) {
    const list = [];
    for (const t of (arr.top || [])) {
      if (t.type === 'media') list.push({ id: t.id, album: null });
      else if (t.type === 'album') for (const id of (arr.albums?.[t.name] || [])) list.push({ id, album: t.name });
    }
    return list;
  }

  // Reorder the on-screen photos to match `order` — no network, no reload.
  function applyOrderToProjPhotos(order) {
    setProjPhotos((cur) => {
      const byId = new Map(cur.map((p) => [p.id, p]));
      const next = [];
      const used = new Set();
      for (const it of order) { const p = byId.get(it.id); if (p) { next.push({ ...p, album: it.album || null }); used.add(it.id); } }
      for (const p of cur) if (!used.has(p.id)) next.push(p); // safety: keep any stragglers
      return next.map((p, i) => ({ ...p, index: i + 1 }));
    });
  }

  // Save an arrangement in the background, chained so rapid moves never race.
  function queueSave(clientId, arr) {
    setPcMsg('Saving…');
    const run = async () => {
      try {
        await api('/api/admin/media', { method: 'POST', body: JSON.stringify({ clientId, action: 'setArrangement', top: arr.top, albums: arr.albums }) });
        setPcMsg('Saved ✓'); setTimeout(() => setPcMsg((m) => (m === 'Saved ✓' ? '' : m)), 1200);
      } catch {
        setPcMsg('Could not save — reloading…');
        fullOrderRef.current = null; fullOrderClientRef.current = null;
        loadProjPhotos(clientId, true);
        if (roOpen && roClientId === clientId) loadReorder(clientId, true);
      }
    };
    saveChainRef.current = (saveChainRef.current || Promise.resolve()).then(run, run);
  }

  // Apply a whole-timeline arrangement to the screen instantly + queue the save
  // (used by undo/redo). Keeps the cache + on-screen order in lock-step.
  function applyArrangementLocal(clientId, arr) {
    const order = flattenArrangement(arr);
    fullOrderRef.current = order; fullOrderClientRef.current = clientId;
    lastArrRef.current = arr;
    applyOrderToProjPhotos(order);
    if (roOpen && roClientId === clientId) loadReorder(clientId, true);
    queueSave(clientId, arr);
  }

  // Move the dragged photo relative to `targetId` (`side` = 'before' | 'after'),
  // or to the END of `destAlbum`'s group when targetId is null. Applies instantly
  // to the cached FULL timeline (photos AND videos keep their slots) and the
  // screen, then saves in the background.
  async function reorderByDrag(clientId, destAlbum, targetId, side) {
    const drag = pcDrag.current;
    setPcOver(null); pcOverRef.current = null; pcDrag.current = null;
    if (!drag || !drag.id) return;
    let full;
    try { full = (await ensureFullOrder(clientId)).slice(); }
    catch { setPcMsg('Could not load the order — try again.'); return; }
    const before = arrangementFromFlat(full); // snapshot for undo
    const di = full.findIndex((x) => x.id === drag.id);
    if (di < 0) { // cache stale → refetch next time
      fullOrderRef.current = null; fullOrderClientRef.current = null;
      loadProjPhotos(clientId, true);
      return;
    }
    const [moved] = full.splice(di, 1);
    moved.album = destAlbum || null;
    let ti;
    if (targetId != null) {
      ti = full.findIndex((x) => x.id === targetId);
      if (ti < 0) ti = full.length;
      else if (side === 'after') ti += 1;
    } else if (destAlbum) {
      // Dropped into an album's open space → end of THAT album's run (keeps it contiguous).
      let last = -1;
      for (let i = 0; i < full.length; i++) if (full[i].album === destAlbum) last = i;
      ti = last >= 0 ? last + 1 : full.length;
    } else {
      ti = full.length; // loose area → end of the timeline
    }
    full.splice(ti, 0, moved);
    fullOrderRef.current = full; fullOrderClientRef.current = clientId;
    const after = arrangementFromFlat(full);
    // History for undo.
    histClientRef.current = clientId;
    setUndoStack((s) => [...s, before].slice(-50));
    setRedoStack([]);
    lastArrRef.current = after;
    // Instant on-screen update, then background save.
    applyOrderToProjPhotos(full);
    if (roOpen && roClientId === clientId) loadReorder(clientId, true);
    queueSave(clientId, after);
  }

  function undoOrder(clientId) {
    if (!undoStack.length) return;
    const prev = undoStack[undoStack.length - 1];
    setUndoStack((s) => s.slice(0, -1));
    if (lastArrRef.current) setRedoStack((s) => [...s, lastArrRef.current]);
    applyArrangementLocal(clientId, prev);
  }
  function redoOrder(clientId) {
    if (!redoStack.length) return;
    const next = redoStack[redoStack.length - 1];
    setRedoStack((s) => s.slice(0, -1));
    if (lastArrRef.current) setUndoStack((s) => [...s, lastArrRef.current]);
    applyArrangementLocal(clientId, next);
  }

  // Load this client's saved photo edits (defaults if none yet).
  async function loadPhotoEdits(clientId) {
    if (editsClientId === clientId) return;
    try {
      const { edits } = await api(`/api/admin/montage/photo-edits?clientId=${clientId}`);
      setPhotoEdits(edits && edits.photos ? { albumBorders: {}, ...edits } : { photos: {}, colorCorrect: false, albumBorders: {} });
    } catch {
      setPhotoEdits({ photos: {}, colorCorrect: false, albumBorders: {} });
    }
    setEditsClientId(clientId);
    setEditsSaved(false);
  }

  // Debounced persist — the edits are refresh-proof and shared by every render.
  function persistEdits(clientId, next) {
    setEditsSaving(true);
    setEditsSaved(false);
    if (editsTimer.current) clearTimeout(editsTimer.current);
    editsTimer.current = setTimeout(() => {
      api('/api/admin/montage/photo-edits', {
        method: 'POST',
        body: JSON.stringify({ clientId, edits: next }),
      })
        .then(() => { setEditsSaving(false); setEditsSaved(true); })
        .catch(() => setEditsSaving(false));
    }, 500);
  }

  // Rotate a montage photo's ACTUAL stored image 90° (by r2_key), then reload the
  // project photos so the editor preview + montage pick up the new orientation.
  async function rotateProjPhoto(clientId, key) {
    setRotatingKey(key);
    try {
      await api('/api/admin/media', { method: 'POST', body: JSON.stringify({ clientId, action: 'rotate', key }) });
      await loadProjPhotos(clientId, true);
    } catch { /* best-effort; the reload reflects the result */ }
    setRotatingKey(null);
  }

  // ---- Admin timeline reorder (mirrors the client's tap-to-move) ----
  async function loadReorder(clientId, force = false) {
    if (!force && roClientId === clientId && roTl.length) return;
    setRoLoading(true); setRoMsg('');
    try {
      const { files, boxes } = await api(`/api/admin/media?clientId=${clientId}`);
      const media = (files || []).filter((f) => !f.hidden);
      const bx = (boxes || []).filter((b) => !b.hidden_at).map((b) => ({ name: b.name, position: b.position }));
      const { structure } = buildTimeline(media, bx);
      setRoTl(structure);
      setRoClientId(clientId);
    } catch { setRoMsg('Could not load photos.'); }
    setRoLoading(false);
  }
  const roIdOf = (n) => (n.type === 'media' ? n.item.id : n.name);
  function roDetach(work) {
    if (roPick.scope === 'top') {
      const i = work.findIndex((n) => roIdOf(n) === roPick.id);
      const [node] = work.splice(i, 1);
      return { removedFrom: { top: true, idx: i }, node };
    }
    const ai = work.findIndex((n) => n.type === 'album' && n.name === roPick.album);
    const album = { ...work[ai], items: work[ai].items.slice() };
    const j = album.items.findIndex((m) => m.id === roPick.id);
    const [m] = album.items.splice(j, 1);
    work[ai] = album;
    return { removedFrom: { album: roPick.album, idx: j }, node: { type: 'media', item: m } };
  }
  async function roCommit(work) {
    setRoTl(work); setRoPick(null);
    const top = work.map((n) => (n.type === 'media' ? { type: 'media', id: n.item.id } : { type: 'album', name: n.name }));
    const albums = {};
    work.forEach((n) => { if (n.type === 'album') albums[n.name] = n.items.map((m) => m.id); });
    setRoSaving(true); setRoMsg('');
    try {
      await api('/api/admin/media', { method: 'POST', body: JSON.stringify({ clientId: roClientId, action: 'setArrangement', top, albums }) });
      setRoMsg('Saved ✓');
      if (projPhotosClientId === roClientId) loadProjPhotos(roClientId, true); // refresh the montage strip/order
    } catch { setRoMsg('Could not save the order.'); }
    setRoSaving(false);
    setTimeout(() => setRoMsg(''), 2000);
  }
  function roDropTop(pos) {
    if (!roPick) return;
    const work = roTl.slice();
    const { removedFrom, node } = roDetach(work);
    let p = pos;
    if (removedFrom.top && removedFrom.idx < pos) p -= 1;
    work.splice(p, 0, node);
    roCommit(work);
  }
  function roDropInAlbum(albumName, pos) {
    if (!roPick || roPick.kind === 'album') return; // albums can't nest
    const work = roTl.slice();
    const { removedFrom, node } = roDetach(work);
    let p = pos;
    if (removedFrom.album === albumName && removedFrom.idx < pos) p -= 1;
    const ti = work.findIndex((n) => n.type === 'album' && n.name === albumName);
    if (ti < 0) return;
    const album = { ...work[ti], items: work[ti].items.slice() };
    album.items.splice(p, 0, node.item);
    work[ti] = album;
    roCommit(work);
  }
  function roMoveOut(albumName) {
    if (!roPick || roPick.scope !== 'album' || roPick.album !== albumName) return;
    const work = roTl.slice();
    const { node } = roDetach(work);
    const ai = work.findIndex((n) => n.type === 'album' && n.name === albumName);
    work.splice(ai + 1, 0, node);
    roCommit(work);
  }
  function roToggleOpen(name) {
    setRoOpenAlbums((prev) => { const s = new Set(prev); if (s.has(name)) s.delete(name); else s.add(name); return s; });
    setRoPick(null);
  }
  function roPickToggle(p) {
    setRoPick((cur) => (cur && cur.scope === p.scope && (cur.album || null) === (p.album || null) && cur.id === p.id ? null : p));
  }

  // ---- Reorder UI (tap-to-move track; mirrors the client's Uploader) ----
  function roGap(k, live, onDrop) {
    return (
      <div
        key={k}
        onClick={live ? (e) => { e.stopPropagation(); onDrop(); } : undefined}
        onDragOver={live ? (e) => e.preventDefault() : undefined}
        onDrop={live ? (e) => { e.preventDefault(); e.stopPropagation(); onDrop(); } : undefined}
        style={{
          flex: '0 0 auto', width: live ? 22 : 8, alignSelf: 'stretch', minHeight: 74,
          margin: '0 2px', borderRadius: 6, cursor: live ? 'pointer' : 'default',
          background: live ? 'repeating-linear-gradient(45deg,rgba(56,182,255,.25) 0 6px,transparent 6px 12px)' : 'transparent',
          border: live ? '1.5px dashed #38b6ff' : 'none',
        }}
      />
    );
  }
  function roMediaCard(m, num, scope, album) {
    const isVideo = (m.contentType || '').startsWith('video');
    const isPk = roPick && roPick.scope === scope && (roPick.album || null) === (album || null) && roPick.id === m.id;
    return (
      <div
        key={`${scope}:${album || ''}:${m.id}`}
        draggable
        onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', m.id); } catch { /* older */ } setRoPick({ scope, album: album || null, id: m.id, kind: 'media' }); }}
        onDragEnd={() => setRoPick((cur) => (cur && cur.id === m.id ? null : cur))}
        onClick={(e) => { e.stopPropagation(); roPickToggle({ scope, album: album || null, id: m.id, kind: 'media' }); }}
        title={`${m.filename} — drag to reorder, or tap then tap a gap`}
        style={{
          position: 'relative', flex: '0 0 auto', width: 96, cursor: 'grab',
          border: isPk ? '2px solid #38b6ff' : '2px solid transparent', borderRadius: 10, overflow: 'hidden',
          boxShadow: isPk ? '0 0 0 3px rgba(56,182,255,.3)' : 'none', background: '#0a0f18',
        }}
      >
        <div style={{ width: '100%', height: 72, background: '#050505', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          {isVideo || !m.url
            ? <span style={{ color: '#9fb3c8', fontSize: 12, fontWeight: 700 }}>{isVideo ? '▶ Video' : '📄'}</span>
            : <img src={m.url} alt={m.filename} loading="lazy" draggable={false} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />}
        </div>
        <span style={{ position: 'absolute', top: 4, left: 4, background: 'rgba(0,0,0,.72)', color: '#fff', fontSize: 11, fontWeight: 800, padding: '1px 6px', borderRadius: 8 }}>{num}</span>
        {m.importSeq != null && <span title={`Import #${String(m.importSeq).padStart(3, '0')} — permanent reference number`} style={{ position: 'absolute', top: 52, left: 4, background: '#f5a623', color: '#241700', fontSize: 10, fontWeight: 900, letterSpacing: '.3px', padding: '1px 5px', borderRadius: 5, boxShadow: '0 1px 3px rgba(0,0,0,.5)' }}>{String(m.importSeq).padStart(3, '0')}</span>}
        <div style={{ fontSize: 9, color: '#7d8ea0', padding: '2px 4px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{m.filename}</div>
      </div>
    );
  }
  function roAlbumBlock(node) {
    const name = node.name;
    const count = node.items.length;
    const isOpen = roOpenAlbums.has(name);
    const pickedIsMedia = roPick && roPick.kind === 'media';
    const isPk = roPick && roPick.scope === 'top' && roPick.kind === 'album' && roPick.id === name;

    if (!isOpen) {
      return (
        <div
          key={name}
          onDragOver={(e) => { if (pickedIsMedia) e.preventDefault(); }}
          onDrop={(e) => { if (pickedIsMedia) { e.preventDefault(); e.stopPropagation(); roDropInAlbum(name, count); } }}
          onClick={(e) => {
            e.stopPropagation();
            if (pickedIsMedia) roDropInAlbum(name, count);          // drop picked photo into this album (end)
            else if (isPk) setRoPick(null);                          // tap picked album again = cancel
            else if (!roPick) roPickToggle({ scope: 'top', album: null, id: name, kind: 'album' }); // pick album to relocate
            else setRoPick(null);
          }}
          style={{
            flex: '0 0 auto', width: 150, cursor: 'pointer', padding: 10, borderRadius: 12, color: '#eae6f0',
            border: isPk ? '2px solid #7c5cff' : (pickedIsMedia ? '2px dashed #7c5cff' : '2px solid rgba(124,92,255,.5)'),
            background: 'linear-gradient(160deg,rgba(124,92,255,.18),rgba(124,92,255,.05))',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 800, fontSize: 13 }}>📁 {name}</div>
          <div style={{ fontSize: 11, color: '#b9a9e6', margin: '2px 0 6px' }}>{count} item{count === 1 ? '' : 's'}</div>
          <div style={{ display: 'flex', gap: 2, height: 34, overflow: 'hidden' }}>
            {node.items.slice(0, 4).map((m, i) => (
              <span key={i} style={{ flex: 1, borderRadius: 4, background: (m.contentType || '').startsWith('video') ? '#050505' : `center/cover no-repeat url('${m.url}')` }} />
            ))}
          </div>
          {pickedIsMedia
            ? <div style={{ fontSize: 11, color: '#c9b8ff', marginTop: 6, fontWeight: 700 }}>＋ tap to add here</div>
            : <button type="button" onClick={(e) => { e.stopPropagation(); roToggleOpen(name); }} style={{ marginTop: 6, fontSize: 11, background: 'transparent', border: '1px solid rgba(124,92,255,.5)', color: '#d8ccff', borderRadius: 8, padding: '3px 8px', cursor: 'pointer' }}>⤢ open</button>}
        </div>
      );
    }

    // open album — inline lane with its own gaps
    const laneLive = pickedIsMedia;
    const lane = [];
    lane.push(roGap(`${name}-lg0`, laneLive, () => roDropInAlbum(name, 0)));
    node.items.forEach((m, j) => {
      lane.push(roMediaCard(m, j + 1, 'album', name));
      lane.push(roGap(`${name}-lg${j + 1}`, laneLive, () => roDropInAlbum(name, j + 1)));
    });
    return (
      <div key={name} onClick={(e) => e.stopPropagation()} style={{ flex: '0 0 auto', padding: 10, borderRadius: 12, border: '2px solid rgba(124,92,255,.6)', background: 'rgba(124,92,255,.06)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
          <span style={{ fontWeight: 800, color: '#eae6f0' }}>📁 {name}</span>
          <span style={{ fontSize: 11, color: '#b9a9e6' }}>{count} item{count === 1 ? '' : 's'}</span>
          {roPick && roPick.scope === 'album' && roPick.album === name && (
            <button type="button" onClick={(e) => { e.stopPropagation(); roMoveOut(name); }} style={{ fontSize: 11, background: 'rgba(56,182,255,.15)', border: '1px solid #38b6ff', color: '#cfe6ff', borderRadius: 8, padding: '3px 8px', cursor: 'pointer' }}>⤴ Move out</button>
          )}
          <button type="button" onClick={(e) => { e.stopPropagation(); roToggleOpen(name); }} style={{ marginLeft: 'auto', fontSize: 11, background: 'rgba(124,92,255,.2)', border: '1px solid rgba(124,92,255,.5)', color: '#e6dcff', borderRadius: 8, padding: '3px 10px', cursor: 'pointer' }}>Done ✓</button>
        </div>
        {count === 0 && !laneLive
          ? <div style={{ fontSize: 12, color: '#9fb3c8', padding: '8px 4px' }}>Empty — pick a photo from the timeline, then tap here to add it.</div>
          : <div style={{ display: 'flex', alignItems: 'stretch', overflowX: 'auto', paddingBottom: 2 }}>{lane}</div>}
      </div>
    );
  }
  function renderReorder(c) {
    const els = [];
    const topLive = !!roPick;
    let n = 0;
    els.push(roGap('rtg0', topLive, () => roDropTop(0)));
    roTl.forEach((node, idx) => {
      if (node.type === 'media') { n += 1; els.push(roMediaCard(node.item, n, 'top')); }
      else els.push(roAlbumBlock(node));
      els.push(roGap(`rtg${idx + 1}`, topLive, () => roDropTop(idx + 1)));
    });
    return (
      <div style={{ marginTop: 12, border: '1px solid #24304a', borderRadius: 12, background: '#0d1420', padding: 12 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8, flexWrap: 'wrap' }}>
          <strong style={{ color: '#cfe0f5', fontSize: 13 }}>Reorder timeline</strong>
          <span style={{ fontSize: 12, color: '#8ea3bd' }}>Tap a photo or album to pick it up, then tap a striped gap to drop it. Changes save automatically and sync to the client’s portal.</span>
          {roLoading && <span style={{ fontSize: 12, color: '#8ea3bd' }}>Loading…</span>}
          {roSaving && <span style={{ fontSize: 12, color: '#8ea3bd' }}>Saving…</span>}
          {roMsg && <span style={{ fontSize: 12, color: roMsg.includes('Could not') ? '#ff9a9a' : '#6ee7a0', fontWeight: 700 }}>{roMsg}</span>}
          <button type="button" onClick={() => loadReorder(c.id, true)} style={{ marginLeft: 'auto', fontSize: 12, background: 'transparent', border: '1px solid #24304a', color: '#9fb3c8', borderRadius: 8, padding: '4px 10px', cursor: 'pointer' }}>↻ Refresh</button>
        </div>
        {roTl.length === 0 && !roLoading
          ? <div style={{ fontSize: 12, color: '#8ea3bd', padding: 8 }}>No photos to arrange yet.</div>
          : <div style={{ display: 'flex', alignItems: 'stretch', overflowX: 'auto', padding: '4px 0', minHeight: 96 }}>{els}</div>}
        {roPick && (
          <div style={{ marginTop: 8, fontSize: 12, color: '#38b6ff' }}>
            Picked {roPick.kind === 'album' ? `album “${roPick.id}”` : 'a photo'} — tap a striped gap to place it{roPick.scope === 'album' ? ', or ⤴ Move out to the timeline' : ''}.{' '}
            <button type="button" onClick={() => setRoPick(null)} style={{ background: 'transparent', border: 'none', color: '#9fb3c8', textDecoration: 'underline', cursor: 'pointer', fontSize: 12 }}>Cancel</button>
          </div>
        )}
      </div>
    );
  }

  // Set an ALBUM's border — every photo in it, unless that photo has been given
  // its own border more recently. Stamping with Date.now() is what makes Josh's
  // "most recent choice prevails" work in both directions; see lib/photoBorder.js.
  function setAlbumBorder(clientId, album, patch) {
    setPhotoEdits((prev) => {
      const k = album || '';
      const cur = (prev.albumBorders || {})[k] || { ...BORDER_DEFAULT };
      const next = {
        ...prev,
        albumBorders: { ...(prev.albumBorders || {}), [k]: { ...cur, ...patch, at: Date.now() } },
      };
      persistEdits(clientId, next);
      return next;
    });
  }

  // Set ONE photo's border. Same stamp, so this now outranks the album's setting
  // for this photo — until the album is set again.
  function setPhotoBorder(clientId, key, patch) {
    setPhotoEdits((prev) => {
      const cur = (prev.photos[key] || {}).border || { ...BORDER_DEFAULT };
      const nextPhoto = { ...(prev.photos[key] || {}), border: { ...cur, ...patch, at: Date.now() } };
      const next = { ...prev, photos: { ...prev.photos, [key]: nextPhoto } };
      persistEdits(clientId, next);
      return next;
    });
  }

  // Hand this photo back to its album's border by forgetting its own entry.
  function clearPhotoBorder(clientId, key) {
    setPhotoEdits((prev) => {
      const cur = prev.photos[key];
      if (!cur || !cur.border) return prev;
      const nextPhoto = { ...cur, border: null };
      const next = { ...prev, photos: { ...prev.photos, [key]: nextPhoto } };
      persistEdits(clientId, next);
      return next;
    });
  }

  // The Duotone colour panel, rendered INSIDE the style grid directly
  // under the tile that was just clicked — at the bottom of the page it was
  // too far from the thing it belongs to. `gridColumn: 1 / -1` makes it span
  // the full row, the same trick the photo editor uses to open under a
  // thumbnail.
  // THE BACKGROUND CONTROL, defined once and used twice — in Finish & export
  // per segment, and inline in the Glass options panel, because setting the
  // room's light in one place and the room itself in another made no sense.
  // Both call sites write the same segment fields, so they cannot disagree.
  const backgroundControl = (seg, apply) => (
                <div className="field-group" style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--line)' }}>
                  <label style={{ color: 'var(--text)', display: 'block', marginBottom: 4 }}>Background</label>
                  <select value={seg.bgMode || 'default'} onChange={(e) => {
                    apply({ bgMode: e.target.value });
                    if (e.target.value === 'library' && bgLib === null && !bgLibBusy) loadBgLib();
                  }}>
                    <option value="default">Style default</option>
                    <option value="green">Green screen (keyable)</option>
                    <option value="photoblur">Blurred blow-up of each photo</option>
                    <option value="soft_focus">Texture — Soft-focus (animated)</option>
                    <option value="linen">Texture — Cream linen (animated)</option>
                    <option value="gradient">Texture — Gradient wash (animated)</option>
                    <option value="library">Imported image or video…</option>
                    <option value="image">Image by URL…</option>
                  </select>
                  {seg.bgMode === 'library' && (() => {
                    const tintRow = (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--muted)', marginTop: 8 }}>
                        <span>Tint</span>
                        <input type="color" value={seg.bgTint || '#102040'} onChange={(e) => apply({ bgTint: e.target.value })} />
                        <span>Opacity</span>
                        <input type="range" min="0" max="100" value={parseInt(seg.bgOpacity || '50', 10)} onChange={(e) => apply({ bgOpacity: e.target.value })} />
                        <span>{parseInt(seg.bgOpacity || '50', 10)}%</span>
                        <span style={{ marginLeft: 6 }}>Blur</span>
                        <input type="range" min="0" max="60" value={parseInt(seg.bgBlur || '0', 10)} onChange={(e) => apply({ bgBlur: e.target.value })} />
                        <span>{parseInt(seg.bgBlur || '0', 10)}</span>
                      </div>
                    );
                    return (
                      <div style={{ marginTop: 8 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <button type="button" className="btn-ghost" disabled={bgLibBusy}
                            onClick={() => { bgTargetSeg.current = seg.key; bgFileRef.current?.click(); }}>
                            {bgLibBusy ? 'Working…' : '+ Import image or video'}
                          </button>
                          {bgLib !== null && (
                            <button type="button" className="btn-ghost" style={{ fontSize: 11, padding: '2px 8px' }}
                              onClick={loadBgLib}>Refresh</button>
                          )}
                        </div>
                        {bgLibErr && <div style={{ fontSize: 12, color: '#e5484d', marginTop: 6 }}>{bgLibErr}</div>}
                        {bgLib && bgLib.length === 0 && !bgLibBusy && (
                          <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 6 }}>
                            Nothing imported yet. JPEG/PNG/WebP images, or MP4/MOV/WebM video.
                          </div>
                        )}
                        {bgLib && bgLib.length > 0 && (
                          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(110px, 1fr))', gap: 8, marginTop: 8, maxHeight: 260, overflowY: 'auto' }}>
                            {bgLib.map((b) => {
                              const sel = seg.bgKey === b.key;
                              return (
                                <div key={b.key} style={{ position: 'relative' }}>
                                  <button type="button"
                                    onClick={() => apply({ bgKey: b.key, bgKind: b.kind, bgClipS: b.kind === 'video' ? (bgDur[b.key] || null) : null })}
                                    title={b.filename}
                                    style={{ display: 'block', width: '100%', padding: 0, cursor: 'pointer', background: '#000',
                                      border: sel ? '2px solid #2f6bff' : '1px solid var(--line)', borderRadius: 8, overflow: 'hidden' }}>
                                    <div style={{ width: '100%', aspectRatio: '16 / 9', background: '#000' }}>
                                      {b.kind === 'video'
                                        ? <video src={b.url} muted loop autoPlay playsInline preload="metadata"
                                            onLoadedMetadata={(ev) => {
                                              noteBgDur(b.key, ev.currentTarget.duration);
                                              // Backfill a selection made before the metadata arrived,
                                              // so an older backdrop still gets its crossfade.
                                              if (seg.bgKey === b.key && b.kind === 'video' && !seg.bgClipS && ev.currentTarget.duration > 0) {
                                                apply({ bgClipS: Math.round(ev.currentTarget.duration * 1000) / 1000 });
                                              }
                                            }}
                                            style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
                                        : <img src={b.url} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />}
                                    </div>
                                    <div style={{ fontSize: 10.5, color: 'var(--muted)', padding: '3px 4px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                      {b.kind === 'video' ? '▶ ' : ''}{b.filename}
                                    </div>
                                  </button>
                                  <button type="button" title="Delete from the library"
                                    onClick={() => deleteBackground(b.key)}
                                    style={{ position: 'absolute', top: 2, right: 2, fontSize: 11, lineHeight: 1, padding: '2px 5px',
                                      background: 'rgba(0,0,0,0.65)', color: '#fff', border: 'none', borderRadius: 4, cursor: 'pointer' }}>✕</button>
                                </div>
                              );
                            })}
                          </div>
                        )}
                        {seg.bgKey && tintRow}
                        {seg.bgKind === 'video' && (
                          <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 6 }}>
                            Video backdrops loop for the whole montage and render silent.
                          </div>
                        )}
                      </div>
                    );
                  })()}
                  {/* DOES THIS STYLE EVEN USE IT? Josh chose a gradient, got a
                      magenta screen and concluded "the background pulldown didn't
                      work". On Two Panel it genuinely did not — that style painted
                      its own backdrop and never read the control, and once the key
                      colour became a setting its default green came back as
                      magenta. Two Panel and Multi Page are fixed; nine styles still
                      supply their own backdrop, and a control that silently does
                      nothing is worse than one that says so. Measured by building
                      every style with a texture and checking whether it survives —
                      re-measure if a builder changes. */}
                  {(() => {
                    const IGNORES = ['duotone2', 'polaroid', 'photo_drop', 'story_builder',
                      'collage_classic', 'collage_featured', 'gallery150', 'epic_vintage', 'trendy'];
                    const st = (segments[0] || {}).style;
                    if (!IGNORES.includes(st)) return null;
                    return (
                      <div style={{ marginTop: 7, padding: '7px 9px', borderRadius: 8, fontSize: 10.5, lineHeight: 1.45,
                        border: '1px solid rgba(245,166,35,0.55)', background: 'rgba(245,166,35,0.10)', color: '#f5a623' }}>
                        <strong>This style ignores the Background setting.</strong>{' '}
                        It builds its own backdrop — a pile, a wall or a grade that has to cover the frame — so
                        whatever you choose here will not show. Every other style uses it.
                      </div>
                    );
                  })()}
                  {seg.bgMode === 'photoblur' && (
                    <div style={{ marginTop: 8, display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--muted)' }}>
                      <span>Blur</span>
                      <input type="range" min="0" max="60" value={parseInt(seg.bgBlur || '32', 10)} onChange={(e) => apply({ bgBlur: e.target.value })} />
                      <span>{parseInt(seg.bgBlur || '32', 10)}</span>
                      <span style={{ fontSize: 11 }}>32 is the Framed Box measurement.</span>
                    </div>
                  )}
                  {seg.bgMode === 'image' && (
                    <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <input type="text" placeholder="Background image URL" value={seg.bgUrl || ''} onChange={(e) => apply({ bgUrl: e.target.value })} style={{ width: '100%' }} />
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--muted)' }}>
                        <span>Tint</span>
                        <input type="color" value={seg.bgTint || '#102040'} onChange={(e) => apply({ bgTint: e.target.value })} />
                        <span>Opacity</span>
                        <input type="range" min="0" max="100" value={parseInt(seg.bgOpacity || '50', 10)} onChange={(e) => apply({ bgOpacity: e.target.value })} />
                        <span>{parseInt(seg.bgOpacity || '50', 10)}%</span>
                        <span style={{ marginLeft: 6 }}>Blur</span>
                        <input type="range" min="0" max="60" value={parseInt(seg.bgBlur || '0', 10)} onChange={(e) => apply({ bgBlur: e.target.value })} />
                        <span>{parseInt(seg.bgBlur || '0', 10)}</span>
                      </div>
                    </div>
                  )}
                  {/* KEY COLOUR. Josh, 2026-09-08, on a Photo Slide render: "images
                      that have green in them is keying through the pic". A key cannot
                      tell backdrop green from green inside a photograph — his frame of
                      trees and a hedge came back with ZERO pixels where green dominates,
                      the foliage keyed out and left grey. There is no render-side fix
                      (Creatomate outputs jpg/png/gif/mp4 only, so no alpha export), so
                      the colour itself is the setting. It applies to EVERY style. */}
                  <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--line)' }}>
                    <label style={{ color: 'var(--text)', display: 'block', marginBottom: 6 }}>Delivery</label>
                    {(() => {
                      const locked = FINISHED_ONLY.has(seg.style);
                      const cur = deliveryOf(seg);
                      const opt = (val, title, sub) => {
                        const on = cur === val;
                        return (
                          <button type="button" disabled={locked} onClick={() => apply({ delivery: val })}
                            style={{ flex: 1, minWidth: 180, textAlign: 'left', padding: '8px 11px', borderRadius: 9, cursor: locked ? 'default' : 'pointer',
                              border: `${on ? 2 : 1}px solid ${on ? 'var(--blue)' : 'var(--line)'}`, background: on ? 'rgba(61,123,255,0.10)' : 'transparent',
                              color: 'var(--text)', opacity: locked && !on ? 0.4 : 1 }}>
                            <strong style={{ fontSize: 12.5 }}>{title}</strong>
                            <span style={{ display: 'block', fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>{sub}</span>
                          </button>
                        );
                      };
                      return (
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          {opt('keyable', 'Keyable', 'Low rez: one file on bright green (or the key colour below) to key. Export Full Rez: colour + matte pair → Alpha Merge → one .mov with alpha for Premiere.')}
                          {opt('finished', 'Background included', locked ? 'This style is the picture, edge to edge — always one file.' : 'The montage is the picture, edge to edge. Always one file, never a matte.')}
                        </div>
                      );
                    })()}
                  </div>
                  {deliveryOf(seg) === 'keyable' && (
                  <details style={{ marginTop: 8 }}>
                    <summary style={{ fontSize: 12, color: 'var(--muted)', cursor: 'pointer' }}>Advanced: low-rez key colour</summary>
                    <div style={{ marginTop: 6, display: 'flex', gap: 7, flexWrap: 'wrap' }}>
                      {KEY_COLOR_OPTS.filter((k) => k.value !== '#000000').map((k) => {
                        const on = ((seg.keyColor && seg.keyColor !== '#000000') ? seg.keyColor : '#00FF00') === k.value;
                        return (
                          <button key={k.value} type="button" onClick={() => apply({ keyColor: k.value })}
                            style={{
                              display: 'inline-flex', alignItems: 'center', gap: 7,
                              padding: '5px 11px', borderRadius: 8, cursor: 'pointer',
                              fontSize: 12, fontWeight: on ? 700 : 400,
                              border: `${on ? 2 : 1}px solid ${on ? 'var(--blue)' : 'var(--line)'}`,
                              background: on ? 'rgba(61,123,255,0.14)' : 'transparent',
                              color: on ? 'var(--text)' : 'var(--muted)',
                            }}>
                            <span aria-hidden="true" style={{ width: 13, height: 13, borderRadius: 3, background: k.value, flex: '0 0 auto' }} />
                            {k.label}
                          </button>
                        );
                      })}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 6 }}>
                      {(KEY_COLOR_OPTS.find((k) => k.value === ((seg.keyColor && seg.keyColor !== '#000000') ? seg.keyColor : '#00FF00')) || KEY_COLOR_OPTS[0]).note}
                    </div>
                  </details>
                  )}
                  <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
                    Default keeps the style’s own backdrop. Green screen is keyable. Blurred blow-up puts a
                    soft, enlarged copy of each photo behind itself, changing on every cut — it is Framed Box’s
                    bed. An imported image or video sits behind everything, tinted.
                    </div>
                </div>
  );

  // Glass options, rendered inline under the Glass tile in the style grid.
  // Framed Box options. Josh approved the mockup on 2026-09-08: it sits JOINED
  // TO THE BOTTOM EDGE of the chosen card rather than spanning the row ("please
  // make the options window appear directly under the chosen style box"), and
  // it is only there while Framed Box is the selected style.
  //
  // Thickness and colour deliberately reuse the shape of the photo-border
  // control that already exists in this page (album headers and the per-photo
  // editor), including its six swatches — a third instance of a control he has
  // already approved twice, not a new one.
  // Mirrors KEY_COLORS in lib/montage.js. Duplicated rather than imported
  // because this file is a client component and the engine is a big server-side
  // module — keep the two in step by hand if a colour is ever added.
  // Blur is sent in PIXELS at 1920x1080, which is what the engine expects. 0
  // means leave the backdrop sharp — an imported picture is already a finished
  // image, unlike Framed Box's blow-up, which has to be soft to sit behind a
  // sharp print.
  const bgBlurOf = (s) => {
    const n = parseInt(s.bgBlur ?? '0', 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  // DELIVERY (Josh 9/16, replacing the key-colour dropdown as the thing you
  // choose): KEYABLE = transparent around the photos, exports as an alpha
  // pair; FINISHED LOOK = the montage is the picture, exports as one file.
  // Mirrors `finishedOnly` in lib/montage.js STYLES — keep in step by hand.
  // "anything keyable should default keyable, and vice versa": the default is
  // derived from the style (and an imported backdrop makes it Finished); the
  // segment only stores a value when Josh overrides it.
  const FINISHED_ONLY = new Set(['duotone', 'duotone_pastel', 'duotone2', 'collage_classic', 'collage_featured', 'gallery150', 'epic_vintage', 'trendy', 'glass']);
  const deliveryOf = (seg) => {
    if (FINISHED_ONLY.has(seg.style)) return 'finished';
    if (seg.delivery === 'finished' || seg.delivery === 'keyable') return seg.delivery;
    return ['photoblur', 'soft_focus', 'linen', 'gradient', 'library', 'image'].includes(seg.bgMode) ? 'finished' : 'keyable';
  };
  // A render's delivery: stored on new renders; inferred for older ones.
  // 9/20: an older rough on a GREEN or MAGENTA key was guessed as Background
  // included (only black counted), so Step 1 exported it as one flat file with
  // the key colour baked in and Alpha Merge had nothing to merge. A keyed rough
  // of ANY colour is keyable — the full-rez alpha pass re-renders it on black.
  const renderIsKeyable = (m) => (m.delivery ? m.delivery === 'keyable' : !FINISHED_ONLY.has(m.style));
  const KEY_COLOR_OPTS = [
    { value: '#00FF00', label: 'Bright green (default)', note: 'Josh 9/23: rough cuts key on pure green — ONE cheap low-rez render, no matte pass. Brighter than the standard chroma green so it never blends with anything in a photo, and unlike magenta it does not pull saturation. The full-rez alpha finish re-renders on black anyway.' },
    { value: '#000000', label: 'Alpha', note: 'For Keyable. Renders over black; exports come as a colour pass + matte pass that Alpha Merge turns into one .mov with a true alpha channel — no chroma key, any colour clothing.' },
    { value: '#FF00FF', label: 'Magenta', note: 'Magenta almost never occurs in a real photograph, so nothing in the pictures keys away; edges key a little softer than green.' },
    { value: '#00B140', label: 'Green (standard)', note: 'Cleanest key. Wrong when the photos contain foliage, grass or green clothing.' },
    { value: '#0047BB', label: 'Blue', note: 'The classic alternative — but sky, water, denim and eyes are blue, so it trades one collision for another.' },
  ];
  // THE MONTAGE-WIDE BORDER OVERRIDE. Josh 2026-09-08: "i want the Choose Style
  // to override the Edit photos border."
  //
  // THREE states, not two, and the reason matters: "not set" has to mean "use
  // whatever Edit Photos says" while "no border" has to mean "force none on this
  // montage, ignore Edit Photos". On/Off cannot carry both.
  //
  // The live counts under each option are not decoration. An override is
  // otherwise SILENT — set a border here, forget it a week later, and the album
  // borders in Edit Photos quietly stop mattering with nothing on screen saying
  // why. The album panel already solves the same problem with its "N photos have
  // their own border set more recently" line.
  const styleBorderPanel = (st, seg, set) => {
    // Off / On only. 'edits' (follow Edit Photos) is gone with the Edit Photos
    // controls; an old segment still carrying it reads as Off.
    const mode = seg.sbMode === 'custom' ? 'custom' : 'none';
    const w = Number.isFinite(Number(seg.sbW)) ? Number(seg.sbW) : BORDER_DEFAULT.w;
    const color = seg.sbColor || BORDER_DEFAULT.color;
    const dead = NO_BORDER_STYLES.has(st);
    const opt = (val, label, tone) => {
      const on = mode === val;
      return (
        <button key={val} type="button" disabled={dead} onClick={() => set({ sbMode: val })}
          style={{
            display: 'block', width: '100%', textAlign: 'left', marginTop: 6,
            padding: on ? '7px 12px' : '6px 12px', borderRadius: 8,
            cursor: dead ? 'not-allowed' : 'pointer', opacity: dead ? 0.45 : 1,
            fontSize: 11.5, fontWeight: on ? 700 : 400,
            border: `${on ? 2 : 1}px solid ${on ? (tone || 'var(--blue)') : 'var(--line)'}`,
            background: on ? (tone ? 'rgba(230,41,92,0.14)' : 'rgba(47,107,255,0.14)') : 'transparent',
            color: on ? (tone ? '#ff8fab' : 'var(--text)') : 'var(--muted)',
          }}>{label}</button>
      );
    };
    return (
      <div style={{ marginTop: 11 }}>
        <span style={{ fontSize: 11, color: 'var(--muted)', display: 'block', marginBottom: 1 }}>Border</span>
        {opt('none', 'No border', '#e6295c')}
        {opt('custom', 'Border on')}
        {mode === 'custom' && !dead && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap', marginTop: 8, fontSize: 11.5, color: 'var(--muted)' }}>
            <span>Thickness</span>
            <input type="range" min={BORDER_MIN} max={BORDER_MAX} step="0.1" value={w} style={{ width: 100 }}
              onChange={(ev) => set({ sbMode: 'custom', sbW: Number(ev.target.value) })} />
            <span style={{ minWidth: 24 }}>{w.toFixed(1)}</span>
            <input type="color" value={color} aria-label="Border colour"
              style={{ width: 28, height: 22, padding: 0, border: '1px solid var(--line)', borderRadius: 6, background: 'transparent', cursor: 'pointer' }}
              onChange={(ev) => set({ sbMode: 'custom', sbColor: ev.target.value.toUpperCase() })} />
            {FB_SWATCHES.map((sw) => (
              <button key={sw} type="button" title={sw} onClick={() => set({ sbMode: 'custom', sbColor: sw })}
                style={{ width: 16, height: 16, borderRadius: 4, cursor: 'pointer', padding: 0,
                  border: color === sw ? '2px solid #38b6ff' : '1px solid var(--line)', background: sw }} />
            ))}
          </div>
        )}
        <p style={{ fontSize: 10.5, color: 'var(--muted)', margin: '7px 0 0', lineHeight: 1.45 }}>
          {dead ? (st === 'framed_box'
              ? 'Framed Box draws its own frame instead — use Frame thickness and colour above.'
              : 'This style does not draw a photo border, so the setting would do nothing here.')
            : mode === 'none'
              ? <>No border on any photo in this montage.</>
              : <>The same border on every photo in this montage. This is the only place a border is set.</>}
        </p>
      </div>
    );
  };

  // The box that opens under ANY selected style. Framed Box folds the same
  // controls into its own panel instead, so it is excluded here rather than
  // given two boxes.
  // Every settings box gets the same way out, at the bottom where the eye ends
  // up — not an x in a corner, which is easy to miss on a box this tall.
  const closeSettingsRow = () => (
    <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--line)', textAlign: 'right' }}>
      <button type="button" className="btn-ghost" style={{ padding: '4px 12px', fontSize: 11 }}
        onClick={() => setStyleSettingsFor(null)}>Close settings</button>
    </div>
  );


  // Dust + light leaks on any style. ONE master with a trim per layer — Josh's
  // "option C: both together and separate". The base figures (dust 36%, leaks
  // peaking 46%) are the ones measured off the Envato reference.
  //
  // SAY WHAT THIS IS. Framed Box's atmosphere is MARRIED to its layers: the
  // hero's dust grows with the hero, the bed's drifts with the bed, which is
  // what makes it read as atmosphere in the room. This is the flat version,
  // laid over the finished frame. It is what stock templates do and it looks
  // fine, but it is not the same effect — so Framed Box keeps its own and this
  // is never added on top of it.
  const atmoPanel = (seg, set) => {
    const on = !!seg.atmoOn;
    const row = (label, key, dflt, hint) => (
      <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginTop: 7, fontSize: 11.5, color: 'var(--muted)' }}>
        <span style={{ minWidth: 66 }}>{label}</span>
        <input type="range" min="0" max="200" step="5" value={parseInt(seg[key] ?? dflt, 10)} style={{ flex: 1, minWidth: 0 }}
          onChange={(ev) => set({ [key]: Number(ev.target.value) })} />
        <span style={{ minWidth: 34, textAlign: 'right' }}>{parseInt(seg[key] ?? dflt, 10)}%</span>
        {hint}
      </div>
    );
    return (
      <div style={{ marginTop: 12, paddingTop: 11, borderTop: '1px solid var(--line)' }}>
        <span style={{ fontSize: 11, color: 'var(--muted)', display: 'block', marginBottom: 5 }}>Dust &amp; light leaks</span>
        <span style={{ display: 'inline-flex', gap: 4 }}>
          <button type="button" className={!on ? 'btn-primary' : 'btn-ghost'} style={{ padding: '3px 10px', fontSize: 11 }}
            onClick={() => set({ atmoOn: false })}>Off</button>
          <button type="button" className={on ? 'btn-primary' : 'btn-ghost'} style={{ padding: '3px 10px', fontSize: 11 }}
            onClick={() => set({ atmoOn: true })}>On</button>
        </span>
        {on && (
          <>
            {row('Intensity', 'atmoI', 100)}
            <div style={{ borderLeft: '3px solid var(--line)', paddingLeft: 9, marginTop: 2 }}>
              {row('Dust', 'atmoDust', 100)}
              {row('Light leaks', 'atmoLeak', 100)}
            </div>
            <p style={{ fontSize: 10.5, color: 'var(--muted)', margin: '8px 0 0', lineHeight: 1.45 }}>
              Intensity moves both; leave the two under it at 100% and you never think about them.
              Opacity cannot pass 100%, so dust stops responding past about 2.8&times; and leaks past 2.2&times;.
              <br />
              <span style={{ color: '#f5a623' }}>It sits over the whole frame</span>, so on a green-screen
              montage it also crosses any green beside a photo, and that green will not key cleanly where it
              does. It steps around whole green beats and the bookends, but not the margins inside a shot.
            </p>
          </>
        )}
      </div>
    );
  };

  // Neon squiggles — Neon Frame's accent arcs, freed from the frame. They do not
  // need to know where the photo is, which is why these can be universal while
  // the tube on the picture's edge still cannot.
  const neonPanel = (seg, set) => {
    const on = !!seg.neonOn;
    return (
      <div style={{ marginTop: 12, paddingTop: 11, borderTop: '1px solid var(--line)' }}>
        <span style={{ fontSize: 11, color: 'var(--muted)', display: 'block', marginBottom: 5 }}>Neon squiggles</span>
        <span style={{ display: 'inline-flex', gap: 4 }}>
          <button type="button" className={!on ? 'btn-primary' : 'btn-ghost'} style={{ padding: '3px 10px', fontSize: 11 }}
            onClick={() => set({ neonOn: false })}>Off</button>
          <button type="button" className={on ? 'btn-primary' : 'btn-ghost'} style={{ padding: '3px 10px', fontSize: 11 }}
            onClick={() => set({ neonOn: true })}>On</button>
        </span>
        {/* The dials live in NeonControls.jsx, shared with the MEvid Stills
            panel's "Neon" border so the two can never drift. */}
        {on && <NeonControls seg={seg} set={set} />}
      </div>
    );
  };

  const commonStylePanel = (st) => {
    if (st === 'framed_box') return null;
    const seg = segments[0] || {};
    const set = (patch) => setSegments((arr) => arr.map((x) => ({ ...x, ...patch })));
    return (
      <div style={{ border: '2px solid var(--blue)', borderTop: '1px dashed rgba(47,107,255,0.45)',
        borderBottomLeftRadius: 12, borderBottomRightRadius: 12, marginTop: -1,
        background: 'rgba(61,123,255,0.08)', padding: '4px 11px 12px' }}>
        {styleBorderPanel(st, seg, set)}
        {atmoPanel(seg, set)}
        {neonPanel(seg, set)}
        {closeSettingsRow()}
      </div>
    );
  };

  const FB_SWATCHES = ['#FFFFFF', '#000000', '#F5E6C8', '#D8B56B', '#C0C0C0', '#FF4D88'];
  const framedBoxStylePanel = (st) => {
    if (st !== 'framed_box') return null;
    const seg = segments[0] || {};
    const atmo = seg.fbAtmosphere !== false;
    // Thickness is a SHARE OF FRAME WIDTH so the setting means the same thing at
    // 1080p and 4K. 0.696% is what was measured off the reference.
    const fw = (seg.fbFrameW === null || seg.fbFrameW === undefined) ? 0.696 : Number(seg.fbFrameW);
    const fc = seg.fbFrameColor || '#FFFFFF';
    const set = (patch) => setSegments((arr) => arr.map((x) => ({ ...x, ...patch })));
    const lbl = { fontSize: 11, color: 'var(--muted)', display: 'block', marginBottom: 5 };
    const fld = { marginTop: 11 };
    return (
      <div style={{ border: '2px solid var(--blue)', borderTop: '1px dashed rgba(47,107,255,0.45)',
        borderBottomLeftRadius: 12, borderBottomRightRadius: 12, marginTop: -1,
        background: 'rgba(61,123,255,0.08)', padding: '11px 11px 12px' }}>
        <div>
          <span style={lbl}>Dust &amp; light leaks</span>
          <span style={{ display: 'inline-flex', gap: 4 }}>
            <button type="button" className={!atmo ? 'btn-primary' : 'btn-ghost'} style={{ padding: '3px 10px', fontSize: 11 }}
              onClick={() => set({ fbAtmosphere: false })}>Off</button>
            <button type="button" className={atmo ? 'btn-primary' : 'btn-ghost'} style={{ padding: '3px 10px', fontSize: 11 }}
              onClick={() => set({ fbAtmosphere: true })}>On</button>
          </span>
          {/* Framed Box's atmosphere is MARRIED to its layers — the hero's dust
              grows with the hero, the bed's drifts with the bed — so it keeps
              its own and never gets the flat overlay on top. These are the same
              numbers though: one master, then a trim per layer, 100% everywhere
              reproducing the measured reference exactly. */}
          {atmo && [['Intensity', 'atmoI'], ['Dust', 'atmoDust'], ['Light leaks', 'atmoLeak']].map(([label, key], i) => (
            <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 7, marginTop: 7, fontSize: 11.5,
              color: 'var(--muted)', paddingLeft: i ? 9 : 0, borderLeft: i ? '3px solid var(--line)' : 'none' }}>
              <span style={{ minWidth: 62 }}>{label}</span>
              <input type="range" min="0" max="200" step="5" value={parseInt(seg[key] ?? 100, 10)} style={{ flex: 1, minWidth: 0 }}
                onChange={(ev) => set({ [key]: Number(ev.target.value) })} />
              <span style={{ minWidth: 34, textAlign: 'right' }}>{parseInt(seg[key] ?? 100, 10)}%</span>
            </div>
          ))}
          {atmo && (
            <p style={{ fontSize: 10.5, color: 'var(--muted)', margin: '7px 0 0', lineHeight: 1.45 }}>
              100% everywhere is the measured reference (dust 36%, leaks peaking 46%). Opacity cannot pass
              100%, so dust stops responding past about 2.8&times; and leaks past 2.2&times;.
            </p>
          )}
        </div>
        <div style={fld}>
          <span style={lbl}>Frame thickness</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <input type="range" min="0" max="2.4" step="0.05" value={fw} style={{ flex: 1, minWidth: 0 }}
              aria-label="Frame thickness"
              onChange={(ev) => set({ fbFrameW: Number(ev.target.value) })} />
            <span style={{ fontSize: 11, color: 'var(--muted)', minWidth: 42, textAlign: 'right' }}>{fw.toFixed(2)}%</span>
          </div>
        </div>
        <div style={fld}>
          <span style={lbl}>Frame colour</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
            <input type="color" value={fc} aria-label="Frame colour"
              style={{ width: 30, height: 24, padding: 0, border: '1px solid var(--line)', borderRadius: 6, background: 'transparent', cursor: 'pointer', flex: 'none' }}
              onChange={(ev) => set({ fbFrameColor: ev.target.value.toUpperCase() })} />
            {FB_SWATCHES.map((sw) => (
              <button key={sw} type="button" title={sw} onClick={() => set({ fbFrameColor: sw })}
                style={{ width: 18, height: 18, borderRadius: 4, cursor: 'pointer', padding: 0,
                  border: fc === sw ? '2px solid #38b6ff' : '1px solid var(--line)', background: sw }} />
            ))}
          </div>
        </div>
        <div style={fld}>
          <span style={lbl}>Preview — held size, before it grows</span>
          {/* A borderless still of the style, with the frame drawn over it in the
              browser. The frame here is CSS, so it shows thickness and colour
              honestly but it is not the render: Creatomate centres a stroke on
              its path and clips the outer half, which the engine doubles for.

              THE RECTANGLE IS MEASURED, NOT MODELLED. It was first written from
              FB_HOLD_W/FB_HOLD_H, which is the size the print holds at — but the
              still is a grab of one frame of a print that never stops growing, so
              it is not at hold size, and the frame sat floating inside the print
              instead of on its edge. These four numbers are the sharp-vs-blurred
              boundary measured off framed_box_plain.jpg itself (column/row
              high-frequency energy: sharp print at x 56..584, y 33..304 of
              640x360). If that still is ever replaced, re-measure them.

              border-box puts the line INSIDE the rectangle, which is also where
              the render puts it: the outer half of the centred stroke is clipped
              away by the print's own box, so what survives lies inside the edge.

              Thickness is in cqw so it is honestly fw% OF THE PREVIEW'S WIDTH,
              the same share of frame width the render uses — not a px guess that
              drifts as the panel changes width. */}
          <div style={{ position: 'relative', width: '100%', aspectRatio: '16 / 9', borderRadius: 6, overflow: 'hidden', background: '#000', marginTop: 6, containerType: 'inline-size' }}>
            <img src="/style-refs/framed_box_plain.jpg" alt=""
              style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
            <div style={{ position: 'absolute', left: '8.75%', top: '9.17%', width: '82.50%', height: '75.28%',
              boxSizing: 'border-box', border: fw <= 0 ? 'none' : `${fw}cqw solid ${fc}` }} />
          </div>
        </div>
        <p style={{ fontSize: 10.5, color: 'var(--muted)', margin: '8px 0 0', lineHeight: 1.45 }}>
          Thickness is a share of frame width, so it looks the same at 1080p or 4K.
          0.70% is the reference measurement. Drag to 0 for no frame.
        </p>
        {/* THE BED. Josh 2026-09-08: "can the framed box have it's background
            swapped out?" — yes, because the wipe is the CLIPPING CARD, not the
            picture inside it. The card travels and its clip edge is the hard
            transition line; whatever rides inside just goes along, so the motion
            is identical either way. Same control as everywhere else. */}
        {styleBorderPanel('framed_box', seg, set)}
        {neonPanel(seg, set)}
        <div style={fld}>
          <span style={lbl}>Background — what wipes in behind the print</span>
          <div style={{ marginTop: -4 }}>{backgroundControl(seg, set)}</div>
          <p style={{ fontSize: 10.5, color: 'var(--muted)', margin: '8px 0 0', lineHeight: 1.45 }}>
            Style default is a blown-up, blurred copy of <em>each shot&rsquo;s own photo</em> — that
            is what makes the move read as one picture resolving into itself. Any other
            choice wipes in the same backdrop on every shot instead, which still moves
            correctly but is no longer that effect. Video backdrops are not accepted
            here and fall back to the blow-up.
          </p>
        </div>
        {closeSettingsRow()}
      </div>
    );
  };

  const glassStylePanel = (st) => {
      if (st !== 'glass') return null;
      const seg = segments[0] || {};
      const on = seg.glassLight !== false;
      const set = (patch) => setSegments((arr) => arr.map((x) => ({ ...x, ...patch })));
      return (
        <div style={{ gridColumn: '1 / -1', marginTop: 2, marginBottom: 6, border: '1px solid var(--blue)', borderRadius: 10, padding: '12px 14px', background: 'rgba(61,123,255,0.06)' }}>
          <strong style={{ fontSize: 13 }}>Glass options</strong>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginTop: 10, alignItems: 'center', fontSize: 12, color: 'var(--muted)' }}>
            <span>Spotlight</span>
            <span style={{ display: 'inline-flex', gap: 4 }}>
              <button type="button" className={!on ? 'btn-primary' : 'btn-ghost'} style={{ padding: '3px 10px', fontSize: 11 }}
                onClick={() => set({ glassLight: false })}>Off</button>
              <button type="button" className={on ? 'btn-primary' : 'btn-ghost'} style={{ padding: '3px 10px', fontSize: 11 }}
                onClick={() => set({ glassLight: true })}>On</button>
            </span>
          </div>
          <p style={{ fontSize: 11, color: 'var(--muted)', margin: '9px 0 0', maxWidth: 640 }}>
            The beams of light raking behind the panes. They are the loudest thing in
            the room — worth turning off over a busy imported background, or when the
            montage wants to be quiet. The glass keeps its lit edges either way.
          </p>
          {/* The room itself, right where its light is. Same control and same
              state as the one in Finish &amp; export — change it here and it is
              changed there. */}
          <div style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--line)' }}>
            {backgroundControl(seg, set)}
          </div>
          <p style={{ fontSize: 11, color: '#d8b56b', margin: '9px 0 0', maxWidth: 640 }}>
            Glass wants a light, plain backdrop: its white edges and beams need
            somewhere to be brighter than, which is why the default room is grey
            rather than white. A busy photo behind it will swallow the panes. Green
            screen works as the first/last frame, but keying the ROOM out will not —
            the panes are translucent, so green bleeds straight through them.
          </p>
        </div>
      );
  };

  const duotoneStylePanel = (st) => {
      // ---- Duotone background colour ---------------------------------
      // The background halves are a tinted copy of the photo. Which colours
      // they use was baked into the style until now (which is why a softer
      // look shipped as a whole separate style); this makes it a choice.
      if (st !== 'duotone' && st !== 'duotone2' && st !== 'duotone_pastel') return null;
      const seg = segments[0] || {};
      const set = (patch) => setSegments((arr) => arr.map((x) => ({ ...x, ...patch })));
      const palKey = seg.duoPalette || (st === 'duotone_pastel' ? 'pastel' : 'neon');
      const pal = DUO_PALETTES[palKey] || DUO_PALETTES.neon;
      const trKey = seg.duoTreatment || 'bw';
      const tr = DUO_TREATMENTS[trKey] || DUO_TREATMENTS.bw;
      // Preview on one of THIS client's photos, not an abstract swatch —
      // a duotone reads completely differently on a face than on a colour
      // chip, and picking from chips means picking blind.
      const shot = projPhotos.find((x) => x && x.url);
      const cssFilter = trKey === 'bw' ? 'grayscale(1)' : trKey === 'sepia' ? 'sepia(.8)' : 'none';
      const halfPreview = (pair, side) => (
        <div style={{ position: 'relative', flex: 1, overflow: 'hidden', isolation: 'isolate' }}>
          {shot && <img src={shot.url} alt="" style={{ position: 'absolute', inset: 0, width: '200%', height: '100%', objectFit: 'cover', objectPosition: side === 'l' ? 'left center' : 'right center', left: side === 'l' ? 0 : '-100%', filter: cssFilter }} />}
          <span style={{ position: 'absolute', inset: 0, background: pair[0], mixBlendMode: 'multiply', opacity: tr.mul ? parseFloat(tr.mul) / 100 : 1 }} />
          <span style={{ position: 'absolute', inset: 0, background: pair[1], mixBlendMode: 'screen', opacity: parseFloat(tr.scr) / 100 }} />
        </div>
      );
      return (
        // This box sits INSIDE the style card's grid cell (~220px), joined to
        // the card — so nothing in it may carry a fixed width. The first
        // version had a 300px preview, 200px selects and a 220px text column,
        // and they all spilled sideways across the neighbouring cards.
        <div style={{ marginTop: 2, marginBottom: 6, border: '1px solid var(--blue)', borderRadius: 10, padding: '12px 14px', background: 'rgba(61,123,255,0.06)', minWidth: 0, overflow: 'hidden' }}>
          <strong style={{ fontSize: 13 }}>Duotone background</strong>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
            <label style={{ fontSize: 12, color: 'var(--muted)' }}>
              Background colours
              <select value={seg.duoPalette || ''} onChange={(e) => set({ duoPalette: e.target.value })}
                style={{ display: 'block', marginTop: 4, width: '100%' }}>
                <option value="">Style default ({st === 'duotone_pastel' ? 'Pastel' : 'Neon'})</option>
                {Object.entries(DUO_PALETTES).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
              </select>
            </label>
            <label style={{ fontSize: 12, color: 'var(--muted)' }}>
              Background image
              <select value={seg.duoTreatment || ''} onChange={(e) => set({ duoTreatment: e.target.value })}
                style={{ display: 'block', marginTop: 4, width: '100%' }}>
                <option value="">Black &amp; white (default)</option>
                <option value="sepia">Sepia</option>
                <option value="color">Full colour (softer tint)</option>
              </select>
            </label>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 12 }}>
            <div style={{ display: 'flex', width: '100%', aspectRatio: '16 / 9', borderRadius: 8, overflow: 'hidden', border: '1px solid var(--line)', background: '#000' }}>
              {halfPreview(pal.pairs[0], 'l')}
              {halfPreview(pal.pairs[2 % pal.pairs.length], 'r')}
            </div>
            <div style={{ fontSize: 11, color: 'var(--muted)', minWidth: 0 }}>
              {/* One swatch per PALETTE, and every one of them is clickable. The
                  first version showed the pairs INSIDE the chosen palette as plain
                  spans — they looked exactly like a picker and did nothing when
                  clicked, which is the obvious thing to reach for. */}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
                {[['', st === 'duotone_pastel' ? 'Pastel' : 'Neon', DUO_PALETTES[st === 'duotone_pastel' ? 'pastel' : 'neon']]]
                  .concat(Object.entries(DUO_PALETTES).map(([k, v]) => [k, v.label.replace(/\s*\(.*\)$/, ''), v]))
                  .map(([k, short, v], i) => {
                    const on = (seg.duoPalette || '') === k;
                    const stops = v.pairs.slice(0, 4).flat().join(', ');
                    return (
                      <button key={`${k}:${i}`} type="button" onClick={() => set({ duoPalette: k })}
                        title={k ? v.label : 'This style\u2019s own colours'}
                        style={{
                          padding: 0, borderRadius: 7, overflow: 'hidden', cursor: 'pointer', width: 'calc(50% - 3px)',
                          border: on ? '2px solid #38b6ff' : '1px solid var(--line)',
                          background: 'transparent', textAlign: 'center',
                        }}>
                        <span style={{ display: 'block', height: 20, background: `linear-gradient(90deg, ${stops})` }} />
                        <span style={{ display: 'block', fontSize: 10, padding: '2px 3px', fontWeight: on ? 700 : 400, color: on ? '#38b6ff' : 'var(--muted)' }}>
                          {k ? short : 'Default'}
                        </span>
                      </button>
                    );
                  })}
              </div>
              <p style={{ margin: 0 }}>
                Click a swatch or use the dropdown — they do the same thing. The
                montage cycles through the chosen palette, a different colour pair
                on each shot; the preview shows two of them on {shot ? 'one of this client\u2019s photos' : 'a photo (add photos to see it)'}.
              </p>
              <p style={{ margin: '7px 0 0', color: '#d8b56b' }}>
                The preview uses the same multiply and screen blending the render
                does, so it should be close — but no duotone render has been made
                with these palettes yet, and previews have historically come out
                darker than the finished render. Treat it as a good guide, not a
                proof.
              </p>
            </div>
          </div>
        </div>
      );
  };

  function editPhoto(clientId, key, patch) {
    setPhotoEdits((prev) => {
      const cur = prev.photos[key] || { anchor: 'top', fit: null, size: 100, removed: false, colorCorrect: false, mode: 'color', contrast: 100, saturation: 100, posX: null, posY: null };
      const next = { ...prev, photos: { ...prev.photos, [key]: { ...cur, ...patch } } };
      persistEdits(clientId, next);
      return next;
    });
  }


  // Replace one photo in place: upload the fixed file straight to R2 (presigned
  // PUT — big files skip Vercel), then repoint the media row so the montage uses
  // it in the same slot. The slot's edits carry over; the original stays in R2.
  async function replacePhoto(clientId, oldKey, file) {
    if (!file) return;
    if (!file.type || !file.type.startsWith('image/')) {
      setMErr(true); setMMsg('Replacement must be an image file.'); return;
    }
    setReplacing(oldKey);
    setMErr(false); setMMsg('');
    try {
      const { url, key: newKey } = await api('/api/admin/upload-url', {
        method: 'POST',
        body: JSON.stringify({ clientId, contentType: file.type }),
      });
      const put = await fetch(url, { method: 'PUT', headers: { 'Content-Type': file.type }, body: file });
      if (!put.ok) throw new Error('Upload to storage failed');
      await api('/api/admin/montage/replace-photo', {
        method: 'POST',
        body: JSON.stringify({ clientId, oldKey, newKey, filename: file.name, contentType: file.type, sizeBytes: file.size }),
      });
      await loadProjPhotos(clientId, true); // refresh with the swapped-in image
      setMMsg('Photo replaced — the montage will use the new version.');
    } catch (err) {
      setMErr(true); setMMsg('Replace failed: ' + err.message);
    }
    setReplacing(null);
  }

  const addSegment = () => setSegments((s) => [...s, newSegment()]);
  const removeSegment = (key) => setSegments((s) => (s.length > 1 ? s.filter((x) => x.key !== key) : s));
  const updateSegment = (key, patch) => setSegments((s) => s.map((x) => (x.key === key ? { ...x, ...patch } : x)));

  // framing adjustments
  const [adjFor, setAdjFor] = useState(null); // montage row being adjusted
  // REVISE A RENDER. Josh 9/14: "client wants to change 1 image in a low rez
  // clip. I want to open that exact clip - keep all the transitions exactly the
  // same but swap an image or add or remove an image." The render's own
  // snapshot is opened as a strip; swap / remove / insert edit a local copy of
  // the play order; Render revision sends it to finalize, which keeps every
  // snapshotted photo's edits and every render setting, and builds a new row.
  const [revFor, setRevFor] = useState(null);      // montage row being revised
  const [revSeq, setRevSeq] = useState([]);        // [{ type:'photo', r2_key, url, filename } | { type:'placeholder', name }]
  const [revThumbs, setRevThumbs] = useState({});  // r2_key -> { url, filename } for the snapshot's photos
  const [revLoading, setRevLoading] = useState(false);
  const [revPick, setRevPick] = useState(null);    // { pos, mode: 'swap' | 'insert' } — the library picker is open for this slot
  const [revBusy, setRevBusy] = useState(false);
  const [revMsg, setRevMsg] = useState('');
  const [revSeqNum, setRevSeqNum] = useState('');  // orange import number typed into the Revise picker
  // Josh 9/20: "if I make a change in an export I'd like that change to show in
  // the albums page too." Swap → new photo takes the old one's slot in Edit
  // Photos, old one goes to Removed images; Remove → old one goes to Removed
  // images. Add/Upload leave the albums alone. Untick for a one-off render.
  const [revApply, setRevApply] = useState(true);
  const [revSel, setRevSel] = useState(null);      // slot index open in the big editor inside Revise
  // The snapshot stores edits under the render's names; the editor uses Edit Photos' names.
  const snapEdits = (e) => ({
    anchor: ['top', 'center', 'bottom', 'left', 'right'].includes(e.framing) ? e.framing : 'top',
    fit: e.fit === 'fill' ? 'fill' : e.fit === 'fit' ? 'fit' : null,
    size: Number(e.size) || 100, mode: ['color', 'bw', 'sepia'].includes(e.mode) ? e.mode : 'color',
    contrast: Number.isFinite(Number(e.contrast)) ? Number(e.contrast) : 100,
    saturation: Number.isFinite(Number(e.saturation)) ? Number(e.saturation) : 100,
    posX: Number.isFinite(Number(e.posX)) ? Number(e.posX) : null, posY: Number.isFinite(Number(e.posY)) ? Number(e.posY) : null,
    colorCorrect: !!e.colorCorrect,
  });
  const [revKey, setRevKey] = useState('#FF00FF');   // key colour for the revision (Josh 9/15)
  const [batchBusy, setBatchBusy] = useState(false);   // batch alpha export in flight
  const [numGridOpen, setNumGridOpen] = useState(false); // the pick-by-number grid in the alpha panel
  // Hand over a set of finished alpha pairs (colour + matte each), spaced so
  // Chrome does not drop one, and mark each pair downloaded so the next
  // "Download new" only offers what is new.
  function downloadPairs(pairs) {
    const files = [];
    // A "Background included" single file has no pair id — do NOT look up a
    // matte for it (9/20: alphaPair null matched an old un-paired matte, so six
    // copies of 098HRM came down beside single-file finals).
    for (const m of pairs) { files.push(m); if (m.alphaPair) files.push(montages.find((x) => x.alphaPair === m.alphaPair && x.matte)); }
    files.filter(Boolean).forEach((v, i) => setTimeout(() => {
      const a = document.createElement('a');
      a.href = v.downloadUrl || v.url; a.download = ''; a.rel = 'noopener';
      document.body.appendChild(a); a.click(); a.remove();
    }, i * 1500));
    for (const m of pairs) reviewMontage(m.id, { alphaDownloaded: true });
    setBatchDownloaded(true);
    setMMsg(`Step 2 done — downloading ${files.filter(Boolean).length} files (${pairs.length} pair${pairs.length === 1 ? '' : 's'}). If Chrome asks to allow multiple downloads, click Allow. Then Step 3: click Alpha Merge in the Dock.`);
  }
  const [batchDownloaded, setBatchDownloaded] = useState(false); // Step 2 pressed → highlight Step 3
  const [alphaPanelOpen, setAlphaPanelOpen] = useState(null);
  const [planOpen, setPlanOpen] = useState(true);            // the "New montage details" pill in Finish    // null = automatic (open when starred/ready), true/false = the arrow
  const [revModeState, setRevMode] = useState('normal'); // 'normal' | 'alpha' (colour + matte pair) | 'matte' (matte only)
  // Drag-to-reorder inside the Revise strip — local only, same gesture and the
  // same green landing bar as Edit Photos. Josh: "can I reorder the images the
  // way we can in the edit photo with the click and drag and the green side
  // panel shows where it will land?"
  // Upload a brand-new photo straight into the slot being swapped / added. It
  // becomes a real upload in the client's library (end of the loose photos),
  // so it has an import number and any montage can use it later.
  const revUploadRef = useRef(null);
  const [revUploading, setRevUploading] = useState(false);
  async function revUpload(clientId, file) {
    if (!file || !revPick) return;
    if (!file.type || !file.type.startsWith('image/')) { setRevMsg('That is not an image file.'); return; }
    setRevUploading(true); setRevMsg('');
    try {
      const { url, key } = await api('/api/admin/upload-url', { method: 'POST', body: JSON.stringify({ clientId, contentType: file.type }) });
      const put = await fetch(url, { method: 'PUT', headers: { 'Content-Type': file.type }, body: file });
      if (!put.ok) throw new Error('Upload to storage failed');
      const r = await api('/api/admin/montage/add-photo', { method: 'POST', body: JSON.stringify({ clientId, key, filename: file.name, contentType: file.type, sizeBytes: file.size }) });
      revChoose({ key: r.key, url: r.url, filename: r.filename, importSeq: null });
      loadProjPhotos(clientId, true); // it is in the library now
    } catch (e) {
      setRevMsg(`Upload failed: ${e.message}`);
    } finally {
      setRevUploading(false);
    }
  }
  const revDrag = useRef(null);                    // index being dragged
  const [revOver, setRevOver] = useState(null);    // { pos, side: 'before' | 'after' }
  function revMove(from, pos, side) {
    setRevSel(null);
    setRevSeq((sq) => {
      if (from == null || from < 0 || from >= sq.length) return sq;
      const next = sq.slice();
      const [moved] = next.splice(from, 1);
      let ti = pos > from ? pos - 1 : pos;
      if (side === 'after') ti += 1;
      next.splice(Math.max(0, Math.min(next.length, ti)), 0, moved);
      return next;
    });
  }

  async function openRevise(m) {
    if (revFor?.id === m.id) { setRevFor(null); return; }
    setRevFor(m); setRevPick(null); setRevSel(null); setRevMsg(''); setRevLoading(true); setRevSeq([]);
    setRevKey(m.keyColor || '#000000'); setRevMode('normal');
    try {
      const { photos, sequence } = await api(`/api/admin/montage/photos?montageId=${m.id}`);
      const th = {};
      for (const p of (photos || [])) th[p.key] = { url: p.url, filename: p.filename, importSeq: p.importSeq ?? null };
      setRevThumbs(th);
      if (!Array.isArray(sequence)) throw new Error('This render was made before its exact settings were saved, so it cannot be revised — run a fresh draft.');
      setRevSeq(sequence.map((e) => (e.type === 'placeholder'
        ? { type: 'placeholder', name: e.name }
        : { type: 'photo', r2_key: e.r2_key, libKey: e.sourceKey || e.r2_key, edits: snapEdits(e), ...(th[e.renderKey] || th[e.r2_key] || {}) })));
      // The library picker draws on the client's Edit Photos strip.
      if (m.clientId) loadProjPhotos(m.clientId);
    } catch (e) {
      setRevMsg(e.message || 'Could not open this render.');
    } finally {
      setRevLoading(false);
    }
  }
  // The library photo behind a Revise slot (by r2 key) — null for placeholders
  // or a photo no longer in the client's strip.
  function revSlotPhoto(e) {
    if (!e || e.type !== 'photo') return null;
    return projPhotos.find((ph) => ph.key === e.r2_key) || null;
  }
  async function revApplyToAlbums(X, Y, what) {
    if (!revApply || !revFor?.clientId || !X) return;
    if (projPhotosClientId !== revFor.clientId) return;
    const err = await swapPhotoObjs(revFor.clientId, X, Y, 'remove');
    setRevMsg(err ? `Albums not updated: ${err}` : `${what} — albums updated too (see Edit Photos${Y ? '' : ` · "${REMOVED_ALBUM}"`}).`);
  }
  function revRemove(pos) {
    const X = revSlotPhoto(revSeq[pos]);
    setRevSeq((sq) => sq.filter((_, i) => i !== pos)); setRevPick(null); setRevSel(null);
    revApplyToAlbums(X, null, 'Removed from this render');
  }
  function revChoose(p) {
    // p = a photo from the client's strip (projPhotos)
    if (revPick && revPick.mode === 'swap') {
      const X = revSlotPhoto(revSeq[revPick.pos]);
      if (X && X.id !== p.id) revApplyToAlbums(X, p, 'Swapped in this render');
    }
    setRevSeq((sq) => {
      const item = { type: 'photo', r2_key: p.key, url: p.url, filename: p.filename, importSeq: p.importSeq ?? null, added: true };
      if (!revPick) return sq;
      if (revPick.mode === 'swap') return sq.map((e, i) => (i === revPick.pos ? { ...item, swapped: true } : e));
      const next = sq.slice(); next.splice(revPick.pos + 1, 0, item); return next;
    });
    setRevPick(null);
  }
  async function renderRevision(full, modeArg = null) {
    if (!revFor) return;
    const revMode = modeArg || revModeState; // explicit mode wins (the alpha button passes it)
    const photos = revSeq.filter((e) => e.type === 'photo').length;
    if (!photos) { setRevMsg('A revision needs at least one photo.'); return; }
    const what = revMode === 'alpha' ? `${full ? 'full-rez' : 'low-rez'} keyable pair (colour + matte)` : revMode === 'matte' ? 'matte pass' : full ? 'full-rez file' : 'low-rez file';
    if (!window.confirm(`Render this revision as a ${what} (${photos} photos)? This starts ${revMode === 'alpha' ? 'two renders' : 'a new render'} (uses credits); the original is kept.`)) return;
    setRevBusy(true); setRevMsg('');
    try {
      await api('/api/admin/montage/finalize', {
        method: 'POST',
        body: JSON.stringify({ montageId: revFor.id, full: !!full || revMode === 'matte', matte: revMode === 'matte', alpha: revMode === 'alpha', keyColor: (!full && revKey === '#000000') ? '#00FF00' : revKey, sequence: revSeq.map((e) => (e.type === 'placeholder' ? { type: 'placeholder', name: e.name } : { r2_key: e.r2_key, ...(e.editsDirty && e.edits ? { edits: e.edits } : {}) })) }),
      });
      setRevMsg('Revision started — it will appear in the list as a new render.');
      setRevFor(null);
      loadMontages();
    } catch (e) {
      setRevMsg(e.message || 'Could not start the revision.');
    } finally {
      setRevBusy(false);
    }
  }
  const [adjPhotos, setAdjPhotos] = useState([]);
  const [adjMap, setAdjMap] = useState({});
  const [adjSpeed, setAdjSpeed] = useState('');
  const [adjBusy, setAdjBusy] = useState(false);
  const [showVid, setShowVid] = useState({}); // per-render preview toggle

  // Persist framing picks as they're made (refresh-proof). Fire-and-forget.
  function saveAdjustments(montageId, next) {
    apiParams('/api/admin/montage/adjust', {
      method: 'POST',
      body: JSON.stringify({ montageId, adjustments: next }),
    }).catch(() => {});
  }

  async function openAdjust(m) {
    if (adjFor?.id === m.id) { setAdjFor(null); return; }
    setAdjFor(m);
    setAdjMap(m.adjustments || {});
    setAdjSpeed(m.photoSeconds ? String(m.photoSeconds) : '');
    setAdjPhotos([]);
    try {
      const { photos } = await api(`/api/admin/montage/photos?clientId=${m.clientId}`);
      setAdjPhotos(photos);
    } catch (err) {
      setMErr(true);
      setMMsg(err.message);
    }
  }

  async function rerenderAdjusted() {
    if (!adjFor) return;
    setAdjBusy(true);
    setMMsg('');
    setMErr(false);
    try {
      await api('/api/admin/montage', {
        method: 'POST',
        body: JSON.stringify({
          clientId: adjFor.clientId,
          style: adjFor.style,
          title: adjFor.title,
          subtitle: adjFor.subtitle || null,
          watermark: adjFor.watermarked,
          photoSeconds: adjSpeed ? Number(adjSpeed) : null,
          adjustments: adjMap,
          photoSpec: adjFor.photoSpec || null,       // keep this render's photo selection
          includeCards: adjFor.includeCards !== false, // keep its cards choice
        }),
      });
      setMMsg('Re-render started with your framing fixes — it will appear as a new render below.');
      setAdjFor(null);
      loadMontages();
    } catch (err) {
      setMErr(true);
      setMMsg(err.message);
    }
    setAdjBusy(false);
  }

  // Hide/unhide a render (non-destructive — just filters it from the list).
  async function hideMontage(id, hidden) {
    try {
      await apiParams('/api/admin/montage/visibility', {
        method: 'POST',
        body: JSON.stringify({ montageId: id, hidden }),
      });
      loadMontages();
    } catch (err) {
      setMErr(true);
      setMMsg(err.message);
    }
  }

  // X on a render card: cancel it if it's still rendering, then remove it from
  // the list (hidden). Works on any clip — rendering or finished.
  async function removeClip(m) {
    const rendering = m.status === 'rendering' || m.status === 'queued';
    if (!window.confirm(rendering ? 'Cancel this render and remove it?' : 'Remove this render from the list?')) return;
    try {
      if (rendering) {
        await api('/api/admin/montage/cancel', { method: 'POST', body: JSON.stringify({ montageId: m.id }) }).catch(() => {});
      }
      await apiParams('/api/admin/montage/visibility', { method: 'POST', body: JSON.stringify({ montageId: m.id, hidden: true }) });
      loadMontages();
    } catch (err) {
      setMErr(true);
      setMMsg(err.message);
    }
  }

  async function syncMontage(id) {
    try {
      await api('/api/admin/montage/sync', {
        method: 'POST',
        body: JSON.stringify({ montageId: id }),
      });
      loadMontages();
    } catch (err) {
      setMErr(true);
      setMMsg(err.message);
    }
  }

  // Record review state (viewed / thumbs up-down) on a render. Stored in params
  // server-side; reloads the list to reflect the new label/rating.
  async function reviewMontage(id, patch) {
    // Show the change at once. The list is re-fetched every few seconds, and a
    // fetch that STARTED before the save landed can arrive after it and put
    // the old name back for one poll — which reads as "it didn't save".
    // Same for star / hide / viewed (Josh 9/16: "there is a delay" on the star):
    // flip it in the list immediately, save in the background, and only put it
    // back if the save fails.
    const local = {};
    if (patch.label !== undefined) local.label = String(patch.label || '').trim().slice(0, 80) || null;
    for (const k of ['starred', 'forAlpha', 'hidden', 'viewed']) if (patch[k] !== undefined) local[k] = !!patch[k];
    if (patch.alphaDownloaded !== undefined) local.alphaDownloadedAt = patch.alphaDownloaded ? new Date().toISOString() : null;
    let before = null;
    setMontages((prev) => prev.map((m) => { if (m.id !== id) return m; before = m; return { ...m, ...local }; }));
    try {
      await apiParams('/api/admin/montage/review', { method: 'POST', body: JSON.stringify({ montageId: id, ...patch }) });
      // No full reload: the periodic poll picks up anything else, and a reload
      // here is what made the star feel slow.
    } catch (err) {
      if (before) setMontages((prev) => prev.map((m) => (m.id === id ? { ...m, ...Object.fromEntries(Object.keys(local).map((k) => [k, before[k]])) } : m)));
      setMErr(true);
      setMMsg(err.message);
    }
  }

  // Re-render an existing render at the other resolution, keeping EXACTLY its
  // settings (style, pace, cards, green-screen, and each photo's edits as they
  // were snapshotted). full=true → 1920×1080 no watermark; full=false → low-res
  // watermarked draft. Creates a new render row (uses Creatomate credits).
  async function rerenderMontage(id, full, matte = false, alpha = false) {
    const label = alpha ? `WITH ALPHA — two ${full ? 'full-res' : 'LOW-REZ (half size, ~¼ credits)'} passes (colour over black + matte). When both are ready, download the pair and run Alpha Merge to get the .mov with alpha` : matte ? 'MATTE PASS (full-res black & white luma matte — photos white, key backdrop black; use as a track matte instead of keying)' : full ? 'full-resolution (1920×1080, no watermark)' : 'low-resolution draft';
    if (!window.confirm(`Export a ${label} version with the exact same settings? This starts a new render (uses credits).`)) return;
    setMMsg('');
    setMErr(false);
    try {
      await api('/api/admin/montage/finalize', {
        method: 'POST',
        body: JSON.stringify({ montageId: id, full: !!full, matte: !!matte, alpha: !!alpha }),
      });
      setMMsg(`${alpha ? `${full ? 'Full-rez' : 'Low-rez'} alpha pair (colour + matte passes)` : matte ? 'Matte pass' : full ? 'Full-res' : 'Low-res'} render started — it’ll appear below when ready.`);
      loadMontages();
    } catch (err) {
      setMErr(true);
      setMMsg(err.message);
    }
  }

  // Fire one render per segment, in order. Segments that select no photos are
  // skipped. Reports how many queued and surfaces any per-segment errors.
  async function generateAll(c) {
    setMMsg('');
    setMErr(false);
    if (!mTitle.trim()) {
      setMErr(true);
      return setMMsg('Give it a title (the honoree) — it’s used on any segment that has title cards.');
    }
    const N = projPhotos.length;
    const plan = segments.filter((s) => parsePhotoSpec(s.photos, N).length > 0);
    if (!plan.length) {
      setMErr(true);
      return setMMsg(`No segment selects any photos — check the numbers against this client’s ${N} photo${N === 1 ? '' : 's'}.`);
    }
    setGenBusy(true);
    let ok = 0;
    const errs = [];
    const builtAll = [];
    for (const s of plan) {
      try {
        const segDelivery = deliveryOf(s);
        // A low-rez alpha pair only for a Keyable segment on the Alpha key; a
        // Background-included segment (or a chroma key) is one file.
        // Josh 9/28: low rez is NEVER a pair — one file on green/magenta to key.
        // Only Export Full Rez makes the colour + matte pair.
        const alphaPairForSeg = null;
        const r = await api('/api/admin/montage', {
          method: 'POST',
          body: JSON.stringify({
            clientId: c.id,
            ...(alphaPairForSeg ? { alphaPair: alphaPairForSeg, alphaRole: 'color' } : {}),
            style: s.style,
            title: mTitle.trim(),
            subtitle: mSubtitle.trim() || null,
            watermark: mWatermark,
            photoSeconds: (s.paceMode !== 'total' && s.speed) ? Number(s.speed) : null,
            totalSeconds: (() => {
              if (s.paceMode !== 'total') return null;
              const t = Number(s.tMin || 0) * 60 + Number(s.tSec || 0) + Number(s.tFrames || 0) / 30;
              return t > 0 ? Math.round(t * 1000) / 1000 : null;
            })(),
            photoSpec: s.photos.trim() || null,
            includeCards: s.cards,
            // Key-colour bookends only make sense on a keyable montage; a finished
            // look starts and ends on its own pictures.
            greenScreen: segDelivery === 'keyable' ? s.green === true : false,
            background: s.bgMode === 'green'
              ? { green: true }
              : s.bgMode === 'photoblur'
                ? { photoBlur: true, blur: bgBlurOf(s) }
              : ['soft_focus', 'linen', 'gradient'].includes(s.bgMode)
                ? { texture: s.bgMode, animated: true }
                : (s.bgMode === 'library' && s.bgKey)
                  // r2_key, not a URL — the route presigns it at render time so
                  // Export Full Rez still works days later.
                  ? { r2_key: s.bgKey, kind: s.bgKind || 'image', clipS: s.bgClipS || null, tint: s.bgTint || null, opacity: `${parseInt(s.bgOpacity || '50', 10)}%`, blur: bgBlurOf(s) }
                  : (s.bgMode === 'image' && s.bgUrl?.trim())
                    ? { url: s.bgUrl.trim(), tint: s.bgTint || null, opacity: `${parseInt(s.bgOpacity || '50', 10)}%`, blur: bgBlurOf(s) }
                    : null,
            // Multi Page motion options (only meaningful for the multi_page styles)
            mpTransition: s.mpTransition || 'record-fwd',
            mpStagger: s.mpStagger ? Number(s.mpStagger) : null,
            mpHold: s.mpHold ? Number(s.mpHold) : null,
            // Duotone background colour (only meaningful for the duotone styles)
            duoPalette: s.duoPalette || null,
            duoTreatment: s.duoTreatment || null,
            // Glass: the spotlight beams
            glassLight: s.glassLight !== false,
            // Framed Box: atmosphere on/off, and the frame's thickness + colour.
            // fbFrameW stays null when untouched — 0 is a real setting (no frame),
            // so "unset" and "off" must not collapse into the same value.
            fbAtmosphere: s.fbAtmosphere !== false,
            fbFrameW: (s.fbFrameW === null || s.fbFrameW === undefined) ? null : Number(s.fbFrameW),
            fbFrameColor: s.fbFrameColor || null,
            // The backdrop colour the montage is meant to be keyed against.
            keyColor: segDelivery === 'keyable' ? ((s.keyColor && s.keyColor !== '#000000') ? s.keyColor : '#00FF00') : '#000000',
            delivery: segDelivery,
            // Montage-wide border override from the style panel. 'edits' (the
            // default) sends null, so nothing changes for an untouched montage.
            atmo: s.atmoOn ? { on: true, intensity: Number(s.atmoI ?? 100), dust: Number(s.atmoDust ?? 100), leak: Number(s.atmoLeak ?? 100) } : null,
            neon: s.neonOn ? { on: true, intensity: Number(s.neonI ?? 100), thickness: Number(s.neonT ?? 100),
              colors: Array.isArray(s.neonColors) && s.neonColors.length ? s.neonColors : [s.neonColor || '#00E5FF'],
              color: s.neonColor || '#00E5FF', extras: s.neonExtras !== false } : null,
            styleBorder: s.sbMode === 'none'
              ? { mode: 'none' }
              : s.sbMode === 'custom'
                ? { mode: 'custom', w: Number(s.sbW ?? BORDER_DEFAULT.w), color: s.sbColor || BORDER_DEFAULT.color }
                : null,
            // MEvid Stills: order/screens from the segment, per-photo picks and
            // manual screens from the client's photo edits (only this segment's photos).
            stills: s.style === 'stills' ? (() => {
              const keys = parsePhotoSpec(s.photos, N).map((i) => projPhotos[i - 1]?.key).filter(Boolean);
              const picks = {};
              keys.forEach((k) => { const tr = photoEdits?.photos?.[k]?.stills?.transition; if (tr) picks[k] = tr; });
              const groups = (Array.isArray(photoEdits?.stillsGroups) ? photoEdits.stillsGroups : []).filter((g) => g.keys.every((k) => keys.includes(k)));
              return { mode: s.stillsMode || 'cycle', mix: Array.isArray(s.stillsMix) ? s.stillsMix : [], screens: s.stillsScreens || 'off', shadow: s.stillsShadow !== false, picks, groups, seed: Date.now() };
            })() : null,
          }),
        });
        if (r && r.built) builtAll.push(r.built);
        ok++;
        // GENERATE WITH ALPHA: an Alpha-key draft gets its low-rez MATTE companion
        // started right away, so the pair merges into a small .mov to cut with.
        if (alphaPairForSeg && r && r.montageId) {
          try { await api('/api/admin/montage/finalize', { method: 'POST', body: JSON.stringify({ montageId: r.montageId, full: false, matte: true, alphaPair: alphaPairForSeg, alphaRole: 'matte' }) }); }
          catch (err) { errs.push(`matte pass for ${s.style}: ${err.message}`); }
        }
      } catch (err) {
        errs.push(err.message);
      }
    }
    setGenBusy(false);
    setMErr(errs.length > 0);
    // WHAT THE ENGINE EMITTED. Only shown when an overlay was asked for, so it
    // stays out of the way on an ordinary render. It answers the question a
    // render alone cannot: if neon was switched on and this says 0, the setting
    // never reached the engine; if it says a number and the video has none,
    // Creatomate dropped the shapes. Different bugs, and one line tells them
    // apart instead of another render.
    const bSum = builtAll.reduce((a2, b) => ({
      neon: a2.neon + (b.neon || 0), dust: a2.dust + (b.dust || 0), leak: a2.leak + (b.leak || 0),
    }), { neon: 0, dust: 0, leak: 0 });
    // ALWAYS shown, not only when an overlay was asked for. Gated, its absence
    // was ambiguous: "no overlay requested" and "this browser is still running
    // the pre-deploy bundle" printed the exact same sentence, character for
    // character, so the line could not distinguish the two things it exists to
    // distinguish. Unconditional, its mere presence proves the new code is
    // running, and the numbers say what the engine emitted.
    const bTxt = ` Sent neon:${segments.some((x) => x.neonOn) ? 'on' : 'off'}`
      + ` dust:${segments.some((x) => x.atmoOn) ? 'on' : 'off'}`
      + ` — built ${bSum.neon} neon / ${bSum.dust} dust / ${bSum.leak} leak elements.`
      // MEvid Stills: a picked move that could not run (no cut-out yet, etc.)
      // says so here instead of silently playing its fallback.
      + builtAll.map((b) => (b.border ? ` Border: ${b.border}.` : '')).join('')
      + builtAll.flatMap((b) => (Array.isArray(b.notes) ? b.notes : [])).map((s) => ` ⚠ ${s}`).join('');
    setMMsg(
      `Queued ${ok} render${ok === 1 ? '' : 's'}${errs.length ? ` — ${errs.length} failed: ${errs.join('; ')}` : ''}.${bTxt} ` +
        'They’ll appear below as Rendering, then Ready. Renders take a few minutes; use Refresh.'
    );
    loadMontages();
  }

  // ---- Try the new styles ---------------------------------------------------
  // Fires ONE short watermarked draft per style in NEW_STYLES so a batch of new
  // looks can be seen for a couple of credits instead of a couple of hundred.
  // Deliberately cheap: the first TEST_PHOTOS photos, a fast pace, and NO title
  // cards (8 seconds of cards per render is pure waste when you're judging motion).
  //
  // Cost, using Creatomate's published formula
  //   credits = width x height x fps x seconds / 100,000,000
  // A watermarked draft renders at render_scale 0.5 -> 960x540, so one ~13-second
  // test is about 2 credits. Five styles is about 10. The estimate is shown on the
  // button so it is never a surprise.
  const TEST_PHOTOS = 6;
  const TEST_SECONDS_PER_PHOTO = 1.6;
  const testCreditEstimate = (styleCount) => {
    const perRender = (TEST_PHOTOS + 2) * TEST_SECONDS_PER_PHOTO; // +2 green bookends
    return Math.ceil(styleCount * (960 * 540 * 30 * perRender) / 100000000);
  };

  async function draftNewStyles(c) {
    setMMsg('');
    setMErr(false);
    const N = projPhotos.length;
    if (!N) { setMErr(true); return setMMsg('This client has no photos to test with.'); }
    if (!mTitle.trim()) { setMErr(true); return setMMsg('Give it a title first — the render is named from it.'); }
    const styles = NEW_STYLES.filter((s) => MONTAGE_STYLES.some((o) => o.value === s));
    setGenBusy(true);
    let ok = 0;
    const errs = [];
    for (const style of styles) {
      try {
        await api('/api/admin/montage', {
          method: 'POST',
          body: JSON.stringify({
            clientId: c.id,
            style,
            title: mTitle.trim(),
            subtitle: mSubtitle.trim() || null,
            watermark: true,                       // watermark ON = draft = half res = 1/4 credits
            photoSeconds: TEST_SECONDS_PER_PHOTO,
            totalSeconds: null,
            photoSpec: `1-${Math.min(TEST_PHOTOS, N)}`,
            includeCards: false,                   // judging motion, not title cards
            greenScreen: true,
            background: null,                      // each style's own default (green on these)
            mpTransition: 'record-fwd', mpStagger: null, mpHold: null,
          }),
        });
        ok++;
      } catch (err) {
        errs.push(`${style}: ${err.message}`);
      }
    }
    setGenBusy(false);
    setMErr(errs.length > 0);
    setMMsg(
      `Queued ${ok} test draft${ok === 1 ? '' : 's'} (~${testCreditEstimate(ok)} credits)` +
        `${errs.length ? ` — ${errs.length} failed: ${errs.join('; ')}` : ''}. ` +
        'They appear below as Rendering, then Ready.'
    );
    loadMontages();
  }

  async function handleLogin(e) {
    e.preventDefault();
    setLoggingIn(true);
    setLoginError('');
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) setLoginError(error.message);
    setLoggingIn(false);
  }

  async function handleCreate(e) {
    e.preventDefault();
    setCreating(true);
    setCreateError('');
    setTicket(null);
    try {
      const result = await api('/api/admin/clients', {
        method: 'POST',
        body: JSON.stringify(form),
      });
      setTicket(result);
      setForm({ display_name: '', last_name: '', email: '', event_date: '', event_type: '', honoree: '' });
      loadClients();
    } catch (err) {
      setCreateError(err.message);
    }
    setCreating(false);
  }

  async function resetPassword(id) {
    try {
      const result = await api(`/api/admin/clients/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ action: 'reset_password' }),
      });
      setTicket({ credentials: result.credentials, portal_link: null, reset: true });
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (e) {
      setListError(e.message);
    }
  }

  async function toggleArchive(id) {
    try {
      await api(`/api/admin/clients/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ action: 'toggle_archive' }),
      });
      loadClients();
    } catch (e) {
      setListError(e.message);
    }
  }

  // Correct a mistake made at setup. Most often the email, which is the
  // client's PORTAL USERNAME — mistype it and they cannot sign in at all.
  function startEditClient(c) {
    setEditError('');
    setEditing({
      id: c.id,
      display_name: c.display_name || '',
      last_name: c.last_name || '',
      email: c.email || '',
      event_date: c.event_date || '',
      event_type: c.event_type || '',
    });
    // Opened from the client list: bring their workspace up, because the
    // editor lives in the header pill.
    if (openClientId !== c.id) {
      pickClient(c);
      setOpenClientId(c.id);
      setActiveTool(null);
    }
  }

  async function saveClientDetails() {
    if (!editing) return;
    setEditBusy(true);
    setEditError('');
    try {
      await api(`/api/admin/clients/${editing.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          action: 'set_details',
          display_name: editing.display_name,
          last_name: editing.last_name,
          email: editing.email,
          event_date: editing.event_date,
          event_type: editing.event_type,
        }),
      });
      setEditing(null);
      loadClients();
    } catch (e) {
      setEditError(e.message);
    }
    setEditBusy(false);
  }

  function putWithProgress(url, file, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', url);
      xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
      };
      xhr.onload = () =>
        xhr.status >= 200 && xhr.status < 300
          ? resolve()
          : reject(new Error(`Upload failed (${xhr.status})`));
      xhr.onerror = () => reject(new Error('Upload failed (network)'));
      xhr.send(file);
    });
  }

  async function uploadOne(file) {
    const contentType = file.type || 'application/octet-stream';
    const { url, key } = await api('/api/admin/upload-url', {
      method: 'POST',
      body: JSON.stringify({ clientId: mClientId, contentType }),
    });
    await putWithProgress(url, file, setDPct);
    return { key, filename: file.name, contentType, size: file.size };
  }

  async function sendCut(e) {
    e.preventDefault();
    setDMsg('');
    if (!mClientId) return setDMsg('Pick a client first — open their workspace from the Clients list.');
    if (!dFiles.length) return setDMsg('Choose at least one video file to send.');

    try {
      // ---- FINAL: one OR more files → one bundled delivery, one email ----
      if (dKind === 'final') {
        setDPhase('uploading');
        const uploaded = [];
        for (let i = 0; i < dFiles.length; i++) {
          setDPct(0);
          setDMsg(dFiles.length > 1 ? `Uploading ${i + 1} of ${dFiles.length}…` : 'Uploading…');
          uploaded.push(await uploadOne(dFiles[i]));
        }
        setDPhase('saving');
        const result = await api('/api/admin/deliver-set', {
          method: 'POST',
          body: JSON.stringify({ clientId: mClientId, files: uploaded, note: dNote, sendTo: dSendTo, ccClient: dCcClient }),
        });
        setDPhase(result.emailed ? 'done' : 'error');
        setDMsg(
          result.emailed
            ? `Sent — ${result.count} final${result.count === 1 ? '' : 's'} delivered in one email.`
            : `Saved, but the email did not send${result.emailError ? ` (${result.emailError})` : ''}.`
        );
        setDFiles([]);
        if (dFileRef.current) dFileRef.current.value = '';
        setDSendTo('');
        setDCcClient(false);
        loadSentCuts(mClientId);
        return;
      }

      // ---- ROUGH CUT: single file through the watermark pipeline ----
      const file = dFiles[0];
      setDPhase('uploading');
      setDPct(0);
      const up = await uploadOne(file);
      setDPhase('saving');
      const durationSec = await readVideoDuration(file);
      const result = await api('/api/admin/deliver', {
        method: 'POST',
        body: JSON.stringify({
          clientId: mClientId,
          key: up.key,
          filename: up.filename,
          contentType: up.contentType,
          size: up.size,
          kind: dKind,
          note: dNote,
          version: dVersion,
          sendTo: dSendTo,
          ccClient: dCcClient,
          durationSec,
          watermark: !dNoWatermark,
        }),
      });

      setDPhase('done');
      if (result.watermarking) {
        setDMsg(dFiles.length > 1
          ? 'Uploaded the first file — watermarking now. (Rough cuts send one at a time; only finals bundle into one email.)'
          : 'Uploaded — watermarking now… (usually a minute or two)');
        setDSendTo('');
        setDCcClient(false);
        if (result.cutRenderId) pollCutStatus(result.cutRenderId, mClientId);
      } else {
        setDMsg(
          result.emailed
            ? 'Sent — the client has the file and an email is on its way.'
            : `Saved to the client's portal, but the email did not send${
                result.emailError ? ` (${result.emailError})` : ''
              }. Check Postmark env vars.`
        );
        loadSentCuts(mClientId);
      }
      setDNoWatermark(true); // back to the default (no watermark) for the next send
      setDFiles([]);
      if (dFileRef.current) dFileRef.current.value = '';
    } catch (err) {
      setDPhase('error');
      setDMsg(err.message || 'Something went wrong.');
    }
  }

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const siteUrl = typeof window !== 'undefined' ? window.location.origin : '';

  // ---- Inline tool windows (rendered inside an open client's workspace) ----

  function renderCutTool() {
    const sentVers = new Set(sentCuts.map((cut) => String(cut.version || '').trim()).filter(Boolean));
    const VBTNS = dKind === 'final' ? ['FINAL'] : ['V1', 'V2', 'V3', 'V4'];
    const isCustom = dVersion !== '' && !VBTNS.includes(dVersion);
    const versionBtnStyle = (label) => {
      const isNext = dVersion === label;
      const sent = sentVers.has(label);
      return {
        border: '1px solid ' + (isNext ? 'transparent' : sent ? '#6e2f34' : 'var(--line)'),
        background: isNext ? 'linear-gradient(135deg,#2f9e6a,#43c088)' : sent ? '#2a1618' : 'var(--panel2, #1e242c)',
        color: isNext ? '#08130d' : sent ? '#ff9a9a' : 'var(--text)',
        borderRadius: 8, padding: '6px 13px', fontSize: 13, fontWeight: 650, cursor: 'pointer',
      };
    };
    return (
      <div className="tool-window" style={{ marginTop: 16 }}>
        <p style={{ color: 'var(--muted)', fontSize: 13, marginTop: 0 }}>
          Uploads to this client’s portal and emails a link. Rough cuts go out as-is by default; untick
          the box to add the logo + version watermark (exported at 720p). Finals go out clean and full-res.
        </p>
        <form onSubmit={sendCut}>
          <div className="field-group">
            <span className="field-label">What is this?</span>
            <div className="choices">
              <label className="choice">
                <input
                  type="radio"
                  name="d_kind"
                  checked={dKind === 'rough_cut'}
                  onChange={() => { setDKind('rough_cut'); setDVersion(dNextV); setDCustomOpen(false); if (dNoteAuto) setDNote(brandNote('rough_cut', dNextV)); }}
                />
                Rough cut
              </label>
              {dKind === 'rough_cut' && (
                <label className="choice" title="Sends the file exactly as uploaded — no Creatomate render, delivered in seconds. Use when the watermark render is stuck or the cut is going to someone you trust.">
                  <input type="checkbox" checked={dNoWatermark} onChange={(ev) => setDNoWatermark(ev.target.checked)} />
                  No watermark — send as-is (untick to add the logo + version watermark)
                </label>
              )}
              <label className="choice">
                <input
                  type="radio"
                  name="d_kind"
                  checked={dKind === 'final'}
                  onChange={() => { setDKind('final'); setDVersion('FINAL'); setDCustomOpen(false); if (dNoteAuto) setDNote(brandNote('final', 'FINAL')); }}
                />
                Final (clean, full-res)
              </label>
            </div>
          </div>

          <div className="field-group">
            <span className="field-label">{dKind === 'final' ? 'Label' : 'Version'}</span>
            <div style={{ display: 'flex', gap: 7, alignItems: 'center', flexWrap: 'wrap' }}>
              {VBTNS.map((label) => (
                <button type="button" key={label} style={versionBtnStyle(label)}
                  onClick={() => { setDVersion(label); setDCustomOpen(false); if (dNoteAuto) setDNote(brandNote(dKind, label)); }}>
                  {label}
                </button>
              ))}
              {(dCustomOpen || isCustom) ? (
                <input
                  autoFocus
                  value={isCustom ? dVersion : ''}
                  placeholder={dKind === 'final' ? 'e.g. FINAL Revised' : 'Name it…'}
                  onChange={(e) => { setDVersion(e.target.value); if (dNoteAuto) setDNote(brandNote(dKind, e.target.value)); }}
                  onBlur={() => { if (!dVersion.trim()) setDCustomOpen(false); }}
                  style={{ width: 130, padding: '6px 10px', borderRadius: 8, border: '1px solid #43c088',
                    background: 'var(--panel2, #1e242c)', color: 'var(--text)', fontSize: 13 }}
                />
              ) : (
                <button type="button" onClick={() => { setDCustomOpen(true); setDVersion(''); if (dNoteAuto) setDNote(brandNote(dKind, '')); }}
                  style={{ border: '1px solid var(--line)', background: 'var(--panel2, #1e242c)', color: 'var(--muted)',
                    borderRadius: 8, padding: '6px 13px', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>
                  ＋ Custom
                </button>
              )}
            </div>
            <div style={{ display: 'flex', gap: 16, marginTop: 8, fontSize: 11.5, color: 'var(--muted)' }}>
              <span><span style={{ display: 'inline-block', width: 9, height: 9, borderRadius: 9, background: '#e5484d', marginRight: 5 }} />already sent</span>
              <span><span style={{ display: 'inline-block', width: 9, height: 9, borderRadius: 9, background: '#43c088', marginRight: 5 }} />next to send</span>
            </div>
          </div>

          <label htmlFor="d_file">{dKind === 'final' ? 'Video file(s)' : 'Video file'}</label>
          <div
            onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={(e) => { e.preventDefault(); setDragOver(false); }}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              const fs = [...(e.dataTransfer.files || [])].filter((f) => f && (f.type.startsWith('video/') || !f.type));
              if (fs.length) setDFiles((prev) => [...prev, ...fs]);
              if (dFileRef.current) dFileRef.current.value = '';
            }}
            onClick={() => dFileRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') dFileRef.current?.click(); }}
            style={{
              border: `2px dashed ${dragOver ? 'var(--blue, #2563eb)' : 'var(--line)'}`,
              borderRadius: 10,
              padding: '18px 16px',
              textAlign: 'center',
              cursor: 'pointer',
              background: dragOver ? 'rgba(37,99,235,0.06)' : 'transparent',
              color: 'var(--muted)',
              fontSize: 14,
            }}
          >
            {dFiles.length ? (
              <span style={{ color: 'var(--text)' }}>{dFiles.length} file{dFiles.length === 1 ? '' : 's'} selected — click to add more</span>
            ) : (
              <>Drag &amp; drop {dKind === 'final' ? 'video(s)' : 'a video'} here, or <span style={{ color: 'var(--text)', textDecoration: 'underline' }}>click to choose</span></>
            )}
          </div>
          <input
            id="d_file"
            ref={dFileRef}
            type="file"
            accept="video/*"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => { const fs = [...(e.target.files || [])]; if (fs.length) setDFiles((prev) => [...prev, ...fs]); }}
          />
          {dFiles.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5, marginTop: 8 }}>
              {dFiles.map((f, i) => (
                <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, background: 'var(--panel2, #1e242c)', border: '1px solid var(--line)', borderRadius: 8, padding: '6px 10px' }}>
                  <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'var(--text)' }}>{f.name}</span>
                  <button type="button" onClick={() => setDFiles((prev) => prev.filter((_, j) => j !== i))} style={{ background: 'transparent', border: 'none', color: 'var(--muted)', cursor: 'pointer', fontSize: 15, lineHeight: 1 }} title="Remove">×</button>
                </div>
              ))}
            </div>
          )}
          {dFiles.length > 1 && (
            <p style={{ color: 'var(--muted)', fontSize: 11.5, marginTop: 6 }}>
              {dKind === 'final'
                ? 'These will be delivered together — one email, one page, your filenames kept as the labels.'
                : 'Rough cuts send one at a time — only the first will send. Switch to Final to bundle them.'}
            </p>
          )}

          <label htmlFor="d_sendto">Send to</label>
          <input
            id="d_sendto"
            type="text"
            value={dSendTo}
            onChange={(e) => setDSendTo(e.target.value)}
            placeholder="Blank = the client · or name@email.com, another@email.com"
          />
          <p style={{ color: 'var(--muted)', fontSize: 11.5, marginTop: 4 }}>
            Blank sends to the client. Add one or more addresses (comma-separated) to send elsewhere.
          </p>
          {dSendTo.trim() && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, color: 'var(--text)', margin: '2px 0 8px' }}>
              <input type="checkbox" checked={dCcClient} onChange={(e) => setDCcClient(e.target.checked)} />
              Also send to the client
            </label>
          )}

          <label htmlFor="d_note">Note to the client (auto-filled — edit freely, shown in the email)</label>
          <textarea
            id="d_note"
            value={dNote}
            onChange={(e) => { setDNote(e.target.value); setDNoteAuto(false); }}
            placeholder="Main Event Studio — here's your latest cut…"
          />

          {sentCuts.length > 0 && (
            <div style={{ marginTop: 8 }}>
              <span className="field-label">Previously sent — resend any version</span>
              <div style={{ border: '1px solid var(--line)', borderRadius: 9, overflow: 'hidden', marginTop: 6 }}>
                {sentCuts.map((cut) => (
                  <div key={cut.id} style={{ borderTop: '1px solid var(--line)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 11px', fontSize: 13, flexWrap: 'wrap' }}>
                      <span style={{ fontWeight: 700, fontSize: 11, background: '#20303f', color: '#7fb0ff', border: '1px solid #2a4258', borderRadius: 20, padding: '2px 8px', whiteSpace: 'nowrap' }}>
                        {cut.version || (cut.kind === 'final' ? 'FINAL' : '—')}
                      </span>
                      {cut.viewUrl ? (
                        <a href={cut.viewUrl} target="_blank" rel="noopener noreferrer" title="View the cut that was sent to the client" style={{ color: 'var(--text)', textDecoration: 'underline', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 120 }}>{cut.filename}</a>
                      ) : (
                        <span style={{ color: 'var(--muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 120 }}>{cut.filename}</span>
                      )}
                      {cut.shareUrl && (
                        <button type="button" className="btn-ghost" style={{ padding: '4px 10px', fontSize: 12 }} title="Copy a no-login link you can forward to anyone" onClick={() => copyShareLink(cut)}>
                          {copiedId === cut.id ? 'Copied ✓' : 'Copy link'}
                        </button>
                      )}
                      <button type="button" className="btn-ghost" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => { setRowSendId(rowSendId === cut.id ? null : cut.id); setRowSendEmail(''); }}>Send to…</button>
                      <button type="button" className="btn-ghost" style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => resendCut(cut)}>Resend</button>
                    </div>
                    {rowSendId === cut.id && (
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '0 11px 10px 11px' }}>
                        <input
                          type="text"
                          autoFocus
                          value={rowSendEmail}
                          onChange={(e) => setRowSendEmail(e.target.value)}
                          onKeyDown={(e) => { if (e.key === 'Enter' && rowSendEmail.trim()) resendCutTo(cut, rowSendEmail); if (e.key === 'Escape') setRowSendId(null); }}
                          placeholder="Send this version to… name@email.com"
                          style={{ flex: 1, padding: '7px 10px', borderRadius: 8, border: '1px solid var(--line)', background: 'var(--panel2, #1e242c)', color: 'var(--text)', fontSize: 13 }}
                        />
                        <button type="button" className="btn-primary" style={{ padding: '6px 14px', fontSize: 12.5 }} disabled={!rowSendEmail.trim()} onClick={() => resendCutTo(cut, rowSendEmail)}>Send</button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {(dPhase === 'uploading' || dPhase === 'saving') && (
            <div className="progress" style={{ marginTop: 14 }}>
              <span style={{ width: `${dPhase === 'saving' ? 100 : dPct}%` }} />
            </div>
          )}
          {dMsg && (
            <p className={dPhase === 'error' ? 'msg-error' : 'msg-ok'} style={{ fontSize: 14 }}>
              {dMsg}
            </p>
          )}
          <button className="btn-primary" disabled={dPhase === 'uploading' || dPhase === 'saving'}>
            {dPhase === 'uploading'
              ? `Uploading… ${dPct}%`
              : dPhase === 'saving'
              ? 'Sending…'
              : `Upload & send${dVersion ? ` · ${dVersion}` : ''}`}
          </button>
        </form>
      </div>
    );
  }

  function renderFilesTool(c) {
    const showing = mediaClientId === c.id;
    const files = showing ? mediaFiles : [];
    const groups = {};
    for (const f of files) {
      const k = f.folderPath || '';
      (groups[k] = groups[k] || []).push(f);
    }
    const isHiddenGroup = (k) => k !== '' && k !== TRASH_FOLDER && groups[k].length > 0 && groups[k].every((f) => f.hidden);
    const keys = Object.keys(groups).sort((a, b) => {
      const ha = isHiddenGroup(a), hb = isHiddenGroup(b);
      if (ha !== hb) return ha ? 1 : -1;            // hidden albums last
      return a === '' ? -1 : b === '' ? 1 : a.localeCompare(b, undefined, { numeric: true });
    });
    const folderNames = keys.filter((k) => k !== '');
    const orderedIds = keys.flatMap((k) => groups[k].map((f) => f.id)); // on-screen order (shift-range)
    const selN = selIds.size;
    return (
      <div className="tool-window" style={{ marginTop: 16, position: 'relative' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <p style={{ color: 'var(--muted)', fontSize: 13, margin: 0 }}>
            {mediaLoading && !showing
              ? 'Loading files…'
              : `${files.length} file${files.length === 1 ? '' : 's'}. Edit a number to reorder, rename files or folders, type a folder to move a file, or delete. Tick photos (or drag a box across them) to select, then Download selected. Changes save as you make them — this view auto-refreshes.`}
          </p>
          <button type="button" className="btn-ghost" onClick={() => loadMedia(c.id, true)}>Refresh</button>
        </div>
        {zipMsg && (
          <div style={{ margin: '10px 0 0', fontSize: 13.5, fontWeight: 600, padding: '8px 12px', borderRadius: 8,
            border: `1px solid ${zipMsg.startsWith('Download failed') ? 'var(--red)' : 'var(--ok, #1f6d3a)'}`,
            background: zipMsg.startsWith('Download failed') ? 'rgba(122,34,48,0.12)' : 'rgba(31,109,58,0.12)',
            color: zipMsg.startsWith('Download failed') ? 'var(--red)' : 'var(--ok, #1f6d3a)' }}>
            {zipMsg}
          </div>
        )}

        {selN > 0 && (
          <div style={{ position: 'sticky', top: 8, zIndex: 20, display: 'flex', alignItems: 'center', gap: 10, margin: '10px 0 4px', padding: '9px 12px', borderRadius: 10, border: '1px solid var(--blue)', background: 'linear-gradient(180deg, rgba(61,123,255,0.16), rgba(61,123,255,0.06))', boxShadow: '0 6px 22px rgba(61,123,255,0.20)' }}>
            <strong style={{ fontSize: 14 }}><span style={{ color: 'var(--blue)' }}>{selN}</span> selected</strong>
            <span style={{ flex: 1 }} />
            <button type="button" className="btn-primary" style={{ padding: '5px 12px', fontSize: 12.5 }} disabled={zipBusy} onClick={() => downloadSelectedZip(c.id)}>{zipBusy ? 'Zipping…' : `⬇ Download ${selN} as ZIP`}</button>
            <button type="button" className="btn-ghost" style={{ padding: '5px 10px', fontSize: 12.5 }} onClick={clearSel}>Clear</button>
          </div>
        )}

        <datalist id={`folders_${c.id}`}>
          {folderNames.map((n) => <option key={n} value={n} />)}
        </datalist>
        {showing && files.length === 0 && !mediaLoading && (
          <p style={{ color: 'var(--muted)', fontSize: 14 }}>This client hasn’t uploaded any files yet.</p>
        )}

        <div ref={filesBoxRef} onMouseDown={lassoDown} style={{ position: 'relative' }}>
        {keys.map((k) => {
          const list = groups[k];
          const isLoose = k === '';
          const isTrash = k === TRASH_FOLDER;
          const isAlbum = !isLoose && !isTrash;
          const hidden = isAlbum && list.length > 0 && list.every((f) => f.hidden);
          const allSel = list.length > 0 && list.every((f) => selIds.has(f.id));
          // Squared-off card per section: purple for albums, muted for loose/trash,
          // dashed + dimmed for a hidden album.
          const cardStyle = {
            marginTop: 16, borderRadius: 14, padding: '12px 14px 8px',
            border: hidden ? '1.5px dashed var(--line)' : isAlbum ? '1.5px solid #4a3d6b' : '1px solid var(--line)',
            background: hidden ? 'rgba(127,127,127,0.03)' : isAlbum ? 'linear-gradient(160deg, rgba(124,92,255,0.07), rgba(124,92,255,0.02))' : 'rgba(127,127,127,0.03)',
            opacity: hidden ? 0.6 : 1,
          };
          if (hidden && !hiddenOpen.has(k)) {
            return (
              <section key={k} style={{ ...cardStyle, padding: '8px 14px', marginTop: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 13 }}>
                  <span style={{ width: 10, height: 10, borderRadius: 3, background: 'var(--muted)', flex: '0 0 auto' }} />
                  <strong>{k}</strong>
                  <span style={{ color: 'var(--muted)', fontSize: 12 }}>hidden · {list.length} photo{list.length === 1 ? '' : 's'} · not shown to the client or the Montage Maker</span>
                  <span style={{ marginLeft: 'auto', display: 'flex', gap: 10 }}>
                    <button type="button" className="btn-ghost" style={{ fontSize: 12 }} onClick={() => setHiddenOpen((st) => new Set(st).add(k))}>Show files</button>
                    <button type="button" className="btn-ghost" style={{ fontSize: 12, color: 'var(--ok)' }} disabled={mediaBusy} onClick={() => mediaAction(c.id, { action: 'unhideBox', name: k })}>↩ Restore album</button>
                  </span>
                </div>
              </section>
            );
          }
          return (
            <section key={k || '__loose__'} style={cardStyle}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
                {isAlbum && <span style={{ width: 10, height: 10, borderRadius: 3, background: hidden ? 'var(--muted)' : '#7c5cff', flex: '0 0 auto' }} />}
                {isLoose ? (
                  <h3 className="folder-head" style={{ margin: 0 }}>Loose files</h3>
                ) : isTrash ? (
                  <h3 className="folder-head" style={{ margin: 0 }}>
                    Trash <span style={{ color: 'var(--muted)', fontWeight: 400, fontSize: 12 }}>· client-flagged for removal</span>
                  </h3>
                ) : (
                  <input
                    key={`fname_${k}`}
                    defaultValue={k}
                    title="Rename this whole album"
                    onBlur={(e) => {
                      const v = e.target.value.trim();
                      if (v && v !== k) mediaAction(c.id, { action: 'renameFolder', from: k, to: v });
                      else if (!v) e.target.value = k;
                    }}
                    style={{ fontWeight: 700, maxWidth: 240 }}
                  />
                )}
                {hidden && <span className="pill" style={{ fontSize: 10.5, color: 'var(--muted)' }}>hidden</span>}
                <span style={{ color: 'var(--muted)', fontSize: 12 }}>{list.length}</span>
                <span style={{ flex: 1 }} />
                {list.length > 0 && (
                  <button type="button" className="btn-ghost" style={{ fontSize: 12 }} onClick={() => selectIds(list.map((m) => m.id), !allSel)}>{allSel ? 'Deselect' : 'Select all'}</button>
                )}
                {!isTrash && list.length > 0 && (
                  <button type="button" className="btn-primary" style={{ fontSize: 12, padding: '5px 12px' }} disabled={zipBusy}
                    title={`Download all ${list.length} ${isAlbum ? 'photos in this album' : 'files'} as a ZIP (choose the folder on Chrome/Edge)`}
                    onClick={() => downloadAlbumZip(c.id, isLoose ? 'loose_files' : k, list)}>
                    {zipBusy ? 'Zipping…' : `⬇ Download ${isAlbum ? 'album' : 'all'} (${list.length})`}
                  </button>
                )}
                {isTrash ? (
                  pendingEmpty ? (
                    <span style={{ whiteSpace: 'nowrap' }}>
                      <button type="button" className="btn-ghost" style={{ color: 'var(--red)' }} disabled={mediaBusy} onClick={() => { mediaAction(c.id, { action: 'deleteMany', ids: list.map((m) => m.id) }); setPendingEmpty(false); }}>
                        Confirm empty ({list.length})
                      </button>{' '}
                      <button type="button" className="btn-ghost" onClick={() => setPendingEmpty(false)}>Cancel</button>
                    </span>
                  ) : (
                    <button type="button" className="btn-ghost" style={{ color: 'var(--red)' }} onClick={() => setPendingEmpty(true)}>
                      Empty Trash
                    </button>
                  )
                ) : (
                  <>
                    <button type="button" className="btn-ghost" style={{ fontSize: 12 }} disabled={mediaBusy} onClick={() => mediaAction(c.id, { action: 'renumber', ids: list.map((m) => m.id) })}>
                      Renumber 1…{list.length}
                    </button>
                    {isAlbum && (hidden ? (
                      <>
                        <button type="button" className="btn-ghost" style={{ fontSize: 12 }} onClick={() => setHiddenOpen((st) => { const n = new Set(st); n.delete(k); return n; })}>Fold</button>
                        <button type="button" className="btn-ghost" style={{ fontSize: 12, color: 'var(--ok)' }} disabled={mediaBusy} onClick={() => mediaAction(c.id, { action: 'unhideBox', name: k })}>↩ Restore album</button>
                      </>
                    ) : pendingHide === k ? (
                      <span style={{ whiteSpace: 'nowrap' }}>
                        <span style={{ color: 'var(--muted)', fontSize: 12, marginRight: 6 }}>Hide album + its {list.length} photos? (reversible)</span>
                        <button type="button" className="btn-ghost" style={{ fontSize: 12, color: 'var(--blue)' }} disabled={mediaBusy} onClick={() => { mediaAction(c.id, { action: 'hideBox', name: k }); setPendingHide(null); }}>Confirm hide</button>{' '}
                        <button type="button" className="btn-ghost" style={{ fontSize: 12 }} onClick={() => setPendingHide(null)}>Cancel</button>
                      </span>
                    ) : (
                      <button type="button" className="btn-ghost" style={{ fontSize: 12, color: 'var(--muted)' }} onClick={() => setPendingHide(k)} title="Hide this album and all its photos from the timeline, montage maker and client — reversible">🕶 Hide album</button>
                    ))}
                  </>
                )}
              </div>
              {list.map((f, idx) => {
                const sel = selIds.has(f.id);
                return (
                <div
                  key={`${f.id}-${f.sortNumber}-${f.folderPath}-${f.filename}`}
                  data-fid={f.id}
                  className="upload-row"
                  style={{ alignItems: 'center', gap: 8, flexWrap: 'wrap', borderBottom: '1px solid var(--line)', padding: '8px 6px', borderRadius: 8, background: sel ? 'rgba(61,123,255,0.12)' : 'transparent' }}
                >
                  <input
                    type="checkbox"
                    checked={sel}
                    title="Select for download"
                    onClick={(e) => toggleSel(f.id, e.shiftKey, orderedIds)}
                    onChange={() => {}}
                    style={{ width: 18, height: 18, accentColor: 'var(--blue)', cursor: 'pointer', flex: '0 0 auto' }}
                  />
                  <input
                    type="number"
                    defaultValue={f.sortNumber ?? ''}
                    title="Order number"
                    onBlur={(e) => {
                      const raw = e.target.value.trim();
                      const val = raw === '' ? null : Number(raw);
                      if (String(f.sortNumber ?? '') !== String(raw)) mediaAction(c.id, { action: 'update', id: f.id, sortNumber: val });
                    }}
                    style={{ width: 56 }}
                  />
                  {f.isVideo ? (
                    <button type="button" className="pill" style={{ fontSize: 11, cursor: 'pointer' }} title="Click to play larger"
                      onClick={() => setLightbox({ type: 'video', url: f.url, filename: f.filename, downloadUrl: f.downloadUrl, contentType: f.contentType })}>▶ video</button>
                  ) : (
                    <img src={f.url} alt={f.filename} title="Click to enlarge"
                      onClick={() => setLightbox({ type: 'image', url: f.url, filename: f.filename })}
                      style={{ width: 40, height: 40, objectFit: 'cover', borderRadius: 6, border: '1px solid var(--line)', cursor: 'zoom-in' }} />
                  )}
                  <input
                    defaultValue={f.filename}
                    title="File name"
                    onBlur={(e) => {
                      const v = e.target.value.trim();
                      if (v && v !== f.filename) mediaAction(c.id, { action: 'update', id: f.id, filename: v });
                      else if (!v) e.target.value = f.filename;
                    }}
                    style={{ flex: '1 1 160px', minWidth: 120 }}
                  />
                  <input
                    list={`folders_${c.id}`}
                    defaultValue={f.folderPath || ''}
                    placeholder="(loose)"
                    title="Folder — type or pick to move this file"
                    onBlur={(e) => {
                      const v = e.target.value.trim();
                      if (v !== (f.folderPath || '')) mediaAction(c.id, { action: 'update', id: f.id, folderPath: v });
                    }}
                    style={{ width: 130 }}
                  />
                  <span style={{ whiteSpace: 'nowrap' }}>
                    <button type="button" className="btn-ghost" disabled={mediaBusy || idx === 0} onClick={() => mediaMove(c.id, k, f.id, -1)} title="Move up">↑</button>{' '}
                    <button type="button" className="btn-ghost" disabled={mediaBusy || idx === list.length - 1} onClick={() => mediaMove(c.id, k, f.id, 1)} title="Move down">↓</button>
                  </span>
                  {!f.isVideo && (
                    <button type="button" className="linklike" disabled={mediaBusy} title="Rotate this photo 90°" onClick={() => mediaAction(c.id, { action: 'rotate', id: f.id })}>Rotate ↻</button>
                  )}
                  <a href={f.downloadUrl || f.url} download={f.filename} className="linklike">Download</a>
                  {pendingDelete === f.id ? (
                    <span style={{ whiteSpace: 'nowrap' }}>
                      <button type="button" className="btn-ghost" style={{ color: 'var(--red)' }} disabled={mediaBusy} onClick={() => { mediaAction(c.id, { action: 'delete', id: f.id }); setPendingDelete(null); }}>Confirm delete</button>{' '}
                      <button type="button" className="btn-ghost" onClick={() => setPendingDelete(null)}>Cancel</button>
                    </span>
                  ) : (
                    <button type="button" className="linklike" style={{ color: 'var(--red)' }} onClick={() => setPendingDelete(f.id)}>Delete</button>
                  )}
                </div>
                );
              })}
            </section>
          );
        })}
        {lassoBox && (
          <div style={{ position: 'absolute', left: lassoBox.x - (filesBoxRef.current ? filesBoxRef.current.getBoundingClientRect().left + window.scrollX : 0), top: lassoBox.y - (filesBoxRef.current ? filesBoxRef.current.getBoundingClientRect().top + window.scrollY : 0), width: lassoBox.w, height: lassoBox.h, border: '1.5px solid var(--blue)', background: 'rgba(61,123,255,0.14)', pointerEvents: 'none', zIndex: 30 }} />
        )}
        </div>
      </div>
    );
  }

  function renderIntakeTool(c) {
    const showing = intakeClientId === c.id;
    const data = showing ? intake : null;
    return (
      <div className="tool-window" style={{ marginTop: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <p style={{ color: 'var(--muted)', fontSize: 13, margin: 0 }}>
            {intakeLoading && !showing
              ? 'Loading intake…'
              : data
              ? `Submitted ${fmtDate(data.submitted_at || data.updated_at)} — read-only snapshot of what the client entered.`
              : 'This client hasn’t submitted their intake questionnaire yet.'}
          </p>
          <button type="button" className="btn-ghost" onClick={() => loadIntake(c.id, true)}>Refresh</button>
        </div>
        {data &&
          INTAKE_SECTIONS.map((sec) => (
            <div key={sec.title} style={{ marginTop: 16 }}>
              <h3 className="folder-head" style={{ margin: '0 0 8px' }}>{sec.title}</h3>
              <dl style={{ display: 'grid', gridTemplateColumns: 'minmax(150px, 220px) 1fr', gap: '6px 16px', margin: 0 }}>
                {sec.fields.map(([key, label]) => (
                  <Fragment key={key}>
                    <dt style={{ color: 'var(--muted)', fontSize: 13 }}>{label}</dt>
                    <dd style={{ margin: 0, fontSize: 14, whiteSpace: 'pre-wrap' }}>{intakeValue(key, data[key])}</dd>
                  </Fragment>
                ))}
              </dl>
            </div>
          ))}
      </div>
    );
  }

  function renderMontageTool(c) {
    const allRows = montages.filter((x) => x.clientId === c.id);
    const hiddenCount = allRows.filter((m) => m.hidden).length;
    const ts = (m) => { const d = new Date(m.createdAt).getTime(); return isNaN(d) ? 0 : d; };
    const cmp = {
      new: (a, b) => ts(b) - ts(a),
      old: (a, b) => ts(a) - ts(b),
      high: (a, b) => (a.watermarked ? 1 : 0) - (b.watermarked ? 1 : 0) || ts(b) - ts(a), // full rez first
      low: (a, b) => (b.watermarked ? 1 : 0) - (a.watermarked ? 1 : 0) || ts(b) - ts(a),  // low rez first
      style: (a, b) => String(a.style || '').localeCompare(String(b.style || '')) || ts(b) - ts(a),
    }[montageSort] || ((a, b) => ts(b) - ts(a));
    const rows = allRows
      .filter((m) => showHidden || !m.hidden)
      .slice()
      // starred keepers always float to the top; the chosen sort orders everything within that
      .sort((a, b) => (b.starred ? 1 : 0) - (a.starred ? 1 : 0) || cmp(a, b));
    return (
      <div className="tool-window" style={{ marginTop: 16 }}>
        <div style={{ display: 'flex', gap: 10, marginBottom: 18, padding: 8, borderRadius: 14, background: 'rgba(47,107,255,0.06)', border: '1px solid rgba(47,107,255,0.22)' }}>
          {[[1, 'Edit photos'], [2, 'Choose style'], [3, 'Finish & export']].map((st) => {
            const on = montageStep === st[0];
            return (
              <button key={st[0]} type="button" onClick={() => setMontageStep(st[0])}
                style={{
                  flex: 1, display: 'flex', alignItems: 'center', gap: 10, textAlign: 'left',
                  border: on ? '2px solid #2f6bff' : '1.5px solid var(--line)',
                  background: on ? 'linear-gradient(180deg,#3f7bff,#2f6bff)' : 'var(--panel-2, #14161c)',
                  boxShadow: on ? '0 6px 18px rgba(47,107,255,0.35)' : '0 1px 3px rgba(0,0,0,0.2)',
                  borderRadius: 11, padding: '12px 14px', cursor: 'pointer',
                  color: on ? '#fff' : 'var(--text)', transform: on ? 'translateY(-1px)' : 'none', transition: 'all .12s ease',
                }}>
                <span style={{ display: 'inline-flex', width: 26, height: 26, flex: '0 0 auto', borderRadius: '50%', alignItems: 'center', justifyContent: 'center', fontSize: 13, fontWeight: 800, background: on ? '#fff' : 'var(--line)', color: on ? '#2f6bff' : 'var(--muted)' }}>{st[0]}</span>
                <strong style={{ fontSize: 14 }}>{st[1]}</strong>
              </button>
            );
          })}
        </div>
        <p style={{ color: 'var(--muted)', fontSize: 13, marginTop: 0 }}>
          Build one or more montage segments from this client’s photos. Each segment renders as its
          own file — choose the photos (a range like <span className="mono">1-50</span>, or a mix like{' '}
          <span className="mono">1-10, 15, 11-51</span>; photos play in the order you type), a style, a
          pace, and whether it carries title cards. Generate them all at once and intercut in your edit.
        </p>

        {montageStep === 3 && (<>
        {/* Shared across every segment */}
        <div className="grid-2">
          <div>
            <label htmlFor="m_title">Title (honoree — shown on any segment with cards)</label>
            <input id="m_title" placeholder="DYLAN" value={mTitle} onChange={(e) => setMTitle(e.target.value)} />
          </div>
          <div>
            <label htmlFor="m_subtitle">Subtitle (optional)</label>
            <input id="m_subtitle" placeholder="A Bat Mitzvah Story" value={mSubtitle} onChange={(e) => setMSubtitle(e.target.value)} />
          </div>
        </div>
        <div className="field-group">
          <label className="choice" style={{ color: 'var(--text)' }}>
            <input type="checkbox" checked={mWatermark} onChange={(e) => setMWatermark(e.target.checked)} />
            Watermark these drafts with the logo
          </label>
        </div>
        </>)}

        {montageStep === 1 && (<>
        {/* Photo count + numbered reference */}
        <p style={{ color: 'var(--muted)', fontSize: 13 }}>
          {projPhotosLoading
            ? 'Loading this client’s photos…'
            : `This client has ${projPhotos.length} photo${projPhotos.length === 1 ? '' : 's'}. The numbers below match this order.`}
          {projPhotos.length > 0 && (
            <>
              {' '}
              <button type="button" className="linklike" onClick={() => setShowRef((v) => !v)}>
                {showRef ? 'Hide numbered photos' : 'Show numbered photos'}
              </button>
              {' · '}
              <button
                type="button"
                className="linklike"
                onClick={() => {
                  const opening = !(roOpen && roClientId === c.id);
                  setRoOpen(opening);
                  if (opening) loadReorder(c.id);
                }}
              >
                {roOpen && roClientId === c.id ? 'Close reorder' : 'Reorder photos'}
              </button>
            </>
          )}
          {/* DOWNLOAD EVERY VIDEO IN ONE CLICK. The montage turns each video into
              a green gap for Josh to key the real clip into, so he needs the
              clips themselves on disk. One browser download per video (Chrome
              asks once to allow multiple downloads) using the signed links the
              strip already holds — no server zip, which for gigabytes of video
              would run out of time or memory on Vercel. The files arrive as
              Album_after-N_original.mov, so Finder sorts them in timeline order
              and the name says which gap each one fills. Staggered 1.5s apart:
              fired closer together Chrome quietly dropped one of five, and its
              "allow multiple downloads" prompt does not always appear. Each
              tile also carries its own Download link for the one that gets
              missed — that is a real click, which Chrome never blocks. */}
          {projVideos.length > 0 && (
            <>
              {' · '}
              <button type="button" className="linklike"
                title="Saves every video in this project to your Downloads folder, named Album_after-N_original. If Chrome skips one, use the Download link on that video's tile."
                onClick={() => {
                  const vids = [...projVideos].sort((a, b) => (a.ord ?? 0) - (b.ord ?? 0)).filter((v) => v.downloadUrl);
                  vids.forEach((v, i) => setTimeout(() => {
                    const a = document.createElement('a');
                    a.href = v.downloadUrl; a.download = ''; a.rel = 'noopener';
                    document.body.appendChild(a); a.click(); a.remove();
                  }, i * 1500));
                }}>
                {`Download all videos (${projVideos.length})`}
              </button>
            </>
          )}
          {/* FIX HEIC PHOTOS. A grey tile whose name ends in .HEIC is a photo the
              upload path could not convert (the repair route sniffs the real
              bytes and re-encodes whatever it finds, which is strictly stronger).
              Runs on THIS client only, then reloads the strip so the tile fills
              in. Safe to press twice: it only touches rows still HEIC and never
              deletes an original until the JPEG is stored. */}
          {projPhotos.length > 0 && (
            <>
              {' · '}
              <button type="button" className="linklike" disabled={heicFix.busy}
                title="Converts any photo still stored as HEIC to JPEG (fixes grey tiles named .HEIC). Only this client."
                onClick={async () => {
                  setHeicFix({ busy: true, msg: 'Fixing HEIC photos…' });
                  try {
                    const r = await api('/api/admin/convert-heic', { method: 'POST', body: JSON.stringify({ clientId: c.id, limit: 50 }) });
                    const n = (r.converted || []).length, f = (r.failed || []).length, left = r.remaining || 0;
                    const bits = [];
                    bits.push(n ? `Converted ${n}` : 'Nothing to convert');
                    if (f) bits.push(`${f} failed (${(r.failed || []).map((x) => `${x.filename}: ${x.error}`).join('; ')})`);
                    if (left > f) bits.push(`${left - f} still to go — press again`);
                    setHeicFix({ busy: false, msg: bits.join(' · ') });
                    if (n) loadProjPhotos(c.id, true);
                  } catch (e) {
                    setHeicFix({ busy: false, msg: `Fix HEIC failed: ${e.message}` });
                  }
                }}>
                {heicFix.busy ? 'Fixing HEIC…' : 'Fix HEIC photos'}
              </button>
              {' · '}
              <button type="button" className="linklike" disabled={heicFix.busy}
                title="Re-saves photos that carry an iPhone Display P3 colour profile as true sRGB so the montage shows their real colours (pink stays pink). Only this client. Re-render afterwards."
                onClick={async () => {
                  setHeicFix({ busy: true, msg: 'Fixing colours…' });
                  try {
                    const r = await api('/api/admin/fix-colour', { method: 'POST', body: JSON.stringify({ clientId: c.id, limit: 50 }) });
                    const n = (r.converted || []).length, f = (r.failed || []).length, left = r.remaining || 0;
                    const bits = [];
                    bits.push(n ? `Colour-fixed ${n} (${(r.converted || []).map((x) => x.filename).join(', ')})` : `Nothing to fix (${r.skipped || 0} already sRGB)`);
                    if (f) bits.push(`${f} failed (${(r.failed || []).map((x) => `${x.filename}: ${x.error}`).join('; ')})`);
                    if (left > 0) bits.push(`${left} not checked yet — press again`);
                    if (n) bits.push('re-render to see it');
                    setHeicFix({ busy: false, msg: bits.join(' · ') });
                    if (n) loadProjPhotos(c.id, true);
                  } catch (e) {
                    setHeicFix({ busy: false, msg: `Fix colours failed: ${e.message}` });
                  }
                }}>
                {heicFix.busy ? 'Fixing…' : 'Fix colours (P3 → sRGB)'}
              </button>
              {' · '}
              <button type="button" className="linklike" style={{ color: swapUI.open ? '#38b6ff' : undefined, fontWeight: swapUI.open ? 800 : undefined }}
                title="Replace one photo with another by their orange import numbers"
                onClick={() => setSwapUI((u) => ({ ...u, open: !u.open, msg: '' }))}>
                {'\u21C4 Swap pic for pic'}
              </button>
              {heicFix.msg && <span style={{ marginLeft: 8, color: heicFix.msg.includes('failed') ? '#f5a623' : 'var(--muted)' }}>{heicFix.msg}</span>}
            </>
          )}
        </p>
        {swapUI.open && projPhotos.length > 0 && (() => {
          const X = photoBySeq(swapUI.from), Y = photoBySeq(swapUI.to);
          const ready = X && Y && X.id !== Y.id && !swapUI.busy;
          const go = async () => {
            if (!ready) return;
            setSwapUI((u) => ({ ...u, busy: true, msg: '' }));
            const err = await swapPhotos(c.id, swapUI.from, swapUI.to, swapUI.mode);
            setSwapUI((u) => ({ ...u, busy: false, from: err ? u.from : '', to: err ? u.to : '',
              msg: err || (u.mode === 'remove' ? `#${swapUI.to} is in #${swapUI.from}'s slot · #${swapUI.from} moved to "${REMOVED_ALBUM}"` : `#${swapUI.from} and #${swapUI.to} traded places`) }));
          };
          const numBox = { width: 64, fontWeight: 900, color: '#f5a623', textAlign: 'center' };
          const thumb = (ph, label) => (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              {ph ? <img src={ph.url} alt="" style={{ width: 56, height: 40, objectFit: 'cover', borderRadius: 5, border: '1px solid var(--line)' }} />
                  : <span style={{ width: 56, height: 40, borderRadius: 5, border: '1px dashed var(--line)', display: 'inline-block' }} />}
              <span style={{ fontSize: 11, color: 'var(--muted)', maxWidth: 140, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{ph ? `${label} ${ph.filename}${ph.album ? ' · ' + ph.album : ''}` : label}</span>
            </span>
          );
          return (
            <div style={{ border: '1px solid #1e4fd6', borderRadius: 10, padding: '10px 12px', marginBottom: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span>Replace #</span>
                <input value={swapUI.from} onChange={(e) => setSwapUI((u) => ({ ...u, from: e.target.value, msg: '' }))} onKeyDown={(e) => { if (e.key === 'Enter') go(); }} placeholder="032" style={numBox} />
                <span>with #</span>
                <input value={swapUI.to} onChange={(e) => setSwapUI((u) => ({ ...u, to: e.target.value, msg: '' }))} onKeyDown={(e) => { if (e.key === 'Enter') go(); }} placeholder="087" style={numBox} />
                <button type="button" className="btn-primary" disabled={!ready} onClick={go}>{swapUI.busy ? 'Working…' : 'Replace'}</button>
                <span style={{ fontSize: 12, color: 'var(--muted)' }}>— the <span style={{ color: '#f5a623', fontWeight: 900 }}>orange</span> import numbers, bottom-left of each tile</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', fontSize: 13 }}>
                <span style={{ color: 'var(--muted)' }}>What happens to #{swapUI.from || 'X'}:</span>
                <label style={{ cursor: 'pointer' }}><input type="radio" name="swapmode" checked={swapUI.mode === 'trade'} onChange={() => setSwapUI((u) => ({ ...u, mode: 'trade' }))} /> <b>Trade places</b> <span style={{ color: 'var(--muted)' }}>— the two photos change slots</span></label>
                <label style={{ cursor: 'pointer' }}><input type="radio" name="swapmode" checked={swapUI.mode === 'remove'} onChange={() => setSwapUI((u) => ({ ...u, mode: 'remove' }))} /> <b>Remove original</b> <span style={{ color: 'var(--muted)' }}>— #{swapUI.from || 'X'} moves to album <span style={{ color: '#ff6b6b', fontWeight: 700 }}>{REMOVED_ALBUM}</span></span></label>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                {thumb(X, swapUI.from ? `#${swapUI.from}` : 'type a number')}
                <span style={{ fontSize: 20, color: '#38b6ff' }}>{swapUI.mode === 'remove' ? '\u2192' : '\u21C4'}</span>
                {thumb(Y, swapUI.to ? `#${swapUI.to}` : 'type a number')}
                {swapUI.msg && <span style={{ fontSize: 12, color: /^No |Same|Could|stale/.test(swapUI.msg) ? '#f5a623' : '#22c55e' }}>{swapUI.msg}</span>}
              </div>
            </div>
          );
        })()}
        {roOpen && roClientId === c.id && renderReorder(c)}
        {showRef && projPhotos.length > 0 && (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(84px, 1fr))', gap: 8, marginBottom: 16 }}>
            {projPhotos.map((p) => {
              const over = (pcOver && pcOver.key === p.key && pcDrag.current && pcDrag.current.key !== p.key) ? pcOver.side : null;
              return (
              <div key={p.key || p.index} style={{ textAlign: 'center' }}>
                <div
                  draggable
                  onDragStart={(e) => { pcDrag.current = { id: p.id, key: p.key }; e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', p.key); } catch { /* older */ } }}
                  onDragEnd={() => { pcDrag.current = null; setDropHover(null); }}
                  onDragOver={(e) => { if (pcDrag.current && pcDrag.current.key !== p.key) { e.preventDefault(); const s = dropSide(e); if (!pcOver || pcOver.key !== p.key || pcOver.side !== s) setDropHover({ key: p.key, id: p.id, album: p.album || null, side: s }); } }}
                  onDrop={(e) => { if (pcDrag.current) { e.preventDefault(); e.stopPropagation(); commitDrop(c.id, p.album || null); } }}
                  title="Drag to reorder"
                  style={{ position: 'relative', cursor: 'grab', borderRadius: 6, outline: over ? '2px solid rgba(56,182,255,.5)' : 'none', outlineOffset: '-2px' }}>
                  <img
                    src={p.url}
                    alt={p.filename}
                    draggable={false}
                    style={{ width: '100%', aspectRatio: '1 / 1', objectFit: 'cover', borderRadius: 6, border: '1px solid var(--line)' }}
                  />
                  {over && <span style={{ position: 'absolute', top: 0, bottom: 0, left: 0, width: 6, borderRadius: '6px 0 0 6px', background: over === 'before' ? '#22c55e' : '#38b6ff', boxShadow: over === 'before' ? '0 0 8px #22c55e' : 'none', zIndex: 7 }} />}
                  {over && <span style={{ position: 'absolute', top: 0, bottom: 0, right: 0, width: 6, borderRadius: '0 6px 6px 0', background: over === 'after' ? '#22c55e' : '#38b6ff', boxShadow: over === 'after' ? '0 0 8px #22c55e' : 'none', zIndex: 7 }} />}
                  {p.importSeq != null && <span title={`Import #${String(p.importSeq).padStart(3, '0')} — permanent reference number`} style={{ position: 'absolute', bottom: 4, left: 4, fontSize: 10, fontWeight: 900, letterSpacing: '.3px', background: '#f5a623', color: '#241700', padding: '1px 5px', borderRadius: 5, boxShadow: '0 1px 3px rgba(0,0,0,.5)' }}>{String(p.importSeq).padStart(3, '0')}</span>}
                </div>
                <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2 }}>{p.index}</div>
              </div>
              );
            })}
          </div>
        )}

        {/* Photo editor — click a thumbnail to edit it large. Edits persist on the
            client and apply to EVERY style. Thumbnails mirror each photo's edits. */}
        {projPhotos.length > 0 && (() => {
          const defE = PHOTO_DEF_E;
          const styleFor = photoStyleFor;
          const noteDims = noteDimsFor;
          const editorPanel = (selP) => photoEditorPanel(selP, { clientId: c.id });

          // One thumbnail cell.
          // A VIDEO IN THE GRID. Not draggable, not editable, no photo number —
          // it is a marker, not a photo. The dashed outline is the same chroma
          // green the gap actually renders as, so the marker and the thing it
          // stands for look like each other. Its position comes from the
          // client's timeline; this screen shows that order, it does not set it.
          const videoCell = (p) => (
            <div key={`t:${p.key || p.id}`} title={`${p.filename} — a green gap will be left here for you to key this clip into`}
              style={{ border: '2px dashed #00b140', borderRadius: 8, overflow: 'hidden', position: 'relative',
                background: 'repeating-linear-gradient(135deg,#0d1a12,#0d1a12 8px,#0a140e 8px,#0a140e 16px)' }}>
              <div style={{ position: 'relative', aspectRatio: '16 / 9', display: 'flex', flexDirection: 'column',
                alignItems: 'center', justifyContent: 'center', gap: 5 }}>
                {/* Josh 9/20: "allow viewing of video files … inside the Montage
                    Maker." A real play button that opens the same full-screen
                    player the Files tab uses (lightbox). p.url is the signed
                    12-hour view link the photos route already returns for videos. */}
                <button type="button" title="Play this video" disabled={!p.url}
                  onClick={(ev) => { ev.stopPropagation(); if (p.url) setLightbox({ type: 'video', url: p.url, filename: p.filename, downloadUrl: p.downloadUrl, contentType: p.contentType }); }}
                  style={{ width: 40, height: 40, borderRadius: 20, border: '2px solid rgba(255,255,255,.35)', background: '#00b140', color: '#04180b',
                    fontSize: 18, lineHeight: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: p.url ? 'pointer' : 'default',
                    boxShadow: '0 2px 8px rgba(0,0,0,.6)', padding: 0 }}>{'\u25B6'}</button>
                <span style={{ fontSize: 10, color: '#9fb8a8', maxWidth: '92%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.filename}</span>
                <span style={{ fontSize: 10, color: '#00b140' }}>green gap here</span>
              </div>
              <span style={{ position: 'absolute', top: 4, left: 4, fontSize: 9, letterSpacing: '.06em',
                background: 'rgba(0,177,64,0.14)', color: '#00b140', border: '1px solid rgba(0,177,64,0.5)',
                padding: '1px 5px', borderRadius: 4 }}>VIDEO</span>
              {p.importSeq != null && <span title={`Import #${String(p.importSeq).padStart(3, '0')} — permanent reference number`}
                style={{ position: 'absolute', bottom: 4, left: 4, fontSize: 10, fontWeight: 900, letterSpacing: '.3px',
                  background: '#f5a623', color: '#241700', padding: '1px 5px', borderRadius: 5, boxShadow: '0 1px 3px rgba(0,0,0,.5)' }}>
                {String(p.importSeq).padStart(3, '0')}</span>}
              {/* ONE-CLICK DOWNLOAD ON THE TILE. Josh: "add the ability to … have
                  a download button … or it can live in the box without double
                  clicking." A real link, not a script — a click on a link is a
                  user gesture Chrome never blocks, which is what the batch button
                  above cannot promise (it downloaded 4 of 5 for him). Same
                  Album_after-N_original name. Bottom-right: the other corners
                  are the VIDEO tag and the orange import number. */}
              {p.downloadUrl && (
                <a href={p.downloadUrl} download title="Download this video (Album_after-N_original)"
                  onClick={(ev) => ev.stopPropagation()}
                  style={{ position: 'absolute', bottom: 4, right: 4, fontSize: 10, fontWeight: 700, textDecoration: 'none',
                    background: '#00b140', color: '#04180b', padding: '2px 7px', borderRadius: 5, boxShadow: '0 1px 3px rgba(0,0,0,.5)' }}>
                  {'\u2913 Download'}</a>
              )}
            </div>
          );
          const photoCell = (p) => {
            const pe = { ...defE, ...(photoEdits.photos[p.key] || {}) };
            const isSel = p.key === selKey;
            const over = (pcOver && pcOver.key === p.key && pcDrag.current && pcDrag.current.key !== p.key) ? pcOver.side : null;
            return (
              <div key={`t:${p.key || p.index}`}
                draggable
                onDragStart={(e) => { pcDrag.current = { id: p.id, key: p.key }; e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', p.key); } catch { /* older */ } }}
                onDragEnd={() => { pcDrag.current = null; setDropHover(null); }}
                onDragOver={(e) => { if (pcDrag.current && pcDrag.current.key !== p.key) { e.preventDefault(); const s = dropSide(e); if (!pcOver || pcOver.key !== p.key || pcOver.side !== s) setDropHover({ key: p.key, id: p.id, album: p.album || null, side: s }); } }}
                onDrop={(e) => { if (pcDrag.current) { e.preventDefault(); e.stopPropagation(); commitDrop(c.id, p.album || null); } }}
                onDoubleClick={() => setSelKey(isSel ? null : p.key)} title="Drag to reorder · double-click to edit"
                style={{ border: isSel ? '2px solid #d8b56b' : '1px solid var(--line)', borderRadius: 8, overflow: 'hidden', cursor: 'grab', opacity: pe.removed ? 0.4 : 1, position: 'relative', outline: over ? '2px solid rgba(56,182,255,.5)' : 'none', outlineOffset: '-2px' }}>
                <div style={{ position: 'relative', aspectRatio: '16 / 9', background: '#000', overflow: 'hidden', containerType: 'size' }}>
                  <img src={p.url} alt={p.filename} draggable={false}
                    onLoad={(ev) => { noteDims(p.key)(ev); if (brokenImgs[p.key]) setBrokenImgs((b) => { const n = { ...b }; delete n[p.key]; return n; }); }}
                    style={{ width: '100%', height: '100%', ...styleFor(pe) }}
                    onError={() => {
                      // EXPIRED LINK, NOT A BROKEN PHOTO. The strip's signed links
                      // last 12 hours; a tab left open past that fails to fetch
                      // every picture, and on 2026-09-13 this overlay labelled
                      // dozens of good JPEGs "CAN'T DISPLAY" ("suddenly my edit
                      // photos is showing dozens of HEIC error images"). If the
                      // links are old, reload the strip once instead of flagging.
                      const age = Date.now() - (projPhotosAtRef.current || 0);
                      if (age > 11 * 60 * 60 * 1000 && !photosReloadingRef.current) {
                        photosReloadingRef.current = true;
                        loadProjPhotos(c.id, true);
                        return;
                      }
                      setBrokenImgs((b) => (b[p.key] ? b : { ...b, [p.key]: true }));
                    }} />
                  {/* A TILE THAT CANNOT SHOW ITS PHOTO SAYS WHY. Josh found two
                      grey ".HEIC" tiles that Fix HEIC could not touch: the
                      objects in storage were 0 bytes — the upload never wrote
                      anything, and nothing can be recovered. Blank grey told him
                      nothing; this tells him what to do. sizeBytes 0 is the
                      empty-upload case for certain; a load failure on a file
                      with size is either a HEIC (Fix HEIC) or a broken file. */}
                  {(p.sizeBytes === 0 || brokenImgs[p.key]) && (
                    <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
                      gap: 3, padding: '6px 8px', textAlign: 'center', background: 'rgba(120,20,20,0.55)', color: '#ffd7d7', fontSize: 10, lineHeight: 1.3, pointerEvents: 'none' }}>
                      <strong style={{ fontSize: 10.5, letterSpacing: '.04em' }}>{p.sizeBytes === 0 ? 'EMPTY UPLOAD' : 'CAN\u2019T DISPLAY'}</strong>
                      <span>{p.sizeBytes === 0 ? 'Nothing was received — ask the client to re-send this photo' : 'Not a format the browser can show'}</span>
                      {p.sizeBytes !== 0 && (
                        <button type="button" className="btn-primary" style={{ pointerEvents: 'auto', marginTop: 4, padding: '3px 9px', fontSize: 10.5 }}
                          disabled={fixingKey === p.key}
                          title="Reads the file's real bytes (whatever it is named) and re-saves it as a JPEG"
                          onClick={async (ev) => {
                            ev.stopPropagation();
                            setFixingKey(p.key);
                            try {
                              const r = await api('/api/admin/convert-heic', { method: 'POST', body: JSON.stringify({ clientId: c.id, key: p.key }) });
                              const f = (r.failed || [])[0];
                              if (f) setMMsg(`Could not fix ${p.filename}: ${f.error} — ask the client to re-send it.`);
                              else { setMMsg(`Fixed ${p.filename}.`); setBrokenImgs((b) => { const n = { ...b }; delete n[p.key]; return n; }); loadProjPhotos(c.id, true); }
                            } catch (e) { setMMsg(`Could not fix ${p.filename}: ${e.message}`); }
                            setFixingKey(null);
                          }}>{fixingKey === p.key ? 'Fixing…' : 'Fix this photo'}</button>
                      )}
                    </div>
                  )}
                </div>
                {over && <span style={{ position: 'absolute', top: 0, bottom: 0, left: 0, width: 7, borderRadius: '8px 0 0 8px', background: over === 'before' ? '#22c55e' : '#38b6ff', boxShadow: over === 'before' ? '0 0 8px #22c55e' : 'none', zIndex: 7 }} />}
                {over && <span style={{ position: 'absolute', top: 0, bottom: 0, right: 0, width: 7, borderRadius: '0 8px 8px 0', background: over === 'after' ? '#22c55e' : '#38b6ff', boxShadow: over === 'after' ? '0 0 8px #22c55e' : 'none', zIndex: 7 }} />}
                <span style={{ position: 'absolute', top: 4, left: 4, fontSize: 10, background: 'rgba(0,0,0,.65)', color: '#fff', padding: '1px 6px', borderRadius: 5 }}>{p.index}</span>
                {p.importSeq != null && <span title={`Import #${String(p.importSeq).padStart(3, '0')} — permanent reference number`} style={{ position: 'absolute', bottom: 4, left: 4, fontSize: 10, fontWeight: 900, letterSpacing: '.3px', background: '#f5a623', color: '#241700', padding: '1px 5px', borderRadius: 5, boxShadow: '0 1px 3px rgba(0,0,0,.5)' }}>{String(p.importSeq).padStart(3, '0')}</span>}
                {pe.removed && <span style={{ position: 'absolute', bottom: 4, right: 4, fontSize: 9, background: '#e23b3b', color: '#fff', padding: '1px 5px', borderRadius: 4 }}>removed</span>}
                {/* TOP RIGHT is the only free corner: top-left is the play-order
                    number, bottom-left the permanent import number, bottom-right
                    the removed tag. Josh: "careful 'client crop' does not overlap
                    the number system on the bottom left". */}
                {p.clientCrop && (
                  <span title={`${p.cropBy === 'admin' ? 'Cropped by you' : 'Cropped by the client'}${p.cropRatio ? ` to ${p.cropRatio}` : ''} — the montage uses this framing`}
                    style={{ position: 'absolute', top: 4, right: 4, fontSize: 9, letterSpacing: '.07em',
                      background: 'rgba(8,10,14,0.82)', color: p.cropBy === 'admin' ? '#8fc0ff' : '#ffd479', border: `1px solid ${p.cropBy === 'admin' ? 'rgba(143,192,255,0.5)' : 'rgba(255,212,121,0.5)'}`,
                      padding: '2px 5px', borderRadius: 4 }}>
                    {p.cropBy === 'admin' ? 'CROPPED' : 'CLIENT CROP'}
                  </span>
                )}
                {nameAlbums.has(albumKey(p.album)) && (
                  <div title={p.filename}
                    style={{ borderTop: '1px solid var(--line)', padding: '4px 5px', fontSize: 10,
                      color: 'var(--muted)', textAlign: 'center', whiteSpace: 'nowrap',
                      overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {p.filename}
                  </div>
                )}
              </div>
            );
          };
          // Group the montage photos into their albums (contiguous runs in play
          // order) so the editor shows squared-off album sections, not one flat grid.
          const groups = [];
          // Photos and videos back in one order for DISPLAY only. `ord` is the
          // client's timeline position, which is exactly where the export puts
          // each video's green gap — so what he sees here is where the gap lands.
          const withVideos = projVideos.length
            ? [...projPhotos, ...projVideos].sort((a, b) => (a.ord ?? 0) - (b.ord ?? 0))
            : projPhotos;
          withVideos.forEach((p) => {
            const a = p.album || '';
            let g = groups.length && groups[groups.length - 1].album === a ? groups[groups.length - 1] : null;
            if (!g) { g = { album: a, photos: [] }; groups.push(g); }
            g.photos.push(p);
          });
          const hasAlbums = groups.some((g) => g.album);
          const gridStyle = { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(122px, 1fr))', gap: 10 };

          // A handful of borders that actually suit a montage, so the common case
          // is one click and the colour wheel is there for everything else.
          const BORDER_SWATCHES = ['#FFFFFF', '#000000', '#F5E6C8', '#D8B56B', '#C0C0C0', '#FF4D88'];



          // Filenames. Josh: "just want to see occasional names" — so it is PER
          // ALBUM and it is a way of READING the screen, not an edit: it never
          // touches photoEdits, is not saved, and never reaches a render. It sits
          // next to Border because that is where he asked for it, and it is
          // deliberately the same pill shape so the two read as one pair.
          const albumNamesPanel = (albumName) => {
            const k = albumKey(albumName);
            const on = nameAlbums.has(k);
            return (
              <button type="button" onClick={() => toggleNames(k)}
                title={on ? 'Hide the file names' : 'Show each photo\u2019s file name under its thumbnail'}
                style={{
                  display: 'inline-flex', alignItems: 'center', gap: 6,
                  padding: '3px 10px', borderRadius: 999, fontSize: 12, fontWeight: 600,
                  cursor: 'pointer',
                  border: `1px solid ${on ? '#d8b56b' : 'var(--line)'}`,
                  background: on ? 'rgba(216,181,107,0.16)' : 'transparent',
                  color: on ? '#d8b56b' : 'var(--muted)',
                }}>
                <span aria-hidden="true" style={{
                  width: 13, height: 13, borderRadius: 3, flex: '0 0 auto',
                  border: '2px solid currentColor', opacity: on ? 1 : 0.7,
                  display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                  fontSize: 9, lineHeight: 1, fontWeight: 900,
                }}>{on ? '\u2713' : ''}</span>
                Filenames
              </button>
            );
          };

          const renderCells = (photos) => photos.map((p) => (
            <Fragment key={`c:${p.key || p.id || p.index}`}>
              {p.video ? videoCell(p) : photoCell(p)}
              {!p.video && p.key === selKey && editorPanel(p)}
            </Fragment>
          ));

          return (
            <div style={{ border: '1px solid var(--line)', borderRadius: 10, padding: 12, marginBottom: 16 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 10 }}>
                <strong style={{ fontSize: 13 }}>Photo editor{' '}
                  <span style={{ color: 'var(--muted)', fontWeight: 400 }}>— drag a photo to reorder · double-click to edit</span></strong>
                <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <button type="button" onClick={() => undoOrder(c.id)} disabled={!undoStack.length} title="Undo the last move"
                    style={{ fontSize: 12, fontWeight: 700, padding: '4px 10px', borderRadius: 8, border: '1px solid var(--line)', background: 'transparent', color: !undoStack.length ? 'var(--muted)' : 'var(--text)', cursor: !undoStack.length ? 'default' : 'pointer', opacity: !undoStack.length ? 0.5 : 1 }}>↶ Undo</button>
                  <button type="button" onClick={() => redoOrder(c.id)} disabled={!redoStack.length} title="Redo the move"
                    style={{ fontSize: 12, fontWeight: 700, padding: '4px 10px', borderRadius: 8, border: '1px solid var(--line)', background: 'transparent', color: !redoStack.length ? 'var(--muted)' : 'var(--text)', cursor: !redoStack.length ? 'default' : 'pointer', opacity: !redoStack.length ? 0.5 : 1 }}>↷ Redo</button>
                  {pcMsg && <span style={{ fontSize: 12, fontWeight: 700, color: pcMsg.includes('Could not') ? '#e06b6b' : (pcMsg === 'Saving…' ? 'var(--muted)' : '#2fbf71') }}>{pcMsg}</span>}
                  <span style={{ fontSize: 12, color: 'var(--muted)' }}>{Object.values(photoEdits.photos).filter((x) => x && x.removed).length} removed</span>
                  {(() => {
                    const albums = [...new Set(projPhotos.map((p) => albumKey(p.album)))];
                    if (albums.length < 2) return null;
                    const anyOpen = albums.some((a) => !collapsedAlbums[a]);
                    return (
                      <button type="button" className="linklike" style={{ fontSize: 12 }}
                        onClick={() => { if (anyOpen) setSelKey(null); setCollapsedAlbums(anyOpen ? Object.fromEntries(albums.map((a) => [a, true])) : {}); }}>
                        {anyOpen ? 'Collapse all' : 'Expand all'}
                      </button>
                    );
                  })()}
                </span>
              </div>
              {hasAlbums ? (
                groups.map((g, gi) => {
                  const isAlbum = !!g.album;
                  const ak = albumKey(g.album);
                  const collapsed = !!collapsedAlbums[ak];
                  const toggleCollapsed = () => {
                    // Closing an album whose photo editor is open would leave that
                    // editor mounted but invisible, so let the photo go.
                    if (!collapsed && g.photos.some((ph) => ph.key === selKey)) setSelKey(null);
                    setCollapsedAlbums((cs) => ({ ...cs, [ak]: !cs[ak] }));
                  };
                  const aOver = albumOver && albumOver.gi === gi ? albumOver.side : null;
                  const aDragging = albumDrag.current && albumDrag.current.album === (g.album || '');
                  return (
                    <section key={`g:${gi}:${g.album}`} style={{
                      marginBottom: 12, borderRadius: 12, padding: '10px 12px', position: 'relative',
                      border: isAlbum ? '1.5px solid #4a3d6b' : '1px solid var(--line)',
                      background: isAlbum ? 'linear-gradient(160deg, rgba(124,92,255,0.07), rgba(124,92,255,0.02))' : 'rgba(127,127,127,0.03)',
                      opacity: aDragging ? 0.5 : 1,
                      // The drop line: a green bar on the edge the album will land on.
                      boxShadow: aOver === 'before' ? '0 -3px 0 0 #22c55e' : aOver === 'after' ? '0 3px 0 0 #22c55e' : 'none',
                    }}
                      onDragOver={(e) => {
                        if (!albumDrag.current || aDragging) return;
                        e.preventDefault();
                        const r = e.currentTarget.getBoundingClientRect();
                        const side = (e.clientY - r.top) < r.height / 2 ? 'before' : 'after';
                        if (!albumOver || albumOver.gi !== gi || albumOver.side !== side) setAlbumOver({ gi, side });
                      }}
                      onDragLeave={(e) => { if (albumDrag.current && !e.currentTarget.contains(e.relatedTarget)) setAlbumOver((o) => (o && o.gi === gi ? null : o)); }}
                      onDrop={(e) => {
                        if (!albumDrag.current) return;
                        e.preventDefault(); e.stopPropagation();
                        const r = e.currentTarget.getBoundingClientRect();
                        const side = (e.clientY - r.top) < r.height / 2 ? 'before' : 'after';
                        reorderAlbumByDrag(c.id, albumDrag.current, g, side);
                      }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: collapsed ? 0 : 8 }}>
                        {/* THE GRIP. Drag this to move the whole album above or below
                            another. It is its own handle, not the header, so a click
                            on the name still just opens and closes the album. */}
                        <span draggable title="Drag to move this album up or down the order"
                          onDragStart={(e) => {
                            albumDrag.current = { album: g.album || '', ids: g.photos.map((ph) => ph.id) };
                            e.dataTransfer.effectAllowed = 'move';
                            try { e.dataTransfer.setData('text/plain', `album:${g.album || ''}`); } catch { /* older */ }
                          }}
                          onDragEnd={() => { albumDrag.current = null; setAlbumOver(null); }}
                          style={{ cursor: 'grab', color: 'var(--muted)', fontSize: 15, lineHeight: 1, padding: '0 2px', userSelect: 'none', flex: '0 0 auto' }}>
                          {'\u2807'}</span>
                        <button type="button" onClick={toggleCollapsed}
                          title={collapsed ? 'Show these photos' : 'Hide these photos'}
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 7, border: 'none', background: 'transparent', padding: 0, cursor: 'pointer', color: 'var(--text)', minWidth: 0 }}>
                          <span aria-hidden="true" style={{ fontSize: 11, color: 'var(--muted)', width: 10, display: 'inline-block' }}>{collapsed ? '\u25b8' : '\u25be'}</span>
                          {isAlbum && <span style={{ width: 10, height: 10, borderRadius: 3, background: '#7c5cff', flex: '0 0 auto' }} />}
                          <strong style={{ fontSize: 13 }}>{isAlbum ? g.album : 'Loose photos'}</strong>
                          {/* Count the photos, not the cells — a video in this
                              album is a marker, not one of its photos. */}
                          {(() => {
                            const np = g.photos.filter((x) => !x.video).length;
                            const nv = g.photos.length - np;
                            return (
                              <span style={{ color: 'var(--muted)', fontSize: 12, fontWeight: 400 }}>
                                {np} photo{np === 1 ? '' : 's'}{nv ? ` · ${nv} video${nv === 1 ? '' : 's'}` : ''}
                              </span>
                            );
                          })()}
                        </button>
                        {albumNamesPanel(g.album)}
                      </div>
                      {!collapsed && (
                        <div style={gridStyle}
                          onDragOver={(e) => { if (pcDrag.current) e.preventDefault(); }}
                          onDrop={(e) => { if (pcDrag.current) { e.preventDefault(); commitDrop(c.id, g.album || null); } }}
                        >{renderCells(g.photos)}</div>
                      )}
                    </section>
                  );
                })
              ) : (
                <>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                    <strong style={{ fontSize: 13 }}>All photos</strong>
                    <span style={{ color: 'var(--muted)', fontSize: 12 }}>{projPhotos.length} photo{projPhotos.length === 1 ? '' : 's'}</span>
                    {albumNamesPanel('')}
                  </div>
                  <div style={gridStyle}
                    onDragOver={(e) => { if (pcDrag.current) e.preventDefault(); }}
                    onDrop={(e) => { if (pcDrag.current) { e.preventDefault(); commitDrop(c.id, null); } }}
                  >{renderCells(groups[0] ? groups[0].photos : [])}</div>
                </>
              )}
              <p style={{ fontSize: 11, color: 'var(--muted)', marginTop: 8 }}>
Drag any photo to a new spot to reorder it — the order saves automatically and syncs to the client’s portal. Double-click a photo to open its editor right below it; use ‹ › to move between photos. Photos are grouped into their albums. Default is Fit (nothing cropped); Fill crops — then drag the big photo to position it. B&amp;W / Sepia and Auto-color render in the montage; contrast &amp; saturation preview in the editor (render tuning pending a test render). Removed photos are skipped. Give a whole album the same border with “Add a border” in its header, or set one on a single photo in its editor — whichever you changed most recently is the one that renders.
              </p>
              <input ref={replaceInputRef} type="file" accept="image/*" style={{ display: 'none' }}
                onChange={(ev) => { const f = ev.target.files && ev.target.files[0]; ev.target.value = ''; const key = replaceKeyRef.current; if (f && key) replacePhoto(c.id, key, f); }} />
            </div>
          );
        })()}
        </>)}

        {refOpen && (
          <div onClick={() => setRefOpen(null)}
            style={{ position: 'fixed', inset: 0, zIndex: 9000, background: 'rgba(6,8,12,0.86)',
              display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, cursor: 'zoom-out' }}>
            <div onClick={(ev) => ev.stopPropagation()} style={{ maxWidth: 1100, width: '100%', cursor: 'default' }}>
              <img src={`/style-refs/${refOpen}.jpg`} alt={`${refOpen} reference`}
                style={{ width: '100%', height: 'auto', borderRadius: 10, display: 'block' }} />
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 10, color: '#cbd5e1', fontSize: 13 }}>
                <span>
                  Reference — {refOpen}
                  {refOpen === 'glass' && ' (the prototype; the engine does not match this yet)'}
                </span>
                <button type="button" onClick={() => setRefOpen(null)}
                  style={{ background: 'transparent', color: '#cbd5e1', border: '1px solid rgba(255,255,255,0.3)', borderRadius: 7, padding: '5px 12px', cursor: 'pointer' }}>
                  Close
                </button>
              </div>
            </div>
          </div>
        )}
        {montageStep === 2 && (
          <div style={{ marginBottom: 16 }}>
            <p style={{ color: 'var(--muted)', fontSize: 13, marginTop: 0 }}>Click a look to use it. For multiple styles in one pass, add segments in Finish.</p>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 12 }}>
              {MONTAGE_STYLES.map((o) => {
                const sel = segments.length > 0 && segments[0].style === o.value;
                // Framed Box's panel is JOINED to its card rather than spanning the
                // row, so the card and the panel have to be ONE grid item — a
                // sibling would be placed in the next cell along, not underneath.
                // The other styles' panels stay full-width, which is why this is a
                // per-style wrapper rather than a change to all of them.
                // EVERY selected style now opens a box joined to its card. Josh:
                // "can we make this consistent on all - pick a style and a box
                // opens". The card and the panel have to be ONE grid item — a
                // sibling would land in the next cell along, not underneath.
                const open = sel && styleSettingsFor === o.value;
                const joined = open;
                const Wrap = joined ? 'div' : Fragment;
                const wrapProps = joined
                  ? { key: o.value, style: { display: 'flex', flexDirection: 'column', minWidth: 0 } }
                  : { key: o.value };
                return (
                  <Wrap {...wrapProps}>
                  <button type="button"
                    onClick={() => {
                      setSegments((arr) => arr.map((x) => ({ ...x, style: o.value })));
                      // Picking a different style closes the box that was open —
                      // otherwise its settings would sit under a card they no
                      // longer belong to.
                      if (styleSettingsFor && styleSettingsFor !== o.value) setStyleSettingsFor(null);
                    }}
                    onDoubleClick={() => {
                      setSegments((arr) => arr.map((x) => ({ ...x, style: o.value })));
                      setStyleSettingsFor((cur) => (cur === o.value ? null : o.value));
                    }}
                    title={sel ? 'Double-click for settings' : 'Click to choose - double-click for its settings'}
                    style={{ textAlign: 'left', border: sel ? '2px solid #2f6bff' : '1px solid var(--line)', borderRadius: 12, padding: 12, cursor: 'pointer', background: sel ? 'rgba(47,107,255,0.08)' : 'transparent', color: 'var(--text)',
                      ...(joined ? { borderBottom: 'none', borderBottomLeftRadius: 0, borderBottomRightRadius: 0, paddingBottom: 8 } : {}) }}>
                    <div style={{ position: 'relative', width: '100%', aspectRatio: '16 / 9', borderRadius: 8, overflow: 'hidden', marginBottom: 8, background: '#000' }}>
                      <video src={`/style-previews/${o.preview || o.value}.mp4`} muted loop autoPlay playsInline preload="auto"
                        style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                        onError={(ev) => { const w = ev.currentTarget.parentElement; if (w) w.style.display = 'none'; }} />
                      {STYLE_REFS.includes(o.value) && (
                        <span role="button" tabIndex={0}
                          title="Show the reference this style is aiming at"
                          onClick={(ev) => { ev.stopPropagation(); setRefOpen(o.value); }}
                          onKeyDown={(ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.stopPropagation(); ev.preventDefault(); setRefOpen(o.value); } }}
                          style={{ position: 'absolute', right: 6, bottom: 6, fontSize: 10, letterSpacing: '0.08em',
                            padding: '3px 7px', borderRadius: 5, cursor: 'pointer',
                            background: 'rgba(8,10,14,0.78)', color: '#fff', border: '1px solid rgba(255,255,255,0.35)' }}>
                          REF
                        </span>
                      )}
                    </div>
                    <strong style={{ fontSize: 13 }}>{o.label.split(' \u2014 ')[0]}</strong>
                    <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 3 }}>{o.label.split(' \u2014 ')[1] || ''}</div>
                    {sel && (
                      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginTop: 4, flexWrap: 'wrap' }}>
                        <span style={{ color: '#2f6bff', fontSize: 12 }}>{'\u2713 selected'}</span>
                        {/* The gesture has to be discoverable or the settings may
                            as well not exist. It only shows on the selected card,
                            and only while its box is shut. */}
                        {!open && <span style={{ color: 'var(--muted)', fontSize: 11 }}>{'\u2022 double-click for settings'}</span>}
                      </div>
                    )}
                  </button>
                  {open && duotoneStylePanel(o.value)}
                  {open && glassStylePanel(o.value)}
                  {open && framedBoxStylePanel(o.value)}
                  {open && commonStylePanel(o.value)}
                  </Wrap>
                );
              })}
            </div>

            {/* Read-only porting tool: read a look out of the Creatomate editor so
                it can be rebuilt as a style above. Nothing here renders anything. */}
            <details style={{ marginTop: 14, border: '1px solid var(--line)', borderRadius: 10, padding: '8px 12px' }}
              onToggle={(ev) => { if (ev.currentTarget.open && cmTemplates === null && !cmTplBusy) loadCmTemplates(); }}>
              <summary style={{ cursor: 'pointer', fontSize: 12.5, color: 'var(--muted)' }}>
                Creatomate templates (porting tool)
              </summary>
              <p style={{ fontSize: 11.5, color: 'var(--muted)', margin: '8px 0' }}>
                Templates in the Creatomate project this portal already renders with. Download a template’s
                source JSON to have its look rebuilt as a montage style. Read-only — nothing is created or
                changed at Creatomate.
              </p>
              {cmTplBusy && <div style={{ fontSize: 12 }}>Loading…</div>}
              {cmTplErr && <div style={{ fontSize: 12, color: '#e5484d' }}>{cmTplErr}</div>}
              {cmTemplates && cmTemplates.length === 0 && !cmTplBusy && (
                <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                  No templates in this Creatomate project.
                </div>
              )}
              {cmTemplates && cmTemplates.length > 0 && (
                <div style={{ display: 'grid', gap: 6, maxHeight: 320, overflowY: 'auto' }}>
                  {cmTemplates.map((t) => (
                    <div key={t.id} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12 }}>
                      <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.name}</span>
                      <code style={{ fontSize: 10.5, color: 'var(--muted)' }}>{t.id}</code>
                      <button type="button" className="btn-ghost" style={{ fontSize: 11, padding: '2px 8px' }}
                        onClick={() => downloadCmTemplate(t)}>Download JSON</button>
                    </div>
                  ))}
                </div>
              )}
              {cmTemplates !== null && !cmTplBusy && (
                <button type="button" className="btn-ghost" style={{ fontSize: 11, padding: '2px 8px', marginTop: 8 }}
                  onClick={loadCmTemplates}>Refresh</button>
              )}
            </details>


            {(() => {
              const st = segments[0]?.style;
              if (st !== 'multi_page' && st !== 'multi_page_record') return null;
              const seg = segments[0] || {};
              const set = (patch) => setSegments((arr) => arr.map((x) => ({ ...x, ...patch })));
              const TRANS = [
                ['record-fwd', 'Record forward'], ['record-back', 'Record backward'],
                ['slide-left', 'Slide left'], ['slide-right', 'Slide right'],
                ['slide-up', 'Slide up'], ['slide-down', 'Slide down'], ['random', 'Random'],
              ];
              return (
                <div style={{ marginTop: 16, border: '1px solid var(--blue)', borderRadius: 10, padding: '12px 14px', background: 'rgba(61,123,255,0.06)' }}>
                  <strong style={{ fontSize: 13 }}>Multi Page options</strong>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, marginTop: 10, alignItems: 'flex-end' }}>
                    <label style={{ fontSize: 12, color: 'var(--muted)' }}>
                      {st === 'multi_page_record' ? 'Page exit motion' : 'Image entrance motion'}
                      <select value={seg.mpTransition || 'record-fwd'} onChange={(e) => set({ mpTransition: e.target.value })}
                        style={{ display: 'block', marginTop: 4, minWidth: 170 }}>
                        {TRANS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                      </select>
                    </label>
                    <label style={{ fontSize: 12, color: 'var(--muted)' }}>
                      Reveal stagger
                      <select value={seg.mpStagger || ''} onChange={(e) => set({ mpStagger: e.target.value })}
                        style={{ display: 'block', marginTop: 4 }}>
                        <option value="">Default</option>
                        <option value="0.12">Fast</option>
                        <option value="0.24">Medium</option>
                        <option value="0.38">Slow</option>
                      </select>
                    </label>
                    <label style={{ fontSize: 12, color: 'var(--muted)' }}>
                      Hold per page
                      <select value={seg.mpHold || ''} onChange={(e) => set({ mpHold: e.target.value })}
                        style={{ display: 'block', marginTop: 4 }}>
                        <option value="">Default</option>
                        <option value="0.9">Short</option>
                        <option value="1.3">Medium</option>
                        <option value="2.2">Long</option>
                      </select>
                    </label>
                  </div>
                  <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 8 }}>
                    Applies to every Multi Page segment. 3D X/Y-spin isn’t available in the render (Creatomate can’t do true 3D) — those live only in the browser preview.
                  </div>
                </div>
              );
            })()}
          </div>
        )}

        {/* Hidden picker for background imports. It used to live INSIDE Step 3,
            because that was the only place the background control appeared and a
            ref to an input rendered on another step is null. The control now also
            appears in the Glass options panel on Step 2, so the input has to be
            mounted for BOTH — otherwise "Import image or video" there would open
            nothing at all and give no clue why. */}
        <input ref={bgFileRef} type="file" accept="image/jpeg,image/png,image/webp,video/mp4,video/quicktime,video/webm" style={{ display: 'none' }}
          onChange={(ev) => { const f = ev.target.files && ev.target.files[0]; ev.target.value = ''; uploadBackground(f, bgTargetSeg.current); }} />
        {montageStep === 3 && (<>
        {/* Segment plan — one closeable "New montage details" pill (Josh 9/16) that holds
            every segment plus the Generate / Add segment buttons. */}
        <div style={{ border: `1px solid ${planOpen ? 'var(--line)' : 'var(--blue)'}`, borderRadius: planOpen ? 12 : 999, padding: planOpen ? '12px 14px' : '7px 16px', display: planOpen ? 'block' : 'inline-block', background: planOpen ? 'transparent' : 'rgba(61,123,255,0.10)' }}>
        <div style={{ fontWeight: 800, fontSize: 13, letterSpacing: '0.06em', display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', userSelect: 'none', marginBottom: planOpen ? 12 : 0 }}
          onClick={() => setPlanOpen((v) => !v)} title={planOpen ? 'Fold away' : 'Show the new-montage settings'}>
          <span style={{ display: 'inline-block', transition: 'transform 0.15s', transform: planOpen ? 'rotate(90deg)' : 'rotate(0deg)', color: 'var(--muted)' }}>▶</span>
          CREATE A NEW MONTAGE
          {!planOpen && <span style={{ color: 'var(--muted)', fontWeight: 400, letterSpacing: 0 }}>{segments.length} segment{segments.length === 1 ? '' : 's'}</span>}
        </div>
        {planOpen && (<>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {segments.map((s, idx) => {
            const N = projPhotos.length;
            const matched = parsePhotoSpec(s.photos, N).length;
            // Album ranges (contiguous runs in play order) so a segment can output a
            // whole album by name — the pulldown just fills the photo numbers below.
            const albumRanges = [];
            projPhotos.forEach((p, i) => {
              const a = p.album || ''; const pos = i + 1;
              const prev = albumRanges[albumRanges.length - 1];
              if (a && prev && prev.name === a && prev.to === pos - 1) prev.to = pos;
              else if (a) albumRanges.push({ name: a, from: pos, to: pos });
            });
            return (
              <div key={s.key} style={{ border: '1px solid var(--line)', borderLeft: '3px solid var(--blue)', borderRadius: 10, padding: 12, boxShadow: '0 3px 14px rgba(0,0,0,0.28)' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', margin: '-12px -12px 14px', padding: '9px 12px', background: 'linear-gradient(var(--blue), var(--blue)) 0 0 / 132px 3px no-repeat, var(--panel-2)', borderBottom: '1px solid var(--line)', borderRadius: '8px 8px 0 0' }}>
                  <strong style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                    <span style={{ display: 'inline-flex', width: 22, height: 22, borderRadius: '50%', alignItems: 'center', justifyContent: 'center', fontSize: 12, background: 'var(--blue)', color: '#fff', fontWeight: 800 }}>{idx + 1}</span>
                    {segments.length === 1 ? 'Montage' : `Segment ${idx + 1}`}
                  </strong>
                  {segments.length > 1 && (
                    <button type="button" className="linklike" onClick={() => removeSegment(s.key)}>Remove</button>
                  )}
                </div>
                {albumRanges.length > 0 && (
                  <div className="field-group" style={{ marginBottom: 8 }}>
                    <label htmlFor={`al_${s.key}`}>Album to output</label>
                    <select
                      id={`al_${s.key}`}
                      value={s.album || ''}
                      onChange={(e) => {
                        const name = e.target.value;
                        const r = albumRanges.find((x) => x.name === name);
                        updateSegment(s.key, { album: name, photos: r ? `${r.from}-${r.to}` : '' });
                      }}
                    >
                      <option value="">All photos</option>
                      {albumRanges.map((r) => (
                        <option key={r.name} value={r.name}>{r.name} (#{r.from}–{r.to}, {r.to - r.from + 1} photos)</option>
                      ))}
                    </select>
                  </div>
                )}
                <label htmlFor={`ph_${s.key}`}>Photos (blank = all; e.g. 1-50 or 1-10, 15, 11-51)</label>
                <input
                  id={`ph_${s.key}`}
                  placeholder="1-50"
                  value={s.photos}
                  onChange={(e) => updateSegment(s.key, { photos: e.target.value, album: '' })}
                />
                <p style={{ fontSize: 12, margin: '4px 0 8px', color: N > 0 && matched === 0 ? 'var(--red)' : 'var(--muted)' }}>
                  {N === 0
                    ? 'Photos will load in a moment…'
                    : matched === 0
                    ? 'This selection matches no photos — check the numbers.'
                    : s.photos.trim()
                    ? `→ ${matched} of ${N} photos, in the order typed`
                    : `→ all ${N} photos`}
                </p>
                <div className="grid-2">
                  <div>
                    <label htmlFor={`st_${s.key}`}>Style</label>
                    <select id={`st_${s.key}`} value={s.style} onChange={(e) => updateSegment(s.key, { style: e.target.value })}>
                      {MONTAGE_STYLES.map((o) => (
                        <option key={o.value} value={o.value}>{o.label}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor={`pm_${s.key}`}>Pace by</label>
                    <select id={`pm_${s.key}`} value={s.paceMode || 'perphoto'} onChange={(e) => updateSegment(s.key, { paceMode: e.target.value })}>
                      <option value="perphoto">Seconds per photo</option>
                      <option value="total">Total length (time)</option>
                    </select>
                  </div>
                </div>
                {s.paceMode === 'total' ? (
                  <div className="field-group">
                    <label htmlFor={`tmin_${s.key}`}>Total length — the selected photos cycle to fit this time</label>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <input id={`tmin_${s.key}`} type="number" min="0" max="30" step="1" placeholder="min" aria-label="minutes"
                        value={s.tMin} onChange={(e) => updateSegment(s.key, { tMin: e.target.value })} style={{ width: 66, textAlign: 'center' }} />
                      <span style={{ color: 'var(--muted)', fontWeight: 800 }}>:</span>
                      <input type="number" min="0" max="59" step="1" placeholder="sec" aria-label="seconds"
                        value={s.tSec} onChange={(e) => updateSegment(s.key, { tSec: e.target.value })} style={{ width: 66, textAlign: 'center' }} />
                      <span style={{ color: 'var(--muted)', fontWeight: 800 }}>:</span>
                      <input type="number" min="0" max="29" step="1" placeholder="fr" aria-label="frames"
                        value={s.tFrames} onChange={(e) => updateSegment(s.key, { tFrames: e.target.value })} style={{ width: 66, textAlign: 'center' }} />
                      <span style={{ color: 'var(--muted)', fontSize: 12.5, marginLeft: 6 }}>min : sec : frames (30&nbsp;fps)</span>
                    </div>
                  </div>
                ) : (
                  <div className="field-group">
                    <label htmlFor={`sp_${s.key}`}>Seconds per photo</label>
                    <select id={`sp_${s.key}`} value={s.speed} onChange={(e) => updateSegment(s.key, { speed: e.target.value })}>
                      <option value="">Style default</option>
                      {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => (
                        <option key={n} value={n}>{n} second{n > 1 ? 's' : ''}</option>
                      ))}
                    </select>
                  </div>
                )}
                {s.style === 'stills' && (
                  <StillsPanel seg={s} update={(patch) => updateSegment(s.key, patch)} projPhotos={projPhotos}
                    photoEdits={photoEdits} setPhotoEdits={setPhotoEdits} persistEdits={persistEdits} clientId={mClientId} api={api} />
                )}
                <div className="field-group">
                  <label className="choice" style={{ color: 'var(--text)', display: 'flex' }}>
                    <input type="checkbox" checked={s.cards} onChange={(e) => updateSegment(s.key, { cards: e.target.checked })} />
                    Include title cards (opening + closing)
                  </label>
                </div>
                <div className="field-group" style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--line)' }}>
                  <label className="choice" style={{ color: 'var(--text)', display: 'flex' }}>
                    <input type="checkbox" checked={s.green === true} onChange={(e) => updateSegment(s.key, { green: e.target.checked })} />
                    Green-screen frame (keyable green photo, first &amp; last)
                  </label>
                </div>
                {backgroundControl(s, (patch) => updateSegment(s.key, patch))}
              </div>
            );
          })}
        </div>

        <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginTop: 12 }}>
          <button type="button" className="btn-ghost" onClick={addSegment}>+ Add segment</button>
          <button type="button" className="btn-primary" disabled={genBusy} onClick={() => generateAll(c)}>
            {genBusy ? 'Queuing…' : `Generate ${segments.length} segment${segments.length === 1 ? '' : 's'}`}
          </button>
        </div>
        </>)}
        </div>
        {NEW_STYLES.length > 0 && (
          <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--line)' }}>
            <button type="button" className="btn-ghost" disabled={genBusy} onClick={() => draftNewStyles(c)}>
              {genBusy ? 'Queuing…' : `Try the ${NEW_STYLES.length} new styles (~${testCreditEstimate(NEW_STYLES.length)} credits)`}
            </button>
            <span style={{ fontSize: 11.5, color: 'var(--muted)', marginLeft: 10 }}>
              One short watermarked draft of each style that has never been rendered — first {TEST_PHOTOS} photos,
              no title cards, half resolution. Mix portrait and landscape photos in the first {TEST_PHOTOS} to see
              how each style handles shape changes.
            </span>
          </div>
        )}
        {mMsg && <p className={mErr ? 'msg-error' : 'msg-ok'} style={{ fontSize: 14 }}>{mMsg}</p>}
        </>)}

        <div style={{ marginTop: 24 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <h3 className="folder-head" style={{ margin: 0 }}>Renders</h3>
            <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
              {allRows.length > 1 && (
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, color: 'var(--muted)' }}>
                  Sort
                  <select
                    value={montageSort}
                    onChange={(e) => setMontageSort(e.target.value)}
                    style={{ fontSize: 12.5, padding: '4px 8px', borderRadius: 8, border: '1px solid var(--line)', background: 'transparent', color: 'var(--text)', cursor: 'pointer' }}
                  >
                    <option value="new">Newest first</option>
                    <option value="old">Oldest first</option>
                    <option value="high">High rez first</option>
                    <option value="low">Low rez first</option>
                    <option value="style">Style (A–Z)</option>
                  </select>
                </label>
              )}
              {hiddenCount > 0 && (
                <button type="button" className="linklike" style={{ fontSize: 13 }} onClick={() => setShowHidden((v) => !v)}>
                  {showHidden ? `Hide hidden (${hiddenCount})` : `Show hidden (${hiddenCount})`}
                </button>
              )}
              {montages.some((m) => m.status === 'queued' || m.status === 'rendering') && (
                <span style={{ fontSize: 12.5, color: 'var(--muted)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ width: 8, height: 8, borderRadius: '50%', background: 'var(--blue)' }} />
                  Auto‑refreshing…
                </span>
              )}
              <button className="btn-ghost" type="button" onClick={loadMontages}>Refresh</button>
            </div>
          </div>
          {/* BATCH ALPHA (Josh 9/15: "a way to streamline all this for the 15 other
              clips"). Star the keepers, then one click starts a colour+matte pair for
              every starred render; one more click downloads every finished pair;
              Alpha Merge.command merges everything in Downloads in one go. */}
          {(() => {
            const ready = (x) => x && (x.downloadUrl || x.url) && x.status !== 'queued' && x.status !== 'rendering' && x.status !== 'failed';
            const starred = allRows.filter((m) => m.forAlpha && !m.hidden && !m.matte);
            // "Deliverables": a finished KEYABLE pair (colour + matte both ready) or a
            // finished FINISHED-LOOK full-rez single file. Both come down in Step 2.
            const pairsDone = allRows.filter((m) => !m.matte && ready(m) && (
              (m.alphaPair && ready(allRows.find((x) => x.alphaPair === m.alphaPair && x.matte)))
              || (!renderIsKeyable(m) && !m.watermarked)));
            // Only pairs not yet handed over (Josh: "how do I clear what has
            // already processed"); the small link below offers everything again.
            const pairsReady = pairsDone.filter((m) => !m.alphaDownloadedAt);
            const pairsOld = pairsDone.length - pairsReady.length;
            const pairsPending = allRows.filter((m) => !m.matte && !pairsDone.includes(m) && (m.alphaPair || (!renderIsKeyable(m) && !m.watermarked && m.status !== 'failed'))).length;
            if (!allRows.length) return null;
            const step = (n, label, done) => (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontWeight: 800, color: done ? '#22c55e' : 'var(--text)' }}>
                <span style={{ width: 22, height: 22, borderRadius: '50%', background: done ? '#22c55e' : 'var(--blue)', color: '#fff', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 12 }}>{done ? '✓' : n}</span>{label}
              </span>
            );
            // Folded by default (Josh 9/16); opens itself when something is starred
            // or a pair is in flight/ready, and the arrow toggles it either way.
            // Closed by default (Josh 9/16: "make this a pill when closed. default closed").
            const open = alphaPanelOpen === true;
            return (
              <div style={{ margin: '10px 0 6px', padding: open ? '12px 14px' : '7px 16px', border: `1px solid ${open ? 'var(--line)' : 'var(--blue)'}`, borderRadius: open ? 12 : 999, fontSize: 13, display: open ? 'block' : 'inline-block', background: open ? 'transparent' : 'rgba(61,123,255,0.10)' }}>
                <div style={{ fontWeight: 800, marginBottom: open ? 8 : 0, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', userSelect: 'none', letterSpacing: '0.06em' }}
                  onClick={() => setAlphaPanelOpen(!open)} title={open ? 'Fold away' : 'Show the three steps'}>
                  <span style={{ display: 'inline-block', transition: 'transform 0.15s', transform: open ? 'rotate(90deg)' : 'rotate(0deg)', color: 'var(--muted)' }}>▶</span>
                  FINISHING ALPHA EXPORT
                  <span style={{ color: 'var(--muted)', fontWeight: 400, letterSpacing: 0 }}>
                    {starred.length ? `${starred.length} marked For Alpha Finish` : '(mark renders "For Alpha Finish" first)'}
                    {pairsReady.length ? ` · ${pairsReady.length} ready to download` : ''}
                    {pairsPending ? ` · ${pairsPending} rendering` : ''}
                  </span>
                </div>
                {open && <div style={{ display: 'grid', gap: 10 }}>
                  {/* STEP 1 — start the full-rez pairs */}
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
                    {step(1, 'Render', false)}
                    <button type="button" className="btn-primary" disabled={batchBusy || !starred.length}
                      title="Full rez for EVERY render marked For Alpha Finish in this project: a colour + matte pair for Keyable ones, one file for Background included. Uses credits."
                      onClick={async () => {
                        const nk = starred.filter(renderIsKeyable).length, nf = starred.length - nk;
                        if (!window.confirm(`Export full rez for ${starred.length} marked render${starred.length === 1 ? '' : 's'}? ${nk ? `${nk} keyable → ${nk * 2} renders (colour + matte)` : ''}${nk && nf ? ', ' : ''}${nf ? `${nf} background included → ${nf} render${nf === 1 ? '' : 's'}` : ''}. Uses credits.`)) return;
                        setBatchBusy(true); let ok = 0; const errs = [];
                        for (const m of starred) {
                          try { await api('/api/admin/montage/finalize', { method: 'POST', body: JSON.stringify({ montageId: m.id, full: true, alpha: renderIsKeyable(m) }) }); ok++; setMMsg(`Export started: ${ok} of ${starred.length}…`); }
                          catch (e) { errs.push(`${m.seq}: ${e.message}`); }
                        }
                        setBatchBusy(false);
                        setMMsg(`Step 1 done — ${ok} render${ok === 1 ? '' : 's'} started${errs.length ? ` · ${errs.length} failed (${errs.join('; ')})` : ''}. When "new" shows in Step 2, download them.`);
                        loadMontages();
                      }}>{batchBusy ? 'Starting…' : `Export all For Alpha Finish — full rez (${starred.length})`}</button>
                    <span style={{ color: 'var(--muted)' }}>{starred.length ? 'pairs for Keyable renders, single files for Background included' : 'nothing marked yet — pick numbers below or click "For Alpha Finish" on the cards'}</span>
                  </div>
                  {/* PICK BY NUMBER. Josh 9/16: "rather than have to scroll through to
                      find the numbers, can I have a grid of all the numbers that a
                      file was made of that folds down. I want to just select /
                      highlight all the numbers I used, select and then hit the export
                      with alpha." One chip per render number in this project; a click
                      stars or unstars it (so the grid and the ★ on the cards are one
                      selection, and Step 1 above works unchanged). */}
                  {(() => {
                    const byNum = new Map();
                    for (const m of allRows) {
                      if (m.matte || m.hidden) continue;
                      const num = String(m.seq || '').replace(/HR$/, '');
                      if (!num) continue;
                      const cur = byNum.get(num);
                      // Prefer the low-rez draft as the chip's target (that is the
                      // number on the file he cut with); an HR export stands in when
                      // there is no draft.
                      if (!cur || (cur.seq.endsWith('HR') && !String(m.seq).endsWith('HR'))) byNum.set(num, m);
                    }
                    const chips = [...byNum.entries()].sort((a, b) => Number(a[0]) - Number(b[0]));
                    if (!chips.length) return null;
                    const starredNums = chips.filter(([, m]) => m.forAlpha).length;
                    return (
                      <div style={{ border: `1px solid ${numGridOpen ? 'var(--blue)' : 'var(--line)'}`, borderRadius: 10, padding: numGridOpen ? '8px 10px 10px' : '6px 10px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer', userSelect: 'none', fontSize: 12.5 }}
                          onClick={() => setNumGridOpen((v) => !v)} title={numGridOpen ? 'Fold the numbers away' : 'Show every render number to pick from'}>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '5px 14px', borderRadius: 999, border: '1px solid var(--blue)', background: 'rgba(61,123,255,0.18)', color: '#cfe0ff', fontWeight: 800, fontSize: 13 }}>
                            <span style={{ display: 'inline-block', transition: 'transform 0.15s', transform: numGridOpen ? 'rotate(90deg)' : 'rotate(0deg)' }}>▶</span>
                            ◆ Pick by number
                          </span>
                          <span style={{ color: 'var(--muted)' }}>{chips.length} renders · {starredNums} selected — click the numbers you cut with, then Export above</span>
                        </div>
                        {numGridOpen && (
                          <>
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                              {chips.map(([num, m]) => (
                                <button key={`num:${num}`} type="button" onClick={() => reviewMontage(m.id, { forAlpha: !m.forAlpha })}
                                  title={`${m.label || m.title || ''} — ${m.forAlpha ? 'For Alpha Finish (click to unmark)' : 'click to mark For Alpha Finish'}`}
                                  style={{
                                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12, fontWeight: 800,
                                    padding: '4px 9px', borderRadius: 7, cursor: 'pointer',
                                    border: `1px solid ${m.forAlpha ? 'var(--blue)' : 'var(--line)'}`,
                                    background: m.forAlpha ? 'rgba(61,123,255,0.18)' : 'transparent',
                                    color: m.forAlpha ? '#cfe0ff' : 'var(--muted)',
                                  }}>{m.forAlpha ? '◆ ' : ''}{m.starred ? '👍' : ''}{num}</button>
                              ))}
                            </div>
                            <div style={{ display: 'flex', gap: 12, marginTop: 8, fontSize: 11.5 }}>
                              <button type="button" className="linklike" style={{ fontSize: 11.5 }} disabled={!starredNums}
                                onClick={() => chips.filter(([, m]) => m.forAlpha).forEach(([, m]) => reviewMontage(m.id, { forAlpha: false }))}>Clear selection</button>
                              <span style={{ color: 'var(--muted)' }}>Blue = For Alpha Finish (same as the button on the cards). 👍 shows the ones you liked.</span>
                            </div>
                          </>
                        )}
                      </div>
                    );
                  })()}
                  {/* STEP 2 — download finished pairs */}
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
                    {step(2, 'Download', false)}
                    <button type="button" className="btn-primary" disabled={!pairsReady.length}
                      title="Downloads every finished pair (colour + matte) to Downloads. If Chrome asks to allow multiple downloads, click Allow."
                      onClick={() => downloadPairs(pairsReady)}>{`Download new (${pairsReady.length} new · ${pairsReady.reduce((n, x) => n + (x.alphaPair ? 2 : 1), 0)} files)`}</button>
                    {pairsReady.length > 0 && (
                      <button type="button" className="linklike" style={{ fontSize: 12, color: 'var(--muted)' }}
                        title="Marks every pair listed as already in your Downloads, without downloading anything. Use once for pairs taken before this button existed, or for a batch you handled by hand."
                        onClick={() => { for (const m of pairsReady) reviewMontage(m.id, { alphaDownloaded: true }); setMMsg(`Marked ${pairsReady.length} pair${pairsReady.length === 1 ? '' : 's'} as already downloaded. New pairs from here on will be the only ones offered.`); }}>
                        {`already have these ${pairsReady.length} — don’t download`}</button>
                    )}
                    {pairsOld > 0 && (
                      <button type="button" className="linklike" style={{ fontSize: 12 }}
                        title="Downloads every finished pair again, including the ones already taken"
                        onClick={() => downloadPairs(pairsDone)}>{`download all ${pairsDone.length} again`}</button>
                    )}
                    <span style={{ color: 'var(--muted)', fontSize: 12 }}>Keyable → 2 files each; Background included → 1 file (Alpha Merge ignores those).</span>
                    {pairsPending > 0 && <span style={{ color: 'var(--muted)' }}>{pairsPending} pair{pairsPending === 1 ? '' : 's'} still rendering — the page refreshes itself</span>}
                    {!pairsPending && !pairsReady.length && <span style={{ color: 'var(--muted)' }}>nothing finished yet</span>}
                  </div>
                  {/* STEP 3 — merge on the Mac */}
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
                    {step(3, 'Merge', false)}
                    <span style={{ padding: '6px 12px', borderRadius: 8, background: batchDownloaded ? 'rgba(34,197,94,0.18)' : 'transparent', border: `1px solid ${batchDownloaded ? '#22c55e' : 'var(--line)'}`, fontWeight: batchDownloaded ? 800 : 400 }}>
                      {batchDownloaded ? '▶ Now click Alpha Merge in the Dock' : 'Click Alpha Merge in the Dock'} — it merges every pair in Downloads; import the <code>_ALPHA.mov</code> files into Premiere (no key).
                    </span>
                  </div>
                </div>}
              </div>
            );
          })()}
          {rows.length === 0 ? (
            <p style={{ color: 'var(--muted)', fontSize: 14 }}>No montages yet for this client.</p>
          ) : (
            rows.map((m) => (
              <div key={m.id} style={{
                border: '1px solid var(--line)',
                borderLeft: m.watermarked ? '1px solid var(--line)' : '4px solid #22c55e',
                borderRadius: 10, padding: 14, marginBottom: 12,
                background: m.watermarked ? 'rgba(255,255,255,0.02)' : 'rgba(34,197,94,0.08)',
                opacity: m.hidden ? 0.5 : 1,
              }}>
                {/* Header: title + status badge + remove (X) */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                  {renamingId === m.id ? (
                    // Renaming only touches the LIST name. The title burned into the
                    // finished video cannot change without re-rendering it, so this
                    // deliberately leaves it alone rather than implying otherwise.
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flex: 1, minWidth: 0 }}>
                      <span style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12, fontWeight: 800, padding: '2px 7px', borderRadius: 6, background: 'rgba(127,127,127,0.16)', color: 'var(--muted)', flex: '0 0 auto' }}>{m.seq}</span>
                      <input
                        autoFocus
                        value={renameText}
                        placeholder={m.title}
                        maxLength={80}
                        onChange={(ev) => setRenameText(ev.target.value)}
                        onKeyDown={(ev) => {
                          if (ev.key === 'Enter') { reviewMontage(m.id, { label: renameText }); setRenamingId(null); }
                          if (ev.key === 'Escape') setRenamingId(null);
                        }}
                        style={{ fontSize: 15, fontWeight: 700, padding: '3px 8px', flex: 1, minWidth: 120, maxWidth: 380 }}
                      />
                      <button type="button" className="linklike" style={{ fontSize: 12 }}
                        onClick={() => { reviewMontage(m.id, { label: renameText }); setRenamingId(null); }}>Save</button>
                      <button type="button" className="linklike" style={{ fontSize: 12 }}
                        onClick={() => setRenamingId(null)}>Cancel</button>
                      {/* What the exported file will actually be called. Mirrors
                          safeName()/renderName() on the server so the name you
                          type and the file you get cannot disagree silently. */}
                      <span style={{ fontSize: 11, color: 'var(--muted)', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {(() => {
                          const safe = String(renameText || '').replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
                          return safe ? `${m.seq}_${safe}.mp4` : m.name;
                        })()}
                      </span>
                      {m.label && (
                        <button type="button" className="linklike" style={{ fontSize: 12, color: 'var(--muted)' }}
                          title="Go back to showing the montage title"
                          onClick={() => { reviewMontage(m.id, { label: '' }); setRenamingId(null); }}>Clear</button>
                      )}
                    </span>
                  ) : (
                    <strong style={{ fontSize: 15, display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                      {/* The permanent studio number. Stamped when the render is
                          made and never reused; a full-rez export carries its
                          draft's number with HR on the end. It is not editable,
                          which is the point of it. */}
                      <span title="Studio render number — permanent, matches the export file name"
                        style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12, fontWeight: 800,
                          padding: '2px 7px', borderRadius: 6, flex: '0 0 auto',
                          background: m.watermarked ? 'rgba(127,127,127,0.16)' : '#22c55e',
                          color: m.watermarked ? 'var(--muted)' : '#05230f' }}>{m.seq}</span>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.label || m.title}</span>
                      <button type="button" title="Rename this render (list only — the video's title card is unchanged)"
                        onClick={() => { setRenameText(m.label || ''); setRenamingId(m.id); }}
                        style={{ border: 'none', background: 'transparent', color: 'var(--muted)', cursor: 'pointer', fontSize: 12, padding: 2, lineHeight: 1 }}>
                        {'\u270e'}
                      </button>
                    </strong>
                  )}
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, whiteSpace: 'nowrap' }}>
                    {(() => {
                      const st = m.status === 'rendering' || m.status === 'queued'
                        ? { t: 'Rendering…', bg: '#8a6d1f', fg: '#ffe9b0' }
                        : m.status === 'failed'
                          ? { t: 'Failed', bg: '#7a2230', fg: '#ffd0d6' }
                          : m.viewed
                            ? { t: 'Viewed', bg: 'transparent', fg: 'var(--muted)', bd: '1px solid var(--line)' }
                            : { t: 'Ready to view', bg: '#1f6d3a', fg: '#c8f7d8' };
                      return (
                        <>
                          <span style={{ fontSize: 11, fontWeight: 700, padding: '3px 9px', borderRadius: 999, background: st.bg, color: st.fg, border: st.bd || 'none', letterSpacing: '.02em' }}>{st.t}</span>
                          {(m.status === 'rendering' || m.status === 'queued') && (
                            <button type="button" className="btn-ghost" style={{ fontSize: 12 }} onClick={() => syncMontage(m.id)}>Check status</button>
                          )}
                        </>
                      );
                    })()}
                    <button type="button" title={(m.status === 'rendering' || m.status === 'queued') ? 'Cancel render & remove' : 'Remove from list'}
                      onClick={() => removeClip(m)}
                      style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 24, borderRadius: 6, border: '1px solid var(--line)', background: 'transparent', color: 'var(--muted)', cursor: 'pointer', fontSize: 16, lineHeight: 1 }}
                      onMouseEnter={(e) => { e.currentTarget.style.color = '#fff'; e.currentTarget.style.background = '#7a2230'; e.currentTarget.style.borderColor = '#7a2230'; }}
                      onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--muted)'; e.currentTarget.style.background = 'transparent'; e.currentTarget.style.borderColor = 'var(--line)'; }}>
                      {'×'}
                    </button>
                  </span>
                </div>
                {/* Meta line: rez + tags + details + time-ago */}
                <div style={{ marginTop: 7, display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', fontSize: 12, color: 'var(--muted)' }}>
                  {m.watermarked
                    ? <span className="pill">low rez</span>
                    : <span className="pill" style={{ background: '#22c55e', color: '#05230f', borderColor: '#22c55e', fontWeight: 800, letterSpacing: '.03em' }}>HIGH REZ</span>}
                  {m.matte && <span className="pill" style={{ background: '#e5e7eb', color: '#111', borderColor: '#e5e7eb', fontWeight: 800 }}>MATTE PASS</span>}
                  {m.alphaPair && !m.matte && <span className="pill" style={{ background: '#111', color: '#fff', borderColor: '#444', fontWeight: 800 }}>ALPHA · colour pass{m.watermarked ? ' · low rez' : ''}</span>}
                  {m.keyColor && !m.matte && <span className="pill" title="Key colour this render was built against"><span aria-hidden="true" style={{ display: 'inline-block', width: 9, height: 9, borderRadius: 2, background: m.keyColor, marginRight: 5, verticalAlign: 'middle', border: '1px solid var(--line)' }} />{(KEY_COLOR_OPTS.find((k) => k.value === m.keyColor) || {}).label?.replace(' (default)', '') || m.keyColor}</span>}
                  {m.starred && <span className="pill" style={{ color: '#f5b301', borderColor: '#f5b301' }}>👍 liked</span>}
                  {m.forAlpha && <span className="pill" style={{ color: '#cfe0ff', borderColor: 'var(--blue)', background: 'rgba(61,123,255,0.16)' }}>◆ For Alpha Finish</span>}
                  {m.includeCards === false && <span className="pill">no cards</span>}
                  {m.hidden && <span className="pill">hidden</span>}
                  <span>{m.style} · {m.photoSeconds ? `${m.photoSeconds}s/photo` : 'default pace'} · {m.photoCount} photos{m.photoSpec ? ` · #${m.photoSpec}` : ''}</span>
                  <span style={{ marginLeft: 'auto', textAlign: 'right', lineHeight: 1.35 }}>
                    {(() => {
                      const d = new Date(m.createdAt);
                      if (isNaN(d.getTime())) return '';
                      const s = Math.floor((Date.now() - d.getTime()) / 1000);
                      const rel = !(s >= 0) ? '' : s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`;
                      const stamp = d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
                      return (
                        <>
                          <span style={{ display: 'block', fontVariantNumeric: 'tabular-nums', color: 'var(--fg, #222)' }}>{stamp}</span>
                          {rel ? <span style={{ display: 'block', fontSize: 11, opacity: 0.7 }}>{rel}</span> : null}
                        </>
                      );
                    })()}
                  </span>
                  <button type="button" className="linklike" style={{ fontSize: 12 }} onClick={() => hideMontage(m.id, !m.hidden)}>
                    {m.hidden ? 'Unhide' : 'Hide'}
                  </button>
                </div>
                {m.status === 'failed' && m.error && (
                  <p className="msg-error" style={{ marginTop: 6, fontSize: 13 }}>{m.error}</p>
                )}
                {m.status === 'ready' && m.url && (
                  <div style={{ marginTop: 10 }}>
                    {showVid[m.id] && (
                      <video src={m.url} controls preload="metadata" style={{ width: '100%', maxHeight: 320, borderRadius: 10, background: '#000' }} />
                    )}
                    <p style={{ marginTop: 8, fontSize: 13 }}>
                      <button type="button" className="linklike" onClick={() => { setShowVid((v) => ({ ...v, [m.id]: !v[m.id] })); if (!m.viewed) reviewMontage(m.id, { viewed: true }); }}>
                        {showVid[m.id] ? 'Hide Preview' : 'Show Preview'}
                      </button>
                      {' '}·{' '}
                      {(() => {
                        // DELIVERY-AWARE LINKS (Josh 9/16: "so many options… how can we
                        // streamline this?"). A Keyable render hands over PAIRS; a
                        // Background-included render hands over ONE file. Same two links
                        // either way: what you cut with, and the full-rez version.
                        const keyable = renderIsKeyable(m) && !m.matte;
                        const sib = m.alphaPair ? montages.find((x) => x.alphaPair === m.alphaPair && x.matte) : null;
                        const isReady = (x) => x && (x.downloadUrl || x.url) && x.status !== 'queued' && x.status !== 'rendering' && x.status !== 'failed';
                        const dl = (list) => list.filter(Boolean).forEach((v, i) => setTimeout(() => {
                          const a = document.createElement('a'); a.href = v.downloadUrl || v.url; a.download = ''; a.rel = 'noopener';
                          document.body.appendChild(a); a.click(); a.remove();
                        }, i * 1500));
                        const thisRez = m.watermarked ? 'low rez' : 'full rez';
                        const thisLink = (!keyable || (m.watermarked && !m.alphaPair))
                          ? <a href={m.downloadUrl || m.url} download>{`Download ${thisRez}`}</a>
                          : !sib
                            ? <button type="button" className="linklike" title="This keyable render has no matte pass yet — this starts one at the same size so you get the pair"
                                onClick={() => rerenderMontage(m.id, !m.watermarked, false, true)}>{`Make ${thisRez} pair`}</button>
                            : (isReady(m) && isReady(sib))
                              ? <button type="button" className="linklike" style={{ fontWeight: 700, color: '#22c55e' }}
                                  title="Downloads the colour + matte pair (2 files). Then Alpha Merge in the Dock writes the .mov with alpha."
                                  onClick={() => { dl([m, sib]); reviewMontage(m.id, { alphaDownloaded: true }); setMMsg('Pair downloading (2 files). Next: Alpha Merge in the Dock.'); }}>{`Download ${thisRez} pair (2 files)`}</button>
                              : <span style={{ color: 'var(--muted)' }}>{`${thisRez} pair: ${isReady(m) ? 'colour ready' : 'colour rendering'} / ${isReady(sib) ? 'matte ready' : sib.status === 'failed' ? 'matte FAILED' : 'matte rendering'}`}</span>;
                        return (<>
                          {thisLink}
                          {m.watermarked && (<>
                            {' '}·{' '}
                            <button type="button" className="linklike" style={{ fontWeight: 700 }}
                              title={keyable ? 'Full rez as a colour + matte pair (two 1080p renders, uses credits) — then Download pair → Alpha Merge.' : 'Full rez, one file (1080p, no watermark). Uses credits.'}
                              onClick={() => rerenderMontage(m.id, true, false, keyable)}>Export Full Rez</button>
                          </>)}
                        </>);
                      })()}

                      {' '}·{' '}
                      <button type="button" className="linklike" title="Open this render's exact photo list: swap, remove or add photos, then render it again with every other setting unchanged"
                        onClick={() => openRevise(m)}>{revFor?.id === m.id ? 'Close revise' : 'Revise'}</button>
                      {m.sharedNumber && (
                        <>
                          {' '}·{' '}
                          <button type="button" className="linklike" style={{ color: '#f5a623' }}
                            title="Another render in this project has the same number, so the pick-by-number grid and the file names cannot tell them apart. This gives THIS one the next free number."
                            onClick={async () => { await reviewMontage(m.id, { renumber: true }); loadMontages(); }}>⚠ shares a number — give it a new one</button>
                        </>
                      )}
                      {' '}·{' '}
                      <button type="button" className="linklike" title={m.starred ? 'Un-like' : 'We like this one'} style={{ color: m.starred ? '#f5b301' : 'var(--muted)', fontWeight: 600 }} onClick={() => reviewMontage(m.id, { starred: !m.starred })}>{m.starred ? '👍 Liked' : '👍 Like'}</button>
                      {!m.matte && <button type="button" className="linklike" title={m.forAlpha ? 'Unmark — leave it out of the alpha export' : 'Mark it for the full-rez alpha export (Finishing Alpha Export panel)'} style={{ color: m.forAlpha ? '#cfe0ff' : 'var(--muted)', fontWeight: 600 }} onClick={() => reviewMontage(m.id, { forAlpha: !m.forAlpha })}>{m.forAlpha ? '◆ For Alpha Finish ✓' : '◇ For Alpha Finish'}</button>}
                      {!m.archived && (
                        <span style={{ color: 'var(--muted)' }}>
                          {' '}· not yet archived to our storage — this copy expires in ~30 days, download it
                        </span>
                      )}
                    </p>
                    {revFor?.id === m.id && (
                      <div style={{ marginTop: 10, padding: '14px 0', borderTop: '1px solid var(--line)' }}>
                        <p style={{ color: 'var(--muted)', fontSize: 13, marginTop: 0 }}>
                          This render's photos, in order — drag to reorder. <strong>Swap</strong> keeps the slot (and every transition) exactly as it was;
                          <strong> Remove</strong>, <strong>Add after</strong> and a drag shift the photos in between by one slot. Style, pace, cards,
                          border, neon and delivery are kept from this render. The original is never changed.
                        </p>
                        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5, cursor: 'pointer', marginBottom: 8, padding: '4px 10px', border: '1px solid #1e4fd6', borderRadius: 8 }}
                          title="Swap: the new photo takes the old one's slot in Edit Photos and the old one goes to Removed images. Remove: the old one goes to Removed images. Add/Upload never touch the albums.">
                          <input type="checkbox" checked={revApply} onChange={(ev) => setRevApply(ev.target.checked)} /> Also apply Swap / Remove / photo edits to this client's albums (Edit Photos)
                        </label>
                        {revLoading ? <p style={{ fontSize: 13 }}>Opening…</p> : (
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                            {revSeq.map((e, i) => {
                              const over = revOver && revOver.pos === i && revDrag.current != null && revDrag.current !== i ? revOver.side : null;
                              return (
                              <div key={`rv:${i}:${e.r2_key || e.name}`} draggable
                                onDragStart={(ev) => { revDrag.current = i; ev.dataTransfer.effectAllowed = 'move'; try { ev.dataTransfer.setData('text/plain', String(i)); } catch { /* older */ } }}
                                onDragEnd={() => { revDrag.current = null; setRevOver(null); }}
                                onDragOver={(ev) => {
                                  if (revDrag.current == null || revDrag.current === i) return;
                                  ev.preventDefault();
                                  const r = ev.currentTarget.getBoundingClientRect();
                                  const side = (ev.clientX - r.left) < r.width / 2 ? 'before' : 'after';
                                  if (!revOver || revOver.pos !== i || revOver.side !== side) setRevOver({ pos: i, side });
                                }}
                                onDrop={(ev) => {
                                  if (revDrag.current == null) return;
                                  ev.preventDefault(); ev.stopPropagation();
                                  const r = ev.currentTarget.getBoundingClientRect();
                                  const side = (ev.clientX - r.left) < r.width / 2 ? 'before' : 'after';
                                  revMove(revDrag.current, i, side);
                                  revDrag.current = null; setRevOver(null);
                                }}
                                onDoubleClick={() => { if (e.type === 'photo') setRevSel(revSel === i ? null : i); }}
                                title={e.type === 'photo' ? 'Drag to reorder · double-click to edit' : 'Drag to reorder'}
                                style={{ width: 132, position: 'relative', cursor: 'grab', border: revSel === i ? '2px solid #d8b56b' : `1px solid ${e.added ? '#22c55e' : 'var(--line)'}`, borderRadius: 8, overflow: 'hidden', background: e.type === 'placeholder' ? 'repeating-linear-gradient(135deg,#0d1a12,#0d1a12 8px,#0a140e 8px,#0a140e 16px)' : '#000',
                                  outline: over ? '2px solid rgba(56,182,255,.5)' : 'none', outlineOffset: '-2px' }}>
                                {over && <span style={{ position: 'absolute', top: 0, bottom: 0, left: 0, width: 7, borderRadius: '8px 0 0 8px', background: over === 'before' ? '#22c55e' : '#38b6ff', boxShadow: over === 'before' ? '0 0 8px #22c55e' : 'none', zIndex: 7 }} />}
                                {over && <span style={{ position: 'absolute', top: 0, bottom: 0, right: 0, width: 7, borderRadius: '0 8px 8px 0', background: over === 'after' ? '#22c55e' : '#38b6ff', boxShadow: over === 'after' ? '0 0 8px #22c55e' : 'none', zIndex: 7 }} />}
                                <div style={{ position: 'relative', aspectRatio: '16 / 9', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                                  {e.type === 'placeholder'
                                    ? <span style={{ fontSize: 10, color: '#00b140', textAlign: 'center', padding: 4 }}>VIDEO<br />{e.name}</span>
                                    : (e.url ? <img src={e.url} alt={e.filename || ''} style={{ width: '100%', height: '100%', ...photoStyleFor({ ...PHOTO_DEF_E, ...(e.edits || {}) }) }} /> : <span style={{ fontSize: 10, color: 'var(--muted)' }}>no preview</span>)}
                                  <span style={{ position: 'absolute', top: 3, left: 3, fontSize: 10, background: 'rgba(0,0,0,.65)', color: '#fff', padding: '1px 5px', borderRadius: 5 }}>{i + 1}</span>
                                  {e.importSeq != null && <span title={`Import #${String(e.importSeq).padStart(3, '0')} — permanent reference number`} style={{ position: 'absolute', bottom: 3, left: 3, fontSize: 10, fontWeight: 900, letterSpacing: '.3px', background: '#f5a623', color: '#241700', padding: '1px 5px', borderRadius: 5, boxShadow: '0 1px 3px rgba(0,0,0,.5)' }}>{String(e.importSeq).padStart(3, '0')}</span>}
                                  {e.editsDirty && !e.swapped && !e.added && <span style={{ position: 'absolute', top: 3, right: 3, fontSize: 9, background: '#d8b56b', color: '#241700', padding: '1px 5px', borderRadius: 5, fontWeight: 800 }}>EDITED</span>}
                                  {e.swapped && <span style={{ position: 'absolute', top: 3, right: 3, fontSize: 9, background: '#22c55e', color: '#04180b', padding: '1px 5px', borderRadius: 5, fontWeight: 700 }}>SWAPPED</span>}
                                  {e.added && !e.swapped && <span style={{ position: 'absolute', top: 3, right: 3, fontSize: 9, background: '#22c55e', color: '#04180b', padding: '1px 5px', borderRadius: 5, fontWeight: 700 }}>ADDED</span>}
                                </div>
                                <div style={{ display: 'flex', justifyContent: 'space-between', padding: '4px 5px', fontSize: 10.5 }}>
                                  {e.type === 'photo'
                                    ? <button type="button" className="linklike" style={{ fontSize: 10.5 }} onClick={() => setRevPick({ pos: i, mode: 'swap' })}>Swap</button>
                                    : <span />}
                                  <button type="button" className="linklike" style={{ fontSize: 10.5, color: '#ff8fab' }} onClick={() => revRemove(i)}>Remove</button>
                                  <button type="button" className="linklike" style={{ fontSize: 10.5 }} onClick={() => setRevPick({ pos: i, mode: 'insert' })}>Add after</button>
                                </div>
                              </div>
                              );
                            })}
                          </div>
                        )}
                        {revSel != null && revSeq[revSel] && revSeq[revSel].type === 'photo' && (() => {
                          const ent = revSeq[revSel];
                          const pseudo = { key: ent.r2_key, url: ent.url, filename: ent.filename || '', index: revSel + 1, importSeq: ent.importSeq ?? null, id: null };
                          const inLib = projPhotosClientId === m.clientId && projPhotos.some((p) => p.key === ent.libKey);
                          const photoSlots = revSeq.map((x, j) => (x.type === 'photo' ? j : -1)).filter((j) => j >= 0);
                          const at = photoSlots.indexOf(revSel);
                          return (
                            <div style={{ marginTop: 10 }}>
                              {photoEditorPanel(pseudo, {
                                rev: true, clientId: m.clientId, edits: ent.edits || {}, index: at, total: photoSlots.length,
                                alsoAlbums: revApply && inLib,
                                goto: (j) => { if (j >= 0 && j < photoSlots.length) setRevSel(photoSlots[j]); },
                                onClose: () => setRevSel(null),
                                onEdit: (patch) => {
                                  setRevSeq((sq) => sq.map((x, j) => (j === revSel ? { ...x, edits: { ...PHOTO_DEF_E, ...(x.edits || {}), ...patch }, editsDirty: true } : x)));
                                  if (revApply && inLib) editPhoto(m.clientId, ent.libKey, patch);
                                },
                              })}
                            </div>
                          );
                        })()}
                        {revPick && (
                          <div style={{ marginTop: 10, border: '1px solid var(--blue)', borderRadius: 10, padding: 10, background: 'rgba(61,123,255,0.06)' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8, fontSize: 12 }}>
                              <strong>{revPick.mode === 'swap' ? `Pick the photo to put in slot ${revPick.pos + 1}` : `Pick the photo to add after slot ${revPick.pos + 1}`}</strong>
                              <span style={{ color: 'var(--muted)' }}>from this client's photos (their white numbers)</span>
                              <span style={{ color: 'var(--muted)' }}>· or type the <span style={{ color: '#f5a623', fontWeight: 900 }}>orange</span> #</span>
                              {/* Josh 9/20: swap by the import number here too, so a client's
                                  "swap image X with image Y" note is one typed number. */}
                              <input value={revSeqNum} onChange={(ev) => setRevSeqNum(ev.target.value)} placeholder="087"
                                onKeyDown={(ev) => { if (ev.key === 'Enter') { const ph = photoBySeq(revSeqNum); if (ph) { revChoose(ph); setRevSeqNum(''); } else setRevMsg(`No photo #${revSeqNum}`); } }}
                                style={{ width: 60, fontWeight: 900, color: '#f5a623', textAlign: 'center' }} />
                              {(() => { const ph = photoBySeq(revSeqNum); return ph
                                ? <><img src={ph.url} alt="" style={{ width: 44, height: 30, objectFit: 'cover', borderRadius: 4, border: '1px solid var(--line)' }} />
                                    <button type="button" className="btn-primary" style={{ padding: '3px 10px', fontSize: 11.5 }} onClick={() => { revChoose(ph); setRevSeqNum(''); }}>Use #{revSeqNum}</button></>
                                : (revSeqNum ? <span style={{ color: '#f5a623' }}>no photo #{revSeqNum}</span> : null); })()}
                              <span style={{ color: 'var(--muted)' }}>· or</span>
                              <button type="button" className="btn-ghost" style={{ padding: '3px 10px', fontSize: 11.5 }} disabled={revUploading}
                                title="Upload a new photo from your computer into this slot. It is added to the client's photos too."
                                onClick={() => { if (revUploadRef.current) revUploadRef.current.click(); }}>{revUploading ? 'Uploading…' : 'Upload a new photo'}</button>
                              <input ref={revUploadRef} type="file" accept="image/*,.heic,.heif" style={{ display: 'none' }}
                                onChange={(ev) => { const f = ev.target.files && ev.target.files[0]; ev.target.value = ''; if (f) revUpload(m.clientId, f); }} />
                              <button type="button" className="linklike" style={{ marginLeft: 'auto', fontSize: 12 }} onClick={() => setRevPick(null)}>Cancel</button>
                            </div>
                            {projPhotosLoading || projPhotosClientId !== m.clientId
                              ? <p style={{ fontSize: 12, color: 'var(--muted)' }}>Loading this client's photos…</p>
                              : (
                                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(96px, 1fr))', gap: 6, maxHeight: 260, overflowY: 'auto' }}>
                                  {projPhotos.map((p) => (
                                    <div key={`rp:${p.key}`} onClick={() => revChoose(p)} title={p.filename}
                                      style={{ position: 'relative', aspectRatio: '16 / 9', background: '#000', borderRadius: 6, overflow: 'hidden', cursor: 'pointer', border: '1px solid var(--line)' }}>
                                      <img src={p.url} alt="" style={{ width: '100%', height: '100%', objectFit: 'contain' }} />
                                      <span style={{ position: 'absolute', top: 2, left: 2, fontSize: 10, background: 'rgba(0,0,0,.65)', color: '#fff', padding: '0 4px', borderRadius: 4 }}>{p.index}</span>
                                      {p.importSeq != null && <span style={{ position: 'absolute', bottom: 2, left: 2, fontSize: 9, fontWeight: 900, letterSpacing: '.3px', background: '#f5a623', color: '#241700', padding: '0 4px', borderRadius: 4, boxShadow: '0 1px 3px rgba(0,0,0,.5)' }}>{String(p.importSeq).padStart(3, '0')}</span>}
                                    </div>
                                  ))}
                                </div>
                              )}
                          </div>
                        )}
                        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 12, fontSize: 13, flexWrap: 'wrap' }}>
                          {(() => {
                            const keyable = renderIsKeyable(m);
                            return (<>
                              <button type="button" className="btn-primary" disabled={revBusy || revLoading}
                                title={keyable ? 'Low rez, one file on the key colour (no matte, no pair)' : 'Low rez, one file'}
                                onClick={() => renderRevision(false, 'normal')}>Render revision — low rez</button>
                              <button type="button" className="btn-ghost" disabled={revBusy || revLoading}
                                title={keyable ? 'Full rez colour + matte pair → Alpha Merge' : 'Full rez, one file'}
                                onClick={() => renderRevision(true, keyable ? 'alpha' : 'normal')}>full rez</button>
                              <span style={{ color: 'var(--muted)', fontSize: 12 }}>{keyable ? 'keyable → pairs' : 'background included → one file'}</span>
                            </>);
                          })()}
                          <span style={{ color: 'var(--muted)' }}>{revSeq.filter((e) => e.type === 'photo').length} photos</span>
                          {revMsg && <span style={{ color: /could not|cannot|needs/i.test(revMsg) ? '#f5a623' : 'var(--muted)' }}>{revMsg}</span>}
                        </div>
                      </div>
                    )}
                    {adjFor?.id === m.id && (
                      <div style={{ marginTop: 10, padding: '14px 0', borderTop: '1px solid var(--line)' }}>
                        <p style={{ color: 'var(--muted)', fontSize: 13, marginTop: 0 }}>
                          Photos in montage order. For any photo cropped badly, pick which part to show,
                          then re-render. A re-render is a full new render (uses credits).
                        </p>
                        {adjPhotos.length === 0 ? (
                          <p style={{ color: 'var(--muted)' }}>Loading photos…</p>
                        ) : (
                          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 12 }}>
                            {adjPhotos.map((p) => (
                              <div key={p.key}>
                                <div style={{ position: 'relative' }}>
                                  <img
                                    src={p.url}
                                    alt={p.filename}
                                    style={{ width: '100%', aspectRatio: '16/9', objectFit: 'cover', borderRadius: 8, border: adjMap[p.key] ? '2px solid var(--blue)' : '1px solid var(--line)' }}
                                  />
                                  {p.importSeq != null && <span title={`Import #${String(p.importSeq).padStart(3, '0')} — permanent reference number`} style={{ position: 'absolute', bottom: 5, left: 5, fontSize: 10, fontWeight: 900, letterSpacing: '.3px', background: '#f5a623', color: '#241700', padding: '1px 5px', borderRadius: 5, boxShadow: '0 1px 3px rgba(0,0,0,.5)' }}>{String(p.importSeq).padStart(3, '0')}</span>}
                                </div>
                                <div style={{ fontSize: 11, color: 'var(--muted)', margin: '4px 0 2px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                  {p.index}. {p.filename}
                                </div>
                                <select
                                  value={adjMap[p.key] || ''}
                                  onChange={(e) =>
                                    setAdjMap((prev) => {
                                      const next = { ...prev };
                                      if (e.target.value) next[p.key] = e.target.value;
                                      else delete next[p.key];
                                      saveAdjustments(m.id, next);
                                      return next;
                                    })
                                  }
                                  style={{ fontSize: 12, padding: '6px 8px' }}
                                >
                                  <option value="">Center (default)</option>
                                  <option value="top">Show top (keep heads)</option>
                                  <option value="bottom">Show bottom</option>
                                  <option value="left">Show left side</option>
                                  <option value="right">Show right side</option>
                                </select>
                              </div>
                            ))}
                          </div>
                        )}
                        <div className="field-group" style={{ maxWidth: 260 }}>
                          <label htmlFor="adj_speed">Seconds per photo (for this re-render)</label>
                          <select id="adj_speed" value={adjSpeed} onChange={(e) => setAdjSpeed(e.target.value)}>
                            <option value="">Style default</option>
                            {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((s) => (
                              <option key={s} value={s}>{s} second{s > 1 ? 's' : ''}</option>
                            ))}
                          </select>
                        </div>
                        <button className="btn-primary" type="button" disabled={adjBusy || adjPhotos.length === 0} onClick={rerenderAdjusted}>
                          {adjBusy ? 'Starting…' : `Re-render with ${Object.keys(adjMap).length} fix${Object.keys(adjMap).length === 1 ? '' : 'es'}`}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      </div>
    );
  }

  if (!checked) return null;

  if (!session) {
    return (
      <main className="wrap" style={{ maxWidth: 440 }}>
        <div className="logo-header" style={{ marginTop: '8vh' }}>
          <Image src="/logo.png" alt="Main Event Studio" width={240} height={162} priority />
          <p className="eyebrow">Studio Admin</p>
        </div>
        <form className="panel" onSubmit={handleLogin}>
          <h2 className="neon neon-blue">Sign in</h2>
          <label htmlFor="email">Email</label>
          <input id="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
          <label htmlFor="password">Password</label>
          {/* Reveal toggle. The button is type="button" so it never submits the
              form, and it is skipped in the tab order so tabbing still runs
              email -> password -> Sign in. */}
          <div style={{ position: 'relative' }}>
            <input
              id="password"
              type={showPw ? 'text' : 'password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              style={{ paddingRight: 44, width: '100%' }}
            />
            <button
              type="button"
              tabIndex={-1}
              onClick={() => setShowPw((v) => !v)}
              aria-label={showPw ? 'Hide password' : 'Show password'}
              aria-pressed={showPw}
              title={showPw ? 'Hide password' : 'Show password'}
              style={{
                position: 'absolute', top: 0, bottom: 0, right: 6, width: 34,
                display: 'flex', alignItems: 'center', justifyContent: 'center',
                background: 'none', border: 0, padding: 0, cursor: 'pointer',
                color: 'var(--muted, #8b93a7)', lineHeight: 0,
              }}
            >
              {showPw ? (
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 3l18 18" />
                  <path d="M10.6 10.6a2 2 0 002.8 2.8" />
                  <path d="M9.4 5.2A9.8 9.8 0 0112 5c5 0 9 4.5 9 7a12 12 0 01-2.4 3.4M6.2 6.7A12.6 12.6 0 003 12c0 2.5 4 7 9 7a9.6 9.6 0 004.2-1" />
                </svg>
              ) : (
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 12s3.6-7 9-7 9 7 9 7-3.6 7-9 7-9-7-9-7z" />
                  <circle cx="12" cy="12" r="2.6" />
                </svg>
              )}
            </button>
          </div>
          {loginError && <p className="msg-error">{loginError}</p>}
          <button className="btn-primary" disabled={loggingIn}>
            {loggingIn ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
      </main>
    );
  }

  return (
    // Josh 12/2: admin uses the full browser width (other pages keep .wrap's 1040px)
    <main className="wrap" style={{ maxWidth: 'none' }}>
      {cropFor && projPhotosClientId && (
        <CropEditor photo={cropFor} busy={cropBusy}
          onSave={(rect, ratio) => cropPhoto(projPhotosClientId, cropFor, rect, ratio)}
          onClear={() => cropPhoto(projPhotosClientId, cropFor, null, null)}
          onClose={() => setCropFor(null)} />
      )}
      <div className="logo-header">
        <Image src="/logo.png" alt="Main Event Studio" width={220} height={148} priority />
        <p className="eyebrow">Studio Admin</p>
        <button className="btn-ghost" onClick={() => supabase.auth.signOut()}>Sign out</button>
      </div>

      {!openClientId && (
      <section className="panel">
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
        <button type="button" onClick={() => setNewOpen((v) => !v)} aria-expanded={newOpen}
          style={{ background: 'transparent', border: '1px solid var(--red)', borderRadius: 999,
            padding: '6px 16px', color: 'var(--red)', fontWeight: 800, fontSize: 13, letterSpacing: '.09em',
            textTransform: 'uppercase', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 8,
            textShadow: '0 0 8px rgba(255,46,76,.55)' }}>
          <span aria-hidden="true" style={{ fontSize: 11 }}>{newOpen ? '▾' : '▸'}</span> New client
        </button>
        <button type="button" onClick={() => { setSaOpen((v) => !v); setSlOpen(false); setRvOpen(false); setMcOpen(false); }} aria-expanded={saOpen}
          style={{ background: 'transparent', border: '1px solid var(--blue)', borderRadius: 999,
            padding: '6px 16px', color: '#cfe0ff', fontWeight: 800, fontSize: 13, letterSpacing: '.09em',
            textTransform: 'uppercase', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 8,
            textShadow: '0 0 8px rgba(61,123,255,.6)' }}>
          <span aria-hidden="true" style={{ fontSize: 11 }}>{saOpen ? '▾' : '▸'}</span> Site analytics
        </button>
        <button type="button" onClick={() => { setSlOpen((v) => !v); setSaOpen(false); setRvOpen(false); setMcOpen(false); }} aria-expanded={slOpen}
          style={{ background: 'transparent', border: '1px solid var(--blue)', borderRadius: 999,
            padding: '6px 16px', color: '#cfe0ff', fontWeight: 800, fontSize: 13, letterSpacing: '.09em',
            textTransform: 'uppercase', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 8,
            textShadow: '0 0 8px rgba(61,123,255,.6)' }}>
          <span aria-hidden="true" style={{ fontSize: 11 }}>{slOpen ? '▾' : '▸'}</span> Sample links
        </button>
        <button type="button" onClick={() => { setRvOpen((v) => !v); setSaOpen(false); setSlOpen(false); setMcOpen(false); }} aria-expanded={rvOpen}
          style={{ background: 'transparent', border: '1px solid var(--blue)', borderRadius: 999,
            padding: '6px 16px', color: '#cfe0ff', fontWeight: 800, fontSize: 13, letterSpacing: '.09em',
            textTransform: 'uppercase', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 8,
            textShadow: '0 0 8px rgba(61,123,255,.6)' }}>
          <span aria-hidden="true" style={{ fontSize: 11 }}>{rvOpen ? '▾' : '▸'}</span> Reviews
          {rvWaiting > 0 && (
            <span style={{ background: 'var(--red)', color: '#fff', borderRadius: 999, fontSize: 11, padding: '0 7px', letterSpacing: 0, textShadow: 'none' }}>{rvWaiting}</span>
          )}
        </button>
        <button type="button" onClick={() => { setMcOpen((v) => !v); setSaOpen(false); setSlOpen(false); setRvOpen(false); }} aria-expanded={mcOpen}
          style={{ background: 'transparent', border: '1px solid var(--blue)', borderRadius: 999,
            padding: '6px 16px', color: '#cfe0ff', fontWeight: 800, fontSize: 13, letterSpacing: '.09em',
            textTransform: 'uppercase', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 8,
            textShadow: '0 0 8px rgba(61,123,255,.6)' }}>
          <span aria-hidden="true" style={{ fontSize: 11 }}>{mcOpen ? '▾' : '▸'}</span> Media cleanup
          {mcWaiting > 0 && (
            <span style={{ background: 'var(--red)', color: '#fff', borderRadius: 999, fontSize: 11, padding: '0 7px', letterSpacing: 0, textShadow: 'none' }}>{mcWaiting}</span>
          )}
        </button>
        </div>
        {saOpen && <SiteAnalytics api={api} />}
        {slOpen && <SampleLinks api={api} />}
        {rvOpen && <Reviews api={api} onCount={setRvWaiting} />}
        {mcOpen && <MediaCleanup api={api} onCount={setMcWaiting} />}
        {/* The ticket — the one-time username/password and portal link — lives in
            this section, so the fold has to stay OPEN while one is on screen or
            creating a client would hide the credentials it just produced. That is
            also why there is no auto-close after Create. */}
        {(newOpen || ticket) && (<>
        <form onSubmit={handleCreate} style={{ marginTop: 16 }}>
          <div className="grid-2">
            <div>
              <label htmlFor="display_name">Welcome name (shown on portal)</label>
              <input id="display_name" placeholder="The Goldbergs" value={form.display_name} onChange={set('display_name')} required />
            </div>
            <div>
              <label htmlFor="last_name">Last name (password base)</label>
              <input id="last_name" placeholder="Goldberg" value={form.last_name} onChange={set('last_name')} required />
            </div>
            <div>
              <label htmlFor="client_email">Client email (username)</label>
              <input id="client_email" type="email" placeholder="family@example.com" value={form.email} onChange={set('email')} required />
            </div>
            <div>
              <label htmlFor="event_date">Event date</label>
              <input id="event_date" type="date" value={form.event_date} onChange={set('event_date')} required />
            </div>
            <div>
              <label htmlFor="event_type">Event type (optional)</label>
              <input id="event_type" placeholder="Bar Mitzvah, Wedding…" value={form.event_type} onChange={set('event_type')} />
            </div>
            <div>
              <label htmlFor="honoree">Honoree (optional)</label>
              <input id="honoree" placeholder="Jake Goldberg" value={form.honoree || ''} onChange={set('honoree')} />
            </div>
          </div>
          {form.last_name && form.event_date && (
            <p style={{ color: 'var(--muted)', fontSize: 13, marginTop: 12 }}>
              Password will be:{' '}
              <span className="mono" style={{ color: 'var(--text)' }}>
                {form.last_name.toLowerCase().replace(/[^a-z]/g, '')}
                {form.event_date.slice(5, 7)}
                {form.event_date.slice(8, 10)}
              </span>
            </p>
          )}
          {(form.display_name || form.email) && (() => {
            // Josh 11/15: live "How it will read" preview, so the welcome name
            // can be checked before the client is created. Mirrors the portal
            // hub header (app/p/[token]/page.js) and the cut emails (lib/email.js).
            const nm = form.display_name.trim();
            let dt = '';
            if (form.event_date) {
              try { dt = new Date(form.event_date + 'T00:00:00').toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }); } catch { dt = form.event_date; }
            }
            const when = [dt, form.event_type.trim()].filter(Boolean).join(' · ');
            const cap = { fontSize: 11, letterSpacing: '.12em', textTransform: 'uppercase', color: 'var(--muted)', padding: '7px 10px', borderBottom: '1px solid var(--line)' };
            return (
              <div style={{ marginTop: 16 }}>
                <p style={{ fontSize: 11, letterSpacing: '.16em', textTransform: 'uppercase', color: 'var(--muted)', margin: '0 0 8px' }}>How it will read</p>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 14 }}>
                  <div style={{ border: '1px solid var(--line)', borderRadius: 10, overflow: 'hidden' }}>
                    <div style={cap}>Their portal</div>
                    <div style={{ background: 'radial-gradient(ellipse at top, #1b1030, #0a0610)', textAlign: 'center', padding: '16px 10px 18px' }}>
                      <Image src="/logo.png" alt="Main Event Studio" width={120} height={81} style={{ display: 'block', margin: '0 auto' }} />
                      <div className="neon neon-blue" style={{ fontSize: 20, fontWeight: 800, margin: '8px 0 4px' }}>Welcome {nm}</div>
                      {when && <div style={{ fontSize: 12, color: 'var(--muted)' }}>{when}</div>}
                    </div>
                  </div>
                  <div style={{ border: '1px solid var(--line)', borderRadius: 10, overflow: 'hidden' }}>
                    <div style={cap}>Emails we send them</div>
                    <div style={{ background: '#f4f2f7', padding: 12, height: '100%' }}>
                      <div style={{ fontSize: 11.5, color: '#666', marginBottom: 8, wordBreak: 'break-all' }}>
                        To: <b style={{ color: '#333' }}>{nm} &lt;{form.email.trim()}&gt;</b>
                      </div>
                      <div style={{ background: '#fff', borderRadius: 8, padding: '14px 16px' }}>
                        <p style={{ fontSize: 18, fontWeight: 700, color: '#1a1523', margin: '0 0 6px' }}>Hi {nm},</p>
                        <p style={{ fontSize: 13, color: '#555', lineHeight: 1.5, margin: 0 }}>Your cut from Main Event Studio is ready to watch…</p>
                      </div>
                    </div>
                  </div>
                </div>
                {!nm && <p style={{ fontSize: 12.5, color: '#ffb44d', margin: '8px 0 0' }}>⚠ Welcome name is empty — the portal would just say &quot;Welcome&quot;.</p>}
              </div>
            );
          })()}
          {createError && <p className="msg-error">{createError}</p>}
          <button className="btn-primary" disabled={creating}>
            {creating ? 'Creating…' : 'Create client'}
          </button>
        </form>

        {ticket && (
          <dl className="ticket">
            <dt>{ticket.reset ? 'Password reset — new credentials' : 'Client created — credentials'}</dt>
            <dd>
              {ticket.credentials.username} / {ticket.credentials.password}{' '}
              <CopyButton text={`${ticket.credentials.username} / ${ticket.credentials.password}`} />
            </dd>
            {ticket.portal_link && (
              <>
                <dt>Private portal link</dt>
                <dd>
                  {ticket.portal_link} <CopyButton text={ticket.portal_link} label="Copy link" />
                </dd>
              </>
            )}
          </dl>
        )}
        </>)}
      </section>
      )}

      <section className="panel">
        {(() => {
          const fc = openClientId ? clients.find((x) => x.id === openClientId) : null;
          if (!fc) return null;
          const c = fc;
          return (
            <div>
              <button type="button" className="btn-ghost" style={{ marginBottom: 12 }} onClick={() => { setOpenClientId(null); setActiveTool(null); }}>{'←'} Return to client list</button>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, padding: '12px 14px', border: '1px solid var(--blue)', borderRadius: 12, background: 'rgba(47,107,255,0.06)', marginBottom: 14 }}>
                {editing && editing.id === c.id ? (
                  <div style={{ width: '100%' }}>
                    <div className="grid-2">
                      <div>
                        <label htmlFor="ed_display_name">Welcome name (shown on portal)</label>
                        <input id="ed_display_name" value={editing.display_name} onChange={(e) => setEditing({ ...editing, display_name: e.target.value })} />
                      </div>
                      <div>
                        <label htmlFor="ed_last_name">Last name (password base)</label>
                        <input id="ed_last_name" value={editing.last_name} onChange={(e) => setEditing({ ...editing, last_name: e.target.value })} />
                      </div>
                      <div>
                        <label htmlFor="ed_email">Client email (their portal username)</label>
                        <input id="ed_email" type="email" value={editing.email} onChange={(e) => setEditing({ ...editing, email: e.target.value })} />
                      </div>
                      <div>
                        <label htmlFor="ed_event_date">Event date</label>
                        <input id="ed_event_date" type="date" value={editing.event_date} onChange={(e) => setEditing({ ...editing, event_date: e.target.value })} />
                      </div>
                      <div>
                        <label htmlFor="ed_event_type">Event type (optional)</label>
                        <input id="ed_event_type" placeholder="Bar Mitzvah, Wedding…" value={editing.event_type} onChange={(e) => setEditing({ ...editing, event_type: e.target.value })} />
                      </div>
                    </div>
                    <p style={{ color: 'var(--muted)', fontSize: 12, margin: '10px 0 0' }}>
                      The email is what this client signs in with, so correcting it changes their
                      username — resend the portal link if they already have the old one. Their
                      current password keeps working; the last name and date only decide what a
                      future Reset password would generate.
                    </p>
                    {editError && <p className="msg-error">{editError}</p>}
                    <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                      <button type="button" className="btn-primary" disabled={editBusy} onClick={saveClientDetails}>
                        {editBusy ? 'Saving…' : 'Save changes'}
                      </button>
                      <button type="button" className="btn-ghost" disabled={editBusy} onClick={() => { setEditing(null); setEditError(''); }}>
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <h2 className="neon neon-blue" style={{ margin: 0 }}>{c.display_name}</h2>
                    {c.archived && <span className="pill archived">archived</span>}
                    <span style={{ color: 'var(--muted)', fontSize: 13 }}>{c.email}</span>
                    <span style={{ color: 'var(--muted)', fontSize: 13 }}>{c.event_date}{c.event_type ? ` · ${c.event_type}` : ''}</span>
                    <span style={{ flex: 1 }} />
                    <button className="btn-ghost" onClick={() => startEditClient(c)} title="Fix a name, email or date entered at setup">✎ Edit</button>
                    <CopyButton text={`${siteUrl}/p/${c.portal_token}`} label="Copy portal link" />
                    <button className="btn-ghost" onClick={() => resetPassword(c.id)}>Reset password</button>
                    <button className="btn-ghost" onClick={() => toggleArchive(c.id)}>{c.archived ? 'Unarchive' : 'Archive'}</button>
                  </>
                )}
              </div>
              <div className="client-workspace">
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                  <button type="button" className={activeTool === 'montage' ? 'btn-primary' : 'btn-ghost'} onClick={() => chooseTool(c, 'montage')}>Montage Maker</button>
                  <button type="button" className={activeTool === 'cut' ? 'btn-primary' : 'btn-ghost'} onClick={() => chooseTool(c, 'cut')}>Send to client</button>
                  <button type="button" className={activeTool === 'sendfiles' ? 'btn-primary' : 'btn-ghost'} onClick={() => chooseTool(c, 'sendfiles')}>Send files</button>
                  <button type="button" className={activeTool === 'intake' ? 'btn-primary' : 'btn-ghost'} style={tabLoaded(c, 'intake') ? TAB_DONE_STYLE : undefined} onClick={() => chooseTool(c, 'intake')}>Intake form</button>
                  <button type="button" className={activeTool === 'files' ? 'btn-primary' : 'btn-ghost'} style={tabLoaded(c, 'files') ? TAB_DONE_STYLE : undefined} onClick={() => chooseTool(c, 'files')}>Files</button>
                  <button type="button" className={activeTool === 'info' ? 'btn-primary' : 'btn-ghost'} onClick={() => chooseTool(c, 'info')}>Details</button>
                  <button type="button" className={activeTool === 'character' ? 'btn-primary' : 'btn-ghost'} style={tabLoaded(c, 'character') ? TAB_DONE_STYLE : undefined} onClick={() => chooseTool(c, 'character')}>Character builds</button>
                </div>
                {activeTool === 'montage' && renderMontageTool(c)}
                {activeTool === 'cut' && renderCutTool()}
                {activeTool === 'sendfiles' && <SendFiles api={api} client={c} />}
                {activeTool === 'intake' && renderIntakeTool(c)}
                {activeTool === 'files' && renderFilesTool(c)}
                {activeTool === 'info' && <ClientInfoForm client={c} siteUrl={siteUrl} onSaved={loadClients} />}
                {activeTool === 'character' && (
                  <div style={{ padding: '8px 2px' }}>
                    <p style={{ fontSize: 12, color: 'var(--muted)', margin: '0 0 8px' }}>Pick a character, review their shots, choose the program you&rsquo;re exporting for, then export the sheet.</p>
                    <CharacterSheetPicker client={c} onZoom={setLightbox} />
                  </div>
                )}
                {!activeTool && <p style={{ color: 'var(--muted)', fontSize: 13, marginTop: 10 }}>Pick a tool above to get started.</p>}
              </div>
            </div>
          );
        })()}
        {!openClientId && (<>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <h2 className="neon neon-blue" style={{ margin: 0 }}>Clients</h2>
          {clients.length > 0 && (
            <button
              type="button"
              className="btn-ghost"
              title="Download every client's Details sheet as a CSV (opens in Excel/Sheets)"
              onClick={() => exportInfoCsv(clients, siteUrl, new Date().toISOString().slice(0, 10))}
            >
              ⬇ Export details (CSV)
            </button>
          )}
        </div>
        {listError && <p className="msg-error">{listError}</p>}
        {clients.length === 0 && !listError && (
          <p style={{ color: 'var(--muted)' }}>No clients yet. Create the first one above.</p>
        )}
        {clients.length > 0 && (
          <div style={{ overflowX: 'auto' }}>
            <table className="colw" style={{ tableLayout: 'fixed', width: `max(100%, ${COL_KEYS.reduce((n, k) => n + (colW[k] || 0), 0)}px)` }}>
              <thead>
                <tr>
                  {sortHead('name', 'Client')}
                  <th style={thStyle('honoree')}>Honoree{colGrip('honoree')}</th>
                  <th style={thStyle('email')}>Email{colGrip('email')}</th>
                  {sortHead('event', 'Event')}
                  {sortHead('upload', 'Last upload')}
                  <th style={thStyle('files')}>Files{colGrip('files')}</th>
                  <th style={thStyle('notes')}>Notes{colGrip('notes')}</th>
                  <th style={thStyle('actions')}>{colGrip('actions')}</th>
                </tr>
              </thead>
              <tbody>
                {/* ARCHIVED CLIENTS GATHER INTO ONE ROW. They used to sit in the
                    live list carrying a small pill, so a studio with a few years
                    of past events had its working clients scattered among
                    finished ones.
                    ONE list, not two: the archived ones are simply ordered last
                    and skipped while the fold is shut. Splitting the map would
                    mean a second copy of the workspace row — the whole Montage
                    Maker — and two places to keep in step. An archived client is
                    MOVED, not limited; opening one gives the same workspace.
                    Closed on every load — Josh: "reset to closed". */}
                {[...clients.filter((c) => !c.archived).sort(bySort),
                  ...clients.filter((c) => c.archived).sort(bySort)].map((c, ci, arr) => {
                  const isOpen = openClientId === c.id;
                  const firstArchived = c.archived && (ci === 0 || !arr[ci - 1].archived);
                  if (c.archived && !archOpen) {
                    // Still emit the toggle at the boundary, or a shut fold would
                    // have nothing to open it with.
                    return firstArchived ? archivedToggleRow(arr) : null;
                  }
                  return (
                    <FragmentRow key={c.id}>
                      {firstArchived && archivedToggleRow(arr)}
                      <tr className={isOpen ? 'row-open' : undefined}>
                        <td style={c.archived ? { background: 'rgba(255,46,76,0.02)' } : undefined}>
                          <button
                            type="button"
                            className="name-pill"
                            onClick={() => openClient(c)}
                            aria-expanded={isOpen}
                            style={{
                              ...(c.archived ? { opacity: 0.8 } : {}),
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 6,
                              padding: '4px 12px',
                              borderRadius: 999,
                              border: '1px solid var(--line)',
                              background: isOpen ? 'var(--blue, #2563eb)' : 'transparent',
                              color: isOpen ? '#fff' : 'var(--text)',
                              fontWeight: 600,
                              cursor: 'pointer',
                            }}
                          >
                            <span aria-hidden="true" style={{ fontSize: 11 }}>{isOpen ? '▾' : '▸'}</span>
                            {c.display_name}
                          </button>{' '}
                          {c.archived && <span className="pill archived">archived</span>}
                        </td>
                        <td style={{ verticalAlign: 'top' }} onClick={(e) => e.stopPropagation()}>
                          <input
                            value={honDraft[c.id] ?? (c.admin_info?.honoree_names || '')}
                            placeholder="Add honoree…"
                            onChange={(e) => setHonDraft((d) => ({ ...d, [c.id]: e.target.value }))}
                            onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                            onBlur={(e) => { const v = e.target.value; setHonDraft((d) => { const n = { ...d }; delete n[c.id]; return n; }); saveClientHonoree(c, v); }}
                            style={{ width: '100%', boxSizing: 'border-box', font: 'inherit', fontSize: 12.5, padding: '5px 7px' }}
                          />
                          <div style={{ fontSize: 10.5, height: 12, color: (honSaved[c.id] || '').startsWith('Not') ? '#f5a623' : '#22c55e' }}>{honSaved[c.id] || ''}</div>
                        </td>
                        <td className="mono" title={c.email}>{c.email}</td>
                        <td>
                          {c.event_date}
                          {c.event_type ? ` · ${c.event_type}` : ''}
                        </td>
                        <td style={{ whiteSpace: 'nowrap' }}>{fmtDate(c.last_upload_at)}</td>
                        <td>{c.upload_count ?? 0}</td>
                        <td className="notes-cell" style={{ verticalAlign: 'top' }} onClick={(e) => e.stopPropagation()}>
                          <textarea
                            value={noteDraft[c.id] ?? (c.admin_info?.notes || '')}
                            placeholder="Add a note…"
                            rows={1}
                            onChange={(e) => setNoteDraft((d) => ({ ...d, [c.id]: e.target.value }))}
                            onBlur={(e) => { const v = e.target.value; setNoteDraft((d) => { const n = { ...d }; delete n[c.id]; return n; }); saveClientNote(c, v); }}
                            onInput={(e) => { e.target.style.height = 'auto'; e.target.style.height = `${Math.min(220, e.target.scrollHeight)}px`; }}
                            style={{ width: '100%', boxSizing: 'border-box', minHeight: 32, resize: 'vertical', font: 'inherit', fontSize: 12.5, lineHeight: 1.4, padding: '5px 7px' }}
                          />
                          <div style={{ fontSize: 10.5, height: 12, color: (noteSaved[c.id] || '').startsWith('Not') ? '#f5a623' : '#22c55e' }}>{noteSaved[c.id] || ''}</div>
                        </td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          <button className="btn-ghost" onClick={() => startEditClient(c)} title="Fix a name, email or date entered at setup">✎ Edit</button>{' '}
                          <button className="btn-ghost" onClick={() => resetPassword(c.id)}>Reset password</button>{' '}
                          <button className="btn-ghost" onClick={() => toggleArchive(c.id)}>
                            {c.archived ? 'Unarchive' : 'Archive'}
                          </button>{' '}
                          {(() => {
                            // ★ Request Review (Josh 11/17): gold = not asked yet,
                            // grey = asked (click to remind), green = reviewed.
                            const open = reqFor === c.id;
                            const asked = c.review_reminded_at || c.review_asked_at;
                            const done = !!c.reviewed_at;
                            const color = done ? '#37d99a' : asked ? 'var(--muted)' : '#ffc93d';
                            const label = done
                              ? `${'★'.repeat(c.review_stars || 5)} Reviewed`
                              : asked
                                ? `★ Requested ${new Date(asked).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`
                                : '★ Request Review';
                            return (
                              <button type="button" className="btn-ghost" aria-expanded={open}
                                style={{ borderColor: color, color, ...(open ? { background: 'rgba(255,201,61,.08)' } : {}) }}
                                onClick={() => setReqFor(open ? null : c.id)}>{label}</button>
                            );
                          })()}
                        </td>
                      </tr>

                      {reqFor === c.id && (
                        <tr>
                          <td colSpan={8} style={{ padding: '6px 8px 16px' }}>
                            <ReviewRequest client={c} api={api} onDone={loadClients} onClose={() => setReqFor(null)} />
                          </td>
                        </tr>
                      )}

                      {isOpen && (
                        <tr className="row-workspace">
                          <td colSpan={8} style={{ background: 'rgba(127,127,127,0.06)', padding: '18px 16px' }}>
                            <div className="client-workspace">
                              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                                <button
                                  type="button"
                                  className={activeTool === 'montage' ? 'btn-primary' : 'btn-ghost'}
                                  onClick={() => chooseTool(c, 'montage')}
                                >
                                  Montage Maker
                                </button>
                                <button
                                  type="button"
                                  className={activeTool === 'cut' ? 'btn-primary' : 'btn-ghost'}
                                  onClick={() => chooseTool(c, 'cut')}
                                >
                                  Send to client
                                </button>
                                <button
                                  type="button"
                                  className={activeTool === 'sendfiles' ? 'btn-primary' : 'btn-ghost'}
                                  onClick={() => chooseTool(c, 'sendfiles')}
                                >
                                  Send files
                                </button>
                                <button
                                  type="button"
                                  className={activeTool === 'intake' ? 'btn-primary' : 'btn-ghost'}
                                  style={tabLoaded(c, 'intake') ? TAB_DONE_STYLE : undefined}
                                  onClick={() => chooseTool(c, 'intake')}
                                >
                                  Intake form
                                </button>
                                <button
                                  type="button"
                                  className={activeTool === 'files' ? 'btn-primary' : 'btn-ghost'}
                                  style={tabLoaded(c, 'files') ? TAB_DONE_STYLE : undefined}
                                  onClick={() => chooseTool(c, 'files')}
                                >
                                  Files
                                </button>
                                <button
                                  type="button"
                                  className={activeTool === 'info' ? 'btn-primary' : 'btn-ghost'}
                                  onClick={() => chooseTool(c, 'info')}
                                >
                                  Details
                                </button>
                                <button
                                  type="button"
                                  className={activeTool === 'character' ? 'btn-primary' : 'btn-ghost'}
                                  style={tabLoaded(c, 'character') ? TAB_DONE_STYLE : undefined}
                                  onClick={() => chooseTool(c, 'character')}
                                >
                                  Character builds
                                </button>
                                <span style={{ flex: 1 }} />
                                <CopyButton text={`${siteUrl}/p/${c.portal_token}`} label="Copy portal link" />
                              </div>

                              {activeTool === 'montage' && renderMontageTool(c)}
                              {activeTool === 'cut' && renderCutTool()}
                              {activeTool === 'sendfiles' && <SendFiles api={api} client={c} />}
                              {activeTool === 'intake' && renderIntakeTool(c)}
                              {activeTool === 'files' && renderFilesTool(c)}
                              {activeTool === 'info' && <ClientInfoForm client={c} siteUrl={siteUrl} onSaved={loadClients} />}
                              {activeTool === 'character' && (
                                <div style={{ padding: '8px 2px' }}>
                                  <p style={{ fontSize: 12, color: 'var(--muted)', margin: '0 0 8px' }}>Pick a character, review their shots, choose the program you&rsquo;re exporting for, then export the sheet.</p>
                                  <CharacterSheetPicker client={c} onZoom={setLightbox} />
                                </div>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </FragmentRow>
                  );
                })}

              </tbody>
            </table>
          </div>
        )}
        </>)}
      </section>

      {lightbox && (
        <div
          onClick={() => setLightbox(null)}
          style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(0,0,0,0.88)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, cursor: 'zoom-out' }}>
          <button type="button" onClick={() => setLightbox(null)}
            style={{ position: 'absolute', top: 16, right: 20, width: 40, height: 40, borderRadius: 20, border: '1px solid rgba(255,255,255,0.4)',
              background: 'rgba(0,0,0,0.5)', color: '#fff', fontSize: 22, lineHeight: 1, cursor: 'pointer' }} title="Close (Esc)">×</button>
          {lightbox.type === 'video' && lightbox.err ? (
            /* The browser could not decode it (HEVC / ProRes .mov from some phones).
               Say so instead of leaving a black box, and offer the file. */
            <div onClick={(e) => e.stopPropagation()} style={{ width: 'min(92vw, 640px)', padding: '36px 24px', borderRadius: 8, background: '#000',
              display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10, cursor: 'default', textAlign: 'center' }}>
              <div style={{ color: '#f5a623', fontWeight: 800 }}>Can&apos;t play this format in the browser</div>
              <div style={{ color: '#9fb3c8', fontSize: 12 }}>{lightbox.filename}{lightbox.contentType ? ` \u00b7 ${lightbox.contentType}` : ''}</div>
              <a href={lightbox.downloadUrl || lightbox.url} download={lightbox.filename}
                style={{ background: '#00b140', color: '#04180b', fontWeight: 700, padding: '6px 14px', borderRadius: 6, textDecoration: 'none', fontSize: 13 }}>
                {'\u2913 Download to view'}</a>
            </div>
          ) : lightbox.type === 'video' ? (
            <video src={lightbox.url} controls autoPlay onClick={(e) => e.stopPropagation()}
              onError={() => setLightbox((l) => (l ? { ...l, err: true } : l))}
              style={{ maxWidth: '92vw', maxHeight: '88vh', borderRadius: 8, background: '#000' }} />
          ) : (
            <img src={lightbox.url} alt={lightbox.filename} onClick={(e) => e.stopPropagation()}
              style={{ maxWidth: '92vw', maxHeight: '88vh', objectFit: 'contain', borderRadius: 8, cursor: 'default' }} />
          )}
          <div style={{ position: 'absolute', bottom: 16, left: '50%', transform: 'translateX(-50%)', color: '#fff',
            fontSize: 13, background: 'rgba(0,0,0,0.5)', padding: '5px 12px', borderRadius: 20, maxWidth: '80vw',
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{lightbox.filename}</div>
        </div>
      )}
    </main>
  );
}

// Groups a client's summary row with its (optional) expanded workspace row
// without adding DOM around them — <tbody> only allows <tr> children.
function FragmentRow({ children }) {
  return <>{children}</>;
}
