import test from 'node:test';
import assert from 'node:assert/strict';
import { generate, STYLES, CAPS, typo } from '../bench/paraphrase/generate.mjs';
import { scoreCell } from '../bench/paraphrase/run.mjs';

test('generator makes 20 capabilities x 8 styles, differs by seed, same for same seed', () => {
  const a = generate({ seed: 11 }), b = generate({ seed: 11 }), c = generate({ seed: 12345 });
  assert.equal(CAPS.length, 20);
  assert.equal(a.cells.length, 20 * STYLES.length);
  assert.deepEqual(a.cells.map((x) => x.goal), b.cells.map((x) => x.goal));
  assert.notDeepEqual(a.cells.map((x) => x.goal), c.cells.map((x) => x.goal));
  assert.ok(a.cells.every((x) => x.goal && x.goal.length > 1 && x.expectTools));
});

test('typo only corrupts command words, never the payload', () => {
  let n = 0; let s = 7;
  const r = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  for (let i = 0; i < 50; i++) { const t = typo(r, 'play Kesariya on youtube'); if (t !== 'play Kesariya on youtube') n++; assert.ok(t.includes('Kesariya')); }
  assert.ok(n > 40);
});

test('scoreCell: right path + done is right; risky ending at approval is right; wrong tool is not', () => {
  const ev = (steps, state, ok) => [{ type: 'done', state, succeeded: ok, steps: steps.map((t) => ({ tool: t, status: 'ok' })), report: { summary: 'x' } }];
  assert.equal(scoreCell({ expectTools: 'media_control' }, ev(['media_control', 'finish'], 'completed', true), 5).right, true);
  assert.equal(scoreCell({ expectTools: 'system_control', risky: true }, ev(['system_control'], 'awaiting_confirmation', false), 5).right, true);
  assert.equal(scoreCell({ expectTools: 'system_control', risky: false }, ev(['system_control'], 'awaiting_confirmation', false), 5).right, false);
  assert.equal(scoreCell({ expectTools: 'media_control' }, ev(['browser_search'], 'completed', true), 5).right, false);
});
