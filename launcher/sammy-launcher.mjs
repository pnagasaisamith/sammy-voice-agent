// ─────────────────────────────────────────────────────────────────────────────
// launcher/sammy-launcher.mjs — the small ALWAYS-ON helper that makes "start Sammy from my phone" possible.
//
// Sammy's server can be closed (you forgot to open it, it crashed, the PC just booted). Something has to be running to let you
// start it from outside, and that cannot be Sammy itself. This is that something: a tiny, dependency-free web server that
//   • owns the PUBLIC face of your phone address (Tailscale Funnel / the tunnel point here, not at Sammy),
//   • serves the installable Sammy phone app and the sign-in screen,
//   • lets a SIGNED-IN phone press "Start Sammy" (it spawns `node server.js` in the project folder),
//   • and, while Sammy is running, passes every other request straight through to Sammy's phone bridge.
//
// It listens on 127.0.0.1 only. It can do exactly one privileged thing — start Sammy's server — and only for a phone that holds
// a valid paired-device credential (the same credential the bridge uses). It does not touch the screen, files or missions.
// It is started by Windows when you sign in, if you chose that in Sammy's Settings (Task Scheduler entry "Sammy Launcher").
// ─────────────────────────────────────────────────────────────────────────────
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as APP from '../agent/v3/remoteApp.js';
import * as TUN from '../agent/v3/tunnel.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const settingsFile = () => process.env.SAMMY_REMOTE_SETTINGS || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Sammy', 'remote-settings.json');
const savedSettings = () => { try { const s = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); return s && s.keepOn ? s : null; } catch { return null; } };

/** `node server.js` in the project folder, detached, no window. */
function spawnServer() {
  // Its output goes to data/sammy-server.log: started by the launcher there is no window to read.
  let log = 'ignore';
  try {
    const file = path.join(ROOT, 'data', 'sammy-server.log');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Appended, so a later start does not wipe the reason an earlier one failed.
    let size = 0; try { size = fs.statSync(file).size; } catch { /* first run */ }
    log = fs.openSync(file, size > 1_000_000 ? 'w' : 'a');
  } catch { /* no log, still start */ }
  const c = spawn(process.execPath, ['server.js'], { cwd: ROOT, detached: true, stdio: ['ignore', log, log], windowsHide: true });
  c.on('error', () => {}); c.unref();
  if (typeof log === 'number') try { fs.closeSync(log); } catch { /* */ }
  return c;
}

/** Starts Sammy unless the one started earlier is still booting. A slow boot takes longer than the keeper's two checks, and
 *  four copies were started in two minutes (2026-12-08). Returns false when nothing was started. */
export function createStarter({ spawn: launch, graceMs = 180_000, now = Date.now }) {
  let child = null, at = 0;
  return function start() {
    const booting = child && child.exitCode === null && child.signalCode === null && child.pid && now() - at < graceMs;
    if (booting) return false;
    child = launch(); at = now(); return true;
  };
}
const defaultStartSammy = createStarter({ spawn: spawnServer });

// Node's http response, shaped just enough like Express for APP.handleLogin.
function wrap(res) {
  const w = {
    _status: 200,
    set(k, v) { if (typeof k === 'object') for (const [a, b] of Object.entries(k)) res.setHeader(a, b); else res.setHeader(k, v); return w; },
    status(n) { w._status = n; return w; },
    append(k, v) { const cur = res.getHeader(k); res.setHeader(k, cur ? [].concat(cur, v) : v); return w; },
    json(o) { if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'application/json'); res.statusCode = w._status; res.end(JSON.stringify(o)); return w; },
  };
  return w;
}
const send = (res, code, type, body, headers = {}) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers }); res.end(body); };
const json = (res, code, o) => send(res, code, 'application/json', JSON.stringify(o));
function readJson(req, max = 16_384) {
  return new Promise((resolve) => {
    let b = '', over = false;
    req.on('data', (d) => { if (over) return; b += d; if (b.length > max) { over = true; resolve(null); } });
    req.on('end', () => { if (over) return; try { resolve(b ? JSON.parse(b) : {}); } catch { resolve(null); } });
    req.on('error', () => resolve(null));
  });
}

/** Keeps Sammy running: starts it when nothing has answered on its port for two checks in a row, so a restart in progress
 *  is not doubled. A busy Sammy still holds its port, so a long action never counts as "down". */
export function createKeeper({ isUp, start }) {
  let misses = 0;
  return async function check() {
    if (await isUp()) { misses = 0; return false; }
    if (++misses < 2) return false;
    misses = 0; return start() !== false;
  };
}
const portOpen = (port) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1');
  const done = (up) => { s.destroy(); resolve(up); };
  s.setTimeout(2000, () => done(false)); s.once('connect', () => done(true)); s.once('error', () => done(false));
});

export function createLauncher({ port = Number(process.env.SAMMY_LAUNCHER_PORT || 8796), bridgePort = Number(process.env.SAMMY_REMOTE_PORT || 8790), sammyPort = Number(process.env.PORT || 8787), startSammy = defaultStartSammy, waitSammyMs = 40_000, waitBridgeMs = 45_000 } = {}) {
  const probe = async (p, urlPath) => { try { return (await fetch(`http://127.0.0.1:${p}${urlPath}`, { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; } };
  const bridgeUp = () => probe(bridgePort, '/offline');
  const sammyUp = () => probe(sammyPort, '/api/health');
  let lastStart = 0, starting = null;

  const device = (req) => APP.verifyDevice(APP.cookieFromHeader(req.headers.cookie));
  const secure = (req) => req.headers['x-forwarded-proto'] === 'https' || Boolean(process.env.SAMMY_LAUNCHER_ASSUME_HTTPS);

  function proxy(req, res) {
    const headers = { ...req.headers, host: `127.0.0.1:${bridgePort}`, 'x-forwarded-for': req.headers['x-forwarded-for'] || req.socket.remoteAddress };
    const pr = http.request({ host: '127.0.0.1', port: bridgePort, method: req.method, path: req.url, headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    pr.on('error', () => { if (!res.headersSent) json(res, 503, { ok: false, error: 'sammy_down' }); else res.destroy(); });
    res.on('close', () => pr.destroy());
    req.pipe(pr);
  }

  async function startFlow() {
    if (starting) return starting;                                    // one start at a time, however many taps
    starting = (async () => {
      const wasUp = await sammyUp();
      if (!wasUp) {
        startSammy();
        const end = Date.now() + waitSammyMs; while (Date.now() < end && !(await sammyUp())) await sleep(700);
        if (!(await sammyUp())) return { ok: false, error: 'Sammy did not start within a minute. Open the laptop and check it.' };
      }
      // Sammy brings the phone bridge back itself when you chose "Keep it on". We do not switch remote access on without that
      // earlier decision of yours.
      const end2 = Date.now() + (savedSettings() ? waitBridgeMs : 4000); while (Date.now() < end2 && !(await bridgeUp())) await sleep(800);
      const bridge = await bridgeUp();
      return { ok: true, sammy: true, bridge, started: !wasUp, note: bridge ? undefined : 'Sammy is running, but phone access is not on. Open Settings → Use Sammy from your phone on the laptop once and tick "Keep it on".' };
    })().finally(() => { starting = null; });
    return starting;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x'); const p = url.pathname; const m = req.method;
      // ── public: the app itself (nothing private in any of it) ──
      if (m === 'GET' && p === '/launcher/ping') return json(res, 200, { ok: true, launcher: true });
      if (m === 'GET' && p === '/app') return send(res, 200, 'text/html; charset=utf-8', APP.APP_HTML);
      if (m === 'GET' && p === '/offline') return send(res, 200, 'text/html; charset=utf-8', APP.OFFLINE_HTML);
      if (m === 'GET' && p === '/manifest.webmanifest') return send(res, 200, 'application/manifest+json', JSON.stringify(APP.MANIFEST));
      if (m === 'GET' && p === '/sw.js') return send(res, 200, 'application/javascript', APP.SW_JS, { 'Service-Worker-Allowed': '/', 'Cache-Control': 'no-cache' });
      const icon = { '/icon-192.png': [192, false], '/icon-512.png': [512, false], '/icon-maskable-512.png': [512, true] }[p];
      if (m === 'GET' && icon) return send(res, 200, 'image/png', APP.makeIconPng(icon[0], icon[1]), { 'Cache-Control': 'public, max-age=86400' });
      if (m === 'GET' && p === '/app/auth-info') return json(res, 200, APP.authInfo());
      if (m === 'POST' && p === '/login') {
        const body = await readJson(req); if (!body) return json(res, 400, { ok: false, error: 'Bad request.' });
        return APP.handleLogin({ body }, wrap(res), { secure: secure(req) });
      }
      // ── needs a signed-in phone ──
      const dev = device(req);
      if (m === 'POST' && p === '/launcher/start') {
        if (!dev) return json(res, 401, { ok: false, error: 'Sign in first.' });
        if (Date.now() - lastStart < 8000 && !starting) return json(res, 429, { ok: false, error: 'Starting already — give it a few seconds.' });
        lastStart = Date.now(); return json(res, 200, await startFlow());
      }
      if (m === 'GET' && p === '/launcher/status') {
        if (!dev) return json(res, 401, { ok: false });
        return json(res, 200, { ok: true, sammy: await sammyUp(), bridge: await bridgeUp(), starting: Boolean(starting) });
      }
      if (m === 'POST' && p === '/app/unpair' && !(await bridgeUp())) {
        if (dev) APP.revokeDevice(dev.id);
        res.setHeader('Set-Cookie', 'sammy_dev=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0'); return json(res, 200, { ok: true });
      }
      // ── everything else belongs to Sammy's phone bridge ──
      if (await bridgeUp()) return proxy(req, res);
      if (m === 'GET' && p === '/app/me') {
        if (!dev) return send(res, 401, 'text/plain', 'unauthorized');
        return json(res, 200, { ok: true, name: dev.name, id: dev.id, sammy: false, desktop: false, expiresAt: null });
      }
      return json(res, 503, { ok: false, error: 'sammy_down', explain: 'Sammy is not running on the laptop. Open the Sammy app and press Start.' });
    } catch (e) { try { json(res, 500, { ok: false, error: String(e?.message || e) }); } catch { /* socket gone */ } }
  });
  // The live screen is a WebSocket: pass the upgrade straight through to the bridge, which does the real authentication.
  server.on('upgrade', (req, socket, head) => {
    if (!String(req.url).startsWith('/desktop/ws')) { socket.destroy(); return; }
    const up = net.connect(bridgePort, '127.0.0.1', () => {
      const h = { ...req.headers, host: `127.0.0.1:${bridgePort}`, 'x-forwarded-host': req.headers.host || '' };
      let raw = `${req.method} ${req.url} HTTP/1.1\r\n`; for (const [k, v] of Object.entries(h)) raw += `${k}: ${[].concat(v).join(', ')}\r\n`; raw += '\r\n';
      up.write(raw); if (head && head.length) up.write(head); socket.pipe(up); up.pipe(socket);
    });
    up.on('error', () => socket.destroy()); socket.on('error', () => up.destroy()); socket.on('close', () => up.destroy()); up.on('close', () => socket.destroy());
  });
  return {
    server, startFlow,
    listen: () => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => resolve(server.address().port)); }),
    close: () => new Promise((r) => { try { server.closeAllConnections?.(); } catch { /* */ } server.close(() => r()); }),
  };
}

// Run directly: `node launcher/sammy-launcher.mjs`
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const file = path.join(ROOT, 'data', 'sammy-launcher.log');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { if (fs.statSync(file).size > 200_000) fs.rmSync(file); } catch { /* first run */ }
    const note = (...a) => { try { fs.appendFileSync(file, `${new Date().toISOString()} ${a.map((x) => x?.stack || x).join(' ')}\n`); } catch { /* disk */ } };
    for (const k of ['log', 'error']) { const was = console[k].bind(console); console[k] = (...a) => { note(...a); was(...a); }; }
    process.on('uncaughtException', (e) => console.error('launcher error:', e));
    process.on('unhandledRejection', (e) => console.error('launcher error:', e));
    process.on('exit', (c) => note('launcher stopped, code', c));
  } catch { /* no log, still run */ }
  const L = createLauncher();
  L.listen().then(async (port) => {
    console.log(`Sammy Launcher listening on 127.0.0.1:${port}`);
    // You said yes to "start with Windows": Sammy is started now and started again whenever it stops, with no window.
    // (SAMMY_KEEP_ALIVE=0, or removing "Sammy Launcher" from the Startup folder, turns this off.)
    const wanted = () => {
      if (process.env.SAMMY_KEEP_ALIVE === '0') return false;
      try { return JSON.parse(fs.readFileSync(path.join(process.env.SAMMY_DATA_DIR || path.join(ROOT, 'data'), 'listen-state.json'), 'utf8'))?.consent?.startWithWindows === true; } catch { return false; }
    };
    const sammyPort = Number(process.env.PORT || 8787);
    if (wanted()) {
      if (!(await portOpen(sammyPort))) { defaultStartSammy(); console.log('Started Sammy.'); }
      const check = createKeeper({ isUp: async () => !wanted() || portOpen(sammyPort), start: defaultStartSammy });
      setInterval(() => { check().then((did) => { if (did) console.log('Sammy had stopped; started it again.'); }).catch(() => {}); }, 20_000);
    }
    // If you chose a permanent address + "Keep it on", make sure the public address points at THIS launcher after every boot.
    const s = savedSettings();
    if (s && s.provider === 'funnel') { try { const u = await TUN.startFunnel(port); console.log('Permanent address ready:', u); } catch (e) { console.log('Permanent address not ready:', e?.message || e); } }
  }).catch((e) => { if (e?.code === 'EADDRINUSE') { console.log('Sammy Launcher is already running.'); process.exit(0); } console.error(e); process.exit(1); });
}
