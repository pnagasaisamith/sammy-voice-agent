// ─────────────────────────────────────────────────────────────────────────────
// core/providerCall.js — THE ONE PLACE THAT TALKS TO A MODEL PROVIDER'S HTTP API.
//
// core/modelRouter.js decides WHICH capability goes to WHICH provider. This is
// the transport underneath it: the single implementation of what a provider
// request actually involves — key rotation, cooldown, rate-limit semantics,
// model laddering, timeouts, and honest failure.
//
// ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
//
// Sixteen call sites reached providers directly, each with its own copy of that
// logic. The cost of the duplication was not aesthetic; it was that a bug had
// to be fixed sixteen times, and never was:
//
//   HTTP 413 from Groq is a RATE LIMIT, not a size error. Its body says so:
//     "Request too large ... on tokens per minute (TPM): Limit 8000,
//      Requested 9104"   type:"tokens"  code:"rate_limit_exceeded"
//
//   Every one of those sixteen sites checked for 429 and treated 413 as a
//   generic failure. So each replayed an over-budget request against key after
//   key — requests that could not succeed on ANY key, because the limit is per
//   key per minute and the payload is identical. Measured on the one site that
//   was fixed first: 100+ doomed round trips per turn, and 13.2s of latency
//   that was never model latency.
//
// Fixing that once, here, is the entire argument for centralisation.
//
// ── WHAT IT GUARANTEES ──────────────────────────────────────────────────────
//
//   • 429 → cool this key, try the next one (a per-key limit)
//   • 413 → cool this key, move to the next MODEL (every key would fail
//           identically on the same payload; different models have different
//           allowances)
//   • other non-2xx → try the next key (could be one bad key)
//   • all exhausted → ok:false with the real reason, never fabricated content
//
// It does NOT reshape what callers send. Model choice, temperature, JSON mode
// and token limits all pass through, so migrating a call site preserves its
// behaviour exactly — which is the only way to migrate a proven hot path
// without regressing it.
//
// ── WHAT DELIBERATELY DOES *NOT* ROUTE THROUGH HERE ─────────────────────────
//
// Two direct provider calls remain, on purpose. Neither is an oversight, and
// "finishing the migration" by moving them would make the product worse:
//
//   core/ai.js — the user-facing chat path STREAMS (SSE, streamGenerateContent
//   / stream:true). Everything here is request/response, so routing that
//   through this file would replace token-by-token output with a wait followed
//   by a wall of text. It already carries its own 413 handling and a live model
//   ladder, which is the substance of what centralising would have bought.
//
//   agent/actionEngine.js — the Gemini VISION loop. It needs a wall-clock
//   deadline across the whole ladder (VISION_LADDER_DEADLINE_MS) rather than a
//   per-request timeout, because it sits in the interactive path and a slow
//   ladder is worse than a missing answer. It already iterates models outside
//   keys, remembers 404s, and honours pool cooldown.
//
// Speech-to-text (voice/stt.js, server.js /api/stt) is a third case: a
// different endpoint entirely (multipart upload to /audio/transcriptions), so
// it cannot use groqComplete. It shares WHISPER_MODELS from this file instead,
// so at least the model ladder has one definition.
//
// The rule this leaves behind: a call site may stay direct when it needs
// streaming or its own scheduling, but the MODEL LADDER must still be shared
// and stale models must still be survivable. That is what
// scripts/model-liveness.test.mjs enforces.
// ─────────────────────────────────────────────────────────────────────────────
import { groqKeys, makeKeyRotator as makeGroqRotator, markKeyCooling as coolGroq } from './groqKeyPool.js';
import { geminiKeys, makeKeyRotator as makeGeminiRotator, markKeyCooling as coolGemini } from './geminiKeyPool.js';
import { estimateMessages, estimateTokens, recordUsage } from './tokenizer.js';
import { PHASE as LAT, measureHere as latMeasure } from './latency.js';

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const DEFAULT_TIMEOUT_MS = 30_000;

// Each caller gets its own rotation cursor so one subsystem's traffic does not
// starve another's, while the COOLDOWN map stays process-wide — a key that just
// hit its limit is bad for everyone, not just for whoever discovered it.
// Models a provider has RETIRED, learned at runtime from a 404 and remembered
// for the life of the process. Providers drop models on their own schedule and
// a hardcoded ladder goes stale silently: on 2026-08-23 two of three configured
// Groq reasoning models and three of four plausible Gemini fallbacks were gone,
// and nothing reported it -- calls just took longer and quietly degraded.
//
// This lived only as a reference in the 404 handler for a while, never actually
// declared, so the branch meant to record a retirement threw a ReferenceError
// into its own catch and was filed as a generic failure. Declared here, checked
// by BOTH ladders, so a dead model costs one request rather than one per call.
const _goneModels = new Set();

/** Test seam: forget what we learned about retirements. */
export function _resetGoneModels() { _goneModels.clear(); }

/** What this process has observed to be retired. */
export function goneModels() { return [..._goneModels]; }

const _rotators = new Map();
function rotatorFor(pool, tag) {
  const k = `${pool}:${tag}`;
  if (!_rotators.has(k)) _rotators.set(k, pool === 'gemini' ? makeGeminiRotator() : makeGroqRotator());
  return _rotators.get(k);
}

/**
 * Call Groq's chat-completions API with correct rate-limit semantics.
 *
 * @param {object} o
 * @param {Array}  o.messages
 * @param {string[]} [o.models]      model ladder, tried in order
 * @param {number} [o.temperature]
 * @param {number} [o.maxTokens]
 * @param {boolean} [o.json]         request a strict JSON object back
 * @param {string} [o.tag]           caller name, for its own rotation cursor
 * @param {string} [o.storageKey]    attributes token usage to a user
 * @param {number} [o.timeoutMs]
 * @param {number} [o.maxKeysPerModel] cap attempts per model
 * @returns {Promise<{ok, content?, model?, error?, tried, tokensIn?, tokensOut?, ms?}>}
 */
export async function groqComplete({
  messages, models = ['openai/gpt-oss-120b'], temperature = 0, maxTokens = 800,
  json = false, tag = 'default', storageKey = null,
  timeoutMs = DEFAULT_TIMEOUT_MS, maxKeysPerModel = 4,
  // Tool calling. Present so that callers which need it -- intent extraction,
  // primarily -- can use the gateway instead of hand-rolling a fetch loop and
  // losing correct 413/404 semantics along the way. When `tools` is absent this
  // behaves exactly as before.
  tools = null, toolChoice = 'auto', parallelToolCalls = true,
} = {}) {
  const keys = groqKeys();
  if (!keys.length) return { ok: false, error: 'no_groq_keys', tried: [] };

  // Skip what we already know is gone. Without this the ladder pays the 404
  // toll again on every single call, which is what "self-healing" was supposed
  // to prevent.
  const ladder = models.filter((m) => !_goneModels.has(m));
  if (!ladder.length) return { ok: false, error: 'no_live_groq_model', tried: models.map((m) => `${m}:known_gone`) };

  const nextKey = rotatorFor('groq', tag);
  const tokensIn = estimateMessages(messages);
  const tried = [];
  let lastErr = 'no_attempt';
  let lastDetail = '';        // last failed_generation body, for callers that can rescue it
  const started = Date.now();

  for (const model of ladder) {
    const attempts = Math.min(maxKeysPerModel, keys.length);
    for (let i = 0; i < attempts; i++) {
      const key = nextKey();
      if (!key) break;
      try {
        const res = await fetch(GROQ_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
          body: JSON.stringify({
            model, messages, max_tokens: maxTokens, temperature,
            ...(json ? { response_format: { type: 'json_object' } } : {}),
            ...(tools ? { tools, tool_choice: toolChoice, parallel_tool_calls: parallelToolCalls } : {}),
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (res.status === 429) {
          coolGroq(key);
          tried.push(`${model}:429`);
          lastErr = 'rate_limited';
          continue;                      // a per-KEY limit — the next key may be fine
        }
        if (res.status === 413) {
          // A tokens-per-minute rejection — and there are TWO different
          // situations behind it, which the first version of this conflated:
          //
          //   (a) the REQUEST ITSELF exceeds a key's whole per-minute
          //       allowance ("Limit 8000, Requested 9104"). No key can ever
          //       serve it, however fresh, so trying more is pure waste and
          //       the only move that can succeed is a different MODEL.
          //
          //   (b) the request FITS the allowance, but THIS key has already
          //       spent its minute. A different key has its own budget and
          //       will very likely succeed.
          //
          // Treating (b) as (a) — which is what "always jump to the next
          // model" did — needlessly demotes to a weaker model under nothing
          // worse than ordinary load. Groq states both numbers in the error
          // body, so this reads them rather than guessing.
          coolGroq(key);
          const body = await res.text().catch(() => '');
          const lim = Number(body.match(/Limit\s+(\d+)/i)?.[1] || 0);
          const req = Number(body.match(/Requested\s+(\d+)/i)?.[1] || 0);
          const oversized = lim > 0 && req > lim;
          tried.push(`${model}:413${oversized ? '_oversized' : '_key_spent'}`);
          lastErr = oversized ? 'request_over_tpm' : 'rate_limited';
          if (oversized) break;          // no key can serve this → next MODEL
          continue;                      // this key is spent → next KEY
        }
        if (res.status === 404) {
          // The MODEL is gone, not the key. Providers retire models, and a
          // retired one fails identically on every key — so retrying is pure
          // waste and, worse, it is silent: the old direct call sites swallowed
          // 404 as a generic failure and simply looked slow.
          //
          // Found live: two of the three configured reasoning models
          // (llama-3.3-70b-versatile, llama-3.1-8b-instant) no longer exist on
          // Groq, and the first of them was FIRST in the ladder — so every
          // reasoning call burned its attempts on a dead model before reaching
          // a live one. Remembering it for the process means the cost is paid
          // once rather than on every request, and Sammy self-heals when a
          // provider retires something.
          _goneModels.add(model);
          tried.push(`${model}:404_model_gone`);
          lastErr = 'model_not_found';
          break;                         // next MODEL
        }
        if (!res.ok) {
          if (res.status === 400) {
            // Two very different things arrive as 400, and the first version of
            // this treated both as "the request is malformed, stop trying".
            // That was wrong, and measurably so: sending ONE fixed payload
            // across 34 keys returned 200 fourteen times and 400 six times.
            // An identical request cannot be malformed only sometimes.
            //
            // What those 400s actually say is "Failed to validate JSON. Please
            // adjust your prompt. See failed_generation" -- the MODEL emitted
            // output that did not satisfy response_format, which is a
            // non-deterministic generation miss and exactly what retrying is
            // for. Returning instead of retrying turned a roughly 1-in-5 blip
            // into a hard failure for every json:true caller.
            //
            // So a failed_generation 400 retries like any other transient miss,
            // and the body is REMEMBERED rather than discarded: once the
            // attempts are spent it comes back with the failure, because
            // intent extraction can often rescue the model's intended tool call
            // out of failed_generation, and losing it loses a command the user
            // genuinely gave. Any OTHER 400 really is about the request and
            // stops immediately -- no key will ever like it better.
            const detail = await res.text().catch(() => '');
            tried.push(`${model}:400${detail.includes('failed_generation') ? '_bad_generation' : ''}`);
            lastErr = 'bad_request';
            if (detail.includes('failed_generation')) { lastDetail = detail; continue; }
            return { ok: false, error: 'bad_request', status: 400, detail, model, tried, tokensIn, ms: Date.now() - started };
          }
          tried.push(`${model}:${res.status}`);
          lastErr = `http_${res.status}`;
          continue;                      // could be one bad key
        }

        const data = await res.json();
        const msg = data?.choices?.[0]?.message;
        const content = msg?.content ?? '';
        const toolCalls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : [];
        // A successful TOOL CALL carries content:null with tool_calls populated.
        // Judging emptiness on content alone would discard a perfectly good
        // answer and retry a request that had already succeeded.
        if (!content && !toolCalls.length) { tried.push(`${model}:empty`); lastErr = 'empty_response'; continue; }

        const tokensOut = estimateTokens(content || JSON.stringify(toolCalls));
        if (storageKey) recordUsage(storageKey, { inputTokens: tokensIn, outputTokens: tokensOut });
        return { ok: true, content, toolCalls, model, tried, tokensIn, tokensOut, ms: Date.now() - started };
      } catch (e) {
        tried.push(`${model}:${String(e.message || e).slice(0, 40)}`);
        lastErr = String(e.message || e).slice(0, 80);
      }
    }
  }
  // Honest failure. No content, no fabricated fallback — the caller decides
  // what to do without a model, and it must be able to tell that apart from a
  // real answer.
  return {
    ok: false, error: lastErr, tried, tokensIn, ms: Date.now() - started,
    ...(lastDetail ? { status: 400, detail: lastDetail } : {}),
  };
}

/**
 * Gemini's generateContent, same semantics. Kept as a sibling rather than one
 * parameterised function because the request and response shapes genuinely
 * differ, and pretending otherwise produces a wrapper that obscures both.
 */
// Speech-to-text runs against a DIFFERENT Groq endpoint (multipart upload to
// /audio/transcriptions, not chat completions), so it does not route through
// groqComplete -- but it has the same failure mode, and worse consequences: the
// two transcription call sites named exactly ONE model between them, so a single
// retirement would take voice input out entirely with no fallback at all. Both
// entries confirmed live on real keys 2026-08-23. Exported so the two callers
// share one list and cannot drift apart.
export const WHISPER_MODELS = (process.env.WHISPER_MODELS
  || 'whisper-large-v3-turbo,whisper-large-v3')
  .split(',').map((x) => x.trim()).filter(Boolean);

// The Gemini ladder, from live probing rather than from memory. Every entry
// was confirmed to answer generateContent on real keys on 2026-08-23; the
// previously hardcoded default (gemini-2.5-flash) was quota-exhausted, and
// every alternate a reasonable person would reach for next -- gemini-2.0-flash,
// gemini-2.0-flash-lite, gemini-2.5-flash-lite -- returned 404 RETIRED. With no
// ladder and no 404 handling the whole fallback provider was dead, and nothing
// anywhere said so. Order is fast-first, escalating only when that fails.
export const GEMINI_MODELS = (process.env.GEMINI_MODELS
  || 'gemini-flash-lite-latest,gemini-3.1-flash-lite,gemini-3.5-flash')
  .split(',').map((x) => x.trim()).filter(Boolean);

export async function geminiComplete({
  prompt, parts = null, model = null, models = null, temperature = 0, maxTokens = 800,
  json = false, tag = 'default', storageKey = null, timeoutMs = DEFAULT_TIMEOUT_MS, maxKeys = 3,
} = {}) {
  const keys = geminiKeys();
  if (!keys.length) return { ok: false, error: 'no_gemini_keys', tried: [] };

  // `model` (singular) is still accepted so existing call sites keep working,
  // but it becomes the HEAD of a ladder rather than the only option -- a
  // caller's preference should not also be a single point of failure.
  const ladder = (models && models.length ? models : (model ? [model, ...GEMINI_MODELS] : GEMINI_MODELS))
    .filter((m, i, a) => m && a.indexOf(m) === i && !_goneModels.has(m));
  if (!ladder.length) return { ok: false, error: 'no_live_gemini_model', tried: [] };

  const nextKey = rotatorFor('gemini', tag);
  const contents = [{ parts: parts || [{ text: String(prompt || '') }] }];
  const tokensIn = estimateTokens(JSON.stringify(contents));
  const tried = [];
  let lastErr = 'no_attempt';
  const started = Date.now();

  for (const m of ladder) {
    for (let i = 0; i < Math.min(maxKeys, keys.length); i++) {
      const key = nextKey();
      if (!key) break;
      try {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`,
          {
            method: 'POST',
            // KEY IN HEADER, NOT URL (2026-08-25, forensic finding C10): the
            // `?key=` query form put the API key into every proxy/access-log
            // line between here and Google. The x-goog-api-key header carries
            // the same credential without it ever appearing in a URL.
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
            body: JSON.stringify({
              contents,
              generationConfig: {
                temperature, maxOutputTokens: maxTokens,
                ...(json ? { responseMimeType: 'application/json' } : {}),
              },
            }),
            signal: AbortSignal.timeout(timeoutMs),
          },
        );
        // Quota here is per key AND per model: a model whose free-tier
        // allowance is spent 429s on EVERY key, so once the keys are exhausted
        // the loop moves to the next model rather than declaring defeat. That
        // is precisely the case that was silently killing the fallback -- two
        // keys, both 429, no next model, whole provider reported dead.
        if (res.status === 429) {
          coolGemini(key);
          tried.push(`${m}:429`);
          lastErr = 'rate_limited';
          continue;                      // next KEY, then next MODEL
        }
        if (res.status === 413) {
          tried.push(`${m}:413`);
          lastErr = 'request_over_limit';
          break;                         // size is key-independent -> next MODEL
        }
        if (res.status === 404) {
          _goneModels.add(m);            // retired; stop paying for it this process
          tried.push(`${m}:404_model_gone`);
          lastErr = 'model_not_found';
          break;                         // next MODEL
        }
        if (!res.ok) { tried.push(`${m}:${res.status}`); lastErr = `http_${res.status}`; continue; }

        const data = await res.json();
        const content = data?.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join('') ?? '';
        if (!content) { tried.push(`${m}:empty`); lastErr = 'empty_response'; continue; }

        const tokensOut = estimateTokens(content);
        if (storageKey) recordUsage(storageKey, { inputTokens: tokensIn, outputTokens: tokensOut });
        return { ok: true, content, model: m, tried, tokensIn, tokensOut, ms: Date.now() - started };
      } catch (e) {
        tried.push(`${m}:${String(e.message || e).slice(0, 40)}`);
        lastErr = String(e.message || e).slice(0, 80);
      }
    }
  }
  return { ok: false, error: lastErr, tried, tokensIn, ms: Date.now() - started };
}

/**
 * Route a completion to a provider that can ACTUALLY ACCEPT IT, measured.
 *
 * ── WHY THIS EXISTS ────────────────────────────────────────────────────────
 * Measured on the reasoning path: its system prompt is ~10,700 tokens, and
 * Groq's free tier allows 8,000 per key per minute. So Groq could NEVER serve
 * a reasoning call — every request 413'd across the whole ladder before
 * falling through to Gemini, on every single turn. The fallback was doing all
 * the work while the primary was doing all the waiting.
 *
 * Trying anyway and letting it fail is not "graceful degradation", it is a
 * guaranteed round trip to a provider that has already told us the answer.
 * When the payload demonstrably exceeds a provider's per-request allowance,
 * skip it and go where it fits. When it fits, prefer the faster provider and
 * keep the other as a genuine fallback.
 *
 * This is capability-aware routing doing its actual job: choosing on
 * availability and measured constraint, not on preference.
 */
// ── MEASURED AT THE ONE ROUTED BOUNDARY ─────────────────────────────────────
// Every routed model call in Sammy funnels through completeRouted, so wrapping
// it here measures all of them without editing a single call site — and a
// caller added tomorrow is measured by construction rather than by remembering.
//
// The wrapper records the FAILURE path too, on purpose: a provider that times
// out for eight seconds before the fallback succeeds is the single most useful
// number this file can produce, and instrumenting only successful returns would
// have hidden exactly that. The `tag` becomes the span label so the summary can
// distinguish an understanding call from a correction-detector call; tags are
// developer-chosen constants, never user text.
export async function completeRouted(opts = {}) {
  return latMeasure(LAT.MODEL, () => completeRoutedInner(opts), opts?.tag || 'default');
}

async function completeRoutedInner({
  messages, groqModels = ['openai/gpt-oss-120b'], geminiModels = null,
  temperature = 0, maxTokens = 800, json = false, tag = 'default',
  storageKey = null, timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const tokensIn = estimateMessages(messages);
  const groqBudget = Number(process.env.GROQ_TPM_LIMIT || 8000) - Math.min(maxTokens, 2000);
  const fitsGroq = tokensIn <= groqBudget;
  const tried = [];

  if (fitsGroq) {
    const r = await groqComplete({ messages, models: groqModels, temperature, maxTokens, json, tag, storageKey, timeoutMs });
    if (r.ok) return { ...r, provider: 'groq' };
    tried.push(...(r.tried || []));
  } else {
    tried.push(`groq:skipped_payload_${tokensIn}>${groqBudget}`);
  }

  // Gemini takes a single prompt rather than a message list, so the roles are
  // flattened with their labels preserved — dropping them would lose the
  // system/user distinction the instructions depend on.
  const prompt = messages.map((m) => `${m.role === 'system' ? 'SYSTEM' : 'USER'}: ${m.content}`).join('\n\n');
  const g = await geminiComplete({ prompt, models: geminiModels, temperature, maxTokens, json, tag, storageKey, timeoutMs });
  if (g.ok) return { ...g, provider: 'gemini', tried: [...tried, ...(g.tried || [])] };

  return { ok: false, error: g.error || 'all_providers_failed', tried: [...tried, ...(g.tried || [])], tokensIn };
}

/** Parse a model's JSON reply, tolerating code fences. Null on anything else. */
export function parseJsonReply(raw) {
  if (!raw) return null;
  const s = String(raw).replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const a = s.indexOf('{'); const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(s.slice(a, b + 1)); } catch { return null; }
}
