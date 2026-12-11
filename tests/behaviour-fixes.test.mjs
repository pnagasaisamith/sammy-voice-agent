// Four things the user hit on 2026-12-07: every command running twice, "noted" with nothing saved, a planner question that
// repeated for every "yes", and the wrong folder for a spoken path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mountListenRoutes } from '../voice/listenRoutes.js';
import { createListenState } from '../voice/listenState.js';
import { rememberFact, claimsRemembered, buildMessages, brainCommand } from '../agent/v3/brain.js';
import { plainWords } from '../agent/v3/mission.js';
import { askedPath, openAskedPath } from '../agent/v3/quick.js';

test('listen state says when the background listener has the microphone, so pages stay quiet', async () => {
  for (const background of [true, false]) {
    const app = express();
    mountListenRoutes(app, createListenState(), () => background);
    const server = app.listen(0);
    try {
      const body = await (await fetch(`http://127.0.0.1:${server.address().port}/api/listen/state`)).json();
      assert.equal(body.background, background);
    } finally { server.close(); }
  }
});

const memory = (keep = true) => { const rows = []; return { rows, saveFact: async (_k, f, o) => { assert.equal(o.literal, true); if (keep) rows.push(f); }, getLearnedFacts: async () => rows }; };

test('"saved" is only said after the fact is read back', async () => {
  const good = memory();
  assert.equal((await rememberFact("My sister's name is Test", 'k', good)).ok, true);
  assert.deepEqual(good.rows, ["My sister's name is Test"]);
  const lost = await rememberFact("My sister's name is Test", 'k', memory(false));
  assert.equal(lost.ok, false);
  assert.doesNotMatch(lost.message, /^saved/i);
});

test('passwords and ID numbers are not saved', async () => {
  const store = memory();
  const r = await rememberFact('remember my password is hunter2hunter2', 'k', store);
  assert.equal(r.ok, false);
  assert.equal(store.rows.length, 0);
});

test('a reply that claims to have remembered is recognised', () => {
  for (const s of ['Okay, noted.', "I'll remember that.", 'Saved.', "I've saved your family names."]) assert.equal(claimsRemembered(s), true, s);
  for (const s of ['Got the weather for you.', 'Your file is not saved yet?', 'Paris is the capital of France.']) assert.equal(claimsRemembered(s), false, s);
});

test('saved facts travel with the request', () => {
  assert.match(buildMessages('what is my sister called', { facts: ['My sister is Test'] })[0].content, /My sister is Test/);
  assert.doesNotMatch(buildMessages('open notepad')[0].content, /told you to remember/);
});

test('a bare yes with no question waiting starts nothing', async () => {
  const r = await brainCommand('Yes', { storageKey: 'test-bare-yes', turns: [{ goal: 'volume up', summary: 'Volume up.' }] });
  assert.equal(r.handled, true);
  assert.equal(r.message, 'Okay.');
  const failed = await brainCommand('yes', { storageKey: 'test-bare-yes', turns: [{ goal: 'send it', summary: 'This needs your confirmation.', ok: false }] });
  assert.equal(failed.ok, false);
  assert.match(failed.message, /not done/);
});

test('internal tool names never reach the user', () => {
  const ids = ['computer_look_at_screen', 'finish'];
  assert.doesNotMatch(plainWords('"computer_look_at_screen" means looking at your screen. Okay?', ids), /_/);
  assert.equal(plainWords('I used computer_look_at_screen and found it.', ids), 'I used computer look at screen and found it.');
  assert.equal(plainWords('Finished the download.', ids), 'Finished the download.');
  assert.equal(plainWords('Send this with computer_look_at_screen?', ids), 'Send this with computer look at screen?');
});

test('a spoken path opens exactly that path, and never starts a program', () => {
  assert.equal(askedPath('Open the file at C:\\Users\\me\\Documents\\My Pictures'), 'C:\\Users\\me\\Documents\\My Pictures');
  assert.equal(askedPath('can you open C:/tools/readme.txt please?'), 'C:\\tools\\readme.txt');
  assert.equal(askedPath('open my documents folder'), null);
  assert.equal(askedPath('open youtube'), null);
  const opened = [];
  const deps = { exists: (p) => !p.includes('missing'), follow: (p) => p, open: (p) => opened.push(p) };
  assert.equal(openAskedPath('C:\\a\\notes.txt', deps).ok, true);
  assert.equal(openAskedPath('C:\\a\\setup.exe', deps).ok, false);
  assert.equal(openAskedPath('C:\\a\\run.bat.', deps).ok, false);
  assert.equal(openAskedPath('C:\\a\\missing', deps).ok, false);
  assert.deepEqual(opened, ['C:\\a\\notes.txt']);
});
