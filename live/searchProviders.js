// ─────────────────────────────────────────────────────────────────────────────
// live/searchProviders.js — real adapters for live/searchProviderLayer.js's
// Universal Search Provider Layer. Founder's suggested order: Brave ->
// Tavily -> SerpAPI -> (DuckDuckGo registers itself in live/research.js,
// last, since it's the one keyless/always-available fallback).
//
// HONEST STATUS: Brave/Tavily/SerpAPI are implemented against their real,
// documented REST contracts, but no API key has been configured for any of
// them in this install yet — isConfigured() correctly reports false for
// each, so they're silently skipped and the system runs exactly as it did
// before this file existed (DuckDuckGo only). They have NOT been proven
// against a real key/response yet — that's a real gap, not hidden: verify
// live the moment a founder-supplied key is added, before trusting them in
// production research.
//
// Adding a fifth provider means adding one more object here (or a new
// file) and one registerProvider() call — nothing else changes.
// ─────────────────────────────────────────────────────────────────────────────
import { registerProvider } from './searchProviderLayer.js';

const FETCH_TIMEOUT_MS = 9000;

function rateLimitOrThrow(res) {
  if (res.status === 429) throw new Error('rate limited (429)');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

// ── Brave Search API ────────────────────────────────────────────────────
registerProvider({
  name: 'brave',
  isConfigured: () => !!process.env.BRAVE_API_KEY,
  search: async (query, limit = 5) => {
    const key = process.env.BRAVE_API_KEY;
    const res = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limit}`, {
      headers: { Accept: 'application/json', 'X-Subscription-Token': key },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    rateLimitOrThrow(res);
    const data = await res.json();
    return (data?.web?.results || []).slice(0, limit).map(r => ({ title: r.title || '', url: r.url || '', snippet: r.description || '' }));
  },
  news: async (query, limit = 5) => {
    const key = process.env.BRAVE_API_KEY;
    const res = await fetch(`https://api.search.brave.com/res/v1/news/search?q=${encodeURIComponent(query)}&count=${limit}`, {
      headers: { Accept: 'application/json', 'X-Subscription-Token': key },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    rateLimitOrThrow(res);
    const data = await res.json();
    return (data?.results || []).slice(0, limit).map(r => ({ title: r.title || '', url: r.url || '', snippet: r.description || '' }));
  },
});

// ── Tavily ───────────────────────────────────────────────────────────────
registerProvider({
  name: 'tavily',
  isConfigured: () => !!process.env.TAVILY_API_KEY,
  search: async (query, limit = 5) => {
    const res = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: process.env.TAVILY_API_KEY, query, max_results: limit, topic: 'general' }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    rateLimitOrThrow(res);
    const data = await res.json();
    return (data?.results || []).slice(0, limit).map(r => ({ title: r.title || '', url: r.url || '', snippet: r.content || '' }));
  },
  news: async (query, limit = 5) => {
    const res = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: process.env.TAVILY_API_KEY, query, max_results: limit, topic: 'news' }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    rateLimitOrThrow(res);
    const data = await res.json();
    return (data?.results || []).slice(0, limit).map(r => ({ title: r.title || '', url: r.url || '', snippet: r.content || '' }));
  },
});

// ── SerpAPI ──────────────────────────────────────────────────────────────
registerProvider({
  name: 'serpapi',
  isConfigured: () => !!process.env.SERPAPI_KEY,
  search: async (query, limit = 5) => {
    const key = process.env.SERPAPI_KEY;
    const res = await fetch(`https://serpapi.com/search?engine=google&q=${encodeURIComponent(query)}&num=${limit}&api_key=${key}`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    rateLimitOrThrow(res);
    const data = await res.json();
    return (data?.organic_results || []).slice(0, limit).map(r => ({ title: r.title || '', url: r.link || '', snippet: r.snippet || '' }));
  },
  news: async (query, limit = 5) => {
    const key = process.env.SERPAPI_KEY;
    const res = await fetch(`https://serpapi.com/search?engine=google_news&q=${encodeURIComponent(query)}&api_key=${key}`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    rateLimitOrThrow(res);
    const data = await res.json();
    return (data?.news_results || []).slice(0, limit).map(r => ({ title: r.title || '', url: r.link || '', snippet: r.snippet || '' }));
  },
});
