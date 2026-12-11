// Watchdog (Blueprint Phase 18, pure parts): restart / backoff / give-up with a FAKE clock and fake processes.
// NOT proven here: that the real server or wake listener is wired to it, or that Windows starts Sammy at login.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_POLICY, isCrash, backoffDelay, recentCrashes, decideAfterExit, createWatchdog, createWatchdogGroup } from '../agent/v3/watchdog.js';

// A fake clock with timers, and a fake process source.
function rig(policy = {}, opts = {}) {
  // Timers run on a separate monotonic counter (like real setTimeout); the wall clock `t` can be set backwards independently.
  let t = 1_000_000, mono = 0; const timers = []; const reports = []; const starts = []; let exitCb = null; let stopCalls = 0;
  const clock = {
    now: () => t,
    setTimer: (fn, ms) => { const h = { fn, at: mono + ms, live: true }; timers.push(h); return h; },
    clearTimer: (h) => { if (h) h.live = false; },
    advance(ms) { t += ms; mono += ms; for (const h of timers.filter((x) => x.live && x.at <= mono)) { h.live = false; h.fn(); } },
    set(ms) { t = ms; },
  };
  const wd = createWatchdog({
    name: opts.name || 'server', policy, report: (m, i) => reports.push({ m, i }), now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    start: opts.start || ((onExit) => { starts.push(t); exitCb = onExit; return { stop() { stopCalls++; } }; }),
  });
  return { wd, clock, reports, starts, exit: (e) => exitCb(e), stops: () => stopCalls };
}

test('exit classification: code 0 is normal, non-zero or a signal is a crash, a requested stop is never a crash', () => {
  assert.equal(isCrash({ code: 0 }), false);
  assert.equal(isCrash({ code: 1 }), true);
  assert.equal(isCrash({ code: null, signal: 'SIGKILL' }), true);
  assert.equal(isCrash({ code: 1 }, true), false);
});

test('backoff doubles, is capped, and is never negative or NaN', () => {
  assert.deepEqual([1, 2, 3, 4].map((n) => backoffDelay(n)), [1000, 2000, 4000, 8000]);
  assert.equal(backoffDelay(50), DEFAULT_POLICY.maxDelayMs);
  for (const bad of [0, -3, NaN, undefined, 'x']) { const d = backoffDelay(bad); assert.ok(Number.isFinite(d) && d >= 0, String(bad)); }
});

test('decideAfterExit: pure, same input gives same output, and does not mutate its input', () => {
  const st = Object.freeze({ crashes: Object.freeze([1000]), startedAt: 900 });
  const a = decideAfterExit(st, { code: 1 }, 2000), b = decideAfterExit(st, { code: 1 }, 2000);
  assert.deepEqual(a, b);
  assert.equal(a.action, 'restart');
});

test('1: one crash restarts after a short delay; a long healthy run then clears the count', () => {
  const { wd, clock, starts, exit } = rig();
  wd.run(); assert.equal(starts.length, 1);
  exit({ code: 1 });
  assert.equal(wd.status().pendingRestart, true); assert.equal(starts.length, 1);
  clock.advance(1000); assert.equal(starts.length, 2);
  clock.advance(DEFAULT_POLICY.stableMs + 5);                       // healthy for longer than stableMs
  exit({ code: 1 });
  assert.equal(wd.status().recentCrashes, 1, 'earlier crash forgotten');
  clock.advance(1000); assert.equal(starts.length, 3);              // delay is the FIRST-attempt delay again
  assert.equal(wd.status().gaveUp, false);
});

test('2: a clean exit (code 0) is not restarted', () => {
  const { wd, clock, starts, exit, reports } = rig();
  wd.run(); exit({ code: 0 }); clock.advance(120_000);
  assert.equal(starts.length, 1); assert.equal(wd.status().pendingRestart, false);
  assert.match(reports.at(-1).m, /not restarting/);
});

test('3: crashing on every start grows the delay, then gives up and says it is NOT running', () => {
  const { wd, clock, starts, exit, reports } = rig({ maxCrashes: 4 });
  wd.run();
  const gaps = [];
  for (let i = 0; i < 3; i++) { const before = clock.now(); exit({ code: 1 }); const pend = wd.status().pendingRestart; assert.ok(pend); let waited = 0; while (starts.length === i + 1) { clock.advance(500); waited += 500; } gaps.push(waited); void before; }
  assert.ok(gaps[0] < gaps[1] && gaps[1] < gaps[2], `delays grow: ${gaps}`);
  exit({ code: 1 });                                                // 4th crash inside the window
  const s = wd.status(); assert.equal(s.gaveUp, true); assert.equal(s.pendingRestart, false);
  clock.advance(10 * 60_000); assert.equal(starts.length, 4, 'no further start after giving up');
  assert.match(reports.at(-1).m, /gave up.*NOT running/);
  assert.equal(reports.at(-1).i.action, 'give_up');
});

test('4: crashes spread over a long time never trigger give-up', () => {
  const { wd, clock, starts, exit } = rig();
  wd.run();
  for (let i = 0; i < 12; i++) { exit({ code: 1 }); clock.advance(DEFAULT_POLICY.windowMs + 1_000); }   // each crash alone in its window
  assert.equal(wd.status().gaveUp, false); assert.ok(starts.length >= 12);
});

test('5: a duplicate exit event while a restart is queued does not queue a second restart', () => {
  const { wd, clock, starts, exit } = rig();
  wd.run(); exit({ code: 1 }); exit({ code: 1 }); exit({ code: 1 });
  clock.advance(60_000); assert.equal(starts.length, 2);
  assert.equal(wd.status().restarts, 1);
});

test('6: stop() during the backoff wait cancels the restart', () => {
  const { wd, clock, starts, exit } = rig();
  wd.run(); exit({ code: 1 }); wd.stop(); clock.advance(120_000);
  assert.equal(starts.length, 1); assert.equal(wd.status().active, false);
});

test('6b: stop() on a running process asks it to stop, and its exit is not treated as a crash', () => {
  const { wd, clock, starts, exit, stops, reports } = rig();
  wd.run(); wd.stop(); assert.equal(stops(), 1);
  exit({ code: null, signal: 'SIGTERM' }); clock.advance(120_000);
  assert.equal(starts.length, 1); assert.equal(wd.status().last.crash, false);
  assert.ok(reports.every((r) => r.i.action !== 'restart'));
});

test('7: start() throwing counts as a crash, is backed off, reported, and never escapes', () => {
  let calls = 0;
  const r = rig({ maxCrashes: 3 }, { start: () => { calls++; throw new Error('spawn node ENOENT'); } });
  assert.doesNotThrow(() => r.wd.run());
  assert.equal(calls, 1); assert.match(r.reports[0].m, /spawn node ENOENT.*restarting/);
  r.clock.advance(1000); assert.equal(calls, 2);
  r.clock.advance(2000); assert.equal(calls, 3);
  assert.equal(r.wd.status().gaveUp, true); assert.match(r.reports.at(-1).m, /gave up/);
});

test('8: server and wake listener fail independently', () => {
  const exits = {}; const clock = rig().clock;
  const mk = (name) => ({ name, start: (cb) => { exits[name] = cb; return { stop() {} }; } });
  const g = createWatchdogGroup([mk('server'), mk('wake')], { policy: { maxCrashes: 2 }, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  g.runAll();
  exits.server({ code: 1 }); clock.advance(1000); exits.server({ code: 1 });
  const s = g.status(); assert.equal(s.server.gaveUp, true); assert.equal(s.wake.gaveUp, false); assert.equal(s.wake.running, true);
});

test('9: reset() after a give-up clears the history and starts again', () => {
  const { wd, clock, starts, exit } = rig({ maxCrashes: 2 });
  wd.run(); exit({ code: 1 }); clock.advance(1000); exit({ code: 1 });
  assert.equal(wd.status().gaveUp, true); const n = starts.length;
  wd.reset(); assert.equal(starts.length, n + 1); assert.equal(wd.status().gaveUp, false); assert.equal(wd.status().recentCrashes, 0);
});

test('10: a clock that jumps backwards gives no negative delay and no stuck state', () => {
  const { wd, clock, starts, exit } = rig();
  wd.run(); exit({ code: 1 }); clock.set(clock.now() - 3_600_000);   // resume with an earlier time
  assert.ok(wd.status().recentCrashes >= 0);
  assert.doesNotThrow(() => recentCrashes([5_000_000], 1_000, DEFAULT_POLICY));
  assert.deepEqual(recentCrashes([5_000_000], 1_000, DEFAULT_POLICY), [], 'future-dated entries are dropped');
  clock.advance(DEFAULT_POLICY.maxDelayMs + 1); assert.ok(starts.length >= 2, 'still restarts');
});

test('11: a kill by signal (Task Manager) is a crash and restarts', () => {
  const { wd, clock, starts, exit, reports } = rig();
  wd.run(); exit({ code: null, signal: 'SIGKILL' }); clock.advance(1000);
  assert.equal(starts.length, 2); assert.match(reports[0].m, /signal SIGKILL/);
});

test('12: reports are plain sentences naming the process, with the last exit kept; a bad reporter cannot break supervision', () => {
  const { wd, clock, reports, starts, exit } = rig();
  wd.run(); exit({ code: 3 });
  assert.match(reports[0].m, /^server crashed \(exit code 3\); restarting in \d+s$/);
  assert.equal(wd.status().last.code, 3);
  const bad = createWatchdog({ name: 'x', start: (cb) => { starts.push(cb); return null; }, report: () => { throw new Error('boom'); }, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  assert.doesNotThrow(() => { bad.run(); starts.at(-1)({ code: 1 }); });
});

test('createWatchdog requires a start function', () => assert.throws(() => createWatchdog({}), /start function/));
