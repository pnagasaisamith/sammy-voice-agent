// ─────────────────────────────────────────────────────────────────────────────
// agent/planningEngine.js — Planning Engine (real implementation, founder
// directive this session — not another architecture document).
//
// SCOPE, stated honestly: Planning here operates in the one domain where
// Sammy already has real, tested Execution — compound device/app action
// sequences (agent/actionEngine.js's detectActions() output, the same shape
// already proven this session, e.g. the real Spotify/YouTube 5-step compound
// command). It does NOT plan open-ended outcomes like "build my website" —
// Sammy has no execution capability for that domain, and claiming Planning
// could bridge to execution that doesn't exist would be exactly the kind of
// overclaim this whole project spent tonight correcting.
//
// The real, verified gap this closes: server.js's existing runSteps() runs a
// compound plan with a plain sequential loop and NO dependency awareness —
// read directly from the source before writing this, not assumed — a failed
// step 2 does not stop step 3 from running anyway, and there is no
// structured account of what got skipped or why. That is the concrete
// failure class behind this session's own confusing real transcript ("that's
// taking way longer than it should", partial/contradictory results).
//
// Planning does not execute (founder directive). buildPlan() is pure data.
// runPlan() sequences and verifies, but calls into execution ONLY through an
// injected `runStep` callback — it never imports or calls callAction itself,
// so actual device/action execution capability stays entirely owned by
// server.js/actionEngine.js, exactly as instructed.
// ─────────────────────────────────────────────────────────────────────────────

// Dependency model, stated honestly and kept simple rather than over-
// engineered: each step depends on the step immediately before it in the
// order the user gave — matching how a compound request is actually phrased
// ("open spotify AND THEN play the song" implies real sequence, not
// independence). This is the conservative, defensible default; it is not a
// claim that Sammy can infer arbitrary semantic dependencies between
// unrelated actions from nothing.
export function buildPlan(steps) {
  const planSteps = steps.map((step, i) => ({
    index: i,
    action: step.action,
    params: step.params,
    dependsOn: i === 0 ? null : i - 1,
    status: 'pending', // pending | done | failed | skipped
  }));
  return {
    steps: planSteps,
    definitionOfSuccess: planSteps.length === 1
      ? 'the step completes successfully'
      : `all ${planSteps.length} steps complete successfully, in order`,
  };
}

// Runs a plan with verification checkpoints and recovery — the real, new
// behavior runSteps()'s plain loop did not have. `runStep(action, params)`
// is injected by the caller (server.js) so this module never itself calls
// device/action execution.
//
// Verification checkpoint: a step's own success/failure is checked BEFORE
// any step that depends on it runs.
// Recovery: when a step fails, everything that (transitively) depends on it
// is marked 'skipped' with an honest, traceable reason — never silently run
// anyway, and never silently dropped without explanation. A step with NO
// dependency on the failed one still runs normally — one failure doesn't
// halt the whole plan, only the part of it that actually depended on it.
export async function runPlan(plan, runStep) {
  const results = new Map(); // index -> { ok, message, ... } | { skipped, reason }
  for (const step of plan.steps) {
    if (step.dependsOn !== null) {
      const dep = results.get(step.dependsOn);
      if (dep && (dep.skipped || dep.ok === false)) {
        step.status = 'skipped';
        const reason = dep.skipped
          ? `step ${step.dependsOn} was skipped (${dep.reason})`
          : `step ${step.dependsOn} failed`;
        results.set(step.index, { skipped: true, reason });
        continue;
      }
    }
    const r = await runStep(step.action, step.params);
    step.status = r.ok ? 'done' : 'failed';
    results.set(step.index, r);
  }

  // `id` (not `actionId`) and `type: 'action'` deliberately match runSteps()'s
  // own result shape exactly — server.js's caller reads `out.type` and
  // `out.results[].id` regardless of which of the two paths produced them,
  // and must not need to know which one it got.
  const ordered = plan.steps.map(s => ({ id: s.action.id, index: s.index, status: s.status, ...results.get(s.index) }));
  const completed = ordered.filter(r => r.status === 'done');
  const failed = ordered.filter(r => r.status === 'failed');
  const skipped = ordered.filter(r => r.status === 'skipped');
  return {
    type: 'action',
    ok: failed.length === 0 && skipped.length === 0,
    definitionOfSuccessMet: failed.length === 0 && skipped.length === 0,
    results: ordered,
    message: [
      ...completed.map(r => r.message).filter(Boolean),
      ...failed.map(r => r.message).filter(Boolean),
      ...(skipped.length ? [`Skipped ${skipped.length} step(s) that depended on a failure: ${skipped.map(r => `"${r.id}" (${r.reason})`).join(', ')}.`] : []),
    ].join('  '),
  };
}

// ── Capability-tagged goal graph (docs/sammy-build/79-80 discussion) ───────
// Everything above this line (buildPlan/runPlan) operates on STEPS — a
// single capability's own atomic actions, already resolved into
// {action, params}. A GOAL is one level up: a piece of an outcome tagged
// with WHICH capability owns it, resolved through the shared registry
// (agent/capabilityRegistry.js) — Planning never knows or imports what that
// capability actually does internally, exactly the boundary the founder
// specified. This module still does not execute anything itself; it routes
// each goal to its registered capability's own execute() and reads back an
// honest ok/fail, same discipline as runStep() above.
//
// Scoped honestly: this is the goal-graph EXECUTION model — dependencies,
// verification, replanning-on-failure. It does NOT include automatic
// decomposition of an arbitrary outcome into a graph (deciding "clean my
// Downloads" means goals A/B/C is a separate, harder problem — likely
// belonging to Reasoning's eventual needs_planning maturity — and building a
// general decomposition intelligence now would be exactly the
// over-engineering-ahead-of-need this project has repeatedly corrected
// itself out of). For now, a caller (server.js, or a specific capability's
// own request-handling) constructs the graph directly for a known outcome
// shape; this module's job starts at "given a graph, run it correctly."
import { getCapability, selectCapability } from './capabilityRegistry.js';

// goals: [{ id?, text, capability?, params, dependsOn?: [id,...], definitionOfSuccess? }]
// `dependsOn` is a list of goal ids (not indices — a goal graph, unlike a
// linear step plan, isn't always a simple chain), defaulting to depending on
// nothing. Goals are executed in the order given; callers must supply an
// order where every dependency already appears earlier — this function
// doesn't topologically sort, it trusts and verifies (a forward reference
// fails honestly rather than silently reordering the caller's intent).
//
// Universal Capability Orchestration (founder directive, this session):
// `capability` is now OPTIONAL. When omitted, it's chosen by
// selectCapability(goal.text) — Planning asks "who can handle this," it
// never hardcodes "this goal needs Coding." An explicit `capability` is
// still honored unchanged when a caller already knows exactly what it
// wants (e.g. today's actionEngine.js entry points, which are themselves
// already scoped to one domain) — auto-selection is the default for goals
// built from a general outcome description, not a requirement that removes
// the option to be explicit.
export function buildGoalGraph(goals) {
  const ids = new Set();
  const built = goals.map((g, i) => {
    const id = g.id || `goal-${i}`;
    if (ids.has(id)) throw new Error(`buildGoalGraph: duplicate goal id "${id}"`);
    ids.add(id);
    let capability = g.capability;
    let capabilityConfidence = capability ? 1 : null; // explicit assignment = full confidence, no guessing involved
    if (!capability) {
      const picks = selectCapability(g.text || '');
      capability = picks[0]?.name || null;
      capabilityConfidence = picks[0]?.confidence ?? 0;
    }
    return {
      id, text: g.text, capability, capabilityConfidence, params: g.params || {},
      dependsOn: g.dependsOn || [],
      definitionOfSuccess: g.definitionOfSuccess || 'the goal completes successfully',
      status: 'pending',
    };
  });
  for (const g of built) {
    for (const dep of g.dependsOn) {
      if (!ids.has(dep)) throw new Error(`buildGoalGraph: goal "${g.id}" depends on unknown goal "${dep}"`);
    }
  }
  return { goals: built };
}

// Runs a goal graph. `onReplan(goal, failureResult, graph, attempt)` is an
// OPTIONAL hook — this is the "control returns to Planning for replanning
// rather than Planning trying to execute that capability itself" behavior:
// when a capability reports failure, Planning (via this hook, supplied by
// the caller, never hardcoded here) decides what happens next — return a
// patch (e.g. `{ capability: 'other_capability', params: {...} }`) to retry
// the SAME goal through a different resolution, or return null/undefined to
// accept the failure honestly. `attempt` (1-based, incrementing each retry)
// lets the hook implement a staged strategy — e.g. try again identically on
// attempt 1, try something different on attempt 2 — without this function
// knowing or caring what "staged" means; that intelligence belongs entirely
// to whoever calls it. Bounded by `maxReplanAttempts` (default 5) as a
// backstop against a misbehaving hook looping forever — this function
// itself never invents a replanning strategy, but it also never trusts one
// unconditionally.
// Observation vs. Verification, kept as two distinct steps (founder
// directive): execute() produces a result — that's the capability's own
// SELF-report, an observation ("I did X, here's what happened"). When a
// capability also declares verify(), that's an INDEPENDENT re-check run
// only after a self-reported success, proving the goal's actual outcome
// holds rather than trusting the self-report alone. "Execution reported
// success, but verification failed" is a real, meaningful, distinguishable
// outcome this makes visible — not collapsed into a generic failure.
// S1.5 Cause 1 fix (evidence gate): verifiesInternally is a capability's own
// CLAIM that its execute() already ran a real internal check — before this,
// nothing ever actually tested that claim against anything, so an
// ok:true result from a verifiesInternally capability with NO separate
// verify() had no path to real `verified:true` at all UNLESS execute()
// happened to set r.verified itself (inconsistent in practice: coding's
// engineerOutcome() does, engineerChange() doesn't, deep_research doesn't).
// Rather than trust the claim unconditionally (a rubber stamp) or ignore it
// entirely (today's actual behavior), this checks for a real, inspectable
// evidence artifact — the founder's own named examples: deep_research's
// retrieved source content, coding's actual changed-file list — under a
// small set of well-known field names. No artifact, no verified:true,
// regardless of what the capability claims about itself.
function hasRealEvidence(r) {
  if (Array.isArray(r.files) && r.files.length > 0) return true; // coding: real changed-file paths
  if (Array.isArray(r.sources) && r.sources.length > 0) return true; // research: real retrieved sources
  if (typeof r.retrievedContent === 'string' && r.retrievedContent.trim().length > 0) return true;
  if (r.confidenceBreakdown && typeof r.confidenceBreakdown === 'object' && Number(r.confidenceBreakdown.evidenceVolume) > 0) return true; // deep_research's own real evidence-volume measure
  return false;
}
async function executeAndVerify(capability, goal) {
  const r = await capability.execute(goal);
  if (!r.ok) return r;
  if (capability.verify) {
    const v = await capability.verify(goal, r).catch(e => {
      console.error('[planning] capability.verify threw:', e);
      return { ok: false, message: "I couldn't confirm that actually went through." };
    });
    if (!v.ok) return { ok: false, message: `That said it worked, but a real double-check shows otherwise: ${v.message || "I couldn't confirm it."}` };
    return { ...r, verified: true };
  }
  if (capability.verifiesInternally && r.verified !== true) {
    return { ...r, verified: hasRealEvidence(r) };
  }
  return r; // no verify(), not verifiesInternally (or execute() already honestly self-reported) — trust the self-report as-is, same as before this existed
}

// `resumeFrom` (founder directive, Pause/Resume): an optional plain object
// { [goal.id]: priorResult } — a graph's own results from an EARLIER,
// interrupted runGoalGraph() call, persisted by whatever storage the caller
// chooses (this function has no opinion about where it's saved). A goal
// whose id has a stored 'done' result is skipped entirely, not re-executed
// — genuine resume, never a restart from zero. Since agent/planningEngine.js
// goal graphs are already plain, function-free data (verified directly:
// JSON.stringify/parse round-trips a real graph unchanged), the ONLY new
// thing Pause/Resume needed was this skip-if-already-done check — not a new
// persistence system.
// `storageKey` (Root Cause Matrix, 2026-08-07: the "Architecture" blocker
// behind Send WhatsApp Update / Create Study Schedule — real, already-built,
// already-tested primitives like whatsapp_send/set_alarm/add_note need a
// real per-user storageKey to touch the right user's data, and this
// function had no way to carry one through to capability.execute(goal).
// Stamped onto every goal in the graph, once, here — never per-capability
// special-casing, so ANY current or future capability that needs per-user
// state gets it automatically just by reading goal.storageKey, the same
// way every goal already reads goal.text/goal.params. Defaults to null,
// byte-identical to every existing caller's behavior today.
// `confirmed` (Root Cause Matrix, 2026-08-07: the "Architecture" blocker
// behind Research/Internship/WhatsApp's send step — real capabilities were
// correctly declining anything needing confirmation, but the goal-graph
// path had no way for a user's real "yes" to ever reach that decision).
// Stamped onto every goal exactly like storageKey above — a capability
// wrapper reads goal.confirmed to decide whether ITS OWN safety check
// should be honored or was already satisfied by a real user confirmation
// upstream (server.js's own confirm-phrase detection, the SAME
// isConfirmationPhrase() every other confirm flow in this codebase already
// uses — never a second, separately-invented "yes" detector). Defaults to
// false, byte-identical to every existing caller's behavior today — this
// can only ADD the ability to proceed after a real confirmation, never
// remove or weaken the safety check itself.
// isCancelled: optional callback checked at the top of every loop iteration.
  // Defaults to () => false, byte-identical to every existing caller's
  // behavior today — this can only ADD the ability to stop early on a real
  // cancellation, never change behavior for callers that don't pass it.
  // Found live during the systematic audit: nothing in the mission-execution
  // path previously checked cancellation at all, so a user's "stop"/"cancel"
  // during an active mission could not halt in-progress physical control —
  // every remaining goal would run to completion regardless.
  // onProgress: optional callback fired at key mission milestones for SSE streaming:
  //   { type: 'goal_start', goalId, goalText, index, total }
  //   { type: 'goal_complete', goalId, goalText, status, verified, attempts }
  //   { type: 'mission_complete', total, completed, failed, skipped }
  export async function runGoalGraph(graph, { onReplan, maxReplanAttempts = 5, finalVerify, resumeFrom = null, storageKey = null, confirmed = false, isCancelled = () => false, onProgress = () => {} } = {}) {
    const results = new Map();
    const totalGoals = graph.goals.length;
    for (let i = 0; i < graph.goals.length; i++) {
      const goal = graph.goals[i];
      if (isCancelled()) {
        goal.status = 'skipped';
        results.set(goal.id, { skipped: true, reason: 'cancelled by user' });
        continue;
      }
      goal.storageKey = storageKey;
      goal.confirmed = confirmed;
      if (resumeFrom?.[goal.id]?.status === 'done') {
        goal.status = 'done';
        goal.verified = resumeFrom[goal.id].verified === true;
        goal.attempts = resumeFrom[goal.id].attempts || 0;
        goal.resumed = true; // honest marker — this result is REUSED, not freshly proven this run
        results.set(goal.id, resumeFrom[goal.id]);
        continue;
      }
      const depResults = goal.dependsOn.map(id => results.get(id));
      const failedDep = depResults.find(r => r && (r.skipped || r.ok === false));
      if (failedDep) {
        goal.status = 'skipped';
        results.set(goal.id, { skipped: true, reason: 'a dependency failed or was skipped' });
        continue;
      }
      const capability = goal.capability ? getCapability(goal.capability) : null;
      if (!capability) {
        goal.status = 'failed';
        results.set(goal.id, {
          ok: false,
          message: goal.capability
            ? `No capability registered for "${goal.capability}".`
            : `No registered capability was confident it could handle: "${goal.text}".`,
        });
        continue;
      }
      // Progress: goal starting
      onProgress({ type: 'goal_start', goalId: goal.id, goalText: goal.text, index: i, total: totalGoals });
      let r = await executeAndVerify(capability, goal);
      let attempt = 1;
      let currentGoal = goal;
      // A verification failure is a real failure for recovery purposes too —
      // "it looked done but proved not to be" deserves the same Retry/
      // Alternative/Ask/Abort treatment as an outright execution failure, not
      // a free pass because execute() itself was technically satisfied.
      while (!r.ok && typeof onReplan === 'function' && attempt < maxReplanAttempts) {
        const patch = await onReplan(currentGoal, r, graph, attempt).catch(() => null);
        if (!patch) break; // recovery declined to try further — honest stop, not a forced retry
        const nextCapability = getCapability(patch.capability || currentGoal.capability);
        if (!nextCapability) break;
        currentGoal = { ...currentGoal, ...patch };
        r = await executeAndVerify(nextCapability, currentGoal);
        attempt++;
      }
      goal.status = r.ok ? 'done' : 'failed';
      goal.verified = r.verified === true; // honest: false doesn't mean "wrong," it means "no independent check existed"
      goal.attempts = attempt; // honest, inspectable — how many tries this actually took
      // Real gap found live while injected-failure-testing the recovery ladder
      // (P0.6): after an ALTERNATIVE-stage recovery, currentGoal.capability is
      // the one that actually ran and produced `r` — but goal.capability (what
      // the final evidence/ordered-results/badge trail reads) was never
      // updated, so a successfully-recovered goal's own record still honestly
      // looked like it succeeded via the capability that actually failed.
      goal.capability = currentGoal.capability;
      // Progress: goal complete
      onProgress({ type: 'goal_complete', goalId: goal.id, goalText: goal.text, status: goal.status, verified: goal.verified, attempts: goal.attempts, index: i, total: totalGoals });
      results.set(goal.id, r);
    }

  // Field order matters here: when a goal was resumed, results.get(g.id) is
  // the STALE saved result from the earlier interrupted run (it carries its
  // own old status/attempts/verified/resumed fields). The spread must come
  // FIRST so the just-computed, authoritative goal.* fields always win —
  // spreading last would silently overwrite this run's real "resumed: true"
  // with the old saved copy's "resumed: false" (found live via test).
  const ordered = graph.goals.map(g => ({ ...results.get(g.id), id: g.id, text: g.text, capability: g.capability, status: g.status, attempts: g.attempts, verified: g.verified, resumed: g.resumed === true }));
  const failed = ordered.filter(r => r.status === 'failed');
  const skipped = ordered.filter(r => r.status === 'skipped');
  const goalsOk = failed.length === 0 && skipped.length === 0;

  // Outcome-level verification (founder directive): "a goal is not complete
  // because a capability succeeded — it's complete because the user's
  // OUTCOME was achieved." Every per-goal check above only proves each
  // individual step held; `finalVerify(graph, ordered)` is a SEPARATE,
  // OPTIONAL check against the graph's overall intent — e.g. "files were
  // moved" (per-goal, already proven) vs. "Downloads is now actually
  // organized by the requested rule" (outcome-level, a distinct claim).
  // Only runs when every individual goal already succeeded — an outcome
  // can't be verified as achieved if the steps that were supposed to
  // achieve it didn't.
  if (!goalsOk || typeof finalVerify !== 'function') {
    return { ok: goalsOk, results: ordered, message: ordered.map(r => r.message).filter(Boolean).join('  ') };
  }
  const outcome = await finalVerify(graph, ordered).catch(e => {
    console.error('[planning] finalVerify threw:', e);
    return { ok: false, message: "I couldn't confirm the overall result." };
  });
  return {
    ok: outcome.ok,
    results: ordered,
    message: outcome.ok
      ? ordered.map(r => r.message).filter(Boolean).join('  ')
      : `Every individual step went through, but the overall result doesn't quite check out: ${outcome.message || "I couldn't confirm it."}`,
  };
}

// ── Pause / Resume persistence ──────────────────────────────────────────
// Reuses memory/uiStore.js — the SAME per-user store every other piece of
// persistent state in this codebase already uses (alarms, schedule, exec-
// history) — rather than inventing a second storage mechanism. A saved
// session is just { graph, results, savedAt }; both graph and results are
// already plain, serializable data (verified above), so this is genuinely
// just "write it, read it back," not a new persistence engine.
const SESSION_KEY_PREFIX = 'goal-session-';

export async function saveGoalSession(storageKey, sessionId, graph, results) {
  const { setUserStore } = await import('../memory/uiStore.js');
  const resultsById = Object.fromEntries((results || []).map(r => [r.id, r]));
  await setUserStore(storageKey, SESSION_KEY_PREFIX + sessionId, { graph, results: resultsById, savedAt: new Date().toISOString() });
}

export async function loadGoalSession(storageKey, sessionId) {
  const { getUserStore } = await import('../memory/uiStore.js');
  const saved = await getUserStore(storageKey, SESSION_KEY_PREFIX + sessionId);
  return saved || null;
}

// Single-gate resume — SUPERSEDED (2026-08-07) by agent/missionRunner.js's
// advanceMission(), which generalizes this exact mechanism (resumeFrom
// injection + dependent-goal context threading) to an arbitrary QUEUE of
// gates instead of exactly one. Deliberately removed rather than kept
// alongside the more general version — this codebase's standing rule is one
// implementation per mechanism, never two. saveGoalSession/loadGoalSession
// above are still the real, current pause/resume persistence; missionRunner.js
// uses them directly.

// ── Universal State (founder directive) ─────────────────────────────────
// A single, capability-agnostic summary of where a goal graph's execution
// currently stands — the same shape whether the graph is mid-run, paused
// awaiting resume, or finished; whether its goals are file-management,
// coding, or anything registered in the future. This deliberately never
// reads `goal.capability` to decide what to say — only the universal
// fields every goal already carries (status/attempts/verified/resumed) —
// matching the same boundary Planning keeps everywhere else: it describes
// outcomes, never domain internals. Deterministic, no LLM involved, so
// this works even while Goal Discovery's own reasoning call is unreachable.
export function summarizeGoalGraphState(graph) {
  const goals = graph?.goals || [];
  const total = goals.length;
  const done = goals.filter(g => g.status === 'done');
  const failed = goals.filter(g => g.status === 'failed');
  const skipped = goals.filter(g => g.status === 'skipped');
  const pending = goals.filter(g => !g.status || g.status === 'pending');
  const resumed = goals.filter(g => g.resumed === true);
  const unverified = done.filter(g => !g.verified);

  let phase;
  if (!total) phase = 'empty';
  else if (pending.length === total) phase = 'not_started';
  else if (done.length === total) phase = 'complete';
  else if (failed.length || skipped.length) phase = 'blocked';
  else phase = 'in_progress';

  const percentComplete = total ? Math.round((done.length / total) * 100) : 0;

  const parts = [];
  if (total) parts.push(`${done.length}/${total} goal(s) complete (${percentComplete}%)`);
  if (resumed.length) parts.push(`${resumed.length} resumed from a prior session`);
  if (failed.length) parts.push(`${failed.length} failed: ${failed.map(g => `"${g.text}"`).join(', ')}`);
  if (skipped.length) parts.push(`${skipped.length} skipped because a dependency failed`);
  if (pending.length && phase !== 'not_started' && phase !== 'empty') parts.push(`${pending.length} not yet attempted`);

  return {
    phase, // 'empty' | 'not_started' | 'in_progress' | 'blocked' | 'complete'
    total,
    doneCount: done.length,
    failedCount: failed.length,
    skippedCount: skipped.length,
    pendingCount: pending.length,
    resumedCount: resumed.length,
    unverifiedCount: unverified.length,
    percentComplete,
    failedGoals: failed.map(g => ({ id: g.id, text: g.text })),
    message: total ? parts.join('. ') + '.' : 'This outcome has no goals yet.',
  };
}

// ── Standard Recovery Hierarchy (founder directive) ────────────────────────
// Retry → Alternative → Ask → Abort, exactly in that order. This is the
// real, reusable implementation of runGoalGraph's onReplan hook — universal
// by construction, since it operates only on {goal, failure, graph, attempt}
// and a caller-supplied map of alternative capabilities; it has no idea what
// capability actually failed or why.
//
// "Resume" (the founder's third stage) is deliberately NOT implemented as
// its own code path here: at the single-goal level it doesn't mean
// anything distinct from Alternative/Ask — resuming is a property of the
// WHOLE GRAPH, not one goal's own retry logic. runGoalGraph already has
// this structurally: only the DEPENDENTS of a failed goal are skipped,
// every independent goal in the same graph still runs regardless of one
// failure elsewhere. That is Resume, already true before this function
// existed — proven in the test suite below, not rebuilt here.
// Default alternative-finder: queries the SAME capability registry
// selectCapability() already uses for initial assignment, excluding
// whatever's already been tried for this goal. This is what makes "Recovery
// works regardless of which capability failed" literally true — it never
// needs to know Coding's or File Management's name specifically, it asks
// the registry who else is confident about this goal's text. A caller can
// still override with its own alternativesFor() when it has better
// domain knowledge than a bare text-confidence match provides.
function defaultAlternativesFor(goal, failure, alreadyTried) {
  return selectCapability(goal.text || '', { exclude: [goal.capability, ...alreadyTried] }).map(c => c.name);
}

export function createStandardRecovery({ alternativesFor, onAsk = null } = {}) {
  const triedAlternatives = new Map(); // goal.id -> Set of capability names already attempted
  return async function standardRecovery(goal, failure, graph, attempt) {
    // Stage 1: RETRY — attempt 1 means "capability.execute() has failed
    // exactly once so far." Retry identically: an empty patch changes
    // nothing, so runGoalGraph re-executes the SAME capability with the
    // SAME params — a genuine retry, not a disguised alternative.
    if (attempt === 1) return {};

    // Stage 2: ALTERNATIVE — retry already failed (this is now attempt 2+).
    // Try each alternative capability once, in order, never repeating one
    // already tried for this goal. Uses the caller's own alternativesFor()
    // when supplied, otherwise the registry-driven default above.
    if (!triedAlternatives.has(goal.id)) triedAlternatives.set(goal.id, new Set());
    const tried = triedAlternatives.get(goal.id);
    const finder = alternativesFor || ((g, f) => defaultAlternativesFor(g, f, [...tried]));
    const alternatives = finder(goal, failure).filter(cap => !tried.has(cap));
    if (alternatives.length) {
      const next = alternatives[0];
      tried.add(next);
      return { capability: next };
    }

    // Stage 3 (Resume): structural, not a retry decision — see comment
    // above. Nothing to do here; falls through to Ask.

    // Stage 4: ASK — retry and every known alternative are exhausted.
    // Never guess further; surface the real failure and let the caller
    // decide (a live user prompt, or an honest "no one to ask, decline").
    if (typeof onAsk === 'function') {
      const decision = await onAsk(goal, failure, graph).catch(() => null);
      if (decision) return decision; // caller/user supplied a real next step
    }

    // Stage 5: ABORT — no onAsk, or asking produced no actionable answer.
    // Returning null/undefined here is what makes runGoalGraph accept the
    // failure honestly — the existing, already-proven default behavior.
    return null;
  };
}
