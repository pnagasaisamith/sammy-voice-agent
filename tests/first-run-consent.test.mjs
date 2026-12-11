import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-fr-'));
process.env.SAMMY_BRAIN_DIR = path.join(tmp, 'brain');
const personal = await import('../brain/personal.js');
const { createListenState } = await import('../voice/listenState.js');
const { needsConsent, applyConsent, consentModel, readFirstRun } = await import('../electron/consent.mjs');
const { firstRunState } = await import('../agent/v3/firstRunRoutes.js');
const { trayModel } = await import('../electron/trayState.mjs');

test('fresh install: consent needed, every switch off', () => {
  const ls = createListenState({ file: path.join(tmp, 'ls.json') });
  assert.equal(needsConsent({ dataDir: tmp, listenState: ls }), true);
  const m = consentModel({ personal, listenState: ls });
  assert.equal(m.sources.length, 4);
  assert.ok(m.sources.every((s) => s.on === false)); assert.equal(m.listen, false); assert.equal(m.startWithWindows, false);
});

test('applying answers: only explicit true turns things on; shown once; first-run.json written', () => {
  const ls = createListenState({ file: path.join(tmp, 'ls2.json') });
  const r = applyConsent({ sources: { lessons: true, history: 'yes', bogus: true }, listen: true }, { dataDir: tmp, personal, listenState: ls, now: 1234 });
  assert.deepEqual(r.sources, { activity: false, history: false, memory: false, lessons: true });
  assert.equal(r.listen, true); assert.equal(r.startWithWindows, false);
  assert.equal(personal.isOn('lessons'), true); assert.equal(personal.isOn('history'), false);
  assert.equal(readFirstRun(tmp).shownAt, 1234);
  assert.equal(needsConsent({ dataDir: tmp, listenState: ls }), false);
  assert.equal(firstRunState(tmp).shown, true);
});

test('reopening and turning a source off wipes it; shownAt is kept', () => {
  const ls = createListenState({ file: path.join(tmp, 'ls3.json') });
  personal.writeJson('lessons.json', [{ x: 1 }]);
  applyConsent({ sources: {} }, { dataDir: tmp, personal, listenState: ls, now: 9999 });
  assert.equal(personal.isOn('lessons'), false);
  assert.equal(personal.readJson('lessons.json', null), null);
  assert.equal(readFirstRun(tmp).shownAt, 1234);
});

test('already answered the old dialog: not asked again; tray has a way back', () => {
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-fr2-'));
  const ls = createListenState({ file: path.join(dir2, 'ls.json') });
  ls.answerConsent({ listen: false, startWithWindows: false });
  assert.equal(needsConsent({ dataDir: dir2, listenState: ls }), false);
  assert.ok(trayModel(ls.snapshot(), []).items.some((i) => i.id === 'privacy'));
});

// ── showConsent with a fake BrowserWindow/ipcMain: no real window is opened ──
function fakeElectron() {
  const handlers = new Map(); const wins = [];
  class FakeWin {
    constructor() { this.webContents = {}; this.ev = {}; wins.push(this); }
    on(n, f) { this.ev[n] = f; } removeMenu() {} focus() {} show() {}
    loadFile() { return Promise.resolve(); }
    close() { this.ev.closed?.(); }
  }
  return { BrowserWindow: FakeWin, ipcMain: { handle: (n, f) => handlers.set(n, f), removeHandler: (n) => handlers.delete(n) }, handlers, wins };
}

test('showConsent: closing without saving on first run keeps all off; reopened + closed leaves settings; IPC save applies', async () => {
  const { showConsent } = await import('../electron/consent.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-fr3-'));
  const ls = createListenState({ file: path.join(dir, 'ls.json') });
  let e = fakeElectron(); let applied = 0;
  let p = showConsent({ ...e, dataDir: dir, personal, listenState: ls, onApplied: () => { applied++; } });
  e.wins[0].ev.closed();                       // X button, nothing chosen
  let r = await p;
  assert.equal(r.listen, false); assert.equal(applied, 1);
  assert.ok(readFirstRun(dir).shownAt > 0);
  personal.setPersonalSource('memory', true);  // reopened later and closed with X: the user's settings are untouched
  e = fakeElectron();
  p = showConsent({ ...e, dataDir: dir, personal, listenState: ls });
  e.wins[0].ev.closed();
  r = await p;
  assert.equal(r.unchanged, true); assert.equal(personal.isOn('memory'), true);
  e = fakeElectron();                          // a save from the window's own webContents applies; a foreign sender is refused
  p = showConsent({ ...e, dataDir: dir, personal, listenState: ls });
  assert.equal(e.handlers.get('consent:save')({ sender: {} }, { sources: { lessons: true } }).ok, false);
  const saved = e.handlers.get('consent:save')({ sender: e.wins[0].webContents }, { sources: { lessons: true }, listen: false });
  assert.equal(saved.sources.lessons, true); assert.equal(saved.sources.memory, false);
  await new Promise((res) => setImmediate(res));
  await p;
  assert.equal(personal.isOn('lessons'), true); assert.equal(personal.isOn('memory'), false);
});
