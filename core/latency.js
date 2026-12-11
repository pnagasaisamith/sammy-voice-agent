// ─────────────────────────────────────────────────────────────────────────────
// core/latency.js — WHERE THE TIME ACTUALLY GOES.
//
// The architecture directive asks for measured request / understanding /
// planning / model / tool / observation / verification / mission latency. The
// forensic audit found none of it existed: core/contracts.js documents a
// `latencyMs` field on three separate shapes, and nothing in the repository
// ever produces one. The only timing anywhere was a single `Date.now() - t0`
// inside shadowTest.js. So every statement about Sammy being fast or slow was,
// until now, unmeasured.
//
// WHY A SEPARATE MODULE RATHER THAN TIMERS AT CALL SITES. Timers written at
// call sites answer "how long did this line take" and nothing else. The
// question that matters is "for THIS request, which phase dominated" — which
// needs the phases named from one vocabulary and attributed to one turn.
// A per-turn span tree does that; scattered console.time cannot.
//
// THREE PROPERTIES THIS MUST HAVE, because the whole codebase pays for them:
//
//   1. IT MUST NEVER CHANGE A RESULT. Every entry point swallows its own
//      errors and returns the wrapped value untouched. A metric that can break
//      a request is worse than no metric.
//   2. IT MUST NOT GROW WITHOUT BOUND. Sammy is a long-lived process serving
//      many accounts; an unbounded Map keyed by turn is a memory leak with a
//      dashboard attached. Bounded ring buffer, fixed size, oldest evicted.
//   3. IT MUST NOT BECOME A PRIVACY LEAK. Phase names and durations only —
//      never the message, never parameters, never a filename, never a target.
//      `core/auditLog.js` already carries the "what happened" record with its
//      own redaction rules; this file carries "how long", and the two must not
//      merge, or timing data inherits an obligation it was not designed for.
//
// UNKNOWN IS NOT ZERO. A phase that never ran is absent from the record, not
// recorded as 0ms — the same three-state discipline verification uses. A
// reader that cannot tell "did not run" from "ran instantly" will draw the
// wrong conclusion about where to optimise, which is the entire point of this.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The canonical phase vocabulary. Anything measured must name one of these, so
 * that two requests are comparable. A free-form string would let the same
 * phase be spelled three ways and silently split its own totals.
 */
export const PHASE = Object.freeze({
  REQUEST: 'request',            // whole turn, entry to response
  UNDERSTANDING: 'understanding',// language → intent/entities
  REFERENTS: 'referents',        // ordinal/anaphor/capability reference resolution
  RETRIEVAL: 'retrieval',        // memory + RAG
  PLANNING: 'planning',          // goal → mission → plan
  DISCOVERY: 'discovery',        // environment / provider discovery
  POLICY: 'policy',              // policy + authorization decision
  MODEL: 'model',                // a single model call
  TOOL: 'tool',                  // a single action/primitive execution
  OBSERVATION: 'observation',    // reading real machine state
  VERIFICATION: 'verification',  // independent confirmation of an outcome
  RECOVERY: 'recovery',          // retry / alternate method / replan
  MISSION: 'mission',            // a durable multi-step mission, end to end
});

const KNOWN_PHASES = new Set(Object.values(PHASE));

// Bounded history. 200 turns is enough to see a pattern and small enough that
// the whole structure stays trivially cheap; each turn holds only numbers and
// short interned phase strings.
const MAX_TURNS = 200;
const _turns = [];           // ring: [{ id, startedAt, endedAt, spans: [{phase, ms, label}] }]
const _open = new Map();     // turnId → turn (only while in flight)

// Monotonic where available: Date.now() can jump backwards across an NTP
// correction and produce a negative duration, which then reads as a suspiciously
// fast phase rather than as the clock artefact it is.
const now = () => (typeof performance !== 'undefined' && typeof performance.now === 'function')
  ? performance.now()
  : Date.now();

let _seq = 0;

/**
 * Open a turn. Returns a handle; every other function in this module takes one.
 * A caller that loses the handle simply stops recording — it can never throw.
 *
 * @param {string} [kind] coarse label for the turn ('chat', 'voice', 'dispatch',
 *   'mission'). NOT the user's message — see the privacy note above.
 */
export function startTurn(kind = 'chat') {
  const turn = {
    id: `t${++_seq}`,
    kind: String(kind).slice(0, 24),
    startedAt: now(),
    endedAt: null,
    spans: [],
  };
  _open.set(turn.id, turn);
  return turn.id;
}

/**
 * Close a turn and file it in the bounded history.
 * Returns the finished record (also useful directly in a test).
 */
export function endTurn(turnId) {
  const turn = _open.get(turnId);
  if (!turn) return null;              // unknown/duplicate close: ignore, never throw
  _open.delete(turnId);
  turn.endedAt = now();
  turn.totalMs = round(turn.endedAt - turn.startedAt);
  _turns.push(turn);
  while (_turns.length > MAX_TURNS) _turns.shift();
  return turn;
}

/**
 * Record a phase that has already been measured elsewhere.
 * Silently ignores an unknown phase name rather than inventing a category —
 * a typo must not create a phantom phase that splits a real one's totals.
 */
export function record(turnId, phase, ms, label = null) {
  if (!KNOWN_PHASES.has(phase)) return;
  const turn = _open.get(turnId);
  if (!turn) return;
  const v = Number(ms);
  if (!Number.isFinite(v) || v < 0) return;   // a clock artefact is not a measurement
  turn.spans.push({ phase, ms: round(v), ...(label ? { label: String(label).slice(0, 40) } : {}) });
}

/**
 * Measure an async operation. THE primary entry point.
 *
 * Records on BOTH success and failure — a phase that failed slowly is the most
 * important number in the whole file, and an early version that only recorded
 * the success path made every failing provider look instantaneous.
 *
 * The wrapped value/exception passes through completely untouched.
 */
export async function measure(turnId, phase, fn, label = null) {
  const t0 = now();
  try {
    return await fn();
  } finally {
    // `finally`, not a try/catch pair: this must fire for a throw, and must not
    // swallow it. Wrapped in its own guard so a bad phase name or a closed turn
    // can never convert a successful call into a failed one.
    try { record(turnId, phase, now() - t0, label); } catch { /* metrics never break work */ }
  }
}

/** Synchronous sibling of measure(), same contract. */
export function measureSync(turnId, phase, fn, label = null) {
  const t0 = now();
  try {
    return fn();
  } finally {
    try { record(turnId, phase, now() - t0, label); } catch { /* never break work */ }
  }
}

function round(ms) { return Math.round(ms * 10) / 10; }

/**
 * What actually dominated, across the recorded history.
 *
 * Reports per phase: how many times it ran, total, mean, median and p95. Median
 * and p95 matter more than mean here because model and discovery latency are
 * long-tailed — a mean hides the tail that users actually feel, and "optimise
 * the largest mean" has sent more than one team after the wrong subsystem.
 *
 * A phase that never ran is ABSENT from the output, never present with zeroes.
 */
export function summary() {
  const byPhase = new Map();
  for (const turn of _turns) {
    for (const s of turn.spans) {
      if (!byPhase.has(s.phase)) byPhase.set(s.phase, []);
      byPhase.get(s.phase).push(s.ms);
    }
  }
  const phases = {};
  for (const [phase, samples] of byPhase) {
    samples.sort((a, b) => a - b);
    phases[phase] = {
      count: samples.length,
      totalMs: round(samples.reduce((a, b) => a + b, 0)),
      meanMs: round(samples.reduce((a, b) => a + b, 0) / samples.length),
      medianMs: pct(samples, 50),
      p95Ms: pct(samples, 95),
      maxMs: samples[samples.length - 1],
    };
  }
  const totals = _turns.filter((t) => Number.isFinite(t.totalMs)).map((t) => t.totalMs).sort((a, b) => a - b);
  return {
    turns: _turns.length,
    inFlight: _open.size,
    request: totals.length
      ? { count: totals.length, medianMs: pct(totals, 50), p95Ms: pct(totals, 95), maxMs: totals[totals.length - 1] }
      : null,                                  // null, not zeros — nothing has been measured yet
    phases,
    // The honest headline: which phase carries the most total time. Null rather
    // than a guess when there is nothing to rank.
    dominant: rank(phases),
  };
}

function pct(sorted, p) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

function rank(phases) {
  const entries = Object.entries(phases).filter(([p]) => p !== PHASE.REQUEST && p !== PHASE.MISSION);
  if (!entries.length) return null;
  entries.sort((a, b) => b[1].totalMs - a[1].totalMs);
  return entries.slice(0, 3).map(([phase, v]) => ({ phase, totalMs: v.totalMs, count: v.count }));
}

// ── AMBIENT TURN CONTEXT ────────────────────────────────────────────────────
//
// The phases worth measuring do not live next to the request handler. Model
// calls happen inside core/ai.js, verification inside agent/verifyStep.js, the
// policy decision inside callAction — each several frames down a call tree that
// began in an Express route with 67 separate exit points.
//
// Threading a turn id through all of that would mean touching every one of
// those signatures and every call site, and the FIRST new call site added
// afterwards would silently opt out by forgetting the parameter — the exact
// "one call site missed the gate" failure this codebase has rediscovered
// repeatedly for confirmation, verification and policy.
//
// AsyncLocalStorage carries it instead: one wrap at the entry point, and any
// depth of async work underneath can ask which turn it belongs to. Code that
// runs outside a turn gets undefined and simply does not record — never an
// error, never a wrong attribution to some other user's in-flight request.
import { AsyncLocalStorage } from 'node:async_hooks';
const _als = new AsyncLocalStorage();

/** Run `fn` with `turnId` as the ambient turn for everything it awaits. */
export function runInTurn(turnId, fn) { return _als.run({ turnId }, fn); }

/** The ambient turn, or undefined outside one. */
export function currentTurn() { return _als.getStore()?.turnId; }

/**
 * Measure using the AMBIENT turn — the form deep code should use.
 * Outside a turn this is a transparent pass-through, so a module instrumented
 * with it stays perfectly usable from a script, a test, or a background tick.
 */
export async function measureHere(phase, fn, label = null) {
  const id = currentTurn();
  if (!id) return fn();
  return measure(id, phase, fn, label);
}

/** Synchronous sibling of measureHere(). */
export function measureHereSync(phase, fn, label = null) {
  const id = currentTurn();
  if (!id) return fn();
  return measureSync(id, phase, fn, label);
}

/** The last N finished turns, newest first — for a specific investigation. */
export function recentTurns(n = 20) {
  return _turns.slice(-Math.max(1, Math.min(n, MAX_TURNS))).reverse();
}

/** Drop everything. Tests, and an explicit operator reset. */
export function reset() { _turns.length = 0; _open.clear(); }

/** Verification/observability only. */
export function _size() { return { turns: _turns.length, open: _open.size }; }
