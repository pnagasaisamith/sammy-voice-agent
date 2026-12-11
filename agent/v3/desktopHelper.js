// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/desktopHelper.js — the live screen + input behind "control my laptop from my phone".
//
// Owns ONE long-running PowerShell process (scripts/desktop-helper.ps1) and gives the phone bridge four things:
//   frame()   a JPEG of the primary screen          input()  mouse / keyboard / text events
//   info()    the screen size                       stop()   shut the helper down
//
// Safety boundary: this module has NO network surface. It is only imported by agent/v3/remote.js, whose routes sit
// behind the token gate and the explicit "Allow remote screen and control" switch. The helper exits on its own after
// a period with no requests, so a forgotten session does not leave a capture process running.
// Windows only (it drives user32 / GDI). Elsewhere every call returns a plain "not supported" error.
// ─────────────────────────────────────────────────────────────────────────────
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'desktop-helper.ps1');
const IDLE_MS = 45_000;
// Full path, like actionEngine.js: a bare "powershell.exe" fails on machines whose PATH lost System32\WindowsPowerShell.
const PS_EXE = process.env.SystemRoot ? `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : 'powershell.exe';

let proc = null, ready = null, buf = '', seq = 0, idleT = null;
const pending = new Map();
let inflightFrame = null;

export const supported = () => process.platform === 'win32';

function failAll(why) { for (const [, p] of pending) p.reject(new Error(why)); pending.clear(); }

function start() {
  if (proc) return ready;
  buf = '';
  proc = spawn(PS_EXE, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  ready = new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('the screen helper did not start within 20s')), 20_000);
    proc.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
        if (line === 'READY') { clearTimeout(to); resolve(); continue; }
        const m = line.match(/^(\d+) (OK|ERR)(?: (.*))?$/); if (!m) continue;
        const p = pending.get(Number(m[1])); if (!p) continue;
        pending.delete(Number(m[1]));
        if (m[2] === 'OK') p.resolve(m[3] || ''); else p.reject(new Error(m[3] || 'helper error'));
      }
    });
    proc.on('error', (e) => { clearTimeout(to); reject(e); });
    proc.on('exit', () => { clearTimeout(to); proc = null; ready = null; failAll('the screen helper stopped'); reject(new Error('the screen helper stopped')); });
  });
  ready.catch(() => {});                                   // surfaced to callers through call()
  proc.stderr.on('data', () => {});                        // never let stderr back-pressure the helper
  proc.stdin.on('error', () => {});                        // a helper that died must not crash the server with EPIPE
  return ready;
}

function touch() { clearTimeout(idleT); idleT = setTimeout(() => stop(), IDLE_MS); idleT.unref?.(); }

async function call(line, timeoutMs = 10_000) {
  if (!supported()) throw new Error('Remote screen control is only available on Windows.');
  await start(); touch();
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const to = setTimeout(() => { pending.delete(id); reject(new Error('the screen helper timed out')); }, timeoutMs);
    pending.set(id, { resolve: (v) => { clearTimeout(to); resolve(v); }, reject: (e) => { clearTimeout(to); reject(e); } });
    try { proc.stdin.write(`${id} ${line}\n`); } catch (e) { pending.delete(id); clearTimeout(to); reject(e); }
  });
}

export function stop() {
  clearTimeout(idleT); idleT = null;
  if (!proc) return;
  try { proc.stdin.write(`${++seq} quit\n`); } catch { /* gone */ }
  const p = proc; setTimeout(() => { try { p.kill(); } catch { /* gone */ } }, 800).unref?.();
  proc = null; ready = null; failAll('stopped');
}

export async function info() {
  const [w, h] = (await call('info')).split(' ').map(Number);
  return { width: w, height: h };
}

/** Latest frame as { jpeg:Buffer, width, height, cursor:{x,y} }. Concurrent callers share one capture. */
export function frame({ width = 960, quality = 55 } = {}) {
  if (inflightFrame) return inflightFrame;
  inflightFrame = (async () => {
    try {
      const r = await call(`frame ${Math.round(width)} ${Math.round(quality)}`, 12_000);
      const [w, h, cx, cy, b64] = r.split(' ');
      return { jpeg: Buffer.from(b64, 'base64'), width: Number(w), height: Number(h), cursor: { x: Number(cx), y: Number(cy) } };
    } finally { inflightFrame = null; }
  })();
  return inflightFrame;
}

const frac = (n) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1) ? n.toFixed(5) : null;
const BTN = (b) => (b === 'R' ? 'R' : 'L');
// Allowed key names/combos are re-validated here so nothing but plain tokens ever reaches the helper's command line.
const KEY_OK = /^[a-z0-9]+(\+[a-z0-9]+){0,3}$/i;

/**
 * One input event from the phone. Everything is validated and re-encoded; the helper only ever sees fixed commands
 * with numbers in [0,1] and base64 text, never a string the phone composed.
 * ev: { t:'move'|'down'|'up'|'click'|'rclick'|'dbl'|'wheel'|'key'|'text', x,y (0..1), steps, key, text }
 */
export async function input(ev = {}) {
  const t = String(ev.t || '');
  if (['move', 'down', 'up', 'click', 'rclick', 'dbl'].includes(t)) {
    const x = frac(ev.x), y = frac(ev.y);
    if (x == null || y == null) throw new Error('x and y must be numbers between 0 and 1');
    const btn = BTN(ev.button);
    if (t === 'move') return call(`move ${x} ${y}`);
    if (t === 'down') return call(`down ${x} ${y} ${btn}`);
    if (t === 'up') return call(`up ${x} ${y} ${btn}`);
    return call(`click ${x} ${y} ${t === 'rclick' ? 'R' : t === 'dbl' ? 'D' : 'L'}`);
  }
  // Trackpad-style input: relative moves (fractions of the screen, -1..1) and clicks at wherever the pointer already is.
  if (t === 'rmove') {
    const x = Number(ev.x), y = Number(ev.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 1 || Math.abs(y) > 1) throw new Error('x and y must be between -1 and 1');
    return call(`rmove ${x.toFixed(5)} ${y.toFixed(5)}`);
  }
  if (t === 'tap' || t === 'rtap' || t === 'dtap') return call(`press ${t === 'rtap' ? 'R' : t === 'dtap' ? 'D' : 'L'}`);
  if (t === 'pdown') return call('hold L');
  if (t === 'pup') return call('release L');
  if (t === 'wheel') { const n = Math.round(Number(ev.steps)); if (!Number.isFinite(n) || !n) throw new Error('steps must be a non-zero number'); return call(`wheel ${Math.max(-30, Math.min(30, n))}`); }
  if (t === 'key') { const k = String(ev.key || ''); if (!KEY_OK.test(k)) throw new Error('that key name is not allowed'); return call(`key ${k.toLowerCase()}`); }
  if (t === 'text') { const s = String(ev.text ?? ''); if (!s || s.length > 2000) throw new Error('text must be 1–2000 characters'); return call(`text ${Buffer.from(s, 'utf8').toString('base64')}`); }
  throw new Error('unknown input type');
}

/** Test/diagnostic: where the pointer is, in physical pixels. */
export async function pointerPosition() { const [x, y] = (await call('pos')).split(' ').map(Number); return { x, y }; }
