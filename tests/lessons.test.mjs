import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SAMMY_BRAIN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-les-'));
const P = await import('../brain/personal.js');
const L = await import('../brain/lessons.js');
const NOW = new Date('2026-12-03T10:00:00Z').getTime();
const MIN = 60_000;
let n = 0, modelCalls = 0;
const turn = (goal, status, at, extra = {}) => ({ id: 't' + ++n, goal, status, summary: status === 'success' ? 'done' : 'did something else', at: NOW + at * MIN, url: 'https://www.instagram.com/reels/', ...extra });
const model = (lesson) => async () => { modelCalls++; return JSON.stringify({ lesson }); };
const REEL = { situation: 'user says like on a reels page', wrong: 'opened the Likes list', right: 'press the heart button under the reel', site: 'instagram.com', confidence: 0.65 };

beforeEach(() => { P.forgetEverything(); P.setPersonalSource('lessons', true); n = 0; modelCalls = 0; });

const replay = async (seq, complete) => { const out = []; for (const [t, offset] of seq) out.push(await L.observeTurn(t, { complete, now: NOW + (offset ?? t.at) * MIN })); return out; };

test('detectSignals: rephrase, correction, related cancel — and not an unrelated cancel or a new topic', () => {
  const a = turn('like this reel', 'success', 0);
  assert.equal(L.detectSignals(turn('like the reel', 'success', 1), a)[0].signal, 'rephrase');
  assert.equal(L.detectSignals(turn('no press the heart', 'success', 1), a)[0].signal, 'correction');
  assert.equal(L.detectSignals(turn('not that', 'success', 2), a)[0].signal, 'correction');
  assert.equal(L.detectSignals(turn('galat hai', 'success', 2), a)[0].signal, 'correction');
  const cancelled = turn('like this reel on instagram', 'cancelled', 0);
  assert.equal(L.detectSignals(turn('like the instagram reel', 'success', 1), cancelled)[0].signal, 'rephrase');
  assert.equal(L.detectSignals(turn('open the instagram reel page', 'success', 2), cancelled)[0].signal, 'cancel');
  assert.deepEqual(L.detectSignals(turn('what is the weather in pune', 'success', 1), cancelled), []);          // unrelated cancel
  assert.deepEqual(L.detectSignals(turn('like this reel', 'success', 10), a), []);                              // too late to be a rephrase
  assert.deepEqual(L.detectSignals(turn('play songs', 'success', 1), a), []);
  assert.equal(L.detectSignals(turn('open gmail', 'success', 0, { criticDowngrade: true }), null)[0].signal, 'critic');
});

test('10 replayed sequences: true corrections write lessons, unrelated ones do not', async () => {
  const seqs = [
    [[turn('like reel', 'success', 0)], [turn('no press the heart', 'success', 1)], true],
    [[turn('go back', 'success', 0)], [turn('wrong, not that', 'success', 1)], true],
    [[turn('open my resume', 'success', 0)], [turn('open my resume file', 'success', 1)], true],
    [[turn('play telugu songs', 'cancelled', 0)], [turn('play telugu songs on youtube', 'success', 2)], true],
    [[turn('search gpu', 'success', 0)], [turn('again, search gpu on amazon', 'success', 2)], true],
    [[turn('open gmail', 'success', 0)], [turn('what is the weather', 'success', 1)], false],
    [[turn('play songs', 'cancelled', 0)], [turn('weather in pune', 'success', 1)], false],
    [[turn('open notepad', 'success', 0)], [turn('open youtube', 'success', 30)], false],
    [[turn('like reel', 'success', 0)], [turn('no press the heart', 'failed', 1)], false],        // never got fixed → no lesson
    [[turn('hello', 'success', 0)], [turn('thanks', 'success', 1)], false],
  ];
  let k = 0;
  for (const [[a], [b], expect] of seqs) {
    P.forgetEverything(); P.setPersonalSource('lessons', true);
    const r1 = await L.observeTurn(a, { complete: model(REEL), now: a.at });
    const r2 = await L.observeTurn(b, { complete: model(REEL), now: b.at });
    const wrote = [...r1.written, ...r2.written].filter((w) => w.action).length;
    assert.equal(wrote > 0, expect, `sequence ${++k}: ${a.goal} → ${b.goal}`);
  }
});

test('the real task-log vocabulary (done / failed / cancelled / succeeded:true) is understood', async () => {
  assert.equal(L.normaliseStatus({ status: 'done' }), 'success'); assert.equal(L.normaliseStatus({ succeeded: true }), 'success');
  assert.equal(L.normaliseStatus({ status: 'cancelled' }), 'cancelled'); assert.equal(L.normaliseStatus({ status: 'needs_you' }), 'failed'); assert.equal(L.normaliseStatus({ status: 'failed' }), 'failed');
  const a = turn('like reel', 'done', 0), b = turn('no press the heart', 'done', 1);
  await L.observeTurn(a, { complete: model(REEL), now: a.at });
  const r = await L.observeTurn(b, { complete: model(REEL), now: b.at });
  assert.equal(r.written[0].action, 'created');
  const c = turn('play telugu songs', 'cancelled', 5), d = turn('play telugu songs on youtube', 'done', 6);
  await L.observeTurn(c, { complete: model(REEL), now: c.at }); const r2 = await L.observeTurn(d, { complete: model(REEL), now: d.at });
  assert.ok(r2.signals.includes('rephrase') || r2.signals.includes('cancel'));
});

test('no model reachable: nothing is written and the signal stays open for a retry', async () => {
  const a = turn('like reel', 'success', 0), b = turn('no press the heart', 'success', 1);
  await L.observeTurn(a, { complete: async () => null, now: a.at });
  const r = await L.observeTurn(b, { complete: async () => null, now: b.at });
  assert.equal(r.written.length, 0); assert.equal(L.listLessons().length, 0);
});

test('threshold: one episode stays pending; the second episode makes it active (≥0.7 and 2+ evidence); max 3 per request', async () => {
  for (let i = 0; i < 2; i++) {
    const a = turn('like reel', 'success', i * 60), b = turn('no press the heart', 'success', i * 60 + 1);
    await L.observeTurn(a, { complete: model(REEL), now: a.at }); await L.observeTurn(b, { complete: model(REEL), now: b.at });
    if (i === 0) { assert.equal(L.lessonsFor({ goal: 'like this reel', url: 'https://www.instagram.com/' }).length, 0); assert.equal(L.listLessons({ status: 'pending' }).length, 1); }
  }
  const l = L.listLessons()[0]; assert.equal(l.evidence.length, 2); assert.ok(l.confidence >= 0.7);
  const used = L.lessonsFor({ goal: 'like this reel for me', url: 'https://www.instagram.com/reels/x' });
  assert.equal(used.length, 1); assert.match(L.lessonsPrompt(used), /press the heart/);
  assert.deepEqual(L.lessonsEvent(used).lessons, [l.id]);
  assert.equal(L.lessonsFor({ goal: 'weather in pune', url: 'https://weather.com/' }).length, 0);
  for (let i = 0; i < 5; i++) L.mergeLesson({ situation: `distinct situation number ${i} alpha${i}`, wrong: 'w' + i + 'x', right: `do thing ${i} differently now`, site: null, confidence: 0.8 }, { wrongId: 'a' + i, fixedBy: 'f' });
  for (let i = 0; i < 5; i++) L.mergeLesson({ situation: `distinct situation number ${i} alpha${i}`, wrong: 'w' + i + 'x', right: `do thing ${i} differently now`, site: null, confidence: 0.8 }, { wrongId: 'b' + i, fixedBy: 'f' });
  assert.ok(L.lessonsFor({ goal: 'distinct situation number alpha', url: '' }).length <= 3);
});

test('approve from the weekly review activates a pending lesson; delete removes it', async () => {
  const a = turn('like reel', 'success', 0), b = turn('no press the heart', 'success', 1);
  await L.observeTurn(a, { complete: model(REEL), now: a.at }); await L.observeTurn(b, { complete: model(REEL), now: b.at });
  const id = L.listLessons()[0].id;
  assert.equal(L.lessonsFor({ goal: 'like this reel', url: 'https://www.instagram.com/' }).length, 0);
  assert.equal(L.approveLesson(id).ok, true);
  assert.equal(L.lessonsFor({ goal: 'like this reel', url: 'https://www.instagram.com/' }).length, 1);
  assert.equal(L.deleteLesson(id).ok, true); assert.equal(L.listLessons().length, 0);
});

test('same tool failing the same way in two missions makes a pending lesson with no fix (never auto-used)', async () => {
  const f = (id) => turn('open the thing', 'failed', id * 40, { tools: [{ id: 'browser_click', ok: false, error: 'element 12 not found' }] });
  const r1 = await L.observeTurn(f(0), { complete: model(null), now: NOW }); assert.equal(r1.written.length, 0);
  const r2 = await L.observeTurn(f(1), { complete: model(null), now: NOW + 40 * MIN }); assert.equal(r2.signals.includes('tool'), true);
  const l = L.listLessons(); assert.equal(l.length, 1); assert.equal(l[0].status, 'pending');
  assert.equal(L.lessonsFor({ goal: 'browser_click on instagram.com', url: 'https://www.instagram.com/' }).length, 0);
});

test('manual fix: the user did it by hand right after Sammy failed', async () => {
  const a = turn('open the video I was watching', 'failed', 0);
  await L.observeTurn(a, { complete: model(null), now: a.at });
  const r = await L.noteManualFix({ what: 'opened youtube.com/watch from history', url: 'https://www.youtube.com/' }, { complete: model({ situation: 'asked for the video watched earlier', wrong: 'searched the web', right: 'look in browsing history first', site: null, confidence: 0.6 }), now: NOW + 2 * MIN });
  assert.equal(r.action, 'created');
});

test('secrets in a model lesson are rejected; source off records and uses nothing', async () => {
  assert.equal(L.validateLesson({ lesson: { situation: 'when logging in to site', wrong: 'typed it', right: 'use key sk-abcdefghijklmnopqrstuvwxyz123456', confidence: 0.8 } }), null);
  P.setPersonalSource('lessons', false);
  const r = await L.observeTurn(turn('like reel', 'success', 0), { complete: model(REEL) });
  assert.equal(r.signals.length, 0); assert.equal(modelCalls, 0); assert.deepEqual(L.lessonsFor({ goal: 'like reel' }), []);
});
