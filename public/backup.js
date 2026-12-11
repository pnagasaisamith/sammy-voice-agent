// ─────────────────────────────────────────────────────────────────────────────
// backup.js — encrypted cloud backup + email recovery for the Sammy companion.
//
// Your data lives LOCALLY. This encrypts it in the browser (AES-GCM, Web Crypto)
// and stores only the ENCRYPTED blob in your own Supabase row (Row-Level Security:
// only you can read it). Lose your laptop → install Sammy on a new one → sign in
// with the same Google account → it downloads, decrypts, and restores everything.
//
// Seamless by default (key tied to your account). Optional recovery PIN makes it
// true zero-knowledge — not even Supabase can read it, but you must remember the PIN.
// ─────────────────────────────────────────────────────────────────────────────
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const cfg = window.SAMMY_CONFIG || {};
const ready = !!(cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY);
const sb = ready ? createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY) : null;
const PEPPER = 'sammy-companion-v1'; // app constant mixed into key derivation

let user = null;
let session = null;
let onChange = () => {};
let onAutoRestore = () => {};

// ── crypto helpers ──
const te = new TextEncoder(), td = new TextDecoder();
const b64e = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const b64d = (str) => Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
async function deriveKey(uid, pin) {
  const base = await crypto.subtle.importKey('raw', te.encode(`${uid}|${pin || ''}|${PEPPER}`), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: te.encode(`sammy|${uid}`), iterations: 150000, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function encryptObj(obj, key) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, te.encode(JSON.stringify(obj)));
  return `${b64e(iv)}.${b64e(ct)}`;
}
async function decryptStr(str, key) {
  const [ivb, ctb] = String(str).split('.');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64d(ivb) }, key, b64d(ctb));
  return JSON.parse(td.decode(pt));
}

// ── state ──
function state() { return { ready, signedIn: !!user, email: user?.email || null }; }

// onAutoRestoreCb(result) — Auth completion (Founder Vision rebuild,
// 2026-07-17): fires after a real, automatic post-sign-in restore, so the
// UI can tell the user honestly what just happened ("restored from your
// last backup") instead of it happening silently.
async function init(cb, onAutoRestoreCb) {
  onChange = cb || (() => {});
  onAutoRestore = onAutoRestoreCb || (() => {});
  if (!sb) { onChange(state()); return; }
  try {
    const { data } = await sb.auth.getSession();
    user = data?.session?.user || null;
    session = data?.session || null;
    sb.auth.onAuthStateChange(async (event, s) => {
      const wasSignedIn = !!user;
      user = s?.user || null;
      session = s || null;
      onChange(state());
      // Auto-restore on first sign-in (Auth completion, 2026-07-17): only on
      // a REAL sign-in action (event === 'SIGNED_IN'), never on the
      // page-load session restore ('INITIAL_SESSION') — a returning user
      // with an already-live session must not have restore silently re-run
      // on every reload, only right after they actually authenticate.
      if (event === 'SIGNED_IN' && user && !wasSignedIn) {
        try {
          const last = await lastBackup();
          if (last) {
            const r = await restoreNow();
            onAutoRestore({ ...r, auto: true });
          }
        } catch (e) { /* auto-restore is best-effort — never block sign-in on a restore failure */ }
      }
    });
  } catch { /* offline */ }
  onChange(state());
}

// provider: 'google' | 'github' — both are the same OAuth flow; which
// providers actually work depends on what's enabled in the Supabase
// project's Auth settings (a dashboard toggle, not something this code can
// turn on remotely).
async function signIn(provider = 'google') {
  if (!ready) { alert("Cloud backup isn't configured yet (SUPABASE_ANON_KEY missing in config.js)."); return; }
  await sb.auth.signInWithOAuth({ provider, options: { redirectTo: window.location.origin } });
}
// Email magic-link (Auth completion, 2026-07-17): no password — Supabase
// emails a one-time sign-in link. Requires the "Email" provider to be
// enabled in the Supabase project (on by default for a new project).
async function signInWithEmail(email) {
  if (!ready) { alert("Cloud backup isn't configured yet (SUPABASE_ANON_KEY missing in config.js)."); return; }
  const clean = String(email || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) { alert('Enter a valid email address.'); return; }
  const { error } = await sb.auth.signInWithOtp({ email: clean, options: { emailRedirectTo: window.location.origin } });
  if (error) throw new Error(error.message);
  return { sent: true, email: clean };
}
async function signOut() { if (sb) await sb.auth.signOut(); user = null; session = null; onChange(state()); }

// Used by app.js's api() helper so every /api call carries proof of identity
// once signed in — without this, req.ctx on the server can never resolve to
// authMode 'authenticated' (server.js verifySession() needs a real bearer
// token), and the whole "your Sammy follows you" identity layer (installation
// claim/link, devices list) stays unreachable even though the user IS signed
// in. Supabase refreshes the access_token under the hood; onAuthStateChange
// above keeps `session` current, so this always returns the live one.
function getAccessToken() { return session?.access_token || null; }

// ── backup / restore ──
async function backupNow(pin) {
  if (!user) throw new Error('not signed in');
  const data = await (await fetch('/api/backup/export')).json();
  const key = await deriveKey(user.id, pin);
  const blob = await encryptObj(data, key);
  const { error } = await sb.from('sammy_backups').upsert({ user_id: user.id, blob, updated_at: new Date().toISOString() });
  if (error) throw new Error(error.message);
  return { at: new Date().toISOString(), bytes: blob.length };
}
async function restoreNow(pin) {
  if (!user) throw new Error('not signed in');
  const { data, error } = await sb.from('sammy_backups').select('blob,updated_at').eq('user_id', user.id).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data?.blob) return { restored: false, reason: 'no backup found for this account' };
  const key = await deriveKey(user.id, pin);
  let payload;
  try { payload = await decryptStr(data.blob, key); }
  catch { throw new Error('decrypt failed — if you set a recovery PIN, enter it.'); }
  const r = await (await fetch('/api/backup/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ files: payload.files }) })).json();
  return { restored: true, written: r.written, at: data.updated_at };
}
async function lastBackup() {
  if (!user) return null;
  const { data } = await sb.from('sammy_backups').select('updated_at').eq('user_id', user.id).maybeSingle();
  return data?.updated_at || null;
}

window.SammyBackup = { init, signIn, signInWithEmail, signOut, backupNow, restoreNow, lastBackup, state, getAccessToken };
