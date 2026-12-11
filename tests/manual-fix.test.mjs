import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SAMMY_BRAIN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-mf-'));
const P = await import('../brain/personal.js');
const L = await import('../brain/lessons.js');
const { handleManualClick, recentFailure } = await import('../agent/v3/manualFixRoutes.js');
const NOW = new Date('2026-12-03T10:00:00Z').getTime();
const MIN = 60_000;
const failed = (url = 'https://www.instagram.com/reels/') => ({ id: 'f1', goal: 'like this reel', status: 'failed', summary: 'opened the likes list', at: NOW, url });
const LESSON = { situation: 'like on a reels page', wrong: 'opened the Likes list', right: 'press the heart button', site: 'instagram.com', confidence: 0.6 };
const complete = async () => JSON.stringify({ lesson: LESSON });

beforeEach(() => { P.forgetEverything(); P.setPersonalSource('lessons', true); });

test('lessons off: the click is ignored and nothing is stored', async () => {
  P.setPersonalSource('lessons', false);
  let called = 0;
  const r = await handleManualClick({ what: 'Like', url: 'https://www.instagram.com/reels/' }, { note: async () => { called++; }, now: NOW + MIN });
  assert.match(r.ignored, /off/); assert.equal(called, 0);
});

test('no failed task: ignored', async () => {
  let called = 0;
  const r = await handleManualClick({ what: 'Like', url: 'https://www.instagram.com/reels/' }, { note: async () => { called++; }, now: NOW });
  assert.match(r.ignored, /no recent failed/); assert.equal(called, 0);
});

test('failed task then a click on the same site: noted; a running task, another site, or an old failure: not', async () => {
  await L.observeTurn(failed(), { complete, now: NOW });
  assert.ok(recentFailure(NOW + 2 * MIN));
  const calls = [];
  const note = async (a) => { calls.push(a); return { ok: true, written: [] }; };
  const click = { what: 'Like', url: 'https://www.instagram.com/reels/abc' };

  assert.match((await handleManualClick(click, { running: () => true, note, now: NOW + 2 * MIN })).ignored, /running/);
  assert.match((await handleManualClick({ ...click, url: 'https://news.ycombinator.com/' }, { note, now: NOW + 2 * MIN })).ignored, /instagram\.com/);
  assert.match((await handleManualClick(click, { note, now: NOW + 30 * MIN })).ignored, /no recent failed/);
  assert.equal(calls.length, 0);

  const r = await handleManualClick(click, { note, now: NOW + 2 * MIN });
  assert.equal(r.noted, true); assert.equal(calls.length, 1);
  assert.equal(calls[0].what, 'clicked "Like"');
});

test('end to end with the real noteManualFix: a lesson is written from the by-hand click', async () => {
  await L.observeTurn(failed(), { complete, now: NOW });
  const real = (a, o) => L.noteManualFix(a, { complete, now: o.now });
  const r = await handleManualClick({ what: 'Like', url: 'https://www.instagram.com/reels/abc' }, { note: real, now: NOW + 2 * MIN });
  assert.equal(r.noted, true); assert.equal(r.written, 1);
  assert.equal(r.action, 'created');
  assert.match(P.readJson('lessons.json', [])[0].right, /heart button/);
});
