// ─────────────────────────────────────────────────────────────────────────────
// core/primitivePreference.js — WHEN A PRIMITIVE SHOULD WIN OVER THE ACTION TABLE.
//
// ── THE FAILURE THIS EXISTS TO FIX, observed live ───────────────────────────
//
// Three real turns, with a browser open and addressable:
//
//   "open the second one"        → the action table matched open_app, found no
//                                  application called "second one", and ran a
//                                  WEB SEARCH for the phrase instead.
//   "go back to the previous page"→ fell through to the brain, which replied
//                                  "say it simply like 'go back'".
//   "what links are on this page" → asked for screenshot permission instead of
//                                  reading the DOM that was right there.
//
// Every one of those is the trigger-engine failure mode. The first is the worst:
// a confidently WRONG action, produced because a regex matched and then
// substituted something plausible-looking when its own target did not resolve.
// The second asks the user to learn a phrase, which the product spec forbids
// outright. The third reaches for pixels while structure is available.
//
// ── WHY THE PREVIOUS FIX WAS NOT ENOUGH ─────────────────────────────────────
//
// core/capabilityGateway.js only runs when detectActions() resolves NOTHING.
// That covers goals the table cannot match, but not goals it matches WRONGLY —
// and a wrong match is worse than no match, because it acts.
//
// ── THE RULE ────────────────────────────────────────────────────────────────
//
// A primitive is preferred when ALL of these hold:
//
//   1. The goal is primitive-SHAPED (it is asking to observe, read, select,
//      scroll, go back, or switch context).
//   2. A STRUCTURED modality is live — a real DOM or accessibility tree that
//      can address the thing exactly.
//   3. The primitive is non-destructive. Anything that sends, deletes, buys or
//      changes settings stays with the proven action table and its risk model.
//
// The reasoning is about EVIDENCE, not about preference: when a structured
// modality is available, the primitive can name and verify its target, while
// the regex table is guessing from words. Structure beats guessing. When no
// structured modality is live, the table is the better tool and keeps the goal.
//
// This is a precedence rule over general properties. It names no application,
// no website and no phrase, and adding a capability never requires editing it.
// ─────────────────────────────────────────────────────────────────────────────
import { discoverEnvironment, MODALITY } from './primitives.js';
import { makeDeps } from './primitiveAdapters.js';

// Goal shapes that describe OBSERVING or MOVING WITHIN an environment. Each is
// non-destructive: the worst outcome of getting one wrong is reading or looking
// at the wrong thing, never changing something that cannot be undone.
//
// These are shape detectors, not a trigger table: they recognise the KIND of
// request, and the primitive layer then resolves the actual target against the
// live environment rather than against anything written here.
const SHAPES = [
  {
    verb: 'SELECT',
    // An ordinal referring to something currently presented. This is the case
    // the action table cannot serve at all: "the second one" names a position
    // in a list that only the live environment knows.
    re: /\b(the\s+)?(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last|\d{1,2}(st|nd|rd|th))\b.*\b(one|result|link|item|option|row|entry)\b|\b(open|click|pick|choose|select)\b.*\b(the\s+)?(first|second|third|fourth|fifth|last|\d{1,2}(st|nd|rd|th))\b/i,
  },
  {
    verb: 'BACK',
    re: /\b(go|take me|head)\s+back\b|\bback to the (previous|last)\b|\bprevious (page|screen|view)\b/i,
  },
  {
    verb: 'SCROLL',
    re: /\bscroll\b|\b(go|jump|take me) to the (top|bottom)\b/i,
  },
  {
    verb: 'OBSERVE',
    // Asking WHAT IS PRESENT. Generalised after a live miss: "what are the top
    // items on this page" fell through to the brain, which told the user to
    // rephrase as "what's on my screen" — precisely the make-the-user-learn-a-
    // phrase failure the product spec forbids.
    //
    // Kept as a SHAPE, not a phrase list. It recognises two things only:
    //   (a) a question about a countable-thing noun, where "thing" is any word
    //       people use for an item on a screen, and
    //   (b) a question about what is present in the current context.
    // The nouns are generic UI vocabulary, not product vocabulary, and the
    // primitive resolves the actual targets against the live environment.
    re: new RegExp(
      // (a) "what/which/list/show ... <thing-noun>"
      String.raw`\b(what|which|list|show me|tell me)\b[^.?!]{0,40}\b(links?|buttons?|fields?|inputs?|options?|tabs?|choices|items?|results?|entries|rows|headlines?|posts?|stories|things)\b`
      + '|'
      // (b) "what's on/in this page|screen|window|tab|here"
      + String.raw`\bwhat('?s| is| are)\b[^.?!]{0,30}\b(on|in)\b[^.?!]{0,15}\b(this|the|my)\b[^.?!]{0,10}\b(page|screen|window|tab)\b`
      + '|'
      + String.raw`\bwhat('?s| is)\s+(here|open|showing|visible)\b`,
      'i',
    ),
  },
  {
    verb: 'READ',
    re: /\bread (this|the|it)\b|\bwhat does (this|it|the page) say\b|\b(text|contents?) of (this|the page)\b/i,
  },
  {
    verb: 'SWITCH',
    re: /\b(switch|go|move|take me) to (the )?(other|previous|next|last|first|second)\s+(tab|window)\b|\b(other|previous) (tab|window)\b/i,
  },
];

/** Which primitive shape, if any, this goal is. Null when none applies. */
export function primitiveShapeOf(text) {
  const t = String(text || '');
  for (const s of SHAPES) if (s.re.test(t)) return s.verb;
  return null;
}

/**
 * Should a primitive handle this goal instead of the action table?
 *
 * Returns { prefer:false } unless a structured modality is genuinely live —
 * the whole justification is that the primitive can address the target exactly
 * while the table is guessing, and that justification disappears when there is
 * nothing structured to address.
 *
 * @param {string} goalText
 * @param {object} [opts] { dom, uia, vision } — modalities the caller permits
 * @returns {Promise<{prefer:boolean, verb?:string, modality?:string, reason:string}>}
 */
export async function shouldPreferPrimitive(goalText, opts = {}) {
  const verb = primitiveShapeOf(goalText);
  if (!verb) return { prefer: false, reason: 'not_primitive_shaped' };

  const env = await discoverEnvironment(makeDeps(opts)).catch(() => null);
  if (!env) return { prefer: false, reason: 'environment_unknown' };

  // Structure only. Vision alone is NOT sufficient justification to override a
  // deterministic match: pixels are inference, and the action table's guess is
  // at least fast and cheap. The primitive earns precedence by being exact.
  const structured = env.modalities.includes(MODALITY.DOM) || env.modalities.includes(MODALITY.UIA);
  if (!structured) return { prefer: false, reason: 'no_structured_modality' };

  return {
    prefer: true,
    verb,
    modality: env.modalities.includes(MODALITY.DOM) ? MODALITY.DOM : MODALITY.UIA,
    reason: 'structured_modality_can_address_target_exactly',
  };
}
