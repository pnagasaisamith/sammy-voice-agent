// The installable Sammy phone app: pairing, device credentials, PWA files, the tunnel-mode gate, and (when cloudflared is
// installed and the PC is online) the WHOLE flow through a real Cloudflare quick tunnel over the public internet.
//
// NOT proven here: installing the app on a real phone (Chrome "Install" / iOS "Add to Home Screen"), touch behaviour,
// a phone's cookie handling on iOS standalone mode, or any tunnel longer than this test's few seconds.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const PORT = 18791;
process.env.SAMMY_REMOTE_PORT = String(PORT);
process.env.SAMMY_LAUNCHER_PORT = '18899';        // never the real launcher: a test tunnel must not be pointed at the user's live services
process.env.SAMMY_TAILSCALE = path.join(os.tmpdir(), 'sammy-noop-tailscale.mjs'); fs.writeFileSync(process.env.SAMMY_TAILSCALE, '');   // tests must NEVER reach the real Tailscale (stopFunnel would switch off the user's live address)
const STATE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-app-state-')), 'devices.json');
process.env.SAMMY_REMOTE_STATE = STATE;
process.env.SAMMY_REMOTE_FILE_ROOTS = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-app-files-'));
fs.writeFileSync(path.join(process.env.SAMMY_REMOTE_FILE_ROOTS, 'note.txt'), 'over the tunnel');

const A = await import('../agent/v3/remoteApp.js');
const T = await import('../agent/v3/tunnel.js');
const R = await import('../agent/v3/remote.js');
const DH = await import('../agent/v3/desktopHelper.js');
const win = process.platform === 'win32';
const base = `http://127.0.0.1:${PORT}`;

test.after(() => { R.disableRemote(); DH.stop(); setTimeout(() => process.exit(0), 300).unref(); });

// ── pure: tunnel output, icons, manifest ─────────────────────────────────────
test('parseTunnelUrl finds the public address in cloudflared output', () => {
  assert.equal(T.parseTunnelUrl('2026 INF |  https://sunny-quiet-river-mist.trycloudflare.com  |'), 'https://sunny-quiet-river-mist.trycloudflare.com');
  assert.equal(T.parseTunnelUrl('Visit https://api.trycloudflare.com/tunnel for details'), null, 'the API host is not a tunnel address');
  assert.equal(T.parseTunnelUrl('https://evil.example.com/trycloudflare.com'), null);
  assert.equal(T.parseTunnelUrl(''), null);
});

test('icons are real PNGs at the right size, with a transparent corner only on the non-maskable one', () => {
  for (const [size, maskable] of [[192, false], [512, false], [512, true]]) {
    const p = A.makeIconPng(size, maskable);
    assert.deepEqual([...p.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.equal(p.readUInt32BE(16), size); assert.equal(p.readUInt32BE(20), size);
    const idatAt = p.indexOf('IDAT'); const len = p.readUInt32BE(idatAt - 4);
    const raw = zlib.inflateSync(p.subarray(idatAt + 4, idatAt + 4 + len));
    assert.equal(raw.length, (size * 4 + 1) * size, 'decodes to exactly size×size RGBA');
    const cornerAlpha = raw[4], centreAlpha = raw[(Math.floor(size / 2) * (size * 4 + 1)) + 1 + Math.floor(size / 2) * 4 + 3];
    assert.equal(centreAlpha, 255); assert.equal(cornerAlpha, maskable ? 255 : 0);
  }
});

test('the manifest meets the installability basics', () => {
  const m = A.MANIFEST;
  assert.equal(m.display, 'standalone'); assert.equal(m.start_url, '/app'); assert.ok(m.name && m.short_name);
  assert.ok(m.icons.some((i) => i.sizes === '192x192' && i.type === 'image/png'));
  assert.ok(m.icons.some((i) => i.sizes === '512x512' && i.purpose === 'maskable'));
  assert.match(A.SW_JS, /\/offline/); assert.equal(/screen|stream|files/i.test(A.SW_JS), false, 'the service worker caches nothing that carries data');
});

// ── pure: devices and pairing codes ──────────────────────────────────────────
test('a paired device verifies; a wrong or malformed credential does not; the secret is stored only as a hash', () => {
  A.resetDeviceCache(); A.revokeAll();
  const d = A.addDevice('Samith <b>phone</b>');
  assert.equal(A.verifyDevice(d.cookie).id, d.id);
  assert.equal(A.verifyDevice(d.cookie.slice(0, -2) + 'AA'), null, 'tampered');
  assert.equal(A.verifyDevice(d.id + '.' + 'x'.repeat(43)), null);
  assert.equal(A.verifyDevice('nonsense'), null); assert.equal(A.verifyDevice(''), null);
  const secret = d.cookie.split('.')[1];
  assert.equal(fs.readFileSync(STATE, 'utf8').includes(secret), false, 'the secret must never be written to disk');
  assert.equal(A.listDevices()[0].name.includes('<'), false, 'name is sanitised');
  assert.equal(A.revokeDevice(d.id), true); assert.equal(A.verifyDevice(d.cookie), null, 'revoked');
});

test('at most 8 phones can be paired', () => {
  A.revokeAll(); for (let i = 0; i < 8; i++) A.addDevice('p' + i);
  assert.throws(() => A.addDevice('one too many'), /Up to 8/); A.revokeAll();
});

test('pairing codes are single use, expire, and a guessing flood cancels them all', () => {
  const c = A.newPairingCode();
  assert.match(c.code, /^[A-HJKMNP-Z2-9]{8}$/); assert.equal(A.consumePairingCode(c.display.toLowerCase()), true, 'dash/case tolerant');
  assert.equal(A.consumePairingCode(c.code), false, 'single use');
  const e = A.newPairingCode(1); const t0 = Date.now(); while (Date.now() - t0 < 5);
  assert.equal(A.consumePairingCode(e.code), false, 'expired');
  const live = A.newPairingCode(); for (let i = 0; i < 31; i++) A.consumePairingCode('WRONG' + i);
  assert.equal(A.consumePairingCode(live.code), false, '30 wrong guesses wiped every open code'); A.clearPairingCodes();
});

// ── the listener in tunnel mode (no real tunnel) ─────────────────────────────
let cookie = '';
const hit = (p, init = {}) => fetch(base + p, { ...init, headers: { ...(cookie ? { cookie } : {}), ...(init.headers || {}) } });
const pairVia = async (b, headers = {}) => { const c = A.newPairingCode(); return fetch(b + '/pair', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ code: c.code, name: 'Test phone' }) }); };

test('tunnel mode: public app files are served; everything else needs a paired phone; a token URL does not exist', { timeout: 60_000 }, async () => {
  const r = await R.enableRemote({ tunnel: true, desktop: true, hours: 0, bindHost: '127.0.0.1', skipTunnel: true });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.tunnelMode, true); assert.equal(r.url, null, 'no token URL in tunnel mode'); assert.equal(r.desktopUrl, null);
  assert.equal(r.expiresAt, null, 'hours 0 = until turned off');
  const m = await (await hit('/manifest.webmanifest')).json(); assert.equal(m.start_url, '/app');
  assert.equal((await hit('/icon-192.png')).headers.get('content-type'), 'image/png');
  assert.match((await hit('/sw.js')).headers.get('content-type'), /javascript/); assert.equal((await hit('/sw.js')).headers.get('service-worker-allowed'), '/');
  assert.match(await (await hit('/app')).text(), /Pair with your laptop/); assert.equal((await hit('/offline')).status, 200);
  for (const p of ['/', '/status', '/app/me', '/desktop', '/desktop/info', '/desktop/frame.jpg', '/desktop/stream', '/files', '/download?path=x']) assert.equal((await hit(p)).status, 401, p);
  assert.equal((await hit('/desktop/input', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
  assert.equal((await hit('/mission', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"goal":"x"}' })).status, 401);
  assert.equal((await hit('/?t=anything')).status, 401, 'the old token mechanism is off in tunnel mode');
});

test('pairing: wrong code is refused; a right code sets an HttpOnly SameSite=Strict cookie (Secure over https) and works once', async () => {
  const bad = await fetch(base + '/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'AAAA-AAAA' }) });
  assert.equal(bad.status, 401);
  const ok = await pairVia(base, { 'x-forwarded-proto': 'https' }); assert.equal(ok.status, 200);
  const sc = ok.headers.get('set-cookie'); assert.match(sc, /sammy_dev=/); assert.match(sc, /HttpOnly/); assert.match(sc, /SameSite=Strict/); assert.match(sc, /Secure/);
  cookie = sc.split(';')[0];
  const code = A.newPairingCode(); const first = await fetch(base + '/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code.code }) });
  const second = await fetch(base + '/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code.code }) });
  assert.equal(first.status, 200); assert.equal(second.status, 401, 'a code works once'); A.revokeDevice(A.listDevices().slice(-1)[0].id);
  const me = await (await hit('/app/me')).json(); assert.equal(me.ok, true); assert.equal(me.name, 'Test phone'); assert.equal(me.desktop, true);
  assert.equal((await hit('/')).status, 200); assert.equal((await hit('/desktop')).status, 200);
});

test('a paired phone can use the screen routes; unpairing from the phone revokes it at once', { skip: !win && 'Windows only', timeout: 60_000 }, async () => {
  const f = Buffer.from(await (await hit('/desktop/frame.jpg?w=480&q=40')).arrayBuffer()); assert.equal(f[0], 0xff); assert.equal(f[1], 0xd8);
  const ls = await (await hit('/files?dir=' + encodeURIComponent(process.env.SAMMY_REMOTE_FILE_ROOTS))).json(); assert.ok(ls.entries.some((e) => e.name === 'note.txt'));
  assert.equal(await (await hit('/download?path=' + encodeURIComponent(path.join(process.env.SAMMY_REMOTE_FILE_ROOTS, 'note.txt')))).text(), 'over the tunnel');
  assert.equal((await hit('/app/unpair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 200);
  assert.equal((await hit('/app/me')).status, 401, 'the credential no longer works'); assert.equal((await hit('/desktop/info')).status, 401);
  cookie = '';
});

test('through the tunnel every caller looks like 127.0.0.1, so lockouts key on CF-Connecting-IP: an attacker cannot lock the owner out', async () => {
  cookie = ''; const p = await pairVia(base, { 'cf-connecting-ip': '203.0.113.7' }); assert.equal(p.status, 200); cookie = p.headers.get('set-cookie').split(';')[0];
  for (let i = 0; i < 22; i++) await fetch(base + '/', { headers: { 'cf-connecting-ip': '198.51.100.9' } });
  assert.equal((await fetch(base + '/', { headers: { 'cf-connecting-ip': '198.51.100.9' } })).status, 429, 'the attacker is locked out');
  assert.equal((await hit('/app/me', { headers: { 'cf-connecting-ip': '203.0.113.7' } })).status, 200, 'the owner is not');
  for (let i = 0; i < 8; i++) await fetch(base + '/pair', { method: 'POST', headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.20' }, body: '{"code":"BADBADBA"}' });
  assert.equal((await fetch(base + '/pair', { method: 'POST', headers: { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.20' }, body: '{"code":"BADBADBA"}' })).status, 429, 'pairing guesses are limited per address');
});

test('turning phone access off drops every paired phone and closes the port', async () => {
  const before = A.listDevices().length; assert.ok(before >= 1);
  R.disableRemote(); await new Promise((r) => setTimeout(r, 400));
  assert.equal(A.listDevices().length, 0, 'tunnel sessions do not leave stale credentials behind');
  await assert.rejects(() => fetch(base + '/app'), /fetch failed/); cookie = '';
});

test('without the tunnel program, enabling the tunnel says so instead of silently doing something else', async () => {
  const keep = process.env.SAMMY_CLOUDFLARED, keepBin = process.env.SAMMY_BIN_DIR, keepPath = process.env.PATH;
  process.env.SAMMY_BIN_DIR = path.join(os.tmpdir(), 'sammy-no-bin-' + Date.now()); process.env.PATH = ''; delete process.env.SAMMY_CLOUDFLARED;
  try { const r = await R.enableRemote({ tunnel: true }); assert.equal(r.ok, false); assert.equal(r.error, 'needs_tunnel_program'); assert.equal(R.remoteStatus().enabled, false); }
  finally { process.env.PATH = keepPath; if (keep) process.env.SAMMY_CLOUDFLARED = keep; if (keepBin) process.env.SAMMY_BIN_DIR = keepBin; else delete process.env.SAMMY_BIN_DIR; }
  assert.equal((await R.enableRemote({ tunnel: true, anywhere: true })).error, 'choose_one');
});

// ── permanent address (Tailscale Funnel), keep-on, restart survival ──────────
process.env.SAMMY_REMOTE_SETTINGS = path.join(os.tmpdir(), 'sammy-remote-settings-test.json');
const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-ts-stub-'));
const stub = (name, body) => { const f = path.join(stubDir, name); fs.writeFileSync(f, body); return f; };
const stubStatus = JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'samithp.tail1dd869.ts.net.' }, CertDomains: ['samithp.tail1dd869.ts.net'] });

test('parseFunnelOutput reads the address and the approval link', () => {
  assert.deepEqual(T.parseFunnelOutput('Available on the internet:\n\nhttps://samithp.tail1dd869.ts.net/\n|-- proxy http://127.0.0.1:8790'), { url: 'https://samithp.tail1dd869.ts.net', enableLink: null });
  const n = T.parseFunnelOutput('Funnel is not enabled on your tailnet.\nTo enable, visit:\n\n   https://login.tailscale.com/f/funnel?node=nABC123\n');
  assert.equal(n.url, null); assert.equal(n.enableLink, 'https://login.tailscale.com/f/funnel?node=nABC123');
  assert.deepEqual(T.parseFunnelOutput(''), { url: null, enableLink: null });
});

test('Funnel not yet approved: Sammy reports the approval link and stays OFF instead of pretending', { timeout: 60_000 }, async () => {
  process.env.SAMMY_TAILSCALE = stub('ts-needs-approval.mjs', `const a = process.argv.slice(2);
if (a[0] === 'status') console.log(${JSON.stringify(stubStatus)});
else if (a[0] === 'funnel') console.log('Funnel is not enabled on your tailnet.\\nTo enable, visit:\\n\\n   https://login.tailscale.com/f/funnel?node=nXYZ\\n');`);
  const r = await R.enableRemote({ tunnel: 'funnel', desktop: false, hours: 0 });
  assert.equal(r.ok, false); assert.equal(r.error, 'funnel_needs_approval'); assert.equal(r.enableLink, 'https://login.tailscale.com/f/funnel?node=nXYZ');
  assert.equal(R.remoteStatus().enabled, false, 'nothing is left listening after a failed start');
  const info = await T.funnelInfo(); assert.equal(info.running, true); assert.equal(info.dnsName, 'samithp.tail1dd869.ts.net'); assert.equal(info.httpsReady, true);
});

test('Funnel that is set up but not answering is not reported as ready', { timeout: 60_000 }, async () => {
  process.env.SAMMY_TAILSCALE = stub('ts-up-but-dead.mjs', `const a = process.argv.slice(2);
if (a[0] === 'status') console.log(${JSON.stringify(stubStatus)}); else if (a[0] === 'funnel') console.log('Available on the internet:\\n\\nhttps://nothing-here.invalid.ts.net/\\n');`);
  await assert.rejects(() => T.startFunnel(PORT, { waitMs: 1500 }), /not answering yet/);
});

test('with Tailscale stopped, Funnel says so', async () => {
  process.env.SAMMY_TAILSCALE = stub('ts-stopped.mjs', `if (process.argv[2] === 'status') console.log(JSON.stringify({ BackendState: 'Stopped' }));`);
  await assert.rejects(() => T.startFunnel(PORT), /not running/);
});

test('permanent address: paired phones survive turning it off and on; "keep on" is saved only when asked and cleared when you turn it off', async () => {
  process.env.SAMMY_TAILSCALE = path.join(os.tmpdir(), 'sammy-noop-tailscale.mjs'); A.resetDeviceCache(); A.revokeAll(); fs.rmSync(process.env.SAMMY_REMOTE_SETTINGS, { force: true });
  const r = await R.enableRemote({ tunnel: 'funnel', bindHost: '127.0.0.1', skipTunnel: true, desktop: true, hours: 0, keepOn: true });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.provider, 'funnel'); assert.equal(r.keepOn, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(process.env.SAMMY_REMOTE_SETTINGS, 'utf8')), { keepOn: true, provider: 'funnel', desktop: true });
  const p = await pairVia(base); assert.equal(p.status, 200); const ck = p.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(base + '/app/me', { headers: { cookie: ck } })).status, 200);
  R.disableRemote({ keepSaved: true }); await new Promise((x) => setTimeout(x, 400));           // what a restart looks like
  assert.equal(A.listDevices().length, 1, 'the phone is still paired');
  assert.ok(R.savedRemoteSettings(), 'the keep-on choice is still saved');
  await R.enableRemote({ tunnel: 'funnel', bindHost: '127.0.0.1', skipTunnel: true, desktop: true, hours: 0, keepOn: true });
  assert.equal((await fetch(base + '/app/me', { headers: { cookie: ck } })).status, 200, 'the same phone works again with no re-pairing');
  R.disableRemote(); await new Promise((x) => setTimeout(x, 400));                                // the user turning it off
  assert.equal(R.savedRemoteSettings(), null, 'turning it off clears keep-on'); A.revokeAll();
});

test('keep-on is NOT saved unless asked, and never for a session that expires', async () => {
  fs.rmSync(process.env.SAMMY_REMOTE_SETTINGS, { force: true });
  await R.enableRemote({ tunnel: 'funnel', bindHost: '127.0.0.1', skipTunnel: true, hours: 0 }); assert.equal(R.savedRemoteSettings(), null, 'not asked');
  await R.enableRemote({ tunnel: 'funnel', bindHost: '127.0.0.1', skipTunnel: true, desktop: true, hours: 4, keepOn: true }); assert.equal(R.savedRemoteSettings(), null, 'an expiring session is never saved');
  R.disableRemote(); await new Promise((x) => setTimeout(x, 400));
});

test('a stranger\'s wrong guesses never lock out a phone that is already paired', async () => {
  await R.enableRemote({ tunnel: 'funnel', bindHost: '127.0.0.1', skipTunnel: true, hours: 0 }); A.revokeAll();
  const p = await pairVia(base); const ck = p.headers.get('set-cookie').split(';')[0];
  for (let i = 0; i < 25; i++) await fetch(base + '/', { headers: { cookie: 'sammy_dev=bad' } });       // every caller shares one address here
  assert.equal((await fetch(base + '/')).status, 429, 'an unpaired caller is locked out');
  assert.equal((await fetch(base + '/app/me', { headers: { cookie: ck } })).status, 200, 'the paired phone is not');
  R.disableRemote(); await new Promise((x) => setTimeout(x, 400)); A.revokeAll();
});
// ── the real thing: a Cloudflare quick tunnel over the public internet ───────
test('REAL TUNNEL: pair a phone over the internet, then use the app, screen and files through it', { skip: !T.cloudflaredPath() && 'cloudflared is not installed', timeout: 150_000 }, async (t) => {
  const r = await R.enableRemote({ tunnel: true, desktop: win, hours: 1 });
  if (!r.ok && r.error === 'tunnel_failed') { t.skip('could not open a tunnel from here: ' + r.explain); return; }
  assert.equal(r.ok, true, JSON.stringify(r));
  const root = r.appUrl.replace(/\/app$/, ''); assert.match(root, /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/);
  const get = async (p, init = {}) => { for (let i = 0; ; i++) { try { return await fetch(root + p, { ...init, headers: { ...(cookie ? { cookie } : {}), ...(init.headers || {}) }, signal: AbortSignal.timeout(20_000) }); } catch (e) { if (i > 14) throw e; await new Promise((x) => setTimeout(x, 2500)); } } };   // a brand-new hostname can take a few seconds to resolve
  cookie = '';
  const app = await get('/app'); assert.equal(app.status, 200); assert.match(await app.text(), /Pair with your laptop/);
  assert.equal((await get('/manifest.webmanifest')).status, 200); assert.equal((await get('/icon-512.png')).headers.get('content-type'), 'image/png');
  assert.equal((await get('/')).status, 401, 'unpaired, the internet gets nothing');
  assert.equal((await get('/desktop/frame.jpg')).status, 401);

  const pr = R.createPairing(); assert.equal(pr.ok, true); assert.ok(pr.link.startsWith(root + '/app?pair='));
  const paired = await get('/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: pr.display, name: 'Real tunnel test' }) });
  assert.equal(paired.status, 200, await paired.clone().text()); const sc = paired.headers.get('set-cookie'); assert.match(sc, /Secure/); assert.match(sc, /HttpOnly/); cookie = sc.split(';')[0];
  assert.equal((await (await get('/app/me')).json()).name, 'Real tunnel test');
  assert.equal(R.remoteStatus().devices.length, 1);
  if (win) {
    const f = Buffer.from(await (await get('/desktop/frame.jpg?w=640&q=45')).arrayBuffer()); assert.equal(f[0], 0xff); assert.equal(f[1], 0xd8); assert.ok(f.length > 3000);
    const s = await get('/desktop/stream?w=480&q=40&fps=6'); assert.match(s.headers.get('content-type'), /multipart\/x-mixed-replace/);
    const rd = s.body.getReader(); let got = Buffer.alloc(0); const t0 = Date.now();
    while (Date.now() - t0 < 25_000) { const { value, done } = await rd.read(); if (done) break; got = Buffer.concat([got, Buffer.from(value)]); if (got.indexOf(Buffer.from([0xff, 0xd9])) > 0 && got.length > 4000) break; }
    await rd.cancel(); assert.ok(got.includes(Buffer.from([0xff, 0xd8])), 'a live JPEG frame arrived through the tunnel');
    const dl = await get('/download?path=' + encodeURIComponent(path.join(process.env.SAMMY_REMOTE_FILE_ROOTS, 'note.txt'))); assert.equal(await dl.text(), 'over the tunnel');
  }
  assert.equal((await get('/app/unpair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 200);
  cookie = ''; assert.equal((await get('/app/me')).status, 401);
  R.disableRemote(); await new Promise((x) => setTimeout(x, 1500));
  assert.equal(T.tunnelStatus().running, false);
});
