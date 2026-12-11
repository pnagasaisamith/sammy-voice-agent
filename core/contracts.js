// ─────────────────────────────────────────────────────────────────────────────
// core/contracts.js — THE CANONICAL CONTRACTS (Reconstruction Phase 1)
//
// ── WHY THIS FILE WAS REWRITTEN RATHER THAN EXTENDED ────────────────────────
//
// The previous version of this file was 234 lines of JSDoc typedefs describing
// exactly the right shapes — PlanStep, VerificationResult, CapabilityContract —
// and it was imported by NOTHING. A type that cannot be checked is a comment,
// and a comment cannot stop a defect. It also declared a `latencyMs` field that
// nothing in the repository produced until Phase 0 built the latency layer.
//
// So the typedefs survive (they were good), and everything below them is now
// EXECUTABLE: frozen vocabularies, validators, and one grading function that
// the rest of the reconstruction can be wired to.
//
// ── THE DEFECT THESE CONTRACTS EXIST TO MAKE IMPOSSIBLE ─────────────────────
//
// Measured against a live server, Phase 0 (.audit/trace-live.mjs):
//
//   "open arxiv"        -> open_app   -> ok:false, verification:'failed',
//                                        evidence 'process-missing:arxiv'   HONEST
//   "open hacker news"  -> tech_news  -> ok:true,  headlines returned        FALSE SUCCESS
//
// The user asked for something to be OPENED. Sammy READ something instead, over
// an HTTP API, and let the API returning 200 stand in for the goal. Nothing in
// the system connected "what outcome was requested" to "what this evidence can
// actually speak to", so an informational success satisfied a presentational
// request.
//
// That is not a Hacker News bug and must never be fixed as one. The general
// rule, and the whole point of this module:
//
//     A capability may claim VERIFIED for a goal only when its evidence is of
//     a KIND that can bear on the outcome the goal actually requested.
//
// ── THE FOREGROUND DISTINCTION IS A THIRD STATE, NOT A SECOND ───────────────
//
// The directive is explicit that a background process is not the user seeing
// something, and lists the ladder: PROCESS EXISTS / WINDOW EXISTS / WINDOW
// VISIBLE / WINDOW FOREGROUND / TARGET PRESENT / TARGET STATE VERIFIED.
//
// So evidence relates to an outcome in three ways, not two:
//   SUFFICIENT               — this evidence settles it            -> VERIFIED
//   NECESSARY_NOT_SUFFICIENT — consistent, but does not settle it  -> UNKNOWN
//   IRRELEVANT               — cannot speak to this outcome at all -> never VERIFIED
//
// A process existing is NECESSARY_NOT_SUFFICIENT for "the user can see it".
// An HTTP 200 is IRRELEVANT to it. Collapsing either into VERIFIED is the
// false-success class, and `gradeOutcome()` below cannot express that collapse.
//
// PHASE 1 CHANGES NO BEHAVIOUR. Nothing here is wired into the live loop yet;
// that is Phase 2. This module is the vocabulary Phase 2 dispatches against.
// ─────────────────────────────────────────────────────────────────────────────

import { EFFECT, RISK } from './risk.js';

// Re-exported, never redefined. A second copy of the effect vocabulary that
// drifted from risk.js would silently change what may be auto-retried and what
// requires confirmation — the two decisions effect classes exist to make.
export { EFFECT, RISK };

// ── OUTCOME CLASSES ─────────────────────────────────────────────────────────
// What KIND of change the user asked the world to undergo. This is a property
// of the REQUEST, never of the capability that ends up serving it — which is
// precisely the link that was missing.
export const OUTCOME = Object.freeze({
  /** The user can SEE it. Windows, pages, apps, documents brought in front of them. */
  PRESENTED: 'presented',
  /** Information handed back in the reply. Answers, lists, summaries, readings. */
  DATA_RETURNED: 'data_returned',
  /** Machine state differs afterwards. Volume, settings, window arrangement, playback. */
  STATE_CHANGED: 'state_changed',
  /** A file or folder now exists, moved, changed or is gone. */
  ARTIFACT_CHANGED: 'artifact_changed',
  /** Something left this machine toward a recipient. Mail, message, post, upload. */
  MESSAGE_SENT: 'message_sent',
  /** Conversation. Nothing about the world is expected to change. */
  NOTHING: 'nothing',
});

// ── EVIDENCE KINDS ──────────────────────────────────────────────────────────
// What an observation is actually made OF. Deliberately about the SOURCE of the
// signal, not its confidence: "the model said so" is a kind, not a low score.
export const EVIDENCE = Object.freeze({
  WINDOW_FOREGROUND: 'window_foreground', // the OS reports this window in front
  WINDOW_EXISTS: 'window_exists',         // a window exists; may be behind/minimised
  PROCESS_EXISTS: 'process_exists',       // a process is running; may have no window
  DOM_STATE: 'dom_state',                 // read out of a live page
  UIA_STATE: 'uia_state',                 // read out of the accessibility tree
  FILE_STATE: 'file_state',               // the filesystem was asked
  OS_STATE: 'os_state',                   // volume/brightness/power etc. read back
  HTTP_RESULT: 'http_result',             // a remote endpoint answered
  CONNECTOR_RECEIPT: 'connector_receipt', // a service acknowledged with an id
  SELF_REPORT: 'self_report',             // the code that acted says it worked
  NONE: 'none',                           // nothing was observed
});

export const BEARING = Object.freeze({
  SUFFICIENT: 'sufficient',
  NECESSARY_NOT_SUFFICIENT: 'necessary_not_sufficient',
  IRRELEVANT: 'irrelevant',
});

// ── THE MATRIX ──────────────────────────────────────────────────────────────
// Anything not listed is IRRELEVANT by construction. Fail-closed: a new
// evidence kind cannot accidentally satisfy an outcome by being forgotten here,
// which is the direction this codebase has been bitten in repeatedly.
const BEARS_ON = Object.freeze({
  [OUTCOME.PRESENTED]: {
    // Only the OS agreeing the thing is in front of the user settles this.
    [EVIDENCE.WINDOW_FOREGROUND]: BEARING.SUFFICIENT,
    // A window that exists may be behind three others. Consistent, not proof.
    [EVIDENCE.WINDOW_EXISTS]: BEARING.NECESSARY_NOT_SUFFICIENT,
    // A process with no window shows the user nothing at all.
    [EVIDENCE.PROCESS_EXISTS]: BEARING.NECESSARY_NOT_SUFFICIENT,
    // Page content read from the tab the user is actually on.
    [EVIDENCE.DOM_STATE]: BEARING.NECESSARY_NOT_SUFFICIENT,
    [EVIDENCE.UIA_STATE]: BEARING.NECESSARY_NOT_SUFFICIENT,
    // An endpoint answering says nothing whatsoever about the user's screen.
    // THIS is the entry that makes the measured false success unrepresentable.
    [EVIDENCE.HTTP_RESULT]: BEARING.IRRELEVANT,
    [EVIDENCE.SELF_REPORT]: BEARING.IRRELEVANT,
  },
  [OUTCOME.DATA_RETURNED]: {
    [EVIDENCE.HTTP_RESULT]: BEARING.SUFFICIENT,
    [EVIDENCE.CONNECTOR_RECEIPT]: BEARING.SUFFICIENT,
    [EVIDENCE.FILE_STATE]: BEARING.SUFFICIENT,
    [EVIDENCE.DOM_STATE]: BEARING.SUFFICIENT,
    [EVIDENCE.UIA_STATE]: BEARING.SUFFICIENT,
    [EVIDENCE.OS_STATE]: BEARING.SUFFICIENT,
    // "I fetched it" with nothing to show is not data returned.
    [EVIDENCE.SELF_REPORT]: BEARING.IRRELEVANT,
  },
  [OUTCOME.STATE_CHANGED]: {
    [EVIDENCE.OS_STATE]: BEARING.SUFFICIENT,
    [EVIDENCE.UIA_STATE]: BEARING.SUFFICIENT,
    [EVIDENCE.DOM_STATE]: BEARING.SUFFICIENT,
    [EVIDENCE.WINDOW_FOREGROUND]: BEARING.NECESSARY_NOT_SUFFICIENT,
    [EVIDENCE.PROCESS_EXISTS]: BEARING.NECESSARY_NOT_SUFFICIENT,
    [EVIDENCE.SELF_REPORT]: BEARING.IRRELEVANT,
  },
  [OUTCOME.ARTIFACT_CHANGED]: {
    [EVIDENCE.FILE_STATE]: BEARING.SUFFICIENT,
    [EVIDENCE.SELF_REPORT]: BEARING.IRRELEVANT,
    [EVIDENCE.HTTP_RESULT]: BEARING.IRRELEVANT,
  },
  [OUTCOME.MESSAGE_SENT]: {
    // Only the receiving service acknowledging with an id settles a send.
    [EVIDENCE.CONNECTOR_RECEIPT]: BEARING.SUFFICIENT,
    // A 200 from a send endpoint is consistent with delivery, not proof of it.
    [EVIDENCE.HTTP_RESULT]: BEARING.NECESSARY_NOT_SUFFICIENT,
    // A compose window being in front proves nothing was sent.
    [EVIDENCE.WINDOW_FOREGROUND]: BEARING.NECESSARY_NOT_SUFFICIENT,
    [EVIDENCE.UIA_STATE]: BEARING.NECESSARY_NOT_SUFFICIENT,
    [EVIDENCE.SELF_REPORT]: BEARING.IRRELEVANT,
  },
  [OUTCOME.NOTHING]: {
    [EVIDENCE.NONE]: BEARING.SUFFICIENT,
    [EVIDENCE.SELF_REPORT]: BEARING.SUFFICIENT,
  },
});

/** How does this kind of evidence relate to this kind of outcome? */
export function bearingOf(outcome, evidenceKind) {
  const row = BEARS_ON[outcome];
  if (!row) return BEARING.IRRELEVANT;          // unknown outcome: never satisfiable
  return row[evidenceKind] || BEARING.IRRELEVANT; // unlisted evidence: never sufficient
}

// ── VERIFICATION STATES ─────────────────────────────────────────────────────
export const VERIFICATION = Object.freeze({
  VERIFIED: 'verified',
  FAILED: 'failed',
  UNKNOWN: 'unknown',
});

/**
 * THE GRADING FUNCTION. Turn (requested outcome, evidence) into a verification
 * state, with no path from irrelevant evidence to VERIFIED.
 *
 * @param {object} a
 * @param {string} a.outcome        an OUTCOME the REQUEST asked for
 * @param {string} a.evidenceKind   an EVIDENCE kind the observation produced
 * @param {boolean|null} a.observed did the observation find the expected state?
 *                                  null = could not be established
 * @returns {{state:string, bearing:string, why:string}}
 */
export function gradeOutcome({ outcome, evidenceKind, observed }) {
  const bearing = bearingOf(outcome, evidenceKind);

  if (bearing === BEARING.IRRELEVANT) {
    // The strongest rule in the module. Even observed === true cannot make this
    // VERIFIED: an HTTP 200 is not weak evidence that a window is in front of
    // the user, it is evidence about a completely different question.
    return {
      state: VERIFICATION.UNKNOWN,
      bearing,
      why: `${evidenceKind} cannot bear on a "${outcome}" outcome — this evidence is about a different question`,
    };
  }

  if (observed === false) {
    // Negative evidence from relevant evidence IS conclusive: the process is
    // not running, the file is not there, the window is not in front.
    return { state: VERIFICATION.FAILED, bearing, why: `${evidenceKind} observed the expected state absent` };
  }

  if (observed !== true) {
    return { state: VERIFICATION.UNKNOWN, bearing, why: `${evidenceKind} could not establish the state` };
  }

  if (bearing === BEARING.NECESSARY_NOT_SUFFICIENT) {
    return {
      state: VERIFICATION.UNKNOWN,
      bearing,
      why: `${evidenceKind} is consistent with "${outcome}" but does not establish it`,
    };
  }

  return { state: VERIFICATION.VERIFIED, bearing, why: `${evidenceKind} establishes "${outcome}"` };
}

// ── PLAN STEP ───────────────────────────────────────────────────────────────
/**
 * @typedef {Object} PlanStep
 * @property {string} id
 * @property {string} capability   canonical capability name (never a phrase)
 * @property {Object} params
 * @property {string[]} dependsOn  ids of steps that must succeed first
 * @property {string} expectedOutcome  an OUTCOME value — what the USER asked for
 * @property {Object} [target]     {type,value,label} the thing acted upon
 * @property {string} effect       an EFFECT value (risk.js), for retry/confirm
 */

/**
 * Build a PlanStep, refusing anything that cannot be verified honestly.
 *
 * This is deliberately a CONSTRUCTOR that throws rather than a shape you can
 * assemble by hand. `plan: [{ command, why }]` — an NL string re-parsed later
 * by a regex table — is the current representation and the architectural
 * ceiling; making the replacement impossible to build incorrectly is the point
 * of Phase 1.
 */
export function planStep({ id, capability, params = {}, dependsOn = [], expectedOutcome, target = null, effect } = {}) {
  const errs = [];
  if (!id || typeof id !== 'string') errs.push('id is required');
  if (!capability || typeof capability !== 'string') errs.push('capability is required');
  // The check that matters: a step must say what outcome the USER asked for.
  // Without it there is nothing to grade evidence against, which is exactly the
  // hole the measured false success came through.
  if (!Object.values(OUTCOME).includes(expectedOutcome)) {
    errs.push(`expectedOutcome must be one of ${Object.values(OUTCOME).join('|')} (got ${JSON.stringify(expectedOutcome)})`);
  }
  if (effect !== undefined && !Object.values(EFFECT).includes(effect)) {
    errs.push(`effect must be one of ${Object.values(EFFECT).join('|')} (got ${JSON.stringify(effect)})`);
  }
  if (!Array.isArray(dependsOn) || dependsOn.some((d) => typeof d !== 'string')) errs.push('dependsOn must be string[]');
  if (params === null || typeof params !== 'object' || Array.isArray(params)) errs.push('params must be an object');
  if (errs.length) throw new TypeError('planStep: ' + errs.join('; '));
  return Object.freeze({
    id, capability, params: Object.freeze({ ...params }),
    dependsOn: Object.freeze([...dependsOn]),
    expectedOutcome, target: target ? Object.freeze({ ...target }) : null,
    effect: effect ?? null,
  });
}

// ── CAPABILITY CALL ─────────────────────────────────────────────────────────
/**
 * The structured request the planner emits INSTEAD of prose. Carries the
 * evidence requirement with it, so the thing that will judge the result is
 * decided when the work is requested — not chosen afterwards by whatever
 * happened to be observable, which is how evidence gets fitted to an outcome.
 */
export function capabilityCall({ capability, target = null, operation = null, params = {}, constraints = {}, expectedOutcome, effect, acceptableEvidence = null } = {}) {
  if (!capability || typeof capability !== 'string') throw new TypeError('capabilityCall: capability is required');
  if (!Object.values(OUTCOME).includes(expectedOutcome)) {
    throw new TypeError(`capabilityCall: expectedOutcome must be an OUTCOME (got ${JSON.stringify(expectedOutcome)})`);
  }
  // Default the acceptable evidence from the matrix rather than letting a
  // caller nominate its own — a capability that picks which evidence counts for
  // it is marking its own homework.
  const accept = acceptableEvidence ?? Object.entries(BEARS_ON[expectedOutcome] || {})
    .filter(([, b]) => b !== BEARING.IRRELEVANT).map(([k]) => k);
  if (!accept.length) throw new TypeError(`capabilityCall: no evidence kind can establish "${expectedOutcome}"`);
  return Object.freeze({
    capability, target, operation,
    params: Object.freeze({ ...params }),
    constraints: Object.freeze({ ...constraints }),
    expectedOutcome,
    effect: effect ?? null,
    acceptableEvidence: Object.freeze([...accept]),
  });
}

/**
 * Would this capability's evidence be able to answer this request AT ALL?
 *
 * The check Phase 2 dispatches on. `tech_news` produces HTTP_RESULT; a request
 * whose outcome is PRESENTED cannot be settled by that, so it must not be
 * selected to serve one — and if it is, it may not claim success.
 */
export function canSatisfy(expectedOutcome, producedEvidenceKinds = []) {
  const kinds = Array.isArray(producedEvidenceKinds) ? producedEvidenceKinds : [producedEvidenceKinds];
  let best = BEARING.IRRELEVANT;
  for (const k of kinds) {
    const b = bearingOf(expectedOutcome, k);
    if (b === BEARING.SUFFICIENT) return { ok: true, bearing: b };
    if (b === BEARING.NECESSARY_NOT_SUFFICIENT) best = b;
  }
  return { ok: best !== BEARING.IRRELEVANT, bearing: best };
}

// ── VERIFICATION RECORD ─────────────────────────────────────────────────────
export function verification({ state, method, evidenceKind = EVIDENCE.NONE, evidence = null, why = '' } = {}) {
  if (!Object.values(VERIFICATION).includes(state)) {
    throw new TypeError(`verification: state must be verified|failed|unknown (got ${JSON.stringify(state)})`);
  }
  if (!Object.values(EVIDENCE).includes(evidenceKind)) {
    throw new TypeError(`verification: evidenceKind must be an EVIDENCE value (got ${JSON.stringify(evidenceKind)})`);
  }
  if (state === VERIFICATION.VERIFIED && (evidenceKind === EVIDENCE.SELF_REPORT || evidenceKind === EVIDENCE.NONE)) {
    // Rule Zero, made unrepresentable rather than merely stated: the acting
    // code's own word can never be the evidence that it worked.
    throw new TypeError('verification: VERIFIED cannot rest on self-report or on no evidence at all');
  }
  return Object.freeze({ state, method: method ?? null, evidenceKind, evidence, why });
}

/** Everything a caller needs to see, without letting it reach in and edit. */
export const _matrix = () => JSON.parse(JSON.stringify(BEARS_ON));
