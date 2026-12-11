// Phone login (email + password, local only), the Startup-folder entry, and the always-on launcher that serves the app, signs
// phones in, starts Sammy on demand, and passes requests through to Sammy's phone bridge.
//
// Uses a fake Sammy (health endpoint) and a fake phone bridge on loopback, so "Sammy closed", "Sammy open" and "phone access
// off" can all be staged for real. NOT proven here: the real Windows Startup entry actually firing at sign-in, starting the real
// server.js from the launcher, or any of it from an actual phone through Funnel.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-launcher-test-'));
process.env.SAMMY_REMOTE_STATE = path.join(tmp, 'devices.json');
process.env.SAMMY_REMOTE_ACCOUNT = path.join(tmp, 'account.json');
process.env.SAMMY_REMOTE_SETTINGS = path.join(tmp, 'settings.json');
process.env.SAMMY_STARTUP_DIR = path.join(tmp, 'Startup');
process.env.SAMMY_TAILSCALE = path.join(tmp, 'noop-tailscale.mjs'); fs.writeFileSync(process.env.SAMMY_TAILSCALE, '');

const ACC = await import('../agent/v3/phoneAccount.js');
const APP = await import('../agent/v3/remoteApp.js');
const LT = await import('../agent/v3/launcherTask.js');
const { createLauncher } = await import('../launcher/sammy-launcher.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

test.after(() => { setTimeout(() => process.exit(0), 300).unref(); });

// ── phone login ──────────────────────────────────────────────────────────────
test('weak passwords and bad emails are refused', () => {
  for (const [e, p, re] of [['me@example.com', 'short', /10 characters/], ['me@example.com', 'aaaaaaaaaaaa', /repetitive|different/], ['me@example.com', 'passwordpassword', /easy to guess/], ['me@example.com', 'sammy12345678', /easy to guess/],
    ['samith@example.com', 'my-samith-pass-9', /email name/], ['not-an-email', 'a-long-enough-pass-1', /valid email/]]) assert.throws(() => ACC.setAccount(e, p), re, `${e} / ${p}`);
});

test('the password is stored only as a salted scrypt hash; login checks email and password; nothing leaks which one was wrong', () => {
  const pw = 'correct horse battery 7';
  ACC.setAccount('Owner@Example.com', pw);
  const raw = fs.readFileSync(process.env.SAMMY_REMOTE_ACCOUNT, 'utf8');
  assert.equal(raw.includes(pw), false, 'plain text must never be written'); const j = JSON.parse(raw); assert.equal(j.email, 'owner@example.com'); assert.match(j.hash, /^[0-9a-f]{128}$/); assert.match(j.salt, /^[0-9a-f]{32}$/);
  assert.equal(ACC.verifyLogin('owner@example.com', pw).ok, true);
  assert.equal(ACC.verifyLogin(' OWNER@example.com ', pw).ok, true, 'email is case/space tolerant');
  const a = ACC.verifyLogin('owner@example.com', 'wrong password here'), b = ACC.verifyLogin('nobody@example.com', pw);
  assert.deepEqual([a.ok, b.ok], [false, false]); assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort(), 'same shape for wrong password and wrong email');
  assert.equal(ACC.maskedEmail().includes('wner'), false); assert.match(ACC.maskedEmail(), /^o•+@example\.com$/);
});

test('five wrong tries lock sign-in, even for the right password; setting the account again clears it', () => {
  const pw = 'correct horse battery 7'; ACC.setAccount('owner@example.com', pw);
  for (let i = 0; i < 4; i++) assert.equal(ACC.verifyLogin('owner@example.com', 'nope' + i).locked, undefined);
  assert.ok(ACC.verifyLogin('owner@example.com', 'nope5').locked > 800, '15 minutes');
  const r = ACC.verifyLogin('owner@example.com', pw); assert.equal(r.ok, false); assert.ok(r.locked > 0, 'locked even for the right password');
  ACC.setAccount('owner@example.com', pw); assert.equal(ACC.verifyLogin('owner@example.com', pw).ok, true);
});

// ── Startup-folder entry ─────────────────────────────────────────────────────
test('the start-at-sign-in entry is one visible file, hidden-window, removable, and refuses unsafe paths', () => {
  const v = LT.vbsContent('C:\\Program Files\\nodejs\\node.exe', 'C:\\Projects\\sammy\\launcher\\sammy-launcher.mjs');
  assert.match(v, /CreateObject\("WScript\.Shell"\)\.Run """C:\\Program Files\\nodejs\\node\.exe"" ""C:\\Projects\\sammy\\launcher\\sammy-launcher\.mjs""", 0, False/);
  assert.throws(() => LT.vbsContent('C:\\a"b\\node.exe', 'x'), /Unsupported/);
  assert.equal(LT.launcherInstalled(), false); const r = LT.installLauncher(); assert.equal(r.ok, true); assert.equal(LT.launcherInstalled(), true);
  assert.ok(fs.readFileSync(LT.startupFile(), 'utf8').includes('sammy-launcher.mjs')); LT.removeLauncher(); assert.equal(LT.launcherInstalled(), false);
});

// ── the launcher, against a fake Sammy and a fake bridge ─────────────────────
let sammyPort, bridgePort, sammySrv = null, bridgeSrv = null, L, base, startCalls = 0;
const listenOn = (handler, port) => new Promise((r) => { const s = http.createServer(handler); s.listen(port, '127.0.0.1', () => r(s)); });
const closeSrv = (s) => new Promise((r) => { if (!s) return r(); try { s.closeAllConnections(); } catch { /* */ } s.close(() => r()); });
const bridgeHandler = (req, res) => {
  if (req.url === '/offline') return res.end('ok');
  if (req.url === '/app/me') { res.setHeader('Content-Type', 'application/json'); res.setHeader('X-From-Bridge', '1'); return res.end(JSON.stringify({ ok: true, sammy: true, desktop: true, sawCookie: req.headers.cookie || null, host: req.headers.host })); }
  if (req.url === '/echo') { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => res.end('echo:' + b)); return; }
  if (req.url === '/stream') { res.write('first;'); setTimeout(() => { res.write('second;'); res.end(); }, 500); return; }
  res.statusCode = 404; res.end('no');
};
const startFakeSammy = async () => { if (!sammySrv) sammySrv = await listenOn((q, s) => { s.end('{"ok":true}'); }, sammyPort); };
const startFakeBridge = async () => { if (!bridgeSrv) bridgeSrv = await listenOn(bridgeHandler, bridgePort); };

test.before(async () => {
  sammyPort = await freePort(); bridgePort = await freePort();
  ACC.setAccount('owner@example.com', 'correct horse battery 7');
  L = createLauncher({ port: 0, bridgePort, sammyPort, waitSammyMs: 4000, waitBridgeMs: 4000, startSammy: () => { startCalls++; setTimeout(async () => { await startFakeSammy(); if (fs.existsSync(process.env.SAMMY_REMOTE_SETTINGS)) setTimeout(startFakeBridge, 600); }, 300); } });
  base = `http://127.0.0.1:${await L.listen()}`;
});
test.after(async () => { await L.close(); await closeSrv(sammySrv); await closeSrv(bridgeSrv); });

const req = (p, init = {}, cookie = '') => fetch(base + p, { ...init, headers: { ...(cookie ? { cookie } : {}), ...(init.headers || {}) } });
const post = (p, body, cookie = '') => req(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }, cookie);
let cookie = '';

test('the app, its files and the sign-in hint are public; nothing else is', async () => {
  assert.match(await (await req('/app')).text(), /Sign in to Sammy/);
  assert.equal((await req('/launcher/ping')).status, 200); assert.equal((await req('/manifest.webmanifest')).status, 200);
  assert.equal((await req('/icon-512.png')).headers.get('content-type'), 'image/png'); assert.match((await req('/sw.js')).headers.get('content-type'), /javascript/);
  const ai = await (await req('/app/auth-info')).json(); assert.equal(ai.account, true); assert.match(ai.hint, /^o•+@example\.com$/); assert.equal(JSON.stringify(ai).includes('owner@'), false);
  assert.equal((await req('/launcher/status')).status, 401); assert.equal((await post('/launcher/start')).status, 401);
  assert.equal((await req('/app/me')).status, 401, 'no cookie, no identity (Sammy closed)');
});

test('sign in: wrong password 401; right password sets an HttpOnly SameSite=Strict credential', async () => {
  assert.equal((await post('/login', { email: 'owner@example.com', password: 'wrong wrong wrong' })).status, 401);
  assert.equal((await post('/login', 'not json')).status >= 400, true);
  const ok = await post('/login', { email: 'owner@example.com', password: 'correct horse battery 7', name: 'Test phone' }); assert.equal(ok.status, 200);
  const sc = ok.headers.get('set-cookie'); assert.match(sc, /HttpOnly/); assert.match(sc, /SameSite=Strict/); cookie = sc.split(';')[0];
  assert.equal((await req('/launcher/status', {}, cookie)).status, 200);
  assert.equal(APP.listDevices().some((d) => d.name === 'Test phone'), true);
});

test('Sammy closed: a signed-in phone is told so, and everything else answers "sammy_down" (not a browser error)', async () => {
  const me = await (await req('/app/me', {}, cookie)).json(); assert.equal(me.sammy, false); assert.equal(me.ok, true);
  const d = await req('/desktop', {}, cookie); assert.equal(d.status, 503); assert.equal((await d.json()).error, 'sammy_down');
  const st = await (await req('/launcher/status', {}, cookie)).json(); assert.deepEqual([st.sammy, st.bridge], [false, false]);
});

test('"Start Sammy": starts it once however many taps, waits for it, and says plainly when phone access is not on', async () => {
  fs.rmSync(process.env.SAMMY_REMOTE_SETTINGS, { force: true });
  const rs = await Promise.all([post('/launcher/start', {}, cookie), post('/launcher/start', {}, cookie), post('/launcher/start', {}, cookie)].map((p) => p.then((r) => r.json())));
  assert.equal(startCalls, 1, 'three simultaneous taps start Sammy once');
  for (const r of rs) { assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.sammy, true); assert.equal(r.bridge, false); assert.match(r.note, /Keep it on/); }
  assert.equal((await post('/launcher/start', {}, cookie)).status, 429, 'tapping again straight away is told to wait');
});

test('Sammy open with phone access ON: requests pass through (cookie, body, streaming) and identity comes from Sammy', async () => {
  await startFakeBridge();
  const me = await req('/app/me', {}, cookie); assert.equal(me.headers.get('x-from-bridge'), '1', 'proxied');
  const j = await me.json(); assert.equal(j.sammy, true); assert.equal(j.desktop, true); assert.equal(j.sawCookie, cookie, 'the credential reaches the bridge'); assert.equal(j.host, `127.0.0.1:${bridgePort}`);
  assert.equal(await (await post('/echo', { a: 1 }, cookie)).text(), 'echo:{"a":1}');
  const s = await req('/stream', {}, cookie); const rd = s.body.getReader(); const t0 = Date.now(); const first = Buffer.from((await rd.read()).value).toString();
  assert.equal(first, 'first;'); assert.ok(Date.now() - t0 < 350, 'the first chunk is passed through immediately, not buffered to the end');
  let rest = ''; for (;;) { const { value, done } = await rd.read(); if (done) break; rest += Buffer.from(value).toString(); } assert.equal(rest, 'second;');
});

test('"Start Sammy" with "Keep it on" saved: Sammy comes up and the phone bridge follows', async () => {
  await closeSrv(sammySrv); sammySrv = null; await closeSrv(bridgeSrv); bridgeSrv = null; startCalls = 0;
  fs.writeFileSync(process.env.SAMMY_REMOTE_SETTINGS, JSON.stringify({ keepOn: true, provider: 'funnel', desktop: true }));
  await sleep(9000);                                                         // let the 8 s anti-double-tap window pass
  const r = await (await post('/launcher/start', {}, cookie)).json();
  assert.equal(startCalls, 1); assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.started, true); assert.equal(r.bridge, true, 'the bridge came back after Sammy started');
  assert.equal((await (await req('/app/me', {}, cookie)).json()).sammy, true);
});

test('Sammy that never starts is reported honestly, not as success', async () => {
  const L2 = createLauncher({ port: 0, bridgePort: await freePort(), sammyPort: await freePort(), waitSammyMs: 1200, startSammy: () => {} });
  const b2 = `http://127.0.0.1:${await L2.listen()}`; const c2 = (await post('/login', { email: 'owner@example.com', password: 'correct horse battery 7' })).headers.get('set-cookie').split(';')[0];
  const r = await (await fetch(b2 + '/launcher/start', { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: c2 }, body: '{}' })).json();
  assert.equal(r.ok, false); assert.match(r.error, /did not start/); await L2.close();
});

test('signing out from the phone revokes its credential even while Sammy is closed', async () => {
  await closeSrv(bridgeSrv); bridgeSrv = null;
  assert.equal((await post('/app/unpair', {}, cookie)).status, 200);
  assert.equal((await req('/launcher/status', {}, cookie)).status, 401);
});
