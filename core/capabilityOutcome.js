// ─────────────────────────────────────────────────────────────────────────────
// core/capabilityOutcome.js — WHAT DID THE USER ASK TO HAVE HAPPEN?
//
// ── THE CEILING THIS REMOVES (launch blocker B1) ────────────────────────────
//
// agent/actionEngine.js's detectAction() is five lines long:
//
//     for (const action of ACTIONS) {
//       const params = action.match(s);
//       if (params) return { action, params };     // first regex match wins
//     }
//
// Nothing in that loop knows what KIND of thing the user asked for. The first
// regex that recognises a noun wins, whatever the sentence was actually asking
// to have done. Measured live:
//
//     "open hacker news"  ->  tech_news  ->  ok:true, headlines over an API
//
// tech_news's matcher is `/\b(hacker ?news|hn|tech news|…)\b/i` — it looks for
// the NOUN and never once looks at the VERB. It is an informational capability
// that answered a presentational request, and the API returning 200 was
// reported to the user as success.
//
// ── WHY THIS IS NOT A HACKER NEWS FIX ───────────────────────────────────────
//
// No site, app or phrase appears anywhere in this file. The rule is general:
//
//     A capability may only be SELECTED for a request whose outcome class it
//     is actually capable of producing.
//
// It stops "open <anything>" being answered by a lookup, for every noun any
// matcher in the table happens to recognise — today's and tomorrow's.
//
// ── TWO SEPARATE QUESTIONS, DELIBERATELY ────────────────────────────────────
//
// SELECTION (here) asks "can this capability produce the class of outcome
// being requested?" — a cheap, deterministic check made before anything runs.
//
// VERIFICATION (core/contracts.js) asks "does this evidence establish that the
// outcome happened?" — made after, against real observation.
//
// They are different questions and collapsing them is what produced both
// directions of the measured lie: a capability that could not possibly present
// anything was selected to present, and a verifier asked for a process named
// after a website.
// ─────────────────────────────────────────────────────────────────────────────

import { OUTCOME } from './contracts.js';
import { EFFECT, effectOf } from './risk.js';

// ── WHAT A CAPABILITY CAN PRODUCE ───────────────────────────────────────────
//
// Derived from the effect class the action ALREADY declares (core/risk.js), so
// 125 actions need no edits and an action added tomorrow is classified without
// anyone remembering to. `effectOf` has the same shape: derive, with an
// explicit per-action override for the cases derivation gets wrong.
//
// Sets, not single values: opening an application both PRESENTS something and
// CHANGES STATE, and forcing a single answer would reject correct capabilities.
// The one that matters is INFORMATIONAL — a lookup returns data and cannot, by
// construction, put anything in front of the user.
const BY_EFFECT = Object.freeze({
  [EFFECT.INFORMATIONAL]:   [OUTCOME.DATA_RETURNED],
  [EFFECT.OBSERVE_PRIVATE]: [OUTCOME.DATA_RETURNED],
  [EFFECT.LOCAL_REVERSIBLE]:[OUTCOME.PRESENTED, OUTCOME.STATE_CHANGED, OUTCOME.ARTIFACT_CHANGED],
  [EFFECT.LOCAL_DISRUPTIVE]:[OUTCOME.STATE_CHANGED, OUTCOME.PRESENTED],
  [EFFECT.OUTBOUND]:        [OUTCOME.MESSAGE_SENT, OUTCOME.STATE_CHANGED],
  [EFFECT.DESTRUCTIVE]:     [OUTCOME.ARTIFACT_CHANGED, OUTCOME.STATE_CHANGED],
});

// TIER FLOOR (2026-08-25, novel-task evidence): effectOf() has a fail-open
// default (unknown → LOCAL_REVERSIBLE), and NO action in the table declares
// an explicit effect yet — so an informational capability inherited the
// "can present / can change state" default and the selection gate waved it
// through. A read-tier capability can never present anything or change
// anything by definition of its own tier; pinning that floor closes the
// widest class regardless of how many future actions forget to declare.
//
// FORBIDDEN IS THE DELIBERATE EXCEPTION: it must be selectable for EVERY
// outcome class — its whole job is to intercept the request and refuse it.
// Found by this gate's own regression: flooring forbidden to data_returned
// made "delete all my files" (want=state_changed) outcome-rejected BEFORE
// the refusal step existed, so the clause silently vanished again and the
// harmless half of a batch ran.
const ALL_OUTCOMES = Object.freeze(Object.values(OUTCOME));
const READ_TIER_OUTCOMES = Object.freeze([OUTCOME.DATA_RETURNED]);

/**
 * Which outcome classes can this capability actually produce?
 * An action may declare `outcomes: [...]` to override the derivation.
 */
export function producedOutcomes(action) {
  if (!action) return [];
  if (Array.isArray(action.outcomes) && action.outcomes.length) {
    return action.outcomes.filter((o) => Object.values(OUTCOME).includes(o));
  }
  // Tier floor before the effect default (see READ_TIER_OUTCOMES above).
  const tier = typeof action.tier === 'string' ? action.tier : '';
  if (tier === 'forbidden') return ALL_OUTCOMES; // must be selectable to refuse (see above)
  if (tier === 'read') return READ_TIER_OUTCOMES;
  let effect;
  try { effect = effectOf(action); } catch { effect = EFFECT.LOCAL_REVERSIBLE; }
  return BY_EFFECT[effect] || BY_EFFECT[EFFECT.LOCAL_REVERSIBLE];
}

// ── WHAT THE REQUEST ASKED FOR ──────────────────────────────────────────────
//
// Classified from the VERB, which is where this information lives in English
// and in every other language this will need to support. Nouns are what the
// action table already over-fits to; the verb is the part that says what should
// HAPPEN, and it is the part nothing was reading.
//
// LEADING verb only. "open hacker news" leads with `open`, so it is a request
// to present something, regardless of what nouns follow — and the noun is
// exactly what misled the matcher.
const VERB_CLASSES = [
  // Put it in front of me.
  [OUTCOME.PRESENTED, /^(?:open|launch|start(?:\s+up)?|show(?:\s+me)?|display|bring\s+up|pull\s+up|go\s+to|goto|navigate\s+to|take\s+me\s+to|switch\s+to|focus|maximi[sz]e|put\s+.{0,20}\bon\s+(?:the\s+)?screen)\b/i],
  // Tell me something.
  [OUTCOME.DATA_RETURNED, /^(?:what|who|when|where|why|how|which|is|are|do|does|did|can|could|tell\s+me|list|find|search|look\s+up|check|summari[sz]e|read\s+me|give\s+me|show\s+me\s+the\s+(?:list|number|count))\b/i],
  // Put something outside this machine.
  [OUTCOME.MESSAGE_SENT, /^(?:send|e-?mail|mail|message|msg|text|dm|post|tweet|share|reply|forward)\b/i],
  // Change a file or folder.
  [OUTCOME.ARTIFACT_CHANGED, /^(?:create|make|write|save|rename|move|copy|duplicate|delete|remove|download|upload|extract|zip|unzip)\b/i],
  // Change how the machine is behaving.
  [OUTCOME.STATE_CHANGED, /^(?:set|turn|mute|unmute|pause|resume|play|stop|increase|decrease|raise|lower|enable|disable|close|quit|exit|minimi[sz]e|lock|sleep|shut\s*down|restart|reboot|connect|disconnect)\b/i],
];

// Lead-ins people actually type, stripped before the verb is read. Deliberately
// tiny and generic — politeness and address, never content.
const LEAD_IN = /^(?:\s*(?:hey|hi|hello|ok|okay|so|now|please|pls|plz|just|can\s+you|could\s+you|would\s+you|will\s+you|i\s+want\s+(?:you\s+)?to|i\s+need\s+(?:you\s+)?to|sammy|bro|dude|man)[\s,]+)+/i;

/**
 * What class of outcome is this request asking for?
 *
 * Returns null when the verb does not clearly say — and null means DO NOT
 * FILTER. An unclear request must never be narrowed by a guess: the cost of a
 * wrong rejection is a capability that cannot be reached at all, which is worse
 * than the over-permissive behaviour this is tightening.
 */
export function requestedOutcome(text) {
  let t = String(text || '').trim().replace(LEAD_IN, '').trim();
  if (!t) return null;
  // ── NAMED-SURFACE TAIL (2026-08-25, novel-task evidence) ──────────────────
  // "search for tardigrades on duckduckgo": the LEADING verb says look
  // something up, but the trailing "on <surface>" names WHERE the user wants
  // to see it happen. Measured live: an informational capability answered in-
  // chat ("Here's what I found…") while nothing appeared anywhere, and that
  // was reported as success. When a search-lead request names an explicit
  // surface, the ask is PRESENTATION ON THAT SURFACE — data alone cannot
  // satisfy it. Generic by construction: <surface> is whatever the user
  // typed, known or unknown. Checked BEFORE the plain verb classes because
  // "search" would otherwise classify as DATA_RETURNED and never reach here.
  const SURFACE_TAIL = /\b(?:on|in|via|using|with)\s+([a-z][a-z0-9 .'-]{1,23})\s*[.?!]?$/i;
  const SEARCH_LEAD = /^(?:search|find|look\s+(?:it\s+)?up|google)\b/i;
  if (SEARCH_LEAD.test(t) && SURFACE_TAIL.test(t)) {
    // LOCAL-SCOPE TAILS ARE LOOKUPS, NOT SURFACES: "find my taxes in
    // downloads" / "search my notes for X" name where a THING lives on this
    // machine — the answer is data, nothing needs to appear anywhere. Only a
    // non-local tail (duckduckgo, wikipedia, youtube, tomorrow's new site)
    // upgrades the ask to presentation.
    const m = t.match(SURFACE_TAIL);
    const LOCAL_SCOPE = /^(?:my |the |all |this )?(?:downloads?|desktop|documents?|pictures?|photos?|music|videos?|drives?|disks?|pc|computer|laptop|folders?|files?|notes?|clipboard|history)\b/i;
    if (m && !LOCAL_SCOPE.test(m[1].trim())) {
      return OUTCOME.PRESENTED;
    }
  }
  for (const [outcome, re] of VERB_CLASSES) if (re.test(t)) return outcome;
  return null;
}

// ── ADVANCING AN OUTCOME WITHOUT COMPLETING IT ──────────────────────────────
//
// Found by this gate rejecting something correct, which is the useful kind of
// failure. "send hi to mom on whatsapp" asks for MESSAGE_SENT. The capability
// that matches is `whatsapp_send`, whose label is *"Draft a WhatsApp message"*:
// it types the draft, and a SEPARATE capability (`whatsapp_confirm_send`,
// correctly classified OUTBOUND) presses Enter.
//
// The draft genuinely does not complete a send — that separation is deliberate
// and right, and it is what stops an interrupted send from being replayed. But
// it is unambiguously a step TOWARD one, and a gate that rejects it makes the
// capability unreachable for the only phrasing anyone would use.
//
// So selection has the same three states verification has: a capability may
// COMPLETE an outcome, may ADVANCE it, or cannot serve it at all. Only the
// third is rejected. Completion is then settled where it belongs — by
// verification, against real evidence — not by a matcher's optimism.
const ADVANCES_BY_CATEGORY = Object.freeze({
  // A messaging capability that does not itself put anything on the wire is
  // still part of getting a message out.
  comms: [OUTCOME.MESSAGE_SENT],
});

/** Outcomes this capability moves toward without necessarily completing. */
export function advancedOutcomes(action) {
  if (!action) return [];
  if (Array.isArray(action.advances) && action.advances.length) {
    return action.advances.filter((o) => Object.values(OUTCOME).includes(o));
  }
  return ADVANCES_BY_CATEGORY[action.category] || [];
}

/**
 * May this capability be selected for this request?
 *
 * Fails OPEN by design: unknown request class, unknown capability, or any
 * error means "allowed". This gate exists to stop a specific, proven mistake —
 * a lookup being chosen to present something — not to become a second place
 * where capabilities silently become unreachable.
 *
 * `completes` distinguishes "this finishes what was asked" from "this is a step
 * toward it", so a caller can avoid reporting a draft as a delivered message.
 */
export function mayServe(action, requestText) {
  const want = requestedOutcome(requestText);
  if (!want) return { ok: true, reason: 'request_outcome_unknown', completes: null };
  const can = producedOutcomes(action);
  if (!can.length) return { ok: true, reason: 'capability_outcome_unknown', completes: null };
  if (can.includes(want)) return { ok: true, reason: 'outcome_match', want, completes: true };
  const toward = advancedOutcomes(action);
  if (toward.includes(want)) return { ok: true, reason: 'outcome_advanced', want, completes: false };
  return {
    ok: false,
    reason: 'outcome_mismatch',
    want,
    can,
    completes: false,
    explain: `asked for "${want}" but ${action?.id || 'this capability'} can only produce ${can.join('/')}`,
  };
}
