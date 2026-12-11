// ─────────────────────────────────────────────────────────────────────────────
// core/capabilityRef.js — "my usual browser" is not the name of an application.
//
// ── THE DEFECT THIS EXISTS TO REMOVE ────────────────────────────────────────
// Measured on the live machine, before this existed:
//
//   "open my usual browser"              -> open_app("usual browser")
//   "open my college browser"            -> open_app("college browser")
//   "open my usual pdf reader"           -> open_app("usual pdf reader")
//   "open my music app"                  -> open_folder("music")   ← opens a FOLDER
//   "open whatever I normally use for PDF" -> nothing matched at all
//   "play this in whatever I usually use" -> searched for a song called
//                                            "this in whatever I usually use"
//
// Five of seven confidently wrong. Not five bugs: one. Every phrase names a
// CAPABILITY and a PREFERENCE — "the thing I habitually use for X" — and the
// action table has no category for that, so it read each one as a literal
// entity name and went looking for it.
//
// ── WHY THIS IS NOT A PHRASE LIST ───────────────────────────────────────────
// The vocabulary here describes ARTIFACTS AND DOMAINS, never applications.
// "pdf" is a file type; "browser" is a job. Neither is a product. And the file
// types need no vocabulary at all: "my usual pdf reader" contains "pdf", which
// is already an extension, so it resolves through the same
// artifact -> capability -> provider chain as double-clicking a .pdf. A format
// invented next month works on the day it appears, with no edit here.
//
// ── WHAT IT PRODUCES ────────────────────────────────────────────────────────
// A capability and an optional scope — never a decision. Resolution to an
// actual application is core/providers.js's job, through the preference
// precedence that already exists, so "my COLLEGE browser" and "my usual
// browser" differ only in which scope is consulted. This layer's whole
// contribution is refusing to treat a preference query as a proper noun.
// ─────────────────────────────────────────────────────────────────────────────

// ── WHAT MAKES A PHRASE A PREFERENCE QUERY ──────────────────────────────────
// The first version accepted any of my/our/whatever/whichever/THE anywhere in
// the sentence, plus a capability noun anywhere else. Measured, that captured:
//
//   "email ravi the notes"        -> send_mail        (rewrite: "Outlook ravi the notes")
//   "send the document to ravi"   -> view_document
//   "delete the images"           -> view_image       (rewrite: "delete Photos")
//   "play the song again"         -> play_media
//
// A bare "the" appears in most English sentences, so the detector fired on
// ordinary tasks and would have rewritten a DELETE into the name of an
// application. Over-capturing here is worse than under-capturing: a missed
// preference query is a mild annoyance, and a captured task is a wrong action.
//
// The fix is ADJACENCY. Habit or ownership must attach to the capability noun
// itself, not merely appear in the same sentence. Four shapes qualify:
//
//   my / our  (+ habitual)  NOUN          "my browser", "my usual browser"
//   the       +  habitual   NOUN          "the usual browser"
//   whatever / whichever    ... NOUN|VERB "whatever I use for PDF"
//   the       NOUN  I (usually) use       "the browser I use for work"
//
// Everything else is a task, and tasks belong to the ordinary path with its own
// risk model and confirmations.
const HABITUAL = /\b(?:usual|usually|normally|always|default|preferred|go[- ]?to|regular|main|favourite|favorite)\b/i;
const OWNED = /\b(?:my|our)\b/i;
const OPEN_ENDED = /\b(?:whatever|whichever)\b/i;

// Words allowed to sit BETWEEN the marker and the noun without breaking
// adjacency: habitual adverbs and a context word. Anything else — a recipient,
// a verb, an object — means the marker was not attached to the noun.
const FILLER = '(?:\\s+(?:usual|usually|normally|always|default|preferred|go[- ]?to|regular|main|favourite|favorite|college|school|university|work|office|study|studying|personal|private|home|research|project))*';

// DOMAIN nouns — jobs, not products. Deliberately small: anything that is a
// file type is handled by the extension path below instead, which needs no
// vocabulary and never goes stale.
const DOMAIN_CAPABILITY = Object.freeze({
  browser: 'browse',
  'web browser': 'browse',
  music: 'play_media',
  song: 'play_media',
  songs: 'play_media',
  audio: 'play_media',
  'music app': 'play_media',
  'media player': 'play_media',
  video: 'play_video',
  movie: 'play_video',
  movies: 'play_video',
  mail: 'send_mail',
  email: 'send_mail',
  'e-mail': 'send_mail',
  editor: 'edit_text',
  'text editor': 'edit_text',
  notes: 'edit_text',
  code: 'edit_code',
  ide: 'edit_code',
  photos: 'view_image',
  photo: 'view_image',
  image: 'view_image',
  images: 'view_image',
  pictures: 'view_image',
  document: 'view_document',
  documents: 'view_document',
  doc: 'view_document',
  docs: 'view_document',
});

// File-type words that are already extensions. No mapping table: the artifact
// IS the capability, via core/providers.js's capabilityForFile().
const EXTENSION_WORD = /\b(pdf|docx?|xlsx?|pptx?|txt|md|csv|png|jpe?g|gif|webp|avif|heic|svg|mp3|wav|flac|mp4|mkv|mov|avi|zip|rar|7z|epub|psd|odt|rtf)\b/i;

// A named situation the user is scoping to: "my COLLEGE browser", "the browser
// I use for WORK". Captured, not interpreted — core/preferences.js owns what a
// context means.
const CONTEXT_HINT = /\b(?:for|at|during|when(?:\s+i'?m)?)\s+(?:my\s+)?([a-z][a-z\s]{2,24}?)\b(?=\s|$|,|\.)/i;
const CONTEXT_WORD = /\b(college|school|university|work|office|study|studying|personal|private|home|research|project)\b/i;

// A VERB can identify the job too. "play this in whatever I usually use" names
// no noun at all, and refusing it sent the phrase to the action table, which
// searched for a song called "this in whatever I usually use".
//
// Verbs are jobs, exactly like the domain nouns above — "play" is not a
// product. Used only when the phrase is already marked as habitual AND names
// no artifact or noun, so "play Bairan" is untouched.
const VERB_CAPABILITY = Object.freeze({
  play: 'play_media',
  listen: 'play_media',
  watch: 'play_video',
  read: 'view_document',
  edit: 'edit_text',
  write: 'edit_text',
  browse: 'browse',
  search: 'browse',
  google: 'browse',
});

function verbCapabilityIn(text) {
  const m = String(text).match(/\b(play|listen|watch|read|edit|write|browse|search|google)\b/i);
  return m ? VERB_CAPABILITY[m[1].toLowerCase()] : null;
}

/**
 * Does this phrase refer to a capability by habit, rather than naming an app?
 *
 * Deliberately conservative: it must carry BOTH a possessive/habitual marker
 * AND something that identifies the job or the artifact. "open browser" alone
 * is already handled correctly elsewhere; "open Firefox" must never come here.
 */
export function looksLikeCapabilityReference(phrase) {
  const t = String(phrase || '').toLowerCase();
  if (!t) return false;

  // A RECIPIENT means this is a task, not a preference query. "Open my email to
  // ravi" is about composing, and no preference query names a person. Declining
  // keeps it on the ordinary path, which has the real send actions and the
  // confirmation that guards them — rewriting it would have produced
  // "open Outlook to ravi" and discarded the intent entirely.
  if (/\b(?:to|for)\s+[a-z][a-z']{1,20}\b/i.test(t)
      && /\b(?:mail|email|e-mail|message|msg|text|send)\b/i.test(t)) {
    return false;
  }

  // "whatever / whichever I use for X" is unambiguous on its own — nobody says
  // it about a concrete thing — and is the one shape allowed to identify the
  // job from a VERB when it names no noun.
  if (OPEN_ENDED.test(t)) {
    return EXTENSION_WORD.test(t) || domainNounIn(t) !== null
      || (HABITUAL.test(t) && verbCapabilityIn(t) !== null);
  }

  const noun = nounPattern();
  // my / our (+ habitual) NOUN — "my browser", "my usual pdf reader"
  if (new RegExp(`${OWNED.source}${FILLER}\\s+${noun}`, 'i').test(t)) return true;
  // the + habitual NOUN — "the usual browser"
  if (new RegExp(`\\bthe\\b\\s+${HABITUAL.source}\\s+${noun}`, 'i').test(t)) return true;
  // the NOUN I (usually) use — "the browser I use for work"
  if (new RegExp(`\\bthe\\b\\s+${noun}[\\w\\s]{0,12}?\\bi\\s+(?:usually\\s+|normally\\s+|always\\s+)?use\\b`, 'i').test(t)) return true;

  // the app/tool I (usually) use FOR noun — here the noun TRAILS the clause
  // ("the app I normally use for psd"), which the pattern above cannot see
  // because it expects the noun immediately after "the".
  if (new RegExp(`\\bthe\\b\\s+(?:app|application|tool|one|program|thing)\\s+i\\s+(?:usually\\s+|normally\\s+|always\\s+)?use\\s+(?:for|with|to\\s+open)\\s+${noun}`, 'i').test(t)) return true;

  return false;
}

// Every artifact word and domain noun as one alternation, longest first so a
// qualifier is never silently dropped.
function nounPattern() {
  const exts = EXTENSION_WORD.source.replace(/^\\b\(/, '').replace(/\)\\b$/, '');
  const nouns = Object.keys(DOMAIN_CAPABILITY)
    .sort((a, b) => b.length - a.length)
    .map((n) => n.replace(/\s/g, '\\s+'))
    .join('|');
  return `(?:${exts}|${nouns})(?:\\s+(?:app|application|reader|viewer|player|browser|editor|tool))?`;
}

function domainNounIn(text) {
  // Longest first, so "music app" wins over "music" and "text editor" over
  // "editor" — otherwise the shorter noun claims the phrase and the qualifier
  // is silently dropped.
  const nouns = Object.keys(DOMAIN_CAPABILITY).sort((a, b) => b.length - a.length);
  for (const n of nouns) {
    if (new RegExp(`\\b${n.replace(/\s/g, '\\s+')}\\b`, 'i').test(text)) return n;
  }
  return null;
}

/**
 * Resolve the phrase to a capability and, if one is named, a context scope.
 *
 * @returns {{ok:true, capability, context, via, artifact}|{ok:false, reason}}
 */
export function resolveCapabilityReference(phrase) {
  const text = String(phrase || '').toLowerCase();
  if (!text) return { ok: false, reason: 'empty' };
  if (!looksLikeCapabilityReference(text)) return { ok: false, reason: 'not_a_capability_reference' };

  // A named situation, if there is one. Checked against real context words so
  // "for pdf" is not mistaken for a context called "pdf".
  let context = null;
  const ctxWord = text.match(CONTEXT_WORD);
  if (ctxWord) context = ctxWord[1];
  else {
    const m = text.match(CONTEXT_HINT);
    // Only a genuine noun phrase, not a file type or a domain noun.
    if (m && !EXTENSION_WORD.test(m[1]) && !domainNounIn(m[1])) context = m[1].trim();
  }

  // 1. A file type beats a domain noun: "my usual PDF reader" is about .pdf,
  //    and going through the artifact chain means an unfamiliar format works
  //    without anything being added here.
  const ext = text.match(EXTENSION_WORD);
  if (ext) {
    const artifact = `.${ext[1].toLowerCase()}`;
    return { ok: true, capability: `open:${artifact}`, artifact, context, via: 'artifact' };
  }

  // 2. Otherwise the job itself.
  const noun = domainNounIn(text);
  if (noun) {
    return { ok: true, capability: DOMAIN_CAPABILITY[noun], artifact: null, context, via: 'domain' };
  }

  // 3. Last, the verb — "whatever I usually use" with a verb and no noun.
  const byVerb = verbCapabilityIn(text);
  if (byVerb) return { ok: true, capability: byVerb, artifact: null, context, via: 'verb' };

  return { ok: false, reason: 'no_capability_identified' };
}

/**
 * Replace the capability reference with the application that actually answers
 * it, turning a preference query into an ordinary request.
 *
 * Rewrites rather than executes, for the same reason reference resolution does:
 * the verb, the risk class, the confirmation and the verification all already
 * work on complete requests, and a second execution path is a way around the
 * authorization that guards the first.
 *
 * @param {string} phrase
 * @param {object} provider  the one core/providers.js chose
 * @returns {string|null}
 */
export function rewriteWithProvider(phrase, provider) {
  const text = String(phrase || '');
  const name = provider?.name || provider?.id;
  if (!text || !name) return null;

  // The whole referring span: determiner + habitual marker + qualifier + noun.
  // Consumed as one unit, or "open my usual pdf reader" becomes
  // "open my usual Comet" — a request that reads as though a preference is
  // still being described when it has already been resolved.
  const span = new RegExp(
    '(?:\\b(?:my|our|the)\\b\\s*)?'
    + '(?:\\b(?:usual|usually|normally|always|default|preferred|go[- ]?to|regular|main|favourite|favorite)\\b\\s*)?'
    + '(?:\\b(?:whatever|whichever)\\b\\s*(?:i\\s*)?(?:usually|normally|always)?\\s*(?:use|open|play|listen\\s+to)?\\s*(?:for|with|to\\s+open)?\\s*)?'
    + '(?:\\b(?:college|school|university|work|office|study|studying|personal|private|home|research|project)\\b\\s*)?'
    + `(?:${EXTENSION_WORD.source.replace(/^\\b|\\b$/g, '')}|${Object.keys(DOMAIN_CAPABILITY).sort((a, b) => b.length - a.length).map((n) => n.replace(/\s/g, '\\s+')).join('|')})`
    + '(?:\\s*\\b(?:app|application|reader|viewer|player|browser|editor)\\b)?'
    // …and any trailing relative clause that was part of the description.
    // Without this, "open the browser I use for work" became
    // "open JioSphere I use for work" — a request that still reads as though
    // the preference has not been resolved yet.
    + '(?:\\s*\\b(?:that\\s+)?i\\s+(?:usually|normally|always)?\\s*use\\b(?:\\s+(?:for|with|at|when)\\s+[a-z][a-z\\s]{0,20})?)?',
    'i',
  );
  let m = text.match(span);
  // The verb-inferred form names no noun at all — "play this in whatever I
  // usually use" — so the span above, which is anchored on an artifact or a
  // domain noun, cannot find anything to replace. The referring phrase there
  // IS the "whatever I usually use" clause, and without this the capability
  // resolved correctly and then nothing was rewritten, leaving the original
  // sentence to reach the action table exactly as before.
  if (!m) {
    // The verb-inferred and trailing-noun forms name nothing the span above
    // can anchor on. The referring phrase there is the whole "whatever / the
    // app I usually use for X" clause; without consuming it the capability
    // resolved correctly while the sentence reached the action table unchanged.
    m = text.match(/\b(?:the\s+(?:app|application|tool|one|program|thing)|whatever|whichever)\b\s*(?:i\s+)?(?:usually|normally|always)?\s*(?:use|open|play|listen\s+to)?\s*(?:for|with|to\s+open)?\s*(?:[a-z0-9]{1,12})?/i);
  }
  if (!m) return null;
  const out = (text.slice(0, m.index) + name + text.slice(m.index + m[0].length))
    .replace(/\s{2,}/g, ' ')
    .trim();
  return out === text ? null : out;
}
