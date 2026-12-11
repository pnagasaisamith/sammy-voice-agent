// ── Sammy Orchestrator — the "top thing" that reads every message first ─────
// Deterministic, ₹0, zero-latency FIRST pass. Its job: decide WHAT a message
// is and route it to the cheapest specialist that can handle it, so the LLM
// brain is only ever spent when a message genuinely needs reasoning/language —
// not on pure device commands, greetings, or data lookups a deterministic
// path already answers. This is the "detect and send to the top thing, not
// the LLM unless required" layer.
//
// It NEVER executes anything and NEVER fabricates an answer — it only
// classifies and routes. Rule Zero lives downstream (the action engine and
// the honest brain prompt); this layer just makes sure the right downstream
// handler gets the message. classify() is pure and fully unit-testable
// without any network call.
//
// STATUS (2026-08-13, resolving the "retire or clearly re-justify" item from
// the V2 roadmap): live-checked — `route()` has exactly ONE real caller in
// server.js, `GET /api/orchestrate?m=...`, an explicitly debug/test-only,
// side-effect-free inspection endpoint ("lets the future UI and tests see
// the top thing decision directly"). Not wired into the real `/api/chat`
// request path at all today. Genuinely inert, not broken — kept as-is rather
// than deleted, because (a) it's real, tested, working code with no bug to
// justify removing it, (b) it's a plausible, coherent future resilience
// layer — this exact session hit multiple real cases tonight where the LLM
// pool was fully exhausted and schedule-adding silently misrouted because
// nothing deterministic covered it; a wired-in version of THIS classifier is
// one credible way to close that class of gap, and (c) the existing
// "five overlapping intent layers" finding already warns against rewiring
// routing without strong evidence of harm — integrating this properly is a
// deliberate, larger architecture decision for the founder to make, not
// something to do unilaterally in a cleanup pass. Re-justified, not retired.
import { looksLikeAction } from '../agent/planner.js';

// Route taxonomy. `needsLLM` is the WORST case for that route — a route may
// still resolve without the LLM (e.g. device_command whose fast patterns
// match), but if it can't, this says whether escalating to the model is
// warranted.
export const ROUTES = {
  DEVICE_COMMAND: 'device_command',       // "open chrome", "play X", "set volume 30"
  MEMORY_STATEMENT: 'memory_statement',    // "my favourite song is X", "remember I..."
  PREFERENCE: 'preference',                // "I love/hate/prefer X"
  CORRECTION: 'correction',                // "no, I meant...", "that's wrong"
  LIVE_QUESTION: 'live_question',          // weather/news/price/score — answer from injected live data
  GREETING: 'greeting',                    // hi / good morning → deterministic or briefing
  TASK_DELEGATION: 'task_delegation',      // "research X for me", "watch this price"
  EMOTIONAL: 'emotional',                  // "I'm exhausted / stressed / sad"
  CONVERSATION: 'conversation',            // genuine open-ended talk — the LLM's real job
};

const GREETING_RE = /^(hi+|hey+|hello+|yo+|sup|good\s*(morning|afternoon|evening|night)|gm|gn|namaste|hola)\b([\s!.,]*(there|bro|sammy|man|buddy|everyone|ra|mama))?[\s!.,]*$/i;
// A message is a device COMMAND (imperative) only when it LEADS with an action
// verb. This stops the intentionally-greedy looksLikeAction() gate from
// mis-catching declarations ("my favourite song IS x") and conversation
// ("TELL me a story") that merely contain an action-ish word.
const LEADING_COMMAND_RE = /^(open|opne|launch|start|play|pause|resume|stop|next|previous|skip|put on|set|turn|mute|unmute|volume|brightness|full ?screen|minimi|maximi|switch|scroll|type|press|copy|paste|screenshot|lock|search|google|remind|alarm|alaram|wake|shut ?down|restart|close|click|add|mark|remove|delete|cancel|save|send|text|message|msg|show|hide|read)\b/i;
const LIVE_Q_RE = /\b(weather|temperature|forecast|rain|raining|humidity|news|headline|stock|share price|nifty|sensex|crypto|bitcoin|btc|eth|ethereum|price of|how much is|score|match|cricket|football|who won|who is winning)\b/i;
const MEMORY_STATEMENT_RE = /\b(my (favou?rite|fav|name is|birthday|number is|goal is)|remember (that|this)|note that|for the record|just so you know|keep in mind|i am a|i'?m a|i work|i study|i live in)\b/i;
const PREFERENCE_RE = /\b(i (really )?(love|like|enjoy|prefer|hate|dislike|can'?t stand|don'?t (really )?(like|enjoy))|not a fan of|i'?m into|i'?m not into)\b/i;
const CORRECTION_RE = /^(no,?\s|nope,?\s|actually,?\s|that'?s (wrong|not right|incorrect)|i meant|i said|wrong\b|not that)/i;
const TASK_DELEGATION_RE = /\b(research|find me|look up|compare|watch (this|the) price|keep an eye on|monitor|prepare (a|my)|put together|draft (a|me)|organi[sz]e|check (whether|if) i)\b/i;
const EMOTIONAL_RE = /\b(i'?m (so )?(exhausted|tired|drained|stressed|overwhelmed|anxious|sad|down|depressed|lonely|burnt? out|frustrated|hopeless|lost)|i feel (like )?(shit|awful|terrible|empty|nothing|worthless)|i can'?t (do this|anymore|take it)|wasted (the|my) (whole )?day|hate myself)\b/i;
const QUESTION_RE = /\?|\b(what|who|when|where|why|how|which|can you|could you|do you|are you|is it|will it|should i)\b/i;

// Pure classification. Returns { route, needsLLM, confidence, signals } — no
// side effects, no network. Order matters: the most specific / cheapest-to-
// serve routes are checked first so a message is dispatched to the narrowest
// handler that fits.
export function classify(message) {
  const text = String(message || '').trim();
  const signals = [];
  if (!text) return { route: ROUTES.CONVERSATION, needsLLM: false, confidence: 0, signals: ['empty'] };

  // 1. Pure greeting — deterministic, never needs the LLM (a briefing or a
  //    canned warm reply handles it).
  if (GREETING_RE.test(text)) {
    return { route: ROUTES.GREETING, needsLLM: false, confidence: 0.95, signals: ['greeting_pattern'] };
  }

  // 2. Correction — high priority: the user is fixing something, must not be
  //    misrouted as a fresh statement.
  if (CORRECTION_RE.test(text)) {
    signals.push('correction_pattern');
    return { route: ROUTES.CORRECTION, needsLLM: true, confidence: 0.7, signals };
  }

  // 3. Declarations first — "my favourite X is Y" / "I love Z" are statements,
  //    NOT commands, even though they contain action-ish words. Checked before
  //    the device-command gate so they aren't mis-caught. A declaration is a
  //    preference/memory statement that does NOT lead with a command verb.
  const leadsWithCommand = LEADING_COMMAND_RE.test(text);
  if (!leadsWithCommand && PREFERENCE_RE.test(text)) {
    return { route: ROUTES.PREFERENCE, needsLLM: true, confidence: 0.7, signals: ['preference_pattern'] };
  }
  if (!leadsWithCommand && MEMORY_STATEMENT_RE.test(text)) {
    return { route: ROUTES.MEMORY_STATEMENT, needsLLM: true, confidence: 0.7, signals: ['memory_pattern'] };
  }

  // 4. Device command — requires an IMPERATIVE lead (or looksLikeAction with a
  //    clear leading verb). needsLLM=false because the fast pattern path runs
  //    first; the caller escalates to the intent LLM only if patterns miss.
  if (leadsWithCommand && looksLikeAction(text)) {
    signals.push('action_shape', 'leading_command');
    if (/\bwhat'?s? (playing|on|the volume|the time)\b/i.test(text)) {
      return { route: ROUTES.DEVICE_COMMAND, needsLLM: false, confidence: 0.6, signals: [...signals, 'status_query'] };
    }
    return { route: ROUTES.DEVICE_COMMAND, needsLLM: false, confidence: 0.8, signals };
  }

  // 5. Task delegation — "research X for me" — a real task, not chit-chat.
  if (TASK_DELEGATION_RE.test(text)) {
    return { route: ROUTES.TASK_DELEGATION, needsLLM: true, confidence: 0.65, signals: ['delegation_pattern'] };
  }

  // 6. Preference / memory that DID lead with a command verb but wasn't a real
  //    device action (e.g. "remember that..." starts with no command; handled
  //    above — this catches the residual declarative cases).
  if (PREFERENCE_RE.test(text)) {
    return { route: ROUTES.PREFERENCE, needsLLM: true, confidence: 0.65, signals: ['preference_pattern'] };
  }
  if (MEMORY_STATEMENT_RE.test(text)) {
    return { route: ROUTES.MEMORY_STATEMENT, needsLLM: true, confidence: 0.65, signals: ['memory_pattern'] };
  }

  // 7. Emotional statement — needs care, never a canned motivational speech.
  //    Flagged so the brain handles it as emotional context (see prompt).
  if (EMOTIONAL_RE.test(text)) {
    return { route: ROUTES.EMOTIONAL, needsLLM: true, confidence: 0.75, signals: ['emotional_pattern'] };
  }

  // 8. Live-data question — the answer comes from the live data already
  //    injected into the prompt; the brain composes but must not fabricate.
  if (LIVE_Q_RE.test(text)) {
    return { route: ROUTES.LIVE_QUESTION, needsLLM: true, confidence: 0.7, signals: ['live_topic', QUESTION_RE.test(text) ? 'is_question' : 'is_statement'] };
  }

  // 9. Everything else — genuine open-ended conversation, the LLM's real job.
  return { route: ROUTES.CONVERSATION, needsLLM: true, confidence: 0.5, signals: QUESTION_RE.test(text) ? ['is_question'] : ['open_ended'] };
}

// A compact routing decision the chat handler and any future UI can read.
// Adds a human-readable `handler` hint on top of the raw classification.
export function route(message) {
  const c = classify(message);
  const HANDLER = {
    [ROUTES.DEVICE_COMMAND]: 'hands (action engine) → LLM intent only if patterns miss',
    [ROUTES.MEMORY_STATEMENT]: 'background memory extraction + brain acknowledges',
    [ROUTES.PREFERENCE]: 'evolving-preference memory + brain acknowledges',
    [ROUTES.CORRECTION]: 'brain with correction context',
    [ROUTES.LIVE_QUESTION]: 'brain answers from injected live data (no fabrication)',
    [ROUTES.GREETING]: 'deterministic greeting / briefing (no LLM)',
    [ROUTES.TASK_DELEGATION]: 'task runtime + brain confirms scope',
    [ROUTES.EMOTIONAL]: 'brain with emotional-context handling',
    [ROUTES.CONVERSATION]: 'brain (open-ended)',
  };
  return { ...c, handler: HANDLER[c.route] };
}
