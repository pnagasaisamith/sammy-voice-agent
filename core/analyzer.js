import { logComparison } from '../memory/memoryManager.js';

const COMPARISON_PATTERNS = [
  /everyone else|others are|they already|my peers|linkedin|he built|she built|already shipped/i,
  /ahead of me|behind|falling behind|too late|should have by now/i,
];

// A "win" lights up a celebration banner — so it must mean a REAL accomplishment,
// not a filler word. The old list fired on "done", "got it", "finished" which show
// up constantly in normal chat ("got it, thanks", "I'm done for today", "finished my
// food") and made the banner noise. These require an achievement + its object.
const WIN_PATTERNS = [
  // Shipping / building (a builder's world)
  /\b(i|we|just)\b.{0,14}\b(shipped|deployed|launched|released)\b/i,
  /\bshipped (it|sammy|the|my|v\d)\b/i,
  // Fixing / solving something concrete
  /\b(fixed|solved|cracked|squashed|debugged) (the |that |a |my |this )?(bug|issue|error|problem|crash|glitch|it)\b/i,
  // Completing real work
  /\b(submitted|finished|completed|done with|wrapped up) (my |the |that |this )?(assignment|project|task|homework|work|feature|code|report|lab|module|deck|build)\b/i,
  // Exams / performance
  /\b(passed|aced|cleared|topped|crushed) (the |my |that )?(exam|test|quiz|interview|viva|class|sem|paper)\b/i,
  // Unambiguous success exclamations
  /\bi (finally |actually )?did it\b/i,
  /\bit('?s| is)? working( now)?\b/i,
  /\bit works\b/i,
  /\bnailed it\b/i,
  /\bfinally (got it working|works|shipped|done|fixed it|figured it out)\b/i,
];

// Mood detection — returns { mood, intensity }
const MOODS = {
  fired_up:   { patterns: [/lets go|fire|pumped|hyped|excited|yesss|boom|gajjala|full send|lets build/i], weight: 3 },
  sad:        { patterns: [/miss her|sad|lonely|crying|tears|hurt|broken|empty|i miss/i], weight: 3 },
  stressed:   { patterns: [/stressed|overwhelmed|too much|cant handle|anxiety|panic|behind|stuck/i], weight: 2 },
  tired:      { patterns: [/tired|exhausted|sleep|rest|fatigue|burned out|cant focus/i], weight: 2 },
  // "focus"/"ready"/"build" removed (found live via eval battery, 2026-07-12):
  // these fire on completely mundane requests ("what should i focus on
  // tonight", "let's build the feature") with zero emotional signal, and the
  // false "motivated" tag got asserted straight back at a user who'd said two
  // messages earlier they were feeling low. Keep only words that are actually
  // motivation-specific, not generic productivity vocabulary.
  motivated:  { patterns: [/motivated|inspired|determined|pumped|grind|hustle/i], weight: 2 },
  proud:      { patterns: [/proud|accomplished|achievement|milestone|progress|grew/i], weight: 2 },
  frustrated: { patterns: [/frustrated|annoyed|broken|not working|stupid|why wont|ughhh|\?\?\?/i], weight: 2 },
  nostalgic:  { patterns: [/remember when|those days|back then|used to|childhood|miss those/i], weight: 1 },
};

export function detectMood(input) {
  const lower = input.toLowerCase();
  let best = null;
  let bestWeight = 0;
  for (const [mood, { patterns, weight }] of Object.entries(MOODS)) {
    if (patterns.some(p => p.test(lower)) && weight > bestWeight) {
      best = mood;
      bestWeight = weight;
    }
  }
  return best; // null = neutral
}

// storageKey threads to logComparison; analyzeMessage itself stays sync-
// callable (the log write is fire-and-forget, matching autoMemory's pattern —
// it's a background log, not something callers need to await).
export function analyzeMessage(input, { onComparison, onWin, onMood } = {}, storageKey) {
  const lower = input.toLowerCase();

  if (COMPARISON_PATTERNS.some(p => p.test(lower))) {
    if (storageKey) logComparison(storageKey, input.slice(0, 120)).catch(() => {});
    onComparison?.();
  }

  if (WIN_PATTERNS.some(p => p.test(lower))) {
    onWin?.();
  }

  // NOTE: facts/learning are NOT saved here anymore — raw-message regex capture
  // produced garbage (saved voice fragments + commands verbatim). The structured
  // LLM extractor in memory/autoMemory.js owns facts/goals/learning now.

  const mood = detectMood(input);
  if (mood) onMood?.(mood);
}
