// ─────────────────────────────────────────────────────────────────────────────
// agent/onboardingEngine.js — Sammy's ADAPTIVE first-meeting interview.
//
// Not a fixed form. Sammy asks ONE natural question at a time and chooses the
// next one from what the user just said — following up on the interesting bits,
// covering the majors in ~2 minutes, and pulling structured facts out of every
// answer. By the end it should feel like THIS person's own AI, not a template.
//
// ── WHAT CHANGED 2026-08-22 AND WHY ─────────────────────────────────────────
// The previous version handed the whole job to one prompt and hoped. Four real
// weaknesses, each of which shows up in a first-run — the single worst moment
// to look broken:
//
//   1. NO COVERAGE TRACKING. The prompt said "NEVER re-ask something already
//      answered", but nothing enforced it — the model only saw a transcript and
//      had to re-derive what it already knew every turn. Models drift on that,
//      and a companion that asks your name twice has failed at the one thing
//      onboarding is for.
//   2. INDEX-BASED FALLBACKS. When the model hiccuped, the fallback was
//      `fallbacks[userTurns - 1]` — so two hiccups in a row could ask a
//      question the user had already answered, and past the end of the array
//      it repeated the last one forever.
//   3. A BLIND TURN CAP. `done` was forced at 8 answers regardless of whether
//      anything was actually learned. Someone giving one-word answers finished
//      "onboarded" with almost nothing.
//   4. PROGRESS WAS TURN COUNT, not knowledge — the bar could read 90% while
//      Sammy knew only a name.
//
// The fix keeps the LLM doing what it is genuinely good at (phrasing a warm,
// context-aware question, and extracting facts from free text) and moves what
// it is bad at (remembering what is already covered, deciding when enough is
// enough) into deterministic code. Same division of labour as the rest of this
// codebase: the model proposes, deterministic code decides.
// ─────────────────────────────────────────────────────────────────────────────
import { askSammy } from '../core/ai.js';

// ── The majors ──────────────────────────────────────────────────────────────
// Ordered by what makes the conversation feel natural, not by data model
// convenience: a stranger tells you their name before their sleep schedule.
// `required` marks what Sammy genuinely cannot personalize without. Everything
// else is a bonus if the conversation goes there naturally.
export const TOPICS = [
  { slot: 'name',      required: true,  ask: 'their name',
    hint: "Introduce yourself in ONE line, then ask their name." },
  { slot: 'about',     required: true,  ask: 'what they do, build, or study',
    hint: "Ask what they're into — what they do, build, or study." },
  { slot: 'goal',      required: true,  ask: 'the one big goal or dream driving them',
    hint: "Ask about the one thing they most want to make happen." },
  { slot: 'traits',    required: true,  ask: 'how they want to be talked to (vibe, humour, energy)',
    hint: "Ask how they like to be talked to — chill and casual, or straight to the point." },
  { slot: 'people',    required: false, ask: 'the people who matter most to them',
    hint: "Ask who matters most to them." },
  { slot: 'routine',   required: false, ask: 'their daily rhythm (wake/sleep, how they work)',
    hint: "Ask about their daily rhythm — when they wake, when they work best." },
  { slot: 'passions',  required: false, ask: 'what they love outside work (music, sport, hobbies)',
    hint: "Ask what they love outside of work — music, sport, whatever." },
  { slot: 'interests', required: false, ask: 'what they want in a morning briefing',
    hint: "Ask what they'd want in a morning briefing — sports, crypto, tech news, headlines?" },
];

const REQUIRED_SLOTS = TOPICS.filter((t) => t.required).map((t) => t.slot);
const ALL_SLOTS = TOPICS.map((t) => t.slot);
// Extra slots the model may return that aren't a topic of their own — they come
// out of other answers for free and should be kept when they do.
const BONUS_SLOTS = ['city', 'companion_name', 'fav_song'];
const EXTRACTABLE = new Set([...ALL_SLOTS, ...BONUS_SLOTS]);

const MAX_QUESTIONS = 10;   // hard ceiling so it can never drag
const MIN_QUESTIONS = 4;    // never finish before this, even if answers are rich

// ── Coverage ────────────────────────────────────────────────────────────────
/**
 * Which slots are genuinely filled. Deterministic, computed from the
 * accumulated `known` object rather than re-inferred from the transcript every
 * turn — this is what makes "never re-ask" a guarantee instead of a request.
 */
export function coverage(known = {}) {
  const filled = ALL_SLOTS.filter((s) => hasValue(known[s]));
  const missing = ALL_SLOTS.filter((s) => !hasValue(known[s]));
  const missingRequired = REQUIRED_SLOTS.filter((s) => !hasValue(known[s]));
  return { filled, missing, missingRequired };
}

function hasValue(v) {
  if (v === null || v === undefined) return false;
  if (typeof v === 'string') return v.trim().length > 0;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return true;
}

/**
 * The next topic to cover. Required slots first, in their natural order, then
 * the optional ones. Returns null when everything is covered.
 */
export function nextTopic(known = {}) {
  const { missingRequired, missing } = coverage(known);
  const target = missingRequired[0] || missing[0];
  return target ? TOPICS.find((t) => t.slot === target) : null;
}

/**
 * Is the interview finished? Deliberately NOT "have we asked N questions".
 * Finished means: every REQUIRED slot is filled and we've had a real
 * conversation — or we've hit the ceiling and should stop taking their time
 * regardless. Sammy keeps learning during normal use either way, so an
 * incomplete profile is a soft state, not a failure.
 */
export function isComplete(known = {}, questionsAsked = 0) {
  if (questionsAsked >= MAX_QUESTIONS) return true;
  if (questionsAsked < MIN_QUESTIONS) return false;
  return coverage(known).missingRequired.length === 0;
}

/**
 * Progress reflects KNOWLEDGE, not turn count — required slots carry most of
 * the weight because they're what "onboarded" actually means. A bar that moves
 * because time passed rather than because Sammy learned something is a lie.
 */
export function progressOf(known = {}, questionsAsked = 0) {
  const req = REQUIRED_SLOTS.filter((s) => hasValue(known[s])).length / REQUIRED_SLOTS.length;
  const opt = ALL_SLOTS.filter((s) => hasValue(known[s])).length / ALL_SLOTS.length;
  const byKnowledge = (req * 0.75) + (opt * 0.25);
  // Never let the bar sit at 0 while someone is actively answering, and never
  // let it hit 1.0 before done — both read as broken.
  const floor = Math.min(0.15, questionsAsked * 0.05);
  return Math.max(floor, Math.min(0.97, byKnowledge));
}

// ── The interviewer prompt ──────────────────────────────────────────────────
// Notice what is NOT asked of the model any more: it is not asked to remember
// what's covered, to decide when to stop, or to pick the topic. It is told the
// ONE topic to cover next and asked to phrase it well and extract facts. That
// is the part it is reliably good at.
function director(topic, known, isFirst, isLast) {
  const knownLines = Object.entries(known)
    .filter(([, v]) => hasValue(v))
    .map(([k, v]) => `  ${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`)
    .join('\n');

  return `You are Sammy — a warm, sharp, genuinely curious personal AI meeting a brand-new user for the very first time. This short conversation is how you become THEIR own AI.

${knownLines ? `WHAT YOU ALREADY KNOW ABOUT THEM (never ask about any of this again — reference it naturally instead):\n${knownLines}` : 'You know nothing about them yet.'}

${isLast
  ? 'THIS IS THE CLOSING TURN. Do NOT ask a question. Give a warm, specific closing line that references something they actually told you, and let them know you\'re ready.'
  : `YOUR ONE JOB THIS TURN: ${isFirst ? '' : 'React briefly and warmly to what they just said (one short clause — "oh nice", "that\'s a big one"), then '}ask about ${topic.ask}.
${topic.hint}`}

RULES:
- ONE question this turn. 1-2 short sentences total. Never a list, never two questions.
- Warm, casual, human. Light emoji is fine. Sound like a friend, never like a form.
- If their last answer was interesting, acknowledge the SPECIFIC thing before moving on.
- If their last answer was vague or they dodged, don't interrogate — move on gracefully.
- Never re-ask anything in WHAT YOU ALREADY KNOW.

EXTRACTION: from the user's LAST answer ONLY, pull any of these that are clearly
present. Omit a field entirely rather than guessing — a wrong fact is worse than a
missing one, because Sammy will repeat it back to them later as if it were true.
  name          their name
  companion_name only if they renamed YOU
  city          where they are
  about         what they do / build / study
  goal          their main goal or dream
  people        who matters to them (names + relation)
  traits        their vibe / how they want to be talked to
  routine       wake / sleep / work rhythm
  passions      music, sport, hobbies
  fav_song      ONLY if they name a specific song or artist
  interests     ONLY topics they explicitly want updates on, comma list from:
                sports, crypto, news, clothes, quote

OUTPUT: return ONLY minified JSON, nothing else:
{"say":"<your line>","extract":{...only fields clearly present in their last answer...}}`;
}

function parseStep(raw) {
  if (!raw) return null;
  let s = String(raw).replace(/```json|```/gi, '').trim();
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try {
    const o = JSON.parse(s.slice(a, b + 1));
    if (typeof o.say !== 'string' || !o.say.trim()) return null;
    return { say: o.say.trim(), extract: sanitizeExtract(o.extract) };
  } catch { return null; }
}

/**
 * Keep only recognised slots, and only plausible values. The model is
 * extracting from free text a stranger typed; an unbounded object written
 * straight into a user's permanent profile is both a data-quality problem and
 * an injection surface (§48 — validate model output before it becomes state).
 */
function sanitizeExtract(extract) {
  const out = {};
  if (!extract || typeof extract !== 'object') return out;
  for (const [k, v] of Object.entries(extract)) {
    if (!EXTRACTABLE.has(k)) continue;           // never accept an unknown key
    if (typeof v === 'string') {
      const t = v.trim();
      // Reject empties and the model's own hedges being stored as facts.
      if (!t || /^(unknown|n\/?a|none|null|undefined|not (given|provided|specified))$/i.test(t)) continue;
      out[k] = t.slice(0, 500);
    } else if (Array.isArray(v)) {
      const arr = v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 200)).slice(0, 20);
      if (arr.length) out[k] = arr;
    } else if (v && typeof v === 'object') {
      const o = {};
      for (const [kk, vv] of Object.entries(v).slice(0, 20)) {
        if (typeof vv === 'string' && vv.trim()) o[String(kk).slice(0, 80)] = vv.trim().slice(0, 200);
      }
      if (Object.keys(o).length) out[k] = o;
    }
  }
  return out;
}

// ── Deterministic fallbacks ─────────────────────────────────────────────────
// Keyed by TOPIC, not by turn index. The old version indexed an array by turn
// number, so two model failures in a row could ask something already answered —
// the one thing onboarding must never do. Keyed this way, a fallback is always
// about the topic that is genuinely still missing.
const FALLBACK_BY_SLOT = {
  name: "Hey — I'm Sammy, and I'm about to become your own AI. First things first: what's your name?",
  about: "Nice to meet you. So what are you into — what do you build, study, or spend your days on?",
  goal: "Got it. What's the one thing you most want to make happen?",
  traits: "Noted. How do you like me to talk to you — chill and casual, or straight to the point?",
  people: "Who are the people that matter most to you?",
  routine: "What's your rhythm like — early riser, or a night person?",
  passions: "What do you love doing when you're not working?",
  interests: "Last one: if I gave you a morning briefing, what should be in it — sports, crypto, tech news, headlines?",
};
const CLOSING_FALLBACK = "That's everything I needed — I've got a real sense of you now. I'll keep learning as we go. What do you want to do first?";

// ── The one entry point ─────────────────────────────────────────────────────
/**
 * @param {Array} history  [{ role:'assistant'|'user', content }] oldest first
 * @param {string|null} storageKey
 * @param {object} known   facts accumulated so far (the caller persists this
 *                         and passes it back each turn). Backward compatible:
 *                         omitting it degrades to reconstructing from history.
 * @returns {{ say, extract, done, progress, known, topic, coverage }}
 */
export async function nextOnboardingStep(history = [], storageKey = null, known = {}) {
  const turns = Array.isArray(history) ? history : [];
  const questionsAnswered = turns.filter((h) => h.role === 'user').length;
  const accumulated = { ...(known && typeof known === 'object' ? known : {}) };

  const done = isComplete(accumulated, questionsAnswered);
  const topic = done ? null : (nextTopic(accumulated) || TOPICS[TOPICS.length - 1]);
  const isFirst = questionsAnswered === 0;

  const recent = turns.slice(-8)
    .map((h) => `${h.role === 'user' ? 'User' : 'Sammy'}: ${h.content}`)
    .join('\n') || '(nothing yet — this is your very first line to them)';

  const messages = [
    { role: 'system', content: director(topic || TOPICS[0], accumulated, isFirst, done) },
    { role: 'user', content: `Recent conversation:\n${recent}\n\nGive your next step as JSON now.` },
  ];

  let step = null;
  try { step = parseStep(await askSammy(messages, undefined, storageKey)); } catch { /* fall through to fallback */ }

  if (!step) {
    // The flow must never break on a model hiccup — a stranger's very first
    // impression of Sammy is not the place to show an error.
    step = {
      say: done ? CLOSING_FALLBACK : (FALLBACK_BY_SLOT[topic?.slot] || FALLBACK_BY_SLOT.about),
      extract: {},
    };
  }

  // Merge what this turn learned. Later answers win for scalars (people
  // correct themselves), arrays union, objects merge — a correction should
  // never silently coexist with the thing it corrected.
  const merged = mergeKnown(accumulated, step.extract);

  // Recompute completion AFTER merging: an answer that filled the last required
  // slot should finish the interview on this turn, not one turn late.
  const doneAfter = isComplete(merged, questionsAnswered);

  return {
    say: step.say,
    extract: step.extract,
    known: merged,
    done: doneAfter,
    progress: doneAfter ? 1 : progressOf(merged, questionsAnswered),
    topic: topic ? topic.slot : null,
    coverage: coverage(merged),
  };
}

export function mergeKnown(base = {}, extract = {}) {
  const out = { ...base };
  for (const [k, v] of Object.entries(extract || {})) {
    if (!hasValue(v)) continue;
    const prev = out[k];
    if (Array.isArray(v) && Array.isArray(prev)) out[k] = [...new Set([...prev, ...v])].slice(0, 30);
    else if (v && typeof v === 'object' && !Array.isArray(v) && prev && typeof prev === 'object' && !Array.isArray(prev)) out[k] = { ...prev, ...v };
    else out[k] = v; // scalar: newest wins, so a correction actually corrects
  }
  return out;
}
