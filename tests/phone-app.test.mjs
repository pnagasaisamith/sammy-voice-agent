// The phone app: every built-in button is a sentence Sammy knows, the page is self-contained and its script parses,
// phone commands go to the laptop's own mission path exactly once, and only an idle screen can be woken from a phone.
// "Recognised" here means a parser or the brain accepts the sentence; it does NOT mean each one was run on a real screen.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-phone-'));
// Never the live bridge, launcher, Tailscale, paired phones or saved settings.
process.env.SAMMY_REMOTE_PORT = '18793';
process.env.SAMMY_LAUNCHER_PORT = '18897';
process.env.SAMMY_TAILSCALE = path.join(dir, 'noop-tailscale.mjs'); fs.writeFileSync(process.env.SAMMY_TAILSCALE, '');
process.env.SAMMY_REMOTE_STATE = path.join(dir, 'devices.json');
process.env.SAMMY_REMOTE_SETTINGS = path.join(dir, 'settings.json');

const APP = await import('../agent/v3/remoteApp.js');

test('the page is assembled from its parts and its script parses', () => {
  const html = APP.APP_HTML;
  assert.ok(!html.includes('/*CSS*/') && !html.includes('/*JS*/') && !html.includes('/*ACTIONS*/'), 'every placeholder filled');
  assert.ok(html.includes('Pair with your laptop') && html.includes('viewport-fit=cover') && html.includes('safe-area-inset-bottom'));
  const script = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
  new Function(script);                                                   // throws on a syntax error
  assert.ok(!/https?:\/\//.test(script), 'the app calls only its own laptop');
  const ids = [...script.matchAll(/\$\('([A-Za-z][\w-]*)'\)/g)].map((m) => m[1]);
  for (const id of new Set(ids)) assert.ok(html.includes(`id="${id}"`), `#${id} is in the page`);
});

test('no built-in button shuts the laptop down or cuts its connection', () => {
  const all = APP.PHONE_ACTIONS.flatMap((g) => g.items.map((i) => i[1]));
  assert.ok(all.length >= 180, `${all.length} actions`);
  assert.equal(new Set(all).size, all.length, 'no duplicates');
  for (const g of all) assert.ok(!/shut ?down|restart|reboot|sleep the|hibernate|sign out|log ?off|turn off (the )?(wifi|wi-fi|bluetooth)|\bdelete\b(?!$)|empty (the )?recycle/i.test(g.replace(/^press delete$/, '')), g);
});

test('every device button is read by an exact parser, as what it says (nothing is run)', async () => {
  const { detectActions } = await import('../agent/actionEngine.js');
  const { parseReflex } = await import('../agent/v3/reflex.js');
  const read = (p) => (detectActions(p) || []).map((s) => s.action.id);
  for (const g of APP.PHONE_ACTIONS.filter((x) => x.id !== 'info')) {          // "Ask" questions are answered by the brain
    for (const [, phrase] of g.items) assert.ok(read(phrase).length || parseReflex(phrase), `no parser reads "${phrase}"`);
    for (const [, phrase] of g.items) if (phrase.startsWith('press ')) assert.deepEqual(read(phrase), ['press_keys'], phrase);
  }
});

test('from the phone, nothing puts the laptop to sleep or off Wi-Fi (stubs only: nothing real is touched)', async () => {
  const { asPhone, CUTS_OFF, soundsLikeCutOff } = await import('../agent/v3/fromPhone.js');
  const { runAction, detectActions } = await import('../agent/actionEngine.js');
  const { setRadio } = await import('../agent/v3/radio.js');
  let ran = 0;
  const sleep = { ...detectActions('put the laptop to sleep')[0].action, run: async () => { ran += 1; return { ok: true, message: 'slept' }; } };
  assert.equal(sleep.id, 'sleep');
  for (const opts of [{}, { confirmed: true }]) {
    const r = await asPhone(() => runAction(sleep, {}, 'phone-test', opts));
    assert.equal(r.message, CUTS_OFF);
  }
  const spy = async () => { ran += 1; return { out: 'STATE=On' }; };
  assert.equal((await asPhone(async () => { await null; return setRadio('wifi', 'off', spy); })).message, CUTS_OFF);
  assert.equal(ran, 0);
  await setRadio('wifi', 'off', spy);                      // the same words on the laptop still reach it
  assert.equal(ran, 1);
  for (const g of ['shut down the pc', 'turn off wifi', 'disconnect the network', 'quit tailscale']) assert.ok(soundsLikeCutOff(g), g);
  for (const g of ['turn off the lights in paint', 'open wifi settings']) assert.ok(!soundsLikeCutOff(g), g);
});

test('the bridge hands a command to the laptop once, and a phone cannot wake a screen that was stopped', async () => {
  const R = await import('../agent/v3/remote.js');
  const seen = [];
  const laptop = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => { body += c; });
    req.on('end', () => { seen.push(JSON.parse(body)); res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end('data: {"type":"done","succeeded":true,"report":{"summary":"from the laptop"}}\n\n'); });
  });
  await new Promise((ok) => laptop.listen(0, '127.0.0.1', ok));
  R.useLocalServer(`http://127.0.0.1:${laptop.address().port}`);
  const started = await R.enableRemote({ bindHost: '127.0.0.1', tunnel: 'funnel', skipTunnel: true, desktop: true, hours: 1 });
  try {
    assert.equal(started.ok, true, JSON.stringify(started));
    const base = `http://127.0.0.1:${R.remoteStatus().port}`;
    const paired = await fetch(`${base}/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: R.createPairing().code, name: 'test phone' }) });
    const cookie = String(paired.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie.startsWith('sammy_dev='), `paired (${paired.status})`);
    const as = (url, o = {}) => fetch(base + url, { ...o, headers: { Cookie: cookie, 'Content-Type': 'application/json', ...(o.headers || {}) } });

    const out = await (await as('/mission', { method: 'POST', body: JSON.stringify({ goal: 'battery status', confirm: true, confirmed: true }) })).text();
    assert.ok(out.includes('from the laptop'), out);
    assert.deepEqual(seen, [{ goal: 'battery status', source: 'phone', interactive: false }], 'once, and nothing that could approve it');

    R.stopSharing('nobody watched', { idle: true });
    assert.equal((await (await as('/app/me')).json()).canWake, true);
    assert.equal((await as('/desktop/wake', { method: 'POST', body: '{}' })).status, 200);
    assert.equal((await (await as('/app/me')).json()).desktop, true);

    R.stopSharing('Stop clicked in Sammy');
    assert.equal((await (await as('/app/me')).json()).canWake, false);
    assert.equal((await as('/desktop/wake', { method: 'POST', body: '{}' })).status, 403);
    assert.equal((await fetch(`${base}/desktop/wake`, { method: 'POST' })).status, 401, 'not without pairing');
    assert.equal((await fetch(`${base}/apps`)).status, 401);
  } finally {
    await R.disableRemote(); R.useLocalServer(null); laptop.close();
  }
});
