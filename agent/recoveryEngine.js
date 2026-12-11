// ─────────────────────────────────────────────────────────────────────────────
// agent/recoveryEngine.js — Universal Recovery Engine (founder directive,
// 2026-08-07): "It must know nothing about browsers, VS Code, Bolt, Gmail,
// NPTEL, ChatGPT, or any specific application. It only receives: Goal,
// Capability, Current State, Failure, History, Attempt Count."
//
// AUDITED FIRST, PER FOUNDER INSTRUCTION ("do not duplicate any existing
// retry logic"): agent/planningEngine.js's createStandardRecovery() already
// implements Retry -> Alternative -> Ask -> Abort for the GOAL-GRAPH level —
// one registered CAPABILITY failing to execute a whole GOAL. It is real,
// tested, wired into runGoalGraph's onReplan hook, and is left completely
// UNCHANGED here — not rebuilt, not wrapped, not touched.
//
// This module exists for a genuinely different, previously-unhandled
// failure surface: recovery WITHIN a single capability's own execution —
// today, specifically agent/visionLoop.js's step-by-step GUI control, where
// an individual click/type/verification can fail without the whole
// capability having failed yet. Before this, that surface had no formal
// ladder at all — a stuck screen or a thrown exception ended the run
// immediately (see visionLoop.js's own pre-existing comments: "Two such
// stalls in a row = give up"). This gives it the same staged discipline
// createStandardRecovery already proved out at the goal-graph level:
// bounded, remembers what's been tried, never app-specific.
//
// Why NOT force both callers onto one shared function: createStandardRecovery
// dynamically discovers HOW MANY alternative capabilities exist per attempt
// (via selectCapability(), a number unknowable in advance) and revisits the
// same "alternative" stage once per untried capability; visionLoop.js's
// failure surface has exactly ONE alternative *interaction strategy*
// available (force pure vision instead of the UIA-fast-path) — a
// structurally different shape. Reshaping either proven, tested caller to
// fit a forced-shared function would risk the working one for a cosmetic
// win. What IS genuinely shared, and extracted here rather than
// re-invented: the STAGE VOCABULARY and ordering (Retry -> Alternative ->
// Replan -> Ask -> Abort), and the "each stage offered at most once, bounded,
// no infinite loop" discipline. "Resume" is deliberately not a decision this
// engine makes, for the exact same reason createStandardRecovery's own
// comment already gives: resuming is a property of EXECUTION MEMORY (the
// goal graph's resumeFrom, or the vision loop's own `history`/`trail`), not
// a recovery decision — once Ask gets a real answer, the caller just
// continues from where it left off using memory that already exists.
// ─────────────────────────────────────────────────────────────────────────────

export const RECOVERY_STAGE = {
  RETRY: 'retry',
  ALTERNATIVE: 'alternative',
  REPLAN: 'replan',
  ASK: 'ask',
  ABORT: 'abort',
};

// decideRecoveryStage({attempt, hasAlternative, canReplan, canAsk}) — pure,
// deterministic, zero I/O, zero app/domain knowledge. `attempt` is 1-based:
// the Nth time recovery has been invoked for this SAME failure context.
// Builds the ladder from only the stages the CALLER says are genuinely
// available (a caller with no alternative strategy, no replan option, or no
// way to ask a user simply omits that flag — this function never assumes
// one exists). Each available stage is offered EXACTLY ONCE, in this fixed
// order; once every offered stage has been used, every further attempt
// returns 'abort' — attempt can climb arbitrarily high without ever
// re-offering a stage or looping, so a caller with a buggy attempt counter
// still can't cause this to spin.
export function decideRecoveryStage({ attempt, hasAlternative = false, canReplan = false, canAsk = false } = {}) {
  const ladder = [RECOVERY_STAGE.RETRY];
  if (hasAlternative) ladder.push(RECOVERY_STAGE.ALTERNATIVE);
  if (canReplan) ladder.push(RECOVERY_STAGE.REPLAN);
  if (canAsk) ladder.push(RECOVERY_STAGE.ASK);
  const n = Math.max(1, attempt | 0);
  return n <= ladder.length ? ladder[n - 1] : RECOVERY_STAGE.ABORT;
}

// createFailureMemory() — "Recovery must remember previous failures so it
// does not repeat the same mistake." A small, generic, per-context tracker:
// `key` is ANY caller-chosen string identifying what's failing (a goal id,
// a step description, a click target) — this module has no opinion about
// what a key means. record()/wasTried() let a caller check "have I already
// tried X for this exact thing" before trying it again; describe() returns
// a short, honest trail for logging/history — never invented, only what was
// actually recorded.
export function createFailureMemory() {
  const byKey = new Map(); // key -> [{ stage, detail, at }]
  return {
    record(key, stage, detail = '') {
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push({ stage, detail });
    },
    wasTried(key, stage) {
      return (byKey.get(key) || []).some(r => r.stage === stage);
    },
    history(key) {
      return (byKey.get(key) || []).slice();
    },
    describe(key) {
      const entries = byKey.get(key) || [];
      if (!entries.length) return '';
      return entries.map(r => `${r.stage}${r.detail ? ` (${r.detail})` : ''}`).join(' -> ');
    },
  };
}
