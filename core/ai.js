import fetch from 'node-fetch';
import { excludeCoolingKeys as excludeCoolingGroqKeys, markKeyCooling as markGroqKeyCooling } from './groqKeyPool.js';
import { excludeCoolingKeys as excludeCoolingGeminiKeys, markKeyCooling as markGeminiKeyCooling } from './geminiKeyPool.js';
import { routeModel, registerProvider, defineCapability, CAPABILITIES } from './modelRouter.js';
import { PHASE as LAT, currentTurn as latTurn, record as latRecord } from './latency.js';

// ─────────────────────────────────────────────────────────────────────────────
// SAMMY BRAIN — ₹0 forever. A LADDER of free models so Sammy rarely runs dry:
//   Groq 70B → Groq 8B-instant → Gemini Flash → Gemini Flash-Lite → cached reply.
// Each Groq/Gemini MODEL has its own separate free daily limit, so stacking models
// multiplies our free capacity at zero cost. Real token streaming + abort-watchdog.
// ─────────────────────────────────────────────────────────────────────────────

// Ordered best→cheapest. Each has an independent free daily quota — a longer
// ladder also means more total daily capacity, not just better answers.
// SPEED-FIRST REORDER (2026-07-14, founder: "3-15+ seconds is too slow — jet
// speed for normal, deep reasoning only when asked"). Measured live, same
// message, same conditions: gpt-oss-120b (reasoning model, thinks silently
// before its first visible token) took 3506ms to first token / 6388ms total.
// llama-3.3-70b (no hidden reasoning) took 1146ms to first token / 2750ms
// total — 3x faster to first token, still a full, good answer. The reasoning
// tax is invisible latency, not visible quality most of the time, so it's the
// wrong default for every message. llama-3.3-70b is now primary; gpt-oss-120b
// and qwen3-32b stay in the ladder as smart fallback tiers (quota-pool value
// preserved) and are what "research:" / explicit-depth paths can reach for.
// MODEL MIGRATION (2026-08-17, urgent): Groq discontinued llama-3.3-70b-
// versatile and llama-3.1-8b-instant on 2026-08-16, and qwen/qwen3-32b on
// 2026-07-17 (confirmed live: all three returned HTTP 404 "model_not_found"
// from the real API, across multiple different keys/orgs in the pool — not
// a single bad key). This silently broke EVERY Groq call in the product
// (every ladder tier failed, every message fell through to Gemini/cache).
// Replaced per Groq's own documented migration guidance: llama-3.3-70b ->
// qwen/qwen3.6-27b (openai/gpt-oss-120b was already in this ladder, so using
// it again for BOTH replacements would silently drop a ladder tier), qwen3-
// 32b -> qwen/qwen3.6-27b, llama-3.1-8b-instant -> openai/gpt-oss-20b (also
// Groq's fastest current model, ~1000 tok/s vs gpt-oss-120b's ~500). All
// three replacement IDs verified live (real 200 OK responses) before this
// change. Same substitution applied everywhere else in the codebase this
// session that hardcoded any of the three dead model IDs.
const GROQ_MODELS = (process.env.GROQ_MODELS ||
  'openai/gpt-oss-120b,openai/gpt-oss-20b').split(',').map(s => s.trim()).filter(Boolean);
// Models whose raw output embeds a visible <think>…</think> reasoning block
// IN the content itself (unlike gpt-oss, whose thinking doesn't leak into
// content) — verified live 2026-07-13: qwen3-32b answered well, but a naive
// stream would have dumped its raw internal monologue ("Okay, the user is
// asking...") straight into the chat before the real reply. streamGroq strips
// this for any model in this set; add future thinking models here, not a
// special case per model.
const THINKING_MODELS = new Set(['qwen/qwen3.6-27b']); // qwen3-32b entry removed 2026-08-17 (model discontinued, see GROQ_MODELS comment above); gpt-oss models use separate reasoning field, not think tags
// gemini-2.0-flash → gemini-2.5-flash: same live check found 2.5-flash (and
// beyond) accessible on this key, materially stronger than 2.0. 2.5-flash
// defaults to hidden "thinking" tokens that ate the whole output budget in
// testing (truncated replies) — disabled via thinkingConfig below, giving the
// quality jump with none of the latency/truncation cost. flash-lite kept as
// the fast, non-thinking fallback tier.
// BUG-041 (overnight stress test, 2026-08-18): the fallback tiers
// gemini-2.0-flash / gemini-2.0-flash-lite are DECOMMISSIONED by Google —
// live probe against the real API returned 404 "no longer available...
// use models/gemini-3.6-flash" / "...gemini-3.5-flash-lite" for every
// single call. This meant that any time gemini-2.5-flash alone was
// rate-limited (trivially easy — only 2 pool keys), the ENTIRE Gemini tier
// failed outright with no working fallback, collapsing straight to the
// honest rate-limit message (or, combined with BUG-040's Groq TPM ceiling,
// to ~18s of dead-end ladder walking before that message). Replaced with
// the real, live-verified current model names (both confirmed 200 with real
// content via direct API probe just now); gemini-2.5-flash-lite was ALSO
// tried and is 404 ("no longer available to new users"), so it is not used.
//
// RE-PROBED 2026-08-23 -- and the head of this ladder had gone bad in a way the
// previous fix could not have predicted: gemini-2.5-flash is not retired, it is
// QUOTA-EXHAUSTED (429 on every key in the pool, every time). A retired model
// fails loudly with a 404; an exhausted one fails exactly like ordinary load,
// so leading with it cost a doomed round trip on EVERY call while looking
// perfectly healthy. gemini-3.6-flash was also dropped: it answers, but took
// 3.3s on text and timed out at 45s on an image, which is not a fallback.
// Current order is fastest-verified-first, each confirmed 200 with real content
// on real keys: gemini-flash-lite-latest (713ms), gemini-3.1-flash-lite
// (698ms), gemini-3.5-flash (1412ms, best quality of the three).
const GEMINI_MODELS = (process.env.GEMINI_MODELS ||
  'gemini-flash-lite-latest,gemini-3.1-flash-lite,gemini-3.5-flash').split(',').map(s => s.trim()).filter(Boolean);

// 512 → 1400 (2026-07-13, founder decision "forget about keys"): 512 hard-capped
// every reply, so a real knowledge question ("how do I create a website?") got
// cut off mid-answer or answered shallow — and the user switches to ChatGPT,
// which is exactly the product loss Sammy exists to prevent. Brevity for casual
// chat is enforced by the PROMPT (match their length), not by strangling the
// token ceiling for everyone.
const MAX_TOKENS  = 1400;
const TEMPERATURE = 0.85;

const CONNECT_INACTIVITY_MS = 12000;
const HARD_CAP_MS           = 45000;

// LADDER WALL-CLOCK BOUND (2026-07-15, Engineer A — latency pass). Reproduced
// live: with the shared 34-key Groq pool broadly rate-limited within the same
// per-minute window (real burst load, not hypothetical — a handful of back-
// to-back test calls was enough to trigger it), a single askSammy() call took
// 90.8s wall-clock, because the OLD retry loop had no ceiling — it walked all
// 34 keys × 4 GROQ_MODELS (up to 136 sequential attempts) before ever falling
// through to Gemini. This never touches the SUCCESS path (a working attempt
// still streams and returns exactly as it always did — verified: 3 fresh
// isolated calls after the storm cleared measured 915ms/967ms/1986ms, right
// in the founder's 1-3s target) — it only caps how long a FAILING ladder may
// keep retrying before handing off to the next tier (next model → Gemini →
// the honest rate-limit message), which is what keeps normal-chat latency
// bounded during a rate-limit storm instead of a 90s+ stall. Generous versus
// real single-attempt latency (200ms-2s measured) so genuine multi-key
// rotation for a handful of bad/rate-limited keys still has room to succeed.
const GROQ_LADDER_DEADLINE_MS   = Number(process.env.GROQ_LADDER_DEADLINE_MS)   || 30000;
const GEMINI_LADDER_DEADLINE_MS = Number(process.env.GEMINI_LADDER_DEADLINE_MS) || 4000;

// Per-storageKey (2026-07-08, checkpoint gap closed): was a single shared
// boolean — under true concurrent hosted requests, Request A's 429 could get
// reset by Request B starting (streamSammy resets it at the top of every
// call), corrupting which request's response actually gets labeled
// "rate limited". Provider rate limits are per-KEY anyway (Groq/Gemini quota
// is tied to the key used, not to Sammy's own concept of a user), so scoping
// this by storageKey — which determines which keys were even tried — is the
// semantically correct fix, not just a defensive one.
const _rateLimitedByKey = new Map(); // storageKey -> boolean
const DEFAULT_RL_KEY = '_default';
function getRateLimited(storageKey) { return _rateLimitedByKey.get(storageKey || DEFAULT_RL_KEY) || false; }
function setRateLimited(storageKey, val) {
  const k = storageKey || DEFAULT_RL_KEY;
  if (!_rateLimitedByKey.has(k)) evictOldestIfFull(_rateLimitedByKey);
  _rateLimitedByKey.set(k, val);
}

// Shared bound for the per-storageKey Maps below (keys/last-reply/rotation) —
// same reasoning as agent/conversationState.js's session cap: these live for
// the whole process lifetime, one entry per distinct storageKey ever seen, so
// a long-running hosted process needs a hard ceiling rather than unbounded
// growth. Insertion order eviction (Map preserves it) is good enough here —
// unlike conversationState's data this isn't read-heavy enough to need LRU.
const MAX_TRACKED_KEYS = 5000;
function evictOldestIfFull(map) {
  if (map.size < MAX_TRACKED_KEYS) return;
  const oldest = map.keys().next().value;
  if (oldest !== undefined) map.delete(oldest);
}

// Per-storageKey "last known good reply" — was a single shared string, meaning
// under concurrent hosted use Alice could be shown BOB'S last successful reply
// as her fallback when her own request came up empty. Real personal-data leak
// vector, same class as the key-pool fix below.
const _lastReplyByKey = new Map(); // storageKey -> reply text
const DEFAULT_LAST_REPLY = 'Give me a sec bro.';
function getLastReply(storageKey) { return _lastReplyByKey.get(storageKey) || DEFAULT_LAST_REPLY; }
function setLastReply(storageKey, text) {
  if (!storageKey) return;
  if (!_lastReplyByKey.has(storageKey)) evictOldestIfFull(_lastReplyByKey);
  _lastReplyByKey.set(storageKey, text);
}

// Honest message when EVERY free model is exhausted — never a cryptic stall.
// Exported so callers that need STRUCTURED output (e.g. goalDiscoveryEngine's
// decomposeOutcome) can recognize "the model honestly declined to answer" as
// a DISTINCT case from "the model answered but gave malformed JSON" — treating
// this sentinel string as if it were content-to-parse produces a misleading
// "invalid JSON" diagnosis that hides the real, actionable cause.
// Product Polish (founder directive, 2026-08-07: "the user must NEVER see
// API keys, Groq, Gemini, .env... replace every developer-facing message
// with user-facing intelligence"). This is the SAME sentinel every rate-
// limit call site across the codebase already compares against by
// reference (`raw === RATE_LIMIT_MSG`) — fixing the copy here, in one
// place, fixes it everywhere at once, never a scattered per-call-site patch.
// Stable, non-reversible label for a credential, for logs. Not a security
// boundary — just the difference between naming a key and printing part of it.
function keyTag(key) {
  const k = String(key || '');
  if (!k) return 'none';
  let h = 5381;
  for (let i = 0; i < k.length; i++) h = ((h * 33) ^ k.charCodeAt(i)) >>> 0;
  return 'key#' + h.toString(36).slice(0, 6);
}

export const RATE_LIMIT_MSG =
  "Ayy bro — I've hit my thinking limit for the moment, that's just how it goes running lean and free 😅. " +
  "Give me a few minutes to recharge and I'll be right back — keep talking to me in the meantime.";

// Honest message when every provider fails for a NON-rate-limit reason (all keys
// invalid/revoked, network down, every model 5xx). Reliability audit 2026-07-15
// (Finding 1): this path previously re-served getLastReply() — the user's last
// GOOD reply to a DIFFERENT question — as the answer to the current one, which
// reads as a real (but wrong) response and violates Rule Zero. Now it's honest
// about the failure instead of disguising it as a stale answer.
export const BRAIN_ERROR_MSG =
  "Hmm — I'm having trouble reaching my thinking right now, might just be a hiccup on my end. " +
  "Give me a moment and try again, bro.";

// ── BYO-KEY (bring your own) ────────────────────────────────────────────────
// The user can paste their OWN free Groq/Gemini keys. Those are tried FIRST, and
// if they ever fail (429/quota/invalid) we fall straight through to the shared
// 40-key pool below — so nothing ever breaks. Set from server.js on boot + save.
//
// Per-storageKey (2026-07-08, AI-002/Phase D): `_userGroqKeys`/`_userGeminiKeys`
// were flat module-level arrays — ONE global "current user's keys" shared by
// every in-flight request. Under a single local install this is correct (one
// user per process); the moment a hosted process serves concurrent accounts,
// Alice's pasted key would be usable for Bob's chat and vice versa — exactly
// the leak this phase's directive named. Fixed to a Map keyed by storageKey.
// `_groqIdx`'s round-robin also moved from one shared index to per-storageKey,
// since different accounts' key lists differ in length/content — sharing one
// index across them doesn't mean anything coherent.
const _userKeysByStorageKey = new Map(); // storageKey -> { groq: [], gemini: [] }
const _groqIdxByStorageKey = new Map();  // storageKey -> rotation index

export function setUserApiKeys(storageKey, { groq, gemini } = {}) {
  if (!storageKey) return;
  const prev = _userKeysByStorageKey.get(storageKey) || { groq: [], gemini: [] };
  if (!_userKeysByStorageKey.has(storageKey)) evictOldestIfFull(_userKeysByStorageKey);
  const next = { ...prev };
  if (Array.isArray(groq)) next.groq = groq.filter((k) => typeof k === 'string' && k.length > 10);
  if (Array.isArray(gemini)) next.gemini = gemini.filter((k) => typeof k === 'string' && k.length > 10);
  _userKeysByStorageKey.set(storageKey, next);
}
export function getUserKeyCounts(storageKey) {
  const v = (storageKey && _userKeysByStorageKey.get(storageKey)) || { groq: [], gemini: [] };
  return { groq: v.groq.length, gemini: v.gemini.length };
}

// Supports GROK_API_KEY_1 … GROK_API_KEY_200. THIS account's own keys first,
// then the shared pool (the pool itself is Sammy's own resource, correctly
// global — not personal data, unlike the user-pasted keys above it).
// Ceiling raised 40→200 (2026-07-13): the founder is loading 100+ keys to kill
// rate limits, but the loop stopped at 40 so keys 41+ were silently ignored.
const KEY_MAX = 200;
// Cooldown filter applied AFTER assembling the full list (own keys + shared
// pool): a key that any concurrent caller just got 429'd on is skipped here
// for every subsequent caller too, closing the "two friends fire deep
// research goals in the same millisecond" gap (Founder Directive, 2026-07-17
// — see core/groqKeyPool.js). excludeCoolingKeys never empties a non-empty
// list outright, so total exhaustion still degrades to retrying, not failing.
const GROQ_KEYS = (storageKey) => {
  const own = (storageKey && _userKeysByStorageKey.get(storageKey)?.groq) || [];
  const keys = [...own];
  for (let i = 1; i <= KEY_MAX; i++) {
    const k = process.env[`GROK_API_KEY_${i}`];
    if (k && !k.startsWith('your_')) keys.push(k);
  }
  return excludeCoolingGroqKeys(keys);
};

// Supports GEMINI_API_KEY_1 … GEMINI_API_KEY_200. Same per-account-first order.
const GEMINI_KEYS = (storageKey) => {
  const own = (storageKey && _userKeysByStorageKey.get(storageKey)?.gemini) || [];
  const keys = [...own];
  for (let i = 1; i <= KEY_MAX; i++) {
    const k = process.env[`GEMINI_API_KEY_${i}`];
    if (k && !k.startsWith('your_')) keys.push(k);
  }
  return excludeCoolingGeminiKeys(keys);
};

function nextGroqKey(storageKey) {
  const keys = GROQ_KEYS(storageKey);
  if (!keys.length) return null;
  const idxKey = storageKey || '_default';
  const idx = _groqIdxByStorageKey.get(idxKey) || 0;
  const key = keys[idx % keys.length];
  if (!_groqIdxByStorageKey.has(idxKey)) evictOldestIfFull(_groqIdxByStorageKey);
  _groqIdxByStorageKey.set(idxKey, (idx + 1) % keys.length);
  return key;
}

// Test-only introspection: returns which key STRINGS would be tried, in order,
// for a given storageKey — never logs/prints this itself, callers decide how
// much (if any) to redact. Used by the Phase-D isolation test instead of
// intercepting real network calls with fake keys.
export function _debugKeyOrderForTest(storageKey) {
  return { groq: GROQ_KEYS(storageKey), gemini: GEMINI_KEYS(storageKey) };
}

// ── Abort watchdog: kills a stalled request. reset() on each chunk keeps it alive.
function makeAborter(inactivityMs = CONNECT_INACTIVITY_MS, hardMs = HARD_CAP_MS) {
  const ac = new AbortController();
  let idle = setTimeout(() => ac.abort(), inactivityMs);
  const hard = setTimeout(() => ac.abort(), hardMs);
  return {
    signal: ac.signal,
    reset() { clearTimeout(idle); idle = setTimeout(() => ac.abort(), inactivityMs); },
    clear() { clearTimeout(idle); clearTimeout(hard); },
  };
}

// ── Parse a node-fetch body stream into trimmed SSE lines.
async function* sseLines(body, aborter) {
  let buffer = '';
  for await (const chunk of body) {
    aborter?.reset();
    buffer += chunk.toString('utf8');
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) yield line;
    }
  }
  if (buffer.trim()) yield buffer.trim();
}

// Stream-safe <think>…</think> stripper for THINKING_MODELS. The tag can
// arrive split across many SSE token chunks, so this can't just regex a
// single chunk — it buffers through the sniff/thinking/answering phases and
// releases only real-answer text. Returns a fresh filter per attempt (call
// once per streamGroq attempt, feed each raw token through it).
function makeThinkFilter() {
  let phase = 'sniff'; // 'sniff' (deciding) -> 'thinking' (inside <think>) -> 'answer' (pass-through)
  let buf = '';
  const OPEN = '<think>', CLOSE = '</think>';
  return function filter(token) {
    buf += token;
    for (;;) {
      if (phase === 'sniff') {
        if (buf.startsWith(OPEN)) { buf = buf.slice(OPEN.length); phase = 'thinking'; continue; }
        if (OPEN.startsWith(buf)) return ''; // still a valid prefix of "<think>" — wait for more before deciding
        phase = 'answer'; continue; // definitively not a think-tag opener
      }
      if (phase === 'thinking') {
        const idx = buf.indexOf(CLOSE);
        if (idx === -1) return ''; // still inside the block — keep buffering silently, release nothing yet
        buf = buf.slice(idx + CLOSE.length);
        phase = 'answer';
        continue;
      }
      // phase === 'answer': everything from here on (including the tail
      // right after </think>) is real reply text — pass it straight through.
      const out = buf; buf = '';
      return out;
    }
  };
}

// Non-streaming counterpart to makeThinkFilter() — for callers that get a
// single complete string back from a THINKING_MODELS model (e.g.
// live/research.js's synthesize(), which hits Groq directly with its own
// fetch rather than going through streamSammy/askSammy). Real leak found
// live (2026-08-18): synthesize() returned qwen/qwen3.6-27b's raw
// completion straight to the user, <think>…</think> block and all — this
// filter never ran because that call path doesn't touch streamGroq at all.
// Handles a truncated/missing closing tag (drops everything from <think>
// to end of string) so a cut-off response can't leak half a reasoning dump.
export function stripThinkTags(text) {
  if (!text) return text;
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<think>[\s\S]*$/i, '').trim();
}

// ── Task-complexity-aware model routing (2026-08-14) ────────────────────────
// Real gap: every message — "ok", "thanks", and a genuine multi-part
// reasoning question alike — walked the SAME fixed ladder starting at
// llama-3.3-70b-versatile (the biggest, slowest model in the pool). That's a
// reliability fallback chain, not cost/complexity-aware routing: a one-word
// acknowledgment pays the same latency and burns the same scarce 70B-model
// quota as a real question, and today's OWN rate-limit exhaustion earlier
// this session (see core/groqKeyPool.js's COOLDOWN_MS) is a live example of
// why that quota is worth conserving.
//
// Deterministic classifier, NO LLM call (routing to an LLM to decide which
// LLM to use would defeat the purpose) — a short, question-free message
// matching a real closed-set of acknowledgment/greeting patterns is
// classified 'trivial' and gets llama-3.1-8b-instant (fastest, highest
// free-tier quota, already last in the ladder) tried FIRST instead of last.
// Deliberately narrow and conservative: anything that doesn't clearly match
// stays 'normal' and takes the EXACT existing ladder order — this only ever
// reorders the ladder for the unambiguous trivial case, never removes a
// model or changes the fallback chain itself, so reliability is unaffected.
const TRIVIAL_RE = /^(hi|hey|hello|yo|sup|ok|okay|k|kk|thanks|thank you|thanks?\s*bro|thx|ty|yes|yeah|yep|no|nope|nah|lol|lmao|haha|cool|nice|bye|sure|alright|got it|gotcha|gm|gn|good morning|good night|np|no problem|welcome)[.!]?$/i;
export function classifyComplexity(messages) {
  const lastUser = [...(messages || [])].reverse().find((m) => m?.role === 'user');
  const text = String(lastUser?.content || '').trim();
  if (!text) return 'normal';
  if (text.includes('?')) return 'normal'; // any real question always gets the strongest-first order
  if (text.length <= 20 && TRIVIAL_RE.test(text)) return 'trivial';
  return 'normal';
}

// Reorders GROQ_MODELS so llama-3.1-8b-instant is tried first for 'trivial'
// messages, preserving the rest of the ladder unchanged as fallback. Falls
// back to the untouched default order for anything not unambiguously trivial.
// Exported (same precedent as memory/autoMemory.js's shouldSkipBiographicalSave)
// so the deterministic eval suite can verify real routing decisions without
// exercising the network/LLM path — burning real Groq quota to test a quota-
// conservation feature would be a little on the nose.
export function modelLadderFor(messages) {
  if (classifyComplexity(messages) !== 'trivial') return GROQ_MODELS;
  const fast = 'openai/gpt-oss-20b';
  if (!GROQ_MODELS.includes(fast)) return GROQ_MODELS;
  return [fast, ...GROQ_MODELS.filter((m) => m !== fast)];
}

// ── GROQ streaming — walks the model ladder; rotates keys on 429/failure.
async function* streamGroq(messages, storageKey, temperature = TEMPERATURE) {
  const keys = GROQ_KEYS(storageKey);
  if (!keys.length) throw new Error('no_groq_keys');

  const ladderStart = Date.now();
  let lastErr;
  groqLadder:
  for (const model of modelLadderFor(messages)) {
    console.error('[streamGroq] Trying model:', model);
    for (let attempt = 0; attempt < keys.length; attempt++) {
      if (Date.now() - ladderStart > GROQ_LADDER_DEADLINE_MS) break groqLadder;
      const key = nextGroqKey(storageKey);
      // WHICH key, not any of the key. The previous line logged the first 20
      // characters of a ~56-character credential on every single call — enough
      // to identify the key and to narrow whatever is left of it, written to
      // stdout where logs get collected, shipped and pasted into issues.
      //
      // A short digest keeps the entire diagnostic value ("attempt 2 used a
      // different key from attempt 1") and carries no credential material.
      console.error('[streamGroq] Using key:', keyTag(key));
      const ab = makeAborter();
      try {
        const __body = JSON.stringify({ model, messages, max_tokens: MAX_TOKENS, temperature, stream: true });
        const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
          body: __body,
          signal: ab.signal,
        });

        console.error('[streamGroq] Response status:', res.status);
        if (res.status === 429) { setRateLimited(storageKey, true); markGroqKeyCooling(key); lastErr = new Error('groq_429'); ab.clear(); continue; }

        // ── 413 IS A RATE LIMIT, NOT A SIZE ERROR (fixed 2026-08-23) ───────
        // Measured on live traffic: every LLM turn took 9–13s while the
        // deterministic path took 200–900ms, and the log showed 100+ 413s per
        // turn. Groq's own body says what it actually is:
        //
        //   "Request too large … on tokens per minute (TPM): Limit 8000,
        //    Requested 9104"   type:"tokens"  code:"rate_limit_exceeded"
        //
        // So the request exceeds a PER-KEY, PER-MINUTE token allowance. Two
        // consequences the old handling got wrong:
        //
        //  1. It fell into the generic !res.ok branch, which does NOT cool the
        //     key — so the same over-budget request was replayed against every
        //     key in the pool, ~100 round trips that could not possibly
        //     succeed, before finally reaching another provider. That is where
        //     the 9–13 seconds went. It was never model latency.
        //
        //  2. A request that is too large for THIS model's TPM will be too
        //     large for the next key too — the limit is per key per minute, and
        //     the payload is identical. Retrying is pure waste. Break to the
        //     next MODEL immediately (different models carry different TPM
        //     allowances), and let the provider ladder move on if none fit.
        //
        // The key is cooled because it genuinely did just consume its budget,
        // which is the same reason 429 cools one.
        if (res.status === 413) {
          setRateLimited(storageKey, true);
          markGroqKeyCooling(key);
          lastErr = new Error('groq_413_tpm');
          ab.clear();
          break; // next model, not next key — every key would fail identically
        }
        if (!res.ok) {
          lastErr = new Error('groq_' + res.status); ab.clear(); continue;
        }

        let full = '';
        const think = THINKING_MODELS.has(model) ? makeThinkFilter() : null;
        for await (const line of sseLines(res.body, ab)) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') break;
          try {
            const delta = JSON.parse(data).choices?.[0]?.delta;
            if (!delta) continue;
            let token = delta.content;
            if (!token && delta.reasoning) continue;
            if (!token) continue;
            // `think`, the filter built ONCE above -- not a fresh one per token.
            // makeThinkFilter is a STATEFUL stream filter (its own comment says
            // "call once per streamGroq attempt"): it has to remember whether it
            // is currently inside a <think> block, because the tag arrives split
            // across SSE chunks. Rebuilding it per token threw that memory away
            // every time, so it could only ever strip a block that arrived whole
            // inside one token, and everything after the first token was passed
            // straight through.
            //
            // The leak was real and had two victims. Users saw the model's own
            // internal monologue in chat replies. And machine parsers got it
            // too: capability selection asks for strict JSON, and votes came
            // back beginning with a raw think block, which JSON.parse rejects --
            // so 2 of 3 votes were discarded, no majority ever formed, and the
            // goal was reported as "no capability matched". Sammy denying its
            // own abilities because it could not read its own answer.
            if (think) token = think(token);
            if (token) { full += token; yield token; }
          } catch { /* skip malformed SSE frame */ }
        }
        ab.clear();
        if (full.trim()) { setLastReply(storageKey, full.trim()); return; }
        lastErr = new Error('groq_empty');
      } catch (e) {
        ab.clear();
        lastErr = e;
        console.error('[streamGroq] Error:', e.message);
      }
    }
    // all keys exhausted for this model → drop to the next (cheaper) model
  }
  throw lastErr || new Error('groq_failed');
}

// ── GEMINI streaming (fallback ladder) — SSE via streamGenerateContent.
async function* streamGemini(messages, storageKey, temperature = TEMPERATURE) {
  const keys = GEMINI_KEYS(storageKey);
  if (!keys.length) throw new Error('no_gemini_keys');

  const sys = messages.find(m => m.role === 'system')?.content ?? '';
  const contents = messages
    .filter(m => m.role !== 'system')
    .map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));

  const ladderStart = Date.now();
  let lastErr;
  geminiLadder:
  for (const model of GEMINI_MODELS) {
    for (let i = 0; i < keys.length; i++) {
      // See GROQ_LADDER_DEADLINE_MS comment — same bound, Gemini's own budget.
      if (Date.now() - ladderStart > GEMINI_LADDER_DEADLINE_MS) break geminiLadder;
      const key = keys[i];
      const ab = makeAborter();
      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`,
          {
            method: 'POST',
            // KEY IN HEADER, NOT URL (2026-08-25, finding C10) — same reason
            // as core/providerCall.js: URLs land in proxy and access logs;
            // headers do not.
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
            body: JSON.stringify({
              system_instruction: { parts: [{ text: sys }] },
              contents,
              // thinkingBudget:0 — gemini-2.5-flash defaults to hidden "thinking"
              // tokens that consumed the whole maxOutputTokens budget in testing
              // and truncated the visible reply to nothing. Originally assumed
              // "harmless no-op on other models" — BUG-042 (overnight stress
              // test, 2026-08-18): live-verified that's false for gemini-3.x —
              // it returns a hard 400 INVALID_ARGUMENT, not a no-op, which was
              // silently killing the entire fallback tier every time 2.5-flash
              // alone was rate-limited. Only send it to the model family it was
              // actually verified against.
              generationConfig: { maxOutputTokens: MAX_TOKENS, temperature, ...(model.startsWith('gemini-2.5') ? { thinkingConfig: { thinkingBudget: 0 } } : {}) },
            }),
            signal: ab.signal,
          }
        );

        if (res.status === 429) { setRateLimited(storageKey, true); markGeminiKeyCooling(key); lastErr = new Error('gemini_429'); ab.clear(); continue; }
        if (!res.ok)            { lastErr = new Error('gemini_' + res.status); ab.clear(); continue; }

        let full = '';
        // Filtered UNCONDITIONALLY here, unlike the Groq branch which consults
        // THINKING_MODELS. Two reasons, and the first is the one that bit.
        //
        // This branch had NO think filter at all, and THINKING_MODELS lists
        // only a Groq model — so nothing on the Gemini path was ever stripped.
        // Gemini 3.x models do emit <think> blocks, and because the reasoning
        // prompt exceeds Groq's 8,000-token-per-minute free tier this is the
        // branch that serves every longer conversation. Users were shown the
        // model's raw internal monologue, and machine parsers were handed it
        // too: capability selection asks for strict JSON and got
        // "<think>\nThe user is asking..." on all three votes, so none parsed,
        // no majority formed, and the goal came back "no capability matched" —
        // Sammy denying its own abilities because it could not read its own
        // answer.
        //
        // Unconditional because a per-model list is exactly what failed: it
        // requires knowing in advance which models think, and providers change
        // that without telling anyone. The filter is a no-op on text that does
        // not open with the tag, so there is nothing to lose by always running
        // it and a whole class of leak to avoid.
        const think = makeThinkFilter();
        for await (const line of sseLines(res.body, ab)) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') break;
          try {
            const raw = JSON.parse(data).candidates?.[0]?.content?.parts?.[0]?.text;
            if (!raw) continue;
            const token = think(raw);
            if (token) { full += token; yield token; }
          } catch { /* skip malformed SSE frame */ }
        }
        ab.clear();
        if (full.trim()) { setLastReply(storageKey, full.trim()); return; }
        lastErr = new Error('gemini_empty');
      } catch (e) {
        ab.clear();
        lastErr = e;
      }
    }
  }
  throw lastErr || new Error('gemini_failed');
}

// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC API
// ─────────────────────────────────────────────────────────────────────────────
// Canonical, capability-based model entrypoint (BUILD MODE). Subsystems that
// need the brain call completeModel(capability, messages, opts) instead of
// hardcoding "groq" / "gemini". routeModel owns provider order, fallback and
// timeouts; the default 'brain' provider is the existing Groq->Gemini ladder
// (askSammy), so behavior is unchanged for current callers. Returns the model
// CONTENT string (drop-in for askSammy) and throws on honest failure — never a
// fake success. The live chat path MUST use this so provider selection is not
// bypassed (previously the router was disconnected from completion entirely).
export async function completeModel(capability, messages, opts = {}) {
  if (!Array.isArray(messages)) throw new Error('completeModel: messages array required');
  const res = await routeModel(capability, { ...opts, messages });
  if (!res.ok) throw new Error('completeModel failed: ' + res.error);
  return res.content;
}
// Re-export the router surface so a single import from core/ai.js is enough.
export { routeModel, registerProvider, defineCapability, CAPABILITIES };


// Real streaming down the free ladder. onSource fires when a provider's first token
// lands. Never throws; if everything is exhausted it yields an HONEST rate-limit
// or connection-error message so Sammy is never silent, never cryptic, and never
// disguises a failure as a stale answer to an unrelated question.
// storageKey selects THIS account's own BYOK keys (falls back to the shared
// pool only), THIS account's own "last known good reply" fallback, and now
// (checkpoint gap closed) THIS account's own rate-limited flag — never
// another account's, for any of the three.
export async function* streamSammy(messages, onSource, storageKey = null, { temperature = TEMPERATURE } = {}) {
  setRateLimited(storageKey, false);
  // ── MEASURED HERE, BECAUSE THIS IS WHERE THE TIME ACTUALLY IS ─────────────
  // The first latency pass instrumented completeRouted(), on the reasonable
  // assumption that it was "the one routed model boundary". The very first
  // real measurement disproved it: a 15.9s chat turn recorded ZERO model
  // calls, because the chat brain streams through here and never touches
  // completeRouted at all. 33s of wall-clock produced 871ms of attributed
  // phases — the instrumentation was measuring a road nobody drives on.
  //
  // That is the whole reason to measure before claiming anything about speed,
  // and it is why this span is recorded around the WHOLE generator rather than
  // around a request: a stream's cost is time-to-completion, and the ladder
  // below may traverse several providers before one answers.
  //
  // A generator cannot be wrapped in measure() (it must stay lazily iterable),
  // so the span is taken manually and closed in `finally` — which fires on
  // normal completion, on a throw, AND on a consumer that abandons the stream
  // early, the case a plain end-of-function record would silently miss.
  const _latTurn = latTurn();
  const _latT0 = _latTurn ? Date.now() : 0;
  try {
  // Groq/Gemini free tiers have a fast per-MINUTE limit on top of the daily one. A
  // burst of messages (or the morning briefing's parallel calls) trips the per-minute
  // limit, which recovers in a second or two. The old code surrendered to the honest
  // "maxed out" message on the FIRST exhaustion — so every other turn looked dead even
  // though the brain was fine. Now we retry the whole ladder once after a short backoff
  // when nothing has been shown yet; only a true, sustained exhaustion reaches the
  // dead-end message. We never retry once tokens have streamed (no duplicate output).
  const MAX_PASSES = 2;
  let yieldedAny = false;

  for (let pass = 1; pass <= MAX_PASSES; pass++) {
    setRateLimited(storageKey, false); // judged fresh each full pass
    console.error('[streamSammy] Pass', pass);

    // 1) Groq ladder (70B → 8B-instant)
    try {
      let first = true;
      for await (const tok of streamGroq(messages, storageKey, temperature)) {
        if (first) { onSource?.('grok'); first = false; }
        yieldedAny = true;
        yield tok;
      }
      if (!first) return;
    } catch (e) {
      console.error('[streamSammy] Groq ladder error:', e.message);
    }

    // 2) Gemini ladder (Flash → Flash-Lite)
    try {
      let first = true;
      for await (const tok of streamGemini(messages, storageKey, temperature)) {
        if (first) { onSource?.('gemini'); first = false; }
        yieldedAny = true;
        yield tok;
      }
      if (!first) return;
    } catch (e) {
      console.error('[streamSammy] Gemini ladder error:', e.message);
    }

    // Both ladders failed this pass. If it was a (fast-recovering) rate limit and we
    // haven't shown anything yet, back off briefly and try the whole ladder again.
    if (getRateLimited(storageKey) && !yieldedAny && pass < MAX_PASSES) {
      await new Promise(r => setTimeout(r, 1500));
      continue;
    }
    break;
  }

  // 3) Last resort — honest about WHY, never a confusing stall and never a
  // stale answer to a DIFFERENT question disguised as a real reply (audit
  // Finding 1, 2026-07-15). Rate-limit → say so; any other total failure →
  // an honest connection/key error, NOT getLastReply()'s prior answer.
  const rl = getRateLimited(storageKey);
  onSource?.(rl ? 'ratelimited' : 'error');
  yield rl ? RATE_LIMIT_MSG : BRAIN_ERROR_MSG;
  } finally {
    // Records the exhausted-ladder path too: a turn that spent twelve seconds
    // failing over between providers before giving up is the most important
    // latency number Sammy can report, and it is precisely the one an
    // only-on-success timer throws away.
    if (_latTurn) { try { latRecord(_latTurn, LAT.MODEL, Date.now() - _latT0, 'stream'); } catch { /* metrics never break the brain */ } }
  }
}

// Non-streaming convenience — built on the same streaming path (single source of truth).
// NOTE: this is the REAL implementation. askSammy() below is a thin delegator to
// completeModel() (the canonical capability router) so EVERY call site — internal
// classification/planning AND the chat path — routes through provider selection /
// fallback instead of hardcoding the brain. The `brain` provider points back here
// (askSammyCore) to avoid infinite recursion.
export async function askSammyCore(messages, onSource, storageKey = null, { temperature = TEMPERATURE, skipLastReplyFallback = false } = {}) {
  let out = '';
  try {
    for await (const tok of streamSammy(messages, onSource, storageKey, { temperature })) out += tok;
  } catch { /* streamSammy already degrades internally */ }
  out = out.trim();
  // skipLastReplyFallback (real bug found live, 2026-08-08): the last-good-
  // reply cache exists for CHAT continuity — "a network hiccup mid-
  // conversation shows the user's last real answer rather than silence,"
  // a harmless UX fallback when staleness just means one turn repeats.
  // Structured, machine-parsed callers (goal decomposition, capability
  // selection) are a fundamentally different case: they pass storageKey:
  // null (no per-user identity), so EVERY such caller shares ONE global
  // cache slot — an empty generation from a capability-selection call was
  // silently returning a PRIOR decomposition call's cached JSON (or vice
  // versa), which then got parsed as if it were a real answer to a
  // DIFFERENT question. A wrong structural decision is worse than an
  // honest decline, so these callers skip the fallback entirely and get
  // the real empty result — letting their own already-correct "couldn't
  // reach reasoning" handling fire instead of silently succeeding wrong.
  if (skipLastReplyFallback) return out;
  // Never cache a fallback sentinel as this account's "last good reply" — doing
  // so would (a) pollute the async cache with an error string and (b) re-serve
  // it later. The rate-limit case was already guarded by !getRateLimited; the
  // non-429 BRAIN_ERROR_MSG case was NOT (getRateLimited is false there), so it
  // would have been cached — audit Finding 1 follow-through, 2026-07-15.
  if (out && out !== RATE_LIMIT_MSG && out !== BRAIN_ERROR_MSG && !getRateLimited(storageKey)) setLastReply(storageKey, out);
  return out || getLastReply(storageKey);
}

// Canonical entrypoint: every askSammy() call now flows through completeModel()
// (capability routing + provider fallback). Behavior is preserved — on success it
// returns the model content; on total failure it returns '' (matching the prior
// non-throwing internal behavior, since internal callers use storageKey:null and
// skipLastReplyFallback). The live chat path calls completeModel() directly so it
// keeps strict failure handling; this wrapper exists for internal/legacy callers.
export async function askSammy(messages, onSource, storageKey = null, extraOpts = {}) {
  try {
    return await completeModel('FAST', messages, { onToken: onSource, storageKey, ...extraOpts });
  } catch {
    return '';
  }
}

// Lets the UI tell the user the truth when the free quota is hit. storageKey
// optional for back-compat call sites that don't have one (e.g. /api/health,
// which has no resolved identity at all) — falls back to the DEFAULT_RL_KEY
// bucket, which will simply never be true unless something calls the brain
// with no storageKey (increasingly rare as call sites get scoped).
export function wasRateLimited(storageKey) { return getRateLimited(storageKey); }
