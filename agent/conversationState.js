// ─────────────────────────────────────────────────────────────────────────────
// agent/conversationState.js — GENERAL conversation working-memory + reference
// resolution. Replaces per-phrase regex hacks (bareLocation/recentlyWeather in
// server.js, and the total absence of any cross-turn action state) with ONE
// mechanism: track the active topic, an ordered history of mentioned entities
// (location/person/channel), and a single pending action awaiting confirmation
// or still being amended across turns.
//
// This is WORKING memory only (per SAMMY_REBUILD_SPEC.md §5 memory taxonomy) —
// in-process, per session (storageKey), never written to disk. Restarting the
// server clears it, same as core/permissions.js session-scope grants.
// ─────────────────────────────────────────────────────────────────────────────

const SESSION_TTL_MS = 15 * 60_000;      // whole session resets after 15 min idle
const ENTITY_MAX_AGE_MS = 10 * 60_000;   // an entity is only "recent" for 10 min
const PENDING_MAX_AGE_MS = 5 * 60_000;   // a pending action expires after 5 min unconfirmed
const HISTORY_CAP = 8;                   // how many past values of one entity type to keep
const RETRY_MAX_AGE_MS = 5 * 60_000;     // same window as pending — stale after this
export const GOAL_TIERS = ['primary', 'secondary', 'background', 'interrupted', 'long-term', 'hidden'];
const GOAL_TIER_MAX_AGE_MS = {
  primary: 30 * 60_000,
  secondary: 30 * 60_000,
  background: 60 * 60_000,
  interrupted: 60 * 60_000,
  'long-term': 4 * 60 * 60_000,
  hidden: 20 * 60_000,
};
// Bound: this Map lives for the whole process lifetime, keyed by storageKey (one
// entry per distinct account/installation ever seen). Fine at the current local-
// install scale (~1 storageKey per running process); a shared hosted process
// serving many accounts needs a hard cap so idle accounts don't accumulate
// forever (docs/sammy-build/03-REQUIREMENTS-REGISTRY.md ORCH-002). Eviction is
// least-recently-updated, checked on every new-key insert — O(n) but n is capped.
const MAX_SESSIONS = 5000;

const sessions = new Map(); // storageKey -> state

function freshState() {
  return {
    updatedAt: Date.now(),
    topic: null,              // { name, at }
    entities: {},             // type -> [{ value, at, ...extra }]
    pendingTasks: [],         // [{ id, actionId, steps, summary, slots, createdAt }, ...]
    goals: [],                // [{ id, text, tier, ... }] tier-aware live goals
    retryCandidate: null,     // last failed compound plan's broken steps, for 'retry'
  };
}

function evictOldestIfFull() {
  if (sessions.size < MAX_SESSIONS) return;
  let oldestKey = null, oldestAt = Infinity;
  for (const [k, s] of sessions) {
    if (s.updatedAt < oldestAt) { oldestAt = s.updatedAt; oldestKey = k; }
  }
  if (oldestKey != null) sessions.delete(oldestKey);
}

function getState(key) {
  const k = key || '_default';
  let s = sessions.get(k);
  if (!s || Date.now() - s.updatedAt > SESSION_TTL_MS) {
    evictOldestIfFull();
    s = freshState();
    sessions.set(k, s);
  }
  return s;
}

function touch(s) { s.updatedAt = Date.now(); }

// ── Topic ─────────────────────────────────────────────────────────────────
// `meta` carries small sub-mode state for the active topic (e.g. weather's
// "was this a tomorrow-forecast question?") so a follow-up that only corrects
// ONE slot (the city) doesn't silently reset the others (which day) — the
// same "evolving task, not independent messages" principle as pendingAction.
export function setTopic(key, name, meta = {}) {
  const s = getState(key);
  s.topic = { name, at: Date.now(), meta };
  touch(s);
}
export function getTopic(key, maxAgeMs = ENTITY_MAX_AGE_MS) {
  const s = getState(key);
  if (!s.topic || Date.now() - s.topic.at > maxAgeMs) return null;
  return s.topic.name;
}
export function getTopicMeta(key, maxAgeMs = ENTITY_MAX_AGE_MS) {
  const s = getState(key);
  if (!s.topic || Date.now() - s.topic.at > maxAgeMs) return null;
  return s.topic.meta || {};
}

// ── Entities (ordered history, for "first place" / "the other one" / "last") ─
export function pushEntity(key, type, value, extra = {}) {
  const s = getState(key);
  if (!s.entities[type]) s.entities[type] = [];
  const list = s.entities[type];
  // don't duplicate the same value back-to-back (repeated confirmations)
  const last = list[list.length - 1];
  if (!last || last.value !== value) {
    list.push({ value, at: Date.now(), ...extra });
    if (list.length > HISTORY_CAP) list.shift();
  } else {
    last.at = Date.now();
  }
  touch(s);
}
export function getLastEntity(key, type, maxAgeMs = ENTITY_MAX_AGE_MS) {
  const s = getState(key);
  const list = s.entities[type];
  if (!list?.length) return null;
  const e = list[list.length - 1];
  if (Date.now() - e.at > maxAgeMs) return null;
  return e;
}
function getEntityHistory(key, type) {
  return getState(key).entities[type] || [];
}

const ORDINAL_INDEX = { first: 0, second: 1, third: 2, fourth: 3 };
// Resolve "first place" / "the other one" / "last one" / "second one" against
// the recorded history for that entity type. Returns the matched entry or null.
export function resolveOrdinal(key, type, word) {
  const list = getEntityHistory(key, type);
  if (!list.length) return null;
  const w = (word || '').toLowerCase();
  if (w === 'last' || w === 'latest' || w === 'current') return list[list.length - 1];
  if (w === 'other' || w === 'previous') return list.length >= 2 ? list[list.length - 2] : null;
  if (w in ORDINAL_INDEX) return list[ORDINAL_INDEX[w]] ?? null;
  return null;
}
// Detects an ordinal/positional reference in free text ("first place", "the
// other one", "second one", "last city"). General — not tied to weather.
export function matchOrdinalReference(text) {
  const m = (text || '').match(/\b(first|second|third|fourth|last|latest|other|previous)\b(?:\s+(?:place|one|city|location|option|result|contact))?/i);
  return m ? m[1].toLowerCase() : null;
}

// ── Pronoun substitution — general reference resolution for "her"/"him"/"them"
// against the most recently mentioned person. Only substitutes when a recent
// person entity actually exists; otherwise leaves the text untouched so the
// downstream engine can honestly fail to resolve it instead of guessing wrong.
const PRONOUN_RE = /\b(her|him|them)\b/i;
export function substitutePronoun(key, text) {
  if (!PRONOUN_RE.test(text || '')) return text;
  const person = getLastEntity(key, 'person');
  if (!person) return text;
  return text.replace(PRONOUN_RE, person.value);
}

// ── Pending tasks — MULTIPLE actions can be awaiting confirmation/amendment at
// once (e.g. "send hi to Mom" AND "lock my screen" in the same conversation),
// each independently amendable, confirmable, or cancellable without mixing.
// Keyed by actionId when given: a second turn about the SAME action type
// (e.g. another whatsapp_send) amends the existing pending task in place
// (the "evolving task" behavior); an action of a DIFFERENT type becomes a
// second, independent pending task rather than overwriting the first.
export function upsertPendingTask(key, { actionId = null, steps, summary, slots = {} }) {
  const s = getState(key);
  if (!s.pendingTasks) s.pendingTasks = [];
  const idx = actionId ? s.pendingTasks.findIndex(t => t.actionId === actionId) : -1;
  const task = {
    id: idx >= 0 ? s.pendingTasks[idx].id : `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    actionId, steps, summary, slots, createdAt: Date.now(),
  };
  if (idx >= 0) s.pendingTasks[idx] = task; else s.pendingTasks.push(task);
  touch(s);
  return task;
}
export function getPendingTasks(key, maxAgeMs = PENDING_MAX_AGE_MS) {
  const s = getState(key);
  if (!s.pendingTasks) return [];
  const fresh = s.pendingTasks.filter(t => Date.now() - t.createdAt <= maxAgeMs);
  if (fresh.length !== s.pendingTasks.length) { s.pendingTasks = fresh; touch(s); }
  return fresh;
}
export function clearPendingTask(key, id) {
  const s = getState(key);
  if (!s.pendingTasks) return;
  s.pendingTasks = s.pendingTasks.filter(t => t.id !== id);
  touch(s);
}
export function clearAllPendingTasks(key) {
  const s = getState(key);
  s.pendingTasks = [];
  touch(s);
}
// ── NL confirmation / cancellation phrase detection ─────────────────────────
// General intent classes, not per-command phrasing.
export function isConfirmationPhrase(text) {
  const t = (text || '').trim();
  if (!t) return false;
  // Exact-match fast path — the common, unambiguous short confirmations.
  // "okay"/"ok"/"ys" (a common fast-typed slip for "yes") added live
  // (2026-07-22): both were confirmed missing a real user's actual usage —
  // "OKAY" alone and "YS" alone fell all the way through to the general chat
  // brain instead of confirming a pending offer, and the brain then
  // improvised (see the fake "opened WhatsApp"/"opened a search" bug this
  // fixed alongside in server.js).
  if (/^\s*(do it|send it|go ahead|yes|yeah|yep|yup|ys|ok|okay|confirm|okay,?\s*do it|please do|sure,?\s*send it|proceed)\s*[!.]?\s*$/i.test(t)) return true;
  // Tolerant path (live bug, 2026-07-20): "ALWASYA YES DONT ASK ME" (typo'd
  // "always yes, don't ask me [again]") did NOT match the exact-phrase list
  // above, so it fell through to the general chat brain — which has no
  // execution access and fabricated a fake "already done" response instead
  // of actually confirming and running the pending plan. A real Rule Zero
  // violation, live. A message with a clear yes-word plus extra words
  // ("always", "don't ask me") must still count as a real confirmation — but
  // ONLY when there's no qualifying/negating word anywhere in it, so a real
  // partial amendment ("yes but skip spotify") is correctly NOT swallowed
  // into a blanket yes here.
  // BUG FIX (2026-07-22 audit): "no problem, do it" is an ordinary, common
  // way to say yes — "no problem" is an agreement idiom, not a negation.
  // The bare "no" qualifier-word check below used to catch it and refuse to
  // confirm an otherwise-unambiguous "do it", the same root cause (a
  // keyword list matching a word that's part of an idiom, not a real
  // qualifier) already fixed for other phrases in this file. Strip the
  // idiom BEFORE splitting into words so its "no" never reaches the
  // qualifier check, while a genuine standalone "no" elsewhere in the
  // message ("no, don't do it") still correctly counts as one.
  const qualifierText = t.toLowerCase().replace(/\bno\s+problem\b/g, '');
  const words = t.toLowerCase().replace(/[!.,]/g, ' ').split(/\s+/).filter(Boolean);
  const qualifierWords = qualifierText.replace(/[!.,]/g, ' ').split(/\s+/).filter(Boolean);
  const hasYesWord = words.some((w) => ['yes', 'yeah', 'yep', 'yup', 'confirm', 'proceed'].includes(w));
  const hasGoAheadPhrase = /\bgo\s*ahead\b/i.test(t) || /\bdo\s*it\b/i.test(t);
  // CRITICAL BUG FIX (2026-07-31 audit, docs/sammy-build/61 — found while
  // re-verifying this function after the WhatsApp `looksLikeSendConfirm`
  // incident in docs/sammy-build/60): "don't do it", "won't do it", "can't
  // do it, cancel", "never do it", "don't go ahead" — real, unambiguous
  // DECLINES of a pending action — were all reading as CONFIRMATIONS.
  // hasGoAheadPhrase correctly fires on the "do it"/"go ahead" substring
  // buried inside these (it has to — "okay do it" must still confirm), but
  // the qualifier guard meant to catch a NEGATED "do it"/"go ahead" only
  // recognized the bare words "no"/"not" — not any contraction negation
  // ("don't", "won't", "can't", "doesn't", "never", "nope", "nah", "stop",
  // "cancel", "hold on/off/up"). This is the EXACT SAME gap already found and
  // fixed for `looksLikeSendConfirm`/`isCancelPhrase`'s send-specific checks
  // in docs/sammy-build/60, just never mirrored into THIS function, which is
  // the GENERAL confirmation gate every pending action (not just WhatsApp)
  // relies on, and which server.js ALSO OR's directly into the WhatsApp send
  // gate (`isConfirmationPhrase(message) || looksLikeSendConfirm`) — so this
  // bug alone was enough to re-open the identical real-world incident
  // (verified: with a pending whatsapp_confirm_send, "don't do it" made
  // `isConfirmationPhrase` return true even though `looksLikeSendConfirm`
  // itself was already correctly false, and the OR let it through). Reuses
  // the identical negation vocabulary as server.js's NEGATION_RE / this
  // file's own isCancelPhrase send-negation check below, so all three stay
  // in lockstep instead of drifting into three separate word lists.
  const NEGATION_QUALIFIER_RE = /\b(?:don'?t|do\s+not|doesn'?t|didn'?t|won'?t|wouldn'?t|can'?t|cannot|shouldn'?t|never|nope|nah|stop|cancel|hold\s*(?:on|off|up))\b/i;
  const hasQualifier = qualifierWords.some((w) => ['but', 'except', 'instead', 'not', 'no', 'actually', 'wait', 'unless', 'without'].includes(w))
    || NEGATION_QUALIFIER_RE.test(qualifierText);
  return (hasYesWord || hasGoAheadPhrase) && !hasQualifier;
}
// A fixed list of cancel/filler words and connectors — if the WHOLE message
// is made up only of these (in any order/combination, comma or space
// separated), it's a cancel. Generalizes past the old fixed-shape regex,
// which needed every new combination ("cancel all", "no, cancel that",
// "never mind, cancel") added by hand as its own alternative — found live:
// "never mind, cancel" (two cancel-ish phrases chained together, a natural
// thing to say) didn't match any single alternative and fell through to
// being treated as a literal amendment to whatever was pending.
const CANCEL_TOKENS = new Set([
  'no', 'cancel', 'nevermind', 'never', 'mind', 'stop', "don't", 'dont', 'do', 'it', 'that',
  'forget', 'hold', 'on', 'off', 'up', 'wait', 'all', 'everything', 'both', 'please', 'okay', 'ok',
  'nope', 'nah',
]);
export function isCancelPhrase(text) {
  const t = (text || '').trim();
  if (!t) return false;
  if (/^\s*no\s*[!.]?\s*$/i.test(t)) return true;
  const words = t.toLowerCase().replace(/[!.,]/g, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return false;
  // BUG FIX (2026-07-22 audit): only the bare "cancel" was recognized, not
  // "cancelled"/"canceling"/"canceled" — a plausible one-word reply to
  // "want me to send this?" ("cancelled") wasn't matching at all.
  // BUG FIX (2026-07-31, docs/sammy-build/60): "nope"/"nah" (extremely
  // common one-word declines) and "hold on/off/up" (a common "wait, don't"
  // idiom) weren't recognized as real cancel words at all.
  const hasRealCancelWord = words.some(w => ['cancel', 'cancelled', 'canceled', 'canceling', 'cancelling', 'nevermind', 'stop', 'forget', 'nope', 'nah'].includes(w) || (w === 'never' && words.includes('mind')) || (w === 'hold' && (words.includes('on') || words.includes('off') || words.includes('up'))));
  if (hasRealCancelWord && words.every(w => CANCEL_TOKENS.has(w) || ['cancelled', 'canceled', 'canceling', 'cancelling'].includes(w))) return true;
  // CRITICAL FIX (2026-07-31, docs/sammy-build/60 — see docs/sammy-build/59
  // for the real incident this closes the loop on): a genuine decline of a
  // pending WhatsApp send — "no dont send it, ill do it myself" — was
  // misread as a CONFIRMATION by server.js's separate `looksLikeSendConfirm`
  // heuristic (now fixed alongside this), and a real message really was
  // sent. That heuristic no longer false-positives, but this function ALSO
  // failed to recognize the same message as an explicit cancel (the
  // whole-message-only check above requires EVERY word to be filler —
  // "ill"/"myself" aren't filler tokens, so it never matched), which would
  // have left the pending send stuck in limbo instead of cleanly cancelled.
  // Recognize the specific, safety-critical shape directly: a negation word
  // ANYWHERE in the message (before, after, or interleaved with "send" — not
  // just a leading "no") combined with the word "send" itself. Deliberately
  // narrow — tied to "send" specifically, not "any negation word cancels
  // anything" — so this can't swallow an unrelated amendment like "no wait,
  // change it to 6" (server.js's AMENDMENT_RE), which never mentions "send".
  // "no problem, send it" is excluded (an idiom, not a negation — the same
  // carve-out isConfirmationPhrase's own qualifier check already makes).
  if (/\bsend\b/i.test(t)) {
    const negationCheck = t.toLowerCase().replace(/\bno\s+problem\b/g, '');
    if (/\b(?:don'?t|do\s+not|doesn'?t|didn'?t|won'?t|wouldn'?t|can'?t|cannot|shouldn'?t|no|not|never|nope|nah|stop|cancel|wait)\b/i.test(negationCheck)) {
      return true;
    }
  }
  // GENERALIZATION (2026-07-31 audit, docs/sammy-build/61): the branch above
  // was tied to "send" specifically because that's the exact word the real
  // incident (docs/sammy-build/59) involved — but the SAME "genuine decline
  // stuck in limbo" gap exists for every OTHER pending action type too,
  // which confirm via the generic "do it"/"go ahead" phrasing, not "send"
  // (e.g. "don't do it" for a pending lock/delete_scene/kill_process/vision
  // goal). Found live during this audit: isConfirmationPhrase() itself had a
  // matching bug (fixed above it in this file — "don't do it" was reading as
  // a CONFIRM); once that's fixed, "don't do it" correctly stops confirming,
  // but without this mirrored branch it would still fall through to neither
  // confirm NOR cancel, leaving the pending task alive instead of cleanly
  // cancelled. Deliberately narrow the same way the "send" branch is — tied
  // to the actual "do it"/"go ahead" confirm phrase, not "any negation word
  // cancels anything" — so "no wait, change it to 6" (server.js's
  // AMENDMENT_RE) still isn't swallowed here.
  if (/\bgo\s*ahead\b/i.test(t) || /\bdo\s*it\b/i.test(t)) {
    const negationCheck = t.toLowerCase().replace(/\bno\s+problem\b/g, '');
    if (/\b(?:don'?t|do\s+not|doesn'?t|didn'?t|won'?t|wouldn'?t|can'?t|cannot|shouldn'?t|no|not|never|nope|nah|stop|cancel|wait)\b/i.test(negationCheck)) {
      return true;
    }
  }
  return false;
}
// Test-only: force-clear all sessions (used by the scenario tests so runs don't bleed into each other).
export function _resetAll() { sessions.clear(); }
export function _dump(key) { return getState(key); }

export function setActiveEnvironment(storageKey, env) {
  // Store the active environment for the given storageKey
  const state = getState(storageKey);
  state.activeEnvironment = env;
  state.updatedAt = Date.now();
};

export function getActiveEnvironment(storageKey) {
  const state = getState(storageKey);
  return state.activeEnvironment;
};


// ── Goals (tier-aware live goals) ───────────────────────────────────────────
export function upsertGoal(key, goal) {
  const s = getState(key);
  if (!s.goals) s.goals = [];
  const {
    id = null, text, tier = 'secondary', why = null, alternatives = [],
    confidence = 0.5, evidence = [], missingInfo = [], dependencies = [],
    nextExpectedAction = null, confirmed = tier !== 'hidden',
  } = goal;
  if (!GOAL_TIERS.includes(tier)) throw new Error(`unknown goal tier: ${tier}`);
  const idx = id ? s.goals.findIndex(g => g.id === id) : -1;
  const record = {
    id: idx >= 0 ? s.goals[idx].id : `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    text, tier, why, alternatives, confidence, evidence, missingInfo, dependencies,
    nextExpectedAction, confirmed,
    startedAt: idx >= 0 ? s.goals[idx].startedAt : Date.now(),
    lastUpdatedAt: Date.now(),
  };
  if (idx >= 0) s.goals[idx] = record; else s.goals.push(record);
  touch(s);
  return record;
}

export function confirmGoal(key, id, newTier = 'background') {
  const s = getState(key);
  const g = (s.goals || []).find(x => x.id === id);
  if (!g) return null;
  if (!GOAL_TIERS.includes(newTier)) throw new Error(`unknown goal tier: ${newTier}`);
  g.confirmed = true;
  g.tier = newTier;
  g.lastUpdatedAt = Date.now();
  touch(s);
  return g;
}

export function clearGoal(key, id) {
  const s = getState(key);
  if (!s.goals) return;
  s.goals = s.goals.filter(g => g.id !== id);
  touch(s);
}

export function getGoals(key, { tier = null } = {}) {
  const s = getState(key);
  if (!s.goals) return [];
  const now = Date.now();
  const fresh = s.goals.filter(g => now - g.lastUpdatedAt <= (GOAL_TIER_MAX_AGE_MS[g.tier] ?? 30 * 60_000));
  if (fresh.length !== s.goals.length) { s.goals = fresh; touch(s); }
  const filtered = tier ? fresh.filter(g => g.tier === tier) : fresh;
  return [...filtered].sort((a, b) => GOAL_TIERS.indexOf(a.tier) - GOAL_TIERS.indexOf(b.tier));
}

export function getPrimaryGoal(key) {
  const goals = getGoals(key, { tier: 'primary' });
  return goals[0] || getGoals(key, { tier: 'secondary' })[0] || null;
}

// ── Retry candidate ─────────────────────────────────────────────────────────
export function setRetryCandidate(key, { steps, reason }) {
  const s = getState(key);
  s.retryCandidate = { steps, reason, at: Date.now() };
  touch(s);
}
export function getRetryCandidate(key, maxAgeMs = RETRY_MAX_AGE_MS) {
  const s = getState(key);
  if (!s.retryCandidate || Date.now() - s.retryCandidate.at > maxAgeMs) return null;
  return s.retryCandidate;
}
export function clearRetryCandidate(key) {
  const s = getState(key);
  s.retryCandidate = null;
  touch(s);
}
