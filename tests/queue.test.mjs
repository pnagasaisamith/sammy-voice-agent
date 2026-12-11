import test from 'node:test';
import assert from 'node:assert/strict';
const { runQueued, queueDepth, queueSnapshot, runningSnapshot, noteProgress, modelSlots, setMaxModelMissions } = await import('../agent/v3/queue.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('tasks on the same tab run strictly one after another, in the order they were sent', async () => {
  const log = []; const mk = (n, ms) => () => runQueued('tab1', async () => { log.push('start ' + n); await sleep(ms); log.push('end ' + n); return n; });
  const r = await Promise.all([mk(1, 60)(), mk(2, 10)(), mk(3, 10)()]);
  assert.deepEqual(r, [1, 2, 3]); assert.deepEqual(log, ['start 1', 'end 1', 'start 2', 'end 2', 'start 3', 'end 3'], 'the short one did not jump the line');
});
test('different tabs run in parallel', async () => {
  const t0 = Date.now(); await Promise.all([runQueued('a', () => sleep(150)), runQueued('b', () => sleep(150)), runQueued('c', () => sleep(150))]);
  assert.ok(Date.now() - t0 < 320, 'three 150 ms tasks on three tabs took ' + (Date.now() - t0) + ' ms');
});
test('a waiting task is told how many are ahead; the first is not', async () => {
  const told = []; const first = runQueued('q', () => sleep(80), { onQueued: (n) => told.push(['first', n]) });
  const second = runQueued('q', () => sleep(10), { onQueued: (n) => told.push(['second', n]) }); const third = runQueued('q', () => sleep(10), { onQueued: (n) => told.push(['third', n]) });
  assert.equal(queueDepth('q'), 3); assert.deepEqual(queueSnapshot().find((x) => x.key === 'q'), { key: 'q', pending: 3 });
  await Promise.all([first, second, third]); assert.deepEqual(told, [['second', 1], ['third', 2]]);
});
test('a task that fails does not block the ones behind it, and everything is cleaned up', async () => {
  const bad = runQueued('f', async () => { throw new Error('boom'); }); const good = runQueued('f', async () => 'fine');
  await assert.rejects(() => bad, /boom/); assert.equal(await good, 'fine');
  await sleep(10); assert.equal(queueDepth('f'), 0); assert.equal(queueSnapshot().some((x) => x.key === 'f'), false);
});
test('a long queue of quick tasks does not grow memory (tails are released)', async () => {
  for (let i = 0; i < 200; i++) await runQueued('long', async () => i); assert.equal(queueSnapshot().some((x) => x.key === 'long'), false);
});

// ── Phase 21: at most 2 model-calling missions at once across tabs ──
function probe(model = true) { let running = 0, peak = 0; const order = []; const task = (tab, n, ms) => runQueued(tab, async () => { running++; peak = Math.max(peak, running); order.push('start ' + n); await sleep(ms); running--; order.push('end ' + n); return n; }, { model }); return { task, peak: () => peak, order }; }

test('the 3rd model mission waits while two run, and is told so', async () => {
  const told = []; const p = probe();
  const mk = (tab, n, ms) => runQueued(tab, async () => { told.push('start ' + n); await sleep(ms); told.push('end ' + n); return n; }, { model: true, onWaiting: (s) => told.push(['waiting', n, s.active, s.max]) });
  const all = Promise.all([mk('t1', 1, 80), mk('t2', 2, 80), mk('t3', 3, 10)]);
  await sleep(30);
  assert.deepEqual(modelSlots(), { max: 2, active: 2, waiting: 1 });
  assert.ok(!told.includes('start 3'), 'the third must not have started yet');
  await all;
  assert.deepEqual(told.find((x) => Array.isArray(x)), ['waiting', 3, 2, 2]);
  assert.ok(told.indexOf('start 3') > Math.min(told.indexOf('end 1'), told.indexOf('end 2')), 'it started only after one finished');
  assert.deepEqual(modelSlots(), { max: 2, active: 0, waiting: 0 });
});
test('five tasks on five tabs never have more than two running', async () => {
  const p = probe(); await Promise.all([1, 2, 3, 4, 5].map((n) => p.task('five' + n, n, 40)));
  assert.equal(p.peak(), 2);
});
test('tasks that are not model missions (default) are not limited', async () => {
  const p = probe(false); await Promise.all([1, 2, 3, 4].map((n) => p.task('free' + n, n, 40)));
  assert.equal(p.peak(), 4);
});
test('a failing mission frees its slot for the waiting one', async () => {
  const bad = runQueued('fa', async () => { await sleep(10); throw new Error('boom'); }, { model: true });
  const b = runQueued('fb', () => sleep(60), { model: true });
  const c = runQueued('fc', async () => 'third ran', { model: true });
  await assert.rejects(() => bad, /boom/); assert.equal(await c, 'third ran'); await b; assert.equal(modelSlots().active, 0);
});
test('same-tab order is kept inside the global limit', async () => {
  const log = []; const mk = (tab, n, ms) => runQueued(tab, async () => { log.push('s' + n); await sleep(ms); log.push('e' + n); }, { model: true });
  await Promise.all([mk('ot1', 1, 40), mk('ot1', 2, 10), mk('ot2', 3, 60)]);
  assert.ok(log.indexOf('s2') > log.indexOf('e1'));
});
test('the limit can be changed (1 and 3)', async () => {
  try {
    setMaxModelMissions(1); let p = probe(); await Promise.all([1, 2, 3].map((n) => p.task('m1-' + n, n, 20))); assert.equal(p.peak(), 1);
    setMaxModelMissions(3); p = probe(); await Promise.all([1, 2, 3, 4].map((n) => p.task('m3-' + n, n, 30))); assert.equal(p.peak(), 3);
  } finally { setMaxModelMissions(2); }
});
test('the Running strip data: goal, waiting vs running, current item, mission id; cleaned up afterwards', async () => {
  const a = runQueued('R|a', () => sleep(80), { model: true, goal: 'research three things' });
  const b = runQueued('R|b', () => sleep(80), { model: true, goal: 'play a song' });
  const c = runQueued('R|c', () => sleep(10), { model: true, goal: 'write a doc' });
  await sleep(20); noteProgress('R|a', { missionId: 'm-1', item: 'reading source 2' });
  const snap = runningSnapshot('R|');
  assert.deepEqual(snap.map((s) => [s.goal, s.state]), [['research three things', 'running'], ['play a song', 'running'], ['write a doc', 'waiting']]);
  assert.equal(snap[0].missionId, 'm-1'); assert.equal(snap[0].item, 'reading source 2');
  assert.equal(runningSnapshot('someone-else|').length, 0, 'another user sees nothing');
  await Promise.all([a, b, c]); assert.equal(runningSnapshot('R|').length, 0);
});

test('a mission waiting on the user gives its slot back, and takes it again on resume (no deadlock)', async () => {
  const { pauseSlot, resumeSlot } = await import('../agent/v3/queue.js');
  let release1, release2; const gate1 = new Promise((r) => { release1 = r; }), gate2 = new Promise((r) => { release2 = r; });
  const a = runQueued('P|a', () => gate1, { model: true, goal: 'a' });
  const b = runQueued('P|b', () => gate2, { model: true, goal: 'b' });
  let cRan = false; const c = runQueued('P|c', async () => { cRan = true; }, { model: true, goal: 'c' });
  await sleep(20); assert.equal(cRan, false, 'both slots are held');
  assert.equal(pauseSlot('P|a'), true); assert.equal(pauseSlot('P|b'), true);   // both wait on the user: without this, c would wait forever
  await c; assert.equal(cRan, true);
  assert.deepEqual(runningSnapshot('P|').map((s) => s.state).sort(), ['paused', 'paused']);
  assert.equal(resumeSlot('P|a'), true); assert.equal(modelSlots().active, 1);
  release1(); release2(); await Promise.all([a, b]);
  assert.equal(modelSlots().active, 0, 'slots are balanced after pause/resume and finish');
  assert.equal(pauseSlot('P|nobody'), false);
});
