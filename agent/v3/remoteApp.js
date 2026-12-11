// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/remoteApp.js — the installable Sammy phone app, and how a phone proves it is YOUR phone.
//
// Pairing (instead of a long-lived secret in a URL):
//   1. On the laptop you press "Pair a phone" → a one-time code (8 characters, valid 5 minutes, single use).
//   2. The phone enters it (or opens the link/QR that carries it) → the bridge issues THAT PHONE its own credential: a random
//      256-bit secret stored on the laptop only as a SHA-256 hash, and set on the phone as an HttpOnly, Secure, SameSite=Strict
//      cookie. It never appears in a URL, a log or the page's JavaScript.
//   3. Each paired phone is listed in Sammy on the laptop and can be revoked individually. Turning phone access off ends all
//      sessions' access immediately (the listener goes away); revoking a phone makes its credential useless.
//
// The app itself is a PWA (manifest + service worker + PNG icons): on Android, Chrome offers "Install"; on iPhone, Share →
// "Add to Home Screen". Those files are public by design (a browser fetches the manifest without credentials) and contain
// nothing private; everything that does anything sits behind the paired-device check.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import * as ACC from './phoneAccount.js';

// ── paired devices (persisted; secrets only as hashes) ───────────────────────
const storeFile = () => process.env.SAMMY_REMOTE_STATE || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Sammy', 'remote-devices.json');
const MAX_DEVICES = 8;
let cache = null, cacheStamp = -1, cacheFile = '';

// The always-on launcher and Sammy's phone bridge are TWO processes sharing this one file. A phone signed in by the launcher must be
// seen by the bridge at once, so the file is re-read whenever it changed on disk (a cheap stat), never trusted from memory alone.
const stampOf = (f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
function load() {
  const f = storeFile(), st = stampOf(f);
  if (cache && cacheFile === f && st === cacheStamp) return cache;
  try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); cache = { devices: Array.isArray(j.devices) ? j.devices : [] }; } catch { cache = { devices: [] }; }
  cacheFile = f; cacheStamp = st;
  return cache;
}
function save() {
  const f = storeFile(); fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = f + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(load(), null, 1), { mode: 0o600 }); fs.renameSync(tmp, f);   // atomic: never a half-written file
  cacheFile = f; cacheStamp = stampOf(f);
}
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const resetDeviceCache = () => { cache = null; cacheStamp = -1; };

export function listDevices() {
  return load().devices.map((d) => ({ id: d.id, name: d.name, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt || null }));
}
export function revokeDevice(id) {
  const c = load(); const n = c.devices.length; c.devices = c.devices.filter((d) => d.id !== String(id)); if (c.devices.length !== n) save();
  return c.devices.length !== n;
}
export function revokeAll() { const c = load(); const n = c.devices.length; c.devices = []; save(); return n; }

/** Create a credential for a newly paired phone. Returns the cookie value to hand to that phone (shown once). */
export function addDevice(name) {
  const c = load();
  if (c.devices.length >= MAX_DEVICES) throw new Error(`Up to ${MAX_DEVICES} phones can be paired. Remove one first.`);
  const id = crypto.randomBytes(8).toString('hex'), secret = crypto.randomBytes(32).toString('base64url');
  c.devices.push({ id, name: String(name || 'Phone').replace(/[^\w .'-]/g, '').slice(0, 40) || 'Phone', hash: sha(secret), createdAt: new Date().toISOString(), lastSeenAt: null });
  save();
  return { id, cookie: `${id}.${secret}` };
}

/** The paired device a cookie value belongs to, or null. Constant-time compare; lastSeen is updated at most once a minute. */
export function verifyDevice(cookieValue) {
  const m = String(cookieValue || '').match(/^([0-9a-f]{16})\.([A-Za-z0-9_-]{40,50})$/); if (!m) return null;
  const d = load().devices.find((x) => x.id === m[1]); if (!d) return null;
  const a = Buffer.from(sha(m[2])), b = Buffer.from(d.hash);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const now = Date.now(); if (now - (Date.parse(d.lastSeenAt || 0) || 0) > 60_000) { d.lastSeenAt = new Date(now).toISOString(); try { save(); } catch { /* disk full: still authorised */ } }
  return { id: d.id, name: d.name };
}
export function cookieFromHeader(header) {
  const m = String(header || '').match(/(?:^|;\s*)sammy_dev=([^;]+)/); return m ? m[1] : '';
}
export const deviceCookieHeader = (value, secure) => `sammy_dev=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000${secure ? '; Secure' : ''}`;

// ── email + password login (shared by the always-on launcher and the Sammy bridge) ─────────────────────────────
/** What the login screen may know BEFORE signing in: whether an account exists and a masked hint. Nothing else. */
export const authInfo = () => ({ ok: true, account: ACC.hasAccount(), hint: ACC.maskedEmail() });
export function handleLogin(req, res, { secure = false, note = () => {} } = {}) {
  res.set('Cache-Control', 'no-store');
  const r = ACC.verifyLogin(req.body?.email, req.body?.password);
  if (!r.ok) {
    note(r.locked ? 'sign-in locked after too many wrong tries' : 'wrong email or password');
    return res.status(r.locked ? 429 : 401).json({ ok: false, error: r.locked ? `Too many wrong tries. Try again in ${Math.max(1, Math.ceil(r.locked / 60))} minute(s).` : 'Wrong email or password.' });
  }
  try {
    const d = addDevice(req.body?.name);
    res.append('Set-Cookie', deviceCookieHeader(d.cookie, secure));
    note('signed in a phone'); return res.json({ ok: true });
  } catch (e) { return res.status(400).json({ ok: false, error: String(e?.message || e) }); }
}

// ── one-time pairing codes (memory only: a restart cancels any open code) ─────
const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';           // no 0/O/1/I/L to misread
const codes = new Map();                                    // code → { exp }
let wrongGuesses = [];                                      // timestamps of failed attempts, all addresses together
export function newPairingCode(ttlMs = 5 * 60_000) {
  let c = ''; const r = crypto.randomBytes(8); for (let i = 0; i < 8; i++) c += ALPHA[r[i] % ALPHA.length];
  codes.set(c, { exp: Date.now() + ttlMs });
  for (const [k, v] of codes) if (v.exp < Date.now()) codes.delete(k);
  return { code: c, display: `${c.slice(0, 4)}-${c.slice(4)}`, expiresAt: new Date(Date.now() + ttlMs).toISOString() };
}
/** true when the code was valid (and is now spent). 30 wrong guesses in 10 minutes cancel every open code. */
export function consumePairingCode(input) {
  const c = String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const now = Date.now(); wrongGuesses = wrongGuesses.filter((t) => now - t < 600_000);
  const hit = codes.get(c);
  if (hit && hit.exp > now) { codes.delete(c); return true; }
  wrongGuesses.push(now); if (wrongGuesses.length >= 30) codes.clear();
  return false;
}
export const openPairingCodes = () => { const n = Date.now(); return [...codes.values()].filter((v) => v.exp > n).length; };
export const clearPairingCodes = () => { codes.clear(); wrongGuesses = []; };

// ── PNG icons, drawn in code (no image files, no dependencies) ───────────────
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (buf) => { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, 'ascii'), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); };
const iconCache = new Map();
/** The Sammy orb on a dark tile. maskable = full-bleed square with the orb inside the safe zone. */
export function makeIconPng(size, maskable = false) {
  const key = `${size}:${maskable}`; if (iconCache.has(key)) return iconCache.get(key);
  const w = size, cx = w / 2, R = w * (maskable ? 0.27 : 0.32), ringR = R * 1.38, ringW = Math.max(1.5, w * 0.014), corner = w * 0.22;
  const raw = Buffer.alloc((w * 4 + 1) * w);
  for (let y = 0; y < w; y++) {
    raw[y * (w * 4 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const o = y * (w * 4 + 1) + 1 + x * 4; let r = 7, g = 8, b = 10, a = 255;
      if (!maskable) { const dx = Math.max(corner - x - 0.5, x + 0.5 - (w - corner), 0), dy = Math.max(corner - y - 0.5, y + 0.5 - (w - corner), 0); const d = Math.hypot(dx, dy); a = Math.max(0, Math.min(1, corner - d + 0.5)) * 255; }
      const px = x + 0.5 - cx, py = y + 0.5 - cx, dist = Math.hypot(px, py);
      const orb = Math.max(0, Math.min(1, R - dist + 0.5));
      if (orb > 0) { const t = Math.max(0, Math.min(1, (px + py) / (2 * R) * 0.5 + 0.5)); const hl = Math.max(0, 1 - Math.hypot(px + R * 0.35, py + R * 0.4) / (R * 0.9)) * 0.28;
        const orbR = 58 + (25 - 58) * t + 255 * hl, orbG = 160 + (88 - 160) * t + 255 * hl, orbB = 255 + (201 - 255) * t; r = r + (orbR - r) * orb; g = g + (orbG - g) * orb; b = b + (Math.min(255, orbB) - b) * orb; }
      const ring = Math.max(0, Math.min(1, ringW / 2 - Math.abs(dist - ringR) + 0.5));
      if (ring > 0 && Math.floor(((Math.atan2(py, px) + Math.PI) / (2 * Math.PI)) * 28) % 2 === 0) { r = r + (58 - r) * ring * 0.9; g = g + (160 - g) * ring * 0.9; b = b + (255 - b) * ring * 0.9; }
      raw[o] = Math.min(255, r); raw[o + 1] = Math.min(255, g); raw[o + 2] = Math.min(255, b); raw[o + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(w, 4); ihdr[8] = 8; ihdr[9] = 6;
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
  iconCache.set(key, png); return png;
}

export const MANIFEST = {
  id: '/app', name: 'Sammy', short_name: 'Sammy', description: 'Your laptop, from your phone.',
  start_url: '/app', scope: '/', display: 'standalone', orientation: 'any', background_color: '#07080a', theme_color: '#07080a',
  icons: [
    { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
};

// A tiny service worker: keeps the app shell and shows a clear "your laptop is not reachable" page instead of a browser error.
// It never caches anything that carries data (screen frames, files, chat) — only /app and /offline.
export const SW_JS = `var V='sammy-app-v1';
self.addEventListener('install',function(e){e.waitUntil(caches.open(V).then(function(c){return c.addAll(['/offline'])}));self.skipWaiting()});
self.addEventListener('activate',function(e){e.waitUntil(caches.keys().then(function(ks){return Promise.all(ks.filter(function(k){return k!==V}).map(function(k){return caches.delete(k)}))}).then(function(){return self.clients.claim()}))});
self.addEventListener('fetch',function(e){var r=e.request;if(r.mode!=='navigate')return;
  e.respondWith(fetch(r).then(function(res){if(res.status>=500)return caches.match('/offline');return res}).catch(function(){return caches.match('/offline')}))});`;

const BASE_CSS = `:root{--bg:#07080a;--sur:rgba(255,255,255,.07);--line:rgba(255,255,255,.13);--ink:#eef2f7;--ink2:#9aa7b8;--ac:#3aa0ff;--bad:#f0776a;--ok:#5fd08a}
*{box-sizing:border-box}html,body{margin:0;height:100%;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;overscroll-behavior:none;-webkit-tap-highlight-color:transparent}`;

export const OFFLINE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sammy</title><style>${BASE_CSS}
body{display:grid;place-items:center;text-align:center;padding:24px}.c{max-width:340px}h1{font-size:20px;margin:0 0 8px}p{color:var(--ink2);margin:8px 0}button{margin-top:14px;background:linear-gradient(150deg,#3aa0ff,#1958c9);color:#051428;border:0;border-radius:12px;padding:12px 22px;font:inherit;font-weight:650}</style></head>
<body><div class="c"><h1>Can't reach your laptop</h1><p>It may be off, asleep, offline, or Sammy's phone access was switched off or restarted. A restart gives it a new address, so you may need to pair again from the laptop.</p><button onclick="location.href='/app'">Try again</button></div></body></html>`;

// ── The app shell (agent/v3/phone/): pairing screen, then the remote. Assembled once into ONE page, so no new public routes. ──
const part = (name) => fs.readFileSync(new URL('./phone/' + name, import.meta.url), 'utf8');
export const PHONE_ACTIONS = JSON.parse(part('actions.json'));
export const APP_HTML = part('app.html')
  .replace('/*CSS*/', () => part('app.css'))
  .replace('/*JS*/', () => part('app.js').replace('/*ACTIONS*/[]', () => JSON.stringify(PHONE_ACTIONS)));
