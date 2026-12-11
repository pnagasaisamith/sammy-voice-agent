// ─────────────────────────────────────────────────────────────────────────────
// live/searchProviderLayer.js — Universal Search Provider Layer (founder
// directive, 2026-08-07: "the real root cause is single-provider
// dependency, not DuckDuckGo specifically... never let Deep Research know
// which provider answered").
//
// Every caller (Deep Research, live/research.js's own webSearch(), anything
// future) asks ONE question — search(query)/news(query) — and gets back a
// plain array. It never learns, and never needs to know, which real
// provider actually answered. Adding a new provider is exactly one new
// adapter object passed to registerProvider() — nothing else in this file,
// or in any caller, changes.
//
// Zero-cost law preserved by construction: every paid provider adapter
// reports isConfigured()===false when its API key isn't set, and is
// silently skipped — the system degrades to exactly today's keyless
// DuckDuckGo behavior with no paid key configured, and upgrades the moment
// one is added, with no code change anywhere else.
// ─────────────────────────────────────────────────────────────────────────────

const PROVIDERS = [];
const metrics = new Map(); // provider name -> { attempts, successes, emptyResults, rateLimited, timeouts, errors, totalLatencyMs }

function ensureMetrics(name) {
  if (!metrics.has(name)) metrics.set(name, { attempts: 0, successes: 0, emptyResults: 0, rateLimited: 0, timeouts: 0, errors: 0, totalLatencyMs: 0 });
  return metrics.get(name);
}

// provider: { name, isConfigured?: () => boolean, search: async(query, limit) => [{title,url,snippet}], news?: async(query, limit) => [...] }
// Registration order is the DEFAULT try order (the founder's suggested
// Brave -> Tavily -> SerpAPI -> DuckDuckGo) — real-time health can reorder
// it (see orderedProviders below), but never removes a provider, and a
// provider with zero data yet is treated neutrally, not penalized for
// being untested.
export function registerProvider(provider) {
  if (!provider?.name || typeof provider.search !== 'function') {
    throw new Error('registerProvider: name and an async search(query, limit) function are required');
  }
  PROVIDERS.push(provider);
}

// Real, simple, explainable health score — success rate is the dominant
// term (a provider that fails most of the time must never outrank one that
// mostly works, no matter how fast its failures are), latency is only a
// small tie-breaker AMONG similarly-reliable providers. A provider with no
// attempts yet scores neutrally (0.5) so it gets a fair first try in its
// configured position rather than being starved by providers that already
// have a track record.
function healthScore(name) {
  const m = ensureMetrics(name);
  if (m.attempts === 0) return 0.5;
  const successRate = m.successes / m.attempts;
  const avgLatencyMs = m.totalLatencyMs / m.attempts;
  return successRate - Math.min(avgLatencyMs / 60000, 0.1);
}

function orderedProviders() {
  const configured = PROVIDERS.filter(p => typeof p.isConfigured !== 'function' || p.isConfigured());
  return configured
    .map((p, i) => ({ p, i, score: healthScore(p.name) }))
    .sort((a, b) => b.score - a.score || a.i - b.i) // health first, registration order as the stable tiebreak
    .map(x => x.p);
}

const PROVIDER_TIMEOUT_MS = 10000;

async function tryProvider(name, fn, query, limit) {
  const m = ensureMetrics(name);
  m.attempts++;
  const start = Date.now();
  try {
    const result = await Promise.race([
      fn(query, limit),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), PROVIDER_TIMEOUT_MS)),
    ]);
    m.totalLatencyMs += Date.now() - start;
    if (!Array.isArray(result) || result.length === 0) { m.emptyResults++; return null; } // empty is a real failure signal, not silently treated as success
    m.successes++;
    return result;
  } catch (e) {
    m.totalLatencyMs += Date.now() - start;
    const msg = String(e?.message || '');
    if (/rate.?limit|429|too many requests/i.test(msg)) m.rateLimited++;
    else if (/timeout/i.test(msg)) m.timeouts++;
    else m.errors++;
    return null;
  }
}

// The public, provider-agnostic interface. Fails over automatically on
// rate limit / block / timeout / empty results / HTTP errors — anything
// tryProvider() above treats as "didn't get real results" moves to the
// next provider in health order. Returns [] only when EVERY configured
// provider genuinely failed — the same honest "no results" a single
// provider would report, never a fabricated result.
export async function search(query, limit = 5) {
  for (const provider of orderedProviders()) {
    const results = await tryProvider(provider.name, provider.search, query, limit);
    if (results) return results;
  }
  return [];
}

export async function news(query, limit = 5) {
  for (const provider of orderedProviders()) {
    if (typeof provider.news !== 'function') continue; // a provider without real news support is skipped, never faked via its web search
    const results = await tryProvider(`${provider.name}:news`, provider.news, query, limit);
    if (results) return results;
  }
  return [];
}

// Diagnostics/monitoring ONLY — Deep Research and every other real caller
// never sees or depends on this; it exists for observability (e.g. a
// future /api/search-health endpoint), not for search logic itself.
export function getProviderMetrics() {
  return Object.fromEntries([...metrics.entries()].map(([name, m]) => [
    name,
    { ...m, successRate: m.attempts ? +(m.successes / m.attempts).toFixed(3) : null, avgLatencyMs: m.attempts ? Math.round(m.totalLatencyMs / m.attempts) : null },
  ]));
}

export function listRegisteredProviders() {
  return PROVIDERS.map(p => ({ name: p.name, configured: typeof p.isConfigured !== 'function' || p.isConfigured(), hasNews: typeof p.news === 'function' }));
}

// Test-only.
export function _resetProviderMetrics() { metrics.clear(); }
export function _resetProviders() { PROVIDERS.length = 0; }
