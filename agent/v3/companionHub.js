// agent/v3/companionHub.js — server side of Sammy Companion (Phase 17).
// A WebSocket server bound to 127.0.0.1 ONLY. The browser extension connects, proves it knows the pairing
// code in its first message, and from then on Sammy sends it {id, op, ...} commands and awaits {id, ...}.
// Page text coming back is UNTRUSTED data: tools wrap it, and nothing here interprets it.
import { WebSocketServer } from 'ws';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_PORT = 8795;

function codeFile() { return path.join(os.homedir(), '.sammy', 'companion.json'); }

/** Load (or create once) the pairing code. Stored outside the repo. */
export function loadPairingCode(file = codeFile()) {
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); if (typeof j.code === 'string' && j.code.length >= 6) return j.code; } catch { /* create */ }
  const code = crypto.randomBytes(5).toString('hex').toUpperCase(); // 10 hex chars
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ code }), 'utf8'); } catch { /* in-memory only */ }
  return code;
}

const safeEq = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

export function createHub({ code, port = DEFAULT_PORT, host = '127.0.0.1', timeoutMs = 15_000 } = {}) {
  let wss = null;
  /** @type {Map<string, {ws:any, browser:string, version:string, since:number}>} */
  const clients = new Map();
  const pending = new Map();
  let seq = 0;
  let listeningPort = null;

  function start() {
    if (wss) return Promise.resolve(listeningPort);
    return new Promise((resolve, reject) => {
      wss = new WebSocketServer({ host, port, path: '/companion', maxPayload: 4 * 1024 * 1024 });
      wss.on('listening', () => { listeningPort = wss.address().port; resolve(listeningPort); });
      wss.on('error', (e) => { if (!listeningPort) { wss = null; reject(e); } });
      wss.on('connection', (ws, req) => {
        // A web page can open ws://127.0.0.1 too; only an extension origin (or no origin) may even try.
        const origin = req.headers.origin || '';
        if (origin && !/^(chrome|moz|edge)-extension:\/\//.test(origin)) { ws.close(4403, 'origin not allowed'); return; }
        let authed = false; let id = null;
        const killer = setTimeout(() => { if (!authed) ws.close(4401, 'no hello'); }, 5000);
        ws.on('message', (raw) => {
          let m; try { m = JSON.parse(String(raw)); } catch { return; }
          if (!authed) {
            if (m?.type === 'hello' && safeEq(m.code ?? '', code)) {
              authed = true; clearTimeout(killer);
              id = `${String(m.browser || 'browser').replace(/[^a-z0-9_-]/gi, '').slice(0, 20) || 'browser'}#${++seq}`;
              // Same-browser reconnects replace the stale socket.
              for (const [k, c] of clients) if (c.browser === (m.browser || 'browser')) { try { c.ws.close(); } catch { /* ignore */ } clients.delete(k); }
              clients.set(id, { ws, browser: String(m.browser || 'browser'), version: String(m.version || ''), since: Date.now() });
              ws.send(JSON.stringify({ type: 'welcome', id }));
            } else { ws.close(4401, 'bad pairing code'); }
            return;
          }
          if (m?.type === 'pong') return;
          const p = pending.get(m?.id);
          if (p) { pending.delete(m.id); clearTimeout(p.timer); const { id: _i, ...rest } = m; p.resolve(rest); }
        });
        ws.on('close', () => { clearTimeout(killer); if (id) clients.delete(id); });
        ws.on('error', () => {});
      });
      wss._ping = setInterval(() => { for (const c of clients.values()) { try { c.ws.send('{"type":"ping"}'); } catch { /* ignore */ } } }, 20_000);
      wss._ping.unref?.();
    });
  }

  function stop() {
    if (!wss) return Promise.resolve();
    clearInterval(wss._ping);
    for (const c of clients.values()) { try { c.ws.terminate(); } catch { /* ignore */ } }
    clients.clear();
    const w = wss; wss = null; listeningPort = null;
    return new Promise((r) => w.close(() => r()));
  }

  const status = () => ({
    listening: Boolean(wss), port: listeningPort,
    browsers: [...clients.entries()].map(([id, c]) => ({ id, browser: c.browser, version: c.version, connectedForMs: Date.now() - c.since })),
  });

  /** Send one command. `browser` picks 'chrome' | 'edge'; omitted = the first connected. */
  function send(op, args = {}, { browser = null } = {}) {
    const entries = [...clients.values()].filter((c) => !browser || c.browser === browser);
    const c = entries[0];
    if (!c) return Promise.resolve({ ok: false, notConnected: true, error: browser ? `${browser} has no Sammy Companion connected` : 'no browser has Sammy Companion connected' });
    const id = ++seq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { pending.delete(id); resolve({ ok: false, error: `browser did not answer ${op} in ${timeoutMs}ms` }); }, timeoutMs);
      pending.set(id, { resolve, timer });
      try { c.ws.send(JSON.stringify({ id, op, ...args })); } catch (e) { pending.delete(id); clearTimeout(timer); resolve({ ok: false, error: String(e?.message || e) }); }
    });
  }

  return { start, stop, status, send };
}

// ── Process-wide singleton used by the tools and routes ─────────────────────
let shared = null;
export function getHub() {
  if (!shared) shared = createHub({ code: loadPairingCode(), port: Number(process.env.SAMMY_COMPANION_PORT) || DEFAULT_PORT });
  return shared;
}
export function pairingCode() { return loadPairingCode(); }
