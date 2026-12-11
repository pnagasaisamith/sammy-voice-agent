// ═════════════════════════════════════════════════════════════════════════════
// agent/v3/remote.js — PHONE ACCESS OVER YOUR OWN NETWORK.
//
// ── WHY THIS IS A SEPARATE LISTENER, AND WHY IT IS OFF BY DEFAULT ───────────
//
// server.js binds to 127.0.0.1 on purpose. That decision is documented there
// and it is correct: this process drives real PowerShell, injects keystrokes
// and touches the filesystem, so anything that can reach it can drive the
// machine. A previous audit found the server bound to :: (all interfaces) with
// auth off, which exposed desktop control to the whole LAN and, over Tailscale,
// potentially further. We are not undoing that.
//
// So phone access is a SECOND, deliberately-started listener with three
// properties the main server does not have to compromise for:
//
//   1. OFF until a human turns it on, in the UI, on this machine.
//   2. A random 32-byte token is required on EVERY request. No token, no
//      answer — including for the HTML page itself, so the surface is not
//      browsable by anyone who merely finds the port.
//   3. A DELIBERATELY SMALL surface. It exposes running a mission and reading
//      status. It does NOT proxy /api/action, /api/keys, the connector OAuth
//      routes or anything else on the main server. Widening it is a decision
//      someone has to make on purpose, not a side effect of adding a route.
//
// The honest boundary, stated in the UI too: anyone on your Wi-Fi holding the
// token can drive Sammy. That is the deal, and it is why this turns off.
// ═════════════════════════════════════════════════════════════════════════════

import express from 'express';
import os from 'os';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { runMission, cancelMission } from './mission.js';
import { resolveActor } from './identity.js';
import { WebSocketServer } from 'ws';
import * as DH from './desktopHelper.js';
import * as TUN from './tunnel.js';
import * as APP from './remoteApp.js';
import * as BAN from './screenShareBanner.js';

const PORT = Number(process.env.SAMMY_REMOTE_PORT || 8790);
export const LAUNCHER_PORT = Number(process.env.SAMMY_LAUNCHER_PORT || 8796);
export async function launcherUp() {
  try { return (await fetch(`http://127.0.0.1:${LAUNCHER_PORT}/launcher/ping`, { signal: AbortSignal.timeout(1200) })).ok; } catch { return false; }
}

let server = null;
let token = null;
let connections = 0;
let startedAt = null;
// What the user switched on, on this machine. Both default OFF and both reset when phone access is turned off.
//   anywhere : listen on the Tailscale address ONLY (your own private tailnet), so the phone can reach this PC from
//              any network. Never 0.0.0.0, so the home LAN and the open internet cannot see the port at all.
//   desktop  : serve the live screen, mouse/keyboard input and file browsing/download, not just "run a mission".
//   tunnel   : reach it from anywhere through a Cloudflare quick tunnel (no VPN). The listener stays on 127.0.0.1; phones are
//              authorised by a paired-device credential (remoteApp.js), never by a token in the address.
let opts = { anywhere: false, tunnel: false, provider: null, desktop: false };   // provider: 'funnel' (permanent address) | 'cloudflare' (new address each start)
let tunnelUrl = null;
let tunnelReal = false;                              // a real https tunnel (not the loopback test mode)

// ── "keep it on" across Sammy restarts: saved ONLY when the user ticks it, and only for no-expiry sessions ──
const stateRoot = () => path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Sammy');
const settingsFile = () => process.env.SAMMY_REMOTE_SETTINGS || path.join(stateRoot(), 'remote-settings.json');
function saveSettings(s) { try { const f = settingsFile(); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(s), { mode: 0o600 }); } catch { /* unwritable: it just will not come back by itself */ } }
function clearSettings() { try { fs.rmSync(settingsFile(), { force: true }); } catch { /* none */ } }
export function savedRemoteSettings() { try { const s = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); return s && s.keepOn ? s : null; } catch { return null; } }
/** Called once when Sammy starts: brings phone access back ONLY if the user asked for that. */
export async function restoreRemote() {
  const s = savedRemoteSettings(); if (!s || server) return null;
  const r = await enableRemote({ tunnel: s.provider, desktop: Boolean(s.desktop), hours: 0, keepOn: true });
  console.log(r.ok ? `  ⚠ Sammy phone access restored from your saved settings: reachable from the PUBLIC internet via ${s.provider === 'funnel' ? 'Tailscale Funnel' : 'a Cloudflare tunnel'} (paired phones only)${s.desktop ? '; screen sharing + control is ENABLED' : ''}. Turn it off in Settings → Use Sammy from your phone.` : `  · Could not restore phone access: ${r.explain || r.error}`);
  return r;
}

// ── "Your screen is being shared" (Phase 33) ─────────────────────────────────────────────────────────────────────────────────
// "Sharing" = a phone is actually receiving frames right now: an open stream/socket, or a frame served in the last few seconds
// (so polling /desktop/frame.jpg counts too). While true, a native always-on-top bar on this PC says so and has a Stop button.
// Frames live in memory only for the moment they are sent: nothing is written to disk (the helper encodes into a MemoryStream).
// Limits so a phone can never overload this PC (a ~400 MB-free laptop): a frame-rate ceiling, a width ceiling, at most 2 live viewers
// (each viewer is a screen capture + JPEG encode), and the screen switch turns itself OFF after a quiet spell with nobody watching.
// Env overrides exist for tests only.
const envN = (k, d, lo, hi) => { const n = Number(process.env[k]); return Number.isFinite(n) && n > 0 ? Math.max(lo, Math.min(hi, n)) : d; };
export const SHARE_LIMITS = ({
  maxFps: envN('SAMMY_SHARE_MAX_FPS', 12, 1, 20), maxWidth: 1920, maxViewers: 2,
  idleMs: envN('SAMMY_SHARE_IDLE_MS', 15 * 60_000, 500, 24 * 3_600_000),
});
let lastFrameAt = 0, lastViewer = null, bannerTimer = null, shareIdleSince = Date.now();
// True only when the screen switched ITSELF off for being idle: a paired phone may wake it. A Stop pressed on this PC may not be undone from outside.
let restingFromIdle = false;
// Set by server.js once it is listening; phone commands are handed to it.
let localServer = null;
export const useLocalServer = (url) => { localServer = url || null; };
const mjpegRes = new Set();
const sharingNow = () => activeStreams > 0 || Date.now() - lastFrameAt < 3500;
const markFrame = (viewer) => { lastFrameAt = Date.now(); if (viewer) lastViewer = viewer; };
function watchBanner() {
  clearInterval(bannerTimer);
  bannerTimer = setInterval(() => {
    const watching = Boolean(server && opts.desktop && sharingNow());
    if (watching || !opts.desktop) shareIdleSince = Date.now();
    else if (server && Date.now() - shareIdleSince > SHARE_LIMITS.idleMs) { stopSharing(`nobody watched for ${Math.round(SHARE_LIMITS.idleMs / 60000) || '<1'} min`, { idle: true }); return; }   // auto-off after inactivity
    const on = watching;
    if (on && !BAN.isShown()) BAN.show({ who: lastViewer || 'your phone', onStop: () => stopSharing('Stop clicked on this PC') });
    else if (!on && BAN.isShown()) BAN.hide();
  }, 700);
  shareIdleSince = Date.now();
  bannerTimer.unref?.();
}
/**
 * One-click stop from this PC: ends every live view NOW and turns the screen/control/files switch off for the rest of this
 * session (a phone that tries to reconnect is refused). Phone access itself, and any saved settings, are left as they were —
 * to share the screen again the user ticks "see and control this screen" and turns phone access on again.
 */
export function stopSharing(why = 'stopped on this PC', { idle = false } = {}) {
  if (!server) return { ok: true, already: true, ...remoteStatus() };
  const was = opts.desktop;
  restingFromIdle = idle && was;
  opts = { ...opts, desktop: false };
  for (const w of wsClients) { try { w.terminate(); } catch { /* gone */ } } wsClients.clear();
  for (const r of mjpegRes) { try { r.destroy(); } catch { /* gone */ } } mjpegRes.clear();
  activeStreams = 0; lastFrameAt = 0;
  try { DH.stop(); } catch { /* helper already gone */ }
  BAN.hide();
  if (was) { note('this PC', `screen sharing ${why}`); console.log(`  · Sammy screen sharing OFF (${why})`); }
  return { ok: true, stopped: was, ...remoteStatus() };
}
let bindHostNow = null;
let expiresAt = null;
let expireTimer = null;
let lastActivityAt = null;
let activeStreams = 0;
const recent = [];                                  // last ~40 notable events: { at, ip, what }
const failures = new Map();                         // ip -> { n, first, until }
const noteSeen = new Map();
function note(ip, what) {
  const k = `${ip}|${what}`, now = Date.now();
  if (now - (noteSeen.get(k) || 0) < 30_000) return;                   // one line per kind per 30 s, not one per frame
  noteSeen.set(k, now); recent.push({ at: new Date(now).toISOString(), ip, what }); if (recent.length > 40) recent.shift();
}

/**
 * The address a phone on the same Wi-Fi should dial.
 *
 * "First non-internal IPv4" is the obvious implementation and it is wrong here.
 * On this machine it returned 100.64.0.10 — the TAILSCALE interface. That
 * address is in 100.64.0.0/10 (CGNAT), and advertising it would have pointed
 * the QR code at a tailnet rather than the local network: a much wider blast
 * radius for a control surface, and not even reachable for a phone on the
 * house Wi-Fi. A previous audit flagged exactly this interface when the main
 * server was accidentally bound to all interfaces.
 *
 * So ordinary private LAN ranges are preferred, most-likely-Wi-Fi first, and
 * CGNAT/link-local are used only if there is genuinely nothing else.
 */
export function lanAddress() {
  const candidates = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family !== 'IPv4' || ni.internal) continue;
      candidates.push({ name, address: ni.address, rank: rankAddress(ni.address) });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => a.rank - b.rank);
  return candidates[0].rank >= 90 ? null : candidates[0].address;
}

function rankAddress(ip) {
  if (/^192\.168\./.test(ip)) return 0;                       // home Wi-Fi / LAN
  if (/^10\./.test(ip)) return 1;                             // private
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2;        // private
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return 90;  // CGNAT (Tailscale) — refuse
  if (/^169\.254\./.test(ip)) return 95;                      // link-local — useless
  return 50;                                                  // something else routable
}

/**
 * This machine's Tailscale address, or null when Tailscale is not up.
 * Deliberately STRICT: only an interface actually named "Tailscale"/"tailscale0" counts. Any other 100.64.0.0/10 address
 * (for example a mobile carrier's CGNAT) is NOT a private tailnet, and a control surface must never be bound to it.
 */
export function tailscaleAddress(ifaces = os.networkInterfaces()) {
  for (const [name, list] of Object.entries(ifaces)) {
    if (!/tailscale/i.test(name)) continue;
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal && /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ni.address)) return ni.address;
    }
  }
  return null;
}

// ── Files the phone may browse/download ─────────────────────────────────────
// Only the user's own library folders (plus any listed in SAMMY_REMOTE_FILE_ROOTS, ';'-separated), resolved through
// realpath so "../" and symlinks that leave a root are refused, and never keys, env files or password stores.
const DENY = /(^|[\\/])(\.env(\..*)?|id_(rsa|ed25519|ecdsa)(\.pub)?|[^\\/]*\.(kdbx|pem|pfx|p12|key|ppk)|\.ssh|\.aws|\.npmrc|login data|cookies)$/i;
export function fileRoots() {
  const h = os.homedir();
  const base = ['Downloads', 'Documents', 'Desktop', 'Pictures', 'Videos', 'Music'].map((d) => path.join(h, d));
  const extra = String(process.env.SAMMY_REMOTE_FILE_ROOTS || '').split(';').map((s) => s.trim()).filter(Boolean);
  return [...base, ...extra].filter((p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } });
}
/** The real path of `p` if it is inside an allowed root and not a secret, else null. */
export function resolveAllowed(p, roots = fileRoots()) {
  try {
    const real = fs.realpathSync(path.resolve(String(p || '')));
    if (DENY.test(real)) return null;
    for (const r of roots) {
      let rr; try { rr = fs.realpathSync(r); } catch { continue; }
      const rel = path.relative(rr, real);
      if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return real;
    }
  } catch { /* not found / unreadable */ }
  return null;
}

/** Length-safe, timing-safe token comparison. */
function tokenOk(given) {
  if (!token || typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  if (a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(a, b); } catch { return false; }
}

export function remoteStatus() {
  const host = server ? bindHostNow : (lanAddress() || null);
  const ts = tailscaleAddress();
  return {
    enabled: Boolean(server),
    host,
    port: PORT,
    connections,
    startedAt,
    anywhere: Boolean(server && opts.anywhere),
    tunnelMode: Boolean(server && opts.tunnel),
    provider: server ? opts.provider : null,
    keepOn: Boolean(savedRemoteSettings()),
    tunnel: { programInstalled: Boolean(TUN.cloudflaredPath()), ...TUN.tunnelStatus() },
    funnel: { tailscaleInstalled: Boolean(TUN.tailscalePath()), ...TUN.funnelStatus() },
    appUrl: server && opts.tunnel && tunnelUrl ? `${tunnelUrl}/app` : null,
    pairBase: server ? (opts.tunnel ? tunnelUrl : `http://${host}:${PORT}`) : null,
    devices: server ? APP.listDevices() : [],
    // Who can reach this, in plain words — the UI shows it prominently whenever access is on.
    exposure: !server ? null : opts.tunnel ? 'public' : opts.anywhere ? 'tailnet' : 'lan',
    exposureText: !server ? null
      : opts.tunnel ? `PUBLIC INTERNET: reachable from anywhere via ${opts.provider === 'funnel' ? 'Tailscale Funnel' : 'a Cloudflare tunnel'}. Only paired phones get in, but the address itself is public.`
        : opts.anywhere ? 'Private: only devices on your Tailscale network (never your Wi-Fi, never the public internet).'
          : 'Local network only: devices on your Wi-Fi/LAN. Not reachable from the internet.',
    desktop: Boolean(server && opts.desktop),
    sharing: { idleOffMinutes: Math.round(SHARE_LIMITS.idleMs / 60000), maxFps: SHARE_LIMITS.maxFps, active: Boolean(server && opts.desktop && sharingNow()), viewer: server && opts.desktop && sharingNow() ? lastViewer : null },
    expiresAt,
    lastActivityAt,
    streaming: Boolean(server && opts.desktop && sharingNow()),
    tailscale: { available: Boolean(ts), address: ts },
    recent: server ? recent.slice(-15) : [],
    // In tunnel mode there is deliberately NO token URL: phones are paired with a one-time code instead.
    url: server && host && token && !opts.tunnel ? `http://${host}:${PORT}/?t=${token}` : null,
    desktopUrl: server && opts.desktop && host && token && !opts.tunnel ? `http://${host}:${PORT}/desktop?t=${token}` : null,
  };
}

// ══ Live screen + input over ONE WebSocket (/desktop/ws) ═══════════════════════════════════════════════════════════════════
// Why not the old MJPEG stream + one HTTP request per touch: an HTTP stream lets frames pile up in the network buffers, so on a
// slower link the picture falls further and further behind; and each touch waited for the reply to the previous one. Here:
//   • FLOW CONTROL: a frame is sent only after the phone has confirmed (drawn) the previous one, and the frame sent is always the
//     freshest capture, so the delay stays near one round trip instead of growing.
//   • Touch/keyboard events travel the same open socket (no new request, no waiting for a reply); consecutive pointer moves are
//     merged so a fast swipe never builds a backlog.
//   • The picture quality adapts to the measured round trip.
// Gate: the "desktop" switch AND a PAIRED phone's credential, in EVERY mode (LAN, Tailscale and tunnel alike). The session
// token alone never opens the screen. The browser's Origin must match the address it connected to.
let wss = null;
const wsClients = new Set();
const isLoop = (a) => /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(String(a || ''));
function wsAuthOk(req) {
  if (!opts.desktop || !server) return false;
  const origin = req.headers.origin;
  if (origin) {
    let oh; try { oh = new URL(origin).host; } catch { return false; }
    const hosts = [req.headers.host]; if (isLoop(req.socket?.remoteAddress) && req.headers['x-forwarded-host']) hosts.push(req.headers['x-forwarded-host']);
    if (!hosts.includes(oh)) return false;                      // a page on another site cannot open this socket
  }
  return Boolean(APP.verifyDevice(APP.cookieFromHeader(req.headers.cookie)));
}
function attachWs(srv) {
  wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false });
  srv.on('upgrade', (req, socket, head) => {
    let ok = false; try { ok = new URL(req.url, 'http://x').pathname === '/desktop/ws' && wsAuthOk(req); } catch { ok = false; }
    if (ok && wsClients.size >= SHARE_LIMITS.maxViewers) { socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }   // protect this PC's memory/CPU
    if (!ok) { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => wsSession(ws, req));
  });
}
function wsSession(ws, req) {
  const cookie = req.headers.cookie;
  wsClients.add(ws); activeStreams += 1; markFrame(APP.verifyDevice(APP.cookieFromHeader(cookie))?.name || null); note(req.socket?.remoteAddress, 'is watching the screen');
  let alive = true; ws.on('pong', () => { alive = true; });
  const base = { w: 1280, q: 74, auto: true }; const so = { width: 1280, quality: 74 };
  let seq = 0, acked = true, sentAt = 0, ackWake = null, closed = false, slow = 0, fast = 0, msgs = { at: 0, n: 0 };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitAck = () => (acked ? Promise.resolve() : new Promise((r) => { ackWake = r; setTimeout(r, 2500); }));   // 2.5 s: a lost ack must not freeze the picture
  const cfg = (m) => {
    const w = Math.max(320, Math.min(SHARE_LIMITS.maxWidth, Number(m.w) || 1280)), q = Math.max(30, Math.min(92, Number(m.q) || 74));
    base.w = w; base.q = q; base.auto = m.auto === 1 || m.auto === true; so.width = w; so.quality = q;
  };
  // pointer moves are merged; everything else keeps its order
  let queue = [], busy = false;
  const runQueue = async () => {
    if (busy) return; busy = true;
    while (queue.length) {
      let ev = queue.shift();
      if (ev.t === 'move' || ev.t === 'rmove') {
        while (queue.length && queue[0].t === ev.t) { const n = queue.shift(); ev = ev.t === 'move' ? n : { t: 'rmove', x: Math.max(-1, Math.min(1, ev.x + n.x)), y: Math.max(-1, Math.min(1, ev.y + n.y)) }; }
      }
      try { await DH.input(ev); } catch (e) { try { ws.send(JSON.stringify({ t: 'err', error: String(e?.message || e) })); } catch { /* gone */ } }
    }
    busy = false;
  };
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    const now = Date.now(); if (now - msgs.at > 1000) msgs = { at: now, n: 0 };
    if (++msgs.n > 600) { try { ws.close(1008, 'too fast'); } catch { /* */ } return; }
    let m; try { m = JSON.parse(data.toString()); } catch { return; }
    lastActivityAt = new Date().toISOString(); alive = true;
    if (m.t === 'ack') {
      const rtt = Date.now() - sentAt; acked = true; ackWake?.();
      if (base.auto) {                                           // adapt to what this phone's connection can actually carry
        if (rtt > 450) { fast = 0; if (++slow >= 2) { so.width = Math.max(640, Math.round(so.width * 0.75)); so.quality = Math.max(45, so.quality - 8); slow = 0; } }
        else if (rtt < 150) { slow = 0; if (++fast >= 30) { so.width = Math.min(base.w, Math.round(so.width * 1.25)); so.quality = Math.min(base.q, so.quality + 6); fast = 0; } }
      }
    } else if (m.t === 'cfg') cfg(m);
    else if (m.t === 'ping') { try { ws.send(JSON.stringify({ t: 'pong', c: m.c })); } catch { /* gone */ } }
    else { queue.push(m); if (queue.length > 300) queue.splice(0, queue.length - 300); runQueue(); }
  });
  ws.on('close', () => { closed = true; wsClients.delete(ws); activeStreams = Math.max(0, activeStreams - 1); ackWake?.(); });
  ws.on('error', () => {});
  // a revoked phone, or access switched off, must lose the live view within seconds
  // A phone that vanished (left Wi-Fi, locked, killed the browser) never sends a close: no pong/message for a full interval =
  // terminate, so capture stops within seconds instead of waiting for TCP to give up.
  const guard = setInterval(() => {
    if (!server || !opts.desktop || !APP.verifyDevice(APP.cookieFromHeader(cookie))) { try { ws.close(4401, 'signed out'); } catch { /* */ } try { ws.terminate(); } catch { /* */ } return; }
    if (!alive) { try { ws.terminate(); } catch { /* */ } return; }
    alive = false; try { ws.ping(); } catch { /* */ }
  }, 5000); guard.unref?.();
  ws.on('close', () => clearInterval(guard));

  (async () => {
    let next = DH.frame(so); let lastSend = 0;
    while (!closed && ws.readyState === 1) {
      let f; try { f = await next; } catch { await sleep(500); next = DH.frame(so); continue; }
      const w0 = Date.now(); await waitAck(); if (closed) break;
      if (Date.now() - w0 > 70) { try { f = await DH.frame(so); } catch { /* keep the older one */ } }      // we waited: send a FRESH picture, not a stale one
      const gap = 1000 / SHARE_LIMITS.maxFps - (Date.now() - lastSend); if (gap > 0) await sleep(gap);        // frame-rate ceiling
      const hdr = Buffer.alloc(20);
      hdr.writeUInt32BE(0x534d4631, 0); hdr.writeUInt32BE(++seq >>> 0, 4); hdr.writeUInt16BE(f.width, 8); hdr.writeUInt16BE(f.height, 10);
      hdr.writeUInt16BE(Math.round(Math.max(0, Math.min(1, f.cursor.x)) * 65535), 12); hdr.writeUInt16BE(Math.round(Math.max(0, Math.min(1, f.cursor.y)) * 65535), 14);
      acked = false; sentAt = Date.now(); lastSend = sentAt;
      if (!opts.desktop) break;
      try { ws.send(Buffer.concat([hdr, f.jpeg]), { binary: true }); markFrame(); } catch { break; }
      next = DH.frame(so);                                                                                   // capture the next picture while this one is travelling
    }
  })().catch(() => {});
}

/** A one-time code (and a link carrying it) to pair ONE phone. Only while a tunnel session is on. */
export function createPairing(minutes = 5) {
  if (!server) return { ok: false, error: 'access_off', explain: 'Turn on phone access first.' };
  if (opts.tunnel && !tunnelUrl) return { ok: false, error: 'tunnel_off', explain: 'The tunnel address is not ready yet.' };
  const base = opts.tunnel ? tunnelUrl : `http://${bindHostNow}:${PORT}`;     // LAN / Tailscale: the phone pairs over the private address
  const c = APP.newPairingCode(Math.max(1, Math.min(30, Number(minutes) || 5)) * 60_000);
  return { ok: true, code: c.code, display: c.display, expiresAt: c.expiresAt, link: `${base}/app?pair=${c.code}`, appUrl: `${base}/app` };
}
export function revokePhone(id) { return { ok: APP.revokeDevice(id) }; }

/**
 * Turn phone access on.
 *   anywhere  listen on the Tailscale address only (needs Tailscale running on this PC and on the phone)
 *   desktop   also serve the live screen, input and files (needs `desktop: true` on purpose)
 *   hours     auto-off after this long (default 8, max 24) — a forgotten link stops working by itself
 *   bindHost  (code/tests only; never taken from the HTTP route) bind this exact address
 */
export async function enableRemote({ anywhere = false, tunnel = false, desktop = false, hours = 8, bindHost = null, skipTunnel = false, keepOn = false } = {}) {
  // tunnel: true | 'cloudflare' → Cloudflare quick tunnel; 'funnel' → Tailscale Funnel (permanent address)
  const provider = tunnel === 'funnel' ? 'funnel' : tunnel ? 'cloudflare' : null;
  if (anywhere && provider) return { ok: false, error: 'choose_one', explain: 'Pick one way to reach this PC from outside, not two.' };
  const want = { anywhere: Boolean(anywhere), tunnel: Boolean(provider), provider, desktop: Boolean(desktop) };
  if (server) {
    if (opts.anywhere === want.anywhere && opts.provider === want.provider && opts.desktop === want.desktop) return { ok: true, already: true, ...remoteStatus() };
    disableRemote({ keepSaved: true });                        // a different scope is a new decision: new listener, new token
  }
  let host = bindHost;
  if (want.tunnel) {
    // The listener never leaves this PC: the tunnel program connects to 127.0.0.1 and carries traffic out. (skipTunnel is for tests.)
    if (!skipTunnel && provider === 'cloudflare' && !TUN.cloudflaredPath()) return { ok: false, error: 'needs_tunnel_program', needsDownload: true, explain: 'The tunnel program (cloudflared, from Cloudflare) is not installed yet. Download it from Sammy\'s phone settings first.' };
    if (!skipTunnel && provider === 'funnel' && !TUN.tailscalePath()) return { ok: false, error: 'needs_tailscale', explain: 'Tailscale is not installed on this PC.' };
    host = '127.0.0.1';
  }
  if (!host && want.anywhere) {
    host = tailscaleAddress();
    if (!host) return { ok: false, error: 'no_tailscale', explain: 'Reach-from-anywhere uses Tailscale, and it is not running on this PC. Open Tailscale, sign in, then try again. (Also install Tailscale on your phone and sign in to the same account.)' };
  }
  if (!host) host = lanAddress();
  if (!host) {
    return { ok: false, error: 'no_network', explain: 'This machine has no local network address, so a phone has nothing to connect to.' };
  }
  if (want.desktop && !DH.supported()) return { ok: false, error: 'windows_only', explain: 'Remote screen and control is only available on Windows.' };

  opts = want; bindHostNow = host; restingFromIdle = false;
  token = crypto.randomBytes(24).toString('base64url');
  connections = 0; lastActivityAt = null; recent.length = 0; failures.clear(); noteSeen.clear();
  clearTimeout(expireTimer); expireTimer = null; expiresAt = null;
  // hours = 0 means "until I turn it off" and is accepted ONLY for the tunnel, where each phone is individually paired and revocable.
  if (!(want.tunnel && Number(hours) === 0)) {
    const ttl = Math.max(1, Math.min(24, Number(hours) || 8)) * 3_600_000;
    expiresAt = new Date(Date.now() + ttl).toISOString();
    expireTimer = setTimeout(() => { console.log('  · Sammy phone access expired — turning it off'); disableRemote(); }, ttl); expireTimer.unref?.();
  }

  const app = express();
  // 24mb ceiling covers a phone photo or a document as base64 (~33% overhead
  // on the wire) without pulling in a multipart dependency — the zero-cost
  // rule holds, and Express rejects anything larger with a real 413 rather
  // than truncating a file into corruption.
  app.use(express.json({ limit: '24mb' }));

  // In tunnel mode every request arrives from cloudflared on 127.0.0.1, so the real caller is in CF-Connecting-IP (set by
  // Cloudflare's edge). Using it means one attacker's lockout can never lock the owner out.
  const clientIp = (req) => (opts.tunnel && (req.get('cf-connecting-ip') || (opts.provider === 'funnel' && String(req.get('x-forwarded-for') || '').split(',')[0].trim()))) || req.socket?.remoteAddress || '?';
  // A real tunnel is always https end to end from the phone's point of view, whatever header the relay did or did not add.
  const isHttps = (req) => tunnelReal || req.get('x-forwarded-proto') === 'https' || req.secure;

  // ── The installable app and pairing. PUBLIC on purpose (a browser fetches the manifest without credentials) and they
  // carry nothing private: the shell, icons, a service worker, an "offline" page, and POST /pair, which needs a live one-time code.
  app.get('/app', (_req, res) => res.set('Cache-Control', 'no-store').type('html').send(APP.APP_HTML));
  app.get('/manifest.webmanifest', (_req, res) => res.type('application/manifest+json').send(JSON.stringify(APP.MANIFEST)));
  app.get('/sw.js', (_req, res) => res.set({ 'Service-Worker-Allowed': '/', 'Cache-Control': 'no-cache' }).type('application/javascript').send(APP.SW_JS));
  app.get('/offline', (_req, res) => res.type('html').send(APP.OFFLINE_HTML));
  app.get('/icon-192.png', (_req, res) => res.set('Cache-Control', 'public, max-age=86400').type('image/png').send(APP.makeIconPng(192)));
  app.get('/icon-512.png', (_req, res) => res.set('Cache-Control', 'public, max-age=86400').type('image/png').send(APP.makeIconPng(512)));
  app.get('/icon-maskable-512.png', (_req, res) => res.set('Cache-Control', 'public, max-age=86400').type('image/png').send(APP.makeIconPng(512, true)));
  app.get('/app/auth-info', (_req, res) => res.set('Cache-Control', 'no-store').json(opts.tunnel ? APP.authInfo() : { ok: true, account: false, hint: '' }));   // email sign-in exists only over the tunnel
  app.post('/login', (req, res) => {                 // email + password set on this laptop (phoneAccount.js)
    if (!opts.tunnel) return res.status(404).type('text/plain').send('not found');
    APP.handleLogin(req, res, { secure: isHttps(req), note: (w) => note(clientIp(req), w) });
  });
  const pairFails = new Map();                       // ip -> { n, first }
  app.post('/pair', (req, res) => {                  // works in every mode: the one-time code is made on this PC (Settings → Pair a phone)
    res.set('Cache-Control', 'no-store');
    const ip = clientIp(req), pf = pairFails.get(ip), now = Date.now();
    if (pf && now - pf.first < 600_000 && pf.n >= 8) return res.status(429).json({ ok: false, error: 'Too many wrong codes. Wait a few minutes and try again.' });
    if (!APP.consumePairingCode(req.body?.code)) {
      const fresh = pf && now - pf.first < 600_000; pairFails.set(ip, { n: (fresh ? pf.n : 0) + 1, first: fresh ? pf.first : now });
      note(ip, 'wrong pairing code'); return res.status(401).json({ ok: false, error: 'That code is wrong or has expired. Make a new one on the laptop.' });
    }
    pairFails.delete(ip);
    try {
      const d = APP.addDevice(req.body?.name);
      res.append('Set-Cookie', `sammy_dev=${d.cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000${isHttps(req) ? '; Secure' : ''}`);
      note(ip, `paired a phone (${APP.listDevices().find((x) => x.id === d.id)?.name || 'Phone'})`);
      res.json({ ok: true });
    } catch (e) { res.status(400).json({ ok: false, error: String(e?.message || e) }); }
  });

  // ── The gate. Every route below is behind it, including the page. ────────
  app.use((req, res, next) => {
    const ip = clientIp(req);
    const f = failures.get(ip);
    const given = req.query.t || req.get('x-sammy-token') || '';
    const dev = APP.verifyDevice(APP.cookieFromHeader(req.headers.cookie));
    // A phone that is already paired is never locked out by other people's wrong guesses (behind some relays every caller
    // shares one address, so a lockout there would otherwise let a stranger shut the owner out).
    if (!dev && f && f.until > Date.now()) return res.status(429).type('text/plain').send('too many attempts');
    // Tunnel mode accepts ONLY a paired phone's credential; the LAN/Tailscale modes accept the session token OR a paired phone.
    // (The live screen, input and files need a paired phone in every mode: see needDesktop.)
    if (dev) req.device = dev;
    if (!(dev || (!opts.tunnel && tokenOk(String(given))))) {
      // 20 wrong tokens in a minute from one address locks that address out for five minutes.
      const fresh = f && Date.now() - f.first < 60_000;
      const n = (fresh ? f.n : 0) + 1;
      failures.set(ip, { n, first: fresh ? f.first : Date.now(), until: n >= 20 ? Date.now() + 300_000 : 0 });
      if (n === 1 || n === 20) note(ip, n >= 20 ? 'locked out after repeated wrong tokens' : 'wrong token');
      // Deliberately terse: no hint about what a valid token looks like, and
      // no mention of Sammy, so a stray port scan learns nothing.
      return res.status(401).type('text/plain').send('unauthorized');
    }
    failures.delete(ip);
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
    connections += 1; lastActivityAt = new Date().toISOString();
    next();
  });

  app.get('/', (_req, res) => res.type('html').send(MOBILE_HTML));

  // Who am I? (the app shell calls this: 401 → show the pairing screen)
  app.get('/app/me', (req, res) => res.json({ ok: true, name: req.device?.name || null, id: req.device?.id || null, desktop: opts.desktop, canWake: !opts.desktop && restingFromIdle && Boolean(req.device), expiresAt }));
  app.post('/app/unpair', (req, res) => {
    if (req.device) APP.revokeDevice(req.device.id);
    res.append('Set-Cookie', 'sammy_dev=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
    res.json({ ok: true });
  });

  app.post('/desktop/wake', (req, res) => {
    if (!req.device) return res.status(403).json({ ok: false, error: 'Only a paired phone can wake the screen.' });
    if (!opts.desktop && !restingFromIdle) return res.status(403).json({ ok: false, error: 'Screen control was switched off on the laptop.' });
    if (!opts.desktop) { opts = { ...opts, desktop: true }; restingFromIdle = false; watchBanner(); note(clientIp(req), 'woke the screen'); }
    res.json({ ok: true, desktop: true });
  });

  // The laptop's installed apps, so the phone can offer each one as a button. Paired phones only; names only.
  app.get('/apps', async (req, res) => {
    if (!req.device) return res.status(403).json({ ok: false, error: 'pair_required' });
    try {
      const { startApps } = await import('../actionEngine.js');
      const names = (await startApps() || []).map((a) => a.name).filter((n) => n && n.length <= 40 && !/uninstall|readme|release notes|documentation|\bhelp\b|website|license|setup/i.test(n));
      res.json({ ok: true, apps: [...new Set(names)].sort((a, b) => a.localeCompare(b)).slice(0, 300) });
    } catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  app.get('/status', async (_req, res) => {
    const { isOpen } = await import('./browser.js');
    const { structuredAvailable } = await import('./llm.js');
    res.json({ ok: true, browser: await isOpen(), model: structuredAvailable(), host, port: PORT, desktop: opts.desktop, expiresAt });
  });

  // ══ Remote screen, control and files — only when the user switched "desktop" on, on this PC ══
  // Same token gate as everything else (it sits above), plus this switch. Everything the phone sends is validated again in
  // desktopHelper.js; the PowerShell helper only ever sees fixed commands with numbers and base64.
  const needDesktop = (req, res, next) => (!opts.desktop
    ? res.status(403).json({ ok: false, error: 'desktop_control_off', explain: 'Remote screen and control is off. Turn it on in Sammy on the laptop (Settings → Phone access).' })
    : !req.device
      ? res.status(403).json({ ok: false, error: 'pair_required', explain: 'The screen is only shown to a paired phone. On the laptop press "Pair a phone" in Sammy\'s settings, then open the link or type the code on this phone.' })
      : next());
  const clampN = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
  const sizeOpts = (q) => ({ width: clampN(q.w, 320, SHARE_LIMITS.maxWidth, 1280), quality: clampN(q.q, 30, 92, 72) });
  const fail = (res, e, code = 500) => res.status(code).json({ ok: false, error: String(e?.message || e) });
  let inputWindow = { at: 0, n: 0 };

  app.get('/desktop', needDesktop, (req, res) => { note(req.socket?.remoteAddress, 'opened the remote screen'); res.type('html').send(DESKTOP_HTML); });
  app.get('/desktop/info', needDesktop, async (_req, res) => { try { res.json({ ok: true, ...(await DH.info()) }); } catch (e) { fail(res, e); } });
  app.get('/desktop/frame.jpg', needDesktop, async (req, res) => {
    try { const f = await DH.frame(sizeOpts(req.query)); markFrame(req.device?.name || null); res.set({ 'Content-Type': 'image/jpeg', 'X-Cursor': `${f.cursor.x},${f.cursor.y}` }).end(f.jpeg); } catch (e) { fail(res, e); }
  });
  // MJPEG: one <img src="/desktop/stream"> is a live screen on any phone browser, no player or library needed.
  app.get('/desktop/stream', needDesktop, async (req, res) => {
    note(req.socket?.remoteAddress, 'is watching the screen');
    res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=sammyframe', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive' });
    let open = true; mjpegRes.add(res); res.on('close', () => { open = false; mjpegRes.delete(res); });
    const gap = 1000 / clampN(req.query.fps, 1, SHARE_LIMITS.maxFps, Math.min(10, SHARE_LIMITS.maxFps)); const base = sizeOpts(req.query); const so = { ...base };
    // Auto quality (?auto=1): if the phone's connection cannot drain frames as fast as they are made, step the size and
    // quality down; when it keeps up, creep back up to the chosen preset. This is what keeps it usable on a weak mobile link.
    const auto = req.query.auto === '1'; let slow = 0, fast = 0;
    activeStreams += 1; markFrame(req.device?.name || null);
    try {
      // Pipelined: the NEXT capture starts before this frame is written, so capturing and sending overlap instead of taking
      // turns. At most one frame is ever in flight, and a slow phone (drain wait) still slows the stream rather than queueing.
      let next = DH.frame(so);
      while (open && server && opts.desktop) {
        const t0 = Date.now(); lastActivityAt = new Date().toISOString();
        const f = await next; if (!open) break;
        next = DH.frame(so); next.catch(() => {});
        res.write(`--sammyframe\r\nContent-Type: image/jpeg\r\nContent-Length: ${f.jpeg.length}\r\n\r\n`); res.write(f.jpeg); res.write('\r\n');
        markFrame();
        // A phone that vanished never drains: give up after 8 s instead of waiting forever (which would keep capturing and keep the
        // "screen is shared" bar up).
        const w0 = Date.now(); if (res.writableNeedDrain) { await new Promise((r) => { const t = setTimeout(() => { open = false; r(); }, 8000); res.once('drain', () => { clearTimeout(t); r(); }); }); if (!open) break; } const waited = Date.now() - w0;
        if (auto) {
          if (waited > 180) { fast = 0; if (++slow >= 2) { so.width = Math.max(640, Math.round(so.width * 0.75)); so.quality = Math.max(45, so.quality - 8); slow = 0; } }
          else if (waited < 25) { slow = 0; if (++fast >= 25) { so.width = Math.min(base.width, Math.round(so.width * 1.25)); so.quality = Math.min(base.quality, so.quality + 6); fast = 0; } }
        }
        await new Promise((r) => setTimeout(r, Math.max(0, gap - (Date.now() - t0))));
      }
    } catch { /* helper stopped or client gone */ } finally { activeStreams = Math.max(0, activeStreams - 1); try { res.end(); } catch { /* closed */ } }
  });
  app.post('/desktop/input', needDesktop, async (req, res) => {
    const now = Date.now(); if (now - inputWindow.at > 1000) inputWindow = { at: now, n: 0 };
    if (++inputWindow.n > 150) return res.status(429).json({ ok: false, error: 'too many inputs per second' });
    try { await DH.input(req.body || {}); res.json({ ok: true }); } catch (e) { fail(res, e, 400); }
  });
  app.get('/files', needDesktop, (req, res) => {
    const roots = fileRoots(); const dir = String(req.query.dir || '');
    if (!dir) return res.json({ ok: true, dir: '', parent: null, entries: roots.map((r) => ({ name: path.basename(r) || r, path: r, dir: true })) });
    const real = resolveAllowed(dir, roots); if (!real) return fail(res, 'that folder is not available', 403);
    try {
      const entries = fs.readdirSync(real, { withFileTypes: true }).filter((e) => !DENY.test(e.name)).slice(0, 600).map((e) => {
        const p = path.join(real, e.name); let size = null, mtime = null;
        try { const s = fs.statSync(p); size = s.isFile() ? s.size : null; mtime = s.mtimeMs; } catch { /* unreadable entry */ }
        return { name: e.name, path: p, dir: e.isDirectory(), size, mtime };
      }).sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name));
      const up = path.dirname(real); const isRoot = roots.some((r) => { try { return fs.realpathSync(r) === real; } catch { return false; } });
      res.json({ ok: true, dir: real, parent: isRoot ? '' : (resolveAllowed(up, roots) || ''), entries });
    } catch (e) { fail(res, e); }
  });
  app.get('/download', needDesktop, (req, res) => {
    const real = resolveAllowed(req.query.path); if (!real) return fail(res, 'that file is not available', 403);
    let st; try { st = fs.statSync(real); } catch (e) { return fail(res, e, 404); }
    if (!st.isFile()) return fail(res, 'that is a folder', 400);
    if (st.size > 4 * 1024 ** 3) return fail(res, 'that file is over 4 GB', 413);
    note(req.socket?.remoteAddress, `downloaded ${path.basename(real)}`);
    res.set({ 'Content-Type': 'application/octet-stream', 'Content-Length': String(st.size), 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(real))}` });
    const rs = fs.createReadStream(real); rs.on('error', () => { try { res.destroy(); } catch { /* gone */ } }); rs.pipe(res);
  });

  // ── Home-screen install ──────────────────────────────────────────────────
  // A real web-app manifest, so "Add to Home Screen" gives a proper icon and
  // a standalone (chrome-less) window rather than a bookmark.
  //
  // HONEST LIMIT, also stated in the phone UI: Chrome/Android only offers its
  // automatic install prompt on a SECURE origin. This bridge is plain HTTP on
  // a LAN IP, so that prompt will not appear — iOS Safari's manual Share →
  // "Add to Home Screen" does work, and so does Android's manual "Add to
  // Home screen" menu item. The manifest is genuinely used in those paths.
  // We do not claim a one-tap install we cannot deliver over http://.
  app.get('/manifest.json', (req, res) => {
    const t = encodeURIComponent(String(req.query.t || ''));
    res.json({
      name: 'Sammy', short_name: 'Sammy',
      description: 'Your computer, from your phone.',
      // The token has to ride along or the installed shortcut opens to a 401.
      start_url: `/?t=${t}`, scope: '/',
      display: 'standalone', background_color: '#07080a', theme_color: '#07080a',
      icons: [{ src: `/icon.svg?t=${t}`, sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
    });
  });
  app.get('/icon.svg', (_req, res) => {
    res.type('image/svg+xml').send(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192">` +
      `<rect width="192" height="192" rx="42" fill="#07080a"/>` +
      `<circle cx="96" cy="96" r="62" fill="none" stroke="#3aa0ff" stroke-width="5" stroke-dasharray="16 20"/>` +
      `<path d="M124 74c0-11-9-18-23-18h-9c-12 0-18 6-18 15 0 20 46 12 46 38 0 11-8 18-21 18h-10c-12 0-20-6-22-17" ` +
      `fill="none" stroke="#3aa0ff" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"/></svg>`);
  });

  // ── Phone → laptop file transfer ─────────────────────────────────────────
  // Lands the file in the user's real Downloads folder, under a Sammy
  // subfolder so it is obvious where it came from. Every byte is written from
  // the decoded base64 the phone actually sent — nothing is generated here.
  app.post('/upload', async (req, res) => {
    try {
      const name = String(req.body?.name || '').trim();
      const b64 = String(req.body?.data || '');
      if (!name || !b64) return res.status(400).json({ ok: false, error: 'name and data are both required' });

      const fsp = await import('fs/promises');
      const pathMod = await import('path');
      // Path traversal defence: keep ONLY the basename, and strip anything
      // that is not a safe filename character. A phone can send any string.
      const safe = pathMod.basename(name).replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 120) || 'file';
      const dir = pathMod.join(os.homedir(), 'Downloads', 'Sammy');
      await fsp.mkdir(dir, { recursive: true });

      const buf = Buffer.from(b64, 'base64');
      if (!buf.length) return res.status(400).json({ ok: false, error: 'that file decoded to nothing' });

      // Never silently overwrite something already there.
      let dest = pathMod.join(dir, safe);
      const ext = pathMod.extname(safe);
      const stem = safe.slice(0, safe.length - ext.length);
      for (let i = 1; i < 100; i++) {
        try { await fsp.access(dest); dest = pathMod.join(dir, `${stem} (${i})${ext}`); }
        catch { break; } // does not exist → this name is free
      }
      await fsp.writeFile(dest, buf);
      // Report the REAL on-disk size read back, not the length we assumed.
      const stat = await fsp.stat(dest);
      console.log(`  · Sammy received "${safe}" from a phone → ${dest}`);
      res.json({ ok: true, savedAs: pathMod.basename(dest), folder: dir, bytes: stat.size });
    } catch (e) {
      res.status(500).json({ ok: false, error: String(e?.message || e) });
    }
  });

  // Streams the same events the desktop UI gets, so the phone shows the real
  // steps rather than a spinner and a guess.
  app.post('/mission', async (req, res) => {
    const goal = String(req.body?.goal || '').trim();
    if (!goal) return res.status(400).json({ ok: false, error: 'goal_required' });

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (o) => { try { res.write(`data: ${JSON.stringify(o)}\n\n`); } catch { /* gone */ } };

    // Cancel on a real DISCONNECT — but listen on the RESPONSE, not the request.
    // req.on('close') fires when the request BODY has been fully received, which
    // for a POST is immediately: the first version cancelled every mission the
    // instant it started, and reported "Stopped. 0 steps completed" as if the
    // user had done it. `finished` guards the normal end-of-stream close too.
    let missionId = null;
    let finished = false;
    res.on('close', () => {
      if (!finished && missionId) cancelMission(missionId, 'phone_disconnected');
    });

    try {
      // The SAME path as speaking on the laptop (instant commands, then the fast brain, then the planner). The phone used to
      // skip straight to the planner: "open notepad" took a minute. Never sends confirm, and cannot approve from here.
      // Exactly one path runs a command: once it has been handed over, there is no second try that could run it again.
      if (localServer) {
        const gone = new AbortController();
        res.on('close', () => gone.abort());
        finished = true;                                    // the laptop route stops its own mission when this request drops
        const beat = setInterval(() => { try { res.write(': still working\n\n'); } catch { /* gone */ } }, 15_000);
        try {
          const local = await fetch(`${localServer}/api/v3/mission`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: gone.signal,
            body: JSON.stringify({ goal, source: 'phone', interactive: false }),
          });
          if (/event-stream/.test(local.headers.get('content-type') || '')) { for await (const chunk of local.body) res.write(chunk); }
          else {
            const j = await local.json().catch(() => ({}));
            send(local.ok && j.report ? { type: 'done', ...j } : { type: 'error', error: j.error || `Sammy could not take that (${local.status}).` });
          }
        } finally { clearInterval(beat); }
        return;
      }
      // No laptop server to hand to (the bridge on its own, as in tests): the reflexes and planner directly.
      // The same everyday-command reflexes as the laptop: instant, and no AI planner round trip.
      const { parseReflex, runReflex, reflexResult } = await import('./reflex.js');
      const rx = parseReflex(goal);
      if (rx) {
        const rr = await runReflex(rx).catch(() => ({ handled: false }));
        if (rr.handled) { finished = true; send({ type: 'done', ...reflexResult(goal, rr) }); return; }
      }
      // confirmed is NEVER taken from the phone. A destructive action still has
      // to be confirmed, and confirming it from a phone would mean a token
      // holder could authorise a delete — so the phone can ASK, and the answer
      // comes back as "this needs your say-so" on the machine itself.
      const out = await runMission({
        goal,
        actor: resolveActor(null),
        confirmed: false,
        onEvent: (ev) => { if (!missionId) missionId = ev.missionId; send(ev); },
      });
      finished = true;
      send({ type: 'done', ...out });
    } catch (e) {
      finished = true;
      send({ type: 'error', error: String(e?.message || e) });
    } finally {
      finished = true;
      try { res.end(); } catch { /* already closed */ }
    }
  });

  app.post('/cancel/:id', (req, res) => res.json(cancelMission(req.params.id, 'phone_stop')));

  const started = await new Promise((resolve) => {
    // Bound to ONE address (the Tailscale or LAN address chosen above, or 127.0.0.1 for the tunnel), never 0.0.0.0: an
    // interface the user did not choose cannot reach this port at all.
    server = app.listen(PORT, host, (listenError) => {
      if (listenError) return;                               // Express 5 calls this for a failed bind too; the 'error' handler answers
      startedAt = new Date().toISOString();
      const reach = opts.tunnel ? `reachable from the PUBLIC internet via ${opts.provider === 'funnel' ? 'Tailscale Funnel' : 'a Cloudflare tunnel'} (paired phones only)` : opts.anywhere ? 'Tailscale network only' : 'local network (LAN) only';
      console.log(`  ⚠ Sammy phone access ON — http://${host}:${PORT} — ${reach}${opts.desktop ? '; screen sharing + control ENABLED for paired phones (a "your screen is shared" bar shows on this PC while a phone watches)' : '; screen sharing OFF'}; auto-off ${expiresAt || 'never (until turned off)'}`);
      resolve({ ok: true });
    });
    server.on('error', (e) => {
      server = null; token = null; clearTimeout(expireTimer); expiresAt = null; opts = { anywhere: false, tunnel: false, desktop: false };
      resolve({ ok: false, error: String(e?.message || e) });
    });
  });
  if (!started.ok) return started;
  attachWs(server);
  if (want.desktop) watchBanner();

  if (want.tunnel) {
    APP.clearPairingCodes();
    // A Cloudflare quick tunnel gets a NEW address every time, so phones paired to the old one are dead: drop them. A Funnel
    // address is permanent, so paired phones are kept and simply keep working after a restart.
    if (provider === 'cloudflare') APP.revokeAll();
    if (skipTunnel) tunnelUrl = `http://127.0.0.1:${PORT}`;
    else {
      // If the always-on launcher is running it is the public face (it can start Sammy and shows "Sammy is off" instead of an
      // error); it proxies to this bridge. Otherwise the address points straight at the bridge.
      const facePort = (await launcherUp()) ? LAUNCHER_PORT : PORT;
      try { tunnelUrl = provider === 'funnel' ? await TUN.startFunnel(facePort) : await TUN.startTunnel(facePort); tunnelReal = true; }
      catch (e) {
        disableRemote({ keepSaved: true });
        return { ok: false, error: provider === 'funnel' && e.enableLink ? 'funnel_needs_approval' : 'tunnel_failed', enableLink: e.enableLink || null, explain: String(e?.message || e) };
      }
    }
  }
  if (keepOn && Number(hours) === 0 && want.tunnel) saveSettings({ keepOn: true, provider, desktop: want.desktop });
  else if (!keepOn) clearSettings();
  return { ok: true, ...remoteStatus() };
}

/** keepSaved: this is an internal restart/switch, not the user turning it off — leave their "keep it on" choice alone. */
export function disableRemote({ keepSaved = false } = {}) {
  if (!keepSaved) clearSettings();
  if (!server) return { ok: true, already: true, enabled: false };
  try { server.close(); } catch { /* best effort */ }
  try { server.closeAllConnections?.(); } catch { /* best effort */ }   // end live screen streams too
  for (const w of wsClients) { try { w.terminate(); } catch { /* gone */ } } wsClients.clear();
  try { wss?.close(); } catch { /* */ } wss = null;
  server = null;
  restingFromIdle = false;
  token = null;
  startedAt = null;
  clearTimeout(expireTimer); expireTimer = null; expiresAt = null; lastActivityAt = null;
  const wasProvider = opts.provider;
  opts = { anywhere: false, tunnel: false, provider: null, desktop: false }; bindHostNow = null; activeStreams = 0; tunnelUrl = null; tunnelReal = false;
  try { DH.stop(); } catch { /* helper already gone */ }
  clearInterval(bannerTimer); bannerTimer = null; BAN.hide(); lastFrameAt = 0; lastViewer = null;
  for (const r of mjpegRes) { try { r.destroy(); } catch { /* gone */ } } mjpegRes.clear();
  try { TUN.stopTunnel(); } catch { /* already down */ }
  if (wasProvider === 'funnel') TUN.stopFunnel().catch(() => {});
  try { APP.clearPairingCodes(); if (wasProvider === 'cloudflare') APP.revokeAll(); } catch { /* store unwritable: the listener is gone anyway */ }
  console.log('  · Sammy phone access OFF');
  return { ok: true, enabled: false };
}

/** New token, same listener — invalidates any link already shared. */
export async function rotateToken() {
  if (!server) return { ok: false, error: 'not_enabled' };
  token = crypto.randomBytes(24).toString('base64url');
  return { ok: true, ...remoteStatus() };
}

// ── The phone page ──────────────────────────────────────────────────────────
// Self-contained and tiny: a phone on a home Wi-Fi should not wait on fonts.
// The token is read from the URL the QR encoded and replayed on every request.
const MOBILE_HTML = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Sammy</title>
<link rel="manifest" href="" id="mf">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Sammy">
<meta name="theme-color" content="#07080a">
<link rel="apple-touch-icon" href="" id="ai">
<style>
:root{--bg:#07080a;--sur:rgba(255,255,255,.05);--line:rgba(255,255,255,.1);
--ink:#eef2f7;--ink2:#9aa7b8;--ink3:#68727e;--ac:#3aa0ff;--ok:#5fd08a;--bad:#f0776a}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;
display:flex;flex-direction:column;height:100dvh}
header{padding:14px 16px;border-bottom:1px solid var(--line);display:flex;gap:10px;align-items:center}
.o{width:30px;height:30px;border-radius:10px;background:linear-gradient(150deg,#3aa0ff,#1958c9);
display:grid;place-items:center;color:#051428;font-weight:800}
h1{font-size:15px;margin:0;font-weight:650}header em{font-style:normal;font-size:11px;color:var(--ink3);display:block}
main{flex:1;overflow-y:auto;padding:16px}
.turn{margin-bottom:20px}
.you{background:rgba(58,160,255,.13);border:1px solid var(--line);border-radius:16px 16px 4px 16px;
padding:10px 14px;margin-left:auto;width:fit-content;max-width:85%}
.act{color:var(--ink2);font-size:14px;margin-top:10px;display:flex;gap:9px;align-items:center}
.dot{width:7px;height:7px;border-radius:99px;background:var(--ac);animation:p 1.1s infinite}
@keyframes p{0%,60%,100%{opacity:.25}30%{opacity:1}}
.ans{margin-top:10px;background:var(--sur);border:1px solid var(--line);border-radius:16px;padding:14px 16px;white-space:pre-wrap}
.ans.bad{border-color:var(--bad)}
.step{font-size:12px;color:var(--ink3);padding:4px 0;display:flex;gap:8px}
.v{font-size:9px;font-weight:800;padding:2px 6px;border-radius:4px;background:rgba(95,208,138,.15);color:var(--ok)}
.v.u{background:rgba(255,255,255,.07);color:var(--ink3)}
footer{border-top:1px solid var(--line);padding:12px 14px;display:flex;gap:9px;padding-bottom:calc(12px + env(safe-area-inset-bottom))}
textarea{flex:1;background:var(--sur);border:1px solid var(--line);color:var(--ink);border-radius:14px;
padding:12px 14px;font:inherit;resize:none;outline:none;min-height:48px;max-height:120px}
textarea:focus{border-color:var(--ac)}
button{background:linear-gradient(150deg,#3aa0ff,#1958c9);color:#051428;border:0;border-radius:14px;
padding:0 20px;font:inherit;font-weight:650;cursor:pointer}
button:disabled{opacity:.4}
.icb{background:var(--sur);border:1px solid var(--line);color:var(--ink2);padding:0 14px;font-size:18px}
.hint{color:var(--ink3);font-size:12px;text-align:center;padding:26px 16px}
.hint b{color:var(--ink2);font-weight:600}
.sent{margin-top:10px;background:var(--sur);border:1px solid var(--line);border-radius:14px;padding:12px 14px;font-size:14px}
.sent.bad{border-color:var(--bad)}
</style></head><body>
<header><div class="o">S</div><div><h1>Sammy</h1><em id="st">connecting…</em></div></header>
<main id="m"><div class="hint">Sammy is on your laptop. Tell it what to do from here.<br><br>
Tap <b>&#128206;</b> to send a photo or file straight to the laptop's Downloads folder.<br><br>
To keep Sammy on your home screen: <b>Share &rarr; Add to Home Screen</b> (iPhone), or your
browser's <b>Add to Home screen</b> menu item (Android).<br><br>
Destructive actions still ask for confirmation on the laptop itself.</div></main>
<footer>
<input type="file" id="f" hidden>
<button class="icb" id="fb" title="Send a file to the laptop">&#128206;</button>
<textarea id="i" rows="1" placeholder="Ask Sammy…"></textarea>
<button id="s">Go</button>
</footer>
<script>
const T=new URLSearchParams(location.search).get('t')||'';
const $=(x)=>document.getElementById(x);
// The manifest and icon are behind the same token gate as everything else, so
// their hrefs are set at runtime from the token this page was opened with.
$('mf').href='/manifest.json?t='+encodeURIComponent(T);
$('ai').href='/icon.svg?t='+encodeURIComponent(T);
fetch('/status?t='+encodeURIComponent(T)).then(r=>r.json()).then(j=>{
  $('st').textContent=(j.browser?'browser ready':'browser closed')+' · '+(j.model?'model ready':'no model');
  if(j.desktop){ const a=document.createElement('a'); a.href='/app'; a.textContent='Screen \\u2192';
    a.style.cssText='margin-left:auto;background:var(--sur);border:1px solid var(--line);color:var(--ink);border-radius:10px;padding:8px 12px;font-size:14px;text-decoration:none';
    document.querySelector('header').appendChild(a); }
}).catch(()=>{$('st').textContent='cannot reach Sammy'});

// ── Send a file to the laptop ────────────────────────────────────────────
// Reports the REAL saved name, folder and byte count the laptop wrote back —
// never an optimistic "sent!" before the write actually happened.
const MAX_BYTES=18*1024*1024;
$('fb').onclick=()=>$('f').click();
$('f').onchange=async()=>{
  const file=$('f').files[0]; if(!file) return;
  $('f').value='';
  if($('m').querySelector('.hint')) $('m').innerHTML='';
  const t=document.createElement('div'); t.className='turn';
  const you=document.createElement('div'); you.className='you';
  you.textContent='\\uD83D\\uDCCE '+file.name;
  t.appendChild(you); $('m').appendChild(t); $('m').scrollTop=$('m').scrollHeight;
  const out=document.createElement('div'); out.className='sent'; out.textContent='Sending…';
  t.appendChild(out);
  if(file.size>MAX_BYTES){
    out.className='sent bad';
    out.textContent='That file is '+(file.size/1048576).toFixed(1)+'MB — too big to send this way (limit 18MB).';
    return;
  }
  try{
    const b64=await new Promise((res,rej)=>{
      const fr=new FileReader();
      fr.onload=()=>res(String(fr.result).split(',')[1]||'');
      fr.onerror=()=>rej(new Error('could not read that file'));
      fr.readAsDataURL(file);
    });
    const r=await fetch('/upload?t='+encodeURIComponent(T),{method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({name:file.name,data:b64})}).then(x=>x.json());
    if(!r.ok){ out.className='sent bad'; out.textContent='Could not send it: '+(r.error||'unknown error'); return; }
    out.textContent='Saved on your laptop as "'+r.savedAs+'" in '+r.folder+' ('+Math.round(r.bytes/1024)+' KB).';
  }catch(e){ out.className='sent bad'; out.textContent='Could not send it: '+e.message; }
  $('m').scrollTop=$('m').scrollHeight;
};
let busy=false;
async function go(){
  const g=$('i').value.trim(); if(!g||busy) return;
  busy=true; $('s').disabled=true; $('i').value='';
  if($('m').querySelector('.hint')) $('m').innerHTML='';
  const t=document.createElement('div'); t.className='turn';
  const you=document.createElement('div'); you.className='you'; you.textContent=g;
  const act=document.createElement('div'); act.className='act';
  act.innerHTML='<span class="dot"></span><span>Working it out…</span>';
  t.append(you,act); $('m').appendChild(t); $('m').scrollTop=$('m').scrollHeight;
  const lbl=act.querySelector('span:last-child');
  const steps=[];
  try{
    const res=await fetch('/mission?t='+encodeURIComponent(T),{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({goal:g})});
    const rd=res.body.getReader(); const dec=new TextDecoder(); let buf='';
    for(;;){ const {done,value}=await rd.read(); if(done) break;
      buf+=dec.decode(value,{stream:true}); const parts=buf.split('\\n\\n'); buf=parts.pop();
      for(const p of parts){ const dl=p.split('\\n').find(l=>l.startsWith('data: ')); if(!dl) continue;
        let e; try{e=JSON.parse(dl.slice(6))}catch{continue}
        if(e.type==='step_started') lbl.textContent=e.tool.replace(/_/g,' ')+'…';
        if(e.type==='step_finished') steps.push(e);
        if(e.type==='done'){
          act.querySelector('.dot').style.animation='none';
          lbl.textContent=e.succeeded?'Done':(e.report&&e.report.awaitingConfirmation?'Needs your OK on the laptop':'Could not finish');
          const a=document.createElement('div'); a.className='ans'+(e.succeeded?'':' bad');
          a.textContent=(e.report&&e.report.summary)||'(no answer)';
          for(const s of steps){ const d=document.createElement('div'); d.className='step';
            const v=document.createElement('span'); v.className='v'+(s.verification==='verified'?'':' u');
            v.textContent=(s.verification||'unknown').toUpperCase();
            const n=document.createElement('span'); n.textContent=s.tool;
            d.append(v,n); a.appendChild(d); }
          t.appendChild(a);
        }
        if(e.type==='error'){ lbl.textContent='Error: '+e.error; }
      }
      $('m').scrollTop=$('m').scrollHeight;
    }
  }catch(err){ lbl.textContent='Lost connection: '+err.message; }
  busy=false; $('s').disabled=false; $('m').scrollTop=$('m').scrollHeight;
}
$('s').onclick=go;
$('i').addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();go()}});
$('i').addEventListener('input',()=>{$('i').style.height='auto';$('i').style.height=Math.min($('i').scrollHeight,120)+'px'});
</script></body></html>`;

// ── The live-screen page ────────────────────────────────────────────────────
// One <img> showing an MJPEG stream, plus touch handling. Written without backticks or template placeholders because it
// lives inside a template literal. File names from the laptop are untrusted: they are only ever set with textContent.
const DESKTOP_HTML = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,user-scalable=no">
<title>Sammy · Screen</title><meta name="theme-color" content="#07080a">
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes">
<style>
:root{--bg:#07080a;--sur:rgba(255,255,255,.07);--line:rgba(255,255,255,.13);--ink:#eef2f7;--ink2:#9aa7b8;--ac:#3aa0ff;--bad:#f0776a;--ok:#5fd08a}
*{box-sizing:border-box}html,body{margin:0;height:100%;background:var(--bg);color:var(--ink);font:15px system-ui,-apple-system,"Segoe UI",sans-serif;overscroll-behavior:none;-webkit-tap-highlight-color:transparent}
body{display:flex;flex-direction:column;height:100dvh}
.bar{display:flex;gap:6px;align-items:center;padding:8px 10px;padding-top:calc(8px + env(safe-area-inset-top));border-bottom:1px solid var(--line);overflow-x:auto;flex:none}
.bar a,.bar button,.keys button,.send{background:var(--sur);border:1px solid var(--line);color:var(--ink);border-radius:10px;padding:9px 13px;font:inherit;font-size:14px;white-space:nowrap;text-decoration:none;cursor:pointer}
.bar button.on{background:rgba(58,160,255,.22);border-color:var(--ac)}
.bar .sp{flex:1}.bar .st{font-size:12px;color:var(--ink2);white-space:nowrap}
select{background:var(--sur);color:var(--ink);border:1px solid var(--line);border-radius:10px;padding:9px 8px;font:inherit;font-size:14px}
#stage{flex:1;position:relative;overflow:hidden;touch-action:none;background:#000;min-height:0}
#scr{position:absolute;left:0;top:0;transform-origin:center center;user-select:none;-webkit-user-drag:none;pointer-events:none;image-rendering:auto}
body.full .bar,body.full .panel{display:none}
#ptr{display:none;position:absolute;width:16px;height:16px;margin:-3px 0 0 -3px;border:2px solid #fff;border-radius:50% 50% 50% 0;background:rgba(58,160,255,.8);pointer-events:none;transform:rotate(-45deg);box-shadow:0 0 0 1px #000}
#stat{position:absolute;right:8px;bottom:8px;font-size:11px;color:#cfe3ff;background:rgba(0,0,0,.55);border-radius:6px;padding:2px 7px;pointer-events:none}
.rip{position:absolute;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;border:2px solid var(--ac);pointer-events:none;animation:rp .55s ease-out forwards}
.rip.r{border-color:#f5b84a}
@keyframes rp{from{transform:scale(.4);opacity:1}to{transform:scale(1.6);opacity:0}}
#msg{position:absolute;top:10px;left:50%;transform:translateX(-50%);background:rgba(0,0,0,.72);border:1px solid var(--line);border-radius:10px;padding:7px 12px;font-size:13px;pointer-events:none;max-width:90%;text-align:center}
#msg.bad{border-color:var(--bad);color:var(--bad)}
.panel{display:none;flex:none;border-top:1px solid var(--line);padding:8px 10px;padding-bottom:calc(8px + env(safe-area-inset-bottom));gap:6px;flex-wrap:wrap}
.panel.on{display:flex}
#txt{flex:1;min-width:0;background:var(--sur);border:1px solid var(--line);color:var(--ink);border-radius:10px;padding:10px 12px;font:inherit;font-size:16px;outline:none}
.send{background:linear-gradient(150deg,#3aa0ff,#1958c9);color:#051428;font-weight:650;border:0}
#files{display:none;position:absolute;inset:0;background:var(--bg);flex-direction:column;z-index:5}
#files.on{display:flex}
#fh{display:flex;gap:8px;align-items:center;padding:10px;border-bottom:1px solid var(--line)}#fp{flex:1;font-size:12px;color:var(--ink2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#fl{flex:1;overflow-y:auto}
.row{display:flex;gap:10px;align-items:center;padding:13px 14px;border-bottom:1px solid var(--line);color:var(--ink);text-decoration:none;cursor:pointer}
.row .n{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.row .s{font-size:12px;color:var(--ink2)}
@media (max-width:480px){.bar .st{display:none}.bar a,.bar button,select{padding:8px 10px;font-size:13px}.bar{gap:5px}}
</style></head><body>
<div class="bar">
  <button id="bKeys">Keys</button><button id="bType">Type</button><button id="bFiles">Files</button><button id="bMode" title="Trackpad or direct touch">Touch: Pad</button><button id="bRot" title="Rotate the view">Rotate: Auto</button><button id="bFull">Full</button>
  <select id="qual" aria-label="Quality"><option value="auto" selected>Auto</option><option value="low">Data saver</option><option value="mid">Balanced</option><option value="high">Sharp</option><option value="ultra">Ultra (native)</option></select>
  <span class="sp"></span><span class="st" id="st">connecting…</span><a id="chat" href="#">Chat</a>
</div>
<div id="stage"><canvas id="scr" aria-label="Your laptop screen"></canvas><div id="ptr"></div><div id="stat"></div><div id="msg">Connecting to your laptop…</div>
  <div id="files"><div id="fh"><button id="fUp" class="send" style="background:var(--sur);color:var(--ink);border:1px solid var(--line)">Up</button><div id="fp"></div><button id="fClose" class="send" style="background:var(--sur);color:var(--ink);border:1px solid var(--line)">Close</button></div><div id="fl"></div></div>
</div>
<div class="panel" id="pType"><input id="txt" type="text" placeholder="Type here, then Send" autocomplete="off" autocapitalize="off" autocorrect="off" enterkeyhint="send"><button class="send" id="bSend">Send</button></div>
<div class="keys panel" id="pKeys"></div>
<script>
var T=new URLSearchParams(location.search).get('t')||'';
var Q='t='+encodeURIComponent(T);
function $(i){return document.getElementById(i)}
var scr=$('scr'),stage=$('stage'),msgEl=$('msg');
// Measured on the laptop: ~110-150 ms per frame at every size, so frame rate is capture-bound (about 7-9 fps); the presets trade
// sharpness against bandwidth. Ultra is the screen's native resolution (about 110 KB a frame, ~7 Mbit/s).
var PRESET={auto:{w:1280,q:74,fps:10,auto:1},low:{w:640,q:50,fps:10},mid:{w:960,q:62,fps:10},high:{w:1280,q:74,fps:10},ultra:{w:1920,q:84,fps:10}};
var level='auto'; try{level=localStorage.getItem('sd_q2')||'auto'}catch(e){} if(!PRESET[level]) level='auto'; $('qual').value=level;
$('chat').href='/?'+Q;
function msg(t,bad){ msgEl.textContent=t; msgEl.className=bad?'bad':''; msgEl.style.display=t?'block':'none'; }
// ── live screen: ONE WebSocket. The laptop sends a frame, we draw it and say so, and only then does it send the next (always the
// newest), so the picture can never fall behind. Touches go out on the same socket. ──
var FW=0,FH=0,ws=null,tries=0,retry=null,frames=0,rtt=0,srvCursor=null,ctx=scr.getContext('2d',{alpha:false});
function cfgMsg(){ var p=PRESET[level]; return JSON.stringify({t:'cfg',w:p.w,q:p.q,auto:p.auto?1:0}); }
function connect(){
  clearTimeout(retry); try{ if(ws){ ws.onclose=null; ws.close(); } }catch(e){}
  ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/desktop/ws?'+Q); ws.binaryType='arraybuffer';
  ws.onopen=function(){ tries=0; ws.send(cfgMsg()); msg(''); };
  ws.onmessage=function(ev){
    if(typeof ev.data==='string'){ try{ var m=JSON.parse(ev.data); if(m.t==='pong') rtt=Date.now()-m.c; else if(m.t==='err') msg(m.error,true); }catch(e){} return; }
    var dv=new DataView(ev.data); if(dv.getUint32(0)!==0x534d4631) return;
    var s=dv.getUint32(4), w=dv.getUint16(8), h=dv.getUint16(10), cx=dv.getUint16(12)/65535, cy=dv.getUint16(14)/65535;
    createImageBitmap(new Blob([new Uint8Array(ev.data,20)],{type:'image/jpeg'})).then(function(bm){
      if(scr.width!==w||scr.height!==h){ scr.width=w; scr.height=h; }
      ctx.drawImage(bm,0,0); if(bm.close) bm.close(); frames++; srvCursor={x:cx,y:cy};
      if(FW!==w||FH!==h){ FW=w; FH=h; layout(); }
      if(mode!=='pad'&&mode!=='drag'){ cur.x=cx; cur.y=cy; showPtr(); }
      ws.send('{"t":"ack"}');
    }).catch(function(){ try{ ws.send('{"t":"ack"}'); }catch(e){} });
  };
  ws.onclose=function(){ msg('Reconnecting…',true); retry=setTimeout(connect,Math.min(4000,400*Math.pow(2,tries++))); };
  ws.onerror=function(){};
}
function startStream(){ connect(); }
setInterval(function(){ try{ if(ws&&ws.readyState===1) ws.send(JSON.stringify({t:'ping',c:Date.now()})); }catch(e){} },2000);
var lastF=0; setInterval(function(){ var fps=frames-lastF; lastF=frames; $('stat').textContent=FW?(fps+' fps · '+(rtt||'–')+' ms'):''; },1000);
var hinted=false;
setInterval(function(){ if(FW>0&&!hinted&&innerHeight>innerWidth&&rotMode!=='auto'){ hinted=true; msg('Tip: tap Rotate to fit the screen to your phone'); setTimeout(function(){ if(msgEl.textContent.indexOf('Tip')===0) msg(''); },4500); } },900);
$('qual').onchange=function(){ level=this.value; try{localStorage.setItem('sd_q2',level)}catch(e){} if(ws&&ws.readyState===1) ws.send(cfgMsg()); };
fetch('/status?'+Q).then(function(r){return r.json()}).then(function(j){ if(j.expiresAt){ var d=new Date(j.expiresAt); $('st').textContent='access ends '+d.toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}); } else $('st').textContent='live'; }).catch(function(){ $('st').textContent='cannot reach laptop'; });
var filesOnly=location.hash==='#files';          // the app's Files tab: no screen stream, straight to the file browser
if(!filesOnly) startStream();

// ── sending input, strictly in order (a drag is down, moves, up — they must not overtake each other) ──
function send(ev,droppable){
  if(ws&&ws.readyState===1){ if(droppable&&ws.bufferedAmount>4096) return; try{ ws.send(JSON.stringify(ev)); return; }catch(e){} }
  if(!droppable) msg('Reconnecting…',true);
}
/*MAP_START*/
// Turns a touch (offset from the stage centre, in px) into a position on the laptop screen as fractions 0..1, for a view turned
// by rot degrees clockwise (0/90/180/270). Returns null when the touch is outside the picture.
function mapPoint(rot,sw,sh,nw,nh,dx,dy){
  var side=(rot%180)!==0, rw=side?nh:nw, rh=side?nw:nh, s=Math.min(sw/rw,sh/rh), iw=nw*s, ih=nh*s, u, v;
  if(rot===0){u=dx;v=dy;} else if(rot===90){u=dy;v=-dx;} else if(rot===180){u=-dx;v=-dy;} else {u=-dy;v=dx;}
  var fx=0.5+u/iw, fy=0.5+v/ih; if(!(fx>=0&&fx<=1&&fy>=0&&fy<=1)) return null; return {x:fx,y:fy};
}
// The vertical movement a finger made, in the LAPTOP screen's own up/down (so two-finger scroll feels right in any rotation).
function screenV(rot,dx,dy){ return rot===0?dy:rot===90?-dx:rot===180?-dy:dx; }
/*MAP_END*/
var rotMode='auto', rot=0;
try{ rotMode=localStorage.getItem('sd_rot')||'auto'; }catch(e){}
function effRot(){ if(rotMode!=='auto') return Number(rotMode)||0; var r=stage.getBoundingClientRect(); return r.height>r.width*1.05?90:0; }   // auto: a portrait phone turns the wide screen sideways so it fills the tall display
function layout(){
  var r=stage.getBoundingClientRect(), nw=FW, nh=FH; if(!nw||!r.width) return;
  rot=effRot(); var side=(rot%180)!==0, rw=side?nh:nw, rh=side?nw:nh, s=Math.min(r.width/rw,r.height/rh), iw=nw*s, ih=nh*s; DW=iw; DH=ih;
  scr.style.width=iw+'px'; scr.style.height=ih+'px'; scr.style.left=(r.width-iw)/2+'px'; scr.style.top=(r.height-ih)/2+'px'; scr.style.transform='rotate('+rot+'deg)';
  $('bRot').textContent='Rotate: '+(rotMode==='auto'?'Auto':rotMode+'\\u00b0'); showPtr();
}
function pt(cx,cy){ var r=stage.getBoundingClientRect(); return mapPoint(rot,r.width,r.height,FW,FH,cx-(r.left+r.width/2),cy-(r.top+r.height/2)); }
$('bRot').onclick=function(){ var order=['auto','0','90','180','270']; rotMode=order[(order.indexOf(rotMode)+1)%order.length]; try{localStorage.setItem('sd_rot',rotMode)}catch(e){} layout(); };
$('bFull').onclick=function(){ document.body.classList.toggle('full'); try{ if(document.body.classList.contains('full')) (document.documentElement.requestFullscreen||function(){}).call(document.documentElement); else if(document.fullscreenElement) document.exitFullscreen(); }catch(e){} setTimeout(layout,150); };
document.addEventListener('keydown',function(e){ if(e.key==='Escape'&&document.body.classList.contains('full')){ document.body.classList.remove('full'); setTimeout(layout,150); } });
window.addEventListener('resize',function(){ setTimeout(layout,60); }); window.addEventListener('orientationchange',function(){ setTimeout(layout,250); });
setInterval(layout,800);
function ripple(cx,cy,r){ var b=stage.getBoundingClientRect(),d=document.createElement('div'); d.className='rip'+(r?' r':''); d.style.left=(cx-b.left)+'px'; d.style.top=(cy-b.top)+'px'; stage.appendChild(d); setTimeout(function(){d.remove()},600); }
function buzz(){ try{ navigator.vibrate&&navigator.vibrate(15) }catch(e){} }

// ── touch. PAD = a trackpad (drag moves the pointer, tap clicks where it is, two-finger tap = right click, press-and-hold then drag
// = drag, two fingers = scroll): precise on a big screen. DIRECT = tap the exact spot you mean. Button in the bar switches. ──
var padMode='pad'; try{ padMode=localStorage.getItem('sd_pad')||'pad'; }catch(e){}
var P={},mode=null,longT=null,lastTap={t:0,x:0,y:0},lastY=0,lastX=0,acc=0,lastMove=0,cur={x:0.5,y:0.5},DW=1,DH=1,pad2={t:0,moved:false};
function cnt(){return Object.keys(P).length}
function avgY(){ var k=Object.keys(P),s=0; k.forEach(function(i){s+=P[i].y}); return s/k.length; }
function avgX(){ var k=Object.keys(P),s=0; k.forEach(function(i){s+=P[i].x}); return s/k.length; }
function clamp01(v){ return v<0?0:v>1?1:v; }
function sdelta(dx,dy){ return rot===0?[dx,dy]:rot===90?[dy,-dx]:rot===180?[-dx,-dy]:[-dy,dx]; }   // finger movement on the phone -> the laptop screen's own right/down
function showPtr(){ var el=$('ptr'); if(padMode!=='pad'||!FW){ el.style.display='none'; return; }
  var a=(cur.x-0.5)*DW, b=(cur.y-0.5)*DH, d=rot===0?[a,b]:rot===90?[-b,a]:rot===180?[-a,-b]:[b,-a], r=stage.getBoundingClientRect();
  el.style.display='block'; el.style.left=(r.width/2+d[0])+'px'; el.style.top=(r.height/2+d[1])+'px'; }
function endDrag(x,y){ if(padMode==='pad') send({t:'pup'}); else { var p=pt(x,y); if(p) send({t:'up',x:p.x,y:p.y}); } }
stage.addEventListener('pointerdown',function(e){
  if($('files').className.indexOf('on')>=0) return;
  try{stage.setPointerCapture(e.pointerId)}catch(x){}
  var now=Date.now(); P[e.pointerId]={x:e.clientX,y:e.clientY,sx:e.clientX,sy:e.clientY,px:e.clientX,py:e.clientY,pt:now,t0:now};
  if(cnt()===2){ clearTimeout(longT); if(mode==='drag') endDrag(e.clientX,e.clientY); mode='scroll'; lastY=avgY(); lastX=avgX(); acc=0; pad2={t:now,moved:false}; }
  else if(cnt()===1){ mode='tap'; var cx=e.clientX,cy=e.clientY; clearTimeout(longT);
    longT=setTimeout(function(){ if(mode!=='tap') return;
      if(padMode==='pad'){ send({t:'pdown'}); mode='drag'; ripple(cx,cy,true); buzz(); }
      else { var p=pt(cx,cy); if(p){ send({t:'rclick',x:p.x,y:p.y}); ripple(cx,cy,true); buzz(); } mode='done'; } },520); }
});
stage.addEventListener('pointermove',function(e){
  var o=P[e.pointerId]; if(!o) return; var now=Date.now(), dx=e.clientX-o.px, dy=e.clientY-o.py, dt=Math.max(1,now-o.pt); o.x=e.clientX; o.y=e.clientY; o.px=e.clientX; o.py=e.clientY; o.pt=now;
  if(mode==='scroll'&&cnt()>=2){ if(Math.hypot(e.clientX-o.sx,e.clientY-o.sy)>10) pad2.moved=true; var y=avgY(), x=avgX(); acc-=screenV(rot,x-lastX,y-lastY); lastY=y; lastX=x; var st=Math.trunc(acc/30); if(st){ send({t:'wheel',steps:st},true); acc-=st*30; } return; }
  if(cnt()!==1) return;
  if(padMode==='pad'){
    if(mode==='tap'&&Math.hypot(e.clientX-o.sx,e.clientY-o.sy)>7){ clearTimeout(longT); mode='pad'; }
    if(mode==='pad'||mode==='drag'){ var g=1.5+Math.min(3,Math.hypot(dx,dy)/dt*1.1), d=sdelta(dx,dy), fx=d[0]*g/DW, fy=d[1]*g/DH;   // faster swipes travel further, slow ones stay precise
      cur.x=clamp01(cur.x+fx); cur.y=clamp01(cur.y+fy); send({t:'rmove',x:fx,y:fy},true); showPtr(); }
    return;
  }
  if(mode==='tap'&&Math.hypot(e.clientX-o.sx,e.clientY-o.sy)>12){ clearTimeout(longT); var p0=pt(o.sx,o.sy); if(p0){ send({t:'down',x:p0.x,y:p0.y}); mode='drag'; } else mode='done'; }
  if(mode==='drag'){ if(now-lastMove>16){ lastMove=now; var p=pt(e.clientX,e.clientY); if(p) send({t:'move',x:p.x,y:p.y},true); } }
});
function lift(e){
  var o=P[e.pointerId]; if(!o) return; delete P[e.pointerId]; clearTimeout(longT);
  if(mode==='drag'){ endDrag(e.clientX,e.clientY); mode=null; return; }
  if(mode==='scroll'){ if(cnt()===0){ if(padMode==='pad'&&!pad2.moved&&Date.now()-pad2.t<320){ send({t:'rtap'}); ripple(o.x,o.y,true); buzz(); } mode=null; } return; }
  if(mode==='tap'&&Date.now()-o.t0<450){
    var dbl=Date.now()-lastTap.t<330&&Math.hypot(o.sx-lastTap.x,o.sy-lastTap.y)<(padMode==='pad'?9999:34);
    if(padMode==='pad'){ send({t:dbl?'dtap':'tap'}); ripple(o.sx,o.sy,false); buzz(); lastTap=dbl?{t:0,x:0,y:0}:{t:Date.now(),x:o.sx,y:o.sy}; }
    else { var q=pt(o.sx,o.sy); if(q){ send({t:dbl?'dbl':'click',x:q.x,y:q.y}); ripple(o.sx,o.sy,false); lastTap=dbl?{t:0,x:0,y:0}:{t:Date.now(),x:o.sx,y:o.sy}; } }
  }
  if(cnt()===0) mode=null;
}
stage.addEventListener('pointerup',lift); stage.addEventListener('pointercancel',lift);
function setPad(m){ padMode=m; try{localStorage.setItem('sd_pad',m)}catch(e){} $('bMode').textContent='Touch: '+(m==='pad'?'Pad':'Direct'); showPtr(); }
$('bMode').onclick=function(){ setPad(padMode==='pad'?'direct':'pad'); }; setPad(padMode);

// ── keyboard ──
function toggle(id,btn){ var el=$(id); el.classList.toggle('on'); btn.classList.toggle('on',el.classList.contains('on')); }
$('bType').onclick=function(){ toggle('pType',this); if($('pType').classList.contains('on')) $('txt').focus(); };
$('bKeys').onclick=function(){ toggle('pKeys',this); };
function sendText(){ var v=$('txt').value; if(!v) return; send({t:'text',text:v}); $('txt').value=''; }
$('bSend').onclick=sendText;
$('txt').addEventListener('keydown',function(e){ if(e.key==='Enter'){ e.preventDefault(); sendText(); } });
[['Esc','esc'],['Tab','tab'],['Win','win'],['Alt+Tab','alt+tab'],['Enter','enter'],['Backspace','backspace'],['Delete','delete'],['Ctrl+C','ctrl+c'],['Ctrl+V','ctrl+v'],['Ctrl+A','ctrl+a'],['Ctrl+Z','ctrl+z'],['Ctrl+S','ctrl+s'],
 ['←','left'],['↑','up'],['↓','down'],['→','right'],['Vol −','volumedown'],['Vol +','volumeup'],['Mute','mute'],['Play/Pause','playpause']].forEach(function(k){
  var b=document.createElement('button'); b.textContent=k[0]; b.onclick=function(){ send({t:'key',key:k[1]}); buzz(); }; $('pKeys').appendChild(b); });

// ── files on the laptop → download to this phone ──
function fmt(n){ if(n==null) return ''; if(n<1024) return n+' B'; if(n<1048576) return Math.round(n/1024)+' KB'; if(n<1073741824) return (n/1048576).toFixed(1)+' MB'; return (n/1073741824).toFixed(2)+' GB'; }
var parentDir='';
function openFiles(dir){
  $('files').classList.add('on'); $('fp').textContent=dir||'Your folders';
  fetch('/files?'+Q+'&dir='+encodeURIComponent(dir||'')).then(function(r){return r.json()}).then(function(j){
    var fl=$('fl'); fl.textContent=''; if(!j.ok){ fl.textContent=j.error||'Could not open that folder'; return; }
    parentDir=j.parent||''; $('fUp').style.visibility=j.dir?'visible':'hidden';
    if(!j.entries.length){ var em=document.createElement('div'); em.className='row'; em.textContent='Empty'; fl.appendChild(em); }
    j.entries.forEach(function(en){
      var r=document.createElement(en.dir?'div':'a'); r.className='row';
      if(!en.dir){ r.href='/download?'+Q+'&path='+encodeURIComponent(en.path); r.setAttribute('download',en.name); } else r.onclick=function(){ openFiles(en.path); };
      var n=document.createElement('span'); n.className='n'; n.textContent=(en.dir?'\\uD83D\\uDCC1 ':'')+en.name;
      var s=document.createElement('span'); s.className='s'; s.textContent=en.dir?'':fmt(en.size); r.appendChild(n); r.appendChild(s); fl.appendChild(r); });
  }).catch(function(){ $('fl').textContent='Lost connection'; });
}
$('bFiles').onclick=function(){ openFiles(''); };
$('fUp').onclick=function(){ openFiles(parentDir); };
$('fClose').onclick=function(){ $('files').classList.remove('on'); };
if(filesOnly){ msg(''); openFiles(''); }
</script></body></html>`;
