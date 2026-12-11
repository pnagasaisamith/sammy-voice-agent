// ─────────────────────────────────────────────────────────────────────────────
// core/executionEngine.js — Universal Execution Engine (Founder Vision rebuild,
// 2026-07-17). Understand → Plan → Execute → Observe → Verify → Repair →
// Repeat — ONE loop for any multi-step goal (coding, research, automation,
// desktop control), not a separate engine per capability. This generalizes
// the exact plan→write→run→verify→repair pattern core/codingEngine.js already
// proved out; codingEngine.js's own primitives (planCodingTask/runShellCommand/
// planFix) are untouched — runCodingTask becomes ONE capability this engine
// can dispatch a "code:" step to, not a parallel architecture.
//
// Reuses, does not duplicate:
//   - core/reason.js's understand() for planning (already general — same
//     plan[] shape as every existing caller) and recover() for repair (already
//     returns an alternative plan or an honest give_up, exactly the
//     "diagnose failure, insert a fix" mechanism this engine needs).
//   - agent/visionLoop.js's runVisionGoal, live/research.js's research(),
//     connectors/dispatch.js's executeConnectorAction, core/codingEngine.js's
//     runCodingTask, agent/actionEngine.js's detectActions/runAction/isSafe —
//     one dispatcher per step TYPE, no reimplementation of any of them.
//
// Risk B (state pollution — Founder review, 2026-07-17): every call gets its
// own sessionId, and ALL working state (plan/cursor/history) lives in a
// LOCAL object scoped to this one call, never module-level. Two goals run
// concurrently (e.g. a user interrupts an in-flight research goal with an
// unrelated "fix this python error") can never see or mutate each other's
// state — there is no shared mutable state for them to collide on.
// ─────────────────────────────────────────────────────────────────────────────
import crypto from 'crypto';
import { understand, recover } from './reason.js';
import { runVisionGoal } from '../agent/visionLoop.js';
import { executeConnectorAction } from '../connectors/dispatch.js';
import { research } from '../live/research.js';
import { runCodingTask } from './codingEngine.js';
import { detectActions, runAction, isSafe, describeAction, vkTap, vkRepeat } from '../agent/actionEngine.js';
import { hasPermission } from './personalization.js';
import { readLiveWorldContext } from './liveWorldContext.js';
import { groqComplete, parseJsonReply } from './providerCall.js';
import { readAudioState } from './audioState.js';

// Bounded, same discipline as codingEngine.js's MAX_DEBUG_ROUNDS — a runaway
// repair loop must never grow the plan indefinitely.
const MAX_REPAIR_INSERTIONS = 3;

// Same id shape as automation/orchestrator.js's job ids (crypto.randomBytes,
// hex) — not for correctness, just consistency with the rest of the codebase.
function newSessionId() {
  return crypto.randomBytes(6).toString('hex');
}

function slugForProject(text) {
  return String(text || 'untitled').trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'untitled';
}

// ── Conditional branching after a worldcontext: step (Founder directive,
// 2026-07-18) — "check X, and IF it's true, do Y" needs a real decision
// between the fact and the action, not blind sequential execution. This is
// a bounded, cheap Fast Worker (Groq) gate — never deep reasoning, never a
// second full plan. Defaults to continue:true on ANY failure (no key,
// network error, malformed response): silently blocking a goal the user
// asked for because this small check was unavailable would be worse than
// occasionally running a step that didn't strictly need to.
const CONDITION_SYSTEM = `You are deciding whether a multi-step goal should CONTINUE after a real-world fact was just checked mid-plan. Output STRICT JSON: {"continue": true|false, "reason": "<one short sentence>"}
Only say continue:false when the goal was explicitly CONDITIONAL on this fact (an "if X, then Y" shape) AND the fact does NOT support proceeding. If the world-check was purely informational (no real if/then gate in the goal), continue:true.`;

// Through the gateway as of 2026-08-23 -- same reason as the vision workers:
// `if (!res.ok) continue` spent up to five keys on a 413 that no key could
// serve, and on a retired model it did so on every call, forever.
//
// The fail-OPEN default is deliberate and unchanged: this gate exists to stop
// a plan only when the goal was explicitly conditional, so a check that cannot
// run must not silently block work the user asked for. That decision is stated
// in the comment above CONDITION_SYSTEM and is preserved exactly.
async function shouldContinueAfterWorldContext(goal, factMessage, remainingStepsSummary) {
  const r = await groqComplete({
    messages: [
      { role: 'system', content: CONDITION_SYSTEM },
      { role: 'user', content: `GOAL: ${goal}\nFACT JUST FOUND: ${factMessage}\nREMAINING PLANNED STEPS: ${remainingStepsSummary}\n\nShould the plan continue?` },
    ],
    models: ['openai/gpt-oss-20b'],   // Fast Worker — a cheap, bounded yes/no gate, not deep reasoning
    maxTokens: 150, temperature: 0, json: true,
    tag: 'condition-gate', timeoutMs: 15000, maxKeysPerModel: 5,
  });
  if (!r.ok) return { continue: true, reason: 'condition check unavailable — proceeding by default' };
  const parsed = parseJsonReply(r.content);
  if (!parsed) return { continue: true, reason: 'condition check unreadable — proceeding by default' };
  return { continue: parsed.continue !== false, reason: String(parsed.reason || '').slice(0, 200) };
}

// ── Scoped revert-on-failure safety net (GOD-MODE DESKTOP CONTROLS, founder
// directive, 2026-07-18) — ONLY for volume/mute steps, the one case where
// there's both a real way to capture exact prior state (core/audioState.js's
// COM read) and a real way to restore it precisely (the same vkTap/vkRepeat
// primitives mute/volume_set/volume_dir already use). Deliberately NOT a
// generic "revert any write action" mechanism: most act-tier steps (open an
// app, draft a message, close a window) have no meaningful "previous state"
// to capture, and a half-working universal revert would be worse than an
// honest, narrow one. This explicitly does NOT cover kill_process — a killed
// process can't be truly undone (relaunching it recovers neither its exact
// state nor unsaved work), so no revert is attempted or implied there.
const AUDIO_REVERT_RE = /\b(mute|unmute|silence|volume|sound|louder|quieter)\b/i;

async function restoreAudioState(before) {
  if (!before) return;
  const after = await readAudioState();
  if (!after) return; // no reliable current reading → nothing safe to compare against, do nothing
  if (before.muted !== after.muted) await vkTap([0xAD]); // VK_VOLUME_MUTE — toggle back
  if (Math.abs(before.volume - after.volume) >= 3) {
    await vkRepeat(0xAE, 50);                             // VK_VOLUME_DOWN → floor
    await vkRepeat(0xAF, Math.round(before.volume / 2));  // VK_VOLUME_UP → prior level (same ~2%/step math as volume_set)
  }
}

// ── One dispatcher per step TYPE, matching the same command-prefix grammar
// core/reason.js's CAPABILITIES prompt already documents and server.js's own
// dispatch already recognizes (vision:/connector:/research:/code:) — this is
// a NEW, self-contained caller of those same prefixes, not a rewrite of
// server.js's live request-handling path. A caller with real session state
// (confirm grants, live SSE progress) passes its OWN executor via
// opts.executor instead (see runUniversalGoal below) — that's the injection
// point Section 5's shadow-mode wiring uses to route through server.js's
// hardened runSteps() without this module needing to know it exists.
export async function defaultExecuteStep(command, storageKey, opts = {}) {
  const cmd = String(command || '').trim();
  if (!cmd) return { ok: false, message: 'Empty step — nothing to do.' };

  if (/^worldcontext:/i.test(cmd)) {
    // readLiveWorldContext (Founder directive, 2026-07-18) — the bridge
    // between live-world facts (weather/sports/current events) and the
    // execution loop. See core/liveWorldContext.js for why this exists:
    // core/reason.js deliberately keeps these OUT of plan[] for a standalone
    // question (mode:'respond' already has this data) — this step type is
    // for the COMPOUND case, where a live fact gates a desktop action.
    const query = cmd.replace(/^worldcontext:\s*/i, '').trim();
    const r = await readLiveWorldContext(query, storageKey);
    return { ok: !!r.ok, message: r.message, raw: r };
  }

  if (/^vision:/i.test(cmd)) {
    // Onboarding permission gate (Founder Vision rebuild, 2026-07-17): a user
    // who explicitly declined "Screen Recording" during setup must have that
    // respected here, at the one dispatcher every vision: step in this new
    // engine passes through — not just displayed as a UI toggle with no
    // teeth. Defaults to allowed (see hasPermission's own comment) so this
    // never silently breaks vision for existing users who never saw the
    // permissions screen.
    if (!(await hasPermission(storageKey, 'screen_recording'))) {
      return { ok: false, message: "Screen access was turned off during setup, so I can't look at your screen for this — you can re-enable it in settings." };
    }
    const goal = cmd.replace(/^vision:\s*/i, '').trim();
    // SECURITY FIX (2026-07-28 audit): storageKey is now forwarded so
    // runVisionGoal's own pending-confirmation gate (agent/visionLoop.js) can
    // actually see it — this dispatcher had no gate of its own, and without
    // storageKey the gate is a silent no-op for this caller. See
    // visionLoop.js's runVisionGoal for the full reasoning; this one-line
    // change is what makes that gate reachable from here.
    const r = await runVisionGoal(goal, { onStep: opts.onProgress, storageKey });
    return { ok: !!r.ok, message: r.message, raw: r };
  }

  const connectorMatch = cmd.match(/^connector:(\S+)\s+(.*)$/i);
  if (connectorMatch) {
    const r = await executeConnectorAction(connectorMatch[1], connectorMatch[2], storageKey, opts.confirm === true);
    return { ok: !!r.ok, message: r.message, raw: r };
  }

  if (/^research:/i.test(cmd)) {
    const q = cmd.replace(/^research:\s*/i, '').trim();
    const r = await research(q, { onProgress: opts.onProgress });
    return { ok: !!r.ok, message: r.answer, raw: r };
  }

  if (/^code:/i.test(cmd)) {
    const request = cmd.replace(/^code:\s*/i, '').trim();
    const projectName = opts.projectName || slugForProject(request);
    const r = await runCodingTask(projectName, request, { onProgress: opts.onProgress, confirmDestructive: opts.confirmDestructive });
    return { ok: !!r.ok, message: r.message, raw: r };
  }

  // Default: a plain device command, via the same detectActions()/runAction()
  // primitives every other real action in this codebase dispatches through.
  // Mirrors server.js's runSteps() safety gate (unsafe actions refuse without
  // explicit confirmation) WITHOUT depending on server.js's own grants/session
  // state — same "opts.confirmDestructive callback" shape codingEngine.js
  // already uses, so a caller that has real grant state (server.js, once
  // wired in Section 5) supplies opts.confirmUnsafe / its own executor
  // instead of this default ever needing to know grants exist.
  let steps = [];
  try { steps = detectActions(cmd); } catch { steps = []; }
  if (!steps.length) return { ok: false, message: `I couldn't turn "${cmd}" into a real action.` };

  // ── ONE AUTHORIZATION DECISION, NOT A MIRROR OF ONE ──────────────────────
  // This used to gate on isSafe(action) plus opts.confirmUnsafe, described in
  // the comment above as "mirrors server.js's runSteps() safety gate". A mirror
  // is the problem. server.js's real gate is core/policyEngine.js, which also
  // refuses permanently-forbidden effect classes outright, escalates when the
  // turn has seen injection signals, checks standing grants, and refuses an
  // action with no attributable actor. None of that was here.
  //
  // Nothing reached this path with a device action today: the two live callers
  // are shadowTest (informational effects only) and entityResolver (a vision
  // read). But runUniversalGoal() is written to be wired in, and the day it is,
  // a second execution loop with weaker authorization becomes reachable —
  // silently, because it would still look gated. Sharing the decision removes
  // the possibility rather than documenting it.
  //
  // policyEngine imports only risk.js and capabilities.js, so this creates no
  // cycle back to the HTTP server.
  const { decide: policyDecide, DECISION } = await import('./policyEngine.js');
  const actor = { storageKey, authMode: storageKey ? 'local-only' : null };

  const verdicts = steps.map(({ action, params }) => ({
    action, params,
    verdict: policyDecide({
      actor, action, params,
      context: {
        hostedMode: false,
        // A caller that has already collected a real yes says so; nothing here
        // may manufacture one on the user's behalf.
        confirmed: opts.confirmUnsafe === true || opts.confirm === true,
        hasStandingGrant: false,
        deviceLinked: false,
      },
    }),
  }));

  const denied = verdicts.find((v) => v.verdict.decision === DECISION.DENY);
  if (denied) {
    return { ok: false, denied: true, reason: denied.verdict.reason, message: denied.verdict.explain };
  }
  const needsYes = verdicts.filter((v) => v.verdict.decision === DECISION.CONFIRM);
  if (needsYes.length) {
    return {
      ok: false, needsConfirm: true,
      message: `This needs a yes: ${needsYes.map((v) => describeAction(v.action, v.params)).join(' → ')}`,
    };
  }
  const elsewhere = verdicts.find((v) => v.verdict.decision === DECISION.DISPATCH);
  if (elsewhere) {
    // Not runnable here. Saying so is the honest answer; running it locally
    // would be running it on the wrong machine.
    return { ok: false, dispatch: true, reason: elsewhere.verdict.reason, message: elsewhere.verdict.explain };
  }

  const results = [];
  for (const { action, params } of steps) {
    const r = await runAction(action, params, storageKey);
    results.push({ id: action.id, ok: r.ok, message: r.message });
  }
  return { ok: results.every((r) => r.ok), message: results.map((r) => r.message).join('  '), raw: results };
}

// The ONE universal loop. opts:
//   onProgress(line)     — live status callback, same shape as codingEngine.js/
//                           runVisionGoal's onProgress/onStep.
//   executor(cmd, storageKey, opts) — overrides defaultExecuteStep; this is
//                           the injection point a real session-aware caller
//                           (confirm grants, SSE streaming) uses.
//   context               — passed straight through to understand() (recentTurns,
//                           hints, worldState, connectorCapabilities, recentEntities).
//   repairOnFailure        — default true; false disables the recover() attempt
//                           entirely (useful for a shadow-mode dry run that must
//                           never take a second real action).
//   confirmUnsafe/confirm/confirmDestructive/projectName — forwarded to defaultExecuteStep.
export async function runUniversalGoal(storageKey, userIntent, opts = {}) {
  const sessionId = newSessionId();
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const executor = typeof opts.executor === 'function' ? opts.executor : defaultExecuteStep;

  const decision = await understand(userIntent, opts.context || {});
  if (!decision || decision.mode !== 'act' || !Array.isArray(decision.plan) || !decision.plan.length) {
    return { ok: false, sessionId, error: 'no_actionable_plan', message: decision?.clarify || "I couldn't turn that into a real plan.", decision };
  }

  // Fast-path latency gate: a genuine single-step goal dispatches immediately,
  // paying none of the multi-step loop's bookkeeping. It still gets ONE
  // repair attempt on failure (a fixable single-step miss shouldn't be
  // abandoned just because it took the fast path) — never the full bounded
  // loop below, which is reserved for genuinely multi-step goals.
  if (decision.plan.length === 1) {
    const step = decision.plan[0];
    onProgress(`▶️ ${step.why || step.command}`);
    const revertible = AUDIO_REVERT_RE.test(step.command);
    const preAudio = revertible ? await readAudioState() : null;
    const result = await executor(step.command, storageKey, opts);
    if (result?.ok) return { ok: true, sessionId, message: result.message, history: [{ command: step.command, result }] };
    if (revertible) await restoreAudioState(preAudio);
    if (opts.repairOnFailure === false) {
      return { ok: false, sessionId, message: result?.message || 'That failed.', history: [{ command: step.command, result }] };
    }
    const fix = await recover({
      goal: decision.goal || userIntent,
      failedCommand: step.command,
      failure: result?.message || 'unknown failure',
      recentTurns: opts.context?.recentTurns || [],
    });
    if (!fix || fix.approach === 'give_up' || !fix.plan?.length) {
      return { ok: false, sessionId, message: result?.message || 'That failed and no alternative was found.', history: [{ command: step.command, result }] };
    }
    onProgress(`🔧 Trying an alternative: ${fix.plan[0].why || fix.plan[0].command}`);
    const retryResult = await executor(fix.plan[0].command, storageKey, opts);
    return {
      ok: !!retryResult?.ok, sessionId,
      message: retryResult?.message || result?.message,
      history: [{ command: step.command, result }, { command: fix.plan[0].command, result: retryResult, repaired: true }],
    };
  }

  // Multi-step goal: cyclic state loop. `state` is LOCAL to this call (Risk B)
  // — never assigned to a module-level variable, so nothing outside this
  // function's own stack frame can observe or mutate it.
  const state = { sessionId, plan: decision.plan.slice(), cursor: 0, history: [], repairInsertions: 0 };
  while (state.cursor < state.plan.length) {
    const step = state.plan[state.cursor];
    onProgress(`▶️ (${state.cursor + 1}/${state.plan.length}) ${step.why || step.command}`);
    const revertible = AUDIO_REVERT_RE.test(step.command);
    const preAudio = revertible ? await readAudioState() : null;
    const result = await executor(step.command, storageKey, opts);
    const verified = !!result?.ok; // the executor's own real outcome — never assumed
    if (!verified && revertible) await restoreAudioState(preAudio);
    state.history.push({ command: step.command, result, verified });

    // Conditional branching (Founder directive, 2026-07-18): a worldcontext:
    // step's real fact may GATE the rest of the plan ("check if X, and IF
    // true, do Y"). Only checked when there's a real fact AND real steps
    // still queued — a cheap Fast Worker gate, not deep reasoning, and it
    // defaults to continuing on any failure (see shouldContinueAfterWorldContext).
    if (verified && /^worldcontext:/i.test(step.command) && state.cursor + 1 < state.plan.length) {
      const remaining = state.plan.slice(state.cursor + 1).map((s) => s.command).join(' → ');
      const gate = await shouldContinueAfterWorldContext(decision.goal || userIntent, result.message, remaining);
      if (!gate.continue) {
        onProgress(`⏹️ Stopping here: ${gate.reason || "the condition wasn't met"}`);
        state.history.push({ command: '(remaining steps skipped)', result: { ok: true, message: gate.reason || "Condition not met — nothing further to do." }, verified: true, skipped: true });
        state.plan = state.plan.slice(0, state.cursor + 1); // truncate — nothing left for the loop to walk
      }
    }

    if (!verified && opts.repairOnFailure !== false && state.repairInsertions < MAX_REPAIR_INSERTIONS) {
      const fix = await recover({
        goal: decision.goal || userIntent,
        failedCommand: step.command,
        failure: result?.message || 'unknown failure',
        recentTurns: opts.context?.recentTurns || [],
      });
      if (fix && fix.approach !== 'give_up' && fix.plan?.length) {
        onProgress(`🔧 Repairing: ${fix.plan[0].why || 'trying an alternative approach'}`);
        // Repair-in-place: insert the alternative steps right after the
        // failed one, then keep walking the SAME cursor forward — the failed
        // step itself is not retried verbatim (recover() already returned an
        // alternative approach, not a blind repeat of what just failed).
        state.plan.splice(state.cursor + 1, 0, ...fix.plan);
        state.repairInsertions++;
      }
    }
    state.cursor++;
  }

  const allOk = state.history.length > 0 && state.history.every((h) => h.verified);
  const summary = state.history.map((h) => h.result?.message).filter(Boolean).join('  ');
  return {
    ok: allOk, sessionId,
    message: summary || (allOk ? 'Done.' : 'Some steps failed.'),
    history: state.history,
  };
}
