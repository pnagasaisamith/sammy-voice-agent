import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHub, loadPairingCode } from '../agent/v3/companionHub.js';
import { COMPANION_TOOLS, __setHubForTests } from '../agent/v3/tools/companion.js';
import { TOOLS } from '../agent/v3/toolRegistry.js';

const CODE = 'ABC123DEF0';
async function boot() {
  const hub = createHub({ code: CODE, port: 0, timeoutMs: 1500 });
  const port = await hub.start();
  return { hub, port };
}
const connect = (port, origin) => new Promise((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/companion`, origin ? { headers: { Origin: origin } } : {});
  ws.on('open', () => resolve({ ws }));
  ws.on('error', () => resolve({ ws, failed: true }));
});
const closed = (ws) => new Promise((r) => ws.on('close', (code) => r(code)));
const next = (ws) => new Promise((r) => ws.once('message', (d) => r(JSON.parse(String(d)))));

async function pair(port, browser = 'chrome') {
  const { ws } = await connect(port);
  const w = next(ws);
  ws.send(JSON.stringify({ type: 'hello', code: CODE, browser, version: '1' }));
  assert.equal((await w).type, 'welcome');
  return ws;
}

test('wrong pairing code is refused and never listed', async () => {
  const { hub, port } = await boot();
  const { ws } = await connect(port);
  const c = closed(ws);
  ws.send(JSON.stringify({ type: 'hello', code: 'WRONG', browser: 'chrome' }));
  assert.equal(await c, 4401);
  assert.equal(hub.status().browsers.length, 0);
  await hub.stop();
});

test('commands before hello are refused (pairing required)', async () => {
  const { hub, port } = await boot();
  const { ws } = await connect(port);
  const c = closed(ws);
  ws.send(JSON.stringify({ id: 1, op: 'tabs' }));
  assert.equal(await c, 4401);
  await hub.stop();
});

test('a web page origin is refused even before the code', async () => {
  const { hub, port } = await boot();
  const { ws } = await connect(port, 'https://evil.example');
  assert.equal(await closed(ws), 4403);
  await hub.stop();
});

test('paired client: commands route to the right browser and answers are matched by id', async () => {
  const { hub, port } = await boot();
  const chrome = await pair(port, 'chrome');
  const edge = await pair(port, 'edge');
  chrome.on('message', (d) => { const m = JSON.parse(String(d)); if (m.op === 'tabs') chrome.send(JSON.stringify({ id: m.id, ok: true, tabs: [{ id: 1, title: 'C' }] })); });
  edge.on('message', (d) => { const m = JSON.parse(String(d)); if (m.op === 'tabs') edge.send(JSON.stringify({ id: m.id, ok: true, tabs: [{ id: 9, title: 'E' }] })); });
  assert.equal((await hub.send('tabs', {}, { browser: 'edge' })).tabs[0].title, 'E');
  assert.equal((await hub.send('tabs', {}, { browser: 'chrome' })).tabs[0].title, 'C');
  assert.equal(hub.status().browsers.length, 2);
  await hub.stop();
});

test('no browser connected is reported honestly, and a silent browser times out', async () => {
  const { hub, port } = await boot();
  const r = await hub.send('tabs');
  assert.equal(r.ok, false); assert.equal(r.notConnected, true);
  await pair(port);
  const t = await hub.send('tabs'); // fake client never answers
  assert.equal(t.ok, false); assert.match(t.error, /did not answer/);
  await hub.stop();
});

test('tools: registered, close needs confirmation, password typing is a client-side refusal path', async () => {
  for (const id of Object.keys(COMPANION_TOOLS)) assert.ok(TOOLS[id], `${id} in registry`);
  assert.equal(COMPANION_TOOLS.companion_close_tabs.confirm, true);
  assert.equal(TOOLS.companion_click.confirm, false);
});

test('tools: companion_close_tabs closes only matching tabs and verifies', async () => {
  const { hub, port } = await boot();
  const ws = await pair(port);
  let tabs = [{ id: 1, title: 'Reels', url: 'https://www.instagram.com/reels/' }, { id: 2, title: 'Docs', url: 'https://docs.example.com' }, { id: 3, title: 'x', url: 'https://instagram.com/a' }];
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    if (m.op === 'tabs') ws.send(JSON.stringify({ id: m.id, ok: true, tabs }));
    if (m.op === 'close') { tabs = tabs.filter((t) => !m.tabIds.includes(t.id)); ws.send(JSON.stringify({ id: m.id, ok: true, closed: m.tabIds.length })); }
  });
  __setHubForTests(hub);
  const t = COMPANION_TOOLS.companion_close_tabs;
  const r = await t.handler({ match: 'instagram.com' });
  assert.equal(r.closed, 2);
  assert.deepEqual(tabs.map((x) => x.id), [2]);
  assert.equal((await t.verify({ match: 'instagram.com' }, r)).verified, true);
  assert.equal((await t.handler({ match: 'a' })).ok, false); // too short to be safe
  __setHubForTests(null);
  await hub.stop();
});

test('tools: unpaired state gives an install hint, not a fake success', async () => {
  const hub = createHub({ code: CODE, port: 0 });
  await hub.start();
  __setHubForTests(hub);
  const r = await COMPANION_TOOLS.companion_read_page.handler({});
  assert.equal(r.ok, false); assert.equal(r.notConnected, true); assert.match(r.howToInstall.join(' '), /README/);
  assert.equal((await COMPANION_TOOLS.companion_read_page.verify({}, r)).verified, false);
  __setHubForTests(null);
  await hub.stop();
});

test('pairing code is created once and then stable', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cmp-')), 'c.json');
  const a = loadPairingCode(f); const b = loadPairingCode(f);
  assert.equal(a, b); assert.ok(a.length >= 10);
});

test('extension never asks for cookie/password-related permissions', () => {
  const m = JSON.parse(fs.readFileSync(new URL('../companion/manifest.json', import.meta.url), 'utf8'));
  for (const bad of ['cookies', 'webRequest', 'history', 'passwords', 'debugger', 'nativeMessaging']) assert.ok(!m.permissions.includes(bad), bad);
  const src = ['background.js', 'pageFns.js'].map((f) => fs.readFileSync(new URL(`../companion/${f}`, import.meta.url), 'utf8')).join('\n');
  assert.ok(!/document\.cookie|chrome\.cookies/.test(src));
});
