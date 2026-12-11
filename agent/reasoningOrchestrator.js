// 🚫 DEAD CODE (ledger 2026-08-25): ZERO importers anywhere in the repo. Do not wire without a caller proof + regression. See SAMMY_DEAD_CODE_LEDGER.md.
// ─────────────────────────────────────────────────────────────────────────────
// agent/reasoningOrchestrator.js — Reasoning Orchestrator (docs/sammy-build/75,
// frozen capability contract). This module is the ENTRANCE to the Orchestrator
// (contract §4-6: should reasoning activate, why, what kind) — not the whole
// of it. Confidence (§8), depth beyond classification (§7), self-verification
// (§10), and the Planning handoff (§10) are separate, later slices, each to
// be implemented and proven independently before the next begins.
//
// Per the contract's standing principle: this module decides WHETHER and
// WHAT KIND of thinking a turn needs. It never itself reasons, calls a model,
// or produces a user-facing answer.
// ─────────────────────────────────────────────────────────────────────────────

import { getPendingTasks, getPrimaryGoal, isConfirmationPhrase, isCancelPhrase } from './conversationState.js';
import { resolveContinuation } from './understandingEngine.js';
import { detectActions, countRawClauses } from './actionEngine.js';

export const SUFFICIENCY = {
  DETERMINISTIC: 'deterministic',
  NEEDS_CLARIFICATION: 'needs_clarification',
  NEEDS_RESEARCH: 'needs_research',
  NEEDS_DELIBERATION: 'needs_deliberation',
  NEEDS_PLANNING: 'needs_planning',
};

// Reasoning Context — structured and extensible, per the founder's explicit
// correction: NOT a growing bag of named booleans. `cognitiveSignals` is an
// array of tag strings drawn from a known, extensible vocabulary — adding a
// new signal type means adding a new tag to the vocabulary below, never
// changing this object's shape or every call site that builds one.
export function buildReasoningContext(understanding, cognitiveSignals = []) {
  return { understanding, cognitiveSignals: [...new Set(cognitiveSignals)] };
}

function shouldNotActivate(understanding) {
  if (understanding.hasPendingConfirmOrCancel) return true; // Safety/Execution's job
  if (understanding.tier1Resolved) return true;             // real grounding already gave a confident, singular answer
  if (understanding.deterministicMatch) return true;         // one unambiguous action already matched, nothing to weigh
  if (understanding.isPureSocial) return true;                // no task content to reason about
  return false;
}

// Priority-ordered vocabulary: cheapest/most specific classification wins
// when a turn's cognitiveSignals could plausibly match more than one —
// mirrors contract §7's "cheapest option first" depth-selection rule.
const SIGNAL_TO_SUFFICIENCY = [
  ['ambiguousReferent', SUFFICIENCY.NEEDS_CLARIFICATION],
  ['missingFacts', SUFFICIENCY.NEEDS_RESEARCH],
  ['tradeoffs', SUFFICIENCY.NEEDS_DELIBERATION],
  ['optimization', SUFFICIENCY.NEEDS_DELIBERATION],
  ['comparison', SUFFICIENCY.NEEDS_DELIBERATION],
  ['prediction', SUFFICIENCY.NEEDS_DELIBERATION],
  ['strategy', SUFFICIENCY.NEEDS_DELIBERATION],
  ['multipleConstraints', SUFFICIENCY.NEEDS_DELIBERATION],
  ['uncertainty', SUFFICIENCY.NEEDS_DELIBERATION],
  ['longTermConsequences', SUFFICIENCY.NEEDS_DELIBERATION],
  ['complexProblemSolving', SUFFICIENCY.NEEDS_DELIBERATION],
  ['multiStepDependencies', SUFFICIENCY.NEEDS_PLANNING],
];

// Public: classify a Reasoning Context's sufficiency. Returns
// { sufficiency, reason } — reason names the specific signal or
// non-activation condition that decided it, never a silent default.
export function classifySufficiency(context) {
  const { understanding, cognitiveSignals } = context;
  if (shouldNotActivate(understanding)) {
    const reason = understanding.hasPendingConfirmOrCancel ? 'pending_confirm_or_cancel'
      : understanding.tier1Resolved ? 'tier1_resolved'
      : understanding.deterministicMatch ? 'deterministic_match'
      : 'pure_social';
    return { sufficiency: SUFFICIENCY.DETERMINISTIC, reason };
  }
  for (const [signal, sufficiency] of SIGNAL_TO_SUFFICIENCY) {
    if (cognitiveSignals.includes(signal)) return { sufficiency, reason: signal };
  }
  if (understanding.unresolvedKind) {
    return { sufficiency: SUFFICIENCY.NEEDS_CLARIFICATION, reason: understanding.unresolvedKind };
  }
  return { sufficiency: SUFFICIENCY.DETERMINISTIC, reason: 'no_activation_signal' };
}

// ── Signal detection — deliberately narrow, honest about its limits ────────
// Detects ONLY the signals realistically identifiable by deterministic
// pattern/structure, reusing existing proven infrastructure rather than
// reinventing it (contract's "evolve, don't duplicate" rule):
//   - ambiguousReferent  <- Tier 1's own unresolvedKind (agent/understandingEngine.js)
//   - missingFacts       <- explicit information-seeking phrasing
//   - multiStepDependencies <- multiple raw clauses that DIDN'T fully resolve
//     to a complete direct-action sequence (server.js's own countRawClauses/
//     directStepsComplete concept, reused by the caller passing these in)
//
// HONEST GAP, not silently covered: tradeoffs / optimization / comparison /
// prediction / strategy / multipleConstraints / uncertainty /
// longTermConsequences / complexProblemSolving have NO deterministic
// detector here. Recognizing genuine deliberation-worthy language is itself
// often a reasoning-level task — attempting to fake it with a keyword list
// would repeat the exact "regex maze" failure mode this whole project spent
// tonight correcting. Until a real, proven way to detect these exists (very
// possibly a narrow, cheap classification call of its own — a DIFFERENT,
// smaller decision than full deliberation, same Tier 1/Tier 2 cost boundary
// already established elsewhere), turns needing them will not be classified
// into NEEDS_DELIBERATION by this function. That is a known, real limitation
// of this slice, not an oversight.
const RESEARCH_RE = /\b(latest|current|today'?s|right now|what'?s new|search for|look up|find out|who is|what is|compare\b.*\b(reviews|prices))\b/i;

export function detectCognitiveSignals({ message, unresolvedKind, rawClauseCount = 0, directStepsComplete = true }) {
  const signals = [];
  if (unresolvedKind) signals.push('ambiguousReferent');
  if (RESEARCH_RE.test(message || '')) signals.push('missingFacts');
  if (rawClauseCount > 1 && !directStepsComplete) signals.push('multiStepDependencies');
  return signals;
}

// Contract §7: depth is selected by the SHAPE of the gap, not felt difficulty.
// 'deterministic' maps to 'none' — no thinking beyond execution was needed.
const SUFFICIENCY_TO_DEPTH = {
  [SUFFICIENCY.DETERMINISTIC]: 'none',
  [SUFFICIENCY.NEEDS_CLARIFICATION]: 'shallow',
  [SUFFICIENCY.NEEDS_RESEARCH]: 'shallow', // the THINKING is shallow (recognize the gap); fetching the facts is Research's job, not deliberation depth
  [SUFFICIENCY.NEEDS_DELIBERATION]: 'deep',
  [SUFFICIENCY.NEEDS_PLANNING]: 'deep',
};

// Contract §3/§10: every stage downstream reads a stage name off the
// decision, never re-derives one from sufficiency itself — one authoritative
// mapping, defined once, here.
const SUFFICIENCY_TO_NEXT_STAGE = {
  [SUFFICIENCY.DETERMINISTIC]: 'execution',
  [SUFFICIENCY.NEEDS_CLARIFICATION]: 'ask_user',
  [SUFFICIENCY.NEEDS_RESEARCH]: 'research_engine',
  [SUFFICIENCY.NEEDS_DELIBERATION]: 'deliberation_engine',
  [SUFFICIENCY.NEEDS_PLANNING]: 'planning_engine',
};

// Public: the Reasoning Decision (founder directive, this session) — the
// Orchestrator ALWAYS returns this exact shape, regardless of which path was
// taken. What happens after is the Dispatcher's responsibility, not this
// function's. `reasoning_confidence` is an explicit placeholder (contract §8
// reserves it for a later slice — self-verification/deliberation don't exist
// yet, so there is nothing real to measure confidence IN yet); reporting
// `null` here is the honest value, not a guess dressed as a number.
export function assessTurn({ message, understanding }) {
  const signals = detectCognitiveSignals({
    message,
    unresolvedKind: understanding.unresolvedKind,
    rawClauseCount: understanding.rawClauseCount,
    directStepsComplete: understanding.directStepsComplete,
  });
  const context = buildReasoningContext(understanding, signals);
  const { sufficiency, reason } = classifySufficiency(context);

  return {
    activated: sufficiency !== SUFFICIENCY.DETERMINISTIC,
    activation_reason: reason,
    reasoning_context: context,
    sufficiency,
    reasoning_depth: SUFFICIENCY_TO_DEPTH[sufficiency],
    understanding_confidence: understanding.confidence ?? null,
    reasoning_confidence: null, // placeholder — contract §8, later slice
    recommended_next_stage: SUFFICIENCY_TO_NEXT_STAGE[sufficiency],
    explanation: `sufficiency=${sufficiency} (${reason}); signals=[${context.cognitiveSignals.join(', ') || 'none'}]`,
    trace: {
      pendingConfirmOrCancel: !!understanding.hasPendingConfirmOrCancel,
      tier1Resolved: !!understanding.tier1Resolved,
      deterministicMatch: !!understanding.deterministicMatch,
      isPureSocial: !!understanding.isPureSocial,
      unresolvedKind: understanding.unresolvedKind || null,
      cognitiveSignals: context.cognitiveSignals,
    },
  };
}

// ── Dispatcher ───────────────────────────────────────────────────────────
// Founder directive, this session: EVERY message passes through the same
// decision boundary, even though every branch below currently terminates in
// existing behavior — no downstream engine (Research/Deliberation/Planning)
// exists yet, and the clarification path already has real behavior upstream
// (Tier 1 / the existing clarify template) that this milestone does not
// change. This function's job is ONLY to name, per outcome, that the
// decision was made and nothing new happens yet — never to silently no-op
// without a visible branch, so each case is ready to be given real behavior
// later WITHOUT touching the Reasoning Orchestrator's contract (doc 75) at
// all. Purely observational this milestone: the caller must not let this
// result affect control flow yet.
export function dispatch(decision) {
  switch (decision.recommended_next_stage) {
    case 'execution':
      return { action: 'continue_existing_pipeline', note: 'deterministic — no reasoning needed' };
    case 'ask_user':
      return { action: 'continue_existing_pipeline', note: 'clarification-shaped — existing clarify/Tier 1 flow already handles this' };
    case 'research_engine':
      return { action: 'continue_existing_pipeline', note: 'needs_research — no Research engine yet, existing fallback' };
    case 'deliberation_engine':
      return { action: 'continue_existing_pipeline', note: 'needs_deliberation — no Deliberation engine yet, existing fallback' };
    case 'planning_engine':
      return { action: 'continue_existing_pipeline', note: 'needs_planning — no Planning engine yet, existing fallback' };
    default:
      return { action: 'continue_existing_pipeline', note: 'unrecognized stage — safe default, never blocks' };
  }
}

// ── Live wiring helper ──────────────────────────────────────────────────
// Builds the `understanding` snapshot assessTurn() needs, independently and
// redundantly re-deriving signals via the SAME pure, side-effect-free
// functions the existing pipeline already uses later in the request
// (detectActions/countRawClauses/resolveContinuation) — deliberately NOT
// reusing server.js's own later-computed variables, so this can run early
// (before any of the existing confirm/cancel/offer-recovery/Tier1 dispatch
// branches, all of which can return early) without requiring server.js's
// carefully-ordered dispatch logic to be touched or reordered at all. Every
// field is independently defensive — one field failing to compute degrades
// that field to an honest unknown, never throws into the caller, matching
// this codebase's established "world state is a nice-to-have" pattern.
export async function gatherUnderstandingSnapshot(storageKey, message, pendingList) {
  const snapshot = {
    hasPendingConfirmOrCancel: false, tier1Resolved: false, deterministicMatch: false,
    isPureSocial: false, unresolvedKind: null, rawClauseCount: 0, directStepsComplete: true,
    confidence: null,
  };
  try {
    snapshot.hasPendingConfirmOrCancel = !!(pendingList?.length
      && (isConfirmationPhrase(message) || isCancelPhrase(message)));
  } catch { /* defensive — one bad field never blocks the others */ }
  try {
    if (!pendingList?.length) {
      const resolved = await resolveContinuation(storageKey, message);
      if (resolved?.kind === 'continuation_confirm' || resolved?.kind === 'continuation_cancel') snapshot.tier1Resolved = true;
      else if (resolved?.kind === 'unresolved_continuation' || resolved?.kind === 'unresolved_cancel') snapshot.unresolvedKind = resolved.kind;
    }
  } catch { /* honest degrade */ }
  try {
    const rawClauseCount = countRawClauses(message);
    const directSteps = detectActions(message);
    snapshot.rawClauseCount = rawClauseCount;
    snapshot.directStepsComplete = directSteps.length >= rawClauseCount;
    snapshot.deterministicMatch = directSteps.length > 0 && snapshot.directStepsComplete;
  } catch { /* honest degrade */ }
  try {
    const goal = getPrimaryGoal(storageKey);
    snapshot.confidence = goal ? goal.confidence : null;
  } catch { /* honest degrade */ }
  return snapshot;
}
