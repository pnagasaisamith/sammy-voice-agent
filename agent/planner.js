// ─────────────────────────────────────────────────────────────────────────────
// agent/planner.js  —  THE AI TASK-PLANNER (Phase 5+)
//
// Turns a natural sentence into an ordered list of SIMPLE commands that the
// existing, well-tested action engine already knows how to run. The planner is
// just a TRANSLATOR — it never executes anything itself, and every command it
// emits still passes back through detectActions(), so the same safety gates
// apply (forbidden refused, disruptive confirmed). If the free brain is rate-
// limited or returns junk, this returns null and the caller falls back to the
// fast pattern engine. ₹0 — uses the same free Groq/Gemini brain.
// ─────────────────────────────────────────────────────────────────────────────

import { askSammy, wasRateLimited } from '../core/ai.js';

// The ONLY vocabulary the planner may emit. Each maps to a real, gated action.
const VOCAB = [
  'open <app-or-website>', 'play <song> [in spotify]', 'pause', 'next', 'previous',
  'set volume to <0-100>', 'set brightness to <0-100>', 'mute', 'fullscreen',
  'minimize', 'maximize', 'switch app', 'show desktop', 'scroll up', 'scroll down',
  'type <text>', 'press <enter|escape|tab>', 'copy', 'paste', 'save',
  'take a screenshot', 'lock', 'search <query>',
].join(' | ');

const SYSTEM = `You are Sammy's ACTION PLANNER. Convert the user's request into an ordered
list of simple device commands, using ONLY this vocabulary:
${VOCAB}

RULES:
- Output ONLY a JSON array of command strings. No prose, no markdown, no backticks.
- Use the EXACT vocabulary form (e.g. "open spotify", "play hamsafar in spotify", "pause").
- Break compound requests into multiple commands, in order.
- If it's just conversation (not a device action), output [].
- NEVER emit anything about deleting/formatting files, passwords, logging in, or payments — skip those entirely.

Examples:
"open spotify and play hamsafar then pause it" -> ["open spotify","play hamsafar in spotify","pause"]
"make the screen brighter and turn it down a bit" -> ["set brightness to 100","set volume to 30"]
"i want to open youtube and watch aashiqui 2 fullscreen" -> ["open youtube","play aashiqui 2","fullscreen"]
"i wanna listen to kesariya" -> ["play kesariya"]
"put on some music and turn it up" -> ["play music","set volume to 80"]
"how are you feeling today bro" -> []`;

// Plan a request → array of clean command strings (or null to fall back to regex).
export async function planActions(input, storageKey = null) {
  const text = (input || '').trim();
  if (text.length < 2) return null;
  try {
    const reply = await askSammy([
      { role: 'system', content: SYSTEM },
      { role: 'user', content: text },
    ], undefined, storageKey);
    if (wasRateLimited(storageKey)) return null;       // brain's dry → caller uses the pattern engine
    const arr = parseJsonArray(reply);
    if (!Array.isArray(arr)) return null;
    return arr.filter(s => typeof s === 'string' && s.trim().length).slice(0, 8); // cap chain length
  } catch {
    return null;
  }
}

// Pull the first [...] block out of the model's reply and parse it. Models
// sometimes wrap JSON in prose or fences — this is forgiving about that.
export function parseJsonArray(text) {
  if (!text || typeof text !== 'string') return null;
  const m = text.match(/\[[\s\S]*\]/);
  if (!m) return null;
  try {
    const v = JSON.parse(m[0]);
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

// Cheap gate so we don't spend a brain call on obvious conversation: only worth
// planning if the message smells like a device action. Generous on purpose —
// includes common typos (alaram, opne) and bare clock times ("at 1:05pm").
// A cheap pre-filter, NOT the understanding mechanism — detectActions() already
// catches obvious structured commands before this is even consulted; this only
// decides whether the SLOWER LLM intent engine (extractIntents, agent/intentEngine.js)
// gets a look at whatever's left. Used to be a big keyword allowlist, which
// meant a paraphrase with none of those exact words ("Mom needs to know I'll
// reach late" — no "send"/"message"/"whatsapp") never reached the model that
// could actually understand it. Found live (2026-07-08): that exact sentence
// silently fell through to pure conversation instead of being recognized as
// an implied communication request. Inverted the logic — default to TRUE
// (let the LLM look), filter out only what's cheaply, safely known to never
// be actionable. extractIntents' own system prompt already declines to call
// any tool for genuine questions/conversation ("what's the score", "I'm
// feeling tired" -> no tool), so sending more borderline text through costs a
// little latency, never wrong behavior — that safety net already exists and
// is why this can be loosened instead of trying to enumerate every paraphrase.
const TRIVIAL_RE = /^(hi+|hey+|hello+|yo+|sup|hola|ok(ay)?|k|kk|thanks?( you)?|thx|ty|cool|nice|great|awesome|lol|lmao|haha+|bye|goodnight|good night|gn|gm|yes|yeah|yep|no|nope|nah)[\s!.?]*$/i;
// Overnight hardening sprint — real, non-hardcoded-phrase-list gap found by
// tracing: TRIVIAL_RE above already excludes plain acknowledgments
// ("okay"/"thanks"/"yes") from ever reaching the tool-calling LLM
// (extractIntents), but a BARE follow-up question ("how?", "why?", "how
// long?") was never excluded — it's grammatically a closed word-class (the
// small set of English interrogative openers), not a phrase list, and none
// of them can EVER correspond to a real device command (planner.js's own
// VOCAB above has no entry starting with a wh-word) — so sending one to
// extractIntents (which, per the comment above, is called with NO
// conversation history at all) can only ever waste a full LLM round-trip on
// a call that structurally cannot produce a real tool result, while also
// genuinely risking an ungrounded guess since the call has zero context to
// resolve what the question is even about. The founder's own named example
// ("how?" after "I need to cook chicken" should mean "how do I cook it,"
// answered from conversation history by the brain — never re-litigated as
// a fresh, context-free tool-calling decision).
const BARE_FOLLOWUP_RE = /^(how|why|what|when|where|who|which)(\s+(much|long|many|else))?[\s!.?]*$/i;
export function looksLikeBareFollowUp(input) {
  return BARE_FOLLOWUP_RE.test((input || '').trim());
}
export function looksLikeAction(input) {
  const s = (input || '').trim();
  if (looksLikeBareFollowUp(s)) return false; // a bare wh-question is never itself a device command
  if (s.length < 3) return false;      // too short to contain anything actionable
  if (TRIVIAL_RE.test(s)) return false; // pure greeting/ack/yes-no — never actionable on its own
  return true;
}
