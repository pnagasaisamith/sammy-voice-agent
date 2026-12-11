// ─────────────────────────────────────────────────────────────────────────────
// core/referents.js — the thing "the second one" is the second OF.
//
// ── THE DEFECT THIS EXISTS TO REMOVE ────────────────────────────────────────
// "Open the second one" resolved to open_app("second one"). "The one below it"
// span a vision loop until it stalled. "Play that" lost context. "Open the
// first one instead" lost the reference entirely.
//
// These look like four bugs in reference handling. They are one missing noun.
// Sammy had no representation of AN ORDERED SET IT HAD JUST PRESENTED, so
// there was nothing for an ordinal to index into. The reference layer was not
// broken — it was resolving against a world that contained no lists. Faced with
// nothing, the planner did the only thing left and treated "second one" as the
// literal name of an application.
//
// core/intelligence/recentEntities.js is a flat, de-duplicated MRU of things
// touched one at a time. It correctly grounds "that pdf". It cannot ground "the
// second one", because a set is not a sequence of individual touches: the
// ORDER is the information, and de-duplication destroys it.
//
// ── WHAT A FRAME IS ─────────────────────────────────────────────────────────
// One presentation: the results of a search, the files in a folder, the
// browsers that can satisfy a capability, the windows that are open, the
// options Sammy offered. Recorded whole, in order, with its provenance.
// References bind against the most recent frame that can answer them.
//
// ── WHY IT IS IN MEMORY AND EXPIRES ─────────────────────────────────────────
// "The second one" twenty minutes later refers to nothing, and resolving it
// against a forgotten list is worse than admitting the reference is stale — it
// acts confidently on the wrong thing. A restart clears it, which is correct:
// after a restart there is no "that".
//
// ── WHAT IT WILL NOT DO ─────────────────────────────────────────────────────
// It never guesses. An ordinal past the end of the list, a "that" with two
// equally recent candidates, a spatial reference with no anchor — each returns
// an explicit miss carrying WHY, so the caller can ask a real question instead
// of inventing a target. Every failure in the list above came from something
// inventing a target.
// ─────────────────────────────────────────────────────────────────────────────

/** What kind of set was presented. Not a closed list — callers may add. */
export const FRAME = Object.freeze({
  SEARCH_RESULTS: 'search_results',
  FILES: 'files',
  PROVIDERS: 'providers',
  WINDOWS: 'windows',
  TABS: 'tabs',
  OPTIONS: 'options',
});

/** How a reference was resolved. Reported, so a wrong bind is explainable. */
export const HOW = Object.freeze({
  ORDINAL: 'ordinal',
  ANAPHOR: 'anaphor',
  RELATIVE: 'relative',
  SELECTION: 'selection',
  ONLY_ONE: 'only_one',
});

const MAX_USERS = 500;
const MAX_FRAMES_PER_USER = 5;
const STALE_MS = Number(process.env.REFERENT_TTL_MS || 10 * 60_000);

/** storageKey -> [{ id, kind, query, items, source, verified, at, selectedIndex }] */
const _frames = new Map();

function evictIfNeeded() {
  while (_frames.size > MAX_USERS) {
    const oldest = _frames.keys().next().value;
    if (oldest === undefined) break;
    _frames.delete(oldest);
  }
}

function liveFrames(storageKey) {
  const all = _frames.get(storageKey);
  if (!all) return [];
  const now = Date.now();
  const live = all.filter((f) => now - f.at <= STALE_MS);
  if (live.length !== all.length) _frames.set(storageKey, live);
  return live;
}

/**
 * Record an ordered set Sammy has just presented, found, or offered.
 *
 * `verified` is the difference between "these are the results I actually read
 * off the page" and "these are what I expect to be there". A reference that
 * binds to an unverified item must be checked before it is acted on, and the
 * caller can only know to do that if this says so.
 *
 * @param {string} storageKey
 * @param {object} frame
 * @param {string} frame.kind     one of FRAME (or a caller's own)
 * @param {Array}  frame.items    [{ id, label, target, meta?, rect? }] — ORDER MATTERS
 * @param {string} [frame.query]  what produced it ("bairan", "Downloads")
 * @param {string} [frame.source] which subsystem observed it
 * @param {boolean}[frame.verified] observed for real, or inferred
 * @returns {object|null} the stored frame
 */
export function presentFrame(storageKey, { kind, items, query = null, source = null, verified = false } = {}) {
  if (!storageKey || !Array.isArray(items) || !items.length) return null;

  const clean = items
    .filter((it) => it && (it.label || it.target || it.id))
    .slice(0, 50)                       // a list nobody could refer into anyway
    .map((it, i) => ({
      index: i,
      id: it.id ?? `${kind}:${i}`,
      label: String(it.label ?? it.target ?? it.id ?? '').slice(0, 300),
      target: it.target ?? null,
      meta: it.meta ?? null,
      // Geometry, when the observer had it. Spatial references are only
      // honest when something actually knows where things are.
      rect: it.rect && Number.isFinite(it.rect.y) ? it.rect : null,
    }));
  if (!clean.length) return null;

  const frame = {
    id: `${kind}:${Date.now().toString(36)}`,
    kind,
    query,
    source,
    verified: !!verified,
    items: clean,
    selectedIndex: null,
    at: Date.now(),
  };

  const existing = liveFrames(storageKey);
  // Newest first, bounded. A reference reaches for the most recent thing that
  // can answer it, so ordering here IS the resolution order.
  const next = [frame, ...existing].slice(0, MAX_FRAMES_PER_USER);
  _frames.delete(storageKey);
  _frames.set(storageKey, next);
  evictIfNeeded();
  return frame;
}

/**
 * Record which item was actually acted on.
 *
 * This is what makes "the one below it", "not that one" and "the first one
 * INSTEAD" resolvable: each of them is relative to a previous choice, and
 * without an anchor they are unanswerable rather than merely hard.
 */
export function recordSelection(storageKey, { frameId = null, index = null, id = null } = {}) {
  const frames = liveFrames(storageKey);
  if (!frames.length) return null;
  const frame = frameId ? frames.find((f) => f.id === frameId) : frames[0];
  if (!frame) return null;

  let i = Number.isInteger(index) ? index : null;
  if (i === null && id != null) {
    const found = frame.items.findIndex((it) => String(it.id) === String(id));
    i = found === -1 ? null : found;
  }
  if (i === null || i < 0 || i >= frame.items.length) return null;
  frame.selectedIndex = i;
  frame.at = Date.now();                // referring to it keeps it alive
  return frame.items[i];
}

/** The most recent frame, or the most recent of a kind. For callers and tests. */
export function currentFrame(storageKey, kind = null) {
  const frames = liveFrames(storageKey);
  if (!frames.length) return null;
  return kind ? (frames.find((f) => f.kind === kind) || null) : frames[0];
}

/** Forget everything presented to this user. Session end, or on request. */
export function clearFrames(storageKey) { _frames.delete(storageKey); }

/** Test seam. */
export function _size() { return _frames.size; }

// ── Reference resolution ────────────────────────────────────────────────────
// Deterministic shapes are resolved deterministically. That is not a regex
// catalogue: an ordinal IS an index, and treating "second" as a semantic
// mystery would be slower, less reliable and no more general. What must never
// happen — and what did happen — is a phrase like this reaching the ACTION
// table and being read as the name of an application.

// ORDINALS ONLY. The first version also mapped the CARDINALS — one, two,
// three — to indices, and that was wrong twice over.
//
// It broke the common case: in "the second one", the word `one` is a noun, and
// scanning these keys in object order matched `one` before `second`, so every
// "the Nth one" resolved to the FIRST item. Four checks failed on that single
// mistake, including "the ninth one" quietly returning result #1.
//
// And it was wrong in principle: "play two songs" does not mean "play the
// second song". A cardinal is a quantity, not a position, and a resolver that
// confuses the two will act on the wrong thing in exactly the cases where the
// user was being most precise.
const ORDINAL_WORDS = {
  first: 0, '1st': 0,
  second: 1, '2nd': 1,
  third: 2, '3rd': 2,
  fourth: 3, '4th': 3,
  fifth: 4, '5th': 4,
  sixth: 5, '6th': 5,
  seventh: 6, '7th': 6,
  eighth: 7, '8th': 7,
  ninth: 8, '9th': 8,
  tenth: 9, '10th': 9,
};

const miss = (reason, detail = null) => ({ ok: false, reason, detail });

/**
 * Bind a phrase to something Sammy actually presented.
 *
 * @returns {{ok:true, item, frame, how, index}|{ok:false, reason, detail}}
 */
export function resolveReference(storageKey, phrase, { kind = null } = {}) {
  const text = String(phrase || '').toLowerCase().trim();
  if (!text) return miss('empty');

  const frames = liveFrames(storageKey);
  if (!frames.length) return miss('nothing_presented', 'no list has been shown recently');

  // A caller that knows what it wants ("a file", "a search result") narrows;
  // otherwise the most recent frame answers.
  const candidates = kind ? frames.filter((f) => f.kind === kind) : frames;
  if (!candidates.length) return miss('no_frame_of_kind', kind);
  const frame = candidates[0];

  const hit = (index, how) => (index >= 0 && index < frame.items.length
    ? { ok: true, item: frame.items[index], frame, how, index }
    : miss('out_of_range', `asked for #${index + 1} of ${frame.items.length}`));

  // ── 1. An explicit position ───────────────────────────────────────────────
  const numbered = text.match(/\b(?:number\s*)?#?(\d{1,2})(?:st|nd|rd|th)?\b/);
  const worded = Object.keys(ORDINAL_WORDS).find((w) => new RegExp(`\\b${w}\\b`).test(text));
  if (/\blast\b|\bbottom\b|\bfinal\b/.test(text)) return hit(frame.items.length - 1, HOW.ORDINAL);
  if (worded !== undefined && !/\bone below\b|\bone above\b/.test(text)) {
    return hit(ORDINAL_WORDS[worded], HOW.ORDINAL);
  }
  if (numbered) {
    const n = Number(numbered[1]);
    if (n >= 1) return hit(n - 1, HOW.ORDINAL);
  }

  // ── 2. Relative to what was chosen last ───────────────────────────────────
  // "the one below it" is only meaningful against an anchor. With geometry it
  // means lower on screen; in a list it means the next item. Both are honest;
  // guessing without an anchor is not.
  const wantsBelow = /\b(below|under|beneath|after|next)\b/.test(text);
  const wantsAbove = /\b(above|over|before|previous|prior)\b/.test(text);
  if (wantsBelow || wantsAbove) {
    if (frame.selectedIndex === null) {
      return miss('no_anchor', 'nothing was chosen yet, so "below"/"above" has nothing to be relative to');
    }
    const anchor = frame.items[frame.selectedIndex];
    const geometric = frame.items.every((it) => it.rect);
    if (geometric) {
      // Nearest item strictly below/above the anchor, by real position.
      const sorted = frame.items
        .filter((it) => (wantsBelow ? it.rect.y > anchor.rect.y : it.rect.y < anchor.rect.y))
        .sort((a, b) => (wantsBelow ? a.rect.y - b.rect.y : b.rect.y - a.rect.y));
      if (!sorted.length) return miss('nothing_there', wantsBelow ? 'nothing below it' : 'nothing above it');
      return { ok: true, item: sorted[0], frame, how: HOW.RELATIVE, index: sorted[0].index };
    }
    return hit(frame.selectedIndex + (wantsBelow ? 1 : -1), HOW.RELATIVE);
  }

  // ── 3. A bare pronoun ─────────────────────────────────────────────────────
  // "that", "it", "this one". Means what was chosen, if anything was; else the
  // list itself if it holds exactly one thing; otherwise genuinely ambiguous.
  if (/\b(that|this|it|the one|them|those)\b/.test(text)) {
    if (frame.selectedIndex !== null) {
      return { ok: true, item: frame.items[frame.selectedIndex], frame, how: HOW.SELECTION, index: frame.selectedIndex };
    }
    if (frame.items.length === 1) return hit(0, HOW.ONLY_ONE);
    return miss('ambiguous', `${frame.items.length} things were shown and none has been chosen yet`);
  }

  return miss('not_a_reference', 'this does not look like a reference to something shown');
}

// The referring span itself: what has to be replaced to turn a request with a
// hole in it into an ordinary one. Kept in ONE place so the matcher that
// DETECTS a reference and the matcher that REMOVES it can never disagree —
// a mismatch there would rewrite the wrong words and act on the wrong thing.
//
// Ordered longest-first: "the one below it" must be consumed whole, or the
// bare "it" inside it matches and leaves "the one below" behind.
const REFERRING_SPAN = /(?:the\s+)?one\s+(?:below|above|under|beneath|before|after)\s+(?:it|that|this)\b|(?:the\s+)?(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last|final|bottom|top)\s*(?:one|link|result|item|file|option|tab)?\b|(?:the\s+)?(?:number\s*|#)\d{1,2}\b|(?:the\s+)?\b\d{1,2}(?:st|nd|rd|th)\s*(?:one|link|result|item|file|option)?\b|(?:that|this)\s+one\b|the\s+one\b|\bthat\b|\bit\b|\bthose\b|\bthem\b/i;

/**
 * Turn "open the second one" into "open <the second one's actual target>".
 *
 * ── WHY REWRITING, RATHER THAN A REFERENCE EXECUTOR ─────────────────────────
 * The verb, the risk class, the confirmation rules and the verification step
 * all already exist and all work on complete requests. Handing them a complete
 * request keeps ONE execution path. A reference-specific executor would be
 * another way to run an action, and every extra way to run an action is a way
 * around the authorization guarding the others — this session has already
 * spent a commit removing the fourth one.
 *
 * Prefers the concrete target: a URL or a path leaves nothing to re-interpret.
 * Falls back to the label, which is at least the real name of a real thing,
 * and never to the referring words themselves.
 *
 * @returns {string|null} the rewritten request, or null if nothing was replaced
 */
export function rewriteWithReferent(phrase, item) {
  const text = String(phrase || '');
  if (!text || !item) return null;
  const concrete = item.target || item.label;
  if (!concrete) return null;

  const m = text.match(REFERRING_SPAN);
  if (!m) return null;
  const rewritten = (text.slice(0, m.index) + concrete + text.slice(m.index + m[0].length))
    .replace(/\s{2,}/g, ' ')
    .trim();
  return rewritten === text ? null : rewritten;
}

/**
 * Does this phrase even look like it refers to something presented?
 *
 * Uses REFERRING_SPAN itself rather than a second pattern of its own. The first
 * version had a hand-written twin, and the two disagreed immediately: "open the
 * 3rd result" was not DETECTED as a reference but WAS rewritten as one, which
 * is how a request ends up half-substituted. One pattern cannot disagree with
 * itself.
 *
 * Cheap and deterministic, and used only to decide whether the reference layer
 * is worth consulting — never to decide what the user meant. A false positive
 * costs one lookup in an in-memory map; a false negative is the bug this whole
 * module exists to remove.
 */
export function looksLikeReference(phrase) {
  const t = String(phrase || '');
  return !!t && REFERRING_SPAN.test(t);
}
