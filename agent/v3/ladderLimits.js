// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/ladderLimits.js — THE FREE MODEL LADDER KNOWS ITS LIMITS.
//
// Two things the ladder used to find out only by failing:
//   1. Groq's free tier allows ~8,000 tokens PER MINUTE per model. A request is sent, 429s, and the walk moves on, having wasted
//      a round trip. Here: a rolling 60-second window of tokens actually sent, so a rung that cannot take the next request is
//      skipped (or waited for) BEFORE asking.
//   2. A model that is "gone" ("does not exist", "unavailable for free") stays gone, but the old memory was in-process and 6 h:
//      every restart re-learned it with a wasted call per rung. Here: `gone` is kept for 24 h and persisted to ladder-health.json.
//
// PURE apart from the optional JSON file: the clock is injected (`now`), the file path is passed in, nothing is read from env at
// import time. Tested with a fake clock in tests/ladder-limits.test.mjs.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'fs';
import path from 'path';

export const WINDOW_MS = 60_000;
export const GONE_TTL_MS = 24 * 3_600_000;
export const HEADROOM = 0.9;      // plan to use at most 90% of a limit: the estimate is not exact

/** Tokens per minute each rung accepts on the free tier (Groq's 8,000 is the measured one; Gemini's is far larger). null = unlimited/unknown. */
export const DEFAULT_TPM = Object.freeze({
  'groq:openai/gpt-oss-20b': 8000,
  'groq:openai/gpt-oss-120b': 8000,
  'gemini:gemini-3.1-flash-lite': 250_000,
  'gemini:gemini-3.5-flash': 250_000,
});

/** Limit for one rung. `SAMMY_RUNG_TPM` = JSON like {"groq:openai/gpt-oss-20b":6000} overrides; unknown rungs (BYOK, gateways) are unlimited. */
export function tpmLimitFor(ref, env = process.env) {
  let over = null;
  try { over = env.SAMMY_RUNG_TPM ? JSON.parse(env.SAMMY_RUNG_TPM) : null; } catch { over = null; }
  const v = over && Object.prototype.hasOwnProperty.call(over, ref) ? over[ref] : DEFAULT_TPM[ref];
  return Number.isFinite(v) && v > 0 ? v : null;
}

export function createLimiter({ now = Date.now, limitFor = tpmLimitFor, file = null, windowMs = WINDOW_MS } = {}) {
  const events = new Map();           // ref -> [{ at, tokens }] (oldest first)
  const gone = new Map();             // ref -> { until, reason }
  const counts = new Map();           // ref -> { ok, fail, lastOkAt, lastMs, lastError }

  const prune = (ref) => { const list = events.get(ref); if (!list) return []; const cut = now() - windowMs; while (list.length && list[0].at <= cut) list.shift(); return list; };
  const used = (ref) => prune(ref).reduce((n, e) => n + e.tokens, 0);
  const capFor = (ref) => { const l = limitFor(ref); return l == null ? null : Math.floor(l * HEADROOM); };

  const load = () => {
    if (!file) return;
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const [ref, g] of Object.entries(j.gone || {})) if (g && g.until > now()) gone.set(ref, { until: g.until, reason: String(g.reason || '') });
    } catch { /* no file yet, or unreadable: start empty */ }
  };
  const save = () => {
    if (!file) return;
    try {
      for (const [ref, g] of gone) if (g.until <= now()) gone.delete(ref);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ gone: Object.fromEntries(gone) }, null, 1));
    } catch { /* health memory is best effort: never break a mission over it */ }
  };
  load();

  return {
    /** Tokens sent to `ref` (call this when a request is sent; the provider counts it even if the answer is slow). */
    record(ref, tokens) { const t = Math.max(0, Math.round(Number(tokens) || 0)); if (!t) return; if (!events.has(ref)) events.set(ref, []); events.get(ref).push({ at: now(), tokens: t }); },
    used,
    limit: (ref) => limitFor(ref),
    /** Can a request of `est` tokens be sent now without breaking the per-minute limit? */
    fits(ref, est) { const cap = capFor(ref); return cap == null || used(ref) + est <= cap; },
    /** False when even an empty window could not take it (the request is bigger than the whole limit): waiting never helps. */
    canEverFit(ref, est) { const cap = capFor(ref); return cap == null || est <= cap; },
    /** Milliseconds until `est` tokens fit; 0 when they fit now; Infinity when they never will. */
    waitMs(ref, est) {
      const cap = capFor(ref); if (cap == null) return 0; if (est > cap) return Infinity;
      let u = used(ref); if (u + est <= cap) return 0;
      for (const e of prune(ref)) { u -= e.tokens; if (u + est <= cap) return Math.max(0, e.at + windowMs - now()); }
      return 0;
    },
    markGone(ref, reason = '', ttl = GONE_TTL_MS) { gone.set(ref, { until: now() + ttl, reason: String(reason).slice(0, 160) }); save(); },
    clearGone(ref) { if (gone.delete(ref)) save(); },
    isGone(ref) { const g = gone.get(ref); if (!g) return false; if (g.until <= now()) { gone.delete(ref); return false; } return true; },
    goneList() { return [...gone.entries()].filter(([, g]) => g.until > now()).map(([ref, g]) => ({ ref, secondsLeft: Math.round((g.until - now()) / 1000), reason: g.reason })); },
    noteOk(ref, ms) { const c = counts.get(ref) || { ok: 0, fail: 0 }; counts.set(ref, { ...c, ok: c.ok + 1, lastOkAt: now(), lastMs: ms ?? null }); },
    noteFail(ref, error) { const c = counts.get(ref) || { ok: 0, fail: 0 }; counts.set(ref, { ...c, fail: c.fail + 1, lastError: String(error || '').slice(0, 120) }); },
    stats: (ref) => counts.get(ref) || { ok: 0, fail: 0 },
  };
}

/** Seconds from a `retry-after` header value ("37" or an HTTP date) → ms; 0 when absent/unreadable. */
export function parseRetryAfter(v, nowMs = Date.now()) {
  if (v == null || v === '') return 0;
  const n = Number(v);
  if (Number.isFinite(n)) return Math.max(0, Math.round(n * 1000));
  const d = Date.parse(String(v));
  return Number.isFinite(d) ? Math.max(0, d - nowMs) : 0;
}
