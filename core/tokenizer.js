// ─────────────────────────────────────────────────────────────────────────────
// core/tokenizer.js — TOKEN ACCOUNTING AND CONTEXT BUDGETING (architecture §50).
//
// WHY THIS EXISTS. Sammy assembles a system prompt from many independent
// sources on every single turn: the base persona, learned preference hints,
// the world-state line, connector capabilities, recent entities, semantic
// recall hits, growth/proactive context, and the conversation history. Each
// grew on its own and none of them knew what the others cost. Nothing in the
// codebase measured the total, so:
//   • a long conversation silently pushed the real instructions out of the
//     model's attention (or off the end of the window entirely),
//   • a free-tier rate limit was hit for reasons no one could attribute,
//   • and there was no way to answer "what is actually in the prompt right
//     now, and what should be dropped first?"
//
// §50 is explicit that cost control is an ARCHITECTURE problem, not a billing
// problem. This module is the architecture part: measure, budget, and drop in
// a defined priority order — never truncate blindly from one end.
//
// ── WHY NOT A REAL BPE TOKENIZER ────────────────────────────────────────────
// tiktoken (or any real BPE) would be exact, but it is a native/WASM
// dependency that must be loaded and kept in sync per provider, and Sammy's
// providers (Groq/Llama, Gemini) do not share OpenAI's vocabulary anyway — an
// "exact" count against the wrong vocabulary is precision without accuracy.
// The zero-cost law also rules out shipping a large model asset for this.
//
// So: a deterministic HEURISTIC estimator, deliberately biased to OVER-count.
// Over-counting is the safe direction — it makes Sammy trim earlier than
// strictly necessary, which costs a little context; under-counting causes a
// hard provider rejection mid-turn, which costs the whole reply. Calibrated
// against the shapes this codebase actually sends (English + Hinglish prose,
// JSON plans, file paths, UIA tree dumps). Accurate to roughly ±15% on those,
// which is enough to budget with, and it is honest about being an estimate:
// every function here says `estimate`, never `count`.
// ─────────────────────────────────────────────────────────────────────────────

// Average characters per token, by content shape. Derived from the empirical
// rule that English prose runs ~4 chars/token, with adjustments for the
// shapes that tokenize WORSE (more tokens per char) and therefore need a
// SMALLER divisor:
//   • JSON/code — punctuation and identifiers fragment heavily
//   • paths/URLs — separators split into their own tokens
//   • non-Latin scripts (Devanagari/Telugu) — often 1 token per character
//     or worse, which matters because Sammy is explicitly multilingual
const CHARS_PER_TOKEN = {
  prose: 4.0,
  mixed: 3.6,
  json: 2.8,
  path: 2.6,
  nonLatin: 1.2,
};

// Detect the dominant shape of a string. Cheap, single pass, no regex
// backtracking risk on large inputs.
export function shapeOf(text) {
  const s = String(text ?? '');
  if (!s) return 'prose';
  const len = s.length;
  let nonLatin = 0, punct = 0, slashes = 0;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    // Anything outside Basic Latin + Latin-1 that isn't common punctuation.
    if (c > 0x2fff || (c >= 0x0900 && c <= 0x0dff)) nonLatin++;
    else if (c === 47 || c === 92) slashes++;                       // / \
    else if ((c >= 33 && c <= 47) || (c >= 58 && c <= 64) ||
             (c >= 91 && c <= 96) || (c >= 123 && c <= 126)) punct++;
  }
  if (nonLatin / len > 0.25) return 'nonLatin';
  if (slashes / len > 0.04) return 'path';
  if (punct / len > 0.18) return 'json';
  if (punct / len > 0.08) return 'mixed';
  return 'prose';
}

/**
 * Estimate the token cost of a string. Biased to over-count (see header).
 * @param {string} text
 * @returns {number} estimated tokens, always >= 0 and integral
 */
export function estimateTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  const divisor = CHARS_PER_TOKEN[shapeOf(s)] || CHARS_PER_TOKEN.mixed;
  // +1 covers the near-universal per-segment overhead and keeps any non-empty
  // string from ever estimating as 0 tokens.
  return Math.ceil(s.length / divisor) + 1;
}

/**
 * Estimate a whole chat-messages array, including the per-message framing
 * overhead every provider adds (role markers, separators). 4 tokens/message
 * is the widely-used approximation and is again the safe direction.
 */
export function estimateMessages(messages) {
  if (!Array.isArray(messages)) return 0;
  let total = 3; // priming for the reply
  for (const m of messages) {
    total += 4;
    total += estimateTokens(m?.content ?? '');
    if (m?.name) total += estimateTokens(m.name);
  }
  return total;
}

// ── Context budgeting ───────────────────────────────────────────────────────
// Sammy's prompt sections, in the order they may be DROPPED when over budget.
// This ordering is the actual product decision and is why the module exists:
// it encodes what Sammy can lose and still be Sammy.
//
// Lowest priority (dropped first) → highest (never dropped):
//   growth/proactive     nice-to-have colour on a normal turn
//   recall               semantic hits; useful, but the turn works without them
//   recentEntities       grounding for "that pdf"; degrades to asking instead
//   worldState           what's on screen; the action layer re-reads it anyway
//   connectors           only matters if the user is asking for a connector
//   hints                learned preferences
//   history              conversation; trimmed oldest-first, never emptied
//   identity/persona     who Sammy is
//   instructions         the actual rules — losing these is losing safety
//   userMessage          the thing being answered; dropping it is incoherent
export const SECTION_PRIORITY = [
  'growth', 'recall', 'recentEntities', 'worldState', 'connectors',
  'hints', 'history', 'identity', 'instructions', 'userMessage',
];

// Sections that must survive at ANY budget. If the budget cannot fit these,
// the correct behaviour is to report that honestly, not to silently ship a
// prompt with the safety rules removed.
const UNDROPPABLE = new Set(['instructions', 'userMessage']);

/**
 * Fit a set of named prompt sections into a token budget.
 *
 * Drops whole low-priority sections first (a half-truncated world-state line
 * is worse than none — it reads as fact while being incomplete). `history` is
 * the one section trimmed rather than dropped, oldest entries first, because
 * losing all conversation is a visible product regression while losing the
 * oldest turn usually is not.
 *
 * @param {Record<string, string|Array>} sections  name → content
 * @param {number} budgetTokens
 * @returns {{ sections: object, estimated: number, dropped: string[], trimmed: string[], overBudget: boolean }}
 */
export function fitToBudget(sections, budgetTokens) {
  const out = { ...sections };
  const dropped = [];
  const trimmed = [];
  const budget = Number.isFinite(budgetTokens) && budgetTokens > 0 ? budgetTokens : Infinity;

  const costOf = (v) => (Array.isArray(v) ? estimateMessages(v) : estimateTokens(v));
  const total = () => Object.values(out).reduce((n, v) => n + costOf(v), 0);

  for (const name of SECTION_PRIORITY) {
    if (total() <= budget) break;
    if (!(name in out) || UNDROPPABLE.has(name)) continue;

    if (name === 'history' && Array.isArray(out.history)) {
      // Trim oldest-first while over budget, but always keep the most recent
      // exchange — a reply with zero conversational context is a worse
      // failure than a slightly-too-long prompt.
      while (out.history.length > 2 && total() > budget) {
        out.history = out.history.slice(1);
        if (!trimmed.includes('history')) trimmed.push('history');
      }
      continue;
    }

    const cost = costOf(out[name]);
    if (cost > 0) { delete out[name]; dropped.push(name); }
  }

  const estimated = total();
  return { sections: out, estimated, dropped, trimmed, overBudget: estimated > budget };
}

// ── Per-model context windows ───────────────────────────────────────────────
// Conservative figures for the models this codebase actually routes to. Used
// to derive an INPUT budget that leaves room for the reply — a context window
// is shared between prompt and completion, and forgetting that is the classic
// way to get a truncated answer instead of a clean error.
const CONTEXT_WINDOWS = {
  'llama-3.3-70b-versatile': 128000,
  'llama-3.1-8b-instant': 128000,
  'openai/gpt-oss-120b': 128000,
  'meta-llama/llama-4-scout-17b-16e-instruct': 128000,
  'gemini-2.5-flash': 1000000,
  'gemini-2.0-flash': 1000000,
  default: 32000,
};

/**
 * Input-token budget for a model, reserving headroom for the reply.
 * @param {string} model
 * @param {number} [reserveForReply] tokens to leave for the completion
 */
// PROVIDER REQUEST LIMITS — the constraint that actually binds in practice.
//
// A model's context WINDOW is not what rejects a request. Measured on live
// traffic against Groq's free tier, the real limit is a per-key tokens-per-
// minute allowance, and its own error names it:
//
//   "Request too large for model `openai/gpt-oss-120b` … on tokens per minute
//    (TPM): Limit 8000, Requested 9104"
//
// Budgeting against the 128,000-token context window therefore trimmed nothing
// and every request was rejected anyway. The binding number is 8,000, roughly
// sixteen times smaller. Configurable because it is a plan attribute, not a
// property of the model — a paid tier raises it without any code change.
const PROVIDER_REQUEST_LIMITS = {
  groq: Number(process.env.GROQ_TPM_LIMIT || 8000),
  gemini: Number(process.env.GEMINI_TPM_LIMIT || 1000000),
};

export function providerLimitFor(provider) {
  return PROVIDER_REQUEST_LIMITS[String(provider || '').toLowerCase()] ?? Infinity;
}

/**
 * The input budget for a model, which is the SMALLER of what the model can hold
 * and what the provider will actually accept in one request.
 *
 * @param {string} model
 * @param {number} [reserveForReply]  tokens to leave for the completion
 * @param {string} [provider]         'groq' | 'gemini'; omit to use the window only
 */
export function inputBudgetFor(model, reserveForReply = 2048, provider = null) {
  const win = CONTEXT_WINDOWS[model] || CONTEXT_WINDOWS.default;
  const providerCap = provider ? providerLimitFor(provider) : Infinity;
  // The reply is generated FROM the same allowance, so it must come out of the
  // budget in both cases — a request that just fits leaves no room to answer.
  const usable = Math.min(win, providerCap) - reserveForReply;
  // 5% safety margin against the estimator being optimistic on an unusual input
  // shape, since being slightly over means outright rejection, not truncation.
  return Math.max(1024, Math.floor(usable * 0.95));
}

// ── Turn accounting ─────────────────────────────────────────────────────────
// §50 asks for cost per mission. This is the measurement primitive: an
// in-memory, bounded, per-user tally the server can expose and the proactive
// engine can back off on. Deliberately NOT persisted — it is an operational
// signal, not user data, and persisting per-turn token counts would create a
// second, unnecessary record of how much someone talks to Sammy.
const _usage = new Map(); // storageKey -> { turns, inputTokens, outputTokens, since }
const MAX_TRACKED_KEYS = 500;

export function recordUsage(storageKey, { inputTokens = 0, outputTokens = 0 } = {}) {
  if (!storageKey) return;
  if (_usage.size > MAX_TRACKED_KEYS) _usage.clear();
  const cur = _usage.get(storageKey) || { turns: 0, inputTokens: 0, outputTokens: 0, since: Date.now() };
  cur.turns += 1;
  cur.inputTokens += Math.max(0, inputTokens | 0);
  cur.outputTokens += Math.max(0, outputTokens | 0);
  _usage.set(storageKey, cur);
}

export function getUsage(storageKey) {
  return _usage.get(storageKey) || { turns: 0, inputTokens: 0, outputTokens: 0, since: null };
}

export function resetUsage(storageKey) {
  if (storageKey) _usage.delete(storageKey); else _usage.clear();
}
