// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/llm.js — STRUCTURED MODEL ACCESS FOR THE V3 AGENT LOOP.
//
// WHY THIS EXISTS (and why it is not core/ai.js):
//
// core/ai.js is the conversational brain: a Groq→Gemini ladder that streams
// PROSE. It is good at what it does and is left untouched. But the v3 loop does
// not want prose — it wants a TOOL CALL: a validated, typed decision about what
// to do next. Asking a prose ladder for that and then parsing its English back
// into an action is precisely the NL→regex architecture the build directive
// says must stop being primary.
//
// So this module asks for a TOOL CALL directly, across THREE providers:
//   Groq + OpenRouter  OpenAI-compatible chat-completions
//   Gemini             its own contents/functionDeclarations protocol, translated
// The model never has to describe an action in English; it emits a structured
// call or it emits nothing.
//
// ── MEASURED, NOT ASSUMED ───────────────────────────────────────────────────
//
// Model choice here is not taste. Live-probed 2026-08-27 against the real APIs,
// same prompt, same tool schema ("search NPTEL AI agents and open the first
// useful result"). Everything below is FREE tier — the ₹0 law still holds:
//
//   groq  qwen/qwen3.6-27b                     327ms  correct tool call
//   groq  openai/gpt-oss-20b                   477ms  correct tool call
//   groq  openai/gpt-oss-120b                  912ms  correct tool call
//   or    nvidia/nemotron-3-super-120b-a12b   1032ms  correct tool call
//   or    nvidia/nemotron-3.5-lightning       3459ms  correct tool call
//   or    minimax/minimax-m3                  6142ms  correct tool call
//   groq  groq/compound                        HTTP 400 — no tool-call support
//   or    z-ai/glm-5.2:free                    provider error
//   or    google/gemma-4-31b-it:free           provider error
//   or    thinkingmachines/inkling:free        403 — agentic-hosting only
//
// Every working model correctly emitted browser_search FIRST rather than
// jumping to open_result, which is the sequencing signal that mattered. The
// four that errored are deliberately NOT in the ladder. See the ladder
// definition below for why Groq leads.
//
// ── HEADROOM ────────────────────────────────────────────────────────────────
//
// Tool results are compressed through Headroom before they are sent back to the
// model. This is measured, not hoped for — see agent/v3/headroom.js for the
// numbers and, more importantly, for the cases where it does NOTHING and we
// therefore do not pretend otherwise.
//
// ── HONEST FAILURE ──────────────────────────────────────────────────────────
//
// When the ladder is exhausted this returns ok:false with the real reason. It
// never invents a tool call, and it never returns a friendly sentence dressed
// up as a model decision — that was forensic finding B6 in core/modelRouter.js
// and it is not repeated here.
// ─────────────────────────────────────────────────────────────────────────────

import { compressToolResult } from './headroom.js';
import { capToolResult } from './compact.js';
import { groqKeys, excludeCoolingKeys, markKeyCooling } from '../../core/groqKeyPool.js';
import { getUserKeys } from './userKeys.js';
import { GATEWAY_IDS, gatewayKeys, gatewayChatUrl, gatewayRungs } from './gateways.js';
import { createLimiter, parseRetryAfter, GONE_TTL_MS } from './ladderLimits.js';
import { resolveMemoryDir } from '../../core/dataDir.js';
import nodePath from 'path';

const OR_URL = 'https://openrouter.ai/api/v1/chat/completions';
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';
const DEEPSEEK_URL = 'https://api.deepseek.com/chat/completions';
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';

// ── WHY THREE PROVIDERS, AND WHY GROQ LEADS ─────────────────────────────────
//
// The first version of this file used OpenRouter alone. That was wrong for two
// reasons, both discovered by running it rather than by reasoning about it:
//
//   1. QUOTA. OpenRouter's free tier is ~50 requests/DAY without credits. A
//      single afternoon of acceptance runs exhausted it, and the whole live
//      suite went red with "Rate limit exceeded: free-models-per-day". A demo
//      that depends on one free tier is a demo that fails at the worst moment.
//   2. SPEED. Measured live, same prompt, same tool schema:
//
//        groq   qwen/qwen3.6-27b        327ms   correct tool call
//        groq   openai/gpt-oss-20b      477ms   correct tool call
//        groq   openai/gpt-oss-120b     912ms   correct tool call
//        or     nemotron-3-super-120b  1032ms   correct tool call
//        or     nemotron-3.5-lightning 3459ms   correct tool call
//        or     minimax-m3             6142ms   correct tool call
//
// Groq is both faster AND has 34 keys in the pool, each with its own free
// quota. So Groq leads and OpenRouter is the fallback — which is also the
// provider abstraction the directive asks for (§13/§15): a real ladder across
// providers, not a hardcoded coupling to one.
//
// Key rotation reuses core/groqKeyPool.js rather than reimplementing it, so a
// key this module discovers is cooling is also skipped by core/ai.js. A private
// rotation here would have been the "cooldown map nobody reads" bug again.
export const MODELS = Object.freeze({
  PLANNER: 'groq:openai/gpt-oss-120b',
  FAST: 'groq:openai/gpt-oss-20b',   // was groq:qwen/qwen3.6-27b — "does not exist or you do not have access" on this account's keys
  DEEP: 'gemini:gemini-3.5-flash',   // was the retired OpenRouter free nemotron slug
});

// ── LADDER ORDER IS FROM FAILURE DATA, NOT FROM THE LATENCY TABLE ───────────
//
// qwen/qwen3.6-27b is the fastest model here (327ms) and was therefore the
// first rung. Failure accounting over a full acceptance run said otherwise:
//
//   groq:qwen/qwen3.6-27b :: Rate limit reached ... in organization    ×28
//   groq:qwen/qwen3.6-27b :: tool call validation failed (finish args)  ×1
//
// against only 15 successes — it failed roughly two thirds of the time under
// sustained load. Critically the limit is per ORGANISATION, not per key, so
// rotating through 34 keys does not clear it; every attempt was a wasted round
// trip before the ladder fell through to a model that worked.
//
// The gpt-oss models have their own separate quota and did not rate-limit at
// all in the same run, so they lead now. qwen stays in the ladder — it is
// genuinely the fastest when it has quota — just not in front of it.
// THREE providers, because two free tiers is not redundancy. Live, both Groq
// (per-org 200k tokens/day) and OpenRouter (per-day requests) hit their caps in
// the same afternoon and every mission died with an honest outage message.
// Gemini function-calling was verified working at that exact moment:
//   gemini-3.1-flash-lite     699ms  correct tool call
//   gemini-flash-lite-latest 1094ms  correct tool call
//   gemini-3.5-flash         1130ms  correct tool call
const LADDER = [
  'groq:openai/gpt-oss-20b',    // 477ms, fastest healthy Groq tier
  'groq:openai/gpt-oss-120b',   // 912ms, strongest Groq tier
  'gemini:gemini-3.1-flash-lite',   // 699ms, independent quota
  // (removed 2026-11: 'groq:qwen/qwen3.6-27b' — Groq answers "does not exist or you do not have access" for these keys, so every walk wasted a round trip)
  'gemini:gemini-3.5-flash',    // 1130ms, best Gemini quality
  // (removed 2026-11: 'openrouter:nvidia/nemotron-3-super-120b-a12b:free' — OpenRouter retired the free slug: "This model is
  //  unavailable for free". It sat LAST, so every command that reached it had already waited through every rung above.)
];

// Fast-fail: every rung answers in ~0.5-1.5 s when healthy, so a rung silent for 12 s is dead for this turn (the breaker then
// benches it for 45 s). 20 s per dead rung was the bulk of the "slow lookup" tail; the walk budget shrinks with it.
const DEFAULT_TIMEOUT_MS = 12_000;
const GATEWAY_TIMEOUT_MS = Number(process.env.GATEWAY_TIMEOUT_MS) || 35_000;
const LADDER_BUDGET_MS = 40_000;          // one planning turn never spends longer than this walking models

// ── CIRCUIT BREAKER ─────────────────────────────────────────────────────────────────────────────────────────────────────
// Measured on the user's machine: a trivial "say ok" took 15.7 s and real commands failed after 33-132 s with "every reasoning
// model I tried failed". Cause: the ladder had NO MEMORY. Each command re-tried the Groq models that were already over their daily
// quota (up to 8 keys each) before it ever reached a model that works, and a retired OpenRouter model sat at the end.
// Now a rung that is out of quota, gone, or timing out is skipped for a while — and tried again once that time is up.
const _rungCap = new Map();                                    // ref -> { cap, until }: the largest request (in tokens) the provider said it will accept
const estimateTokens = (o) => { try { return Math.ceil(JSON.stringify({ m: o.messages, t: o.tools }).length / 3.4); } catch { return 0; } };
export const rungCaps = () => [..._rungCap.entries()].filter(([, v]) => v.until > Date.now()).map(([ref, v]) => ({ ref, cap: v.cap }));
const _breaker = new Map();                                    // ref -> { until, kind, reason }
// Phase 7: a rolling per-minute token window per rung, and `gone` rungs remembered 24 h across restarts (ladder-health.json).
let _limiter = null;
const limiter = () => {
  if (!_limiter) { let file = null; try { file = nodePath.join(resolveMemoryDir(), 'ladder-health.json'); } catch { file = null; } _limiter = createLimiter({ file }); }
  return _limiter;
};
const rungOpen = (ref) => { const b = _breaker.get(ref); return Boolean((b && b.until > Date.now()) || limiter().isGone(ref)); };
function trip(ref, kind, ttl, reason) {
  if (ttl > 0) _breaker.set(ref, { until: Date.now() + ttl, kind, reason: String(reason || '').slice(0, 160) });
  if (kind === 'gone') limiter().markGone(ref, reason, ttl);
}

/** What a failure means for the rung: how long to leave it alone. Pure (tested). `retryAfterMs` = the provider's own retry-after header. */
export function classifyFailure(error, status, rateLimited, retryAfterMs = 0) {
  const e = String(error || '');
  if (status === 404 || status === 410 || /no longer available|unavailable for free|does not exist|not found|decommission|deprecated|model_not_found|is not supported/i.test(e)) return { kind: 'gone', ttl: GONE_TTL_MS };
  if (rateLimited || status === 429) {
    const org = /organization|per day|tokens per day|\bTPD\b|daily/i.test(e);
    const m = e.match(/try again in\s+(?:(\d+(?:\.\d+)?)h)?\s*(?:(\d+(?:\.\d+)?)m(?!s))?\s*(?:(\d+(?:\.\d+)?)s)?/i);
    const wait = Math.max(m && (m[1] || m[2] || m[3]) ? ((+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0)) * 1000 : 0, Number(retryAfterMs) || 0);
    return org ? { kind: 'org_limit', ttl: Math.min(Math.max(wait || 10 * 60_000, 60_000), 60 * 60_000) } : { kind: 'rate', ttl: Math.min(Math.max(wait, 20_000), 120_000) };
  }
  if (/model_timeout|timeout|aborted|fetch failed|ECONN|ENOTFOUND/i.test(e) || status >= 500) return { kind: 'transient', ttl: 45_000 };
  return { kind: 'other', ttl: 0 };                           // a one-off glitch (e.g. a malformed tool call) must not bench a good model
}
export const ladderState = () => {
  const out = [..._breaker.entries()].filter(([, b]) => b.until > Date.now()).map(([ref, b]) => ({ ref, kind: b.kind, secondsLeft: Math.round((b.until - Date.now()) / 1000), reason: b.reason }));
  for (const g of limiter().goneList()) if (!out.some((o) => o.ref === g.ref)) out.push({ ref: g.ref, kind: 'gone', secondsLeft: g.secondsLeft, reason: g.reason });   // remembered from an earlier run
  return out;
};
export function _resetLadderState() { _breaker.clear(); _rungCap.clear(); _limiter = null; }

function openrouterKey() { return process.env.OPENROUTER_API_KEY || ''; }

function availableGroqKeys() {
  try { return excludeCoolingKeys(groqKeys() || []); } catch { return []; }
}

/** Gemini key pool — same env convention as the rest of the product. */
function geminiKeys() {
  const out = [];
  for (let i = 1; i <= 50; i++) {
    const k = process.env[`GEMINI_API_KEY_${i}`];
    if (k && !k.startsWith('your_')) out.push(k);
  }
  if (process.env.GEMINI_API_KEY) out.unshift(process.env.GEMINI_API_KEY);
  return out;
}

// ── BYOK — bring your own key, any of six providers, unlimited count ────────
//
// The shared free pool above (Groq/Gemini/OpenRouter) is what Sammy ships
// with. When a user's own request volume outruns it, they can paste keys from
// agent/v3/userKeys.js's six supported providers into Settings, and this
// module reaches for them SECOND — after the free pool, never instead of it,
// so nobody's own quota is spent while the shared pool still has room.
//
// For providers already in the static ladder (groq/gemini/openrouter), a
// user's own keys are simply MORE keys to rotate through on the same rungs.
// For providers with no free-pool equivalent (OpenAI, Anthropic, DeepSeek),
// the user's keys open entirely new rungs, appended after the free ladder.
async function poolAndUserKeys(provider, storageKey) {
  const pool = provider === 'groq' ? availableGroqKeys()
    : provider === 'gemini' ? geminiKeys()
    : provider === 'openrouter' && openrouterKey() ? [openrouterKey()]
    : GATEWAY_IDS.includes(provider) ? gatewayKeys(provider)
    : [];
  if (GATEWAY_IDS.includes(provider)) return pool; // a gateway has one key, set by its operator
  if (!storageKey) return pool;
  const own = await getUserKeys(storageKey, provider).catch(() => []);
  // Pool first: the shared free tier is spent before anyone's personal quota.
  return [...pool, ...own];
}

/** Which credentials can this rung use right now? storageKey is optional. */
async function credentialsFor(provider, storageKey) {
  return poolAndUserKeys(provider, storageKey);
}

/**
 * BYOK-only rungs to append after the free ladder — one per provider the
 * caller has keys for and that has no free-pool equivalent.
 *
 * Model choice for OpenAI/Anthropic/DeepSeek is UNVERIFIED — this session has
 * no live key for any of the three, so unlike the free-tier ladder above
 * (every model there is live-probed with measured latency), these are the
 * current publicly documented model ids for each provider's cheapest
 * tool-calling-capable model. They are correct as of this writing but have
 * NOT been confirmed against a real account, and a provider can rename or
 * retire a model id at any time — exactly the failure mode that broke the
 * Groq ladder earlier this session. The first real call against a bad id
 * fails cleanly and falls through the ladder; it does not silently succeed
 * with a fabricated answer.
 */
// PREMIUM tier per provider — deliberately the strong model, not the cheap
// one. Raised from gpt-4o-mini / claude-3-5-haiku 2026-08-27: a user who
// pastes their OWN OpenAI/Anthropic/DeepSeek key is explicitly asking for
// real quality, not the same small-model tier the zero-cost free pool
// already gives everyone for free — pointing their paid key at the cheapest
// possible model would defeat the entire reason they added it. claude-sonnet-5
// is a verified, currently-real model id; the OpenAI/DeepSeek ids below are
// the most stable, widely-available strong option for each, UNVERIFIED
// against a live key for the same reason noted below — a bad id fails
// cleanly and falls through the ladder, it does not fabricate an answer.
const PREMIUM_MODEL = {
  anthropic: 'anthropic:claude-sonnet-5',
  openai: 'openai:gpt-4o',
  deepseek: 'deepseek:deepseek-chat',
};

async function byokRungs(storageKey) {
  if (!storageKey) return [];
  const rungs = [];
  if ((await getUserKeys(storageKey, 'openrouter').catch(() => [])).length) rungs.push('openrouter:nvidia/nemotron-3-super-120b-a12b');   // the PAID slug OpenRouter now requires (the :free one was retired); only for users who brought their own OpenRouter key
  if ((await getUserKeys(storageKey, 'openai').catch(() => [])).length) rungs.push(PREMIUM_MODEL.openai);
  if ((await getUserKeys(storageKey, 'anthropic').catch(() => [])).length) rungs.push(PREMIUM_MODEL.anthropic);
  if ((await getUserKeys(storageKey, 'deepseek').catch(() => [])).length) rungs.push(PREMIUM_MODEL.deepseek);
  if ((await getUserKeys(storageKey, 'groq').catch(() => [])).length) rungs.push('groq:openai/gpt-oss-120b');
  if ((await getUserKeys(storageKey, 'gemini').catch(() => [])).length) rungs.push('gemini:gemini-3.5-flash');
  return rungs;
}

/**
 * The best model this user can personally afford right now, for the ONE step
 * per mission where reasoning quality matters most: understanding what they
 * actually asked for (mission.js calls this for step 1 only — not every
 * step, which would tax their key's cost/latency on purely mechanical tool
 * dispatch that the free tier already handles fine). Preference order is
 * quality, not alphabetical: Anthropic, then OpenAI, then DeepSeek. Returns
 * null (never throws) when the user has none of these — callers fall back to
 * the free-pool planner unchanged.
 */
export async function premiumModelFor(storageKey) {
  if (!storageKey) return null;
  for (const provider of ['anthropic', 'openai', 'deepseek']) {
    if ((await getUserKeys(storageKey, provider).catch(() => [])).length) return PREMIUM_MODEL[provider];
  }
  return null;
}

/** Is structured tool calling available at all right now? Never throws. */
export function structuredAvailable() {
  return Boolean(openrouterKey()) || availableGroqKeys().length > 0 || geminiKeys().length > 0 || gatewayRungs().length > 0;
}

/** Same question, but counting a specific user's own BYOK keys too. */
export async function structuredAvailableFor(storageKey) {
  if (structuredAvailable()) return true;
  if (!storageKey) return false;
  const { PROVIDERS } = await import('./userKeys.js');
  for (const p of PROVIDERS) if ((await getUserKeys(storageKey, p).catch(() => [])).length) return true;
  return false;
}

/** Split "provider:model" into its parts. */
function parseRef(ref) {
  const i = String(ref).indexOf(':');
  if (i < 0) return { provider: 'openrouter', model: ref };
  return { provider: ref.slice(0, i), model: ref.slice(i + 1) };
}

// Accounting so §25/§35 (token budget, model calls per task) are answerable
// with real numbers rather than an estimate.
const _stats = {
  calls: 0, failures: 0, promptTokens: 0, completionTokens: 0,
  totalMs: 0, byModel: {}, headroomSaved: 0,
  // A bare failure COUNT is not diagnosable. An acceptance run showed 32
  // failures against 26 successes and there was no way to tell whether that
  // was key exhaustion, a dead model, or cancellations being miscounted —
  // so the reasons are recorded, per rung.
  failureReasons: {},
};

const MAX_WINDOW_WAIT_MS = 20_000;                             // never sit longer than this for a per-minute window to roll
const sleepAbortable = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(done, ms); function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done, { once: true });
});

function noteFailure(ref, reason) {
  _stats.failures += 1;
  limiter().noteFail(ref, reason);
  const key = `${ref} :: ${String(reason).slice(0, 60)}`;
  _stats.failureReasons[key] = (_stats.failureReasons[key] || 0) + 1;
}

export function llmStats() {
  return {
    ...  _stats,
    benched: ladderState(),                       // rungs currently skipped, why, and for how long
    avgMs: _stats.calls ? Math.round(_stats.totalMs / _stats.calls) : 0,
  };
}

const redact = (s) => (s == null ? s : String(s).replace(/\b(?:gsk_|sk-|AIza)[A-Za-z0-9_-]{8,}|\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]'));

/** Per-rung health for the UI/API: state, this minute's token use against the limit, counts, last error. Never contains a key. */
export function ladderHealth() {
  const lim = limiter(); const benched = ladderState();
  return LADDER.map((ref) => {
    const b = benched.find((x) => x.ref === ref); const st = lim.stats(ref);
    return {
      ref, state: b ? (b.kind === 'gone' ? 'gone' : 'benched') : 'ok', kind: b?.kind || null, secondsLeft: b?.secondsLeft ?? 0, reason: redact(b?.reason) || null,
      tokensThisMinute: lim.used(ref), tokensPerMinute: lim.limit(ref), ok: st.ok, failed: st.fail, lastMs: st.lastMs ?? null, lastError: redact(st.lastError) || null,
    };
  });
}

/** One tiny REAL call per rung (this spends a few tokens): proves each model answers right now, or says why not. */
export async function testRungs(o = {}) {
  const out = [];
  for (const ref of LADDER) {
    const r = await structuredTurn({ only: ref, messages: [{ role: 'user', content: 'Reply with the single word: ok' }], maxTokens: 8, timeoutMs: o.timeoutMs || 12_000, budgetMs: 15_000, storageKey: o.storageKey });
    out.push({ ref, ok: Boolean(r.ok), ms: r.ms ?? null, error: r.ok ? null : redact(String(r.error || 'failed').slice(0, 160)) });
  }
  return { ok: out.some((x) => x.ok), rungs: out, health: ladderHealth() };
}

export function noteHeadroomSaving(tokens) {
  _stats.headroomSaved += Number(tokens) || 0;
}

/**
 * One structured turn: give the model the conversation + the tools it is
 * ALLOWED to use, get back either tool calls or a final message.
 *
 * @param {object} o
 * @param {Array}  o.messages   OpenAI-shape messages
 * @param {Array}  [o.tools]    OpenAI-shape tool schemas (already policy-filtered)
 * @param {string} [o.model]    override; otherwise the ladder is walked
 * @param {number} [o.timeoutMs]
 * @param {AbortSignal} [o.signal]  cancellation (§23) — propagates to the socket
 * @param {number} [o.maxTokens]
 * @param {string} [o.storageKey]  whose BYOK keys extend the ladder (§13/§15) — the
 *        shared free pool is always tried first; this only adds MORE rungs
 * @returns {Promise<{ok:boolean, toolCalls?:Array, content?:string, model?:string,
 *                    ms?:number, error?:string, tried?:string[], usage?:object}>}
 */
export async function structuredTurn(o = {}) {
  const available = structuredAvailable() || (o.storageKey && await structuredAvailableFor(o.storageKey));
  if (!available) {
    return { ok: false, error: 'no_model_credentials', tried: [] };
  }
  // A PREFERRED model is the first rung, not the only one. Pinning it as the
  // whole ladder is what made a capped planner kill entire missions after a
  // single call — observed live: Groq's per-org daily token cap was exhausted,
  // Gemini was healthy and two rungs below, and the mission never reached it
  // because `model:` had replaced the ladder instead of leading it.
  const base = o.only ? [o.only] : o.model ? [o.model, ...LADDER.filter((r) => r !== o.model)] : LADDER.slice();
  const extra = o.only ? [] : (await byokRungs(o.storageKey)).filter((r) => !base.includes(r));
  // Optional FreeLLMAPI / OmniRoute gateways go LAST: they only ever add
  // capacity after every direct provider has been tried.
  // GATEWAY_POSITION=early puts them right after the first direct rung: a gateway that rotates many accounts' free keys
  // has far more daily capacity than one org's direct keys, so it should be reached before a capped ladder gives up.
  const gw = o.only ? [] : gatewayRungs().filter((r) => !base.includes(r) && !extra.includes(r));
  const early = /^early$/i.test(process.env.GATEWAY_POSITION || '');
  const ladder = early && gw.length ? [...base.slice(0, 1), ...gw, ...base.slice(1), ...extra] : [...base, ...extra, ...gw];
  const tried = [];
  let lastErr = 'no_provider';
  const deadline = Date.now() + (o.budgetMs || LADDER_BUDGET_MS);
  const usable = ladder.filter((r) => !rungOpen(r));
  const walk = usable.length ? usable : ladder;                // if EVERYTHING is benched, try anyway rather than refuse

  const est = estimateTokens(o);
  // Phase 7: skip a rung whose per-minute window cannot take this request; if EVERY rung is full, wait for the soonest one (bounded).
  const lim = limiter();
  const live = []; for (const r of walk) { if ((await credentialsFor(parseRef(r).provider, o.storageKey)).length) live.push(r); }   // only rungs we hold a key for can "have room"
  if (live.length && !live.some((r) => lim.fits(r, est))) {
    const waits = live.filter((r) => lim.canEverFit(r, est)).map((r) => lim.waitMs(r, est)).filter((w) => w > 0);
    const w = waits.length ? Math.min(...waits) + 250 : 0;
    if (w > 0 && w <= MAX_WINDOW_WAIT_MS && Date.now() + w < deadline) await sleepAbortable(w, o.signal);
  }
  const anotherFits = (ref) => live.some((r) => r !== ref && !tried.includes(r) && lim.fits(r, est));   // a rung still to try that has room
  for (const ref of walk) {
    if (o.signal?.aborted) return { ok: false, error: 'cancelled', tried };
    if (!lim.fits(ref, est) && anotherFits(ref)) { lastErr = `tpm_window_${ref} (about ${est} tokens, ${lim.used(ref)} already sent this minute)`; continue; }
    { const c = _rungCap.get(ref); if (c && c.until > Date.now() && est > c.cap * 0.92) { lastErr = `request_too_large_for_${ref} (about ${est} tokens, limit ${c.cap})`; continue; } }   // it cannot fit: do not even ask
    if (Date.now() > deadline) return { ok: false, error: `ladder_budget (${lastErr})`, tried };
    const { provider, model } = parseRef(ref);

    // Each rung gets its own set of credentials to walk: the shared pool
    // (Groq/Gemini/OpenRouter) plus this caller's own BYOK keys, pool first.
    const creds = await credentialsFor(provider, o.storageKey);
    if (!creds.length) { lastErr = `no_key_for_${provider}`; continue; }

    // Cap key attempts per rung. Walking all 34 keys through a global outage is
    // the 90-second stall core/ai.js already learned to avoid — but 4 was too
    // few: a burst of back-to-back missions rate-limited the leading keys and
    // produced 31 ladder failures across one acceptance run. 8 absorbs a burst
    // while still bounding a real outage to a few seconds.
    const maxKeys = creds.length > 1 ? Math.min(8, creds.length) : 1;

    for (let ki = 0; ki < maxKeys; ki++) {
      if (o.signal?.aborted) return { ok: false, error: 'cancelled', tried };
      const key = creds[ki];
      tried.push(ref);
      if (ki === 0) lim.record(ref, est);                            // counted when sent: two missions in flight must not both think there is room
      const started = Date.now();
      const ctl = new AbortController();
      const onAbort = () => ctl.abort();
      o.signal?.addEventListener('abort', onAbort, { once: true });
      // A gateway does its own failover across many keys and providers, so one attempt can legitimately take longer than a direct call.
      const isGateway = GATEWAY_IDS.includes(provider);
      const attemptMs = o.timeoutMs || (isGateway ? Math.max(DEFAULT_TIMEOUT_MS, Math.min(GATEWAY_TIMEOUT_MS, deadline - Date.now())) : DEFAULT_TIMEOUT_MS);
      const timer = setTimeout(() => ctl.abort(), attemptMs);

      try {
        const call = provider === 'gemini' ? await geminiCall({ model, key, o, signal: ctl.signal })
          : provider === 'anthropic' ? await anthropicCall({ model, key, o, signal: ctl.signal })
          : await openAICall({ provider, model, key, o, signal: ctl.signal });

        const ms = Date.now() - started;

        if (!call.ok) {
          lastErr = call.error;
          noteFailure(ref, lastErr);
          const big = String(call.error || '').match(/request too large[\s\S]*?limit (\d+)[\s\S]*?requested (\d+)/i);
          if (big) { _rungCap.set(ref, { cap: Number(big[1]), until: Date.now() + 6 * 3_600_000 }); break; }   // this size never fits here; the next model gets a turn
          const cls = classifyFailure(call.error, call.status, call.rateLimited, call.retryAfterMs);
          if (cls.kind === 'gone' || cls.kind === 'transient') { trip(ref, cls.kind, cls.ttl, lastErr); break; }
          if (cls.kind === 'org_limit' && ki >= 2) { trip(ref, cls.kind, cls.ttl, lastErr); break; }   // 3 keys all over the same cap: stop walking the pool
          // A rate-limited key is retried on the NEXT KEY of the same model
          // before dropping to a weaker rung — a quota message says nothing
          // about the model's quality.
          //
          // Cool the key only on a genuine per-key 429. Groq's free tier also
          // enforces a per-ORGANISATION tokens-per-day cap ("Limit 200000,
          // Used 198523"), and cooling keys for an org-wide limit would retire
          // keys that are individually fine — verified live: after that error,
          // 10 of 10 keys still answered, because the pool spans organisations.
          if (call.rateLimited && creds.length > 1) {
            if (call.status === 429) { try { markKeyCooling(key); } catch { /* pool best effort */ } }
            if (ki < maxKeys - 1) continue;
            trip(ref, 'rate', Math.max(cls.ttl, 60_000), lastErr);      // every key tried and all limited
          }
          break; // non-quota failure: this rung is bad, move to the next model
        }

        _breaker.delete(ref);                                        // it answered: it is healthy again
        lim.clearGone(ref); lim.noteOk(ref, ms);
        _stats.calls += 1;
        _stats.totalMs += ms;
        _stats.byModel[ref] = (_stats.byModel[ref] || 0) + 1;
        _stats.promptTokens += call.usage?.prompt_tokens || 0;
        _stats.completionTokens += call.usage?.completion_tokens || 0;

        return {
          ok: true,
          model: ref,
          provider,
          ms,
          tried,
          usage: call.usage || null,
          toolCalls: call.toolCalls,
          content: call.content,
        };
      } catch (e) {
        lastErr = e?.name === 'AbortError'
          ? (o.signal?.aborted ? 'cancelled' : 'model_timeout')
          : String(e?.message || e);
        // A cancellation is the user's decision, not a provider fault — it must
        // not be recorded as a model failure or the health numbers lie.
        if (lastErr === 'cancelled') return { ok: false, error: 'cancelled', tried };
        noteFailure(ref, lastErr);
        { const c2 = classifyFailure(lastErr, 0, false); trip(ref, c2.kind, c2.ttl, lastErr); }
        break;
      } finally {
        clearTimeout(timer);
        o.signal?.removeEventListener('abort', onAbort);
      }
    }
  }

  return { ok: false, error: lastErr, tried };
}

// ── One transport per provider ──────────────────────────────────────────────

/** Groq and OpenRouter both speak OpenAI chat-completions. */
async function openAICall({ provider, model, key, o, signal }) {
  const body = {
    model,
    messages: o.messages || [],
    max_tokens: o.maxTokens || 900,
    temperature: o.temperature ?? 0.3,
  };
  if (o.tools?.length) { body.tools = o.tools; body.tool_choice = o.toolChoice || 'auto'; }

  const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  if (provider === 'openrouter') {
    headers['HTTP-Referer'] = 'https://getsammy.in';
    headers['X-Title'] = 'Sammy';
  }

  // Groq, OpenRouter, OpenAI and DeepSeek all speak this exact protocol —
  // DeepSeek's API is explicitly OpenAI-compatible by their own documentation,
  // and OpenAI is the dialect everyone else is copying anyway.
  const url = { groq: GROQ_URL, openrouter: OR_URL, openai: OPENAI_URL, deepseek: DEEPSEEK_URL }[provider]
    || (GATEWAY_IDS.includes(provider) ? gatewayChatUrl(provider) : null);
  if (!url) return { ok: false, error: `no_endpoint_for_${provider}`, status: 0, rateLimited: false };

  const r = await fetch(url, {
    method: 'POST', headers, body: JSON.stringify(body), signal,
  });
  const j = await r.json().catch(() => null);

  if (!r.ok || !j || j.error) {
    const error = j?.error?.message || `http_${r.status}`;
    return { ok: false, error, status: r.status, rateLimited: r.status === 429 || /rate.?limit/i.test(error), retryAfterMs: parseRetryAfter(r.headers?.get?.('retry-after')) };
  }
  const msg = j.choices?.[0]?.message;
  if (!msg) return { ok: false, error: 'empty_choices', status: r.status, rateLimited: false };

  return {
    ok: true,
    usage: j.usage || null,
    toolCalls: normalizeToolCalls(msg.tool_calls),
    content: typeof msg.content === 'string' ? msg.content : '',
  };
}

/**
 * Anthropic's Messages API — a real, distinct protocol, translated properly
 * rather than assumed OpenAI-compatible (it is not: no `messages[].role:
 * "system"`, no `tool_choice: "auto"` string, no bare `tool_calls` array).
 *
 *   messages[] system role  -> top-level `system` field, not a turn
 *   assistant tool_calls    -> content: [{type:'tool_use', id, name, input}]
 *   tool role result        -> a USER turn: content:[{type:'tool_result', ...}]
 *   tools[].function        -> {name, description, input_schema} (not "parameters")
 *
 * UNVERIFIED — no Anthropic key in this session to test against a live
 * account. Written to Anthropic's public, documented Messages API shape,
 * which is stable and widely used, but unlike every model in the free-tier
 * ladder above (each one live-probed with measured latency), this path has
 * not been exercised against a real response. Anthropic's tool-replay model
 * does NOT require Gemini's thought_signature, so — unlike Gemini — prior
 * tool_use blocks are replayed in their native structured form here, which is
 * the more faithful translation once a real key proves the wiring correct.
 */
async function anthropicCall({ model, key, o, signal }) {
  const msgs = o.messages || [];
  const system = msgs.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');

  const messages = [];
  for (const m of msgs) {
    if (m.role === 'system') continue;
    if (m.role === 'user') { messages.push({ role: 'user', content: String(m.content ?? '') }); continue; }
    if (m.role === 'assistant') {
      const content = [];
      if (m.content) content.push({ type: 'text', text: String(m.content) });
      for (const tc of m.tool_calls || []) {
        let input = {};
        try { input = JSON.parse(tc.function?.arguments || '{}'); } catch { input = {}; }
        content.push({ type: 'tool_use', id: tc.id, name: tc.function?.name, input });
      }
      if (content.length) messages.push({ role: 'assistant', content });
      continue;
    }
    if (m.role === 'tool') {
      messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: String(m.content ?? '') }] });
    }
  }
  if (!messages.length || messages[0].role !== 'user') messages.unshift({ role: 'user', content: 'Continue.' });

  const body = { model, max_tokens: o.maxTokens || 900, temperature: o.temperature ?? 0.3, messages };
  if (system) body.system = system;
  if (o.tools?.length) {
    body.tools = o.tools.map((t) => ({
      name: t.function.name, description: t.function.description, input_schema: t.function.parameters,
    }));
  }

  const r = await fetch(ANTHROPIC_URL, {
    method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal,
  });
  const j = await r.json().catch(() => null);

  if (!r.ok || !j || j.type === 'error') {
    const error = j?.error?.message || `http_${r.status}`;
    return { ok: false, error, status: r.status, rateLimited: r.status === 429 || /rate.?limit|overloaded/i.test(error) };
  }

  const blocks = j.content || [];
  const toolCalls = blocks.filter((b) => b.type === 'tool_use').map((b) => ({
    id: b.id, name: b.name, args: b.input || {}, parseError: null,
  }));
  const content = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');

  return {
    ok: true,
    usage: j.usage ? { prompt_tokens: j.usage.input_tokens || 0, completion_tokens: j.usage.output_tokens || 0 } : null,
    toolCalls, content,
  };
}

/**
 * Gemini speaks a DIFFERENT protocol, so it gets a real translation rather
 * than a pretence that it is OpenAI-compatible:
 *
 *   messages[]           -> contents[] with role user|model and parts[]
 *   system message       -> systemInstruction (a separate field, not a turn)
 *   tools[].function     -> tools[0].functionDeclarations[]
 *   prior tool activity  -> plain TEXT turns (see below)
 *
 * ── WHY PRIOR TOOL CALLS ARE REPLAYED AS TEXT ──────────────────────────────
 *
 * The obvious translation — prior tool calls as functionCall parts and results
 * as functionResponse parts — is REJECTED by Gemini 3.x:
 *
 *   "Function call is missing a thought_signature in functionCall parts …
 *    position 2"
 *
 * Gemini signs the reasoning behind its own function calls and requires that
 * signature back when the history is replayed. A turn produced by Groq can
 * never carry one, so in a cross-provider ladder that path is unusable by
 * construction — and a fallback that only works when it was also the previous
 * provider is not a fallback.
 *
 * So prior tool activity is replayed as ordinary text. Verified live on all
 * three Gemini models: correct tool calls, no signature error
 * (gemini-flash-lite-latest 788ms, gemini-3.1-flash-lite 1112ms).
 * The cost is that Gemini sees the history as narration rather than as typed
 * turns; the benefit is that Sammy keeps working when the other two providers
 * are capped, which is exactly when this rung is reached.
 */
async function geminiCall({ model, key, o, signal }) {
  const msgs = o.messages || [];
  const system = msgs.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  // The first user turn IS the goal. Kept to hand back with every tool result.
  const goalText = String(msgs.find((m) => m.role === 'user')?.content || 'the request').slice(0, 300);

  const contents = [];
  for (const m of msgs) {
    if (m.role === 'system') continue;

    if (m.role === 'user') { contents.push({ role: 'user', parts: [{ text: String(m.content ?? '') }] }); continue; }

    if (m.role === 'assistant') {
      const bits = [];
      if (m.content) bits.push(String(m.content));
      for (const tc of m.tool_calls || []) {
        bits.push(`I called ${tc.function?.name}(${tc.function?.arguments || '{}'}).`);
      }
      if (bits.length) contents.push({ role: 'model', parts: [{ text: bits.join('\n') }] });
      continue;
    }

    if (m.role === 'tool') {
      // The GOAL is restated with every tool result. Without it, a mission whose
      // history is narrated rather than structured drifts: observed live, Sammy
      // saved a fact correctly and then called finish with "No actionable
      // request was provided" — it had lost track of what it was doing between
      // the tool result and the next turn.
      contents.push({ role: 'user', parts: [{
        text: `Result of ${m.name || 'the tool'}:\n${String(m.content ?? '')}\n\n`
          + `Remember, the request you are working on is: "${goalText}"\n`
          + 'Continue: call the next tool, or call finish with what you achieved.',
      }] });
    }
  }
  // Gemini requires the conversation to begin with a user turn.
  if (!contents.length || contents[0].role !== 'user') {
    contents.unshift({ role: 'user', parts: [{ text: 'Continue.' }] });
  }

  const body = {
    contents,
    generationConfig: { maxOutputTokens: o.maxTokens || 900, temperature: o.temperature ?? 0.3 },
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (o.tools?.length) {
    body.tools = [{
      functionDeclarations: o.tools.map((t) => ({
        name: t.function.name,
        description: t.function.description,
        parameters: toGeminiSchema(t.function.parameters),
      })),
    }];
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
  const r = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal,
  });
  const j = await r.json().catch(() => null);

  if (!r.ok || !j || j.error) {
    const error = j?.error?.message || `http_${r.status}`;
    return { ok: false, error, status: r.status, rateLimited: r.status === 429 || /quota|rate.?limit/i.test(error) };
  }

  const parts = j.candidates?.[0]?.content?.parts || [];
  const toolCalls = parts.filter((p) => p.functionCall).map((p, i) => ({
    id: `gem_${i}_${p.functionCall.name}`,
    name: p.functionCall.name,
    args: p.functionCall.args || {},
    parseError: null,
  }));
  const content = parts.filter((p) => typeof p.text === 'string').map((p) => p.text).join('');
  const um = j.usageMetadata || {};

  return {
    ok: true,
    usage: { prompt_tokens: um.promptTokenCount || 0, completion_tokens: um.candidatesTokenCount || 0 },
    toolCalls,
    content,
  };
}

/** Gemini wants UPPERCASE JSON-Schema type names, and rejects extra keywords. */
function toGeminiSchema(schema) {
  if (!schema || typeof schema !== 'object') return { type: 'OBJECT', properties: {} };
  const out = { type: String(schema.type || 'object').toUpperCase() };
  if (schema.description) out.description = schema.description;
  if (schema.enum) out.enum = schema.enum;
  if (schema.properties) {
    out.properties = {};
    for (const [k, v] of Object.entries(schema.properties)) out.properties[k] = toGeminiSchema(v);
  }
  if (schema.items) out.items = toGeminiSchema(schema.items);
  if (Array.isArray(schema.required) && schema.required.length) out.required = schema.required;
  // maxLength / minimum etc. are dropped: Gemini rejects unknown keywords, and
  // our own validateArgs() enforces them after the call anyway.
  return out;
}

/**
 * Tool-call arguments arrive as a JSON *string*. A model can emit malformed
 * JSON — that is a normal failure mode (directive §22), not an exception. A
 * call whose arguments will not parse is dropped with its reason recorded, so
 * the loop can tell the model it was malformed instead of crashing.
 */
function normalizeToolCalls(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const c of raw) {
    const name = c?.function?.name;
    if (!name) continue;
    let args = {};
    let parseError = null;
    const rawArgs = c?.function?.arguments;
    if (typeof rawArgs === 'string' && rawArgs.trim()) {
      try { args = JSON.parse(rawArgs); }
      catch (e) { parseError = 'malformed_json_arguments'; args = {}; }
    } else if (rawArgs && typeof rawArgs === 'object') {
      args = rawArgs;
    }
    out.push({ id: c.id || `call_${out.length}`, name, args, parseError });
  }
  return out;
}

/**
 * Build the `tool` role message that reports a tool's result back to the model,
 * compressing the payload through Headroom on the way.
 *
 * Compression is applied to the RESULT ONLY. That is not a limitation we work
 * around — it is where Headroom measurably pays (see headroom.js), and the
 * user's own words must never be silently rewritten before the model reads them.
 */
export async function toolResultMessage(toolCallId, name, result) {
  const payload = typeof result === 'string' ? result : JSON.stringify(result);
  const { content: compressed, saved } = await compressToolResult(name, payload);
  if (saved > 0) noteHeadroomSaving(saved);
  // One result may never be larger than 4,000 characters (Phase 3): a single page dump must not eat the whole per-minute budget.
  return { role: 'tool', tool_call_id: toolCallId, name, content: capToolResult(compressed) };
}
