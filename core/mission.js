// ─────────────────────────────────────────────────────────────────────────────
// core/mission.js — THE DURABLE MISSION RECORD.
//
// Missions were per-request state: nothing survived a process restart, a device
// reconnect, or a browser crash. A long mission interrupted halfway simply
// vanished, and there was no record of what had already happened — so there was
// also no way to resume safely even in principle.
//
// This is a STATE RECORD, not an engine. That distinction is the whole design
// constraint: the canonical loop already exists (understand → plan → resolve →
// policy → execute → observe → verify → recover), and adding a second thing
// that drives execution would be exactly the duplicate-orchestrator problem
// this codebase spent a long time removing. Nothing here executes anything.
// The existing loop writes to it; the resume path reads from it.
//
// ── THE RULE THAT SHAPES EVERYTHING ─────────────────────────────────────────
//
// NEVER BLINDLY REPLAY AN IRREVERSIBLE STEP AFTER A RESTART.
//
// A mission that died mid-flight is genuinely ambiguous: a step recorded as
// STARTED may have completed on the machine while the record of its completion
// was lost. Re-running it is only safe when re-running is harmless. So every
// step carries its effect class, and resume is EVIDENCE-GATED:
//
//   • a repeatable step (informational, locally reversible) may be re-run
//   • an irreversible step is NEVER re-run automatically — it is either
//     confirmed complete by fresh observation, or the mission stops and asks
//
// "I don't know whether that already happened" resolves to ASK, never to
// "do it again and find out".
//
// ── STORAGE ─────────────────────────────────────────────────────────────────
//
// memory/uiStore.js, the same per-user atomic store every other durable piece
// of state uses — so missions inherit its local-file/cloud split, its
// per-account scoping, and its atomic-write behaviour rather than inventing a
// third persistence mechanism. Missions are user data and are scoped exactly
// like memory: one account can never see another's.
// ─────────────────────────────────────────────────────────────────────────────
import crypto from 'crypto';
import { getUserStore, setUserStore } from '../memory/uiStore.js';

const STORE_KEY = 'missions';
const MAX_MISSIONS = 200;           // rolling; oldest completed trimmed first
const STALE_AFTER_MS = 24 * 60 * 60_000;

// ── Lifecycle ───────────────────────────────────────────────────────────────
export const MISSION_STATUS = Object.freeze({
  CREATED: 'CREATED',
  UNDERSTANDING: 'UNDERSTANDING',
  PLANNING: 'PLANNING',
  WAITING_FOR_USER: 'WAITING_FOR_USER',
  AUTHORIZED: 'AUTHORIZED',
  EXECUTING: 'EXECUTING',
  OBSERVING: 'OBSERVING',
  VERIFYING: 'VERIFYING',
  RECOVERING: 'RECOVERING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  ABORTED: 'ABORTED',
  UNKNOWN: 'UNKNOWN',
});

// Statuses that mean the mission is finished and will never resume.
const TERMINAL = new Set([
  MISSION_STATUS.COMPLETED, MISSION_STATUS.FAILED,
  MISSION_STATUS.ABORTED, MISSION_STATUS.UNKNOWN,
]);

// Statuses that mean the mission was mid-flight when the process stopped.
const IN_FLIGHT = new Set([
  MISSION_STATUS.EXECUTING, MISSION_STATUS.OBSERVING,
  MISSION_STATUS.VERIFYING, MISSION_STATUS.RECOVERING,
]);

export function isTerminal(status) { return TERMINAL.has(status); }
export function isInFlight(status) { return IN_FLIGHT.has(status); }

// ── Creation ────────────────────────────────────────────────────────────────
/**
 * @param {string} storageKey  owner. Required — an unattributable mission
 *                             cannot be scoped, resumed, or audited.
 * @param {object} init        { goal, normalizedIntent, context, plan,
 *                               requiredCapabilities, environmentSnapshot }
 */
export async function createMission(storageKey, init = {}) {
  if (!storageKey) throw new Error('mission: storageKey is required');
  const now = new Date().toISOString();
  const mission = {
    missionId: init.missionId || `m-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
    accountId: storageKey,
    goal: String(init.goal || '').slice(0, 1000),
    normalizedIntent: init.normalizedIntent ?? null,
    context: init.context ?? null,
    plan: Array.isArray(init.plan) ? init.plan : [],
    currentStep: 0,
    completedSteps: [],
    failedSteps: [],
    observations: [],
    evidence: [],
    verification: 'unknown',
    recoveryHistory: [],
    pendingConfirmation: null,
    requiredCapabilities: Array.isArray(init.requiredCapabilities) ? init.requiredCapabilities : [],
    environmentSnapshot: init.environmentSnapshot ?? null,
    createdAt: now,
    updatedAt: now,
    status: MISSION_STATUS.CREATED,
  };
  await persist(storageKey, mission);
  return mission;
}

// ── Persistence ─────────────────────────────────────────────────────────────
async function loadAll(storageKey) {
  try { return (await getUserStore(storageKey, STORE_KEY)) || []; } catch { return []; }
}

async function persist(storageKey, mission) {
  const all = await loadAll(storageKey);
  const i = all.findIndex((m) => m.missionId === mission.missionId);
  if (i >= 0) all[i] = mission; else all.push(mission);
  // Trim COMPLETED work first — an in-flight mission is the one thing that must
  // never be evicted, because evicting it is exactly the data loss this module
  // exists to prevent.
  if (all.length > MAX_MISSIONS) {
    const keep = all.filter((m) => !isTerminal(m.status));
    const done = all.filter((m) => isTerminal(m.status)).slice(-(MAX_MISSIONS - keep.length));
    all.length = 0;
    all.push(...done, ...keep);
  }
  try { await setUserStore(storageKey, STORE_KEY, all); } catch { /* never fail the mission over its own bookkeeping */ }
  return mission;
}

export async function getMission(storageKey, missionId) {
  return (await loadAll(storageKey)).find((m) => m.missionId === missionId) || null;
}

export async function listMissions(storageKey, { status = null, limit = 20 } = {}) {
  const all = await loadAll(storageKey);
  const filtered = status ? all.filter((m) => m.status === status) : all;
  return filtered.slice(-limit).reverse();
}

/** Patch a mission. Every write stamps updatedAt so staleness is measurable. */
export async function updateMission(storageKey, missionId, patch = {}) {
  const m = await getMission(storageKey, missionId);
  if (!m) return null;
  Object.assign(m, patch, { updatedAt: new Date().toISOString() });
  return persist(storageKey, m);
}

export async function setStatus(storageKey, missionId, status) {
  if (!MISSION_STATUS[status]) throw new Error(`mission: unknown status ${status}`);
  return updateMission(storageKey, missionId, { status });
}

// ── Recording what actually happened ────────────────────────────────────────
/**
 * Record a step OUTCOME. `effect` is the action's effect class and it is the
 * field resume depends on — without it, a restarted mission cannot tell a
 * harmless step from an irreversible one and must refuse to resume at all.
 */
export async function recordStep(storageKey, missionId, {
  index, description, effect = null, ok, verification = 'unknown', evidence = null, message = '',
} = {}) {
  const m = await getMission(storageKey, missionId);
  if (!m) return null;
  const entry = {
    index: Number.isFinite(index) ? index : m.currentStep,
    description: String(description || '').slice(0, 300),
    effect,
    ok: !!ok,
    verification,
    evidence: evidence ? String(evidence).slice(0, 500) : null,
    message: String(message || '').slice(0, 500),
    at: new Date().toISOString(),
  };
  if (ok) m.completedSteps.push(entry); else m.failedSteps.push(entry);
  if (evidence) m.evidence.push({ step: entry.index, evidence: entry.evidence, at: entry.at });
  m.currentStep = entry.index + 1;
  m.updatedAt = entry.at;
  return persist(storageKey, m);
}

export async function recordObservation(storageKey, missionId, observation, source = 'unknown') {
  const m = await getMission(storageKey, missionId);
  if (!m) return null;
  m.observations.push({
    at: new Date().toISOString(), source,
    // Bounded: an observation is a record that something was seen, not a place
    // to store a whole page.
    observation: typeof observation === 'string' ? observation.slice(0, 1000) : observation,
  });
  if (m.observations.length > 50) m.observations.splice(0, m.observations.length - 50);
  m.updatedAt = new Date().toISOString();
  return persist(storageKey, m);
}

export async function recordRecovery(storageKey, missionId, { stage, from, to, ok, detail = '' } = {}) {
  const m = await getMission(storageKey, missionId);
  if (!m) return null;
  m.recoveryHistory.push({
    stage, from: from ?? null, to: to ?? null, ok: !!ok,
    detail: String(detail || '').slice(0, 300), at: new Date().toISOString(),
  });
  m.updatedAt = new Date().toISOString();
  return persist(storageKey, m);
}

/** Mission-level verification rollup, conservative in the same way as a run. */
export async function finishMission(storageKey, missionId, status) {
  const m = await getMission(storageKey, missionId);
  if (!m) return null;
  const steps = m.completedSteps;
  m.verification = m.failedSteps.length ? 'failed'
    : (steps.some((s) => s.verification !== 'verified') ? 'unknown' : 'verified');
  m.status = status || (m.failedSteps.length ? MISSION_STATUS.FAILED : MISSION_STATUS.COMPLETED);
  m.updatedAt = new Date().toISOString();
  return persist(storageKey, m);
}

// ── Resume ──────────────────────────────────────────────────────────────────
// Effect classes that are safe to re-run when a restart left their outcome
// ambiguous. Everything else is irreversible for resume purposes — including
// anything with NO recorded effect, because an unknown effect must fail closed.
const RESUMABLE_EFFECTS = new Set(['informational', 'local_reversible']);

/**
 * Decide what to do with a mission that was in flight when the process stopped.
 *
 * Returns one of:
 *   { action:'resume',  fromStep }   safe to continue from here
 *   { action:'ask',     question }   ambiguous, and the ambiguity is dangerous
 *   { action:'abandon', reason }     too stale or too broken to continue
 *
 * The ASK branch is the important one. A step recorded as started but not
 * completed may have finished on the machine while the record of it was lost.
 * When that step is irreversible, the only honest options are to confirm it
 * with fresh evidence or to ask — never to run it again to find out.
 */
export function planResume(mission, { now = Date.now() } = {}) {
  if (!mission) return { action: 'abandon', reason: 'no_mission' };
  if (isTerminal(mission.status)) return { action: 'abandon', reason: 'already_terminal' };

  const age = now - new Date(mission.updatedAt || mission.createdAt).getTime();
  if (age > STALE_AFTER_MS) {
    return { action: 'abandon', reason: 'stale', ageMs: age };
  }

  // Waiting on a person is not an interruption to recover from — it is the
  // mission's actual state, and it survives a restart unchanged.
  if (mission.status === MISSION_STATUS.WAITING_FOR_USER) {
    return { action: 'ask', question: mission.pendingConfirmation?.summary || 'You had something pending — still want me to go ahead?', fromStep: mission.currentStep };
  }

  const nextIndex = mission.currentStep;
  const nextStep = mission.plan?.[nextIndex] || null;
  if (!nextStep) {
    // Nothing left to do, but the mission never recorded a terminal status —
    // it died between its last step and its own completion. Report UNKNOWN
    // rather than declaring success it never actually recorded.
    return { action: 'abandon', reason: 'no_remaining_steps', verification: 'unknown' };
  }

  // The genuinely ambiguous case: the process stopped WHILE a step was in
  // flight, so the step at currentStep may or may not have run.
  const wasMidStep = isInFlight(mission.status);
  if (wasMidStep) {
    const effect = nextStep.effect || null;
    if (!effect || !RESUMABLE_EFFECTS.has(effect)) {
      return {
        action: 'ask',
        reason: effect ? 'irreversible_step_ambiguous' : 'unknown_effect_fails_closed',
        fromStep: nextIndex,
        question: `I was part-way through "${nextStep.description || 'a step'}" when I stopped, and I can't tell whether it went through. Do you want me to try it again?`,
      };
    }
  }

  return { action: 'resume', fromStep: nextIndex, remaining: (mission.plan?.length || 0) - nextIndex };
}

/** In-flight missions for this user, newest first. Powers resume-on-boot. */
export async function findResumable(storageKey) {
  const all = await loadAll(storageKey);
  return all.filter((m) => !isTerminal(m.status)).reverse();
}

// Which users have already been told about their interrupted work, so the
// notice is a reminder and not a nag. Per process, which is the right scope:
// the case this exists for is "Sammy restarted", and a restart clears it.
const _notified = new Set();

/** Tests: forget who has been told. */
export function _resetResumeNotices() { _notified.clear(); }

/**
 * Anything interrupted that this user has not yet been told about.
 *
 * ── WHY THIS EXISTS ────────────────────────────────────────────────────────
 * Missions were recorded durably, and planResume() decided correctly what to
 * do about each one, and /api/missions/resumable served it — to nobody. Nothing
 * in the product called that endpoint. So after a restart a user got no sign
 * that anything had been interrupted, and the entire durability layer, which is
 * correct and well tested, changed nothing that anyone could see.
 *
 * ── WHY IT NEVER RESUMES BY ITSELF ─────────────────────────────────────────
 * A mission stops mid-step precisely when nobody can say whether the step went
 * through. Continuing on that basis is how a recovery path repeats a side
 * effect nobody asked for twice. So this produces a SENTENCE, never an action:
 * Sammy mentions what was interrupted and waits to be told.
 *
 * planResume() already separates the cases — 'abandon' is not worth mentioning
 * at all, and 'ask' carries the question it needs answered.
 *
 * @returns {Promise<string>} a line for the reasoner, or '' when there is none
 */
export async function pendingResumeNotice(storageKey) {
  if (!storageKey || _notified.has(storageKey)) return '';
  let missions = [];
  try { missions = await findResumable(storageKey); }
  catch { return ''; }                       // never cost a turn over bookkeeping

  const worth = missions
    .map((m) => ({ m, plan: planResume(m) }))
    .filter(({ plan }) => plan.action === 'resume' || plan.action === 'ask');

  _notified.add(storageKey);                 // told once, even if there was nothing
  if (!worth.length) return '';

  // One at a time. A list of interrupted tasks is a status report; the useful
  // thing is the most recent one, which is what they were actually doing.
  const { m, plan } = worth[0];
  const goal = String(m.goal || 'something').slice(0, 120);
  const more = worth.length > 1 ? ` (${worth.length - 1} other unfinished task${worth.length > 2 ? 's' : ''} too)` : '';

  if (plan.action === 'ask') {
    return `\nBEFORE ANYTHING ELSE: you were interrupted part-way through "${goal}"${more}. `
      + `Ask them this, in your own words, and do NOT act on it until they answer: "${plan.question}"`;
  }
  return `\nBEFORE ANYTHING ELSE: you were interrupted part-way through "${goal}"${more}, `
    + `with ${plan.remaining} step(s) left. Mention it and ask whether to carry on. Do NOT resume it unless they say so.`;
}

/** Test/ops helper: remove every mission for a user. */
export async function clearMissions(storageKey) {
  try { await setUserStore(storageKey, STORE_KEY, []); } catch { /* best effort */ }
}
