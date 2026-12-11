// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/watchdog.js — RESTART A CRASHED PROCESS, BACK OFF, GIVE UP, SAY SO.  (Blueprint Phase 18, pure parts)
//
// Two layers:
//   • decideAfterExit(state, exit, now, policy)  — pure: given the history and one exit, what happens next.
//   • createWatchdog({ name, start, ... })       — a small supervisor around it. `start` (spawns the real process),
//     `now`, `setTimer` and `clearTimer` are injected, so tests run with a fake clock and no real process.
//
// Nothing here starts a process by itself, registers anything with Windows, or touches login-item settings.
// NOT verified live: hooking this to the real server / wake listener is a separate step.
// ─────────────────────────────────────────────────────────────────────────────

export const DEFAULT_POLICY = Object.freeze({
  baseDelayMs: 1_000,      // first restart delay
  maxDelayMs: 60_000,      // delays grow x2 up to this
  windowMs: 5 * 60_000,    // "a short time": crashes older than this are forgotten...
  maxCrashes: 5,           // ...and this many inside the window means give up
  stableMs: 2 * 60_000,    // a run at least this long counts as healthy: history is cleared
});

/** An exit is a crash unless it was a clean code-0 exit, or the watchdog itself asked the process to stop. */
export function isCrash(exit = {}, stopRequested = false) {
  if (stopRequested) return false;
  if (exit.signal) return true;
  return exit.code !== 0;
}

/** Delay before restart number `attempt` (1 = first). Pure; never negative or NaN. */
export function backoffDelay(attempt, policy = DEFAULT_POLICY) {
  const n = Math.max(1, Math.floor(Number(attempt) || 1));
  const d = policy.baseDelayMs * 2 ** Math.min(n - 1, 30);
  return Math.max(0, Math.min(policy.maxDelayMs, d));
}

/** Crash times still inside the window. A clock that went backwards drops future-dated entries rather than trusting them. */
export function recentCrashes(crashes, now, policy = DEFAULT_POLICY) {
  return (crashes || []).filter((t) => t <= now && now - t <= policy.windowMs);
}

/**
 * Pure decision after one exit.
 * state: { crashes:number[] (times), startedAt:number|null }.  exit: { code, signal }.
 * Returns { action:'none'|'restart'|'give_up', delayMs, crashes, reason }.
 */
export function decideAfterExit(state = {}, exit = {}, now = 0, policy = DEFAULT_POLICY, stopRequested = false) {
  if (!isCrash(exit, stopRequested)) return { action: 'none', delayMs: 0, crashes: [], reason: stopRequested ? 'stopped on request' : 'exited normally' };
  let crashes = state.crashes || [];
  // A long healthy run before this exit means the earlier crashes are history.
  if (state.startedAt != null && now >= state.startedAt && now - state.startedAt >= policy.stableMs) crashes = [];
  crashes = [...recentCrashes(crashes, now, policy), now];
  if (crashes.length >= policy.maxCrashes) {
    return { action: 'give_up', delayMs: 0, crashes, reason: `crashed ${crashes.length} times within ${Math.round(policy.windowMs / 1000)}s` };
  }
  return { action: 'restart', delayMs: backoffDelay(crashes.length, policy), crashes, reason: 'crashed' };
}

const describeExit = (e = {}) => (e.signal ? `signal ${e.signal}` : `exit code ${e.code}`);

/**
 * Supervisor. `start(onExit)` must launch the process and arrange for `onExit({code, signal})` to be called once when it ends;
 * it may return a handle with `.stop()`. If `start` throws, that counts as a crash.
 * `report(message, info)` receives plain sentences ("server crashed (exit code 1); restarting in 2s").
 */
export function createWatchdog({ name = 'process', start, report = () => {}, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout, policy = {} } = {}) {
  if (typeof start !== 'function') throw new Error('createWatchdog needs a start function');
  const pol = { ...DEFAULT_POLICY, ...policy };
  let crashes = [], startedAt = null, timer = null, handle = null, running = false, stopRequested = false, gaveUp = false, active = false;
  let last = null, restarts = 0;
  let gen = 0;     // each launch gets a number; a late or duplicate exit from an old launch is ignored

  const say = (message, info = {}) => { try { report(message, { name, ...info }); } catch { /* a bad reporter must not break supervision */ } };

  function launch() {
    timer = null;
    if (!active || gaveUp) return;
    const mine = ++gen;
    running = true; stopRequested = false; startedAt = now();
    try {
      handle = start((exit) => onExit(mine, exit)) || null;
    } catch (e) {
      running = false;
      onExit(mine, { code: null, signal: null, error: String(e?.message || e) }, true);
    }
  }

  function onExit(mine, exit, fromThrow = false) {
    if (mine !== gen && !fromThrow) return;                  // stale or duplicate exit event
    if (!fromThrow && !running) return;
    running = false; handle = null;
    const t = now();
    const wasStop = stopRequested;
    const d = decideAfterExit({ crashes, startedAt }, exit, t, pol, wasStop);
    last = { ...exit, at: t, crash: d.action !== 'none' };
    crashes = d.crashes;
    if (d.action === 'none') { say(`${name} ${d.reason}; not restarting`, { action: 'none' }); return; }
    if (!active) return;
    if (d.action === 'give_up') {
      gaveUp = true;
      say(`${name} ${d.reason} (last: ${exit.error || describeExit(exit)}); gave up restarting. It is NOT running. Fix the cause and press retry.`, { action: 'give_up', crashes: crashes.length });
      return;
    }
    if (timer) return;                                       // a restart is already queued: do not queue a second
    restarts++;
    say(`${name} crashed (${exit.error || describeExit(exit)}); restarting in ${Math.max(1, Math.round(d.delayMs / 1000))}s`, { action: 'restart', delayMs: d.delayMs, attempt: crashes.length });
    timer = setTimer(launch, d.delayMs);
  }

  return {
    /** Begin supervising: launches the process now. */
    run() { if (active) return; active = true; gaveUp = false; launch(); },
    /** Stop supervising and ask the process to stop; a pending restart is cancelled. */
    stop() {
      active = false; stopRequested = true;
      if (timer) { clearTimer(timer); timer = null; }
      try { handle?.stop?.(); } catch { /* best effort */ }
    },
    /** After a give-up (or a stop): forget the history and start again. */
    reset() {
      if (timer) { clearTimer(timer); timer = null; }
      crashes = []; gaveUp = false; active = true;
      if (!running) launch();
    },
    status() {
      return { name, active, running, gaveUp, pendingRestart: !!timer, recentCrashes: recentCrashes(crashes, now(), pol).length, restarts, last };
    },
  };
}

/** Several supervised processes (server, wake listener) that fail independently. */
export function createWatchdogGroup(defs = [], shared = {}) {
  const dogs = new Map();
  for (const d of defs) dogs.set(d.name, createWatchdog({ ...shared, ...d }));
  return {
    runAll() { for (const w of dogs.values()) w.run(); },
    stopAll() { for (const w of dogs.values()) w.stop(); },
    get(name) { return dogs.get(name); },
    status() { return Object.fromEntries([...dogs].map(([k, w]) => [k, w.status()])); },
  };
}
