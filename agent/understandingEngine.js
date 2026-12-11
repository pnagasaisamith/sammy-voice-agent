// 🚫 UNWIRED (ledger 2026-08-25): the header claim below about server.js wiring is STALE — nothing in the live path imports this file.
// ─────────────────────────────────────────────────────────────────────────────
// agent/understandingEngine.js — Tier 1 continuation resolution
// (docs/sammy-build/69 §2, 70 §2, 71 §5 implementation step 3).
//
// This does NOT replace agent/conversationState.js's pending-task confirm/
// cancel path — that logic (isConfirmationPhrase/isCancelPhrase consulted
// against pendingTasks in server.js) is already correct and safety-critical
// (it gates real WhatsApp sends, lock/sleep confirmations) and stays exactly
// as it is. This module adds the capability that was genuinely MISSING: what
// happens when a continuation-shaped message ("go", "later", "skip") arrives
// and there is NO pending task to attach to. Today that falls straight to
// plain chat with zero grounding. This resolves it against the two other
// real signals already tracked — the current primary goal (agent/
// conversationState.js's tiered goal list) and the most recent real action
// (memory/execHistory.js) — instead of resetting to a cold "tell me simply
// what you want" template.
//
// Concrete case this closes (docs/sammy-build/69 §5, verified against a real
// transcript): "open spotify play bairan song... always yes" completed
// successfully, then "go" arrived with nothing pending. Today that produces
// a context-blind clarify. With this resolver, the recent completed action
// is available to ground an honest "that already went through" reply instead.
//
// WIRED into server.js's live dispatch (right after the existing narrow
// offer-recovery block, before AMENDMENT_RE) — verified end-to-end against
// real state on 2026-08-05. Execution stays fully isolated: this module never
// calls callAction/runSteps, only ever returns a structured classification
// consumed by the caller to produce a chat-style reply or a goal-tier update.
//
// Grounding order below is deliberately cheapest-and-most-recent first
// (recent exec-history / active goal) before the older, fuzzier topic signal
// — a completed action or a live goal is a stronger, more specific ground
// than "the general subject of conversation." All three stay Tier 1: no LLM
// call, purely deterministic reads of existing state.
// ─────────────────────────────────────────────────────────────────────────────

import {
  getPendingTasks, getPrimaryGoal, getTopic, isConfirmationPhrase, isCancelPhrase, getRetryCandidate,
} from './conversationState.js';
import { getRecentExec } from '../memory/execHistory.js';

// Returns null when there's nothing for this resolver to add — either a real
// pending task already exists (defer entirely to the existing, proven
// pendingTask path) or the message isn't continuation-shaped at all (a real
// new command should fall through unchanged to the normal pipeline).
//
// Otherwise returns a structured result:
//   { kind: 'continuation_retry', retryCandidate, topic }
//   { kind: 'continuation_confirm' | 'continuation_cancel', goal, lastAction, recentActions, topic }
//   { kind: 'unresolved_continuation' | 'unresolved_cancel', message, topic }
// "unresolved_*" means the message IS continuation-shaped but neither
// exec-history nor an active goal grounds it — `topic` (if any) is still
// attached even here, since it's real but weaker signal genuinely worth
// handing to whatever handles the message next (today: the existing chat
// pipeline; see docs/sammy-build/73 for why a NEW parallel Tier 2 LLM call
// was deliberately not built here). This function never guesses past what
// state actually supports — an honest "unresolved" beats a wrong grounding.
// "Where was I"/"what was I doing"/"what was I working on" — a real,
// common orientation phrase (Navigation Experience, 2026-08-07 — found
// live via a realistic-phrasing benchmark, and the founder's own explicit
// example) that means the same thing as "continue" here: ground me in
// whatever's active. Deliberately kept LOCAL to this function, never added
// to conversationState.js's isConfirmationPhrase() — that function is ALSO
// the safety-critical gate for a real pending confirmation (e.g. a
// WhatsApp send); "where was I" must never risk being read as "yes, send
// it" there. This function only ever runs when NO pending task exists
// (checked immediately below), so treating it as continuation-shaped here
// carries none of that risk.
const ORIENTATION_RE = /^(where was i|what was i (doing|working on)|what('?s| is) (going on|happening)|what did i (just )?ask|remind me what i was doing)\??$/i;

// How long a completed action stays valid grounding for a bare "go"/
// "continue"/"okay". Real bug, live-reported (2026-08-18 UX transformation
// pass): "GO" arrived after the user had already moved on through several
// unrelated turns (media control, research, a capability question) and
// resurfaced an action from much earlier in the session ("open vs code →
// open terminal → open hms manipal portal") as if it had JUST happened —
// getRecentExec()/recordExec() already stamp every entry with a real `at`
// timestamp, but nothing here ever checked it, so "most recent" silently
// meant "most recent ever," not "recent enough to still be what the user
// means." LAW 9 (founder directive): never revive an unrelated old action
// just because the user said "go." 10 minutes comfortably covers a normal
// pause-then-resume without reaching back into a different, already-moved-on
// part of the conversation.
const RECENT_ACTION_STALENESS_MS = 10 * 60 * 1000;

export async function resolveContinuation(key, message) {
  const pending = getPendingTasks(key);
  if (pending.length) return null;

  const isConfirmShape = isConfirmationPhrase(message) || ORIENTATION_RE.test(message.trim());
  const isCancelShape = !isConfirmShape && isCancelPhrase(message);
  if (!isConfirmShape && !isCancelShape) return null;

  // Retry candidate (docs/sammy-build/77 follow-up) — checked FIRST and only
  // on the confirm-shaped path: a specific, actionable "here's exactly what
  // broke and how to re-run it" is a stronger signal than general goal/
  // exec-history grounding, so it wins when both are present. Deliberately
  // NOT checked on the cancel-shaped path this slice — "skip"/"later" after
  // a partial failure falls through to existing behavior unchanged, rather
  // than growing this function's scope with a second new concept at once.
  if (isConfirmShape) {
    const retryCandidate = getRetryCandidate(key);
    if (retryCandidate) return { kind: 'continuation_retry', retryCandidate, topic: getTopic(key) };
  }

  const goal = getPrimaryGoal(key);
  let recentActions = [];
  try { recentActions = await getRecentExec(key, 3); } catch { /* honest degrade — no grounding beats a throw */ }
  // Drop anything too old to still be "what the user means" — see
  // RECENT_ACTION_STALENESS_MS's comment above.
  const now = Date.now();
  recentActions = recentActions.filter((a) => {
    const t = Date.parse(a?.at || '');
    return Number.isFinite(t) && (now - t) <= RECENT_ACTION_STALENESS_MS;
  });
  const lastAction = recentActions[recentActions.length - 1] || null;
  const topic = getTopic(key);

  const kind = isConfirmShape ? 'continuation_confirm' : 'continuation_cancel';
  if (!goal && !lastAction) {
    return { kind: isConfirmShape ? 'unresolved_continuation' : 'unresolved_cancel', message, topic };
  }
  return { kind, goal, lastAction, recentActions, topic };
}
