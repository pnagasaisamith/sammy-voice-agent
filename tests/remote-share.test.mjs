// Phase 33 (live screen on the phone): the rules around sharing, not the capture itself (remote-desktop.test.mjs covers that).
//   off by default Â· LAN/Tailscale only unless a tunnel is switched on Â· paired phones only Â· a "screen is shared" bar with one-click
//   stop Â· streaming stops when the phone goes away Â· nothing is written to disk.
// The always-on-top bar is replaced by a fake spawner here, so no window opens. Everything runs on 127.0.0.1 with throw-away
// settings/device files: the user's real saved settings and paired phones are never touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const PORT = 18793;
process.env.SAMMY_REMOTE_PORT = String(PORT);
process.env.SAMMY_LAUNCHER_PORT = '18899';
process.env.SAMMY_TAILSCALE = path.join(os.tmpdir(), 'sammy-noop-tailscale.mjs'); fs.writeFileSync(process.env.SAMMY_TAILSCALE, '');
process.env.SAMMY_REMOTE_SETTINGS = path.join(os.tmpdir(), 'sammy-share-settings-test.json');
process.env.SAMMY_REMOTE_STATE = path.join(os.tmpdir(), 'sammy-share-devices-test.json');
fs.rmSync(process.env.SAMMY_REMOTE_SETTINGS, { force: true }); fs.rmSync(process.env.SAMMY_REMOTE_STATE, { force: true });

const { takeDesktopLock, releaseDesktopLock } = await import('./_desktop-lock.mjs'); await takeDesktopLock();
const R = await import('../agent/v3/remote.js');
const DH = await import('../agent/v3/desktopHelper.js');
const BAN = await import('../agent/v3/screenShareBanner.js');
const A = await import('../agent/v3/remoteApp.js');
const win = process.platform === 'win32';
const base = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms) => { const e = Date.now() + ms; while (Date.now() < e) { const r = fn(); if (r) return r; await sleep(50); } return null; };

// fake banner process: records show/kill and lets the test "click" Stop
let shown = 0, killed = 0, fake = null;
BAN.setSpawner((who) => {
  shown += 1; const c = new EventEmitter(); c.who = who; c.stdout = new EventEmitter(); c.kill = () => { killed += 1; c.emit('exit'); }; fake = c; return c;
});

test.after(() => { releaseDesktopLock(); R.disableRemote(); DH.stop(); BAN.setSpawner(null); fs.rmSync(process.env.SAMMY_REMOTE_STATE, { force: true }); setTimeout(() => process.exit(0), 1200).unref(); });

const off = async () => { R.disableRemote(); await sleep(600); };   // let fetch drop the keep-alive sockets the old listener just closed
async function pair() {
  const p = R.createPairing(); assert.equal(p.ok, true, JSON.stringify(p));
  assert.ok(p.link.startsWith(`http://127.0.0.1:${PORT}/app?pair=`), 'LAN pairing link points at the private address: ' + p.link);
  const r = await fetch(`${base}/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: p.code, name: 'Test phone' }) });
  assert.equal(r.status, 200); return r.headers.get('set-cookie').split(';')[0];
}

test('off by default; a plain enable is LAN-only with no tunnel and no screen', async () => {
  assert.equal(R.remoteStatus().enabled, false); assert.equal(R.remoteStatus().exposure, null);
  const r = await R.enableRemote({ bindHost: '127.0.0.1' });
  assert.equal(r.ok, true); assert.equal(r.exposure, 'lan'); assert.match(r.exposureText, /Local network only/);
  assert.equal(r.tunnelMode, false); assert.equal(r.desktop, false); assert.equal(r.sharing.active, false);
  await off();
});

test('a tunnel is labelled PUBLIC in the status (both providers), and it is never reached by default', async () => {
  const r = await R.enableRemote({ tunnel: 'funnel', skipTunnel: true, hours: 1 });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.exposure, 'public'); assert.match(r.exposureText, /PUBLIC INTERNET.*Tailscale Funnel/);
  await off();
  const c = await R.enableRemote({ tunnel: 'cloudflare', skipTunnel: true, hours: 1 });
  assert.equal(c.exposure, 'public'); assert.match(c.exposureText, /Cloudflare/);
  await off();
  assert.equal(fs.existsSync(process.env.SAMMY_REMOTE_SETTINGS), false, 'nothing is saved unless the user asked to keep it on');
});

test('LAN: the token alone never opens the screen; a paired phone does; unpairing closes it', { skip: !win && 'Windows only', timeout: 120_000 }, async () => {
  const r = await R.enableRemote({ bindHost: '127.0.0.1', desktop: true, hours: 1 }); assert.equal(r.ok, true);
  const tok = new URL(r.url).searchParams.get('t');
  const bare = await fetch(`${base}/desktop/frame.jpg?t=${tok}`); assert.equal(bare.status, 403); assert.equal((await bare.json()).error, 'pair_required');
  const cookie = await pair();
  const ok = await fetch(`${base}/desktop/frame.jpg?w=320&q=40`, { headers: { Cookie: cookie } });     // cookie only, no token: a paired phone is enough
  assert.equal(ok.status, 200); assert.equal(ok.headers.get('content-type'), 'image/jpeg');
  A.revokeDevice(A.listDevices()[0].id);
  assert.equal((await fetch(`${base}/desktop/frame.jpg?t=${tok}`, { headers: { Cookie: cookie } })).status, 403, 'a removed phone is refused at once');
  await off();
});

test('while a phone watches: status says so, the PC bar appears; Stop (bar or API) ends it and refuses a reconnect', { skip: !win && 'Windows only', timeout: 150_000 }, async () => {
  shown = 0; killed = 0;
  const r = await R.enableRemote({ bindHost: '127.0.0.1', desktop: true, hours: 1 }); assert.equal(r.ok, true);
  const cookie = await pair();
  assert.equal(R.remoteStatus().sharing.active, false, 'nothing shared until a phone actually watches');
  const { default: WS } = await import('ws');
  const open = (h = {}) => new Promise((res, rej) => { const w = new WS(`ws://127.0.0.1:${PORT}/desktop/ws`, { headers: { Origin: `http://127.0.0.1:${PORT}`, ...h } }); w.once('open', () => res(w)); w.once('unexpected-response', (_q, x) => rej(Object.assign(new Error('HTTP ' + x.statusCode), { status: x.statusCode }))); w.once('error', rej); });
  const w = await open({ Cookie: cookie }); const frames = []; w.on('message', (d, bin) => { if (bin) { frames.push(1); w.send('{"t":"ack"}'); } });
  assert.ok(await waitFor(() => frames.length >= 2, 45_000), 'frames flow');
  assert.equal(R.remoteStatus().sharing.active, true); assert.equal(R.remoteStatus().sharing.viewer, 'Test phone'); assert.equal(R.remoteStatus().streaming, true);
  assert.ok(await waitFor(() => shown === 1, 3000), 'the "your screen is shared" bar was shown on this PC'); assert.equal(fake.who, 'Test phone');

  // the user clicks "Stop sharing" on the bar
  fake.stdout.emit('data', Buffer.from('STOP\n'));
  assert.ok(await waitFor(() => w.readyState === 3, 5000), 'the live view is closed'); assert.equal(R.remoteStatus().sharing.active, false); assert.equal(R.remoteStatus().desktop, false);
  assert.ok(killed >= 1, 'the bar is removed');
  await assert.rejects(() => open({ Cookie: cookie }), (e) => e.status === 401, 'a reconnect is refused');
  assert.equal((await fetch(`${base}/desktop/frame.jpg`, { headers: { Cookie: cookie } })).status, 403);
  assert.equal(R.remoteStatus().enabled, true, 'phone access itself stays on; only the screen switch went off');
  await off();
});

test('the Stop API (the dashboard button) does the same', { skip: !win && 'Windows only', timeout: 120_000 }, async () => {
  const r = await R.enableRemote({ bindHost: '127.0.0.1', desktop: true, hours: 1 }); assert.equal(r.ok, true);
  const cookie = await pair();
  const res = await fetch(`${base}/desktop/stream?fps=5&w=320&q=40`, { headers: { Cookie: cookie } }); assert.equal(res.status, 200);
  const rd = res.body.getReader(); await rd.read();
  assert.equal(R.remoteStatus().sharing.active, true);
  const s = R.stopSharing('test'); assert.equal(s.stopped, true);
  const end = await Promise.race([(async () => { try { for (;;) { const { done } = await rd.read(); if (done) return 'ended'; } } catch { return 'ended'; } })(), sleep(5000).then(() => 'hung')]);
  assert.equal(end, 'ended', 'the MJPEG stream is cut'); assert.equal(R.remoteStatus().sharing.active, false);
  await off();
});

test('a phone that vanishes without saying goodbye stops the stream within seconds, and the bar goes away', { skip: !win && 'Windows only', timeout: 150_000 }, async () => {
  shown = 0; killed = 0;
  const r = await R.enableRemote({ bindHost: '127.0.0.1', desktop: true, hours: 1 }); assert.equal(r.ok, true);
  const cookie = await pair();
  const { default: WS } = await import('ws');
  const w = await new Promise((res, rej) => { const x = new WS(`ws://127.0.0.1:${PORT}/desktop/ws`, { headers: { Origin: `http://127.0.0.1:${PORT}`, Cookie: cookie } }); x.once('open', () => res(x)); x.once('error', rej); });
  let n = 0; w.on('message', (d, bin) => { if (bin) n++; });
  assert.ok(await waitFor(() => n >= 1, 45_000)); assert.equal(R.remoteStatus().sharing.active, true);
  w._socket.pause();                                   // the phone drops off Wi-Fi: no pong, no ack, no close frame
  const gone = await waitFor(() => R.remoteStatus().sharing.active === false, 30_000);
  assert.ok(gone, 'sharing ended by itself after the phone went silent');
  assert.ok(await waitFor(() => killed >= 1, 4000), 'and the bar was removed');
  try { w.terminate(); } catch { /* */ }
  await off();
});

test('nothing is recorded: the capture helper and the bridge never write frames to disk', () => {
  const ps = fs.readFileSync(new URL('../scripts/desktop-helper.ps1', import.meta.url), 'utf8');
  assert.doesNotMatch(ps, /WriteAllBytes|Out-File|Set-Content|Add-Content|\[IO\.File\]|\[System\.IO\.File\]|New-Item|Copy-Item/i, 'the helper has no file writes');
  assert.match(ps, /MemoryStream/, 'frames are encoded into memory');
  const bridge = fs.readFileSync(new URL('../agent/v3/remote.js', import.meta.url), 'utf8');
  const frameCode = bridge.slice(bridge.indexOf('// â•â• Live screen + input over ONE WebSocket'), bridge.indexOf('/** A one-time code (and a link'));
  assert.doesNotMatch(frameCode, /writeFile|createWriteStream|appendFile/, 'the live-view code writes nothing');
  const dh = fs.readFileSync(new URL('../agent/v3/desktopHelper.js', import.meta.url), 'utf8');
  assert.doesNotMatch(dh, /writeFile|createWriteStream|appendFile/);
});

