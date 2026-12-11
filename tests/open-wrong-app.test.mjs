import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchStartApp } from '../agent/actionEngine.js';
import { scoreApp } from '../agent/v3/uia.js';
import { previewCommand } from '../agent/v3/quick.js';

// Found live 2026-12-09: "open Instagram and open the reels" launched Spreadsheet Compare ("reads" sits inside "spreadsheet"),
// and "open shorts" snapped to Google Sheets. A word that names a part of a site or app is never a different app.
const APPS = ['Spreadsheet Compare', 'Microsoft Excel', 'Spotify', 'Sheets Pro', 'Calculator', 'Windows Terminal', 'Paint', 'Xbox'].map((name) => ({ name, id: name }));

test('Start-menu matching is by whole words, never mid-word', () => {
  assert.equal(matchStartApp('reads', APPS), null);
  assert.equal(matchStartApp('reels', APPS), null);
  assert.equal(matchStartApp('read', APPS), null);
  assert.equal(matchStartApp('prea', APPS), null);
  assert.equal(matchStartApp('spreadsheet', APPS)?.name, 'Spreadsheet Compare');
  assert.equal(matchStartApp('spot', APPS)?.name, 'Spotify');
  assert.equal(matchStartApp('calculator', APPS)?.name, 'Calculator');
  assert.equal(matchStartApp('the terminal app', APPS)?.name, 'Windows Terminal');
});

test('the scorer behind open_app never picks a mid-word hit', () => {
  assert.equal(scoreApp('reads', APPS).best, null);
  assert.equal(scoreApp('reels', APPS).best, null);
  assert.equal(scoreApp('spreadsheet', APPS).best?.name, 'Spreadsheet Compare');
});

test('words that name a part of a site or app are not apps', () => {
  for (const w of ['reels', 'shorts', 'stories', 'inbox', 'my orders', 'cart', 'feed', 'liked songs', 'trending', 'messages', 'notifications', 'playlist']) {
    const d = previewCommand(`open ${w}`);
    const wrongApp = d.kind === 'open_app' && d.generic === false;
    assert.equal(wrongApp, false, `"open ${w}" must not snap to a table app (${JSON.stringify(d)})`);
  }
});

test('"open a site and open something inside it" goes to the brain, not to two launches', () => {
  for (const s of ['open instagram and open reels', 'open youtube and open shorts', 'open amazon and open my orders', 'open spotify and open liked songs']) {
    assert.equal(previewCommand(s).kind, 'brain', s);
  }
  assert.equal(previewCommand('open youtube and open spotify').kind, 'chain', 'two real things are still a quick chain');
});
