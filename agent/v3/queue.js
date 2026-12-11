// agent/v3/queue.js — tasks on the SAME tab/target run one after another; different tabs still run in parallel.
//
// Before: two commands sent close together both started at once on the same tab and fought over it (one navigating away while the
// other clicked). Now the second waits its turn and is told it is waiting. Instant reflexes ("pause", "next reel") are never queued:
// they are handled before a mission even starts, so you can always steer a running task.
//
// Phase 21: at most MAX_MODEL_MISSIONS model-calling missions run at once ACROSS all tabs, because they all share the free tiers'
// token window (Phase 7). Pass { model: true } for a task that calls the planner; the 3rd waits (and is told) until one finishes.
// A "Running" strip reads runningSnapshot(): each task's goal, state (running/waiting), current plan item and mission id (for Stop).
const tails = new Map();           // key -> promise that resolves when the last queued task on that key has finished
const depth = new Map();           // key -> tasks running or waiting

export const queueDepth = (key) => depth.get(key) || 0;
export const queueSnapshot = () => [...depth.entries()].filter(([, n]) => n > 0).map(([key, pending]) => ({ key, pending }));

// ── Global gate for model-calling missions ──
let maxModel = Number(process.env.SAMMY_MAX_MISSIONS) > 0 ? Math.floor(Number(process.env.SAMMY_MAX_MISSIONS)) : 2;
export const MAX_MODEL_MISSIONS = 2;
export const setMaxModelMissions = (n) => { maxModel = Math.max(1, Math.floor(Number(n)) || MAX_MODEL_MISSIONS); };
let activeModel = 0;
const gateWaiters = [];            // FIFO of { grant }
const acquire = () => new Promise((resolve) => {
  if (activeModel < maxModel) { activeModel++; resolve(); } else gateWaiters.push(() => { activeModel++; resolve(); });
});
const release = () => { activeModel = Math.max(0, activeModel - 1); while (gateWaiters.length && activeModel < maxModel) gateWaiters.shift()(); };
export const modelSlots = () => ({ max: maxModel, active: activeModel, waiting: gateWaiters.length });

// ── What the Running strip shows ──
let nextId = 1;
const entries = new Map();         // id -> { id, key, goal, state, queuedAt, startedAt, missionId, item }
export const runningSnapshot = (keyPrefix = '') => [...entries.values()].filter((e) => e.key.startsWith(keyPrefix)).map((e) => ({ ...e })).sort((a, b) => a.queuedAt - b.queuedAt);
/** Called from the mission event stream: remember the mission id (for Stop) and the current plan item for the task running on `key`. */
export function noteProgress(key, { missionId, item } = {}) {
  for (const e of entries.values()) if (e.key === key && e.state === 'running') { if (missionId) e.missionId = missionId; if (item) e.item = String(item).slice(0, 160); }
}

/** A mission that is waiting on the USER (approval prompt, parked mission) must not hold a model slot: two of them would block every other
 *  task forever. pauseSlot frees the slot of the task running on `key`; resumeSlot takes it back when the user has answered. Resuming never
 *  blocks (the mission is already running again), so the count can briefly exceed the max by one; nobody new starts until it drops back.
 *  routes.js calls these on the mission's confirmation_required / confirmation_resolved events; Lane A should call them for any other wait-for-user state. */
export function pauseSlot(key) {
  for (const e of entries.values()) if (e.key === key && e.holds) { e.holds = false; e.state = 'paused'; release(); return true; }
  return false;
}
export function resumeSlot(key) {
  for (const e of entries.values()) if (e.key === key && e.state === 'paused' && !e.holds) { e.holds = true; e.state = 'running'; activeModel++; return true; }
  return false;
}

/** Run fn when every earlier task on `key` has finished. onQueued(ahead) fires immediately if it has to wait on the same tab.
 *  With { model:true } it also waits for a free model slot; onWaiting({ active, max }) fires if it has to. A failure never blocks the line. */
export async function runQueued(key, fn, { onQueued, model = false, onWaiting, goal = '' } = {}) {
  const ahead = depth.get(key) || 0; depth.set(key, ahead + 1);
  if (ahead && onQueued) { try { onQueued(ahead); } catch { /* a broken listener must not block the task */ } }
  const prev = tails.get(key) || Promise.resolve();
  let releaseTail; const mine = new Promise((r) => { releaseTail = r; });
  const tail = prev.then(() => mine); tails.set(key, tail);
  const entry = { id: nextId++, key, goal: String(goal).slice(0, 200), state: 'waiting', queuedAt: Date.now(), startedAt: null, missionId: null, item: '', holds: false };
  if (model || goal) entries.set(entry.id, entry);
  let gated = false;
  try {
    await prev;
    if (model) {
      if (activeModel >= maxModel && onWaiting) { try { onWaiting({ active: activeModel, max: maxModel }); } catch { /* */ } }
      await acquire(); gated = true; entry.holds = true;
    }
    entry.state = 'running'; entry.startedAt = Date.now();
    return await fn();
  } finally {
    if (gated && entry.holds) release();
    entries.delete(entry.id);
    depth.set(key, Math.max(0, (depth.get(key) || 1) - 1)); releaseTail();
    if (tails.get(key) === tail) { tails.delete(key); if (!depth.get(key)) depth.delete(key); }
  }
}
