import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBrowserWindow, fallbackView, feedVisits, foregroundWindow, __resetSeenForTests, notConnectedResult } from '../agent/v3/companionFallback.js';

test('parseBrowserWindow: strips the browser suffix, ignores other apps', () => {
  assert.deepEqual(parseBrowserWindow({ app: 'chrome', title: 'Lo-fi mix - YouTube - Google Chrome' }), { browser: 'Chrome', pageTitle: 'Lo-fi mix - YouTube' });
  assert.equal(parseBrowserWindow({ app: 'msedge', title: 'Docs and 3 more pages - Personal - Microsoft​ Edge' }).browser, 'Edge');
  assert.equal(parseBrowserWindow({ app: 'notepad', title: 'x' }), null);
  assert.equal(parseBrowserWindow(null), null);
});

test('fallbackView: not-connected + install steps + title only when a browser is in front', async () => {
  const on = await fallbackView({ fg: async () => ({ app: 'chrome', title: 'Cats - Google Chrome' }) });
  assert.equal(on.ok, false); assert.equal(on.notConnected, true);
  assert.ok(on.howToInstall.length >= 3);
  assert.equal(on.fallback.available, true); assert.equal(on.fallback.limited, true); assert.equal(on.fallback.activePageTitle, 'Cats');
  const off = await fallbackView({ fg: async () => ({ app: 'Code', title: 'x' }) });
  assert.equal(off.fallback.available, false);
  assert.equal(notConnectedResult().extensionConnected, false);
});

test('foregroundWindow: parses helper output, null on error / non-windows', async () => {
  const ok = await foregroundWindow({ platform: 'win32', exec: (_p, _a, _o, cb) => cb(null, '{"app":"chrome","title":"T"}\n') });
  assert.deepEqual(ok, { app: 'chrome', title: 'T' });
  assert.equal(await foregroundWindow({ platform: 'win32', exec: (_p, _a, _o, cb) => cb(new Error('x')) }), null);
  assert.equal(await foregroundWindow({ platform: 'linux' }), null);
});

test('feedVisits: only the active http(s) tab, deduped', () => {
  __resetSeenForTests();
  const got = [];
  const note = (v) => { got.push(v); return v; };
  const tabs = [{ active: true, url: 'https://a.com/x', title: 'A' }, { active: false, url: 'https://b.com', title: 'B' }, { active: true, url: 'chrome://settings', title: 'S' }];
  const T = 1_700_000_000_000;
  assert.equal(feedVisits(tabs, { now: T, note }), 1);
  assert.equal(feedVisits(tabs, { now: T + 1000, note }), 0);              // same page again soon: not re-noted
  assert.equal(feedVisits(tabs, { now: T + 6 * 60_000, note }), 1);        // later: noted again
  assert.equal(got[0].url, 'https://a.com/x');
});
