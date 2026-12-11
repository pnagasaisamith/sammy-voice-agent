// Phone bridge — remote screen, control and files (agent/v3/remote.js + desktopHelper.js).
//
// Pure parts (Tailscale-only address rule, file allow-list) are tested directly. The rest starts the REAL listener on
// 127.0.0.1 with a REAL PowerShell capture helper, and talks to it over HTTP: token gate, lockout, the switch that
// keeps screen control off unless chosen, a live JPEG, an MJPEG stream, pointer input read back from Windows, file
// listing/download and traversal refusal.
//
// NOT proven here: a phone actually reaching this PC over Tailscale (needs the phone and Windows Firewall), touch
// gestures in a phone browser, or behaviour while Windows is locked. The pointer test moves the real mouse for a
// moment and puts it back; it never clicks or types.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = 18790;
process.env.SAMMY_REMOTE_PORT = String(PORT);
process.env.SAMMY_LAUNCHER_PORT = '18899';        // never the real launcher
process.env.SAMMY_TAILSCALE = path.join(os.tmpdir(), 'sammy-noop-tailscale.mjs'); fs.writeFileSync(process.env.SAMMY_TAILSCALE, '');   // tests must NEVER reach the real Tailscale (stopFunnel would switch off the user's live address)
process.env.SAMMY_REMOTE_SETTINGS = path.join(os.tmpdir(), 'sammy-rd-settings-test.json');   // nor the real saved settings
process.env.SAMMY_REMOTE_STATE = path.join(os.tmpdir(), 'sammy-rd-devices-test.json');          // nor the real paired phones
fs.rmSync(process.env.SAMMY_REMOTE_STATE, { force: true }); fs.rmSync(process.env.SAMMY_REMOTE_SETTINGS, { force: true });   // a crashed earlier run must not leave a full phone list behind
const FILES = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-rd-files-'));
process.env.SAMMY_REMOTE_FILE_ROOTS = FILES;
fs.writeFileSync(path.join(FILES, 'hello.txt'), 'hello from the laptop');
fs.writeFileSync(path.join(FILES, '.env'), 'SECRET=1');
fs.mkdirSync(path.join(FILES, 'sub')); fs.writeFileSync(path.join(FILES, 'sub', 'inner.txt'), 'inner');

const { takeDesktopLock, releaseDesktopLock } = await import('./_desktop-lock.mjs'); await takeDesktopLock();
const R = await import('../agent/v3/remote.js');
const DH = await import('../agent/v3/desktopHelper.js');
const win = process.platform === 'win32';
const base = `http://127.0.0.1:${PORT}`;
let tok = '';
let cookie = '';   // a PAIRED phone's credential: the screen needs one in every mode
const get = (p, t = tok) => fetch(`${base}${p}${p.includes('?') ? '&' : '?'}t=${t}`, { headers: cookie ? { Cookie: cookie } : {} });
async function pairPhone() {
  const p = R.createPairing(); assert.equal(p.ok, true, JSON.stringify(p));
  const r = await fetch(`${base}/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: p.code, name: 'Test phone' }) });
  assert.equal(r.status, 200); cookie = r.headers.get('set-cookie').split(';')[0];
}

test.after(() => { releaseDesktopLock(); R.disableRemote(); DH.stop(); fs.rmSync(FILES, { recursive: true, force: true }); setTimeout(() => process.exit(0), 300).unref(); });

// ── pure ─────────────────────────────────────────────────────────────────────
test('tailscaleAddress only trusts an interface actually named Tailscale', () => {
  const ni = (address, family = 'IPv4') => [{ address, family, internal: false }];
  assert.equal(R.tailscaleAddress({ Tailscale: ni('100.64.0.10'), 'Wi-Fi': ni('192.168.1.5') }), '100.64.0.10');
  assert.equal(R.tailscaleAddress({ tailscale0: ni('100.64.0.7') }), '100.64.0.7');
  assert.equal(R.tailscaleAddress({ 'Cellular': ni('100.70.1.2') }), null, 'a carrier CGNAT address is NOT a private tailnet');
  assert.equal(R.tailscaleAddress({ Tailscale: ni('192.168.0.9') }), null, 'must also be in 100.64.0.0/10');
  assert.equal(R.tailscaleAddress({ Tailscale: ni('fd7a::1', 'IPv6') }), null);
  assert.equal(R.tailscaleAddress({}), null);
});

test('resolveAllowed keeps the phone inside the allowed folders', () => {
  const roots = [FILES];
  assert.ok(R.resolveAllowed(path.join(FILES, 'hello.txt'), roots));
  assert.ok(R.resolveAllowed(path.join(FILES, 'sub'), roots));
  assert.equal(R.resolveAllowed(path.join(FILES, '..'), roots), null, 'parent of a root');
  assert.equal(R.resolveAllowed(path.join(FILES, 'sub', '..', '..', 'x'), roots), null, 'traversal');
  assert.equal(R.resolveAllowed(os.homedir(), roots), null, 'the home folder itself is not a root');
  assert.equal(R.resolveAllowed(process.env.SystemRoot || '/etc', roots), null);
  assert.equal(R.resolveAllowed(path.join(FILES, '.env'), roots), null, 'secret file names are refused');
  assert.equal(R.resolveAllowed(path.join(FILES, 'nope.txt'), roots), null, 'missing');
  const link = path.join(FILES, 'escape');
  try { fs.symlinkSync(os.homedir(), link, 'junction'); assert.equal(R.resolveAllowed(link, roots), null, 'a link out of the root'); fs.rmSync(link, { force: true }); } catch { /* cannot create links here — skipped */ }
});

// ── the listener: gate, switch, lockout ──────────────────────────────────────
test('anywhere mode refuses to start without Tailscale instead of falling back to the LAN', async () => {
  if (R.tailscaleAddress()) return;            // this PC has Tailscale; the refusal path is covered by the pure test above
  const r = await R.enableRemote({ anywhere: true });
  assert.equal(r.ok, false); assert.equal(r.error, 'no_tailscale');
  assert.equal(R.remoteStatus().enabled, false);
});

test('without the screen switch, the token alone does not open the desktop routes', async () => {
  const r = await R.enableRemote({ bindHost: '127.0.0.1', desktop: false });
  assert.equal(r.ok, true, JSON.stringify(r)); tok = new URL(r.url).searchParams.get('t');
  assert.equal(R.remoteStatus().desktop, false);
  assert.equal((await fetch(`${base}/`)).status, 401, 'no token');
  assert.equal((await get('/', 'wrong')).status, 401, 'wrong token');
  assert.equal((await get('/')).status, 200, 'right token');
  for (const p of ['/desktop', '/desktop/info', '/desktop/frame.jpg', '/files', '/download?path=x']) assert.equal((await get(p)).status, 403, p);
  assert.equal((await fetch(`${base}/desktop/input?t=${tok}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"t":"move","x":0.5,"y":0.5}' })).status, 403);
  const h = (await get('/')).headers; assert.equal(h.get('cache-control'), 'no-store'); assert.equal(h.get('referrer-policy'), 'no-referrer');
});

test('twenty wrong tokens lock that address out, even for the right token', async () => {
  for (let i = 0; i < 20; i++) await get('/', 'bad' + i);
  assert.equal((await get('/')).status, 429);
  R.disableRemote();                           // a new session resets the lockout
  await new Promise((r) => setTimeout(r, 500)); // let fetch drop the keep-alive sockets the old listener just closed
});

// ── screen, input, files (needs Windows) ─────────────────────────────────────
test('switching screen control on gives a live JPEG, a stream, pointer input and files', { skip: !win && 'Windows only', timeout: 90_000 }, async () => {
  const r = await R.enableRemote({ bindHost: '127.0.0.1', desktop: true, hours: 1 });
  assert.equal(r.ok, true, JSON.stringify(r)); tok = new URL(r.url).searchParams.get('t');
  const unpaired = await get('/desktop/info'); assert.equal(unpaired.status, 403); assert.equal((await unpaired.json()).error, 'pair_required', 'the session token alone never opens the screen');
  await pairPhone();
  const st = R.remoteStatus(); assert.equal(st.desktop, true); assert.equal(st.exposure, 'lan'); assert.ok(Date.parse(st.expiresAt) > Date.now());
  assert.equal(JSON.stringify(st).includes(tok), true, 'the url carries the token (that is the point)…');
  assert.equal(JSON.stringify(st.recent).includes(tok), false, '…but the activity log never does');

  const page = await (await get('/desktop')).text(); assert.match(page, /Sammy · Screen/); assert.match(page, /\/desktop\/ws/); assert.match(page, /Touch: Pad/);
  const info = await (await get('/desktop/info')).json(); assert.ok(info.ok && info.width > 400 && info.height > 300);

  const f = Buffer.from(await (await get('/desktop/frame.jpg?w=640&q=40')).arrayBuffer());
  assert.equal(f[0], 0xff); assert.equal(f[1], 0xd8); assert.ok(f.length > 2000, 'a real image, not an empty file: ' + f.length);

  // MJPEG: read until one complete part has arrived
  const res = await get('/desktop/stream?w=480&q=40&fps=8'); assert.match(res.headers.get('content-type'), /multipart\/x-mixed-replace/);
  const rd = res.body.getReader(); let got = Buffer.alloc(0); const t0 = Date.now();
  while (Date.now() - t0 < 20_000) { const { value, done } = await rd.read(); if (done) break; got = Buffer.concat([got, Buffer.from(value)]); if (got.includes(Buffer.from('\r\n--sammyframe')) || (got.length > 5000 && got.indexOf(Buffer.from([0xff, 0xd9])) > 0)) break; }
  await rd.cancel(); assert.ok(got.toString('latin1').startsWith('--sammyframe')); assert.ok(got.includes(Buffer.from([0xff, 0xd8])), 'a JPEG inside the stream');

  // pointer: move, read back from Windows, restore (never clicks or types)
  const before = await DH.pointerPosition();
  const mv = await fetch(`${base}/desktop/input?t=${tok}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ t: 'move', x: 0.25, y: 0.75 }) });
  assert.equal(mv.status, 200);
  const after = await DH.pointerPosition();
  assert.ok(Math.abs(after.x - info.width * 0.25) <= 2 && Math.abs(after.y - info.height * 0.75) <= 2, JSON.stringify({ after, info }));
  await DH.input({ t: 'move', x: before.x / info.width, y: before.y / info.height });
  for (const bad of [{ t: 'move', x: 5, y: 0 }, { t: 'key', key: 'ctrl+;x' }, { t: 'nope' }, { t: 'text', text: '' }]) {
    const b = await fetch(`${base}/desktop/input?t=${tok}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(bad) });
    assert.equal(b.status, 400, JSON.stringify(bad));
  }

  // files
  const top = await (await get('/files')).json(); assert.ok(top.entries.some((e) => path.resolve(e.path) === path.resolve(FILES)));
  const ls = await (await get('/files?dir=' + encodeURIComponent(FILES))).json();
  const names = ls.entries.map((e) => e.name); assert.ok(names.includes('hello.txt') && names.includes('sub')); assert.equal(names.includes('.env'), false, 'secrets are not even listed');
  const dl = await get('/download?path=' + encodeURIComponent(path.join(FILES, 'hello.txt')));
  assert.equal(dl.status, 200); assert.equal(await dl.text(), 'hello from the laptop'); assert.match(dl.headers.get('content-disposition'), /attachment/);
  assert.equal((await get('/download?path=' + encodeURIComponent(path.join(FILES, '.env')))).status, 403);
  assert.equal((await get('/download?path=' + encodeURIComponent(path.join(FILES, '..', 'x')))).status, 403);
  assert.equal((await get('/files?dir=' + encodeURIComponent(path.join(FILES, '..')))).status, 403);
  const sub = await (await get('/files?dir=' + encodeURIComponent(path.join(FILES, 'sub')))).json(); assert.equal(path.resolve(sub.parent), path.resolve(FILES));
});

// ── live screen over one WebSocket ───────────────────────────────────────────
test('WebSocket: frames flow only as the phone confirms them; touch goes over the same socket; strangers are refused', { skip: !win && 'Windows only', timeout: 90_000 }, async () => {
  const { default: WS } = await import('ws');
  const url = (q = tok) => `ws://127.0.0.1:${PORT}/desktop/ws?t=${q}`;
  const open = (u, opts) => new Promise((res, rej) => { const w = new WS(u, opts); w.once('open', () => res(w)); w.once('unexpected-response', (_q, r) => rej(Object.assign(new Error('HTTP ' + r.statusCode), { status: r.statusCode }))); w.once('error', rej); });
  await assert.rejects(() => open(url('wrong')), (e) => e.status === 401, 'wrong token');
  await assert.rejects(() => open(url(''), {}), (e) => e.status === 401, 'no token');
  await assert.rejects(() => open(url(), { headers: { Origin: 'https://evil.example' } }), (e) => e.status === 401, 'a page on another site cannot open it');

  await assert.rejects(() => open(url(), { headers: { Origin: `http://127.0.0.1:${PORT}` } }), (e) => e.status === 401, 'the token alone (no paired phone) cannot open the live screen');
  const w = await open(url(), { headers: { Origin: `http://127.0.0.1:${PORT}`, Cookie: cookie } });
  const msgs = []; w.on('message', (d, bin) => msgs.push({ bin, d: Buffer.from(d) }));
  const waitFor = async (fn, ms) => { const e = Date.now() + ms; while (Date.now() < e) { const r = fn(); if (r) return r; await new Promise((x) => setTimeout(x, 20)); } return null; };
  w.send(JSON.stringify({ t: 'cfg', w: 640, q: 50, auto: 0 }));
  const f1 = await waitFor(() => msgs.find((m) => m.bin), 15_000); assert.ok(f1, 'a first frame arrives');
  assert.equal(f1.d.readUInt32BE(0), 0x534d4631, 'frame header magic'); assert.equal(f1.d[20], 0xff); assert.equal(f1.d[21], 0xd8, 'a JPEG follows the 20-byte header');
  assert.ok(f1.d.readUInt16BE(8) > 100 && f1.d.readUInt16BE(10) > 100, 'width/height in the header');
  await new Promise((x) => setTimeout(x, 1200));
  assert.equal(msgs.filter((m) => m.bin).length, 1, 'NO second frame until the first is confirmed — this is what stops the picture falling behind');
  const t0 = Date.now(); w.send('{"t":"ack"}'); const f2 = await waitFor(() => msgs.filter((m) => m.bin)[1], 5000);
  assert.ok(f2 && f2.d.readUInt32BE(4) === f1.d.readUInt32BE(4) + 1, 'the next frame follows the confirmation'); assert.ok(Date.now() - t0 < 1500, 'and quickly: ' + (Date.now() - t0) + ' ms');

  const info = await DH.info(); const before = await DH.pointerPosition();
  w.send(JSON.stringify({ t: 'move', x: 0.2, y: 0.7 })); await new Promise((x) => setTimeout(x, 600));
  const a = await DH.pointerPosition(); assert.ok(Math.abs(a.x - info.width * 0.2) <= 2 && Math.abs(a.y - info.height * 0.7) <= 2, 'absolute move over the socket: ' + JSON.stringify(a));
  w.send(JSON.stringify({ t: 'rmove', x: 0.05, y: -0.02 })); await new Promise((x) => setTimeout(x, 600));
  const b = await DH.pointerPosition(); assert.ok(Math.abs(b.x - (a.x + info.width * 0.05)) <= 3 && Math.abs(b.y - (a.y - info.height * 0.02)) <= 3, 'relative (trackpad) move: ' + JSON.stringify({ a, b }));
  for (let i = 0; i < 5; i++) w.send(JSON.stringify({ t: 'rmove', x: 0.01, y: 0 })); await new Promise((x) => setTimeout(x, 700));
  const c = await DH.pointerPosition(); assert.ok(Math.abs(c.x - (b.x + info.width * 0.05)) <= 6, 'a burst of small moves adds up (they may be merged, never lost): ' + JSON.stringify({ b, c }));
  w.send(JSON.stringify({ t: 'move', x: 9, y: 0 })); const err = await waitFor(() => msgs.find((m) => !m.bin && /"err"/.test(m.d.toString())), 3000); assert.ok(err, 'bad input is reported back, not swallowed');
  w.send(JSON.stringify({ t: 'ping', c: 123 })); assert.ok(await waitFor(() => msgs.find((m) => !m.bin && /"pong".*123/.test(m.d.toString())), 3000), 'ping/pong');
  await DH.input({ t: 'move', x: before.x / info.width, y: before.y / info.height });          // put the pointer back
  w.close();
});

test('turning it off closes the port, ends the stream and stops the helper', { skip: !win && 'Windows only' }, async () => {
  const live = await get('/desktop/stream?fps=4').catch(() => null);
  R.disableRemote();
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(R.remoteStatus().enabled, false); assert.equal(R.remoteStatus().desktop, false); assert.equal(R.remoteStatus().url, null);
  await assert.rejects(() => fetch(`${base}/`), /fetch failed/);
  try { await live?.body?.cancel(); } catch { /* already ended */ }
});

test('"anywhere" listens on the Tailscale address ONLY — not loopback, not the LAN', { skip: !R.tailscaleAddress() && 'Tailscale is not running on this PC', timeout: 60_000 }, async () => {
  const ts = R.tailscaleAddress(), lan = R.lanAddress();
  const r = await R.enableRemote({ anywhere: true, desktop: false }); assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.anywhere, true); assert.equal(r.host, ts); assert.ok(r.url.startsWith(`http://${ts}:${PORT}/?t=`), r.url);
  const t = new URL(r.url).searchParams.get('t');
  await new Promise((x) => setTimeout(x, 300));
  assert.equal((await fetch(`http://${ts}:${PORT}/?t=${t}`)).status, 200, 'reachable on the tailnet address');
  assert.equal((await fetch(`http://${ts}:${PORT}/desktop?t=${t}`)).status, 403, 'and screen control is still off unless chosen');
  await assert.rejects(() => fetch(`http://127.0.0.1:${PORT}/?t=${t}`), /fetch failed/, 'not on loopback');
  if (lan && lan !== ts) await assert.rejects(() => fetch(`http://${lan}:${PORT}/?t=${t}`), /fetch failed/, 'not on the LAN address');
  R.disableRemote(); await new Promise((x) => setTimeout(x, 400));
});

// ── the phone page's rotation maths (extracted from the real page source) ────
const pageSrc = fs.readFileSync(new URL('../agent/v3/remote.js', import.meta.url), 'utf8');
const mapSrc = pageSrc.slice(pageSrc.indexOf('/*MAP_START*/'), pageSrc.indexOf('/*MAP_END*/'));
const { mapPoint, screenV } = new Function(mapSrc + '\nreturn { mapPoint, screenV };')();
test('rotation: every angle maps a touch back to the exact laptop-screen position', () => {
  const sw = 400, sh = 800, nw = 1600, nh = 1000;                      // a tall phone stage, a 16:10 screen
  for (const rot of [0, 90, 180, 270]) {
    const side = rot % 180 !== 0, s = Math.min(sw / (side ? nh : nw), sh / (side ? nw : nh)), iw = nw * s, ih = nh * s;
    for (const [fx, fy] of [[0.5, 0.5], [0, 0], [1, 1], [0.1, 0.9], [0.75, 0.2], [0.33, 0.66]]) {
      const a = (fx - 0.5) * iw, b = (fy - 0.5) * ih;                    // where that screen point is drawn, then turned clockwise by rot
      const [dx, dy] = rot === 0 ? [a, b] : rot === 90 ? [-b, a] : rot === 180 ? [-a, -b] : [b, -a];
      const m = mapPoint(rot, sw, sh, nw, nh, dx, dy);
      assert.ok(m && Math.abs(m.x - fx) < 1e-9 && Math.abs(m.y - fy) < 1e-9, `rot ${rot} (${fx},${fy}) -> ${JSON.stringify(m)}`);
    }
  }
});
test('rotation: letterbox areas outside the picture are not clicks, and corners land on the right edges', () => {
  assert.equal(mapPoint(0, 400, 800, 1600, 1000, 0, 390), null, 'the black band below a wide picture in a tall stage');
  assert.deepEqual(Object.values(mapPoint(90, 400, 800, 1600, 1000, 0, -320)).map((n) => +n.toFixed(6)), [0, 0.5], 'turned 90°: the top of the display is the LEFT edge of the screen');
  assert.deepEqual(Object.values(mapPoint(90, 400, 800, 1600, 1000, 200, 0)).map((n) => +n.toFixed(6)), [0.5, 0], 'turned 90°: the right of the display is the TOP edge of the screen');
  assert.deepEqual(Object.values(mapPoint(270, 400, 800, 1600, 1000, 0, -320)).map((n) => +n.toFixed(6)), [1, 0.5]);
});
test('rotation: two-finger scroll follows the laptop screen\'s own up and down', () => {
  assert.equal(screenV(0, 0, -10), -10); assert.equal(screenV(90, 10, 0), -10); assert.equal(screenV(180, 0, 10), -10); assert.equal(screenV(270, -10, 0), -10);
});