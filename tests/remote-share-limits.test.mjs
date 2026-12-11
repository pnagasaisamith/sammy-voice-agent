// Phase 33: the safety limits on live screen sharing: a frame-rate ceiling, a viewer cap, and auto-off after a quiet spell.
// Limits come from env at import time, so this lives in its own file (own process). Throw-away settings/device files; the banner
// window is replaced by a fake spawner; everything runs on 127.0.0.1.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const PORT = 18794;
process.env.SAMMY_REMOTE_PORT = String(PORT);
process.env.SAMMY_LAUNCHER_PORT = '18898';
process.env.SAMMY_TAILSCALE = path.join(os.tmpdir(), 'sammy-noop-tailscale.mjs'); fs.writeFileSync(process.env.SAMMY_TAILSCALE, '');
process.env.SAMMY_REMOTE_SETTINGS = path.join(os.tmpdir(), 'sammy-limits-settings-test.json');
process.env.SAMMY_REMOTE_STATE = path.join(os.tmpdir(), 'sammy-limits-devices-test.json');
process.env.SAMMY_SHARE_MAX_FPS = '2';
fs.rmSync(process.env.SAMMY_REMOTE_SETTINGS, { force: true }); fs.rmSync(process.env.SAMMY_REMOTE_STATE, { force: true });

const { takeDesktopLock, releaseDesktopLock } = await import('./_desktop-lock.mjs'); await takeDesktopLock();
const R = await import('../agent/v3/remote.js');
const DH = await import('../agent/v3/desktopHelper.js');
const BAN = await import('../agent/v3/screenShareBanner.js');
const win = process.platform === 'win32';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms) => { const e = Date.now() + ms; while (Date.now() < e) { const r = fn(); if (r) return r; await sleep(50); } return null; };
let killed = 0;
BAN.setSpawner(() => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.kill = () => { killed += 1; c.emit('exit'); }; return c; });
test.after(() => { releaseDesktopLock(); R.disableRemote(); DH.stop(); BAN.setSpawner(null); fs.rmSync(process.env.SAMMY_REMOTE_STATE, { force: true }); setTimeout(() => process.exit(0), 1200).unref(); });

async function pair() {
  const p = R.createPairing();
  const r = await fetch(`http://127.0.0.1:${PORT}/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: p.code, name: 'Test phone' }) });
  assert.equal(r.status, 200); return r.headers.get('set-cookie').split(';')[0];
}
async function openWs(cookie) {
  const { default: WS } = await import('ws');
  return new Promise((res, rej) => { const w = new WS(`ws://127.0.0.1:${PORT}/desktop/ws`, { headers: { Origin: `http://127.0.0.1:${PORT}`, Cookie: cookie } }); w.once('open', () => res(w)); w.once('unexpected-response', (_q, x) => rej(Object.assign(new Error('HTTP ' + x.statusCode), { status: x.statusCode }))); w.once('error', rej); });
}

test('the limits are what the status reports', () => {
  assert.equal(R.SHARE_LIMITS.maxFps, 2); assert.equal(R.SHARE_LIMITS.maxViewers, 2); assert.ok(R.SHARE_LIMITS.maxWidth <= 1920);
});

test('the frame rate never exceeds the ceiling, however fast the phone acknowledges', { skip: !win && 'Windows only', timeout: 120_000 }, async () => {
  const r = await R.enableRemote({ bindHost: '127.0.0.1', desktop: true, hours: 1 }); assert.equal(r.ok, true);
  const w = await openWs(await pair()); let n = 0; const stamps = [];
  w.on('message', (d, bin) => { if (bin) { n++; stamps.push(Date.now()); w.send('{"t":"ack"}'); } });   // ack at once: the PC alone sets the pace
  assert.ok(await waitFor(() => n >= 2, 45_000), 'frames flow');
  const from = n, t0 = Date.now(); await sleep(4000);
  const rate = (n - from) / ((Date.now() - t0) / 1000);
  assert.ok(rate <= 2.6, `measured ${rate.toFixed(2)} fps with a ceiling of 2`);
  w.close(); await sleep(300);
});

test('a third viewer is refused (memory/CPU guard)', { skip: !win && 'Windows only', timeout: 120_000 }, async () => {
  const cookie = await pair(); const a = await openWs(cookie), b = await openWs(cookie);
  await assert.rejects(() => openWs(cookie), (e) => e.status === 503);
  a.terminate(); b.terminate(); await sleep(300);
});

test('auto-off: with nobody watching, the screen switch turns itself off after the idle limit and the bar is gone', { skip: !win && 'Windows only', timeout: 120_000 }, async () => {
  R.disableRemote(); await sleep(500); killed = 0; R.SHARE_LIMITS.idleMs = 2500;   // shortened for the test; the real default is 15 minutes
  const r = await R.enableRemote({ bindHost: '127.0.0.1', desktop: true, hours: 1 }); assert.equal(r.ok, true); assert.equal(R.remoteStatus().desktop, true);
  assert.ok(await waitFor(() => R.remoteStatus().desktop === false, 45_000), 'screen sharing switched itself off');
  assert.equal(R.remoteStatus().enabled, true, 'phone access itself is untouched');
  assert.equal(R.remoteStatus().sharing.active, false);
});
