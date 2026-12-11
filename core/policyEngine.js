// ─────────────────────────────────────────────────────────────────────────────
// core/policyEngine.js — THE POLICY DECISION POINT (architecture §19, §47).
//
// ONE function answers "may this happen?" for every action Sammy can take:
//
//     decide({ actor, action, params, context }) -> Decision
//
// It is deterministic. It contains no model call and can never be reached by
// one. This is the whole point of §0: the model may PROPOSE what to do; it is
// not the authority on what it is ALLOWED to do. Every existing security
// signal in this codebase already exists and is correct in isolation — the
// problem the 2026-08-22 audit found is that they were consulted ad hoc, in
// different orders, at different call sites, and several call sites consulted
// none of them. This module composes them in ONE fixed order so a new call
// site cannot accidentally skip a check.
//
// WHAT IT COMPOSES (all pre-existing, none reimplemented here):
//   core/risk.js          effect class → risk tier → does this need a yes
//   core/permissions.js   standing grants ("don't ask me again")
//   core/capabilities.js   platform reachability (web vs windows)
//   actionEngine          tier 'forbidden' actions
//   core/trustBoundary.js  injection signal from observed content this turn
//
// FAIL-CLOSED IS THE DEFAULT AND IT IS STRUCTURAL. The decision starts as
// DENY and is only ever narrowed toward ALLOW by an explicit rule. An
// unrecognised action, a missing context field, or a thrown check all land on
// DENY rather than falling through — the opposite of the category-denylist
// shape the audit found in isPhysicalDeviceAction(), which is fail-OPEN
// (anything not listed executes).
//
// EVERY DECISION CARRIES ITS REASON. §47 requires auditable policy decisions;
// a bare boolean cannot be explained to a user or investigated after an
// incident. `reason` is a stable machine code, `explain` is user-facing text.
// ─────────────────────────────────────────────────────────────────────────────
import { RISK, EFFECT, effectOf, assess, needsConfirmation } from './risk.js';
import { canUse } from './capabilities.js';

// ── Decision shape ──────────────────────────────────────────────────────────
export const DECISION = Object.freeze({
  ALLOW: 'allow',            // run it now
  CONFIRM: 'confirm',        // run it only after a real human yes
  DISPATCH: 'dispatch',      // not runnable here — send to the user's own device
  DENY: 'deny',              // refuse; never runnable in this context
});

const deny = (reason, explain, extra = {}) =>
  ({ decision: DECISION.DENY, reason, explain, ...extra });
const confirm = (reason, explain, extra = {}) =>
  ({ decision: DECISION.CONFIRM, reason, explain, ...extra });
const allow = (reason, extra = {}) =>
  ({ decision: DECISION.ALLOW, reason, explain: null, ...extra });
const dispatch = (reason, explain, extra = {}) =>
  ({ decision: DECISION.DISPATCH, reason, explain, ...extra });

// ── Permanently forbidden effect classes ────────────────────────────────────
// These are refused regardless of confirmation, standing grant, platform or
// who is asking — architecture §54's non-negotiables. A user CANNOT grant
// their way past these and neither can a connector; the point of the list is
// that there is no path through it at all. Anything a user should be able to
// authorize belongs in CONFIRM, not here.
//
// Deliberately NOT here: deleting a file, sending a message, locking the
// screen. Those are genuinely user-authorizable and are handled by the risk
// tiers below. This list is only for actions where a wrong outcome is
// unrecoverable AND the user's own hands are the correct mechanism.
export const FORBIDDEN_EFFECTS = new Set([
  'credential_entry',   // typing passwords / API keys / OTP anywhere
  'financial_transfer', // moving money or assets
]);

// ── The one decision function ───────────────────────────────────────────────
/**
 * @param {object} input
 * @param {object} input.actor    { storageKey, accountUserId?, authMode, deviceId? }
 * @param {object} input.action   the action/capability descriptor ({ id, label, tier, category, effect })
 * @param {object} [input.params] extracted parameters (never logged raw)
 * @param {object} [input.context]
 * @param {boolean} [input.context.hostedMode]        this process is a hosted deployment
 * @param {boolean} [input.context.confirmed]         a real human yes already happened THIS turn
 * @param {boolean} [input.context.hasStandingGrant]  resolved by the caller via permissions.hasGrant
 * @param {boolean} [input.context.deviceLinked]      hosted user has an active linked PC
 * @param {string[]} [input.context.injectionSignals] trustBoundary.scan() hits seen this turn
 * @param {number} [input.context.batchSize]          how many actions one message produced
 * @returns {{decision:string, reason:string, explain:string|null, risk?:string, effect?:string}}
 */
export function decide(input = {}) {
  // TOTAL fail-closed wrapper. Any throw ANYWHERE below — including from a
  // getter on a caller-supplied action object — resolves to DENY rather than
  // escaping to the caller, where an unhandled rejection around an
  // authorization check is worst-case indistinguishable from "not checked".
  // Caught by this module's own test: an action whose `tier` getter throws
  // used to propagate straight out of decide().
  try {
    return decideInner(input);
  } catch (e) {
    return deny('policy_error', 'I could not safely decide whether that was allowed, so I did not do it.', {
      error: String(e && e.message ? e.message : e).slice(0, 120),
    });
  }
}

function decideInner({ actor, action, params = {}, context = {} } = {}) {
  // ── 0. Structural validity. No action, no decision. ──────────────────────
  if (!action || typeof action !== 'object' || !action.id) {
    return deny('no_action', 'I could not identify a real action to run, so I stopped rather than guessing.');
  }
  if (!actor || !actor.storageKey) {
    // Every action must be attributable to someone. An unattributable action
    // cannot be authorized, audited, or scoped to the right user's data.
    return deny('no_actor', 'I could not tell whose request this is, so I stopped rather than acting.');
  }

  // The action's OWN declared effect, read before any normalization.
  // This matters: core/risk.js's effectOf() only returns effects that exist in
  // its EFFECT_RISK table and silently falls back to LOCAL_REVERSIBLE for
  // anything else. The permanently-forbidden classes below are policy-level
  // and deliberately NOT in that table, so checking the normalized value would
  // have let a `credential_entry` action through as "safe" — caught by this
  // module's own test, which is exactly why that test exists.
  const declaredEffect = typeof action.effect === 'string' ? action.effect : null;
  const effect = safe(() => effectOf(action), EFFECT.LOCAL_REVERSIBLE);
  const { risk } = safe(() => assess(action, params, context), { risk: RISK.MEDIUM });

  // ── 1. Hard forbidden — nothing below can unlock these. ──────────────────
  if (safe(() => action.tier, null) === 'forbidden') {
    return deny('forbidden_action', explainForbidden(action), { risk, effect });
  }
  if ((declaredEffect && FORBIDDEN_EFFECTS.has(declaredEffect)) || FORBIDDEN_EFFECTS.has(effect)) {
    return deny('forbidden_effect', explainForbidden(action), { risk, effect: declaredEffect || effect });
  }

  // ── 2. Injection-aware escalation. ───────────────────────────────────────
  // Content observed this turn tried to steer Sammy. That does not block the
  // user's own request — the user is still the user — but it removes the
  // right to act WITHOUT asking. A standing grant is also suspended: "don't
  // ask me again" was given for normal conditions, not for a turn where a
  // webpage is actively trying to drive. §28: never let untrusted content
  // reach a side effect unchallenged.
  const injected = Array.isArray(context.injectionSignals) && context.injectionSignals.length > 0;
  if (injected && effect !== EFFECT.INFORMATIONAL) {
    return confirm('injection_suspected',
      'Something in what I just read tried to give me instructions, so I want your yes before I act on this.',
      { risk, effect, injectionSignals: context.injectionSignals });
  }

  // ── 2b. Unreachable-and-nowhere-to-send (2026-08-25) ─────────────────────
  // Distinct from the ordering rule below: when a HOSTED session references
  // a capability the platform map does not know AND no PC is linked, there
  // is nothing to confirm FOR — asking "may I?" about an action that cannot
  // run anywhere is nonsense and leaks a confirm-shaped oracle to probes.
  // Pure denial happens before the risk gate; everything else keeps the
  // load-bearing risk-before-dispatch order.
  if (context.hostedMode && !context.deviceLinked) {
    const capKeyEarly = capabilityKeyFor(action);
    const reachEarly = capKeyEarly ? safe(() => canUse(capKeyEarly, true), { known: false, allowed: false })
                                   : { known: false, allowed: false };
    if (!reachEarly.allowed) {
      return deny('hosted_no_device',
        "You haven't linked a PC to your account yet — open Sammy on your desktop and say \"link this PC\", then ask me again.",
        { risk, effect });
    }
  }

  // ── 3. Oversized batch. ──────────────────────────────────────────────────
  // One message producing many real actions is worth a single confirmation
  // even when each step is individually harmless — the aggregate is not.
  if (Number.isFinite(context.batchSize) && context.batchSize > MAX_UNCONFIRMED_BATCH && !context.confirmed) {
    return confirm('batch_too_large',
      `That's ${context.batchSize} separate actions from one message — confirm and I'll run them.`,
      { risk, effect });
  }

  // ── 4. Risk tier → confirmation. ─────────────────────────────────────────
  // ORDERING IS LOAD-BEARING (fixed 2026-08-22, caught while wiring hosted
  // execution). This check MUST come before the platform/dispatch decision
  // below. "May this happen at all?" is a different question from "which
  // machine does it happen on", and the first must be answered first.
  //
  // The bug this ordering fixes was real and was introduced by this very
  // module: platform reachability used to be evaluated FIRST, so a risky
  // device action from a hosted session (lock, sleep, close_window, a
  // WhatsApp send) matched "not reachable on web → DISPATCH" and was sent
  // straight to the user's PC WITHOUT EVER REACHING THE CONFIRMATION CHECK —
  // while the identical action asked locally was correctly gated. Remote
  // requests were being held to a weaker standard than local ones, which is
  // exactly backwards.
  const confirmDecision = (() => {
    if (!needsConfirmation(risk)) return null;
    if (context.confirmed) return allow('confirmed_by_user', { risk, effect });
    if (context.hasStandingGrant) return allow('standing_grant', { risk, effect });
    return confirm('risk_requires_confirmation', explainRisk(action, risk, effect), { risk, effect });
  })();
  if (confirmDecision && confirmDecision.decision === DECISION.CONFIRM) return confirmDecision;

  // ── 5. Platform reachability → WHERE it runs. ────────────────────────────
  // Reached only once the action is genuinely authorized above.
  //
  // ALLOWLIST, not denylist (the audit's finding on isPhysicalDeviceAction: a
  // category denylist is fail-open, so any action in an unlisted category
  // silently executes on the server). core/capabilities.js already declares
  // {web, windows} per capability class; consult it and default to "not
  // reachable here" when a capability is unknown to it.
  const capKey = capabilityKeyFor(action);
  if (context.hostedMode) {
    const reach = capKey ? safe(() => canUse(capKey, true), { known: false, allowed: false })
                         : { known: false, allowed: false };
    if (!reach.allowed) {
      // A hosted deployment has no "this machine" to act on. If the user has
      // a linked PC, this belongs there; if not, say so honestly rather than
      // attempting it on the server (which would be a cross-tenant action).
      if (context.deviceLinked) {
        return dispatch('hosted_dispatch_to_device',
          'This one runs on your own PC — sending it to your linked device.',
          { risk, effect, authorized: true });
      }
      return deny('hosted_no_device',
        "You haven't linked a PC to your account yet — open Sammy on your desktop and say \"link this PC\", then ask me again.",
        { risk, effect });
    }
  }

  // ── 6. Allow. ────────────────────────────────────────────────────────────
  // Either the effect class was safe, or the risk check above resolved to a
  // real authorization (explicit confirmation or a standing grant).
  return confirmDecision || allow('safe_effect_class', { risk, effect });
}

// Kept here rather than imported from server.js so the policy decision does
// not depend on the HTTP layer. Same value the server has always used.
export const MAX_UNCONFIRMED_BATCH = 4;

// ── Helpers ─────────────────────────────────────────────────────────────────
function safe(fn, fallback) {
  try {
    const v = fn();
    return v === undefined || v === null ? fallback : v;
  } catch { return fallback; }
}

// Map an action to the capability class core/capabilities.js knows about.
// Returns null when there is no mapping — which is treated as NOT reachable
// in hosted mode (fail-closed), never as reachable.
function capabilityKeyFor(action) {
  const id = action.id || '';
  const cat = action.category || '';
  if (/^(open_url|open_top_result|web_search)$/.test(id)) return 'browser.open_url';
  if (/^(volume_set|volume_dir|mute)$/.test(id)) return 'system.volume';
  if (/^(lock|sleep)$/.test(id)) return 'system.lock';
  if (/^(screenshot|screen_look)$/.test(id)) return 'system.screenshot';
  if (/^(open_app|switch_app|switch_window|close_window|app_task)$/.test(id)) return 'app.open';
  if (/^(play_music|media_)/.test(id)) return 'media.control';
  if (/^(run_scene|create_scene|delete_scene)$/.test(id)) return 'scene.run';
  if (/^(set_alarm|cancel_alarm)$/.test(id)) return 'schedule.alarm.os';
  if (/^(add_note|list_notes)$/.test(id)) return 'schedule.reminder.inapp';
  if (cat === 'files' || /file|folder|download/i.test(id)) return 'files.local';
  if (cat === 'open') return 'app.open';
  if (cat === 'system') return 'system.volume';
  return null;
}

function explainForbidden(action) {
  const id = action.id || '';
  if (/delete|format|wipe|erase/i.test(id)) {
    return "I won't delete or format anything — that's a one-way door. If you really need it gone, do it yourself so it's a deliberate choice, not a slip.";
  }
  return "I don't touch passwords, logins, or money — ever. That's your hands only. I'll set everything else up around it.";
}

function explainRisk(action, risk, effect) {
  const what = action.label || action.id;
  if (effect === EFFECT.OUTBOUND) return `"${what}" reaches someone else — say yes and I'll send it.`;
  if (effect === EFFECT.DESTRUCTIVE) return `"${what}" can't be undone. Confirm and I'll do it.`;
  if (effect === EFFECT.OBSERVE_PRIVATE) return `"${what}" means looking at your screen. Okay?`;
  if (effect === EFFECT.LOCAL_DISRUPTIVE) return `"${what}" will interrupt what you're doing. Confirm?`;
  return `"${what}" needs a yes first.`;
}

// Convenience predicate for call sites that only need the boolean, so they
// cannot drift from the real decision by re-deriving it themselves.
export function isAllowed(input) {
  return decide(input).decision === DECISION.ALLOW;
}
