import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSse, summariseRun, percentile, tally } from '../bench/lib.mjs';

const sse = (...evs) => evs.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');

test('summariseRun counts turns, tokens and checks the expected answer', () => {
  const ev = parseSse(sse(
    { type: 'model_turn', step: 1, ms: 400, estTokens: 2000, model: 'a' },
    { type: 'model_turn', step: 2, ms: 900, estTokens: 2500, model: 'b' },
    { type: 'done', succeeded: true, report: { summary: 'The answer is 391.' }, steps: [{}, {}] }));
  const r = summariseRun({ id: 'x', goal: 'g', kind: 'simple', expect: '391', maxMs: 5000 }, ev, 3000);
  assert.equal(r.pass, true); assert.equal(r.tokens, 4500); assert.equal(r.slowestStepMs, 900); assert.equal(r.steps, 2);
});

test('summariseRun fails on a wrong answer, too slow, or no result', () => {
  const ok = parseSse(sse({ type: 'done', succeeded: true, report: { summary: 'nope' } }));
  assert.match(summariseRun({ id: 'x', goal: 'g', expect: '391' }, ok, 10).why, /did not match/);
  assert.match(summariseRun({ id: 'x', goal: 'g', maxMs: 5 }, ok, 10).why, /too slow/);
  assert.equal(summariseRun({ id: 'x', goal: 'g' }, [], 10).pass, false);
});

test('percentile and tally group by kind and failure cause', () => {
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90), 9);
  assert.equal(percentile([], 50), null);
  const t = tally([
    { kind: 'a', pass: true, ms: 100, steps: 2, tokens: 10, why: 'ok' },
    { kind: 'a', pass: false, ms: 300, steps: 4, tokens: 30, why: 'too slow' },
    { kind: 'b', pass: true, ms: 50, steps: 1, tokens: 5, why: 'ok' }]);
  assert.equal(t.pass, 2); assert.equal(t.byKind.a.passRate, 50); assert.equal(t.byKind.a.p90, 300); assert.deepEqual(t.causes, { 'too slow': 1 });
});
