import test from 'node:test';
import assert from 'node:assert/strict';
import '../public/work-state.js';

const W = globalThis.SammyWork;
const now = 1_700_000_000_000;

test('a running task with no live queue entry is stale and not shown', () => {
  const rows = W.workingRows([], [{ id: 't1', status: 'running', goal: 'old', startedAt: now - 3600e3 }], now);
  assert.equal(rows.length, 0);
});

test('live queue entries show, joined to their task by mission id', () => {
  const rows = W.workingRows([{ id: 1, goal: 'research phones', state: 'running', missionId: 'm1', item: 'search' }], [{ id: 't1', status: 'running', missionId: 'm1', goal: 'research phones', tabUrl: 'https://a.test/', source: 'browser' }], now);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'working');
  assert.equal(rows[0].tabUrl, 'https://a.test/');
  assert.equal(rows[0].live, true);
});

test('a paused queue entry (waiting on the user) is a needs-you row', () => {
  const rows = W.workingRows([{ id: 2, goal: 'log in', state: 'paused', missionId: 'm2' }], [], now);
  assert.equal(rows[0].state, 'needs_you');
});

test('after Continue the row goes back to working, after the end it disappears', () => {
  const task = { id: 't', status: 'running', missionId: 'm', goal: 'g' };
  assert.equal(W.workingRows([{ id: 1, goal: 'g', state: 'paused', missionId: 'm' }], [task], now)[0].state, 'needs_you');
  assert.equal(W.workingRows([{ id: 1, goal: 'g', state: 'running', missionId: 'm' }], [task], now)[0].state, 'working');
  assert.equal(W.workingRows([], [{ ...task, status: 'done' }], now).length, 0);
});

test('an ended needs_you task shows for 30 minutes only', () => {
  const t = { id: 'x', status: 'needs_you', goal: 'approve', endedAt: now - 5 * 60e3 };
  assert.equal(W.workingRows([], [t], now).length, 1);
  assert.equal(W.workingRows([], [{ ...t, endedAt: now - 31 * 60e3 }], now).length, 0);
});

test('newAttention announces a needs-you row once', () => {
  const rows = W.workingRows([{ id: 2, goal: 'x', state: 'paused', missionId: 'm' }], [], now);
  const seen = new Set();
  assert.equal(W.newAttention(rows, seen).length, 1);
  assert.equal(W.newAttention(rows, seen).length, 0);
});

test('checklist ticks items before the current one', () => {
  const c = W.checklist(['a', { title: 'b' }, 'c'], 1);
  assert.deepEqual(c.map((x) => x.state), ['done', 'active', 'todo']);
  assert.equal(c[1].text, 'b');
});
