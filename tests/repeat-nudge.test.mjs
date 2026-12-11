// tests/repeat-nudge.test.mjs — a mission going round in circles is told once to answer or change approach.
// Shapes taken from Audit 2 (file_search/file_list x30; browser_scroll/browser_read_page x28), plus varied work that must NOT nudge.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SAMMY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-nudge-'));
const { repeatNudge, repeatStop, REPEAT_WINDOW, REPEAT_AFTER } = await import('../agent/v3/mission.js');
const { todayContext } = await import('../agent/v3/temporal.js');
const steps = (...names) => names.map((tool) => ({ tool }));
const cycle = (names, n) => steps(...Array.from({ length: n }, (_, i) => names[i % names.length]));

test('two tools alternating for a whole window → nudge naming them', () => {
  const n = repeatNudge(cycle(['file_search', 'file_list'], REPEAT_WINDOW));
  assert.match(n, /going round in circles/); assert.match(n, /file_search/); assert.match(n, /file_list/);
});
test('scroll/read loop on one page → nudge', () => {
  assert.ok(repeatNudge(cycle(['browser_scroll', 'browser_read_page', 'browser_scroll', 'browser_read_page', 'browser_act'], 14)));
});
test('varied progress (search, open, read, click, type, plan) → no nudge', () => {
  assert.equal(repeatNudge(cycle(['plan', 'browser_search', 'browser_open_result', 'browser_read_page', 'browser_click', 'browser_type'], 14)), null);
});
test('after a nudge: same tools for REPEAT_AFTER more steps → stop; any different tool → keep going', () => {
  const kinds = new Set(['file_search', 'file_list']);
  const base = cycle(['file_search', 'file_list'], REPEAT_WINDOW);
  assert.equal(repeatStop([...base, ...cycle(['file_search'], REPEAT_AFTER - 1)], REPEAT_WINDOW, kinds), false);
  assert.equal(repeatStop([...base, ...cycle(['file_list', 'file_search'], REPEAT_AFTER)], REPEAT_WINDOW, kinds), true);
  assert.equal(repeatStop([...base, ...steps('file_search', 'file_open', 'file_search', 'file_list', 'file_search', 'file_list')], REPEAT_WINDOW, kinds), false);
  assert.equal(repeatStop(base, 0, null), false, 'never without a nudge first');
});
test('the prompt clock: todayContext carries the local HH:MM so "in 2 minutes" can be computed', () => {
  assert.match(todayContext().time, /^\d{2}:\d{2}$/);
});
test('short missions never nudge; once nudged, not again until another full window', () => {
  assert.equal(repeatNudge(cycle(['file_search'], REPEAT_WINDOW - 1)), null);
  const s = cycle(['file_search'], REPEAT_WINDOW + 5);
  assert.equal(repeatNudge(s, REPEAT_WINDOW), null);
  assert.ok(repeatNudge(cycle(['file_search'], REPEAT_WINDOW * 2), REPEAT_WINDOW));
});
