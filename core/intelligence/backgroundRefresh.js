// ─────────────────────────────────────────────────────────────────────────────
// core/intelligence/backgroundRefresh.js — BackgroundIntelligence (per
// 17-LOCAL-INTELLIGENCE-ARCHITECTURE.md). Idle-CPU-only, incremental refresh
// of every indexer via entityResolver.js's warmAll() — same discipline as
// core/worldState.js's startWorldStateHeartbeat() (read that file first):
// fire once immediately so even the first request of the day is warm, then
// on a timer; timer.unref() so it never keeps the process alive on its own;
// fire-and-forget — a refresh error never throws into the caller, never
// blocks a live resolve() call.
// ─────────────────────────────────────────────────────────────────────────────
import { warmAll } from './entityResolver.js';

const TICK_MS = 5 * 60 * 1000; // 5 min — checks isStale() per-indexer each tick; most ticks do nothing (already warm)

let _timer = null;
let _lastTick = { at: 0, refreshed: [] }; // exposed for verification — what actually happened last tick

async function tick() {
  try {
    const refreshed = await warmAll();
    _lastTick = { at: Date.now(), refreshed };
  } catch (e) {
    // A background refresh failing must NEVER surface as a live-request
    // error — the resolver's own lazy-refresh fallback (getEntities() inside
    // entityResolver.js) still covers correctness if the background pass
    // misses a cycle; this is purely a "don't make the user pay for it" layer.
    _lastTick = { at: Date.now(), refreshed: [], error: String(e.message || e) };
  }
}

// Call once at server boot (mirrors startWorldStateHeartbeat's own contract).
export function startBackgroundRefresh() {
  if (_timer) return; // idempotent — calling twice must not double the interval
  tick(); // fire immediately, fire-and-forget — don't block startup on it
  _timer = setInterval(tick, TICK_MS);
  _timer.unref?.();
}

export function stopBackgroundRefresh() {
  if (_timer) { clearInterval(_timer); _timer = null; }
}

// Verification/observability only.
export function _getLastTick() { return _lastTick; }
export function _isRunning() { return _timer !== null; }
