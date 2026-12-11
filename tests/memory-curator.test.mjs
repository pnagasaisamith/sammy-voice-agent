import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SAMMY_BRAIN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-cur-'));
const P = await import('../brain/personal.js');
const C = await import('../brain/curator.js');
const DAY = 86400_000;
const NOW = new Date('2026-12-03T10:00:00Z').getTime();

let calls = 0;
const fake = (facts) => async () => { calls++; return JSON.stringify({ facts }); };
beforeEach(() => { P.forgetEverything(); P.setPersonalSource('memory', true); calls = 0; });

test('cheap gate: chatter never reaches the model', async () => {
  for (const t of ['play this song', 'open youtube', 'what is the weather', 'ok thanks', 'search gpu prices']) {
    const r = await C.curateTurn(t, { complete: fake([]), now: NOW }); assert.equal(r.modelCalled, false, t);
  }
  assert.equal(calls, 0);
});

test('keeps stable useful facts with their source sentence; skips low-value ones', async () => {
  const msg = 'I study at NITK in Mangaluru and I love Anirudh songs, also play this one now';
  const r = await C.curateTurn(msg, { now: NOW, complete: fake([
    { kind: 'college', value: 'NITK', sentence: 'I study at NITK', stable: 0.9, useful: 0.9, about: 'user' },
    { kind: 'city', value: 'Mangaluru', sentence: 'in Mangaluru', stable: 0.8, useful: 0.8, about: 'user' },
    { kind: 'favourite', value: 'Anirudh', sentence: 'I love Anirudh songs', stable: 0.7, useful: 0.8, about: 'user' },
    { kind: 'other', value: 'play this one', sentence: 'play this one now', stable: 0.1, useful: 0.2, about: 'user' },
  ]) });
  assert.equal(r.stored.length, 3); assert.equal(r.skipped.length, 1); assert.match(r.skipped[0].why, /low value/);
  const f = C.listFacts({ now: NOW }); assert.equal(f.find((x) => x.kind === 'college').source, 'I study at NITK');
});

test('a hallucinated fact (sentence not in the message) is rejected', async () => {
  const r = await C.curateTurn('I live in Mangaluru these days', { now: NOW, complete: fake([{ kind: 'city', value: 'Paris', sentence: 'I live in Paris', stable: 1, useful: 1, about: 'user' }]) });
  assert.equal(r.stored.length, 0); assert.match(r.skipped[0].why, /not in your message/);
});

test('sensitive block: OTP / card / Aadhaar never stored; health only after "remember this"', async () => {
  const bad = ['my otp is 482913, remember this', 'my card number is 4111 1111 1111 1111 remember this', 'my aadhaar is 1234 5678 9012, remember this', 'my password is hunter2, remember this'];
  for (const m of bad) {
    const r = await C.curateTurn(m, { now: NOW, complete: fake([{ kind: 'other', value: m, sentence: m, stable: 1, useful: 1, about: 'user' }]) });
    assert.equal(r.stored.length, 0, m);
  }
  const h1 = await C.curateTurn('I take medicine for asthma every night', { now: NOW, complete: fake([{ kind: 'routine', value: 'takes asthma medicine', sentence: 'I take medicine for asthma every night', stable: 1, useful: 1, about: 'user' }]) });
  assert.equal(h1.stored.length, 0); assert.match(h1.skipped[0].why, /health/);
  const h2 = await C.curateTurn('remember this: I have asthma', { now: NOW, complete: fake([{ kind: 'other', value: 'has asthma', sentence: 'I have asthma', stable: 1, useful: 1, about: 'user' }]) });
  assert.equal(h2.stored.length, 1);
});

test("other people's details are skipped; a person is kept by name + relationship", async () => {
  const msg = 'my brother Ravi is on antidepressants and my roommate Kiran is moving out';
  const r = await C.curateTurn(msg, { now: NOW, complete: fake([
    { kind: 'other', value: 'Ravi on antidepressants', sentence: 'my brother Ravi is on antidepressants', stable: 1, useful: 1, about: 'other' },
    { kind: 'person', value: 'Kiran (roommate)', sentence: 'my roommate Kiran', stable: 0.7, useful: 0.7, about: 'other' }]) });
  assert.deepEqual(r.stored.map((s) => s.value), ['Kiran (roommate)']);
});

test('updates replace changed facts; duplicates merge', async () => {
  const a = await C.curateTurn('I live in Mangaluru', { now: NOW, complete: fake([{ kind: 'city', value: 'Mangaluru', sentence: 'I live in Mangaluru', stable: 1, useful: 1, about: 'user' }]) });
  assert.equal(a.stored[0].action, 'added');
  const b = await C.curateTurn('I live in Mangaluru', { now: NOW, complete: fake([{ kind: 'city', value: 'mangaluru', sentence: 'I live in Mangaluru', stable: 1, useful: 1, about: 'user' }]) });
  assert.equal(b.stored[0].action, 'merged');
  const c = await C.curateTurn('I moved to Bangalore last week, I live in Bangalore now', { now: NOW + 1000, complete: fake([{ kind: 'city', value: 'Bangalore', sentence: 'I live in Bangalore now', stable: 1, useful: 1, about: 'user' }]) });
  assert.equal(c.stored[0].action, 'updated');
  const f = C.listFacts({ now: NOW }); assert.equal(f.filter((x) => x.kind === 'city').length, 1); assert.equal(f[0].value, 'Bangalore'); assert.equal(f[0].prev[0].value, 'Mangaluru');
});

test('expiry: time-bound facts vanish after their date; unused facts fade after 90 days; used ones stay', async () => {
  await C.curateTurn('my exam is on 2026-12-10', { now: NOW, complete: fake([{ kind: 'commitment', value: 'exam', sentence: 'my exam is on 2026-12-10', stable: 0.9, useful: 0.9, about: 'user', expires: '2026-12-10' }]) });
  await C.curateTurn('I love Anirudh songs', { now: NOW, complete: fake([{ kind: 'favourite', value: 'Anirudh', sentence: 'I love Anirudh songs', stable: 0.9, useful: 0.9, about: 'user' }]) });
  await C.curateTurn('I like cricket a lot', { now: NOW, complete: fake([{ kind: 'favourite', value: 'cricket', sentence: 'I like cricket a lot', stable: 0.9, useful: 0.9, about: 'user' }]) });
  assert.equal(C.sweep({ now: NOW + 5 * DAY }).length, 0);
  const cricket = C.listFacts({ now: NOW }).find((f) => f.value === 'cricket'); C.touchFacts([cricket.id], NOW + 80 * DAY);
  const gone = C.sweep({ now: NOW + 100 * DAY });
  assert.ok(gone.some((g) => g.value === 'exam') && gone.some((g) => g.value === 'Anirudh'));
  assert.deepEqual(C.listFacts({ now: NOW + 100 * DAY }).map((f) => f.value), ['cricket']);
});

test('delete, delete-by-words, memory off hides and wipes; no model = honest failure, nothing stored', async () => {
  await C.curateTurn('I live in Mangaluru', { now: NOW, complete: fake([{ kind: 'city', value: 'Mangaluru', sentence: 'I live in Mangaluru', stable: 1, useful: 1, about: 'user' }]) });
  const id = C.listFacts({ now: NOW })[0].id;
  assert.equal(C.deleteFactByText('mangaluru').ok, true); assert.equal(C.listFacts({ now: NOW }).length, 0);
  assert.equal(C.deleteFact(id).ok, false);
  const down = await C.curateTurn('I live in Mangaluru', { now: NOW, complete: async () => null });
  assert.equal(down.ok, false); assert.equal(C.listFacts({ now: NOW }).length, 0);
  await C.curateTurn('I live in Pune', { now: NOW, complete: fake([{ kind: 'city', value: 'Pune', sentence: 'I live in Pune', stable: 1, useful: 1, about: 'user' }]) });
  P.setPersonalSource('memory', false);
  assert.equal(C.listFacts({ now: NOW }).length, 0); assert.equal((await C.curateTurn('I live in Pune', { complete: fake([]) })).modelCalled, false);
  P.setPersonalSource('memory', true); assert.equal(C.listFacts({ now: NOW }).length, 0);          // the wipe was real
});
