// 🚫 UNWIRED (ledger 2026-08-25): server.js has zero references to startMission/resumeMission/cancelMission. The live mission path is runSteps() + core/mission.js.
// ─────────────────────────────────────────────────────────────────────────────
// agent/missionRunner.js — the Goal Discovery mission state machine, pulled
// OUT of server.js's route handler (founder directive, 2026-08-07: "the
// benchmark is no longer measuring the system correctly... build a Mission
// Benchmark V2... simulate an entire multi-turn conversation"). A benchmark
// that drives the real multi-turn architecture needs a single, real,
// directly-callable entry point for "start a mission" and "resume a
// mission" — not a second copy of the decision logic reimplemented inside
// an eval script (that would just be a new, different way to lie about
// coverage), and not a real Express server booted for the test (server.js
// unconditionally binds a real port and starts real background heartbeats
// at import time — wrong tool for a repeatable benchmark). This module IS
// the decision logic; server.js's route and scripts/mission-benchmark-eval.mjs
// both call it, so there is exactly one place this logic lives.
//
// Multi-Gate Mission Queue (Root Cause Matrix fix, 2026-08-07 — same-day
// Mission Benchmark V2 live finding: "Compare laptops" and "Create
// tomorrow's study schedule" each hit a SECOND missing-information goal
// right after correctly resolving the first one, and failed, because the
// original design only ever surfaced ONE gate per mission). Generalized: a
// mission now builds an ORDERED QUEUE of every real gate the graph needs
// (every confirmation-required/irreversible goal, every missing-information
// goal — both already fully enumerated by discoverGoalGraph(), just never
// queued before), resolves them ONE PER TURN, and only runs the graph for
// real once the whole queue is drained. Never solves "the second gate" as
// a special case — this is the SAME queue mechanism whether a mission needs
// 0, 1, or 5 gates.
//
// Deliberately storage-agnostic about the CHAT layer: this module only
// knows about discoverGoalGraph()/runGoalGraph()/goal-session persistence
// (agent/planningEngine.js, already real, already used) — it has no idea
// pendingTasks or chat turns exist. server.js's route is responsible for
// turning a 'confirm'/'clarify' result into a real pending task the chat
// layer understands; a benchmark is responsible for turning it into the
// next synthetic turn. Same real decision, two different callers.
// ─────────────────────────────────────────────────────────────────────────────
import { discoverGoalGraph } from './goalDiscoveryEngine.js';
import { runGoalGraph, saveGoalSession, loadGoalSession, createStandardRecovery } from './planningEngine.js';
import { recordMissionOutcome } from './vuor.js';
import { withDesktopControlLock } from './actionEngine.js';

// S1: a mission record needs a human-readable description of WHAT was
// attempted. discovery.outcome carries the original request text for a
// fresh mission; a resumed mission's discovery is deliberately null (see
// finishRun's own comment on why), so this falls back to the graph's own
// goal texts — still real, never fabricated, just less precise than the
// original phrasing.
function missionDescription(graph, discovery) {
  if (discovery?.outcome) return discovery.outcome;
  return (graph?.goals || []).map(g => g.text).filter(Boolean).join('; ') || '(unknown mission)';
}

// P0.6 real gap, found by tracing (not assuming) the ladder: createStandardRecovery()
// was fully built and independently tested but never actually passed as onReplan to
// any live runGoalGraph() call — every real mission got exactly one attempt per goal,
// no retry/alternative/ask at all, despite the module's own comments claiming this was
// already wired. A fresh instance per call (never a shared/module-level one) because
// its triedAlternatives Map is keyed by goal.id, which can repeat across unrelated
// mission runs — sharing it would let an earlier mission's "already tried" state leak
// into this one's.
function freshRecovery() { return createStandardRecovery({}); }

let _sessionCounter = 0;
function newSessionId() {
  _sessionCounter += 1;
  return `gd-${Date.now()}-${_sessionCounter}`;
}

// Cancellation registry (in-memory, per-storageKey). Real gap found during
// the systematic defect audit: runGoalGraph() had no way to be interrupted
// once started — a user's "stop"/"cancel" during an active mission could
// not halt in-progress physical control (mouse/keyboard actions kept
// running to completion regardless). A Set, not a Map: a storageKey either
// has a pending cancellation for its current run or it doesn't — no richer
// state needed. Cleared the moment the run it applied to finishes (success,
// failure, OR cancellation) so a stale flag can never suppress a later,
// unrelated mission for the same user.
const _cancelledStorageKeys = new Set();

export function cancelMission(storageKey) {
  if (storageKey) _cancelledStorageKeys.add(storageKey);
}

function isCancelledFlag(storageKey) {
  return () => storageKey != null && _cancelledStorageKeys.has(storageKey);
}

// Reuses the EXACT same per-user store every other piece of paused mission
// state already uses (memory/uiStore.js, via planningEngine.js's own
// saveGoalSession) — a parallel key under the same mechanism, not a new
// storage system. Holds the REMAINING gates (already-resolved ones are
// simply popped off) plus the clarify answers collected so far, keyed by
// the goal index they answer — applied to the graph all at once, right
// before the final real run.
const GATE_KEY_PREFIX = 'mission-gates-';
// updatedAt stamped on every save (overnight sprint, mission-gate lifecycle
// fix): real gap found by tracing — this record had no timestamp at all, so
// nothing could ever tell "paused 5 minutes ago" from "paused 5 months
// ago." Not a new storage system — the SAME record just gains one field.
async function saveGates(storageKey, sessionId, gates, clarifyAnswers) {
  const { setUserStore } = await import('../memory/uiStore.js');
  await setUserStore(storageKey, GATE_KEY_PREFIX + sessionId, { gates, clarifyAnswers, updatedAt: Date.now() });
}
async function loadGates(storageKey, sessionId) {
  const { getUserStore } = await import('../memory/uiStore.js');
  return (await getUserStore(storageKey, GATE_KEY_PREFIX + sessionId)) || { gates: [], clarifyAnswers: {} };
}

// Abandoned mission-gate sweep (overnight sprint — founder directive: "the
// next startup must be able to detect stale RUNNING missions safely... use
// heartbeat/lease... do NOT use an arbitrary short TTL that could terminate
// legitimate long-running missions"). Real gap found by a resumed audit
// agent, empirically confirmed via actual orphaned on-disk records: a gate
// the user never answers leaves a DURABLE (no-TTL) mission-gates-<id> /
// goal-session-<id> pair in memory/uiStore.js forever, with no cleanup path
// and no outcome ever recorded for it.
//
// Honest architectural note: this codebase's missions don't have a
// separate durable "RUNNING" checkpoint to detect as stale on restart — a
// goal graph executes entirely within one live HTTP request/response
// lifecycle (see the already-catalogued, separate finding on crash
// checkpointing). The ONLY durable "paused" state that actually exists is
// a GATE waiting on user input, which is what this sweep targets.
//
// GATE_ABANDON_MS is deliberately generous (7 days, not minutes/hours) —
// a gate is purely "waiting on the user to type an answer," not agent
// compute time, so there's no correctness reason to expire it quickly; the
// only cost of expiring too early is a low-severity "session not found"
// message if the user finally does come back, which is exactly why this
// errs long. Never invoked on a timer of its own (no new scheduler) —
// piggybacks on whichever existing per-storageKey periodic tick a caller
// already has (e.g. server.js's guardianTick), matching the "reuse
// existing infrastructure" rule.
const GATE_ABANDON_MS = 7 * 24 * 60 * 60_000;
export async function sweepAbandonedMissionGates(storageKey, maxAgeMs = GATE_ABANDON_MS) {
  const { getUserStoreEntriesByPrefix, deleteUserStoreKeysByPrefix } = await import('../memory/uiStore.js');
  const entries = await getUserStoreEntriesByPrefix(storageKey, GATE_KEY_PREFIX).catch(() => []);
  const now = Date.now();
  let swept = 0;
  for (const { key, value } of entries) {
    const updatedAt = value?.updatedAt;
    // A pre-fix record with no updatedAt at all is, by construction, older
    // than this fix — treat missing as "definitely abandoned," not "keep
    // forever by default."
    if (typeof updatedAt === 'number' && now - updatedAt < maxAgeMs) continue;
    const sessionId = key.slice(GATE_KEY_PREFIX.length);
    await recordMissionOutcome(storageKey, {
      mission: `(abandoned gate, session ${sessionId})`,
      outcome: 'The user never answered this — releasing it rather than holding it forever.',
      graph: null,
    }).catch(() => {});
    await deleteUserStoreKeysByPrefix(storageKey, GATE_KEY_PREFIX + sessionId).catch(() => {});
    await deleteUserStoreKeysByPrefix(storageKey, GOAL_SESSION_KEY_PREFIX + sessionId).catch(() => {});
    swept++;
  }
  return swept;
}
// planningEngine.js's saveGoalSession/loadGoalSession key prefix — kept in
// sync here ONLY for the sweep above to clean up the paired record; the
// prefix string itself is planningEngine.js's own, not duplicated logic.
const GOAL_SESSION_KEY_PREFIX = 'goal-session-';

// Discovery-time cloud outage (Graceful Degradation, part 2 — real gap found
// live 2026-08-08: the mid-mission `retryable` path above only covers a
// mission that fails AFTER discovery already produced a graph. A mission
// that can't even be PLANNED because the cloud reasoning call is down right
// now — "cloud dies before mission," a scenario the founder named explicitly
// — had no graph to save and fell straight to a one-time 'unhandled' dead
// end; the user had to retype the whole outcome. Same fix shape as the
// mid-mission case: save just enough to resume (the outcome text itself,
// since nothing else exists yet) under the SAME 'retryable' type so
// server.js and the benchmark need zero new branches — resuming just means
// "try startMission again," because discovery never mutated anything.
const DISCOVERY_RETRY_KEY_PREFIX = 'mission-discovery-retry-';
async function saveDiscoveryRetry(storageKey, sessionId, outcomeText) {
  const { setUserStore } = await import('../memory/uiStore.js');
  await setUserStore(storageKey, DISCOVERY_RETRY_KEY_PREFIX + sessionId, { outcomeText });
}
async function loadDiscoveryRetry(storageKey, sessionId) {
  const { getUserStore } = await import('../memory/uiStore.js');
  return await getUserStore(storageKey, DISCOVERY_RETRY_KEY_PREFIX + sessionId);
}

// Repeated-identical-failure detector (real gap found live 2026-08-08, same
// benchmark run that proved the discovery-retry fix above works): "Fix a bug
// in an existing project" retried 4 times and got the EXACT SAME verification
// message every time ("Applied 1 file change(s)... Outcome independently
// verified: ..." — a real, deterministic mismatch, not a cloud hiccup), and
// still went STUCK only after the full 4-attempt cap, because that failure
// text doesn't match PERMANENT_GAP_RE (that regex only recognizes ONE
// specific class of permanence — "no capability for this"). Retrying
// something that produced byte-identical output last time can't be expected
// to produce something different this time; nothing about the situation
// changed. This is a SECOND, complementary signal — structural, not
// pattern-specific: "did this exact retry already happen and fail the exact
// same way," regardless of what the message says.
const LAST_FAILURE_KEY_PREFIX = 'mission-last-failure-';
async function saveLastFailure(storageKey, sessionId, message) {
  const { setUserStore } = await import('../memory/uiStore.js');
  await setUserStore(storageKey, LAST_FAILURE_KEY_PREFIX + sessionId, { message });
}
async function loadLastFailure(storageKey, sessionId) {
  const { getUserStore } = await import('../memory/uiStore.js');
  return await getUserStore(storageKey, LAST_FAILURE_KEY_PREFIX + sessionId);
}
async function clearDiscoveryRetry(storageKey, sessionId) {
  const { setUserStore } = await import('../memory/uiStore.js');
  await setUserStore(storageKey, DISCOVERY_RETRY_KEY_PREFIX + sessionId, null);
}

// Ordered by goal index — a goal earlier in the graph is asked about first,
// matching the natural dependency order (a later goal often depends on an
// earlier one, so resolving earlier gates first is the least surprising
// order for the user, even though execution itself doesn't require it).
export function buildGateQueue(discovery) {
  const confirmGates = (discovery.confirmationGoals || []).map(g => ({ type: 'confirm', goalIndex: g.index, text: g.text }));
  const clarifyGates = (discovery.clarificationGoals || []).map(g => ({ type: 'clarify', goalIndex: g.index, text: g.text }));
  return [...confirmGates, ...clarifyGates].sort((a, b) => a.goalIndex - b.goalIndex);
}

function gatePrompt(gate) {
  return gate.type === 'confirm'
    ? `This needs a yes: let me go ahead and do this — ${gate.text.replace(/\.$/, '')}`
    : `Quick one — ${gate.text.replace(/\.$/, '')}?`;
}

// Mid-Mission Graceful Degradation (Product Polish, 2026-08-08 — founder:
// "if step 7 fails, steps 1-6 must remain complete. Resume. Never
// restart."). Real, verified gap: runGoalGraph()'s own resumeFrom-skip
// mechanism has ALWAYS correctly preserved completed goals (proven earlier
// this session, §25's Multi-Gate Queue work) — but neither startMission()'s
// no-gate branch nor advanceMission()'s final run EVER saved a session or
// offered a resume path for an outright FAILURE (only for a genuine
// confirm/clarify PAUSE). A mission that failed partway — e.g. one goal's
// capability needs cloud reasoning and the reasoning call is down — lost
// every already-completed goal, because the NEXT "continue" always called
// startMission() fresh, re-decomposing and re-running from zero. This adds
// exactly one more real outcome, `retryable`, reusing 100% of the existing
// save/resume machinery already proven for confirm/clarify gates — no new
// mechanism, no redesign of anything that already works.
function missionProgress(graph) {
  const total = graph.goals.length;
  const done = graph.goals.filter(g => g.status === 'done').length;
  return { done, total };
}

// Real finding from a live benchmark run (2026-08-08): "Create tomorrow's
// study schedule" retried 4 times, got the IDENTICAL failure every time,
// and ended STUCK — because that failure ("No matching action found for X
// within scheduling") is a real, PERMANENT capability-routing gap, not a
// transient cloud/reasoning outage. Retrying can never fix "no capability
// handles this text" — offering an endless "say continue" loop for it is
// worse UX than honestly reporting the real progress once. Distinguishes
// by the exact, structural decline signature `registerActionCapability`'s
// own execute() always uses for this case (agent/actionEngine.js) — a
// goal that failed for any OTHER reason (a thrown error, a verification
// mismatch, a real "couldn't reach my thinking" decline) still gets
// offered a real retry, since those genuinely can resolve differently
// next time.
const PERMANENT_GAP_RE = /No matching action found for|no capability (yet|for)|doesn'?t look like it'?s open/i;
function looksPermanentlyBlocked(results) {
  const failed = (results || []).filter(r => r?.ok === false && r.message);
  return failed.length > 0 && failed.every(r => PERMANENT_GAP_RE.test(r.message));
}

// Volatile-tolerant failure-identity check (2026-08-09, open item from the
// 2026-08-08 graceful-degradation pass): the byte-identical comparison below
// cannot recognize a genuinely deterministic failure whose text drifts in
// its VOLATILE slots between retries — a capability embedding a byte offset
// ("...at byte 4123"), a timestamp ("...at 14:32:05"), a duration
// ("...after 1.2s"), or a file-path position in its error message would
// produce a slightly different string every attempt and loop the full
// 4-attempt cap instead of being caught. Retrying can't fix "the same thing
// failed the same way again" whether or not a number in the wording moved.
//
// Deliberately conservative — two messages count as the SAME failure only
// when every non-volatile character is identical. Only these volatile
// classes are neutralized (never whole words, never structure):
//   1. digit runs (with optional decimal/sign) — timestamps, offsets,
//      durations, counts;
//   2. date stamps (2026-08-09T14:32:05Z / 2026-08-09 14:32);
//   3. surrounding whitespace.
// Words are NEVER dropped or reordered — a failure that differs by a real
// word ("couldn't open" vs "couldn't close", a different file name, a
// different app) stays distinct and stays retryable. No similarity metric,
// no threshold: either the skeleton is identical or it isn't.
export function failureSignature(text) {
  return String(text || '')
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[-+]\d{2}:?\d{2})?/g, '<date>')
    .replace(/\d+(?:\.\d+)?/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim();
}

async function finishRun(storageKey, sessionId, graph, graphOut, discovery) {
  if (!graphOut.ok && storageKey) {
    const progress = missionProgress(graph);
    const priorFailure = sessionId ? await loadLastFailure(storageKey, sessionId) : null;
    // Exempt the real cloud-unreachable sentinels: a genuine outage
    // legitimately produces the EXACT same decline text on back-to-back
    // checks (nothing about the situation "changes" between two failed
    // attempts a few seconds apart) — that repetition must NOT be read as
    // "this is a permanent, unfixable gap." Only a non-sentinel message
    // repeating identically is real evidence of a deterministic (not
    // transient) failure.
    const { RATE_LIMIT_MSG, BRAIN_ERROR_MSG } = await import('../core/ai.js');
    const isCloudSentinel = graphOut.message === RATE_LIMIT_MSG || graphOut.message === BRAIN_ERROR_MSG;
    const repeatedIdenticalFailure = !isCloudSentinel && !!(priorFailure && failureSignature(priorFailure.message) === failureSignature(graphOut.message));
    if (progress.done > 0 && !looksPermanentlyBlocked(graphOut.results) && !repeatedIdenticalFailure) {
      const sid = sessionId || newSessionId();
      await saveGoalSession(storageKey, sid, graph, graphOut.results);
      await saveLastFailure(storageKey, sid, graphOut.message);
      return { type: 'retryable', ok: false, message: graphOut.message, sessionId: sid, progress, discovery, graphOut };
    }
    if (progress.done > 0) {
      // Permanently blocked, but real progress still happened — report it
      // honestly ONCE, never invite a retry loop that can only ever repeat
      // the same real gap.
      const msg = `I got through ${progress.done} of ${progress.total} steps, but ran into something I genuinely can't do yet: ${graphOut.message}`;
      await recordMissionOutcome(storageKey, { mission: missionDescription(graph, discovery), outcome: msg, graph, sessionId });
      return { type: 'unhandled', ok: false, message: msg, progress, discovery, graphOut };
    }
  }
  // `graph` (not just `discovery.graph`) is returned explicitly here because
  // the resumed-mission call site (advanceMission/resumeMissionRetry below)
  // passes discovery: null — without this, a mission completed via resume
  // would have no way for a caller to read the final per-goal verified
  // status at all, silently breaking the evidence badge for every resumed
  // mission while working for a first-try one. graph.goals is the SAME
  // array runGoalGraph() just mutated in place, so this is the real,
  // authoritative post-run state either way.
  await recordMissionOutcome(storageKey, { mission: missionDescription(graph, discovery), outcome: graphOut.message, graph, sessionId });
  return { type: graphOut.ok ? 'complete' : 'unhandled', ok: graphOut.ok, message: graphOut.message, discovery, graph, graphOut };
}

// type: 'complete' | 'confirm' | 'clarify' | 'unhandled'
  //   complete  — ran the whole graph right now (queue was empty, or has just
  //               been fully drained), ok reflects real success/failure.
  //   confirm   — the NEXT gate in the queue needs a real yes; sessionId is
  //               saved and ready for resumeMissionConfirm.
  //   clarify   — the NEXT gate in the queue needs the user to supply
  //               information nothing else can guess; sessionId + goalIndex
  //               ready for resumeMissionClarify.
  //   unhandled — a genuine gap: unsatisfiable goal(s) that are NOT
  //               missing-information-shaped, needs real authentication, goal
  //               discovery itself failed (LLM unreachable), or no storageKey
  //               to save a pause against. Never silently claimed as anything
  //               better than what it honestly is.
  // onProgress: optional callback for SSE progress streaming
  //   { type: 'goal_start', goalId, goalText, index, total }
  //   { type: 'goal_complete', goalId, goalText, status, verified, attempts }
  //   { type: 'mission_complete', total, completed, failed, skipped }
export async function startMission(outcomeText, storageKey, onProgress = () => {}) {
  let discovery;
  try {
    discovery = await discoverGoalGraph(outcomeText);
  } catch (e) {
    console.error('[mission] discoverGoalGraph threw:', e);
    const msg = "I hit a snag trying to plan this one out — mind trying again in a moment?";
    await recordMissionOutcome(storageKey, { mission: outcomeText, outcome: msg, graph: null });
    return { type: 'unhandled', ok: false, message: msg, discovery: null };
  }
  if (!discovery.ok) {
    // Cloud reasoning was genuinely unreachable while trying to even PLAN
    // this outcome (not a real capability gap) — save the outcome text and
    // offer the same 'retryable' resume every mid-mission failure already
    // gets, instead of a dead end that makes the user retype everything.
    if (discovery.cloudUnreachable && storageKey) {
      const sid = newSessionId();
      await saveDiscoveryRetry(storageKey, sid, outcomeText);
      return { type: 'retryable', ok: false, message: discovery.message, sessionId: sid, progress: { done: 0, total: 0 }, discovery: null };
    }
    await recordMissionOutcome(storageKey, { mission: outcomeText, outcome: discovery.message, graph: null });
    return { type: 'unhandled', ok: false, message: discovery.message, discovery };
  }
  if (!discovery.fullySatisfiable) {
    await recordMissionOutcome(storageKey, { mission: outcomeText, outcome: discovery.message, graph: null });
    return { type: 'unhandled', ok: false, message: discovery.message, discovery }; // a real capability gap, not a pause
  }
  if (discovery.needsUserAuthentication) {
    const msg = 'This needs you to log in yourself first — Sammy will never enter credentials on your behalf.';
    await recordMissionOutcome(storageKey, { mission: outcomeText, outcome: msg, graph: null });
    return { type: 'unhandled', ok: false, message: msg, discovery };
  }

  const gates = buildGateQueue(discovery);
  if (!gates.length) {
    // Discard any stale cancellation left over from an earlier, already-
    // finished run for this same storageKey BEFORE this new run starts —
    // otherwise a "cancel" spoken with nothing active (or after a prior
    // mission already completed) would silently abort the very next,
    // completely unrelated mission on its first goal.
    _cancelledStorageKeys.delete(storageKey);
    // BUG-029 (overnight sprint, Workstream 2): a mission's whole multi-step
    // run holds the desktop-control lock, so a concurrently-arriving remote-
    // dispatched or scheduled-automation action can't land BETWEEN two of
    // this mission's own steps and change the foreground window under it.
    const graphOut = await withDesktopControlLock(() => runGoalGraph(discovery.graph, { storageKey, confirmed: true, onReplan: freshRecovery(), isCancelled: isCancelledFlag(storageKey), onProgress }));
    _cancelledStorageKeys.delete(storageKey);
    // Progress: mission complete
    const completed = discovery.graph.goals.filter(g => g.status === 'done').length;
    const failed = discovery.graph.goals.filter(g => g.status === 'failed').length;
    const skipped = discovery.graph.goals.filter(g => g.status === 'skipped').length;
    onProgress({ type: 'mission_complete', total: discovery.graph.goals.length, completed, failed, skipped });
    return finishRun(storageKey, null, discovery.graph, graphOut, discovery);
  }
  if (!storageKey) {
    return { type: 'unhandled', ok: false, message: 'No storageKey — a mission needing confirmation or clarification has nowhere to save its paused state.', discovery };
  }

  const sessionId = newSessionId();
  await saveGoalSession(storageKey, sessionId, discovery.graph, []);
  await saveGates(storageKey, sessionId, gates, {});
  const next = gates[0];
  return { type: next.type, ok: false, message: gatePrompt(next), sessionId, goalIndex: next.goalIndex, discovery };
}

// The single resume entry point both resumeMissionConfirm/resumeMissionClarify
// funnel into — pop the just-resolved gate off the queue, record a clarify
// answer if that's what it was, and either present the NEXT gate (mission
// still paused) or run the whole graph for real (queue drained). By the
// time the queue is empty, EVERY gate the graph needed has been resolved by
// its own real turn — no gate is ever skipped or collapsed into another.
// onProgress: optional callback for SSE progress streaming
async function advanceMission(storageKey, sessionId, answer, onProgress = () => {}) {
  const { gates, clarifyAnswers } = await loadGates(storageKey, sessionId);
  if (!gates.length) return { type: 'unhandled', ok: false, message: `No paused gate found for session "${sessionId}" — it may have already been resolved.` };
  const [resolved, ...remaining] = gates;
  const nextClarifyAnswers = resolved.type === 'clarify' ? { ...clarifyAnswers, [resolved.goalIndex]: answer } : clarifyAnswers;

  if (remaining.length) {
    await saveGates(storageKey, sessionId, remaining, nextClarifyAnswers);
    const next = remaining[0];
    return { type: next.type, ok: false, message: gatePrompt(next), sessionId, goalIndex: next.goalIndex };
  }

  const saved = await loadGoalSession(storageKey, sessionId);
  if (!saved) return { type: 'unhandled', ok: false, message: `No saved session "${sessionId}" found to resume.` };

  // Thread every collected answer into its dependents' text (same "let the
  // capability's own detector parse free text" approach every capability
  // already relies on) and mark each answered goal 'done' directly via
  // runGoalGraph's existing resumeFrom-skip mechanism — no new skip logic,
  // same trick agent/planningEngine.js's resumeGoalSessionWithAnswer used
  // for a single answer, just applied for as many answers as were collected.
  const resumeFrom = { ...(saved.results || {}) };
  for (const [idxStr, ans] of Object.entries(nextClarifyAnswers)) {
    const idx = Number(idxStr);
    const goal = saved.graph.goals[idx];
    if (!goal) continue;
    for (const g of saved.graph.goals) {
      if (g.id !== goal.id && (g.dependsOn || []).includes(goal.id)) g.text = `${g.text} (context: ${ans})`;
    }
    resumeFrom[goal.id] = { ok: true, message: `You specified: ${ans}`, info: ans, status: 'done', verified: false, attempts: 0 };
  }

  // Every confirmation-required goal in this graph went through its own
  // real gate above (buildGateQueue enumerated ALL of them, not just the
  // first) — reaching here means each one already got its own real "yes",
  // so applying confirmed:true globally for this final run is correct, not
  // a shortcut: there's no gated goal left that DIDN'T go through the queue.
  _cancelledStorageKeys.delete(storageKey); // discard any stale flag before this new run starts (see comment above)
  const graphOut = await withDesktopControlLock(() => runGoalGraph(saved.graph, { storageKey, confirmed: true, resumeFrom, onReplan: freshRecovery(), isCancelled: isCancelledFlag(storageKey), onProgress }));
  _cancelledStorageKeys.delete(storageKey);
  await saveGoalSession(storageKey, sessionId, saved.graph, graphOut.results);
  return finishRun(storageKey, sessionId, saved.graph, graphOut, null);
}

export async function resumeMissionConfirm(storageKey, sessionId) {
  return advanceMission(storageKey, sessionId, null);
}

// goalIndex kept in the signature for the existing server.js call site
// (it already has it from the pending task's own slots) — the QUEUE loaded
// from storage is the actual source of truth for which gate is being
// resolved, so a stale/mismatched goalIndex from an old pending task can't
// silently answer the wrong goal.
export async function resumeMissionClarify(storageKey, sessionId, goalIndex, answerText) {
  return advanceMission(storageKey, sessionId, answerText);
}

// Resumes a mission that genuinely FAILED partway (as opposed to paused for
// a confirm/clarify gate) — e.g. one goal's capability needed cloud
// reasoning that was unavailable. Reuses runGoalGraph's existing
// resumeFrom-skip mechanism exactly as advanceMission does: every goal
// already marked 'done' is skipped for real, never re-run, never
// re-decomposed. A goal that fails again (still no reasoning available)
// simply returns another 'retryable' with the SAME already-done goals
// still preserved — retrying never loses ground, even across many attempts.
export async function resumeMissionRetry(storageKey, sessionId, onProgress = () => {}) {
  // Discovery-time retry: nothing ran yet, so "resume" just means
  // "try planning this outcome again" — reuses startMission() as-is (it will
  // save a fresh discovery-retry entry again if cloud reasoning is still
  // down, or proceed normally — including straight into gates/execution —
  // the moment it's back, exactly like a real user re-sending their request
  // would, minus having to actually retype it).
  const pendingDiscovery = await loadDiscoveryRetry(storageKey, sessionId);
  if (pendingDiscovery) {
    await clearDiscoveryRetry(storageKey, sessionId);
    return startMission(pendingDiscovery.outcomeText, storageKey);
  }

  const saved = await loadGoalSession(storageKey, sessionId);
  if (!saved) return { type: 'unhandled', ok: false, message: `No saved session "${sessionId}" found to resume.` };
  _cancelledStorageKeys.delete(storageKey); // discard any stale flag before this new run starts (see comment above)
  const graphOut = await withDesktopControlLock(() => runGoalGraph(saved.graph, { storageKey, confirmed: true, resumeFrom: saved.results, onReplan: freshRecovery(), isCancelled: isCancelledFlag(storageKey), onProgress }));
  _cancelledStorageKeys.delete(storageKey);
  await saveGoalSession(storageKey, sessionId, saved.graph, graphOut.results);
  return finishRun(storageKey, sessionId, saved.graph, graphOut, null);
}
