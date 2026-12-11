// ─────────────────────────────────────────────────────────────────────────────
// core/alternateMethod.js — THE "ALTERNATE METHOD" RUNG OF THE RECOVERY LADDER.
//
// The ladder is RETRY → ALTERNATE METHOD → REPLAN → ASK → ABORT. Until now only
// RETRY existed at the execution layer, and the reason was honest: there was no
// alternate mechanism to fall back TO. Retrying the same action through the
// same code path is not an alternative, and inventing per-application fallbacks
// ("if this app fails, try that one") would be exactly the workflow-as-
// capability mistake the architecture forbids.
//
// The universal primitive layer changed that. A goal that failed through one
// mechanism can now be re-attempted through a DIFFERENT MODALITY of the same
// environment — a click that failed as a regex-matched desktop action can be
// retried as a CLICK primitive that resolves through UIA or, failing that,
// vision. Same intent, different route to it.
//
// ── WHAT MAKES THIS GENERIC ─────────────────────────────────────────────────
//
// It maps an ACTION to the PRIMITIVE INTENT behind it, not to a replacement
// action. There is no table of "when X fails do Y". The mapping is from an
// action's own category and effect — properties it already declares — to the
// verb that describes what it was trying to accomplish. An action Sammy has
// never seen still maps, because every action has a category.
//
// ── WHAT IT WILL NOT DO ─────────────────────────────────────────────────────
//
// It refuses outright for anything that is not safely repeatable. An OUTBOUND
// action that "failed" may have reached the recipient before the error surfaced;
// re-attempting it by another route could send a stranger two messages. A
// DESTRUCTIVE action must never be re-run automatically at all. So the same
// effect-class gate that governs RETRY governs this rung, and it is applied
// before any alternative is even considered.
// ─────────────────────────────────────────────────────────────────────────────
import { runPrimitive, PRIMITIVE } from './primitives.js';
import { makeDeps } from './primitiveAdapters.js';
import { effectOf, EFFECT } from './risk.js';

// Action CATEGORY → the primitive verb describing what it was trying to do.
// Category is a property every action already declares, so this covers actions
// that do not exist yet. It is a translation of intent, never a list of
// substitute behaviours.
const CATEGORY_TO_VERB = {
  open: PRIMITIVE.OPEN,
  navigate: PRIMITIVE.NAVIGATE,
  read: PRIMITIVE.READ,
  files: PRIMITIVE.READ,
  system: PRIMITIVE.OBSERVE,
  control: PRIMITIVE.CLICK,
  window: PRIMITIVE.SWITCH,
  media: PRIMITIVE.CLICK,
};

// Some verbs are recoverable by their id shape when the category is generic.
// Still verb-level: no application appears here, only what the action does.
const ID_HINTS = [
  [/(^|_)(click|press|invoke|tap|activate)/i, PRIMITIVE.CLICK],
  [/(^|_)(type|write|input|enter)/i, PRIMITIVE.TYPE],
  [/(^|_)(read|summar|extract|describe)/i, PRIMITIVE.READ],
  [/(^|_)(scroll)/i, PRIMITIVE.SCROLL],
  [/(^|_)(switch|focus|activate_window)/i, PRIMITIVE.SWITCH],
  [/(^|_)(open|launch|start)/i, PRIMITIVE.OPEN],
  [/(^|_)(back|previous|return)/i, PRIMITIVE.BACK],
  [/(^|_)(select|choose|pick)/i, PRIMITIVE.SELECT],
];

/** Which primitive verb expresses what this action was trying to achieve. */
export function verbForAction(action) {
  if (!action) return null;
  const id = String(action.id || '');
  for (const [re, verb] of ID_HINTS) if (re.test(id)) return verb;
  const cat = String(action.category || '').toLowerCase();
  return CATEGORY_TO_VERB[cat] || null;
}

/**
 * Is it SAFE to re-attempt this goal by another route?
 *
 * Same gate as RETRY, applied for the same reason: an action whose effect may
 * already have reached the world must never be repeated automatically, however
 * different the mechanism. Unknown effect fails closed.
 */
export function alternateAllowed(action) {
  // FAIL CLOSED, and that requires more care than asking effectOf() alone.
  //
  // core/risk.js's effectOf() defaults an unrecognised action to
  // LOCAL_REVERSIBLE — a sensible default for RISK SCORING, where the fallback
  // only has to be non-alarming. It is the wrong default here: this function
  // decides whether to RE-RUN something whose first attempt may already have
  // touched the world, so "I don't recognise this" must mean no, not yes.
  // Caught by this module's own test, which asserted fail-closed and found the
  // opposite: an action with no declared effect and an unknown category was
  // being cleared for automatic re-attempt.
  if (!action || typeof action !== 'object' || !action.id) return false;

  // An explicitly declared safe effect is the strongest signal and is trusted.
  const declared = typeof action.effect === 'string' ? action.effect : null;
  if (declared) return declared === EFFECT.INFORMATIONAL || declared === EFFECT.LOCAL_REVERSIBLE;

  // Otherwise the action must be recognisably safe on its own terms: a read
  // tier, or a category whose whole class is non-consequential. Anything else
  // — including anything unrecognised — is refused.
  const tier = String(action.tier || '').toLowerCase();
  if (tier === 'read') return true;
  const SAFE_CATEGORIES = new Set(['read', 'open', 'window', 'navigate']);
  if (!SAFE_CATEGORIES.has(String(action.category || '').toLowerCase())) return false;

  // Even inside a safe category, an inferred effect that is NOT repeatable wins.
  try {
    const e = effectOf(action);
    return e === EFFECT.INFORMATIONAL || e === EFFECT.LOCAL_REVERSIBLE;
  } catch { return false; }
}

/**
 * Attempt the same INTENT through a different modality.
 *
 * @param {object} input
 * @param {object} input.action     the action that failed
 * @param {object} input.params     its resolved parameters
 * @param {string} input.goalText   what the user actually asked for
 * @param {string} [input.missionId]
 * @param {object} [input.modalities] which substrates may be used
 * @returns {Promise<{attempted:boolean, ok:boolean, message:string, modality?:string, reason?:string}>}
 */
export async function tryAlternateMethod({ action, params = {}, goalText = '', missionId = null, modalities } = {}) {
  if (!alternateAllowed(action)) {
    return { attempted: false, ok: false, reason: 'effect_not_repeatable' };
  }
  const verb = verbForAction(action);
  if (!verb) return { attempted: false, ok: false, reason: 'no_equivalent_primitive' };

  const deps = makeDeps(modalities || {});
  // Target comes from what the action already resolved, falling back to the
  // user's own words. Never re-derived by guessing.
  const target = params.name || params.query || params.text || params.title || params.app || goalText || null;

  const r = await runPrimitive(verb, {
    missionId,
    target: target ? String(target).slice(0, 200) : null,
    url: params.url || null,
    text: params.text ?? null,
    index: params.index ?? null,
    direction: params.direction || 'down',
  }, deps).catch((e) => ({ ok: false, message: String(e.message || e).slice(0, 120) }));

  return {
    attempted: true,
    ok: !!r.ok,
    modality: r.modality,
    verification: r.verification,
    observed: r.observed ?? null,
    // The message says HOW it succeeded, because "it worked the second way" is
    // materially different information for the user than "it worked".
    message: r.ok
      ? `${r.message || 'Done.'} (did it a different way — ${r.modality})`
      : (r.message || 'The alternative did not work either.'),
    reason: r.ok ? null : (r.reason || 'alternate_failed'),
  };
}
