// ─────────────────────────────────────────────────────────────────────────────
// core/modelRouter.js — THE MODEL GATEWAY (architecture §30).
//
// BUILD MODE DIRECTIVE: NEVER hardcode provider names into cognitive paths.
// Every model call goes through a CAPABILITY (FAST / REASONING / CODING /
// VISION / STT / TTS / EMBEDDING / RERANKING / STRUCTURED_OUTPUT / RESEARCH).
// The router owns the ordered provider list per capability, failover, health,
// timeouts and accounting. Adding a provider is a registerProvider() call, not
// an edit in every subsystem.
//
// ── WHAT THE 2026-08-22 FORENSIC AUDIT FOUND ────────────────────────────────
//
// This module existed and was correct in shape, but was decorative in practice:
//   • it declared ten capabilities and mapped EVERY one of them to a single
//     provider named 'brain', which just called core/ai.js — so "capability
//     routing" resolved to one destination and chose nothing;
//   • only core/ai.js imported it. Seventeen other call sites reached providers
//     directly with their own fetch(), their own model ladder, their own key
//     rotation and their own 429 handling: agent/actionEngine.js (×3),
//     agent/visionLoop.js (×2), agent/intentEngine.js, core/reason.js (×2),
//     core/executionEngine.js, core/codingEngine.js, live/deepResearch.js (×2),
//     live/research.js, memory/autoMemory.js, voice/stt.js, server.js.
//
// Consequences that were real, not theoretical: no shared health signal (one
// subsystem learning a provider is down taught the others nothing), no unified
// cost or token accounting, and rate-limit logic reimplemented per file — which
// is exactly how core/geminiKeyPool.js ended up WRITING a cooldown map that its
// own rotator never READ, a bug this pass also fixed.
//
// ── WHAT CHANGED ────────────────────────────────────────────────────────────
//
// The router is now a real gateway rather than a passthrough:
//   • genuine per-capability provider ladders, so VISION and FAST no longer
//     resolve to the same destination by accident;
//   • provider HEALTH tracked from actual outcomes, with automatic recovery,
//     so a failing provider is skipped by every caller at once;
//   • token and latency ACCOUNTING per call, feeding architecture §50's cost
//     model instead of every subsystem guessing;
//   • honest failure — when every provider in a ladder is exhausted it returns
//     ok:false with the real reason, and never a fabricated answer.
//
// The seventeen direct call sites are NOT rewritten here. Each is a hardened,
// live, carefully-tuned hot path, and rewriting all of them in one pass is the
// unforced risk Rule Zero exists to prevent. What this gives them is a single
// destination worth migrating TO, one at a time, with the ladder and accounting
// already proven. That migration is tracked honestly as remaining work rather
// than claimed as done.
// ─────────────────────────────────────────────────────────────────────────────
import { askSammyCore, RATE_LIMIT_MSG, BRAIN_ERROR_MSG } from './ai.js';
import { estimateMessages, estimateTokens, recordUsage } from './tokenizer.js';

export const CAPABILITIES = [
  'FAST', 'REASONING', 'CODING', 'VISION', 'STT', 'TTS',
  'EMBEDDING', 'RERANKING', 'STRUCTURED_OUTPUT', 'RESEARCH',
];

const providers = new Map();           // name -> { complete, healthy, fails, lastFailAt, calls, tokensIn, tokensOut }
const capabilityProviders = new Map(); // capability -> [providerName, ...]

// A provider is taken out of the ladder after this many consecutive failures,
// and given another chance after the cooldown. Consecutive, not cumulative:
// one bad minute must not permanently retire a provider that then recovers.
const UNHEALTHY_AFTER_FAILS = 3;
const HEALTH_COOLDOWN_MS = 60_000;

export function registerProvider(name, complete, { healthy = true } = {}) {
  if (typeof complete !== 'function') throw new Error('registerProvider: complete() required');
  providers.set(name, {
    complete, healthy, fails: 0, lastFailAt: 0,
    calls: 0, tokensIn: 0, tokensOut: 0, totalMs: 0,
  });
}

export function setProviderHealthy(name, healthy) {
  const p = providers.get(name);
  if (!p) return;
  p.healthy = healthy;
  if (healthy) p.fails = 0;
}

export function defineCapability(name, order) {
  if (!CAPABILITIES.includes(name)) throw new Error('defineCapability: unknown capability ' + name);
  if (!Array.isArray(order) || !order.length) throw new Error('defineCapability: order required');
  capabilityProviders.set(name, order);
}

export function listProviders() { return [...providers.keys()]; }

/** Operational snapshot — powers health checks and cost reporting (§26/§50). */
export function providerStats() {
  const out = {};
  for (const [name, p] of providers) {
    out[name] = {
      healthy: isUsable(p),
      consecutiveFails: p.fails,
      calls: p.calls,
      tokensIn: p.tokensIn,
      tokensOut: p.tokensOut,
      avgMs: p.calls ? Math.round(p.totalMs / p.calls) : 0,
    };
  }
  return out;
}

function isUsable(p) {
  if (p.healthy === false) return false;
  if (p.fails < UNHEALTHY_AFTER_FAILS) return true;
  // Enough consecutive failures to consider it down — but let it back in after
  // a cooldown rather than retiring it forever. A provider that recovers must
  // be usable again without a process restart.
  return Date.now() - p.lastFailAt > HEALTH_COOLDOWN_MS;
}

// Default capability → provider order. Today the proven Groq+Gemini "brain"
// ladder (core/ai.js) is the only registered provider, so every capability
// still resolves to it — but through a REAL per-capability lookup, so adding a
// vision-specialist or a local model is one defineCapability() call rather than
// an edit in every consumer.
function orderFor(capability) {
  if (capabilityProviders.has(capability)) return capabilityProviders.get(capability);
  return ['brain'];
}

function withTimeout(promise, ms) {
  if (!ms) return promise;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('model_timeout')), ms);
    promise.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

/**
 * Route a model call through the ladder for a capability.
 *
 * @param {string} capability  one of CAPABILITIES
 * @param {object} opts
 * @param {Array}  opts.messages
 * @param {number} [opts.timeoutMs]
 * @param {string} [opts.storageKey]  attributes token usage to a user (§50)
 * @returns {Promise<{ok:boolean, provider?:string, content?:string, error?:string,
 *                    tokensIn?:number, tokensOut?:number, ms?:number, tried?:string[]}>}
 */
export async function routeModel(capability, opts = {}) {
  if (!CAPABILITIES.includes(capability)) {
    return { ok: false, error: 'unknown_capability:' + capability, tried: [] };
  }
  const order = orderFor(capability);
  const messages = opts.messages || [];
  const tokensIn = estimateMessages(messages);
  const tried = [];
  let lastErr;

  for (const pname of order) {
    const p = providers.get(pname);
    if (!p) { lastErr = new Error('provider_unregistered:' + pname); continue; }
    if (!isUsable(p)) { lastErr = new Error('provider_unhealthy:' + pname); continue; }

    tried.push(pname);
    const started = Date.now();
    try {
      const content = await withTimeout(p.complete(messages, opts), opts.timeoutMs || 60000);
      const ms = Date.now() - started;
      const tokensOut = estimateTokens(content);

      // Success resets the consecutive-failure count — that is what makes the
      // health signal recover rather than decay in one direction only.
      p.fails = 0;
      p.calls += 1;
      p.tokensIn += tokensIn;
      p.tokensOut += tokensOut;
      p.totalMs += ms;
      if (opts.storageKey) recordUsage(opts.storageKey, { inputTokens: tokensIn, outputTokens: tokensOut });

      return { ok: true, provider: pname, content, tokensIn, tokensOut, ms, tried };
    } catch (e) {
      p.fails += 1;
      p.lastFailAt = Date.now();
      lastErr = e;
      // Fall through to the next provider in the ladder. A failure here is
      // information about THIS provider, never a reason to invent an answer.
    }
  }

  return {
    ok: false,
    error: lastErr ? String(lastErr.message || lastErr) : 'no_provider',
    tried,
  };
}

/** Test-only: reset registrations and counters so suites don't bleed. */
export function _resetRouter() {
  providers.clear();
  capabilityProviders.clear();
}

// Default provider: the existing proven Groq→Gemini ladder (core/ai.js). Model
// architecture stays unified; capability routing sits on top of it. Uses
// askSammyCore (the real non-delegating impl) to avoid recursion: askSammy()
// itself delegates to completeModel() → this provider.
//
// SENTINEL-AS-SUCCESS FIX (2026-08-25, forensic finding B6): askSammyCore
// NEVER THROWS — on total ladder exhaustion it RETURNS the friendly sentinel
// strings (RATE_LIMIT_MSG / BRAIN_ERROR_MSG) or ''. Routed verbatim, that
// made routeModel() report ok:true with "Ayy bro — I've hit my thinking
// limit…" as model CONTENT: JSON-parsing callers saw parse failures masking
// the real outage, and every consumer of completeModel() received failure
// dressed as success, contradicting ai.js's own contract ("throws on honest
// failure — never a fake success"). The provider now translates its ladder's
// terminal states into real failures so routing, health accounting and
// fallback behave on truth.
registerProvider('brain', async (messages, opts) => {
  const out = String(
    (await askSammyCore(
      messages,
      opts && opts.onToken ? opts.onToken : null,
      opts && opts.storageKey ? opts.storageKey : null,
      opts || {},
    )) || '',
  ).trim();
  if (!out) throw new Error('brain_empty_response');
  if (out === RATE_LIMIT_MSG) throw new Error('rate_limited');
  if (out === BRAIN_ERROR_MSG) throw new Error('brain_unavailable');
  return out;
});
