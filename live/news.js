import fetch from 'node-fetch';

const JUNK_KEYWORDS = [
  'NIGERIA', 'PAKISTAN', 'CHINA ', 'RUSSIA', 'UKRAINE', 'GAZA', 'ISRAEL',
  'DEADLINE', 'SEC ', 'LAWSUIT', 'CLASS ACTION', 'ALERT:',
  'BITCOIN', 'CRYPTO', 'ETF', 'SHARES RISE', 'SHARES FALL',
  'STRAIT OF HORMUZ', 'BRICS', 'CONCLAVE', 'DIPLOMACY',
];

// Matched as WHOLE WORDS (see isRelevant) so "data" never matches "database",
// "app" never matches "happens", etc. Generic substrings were leaking off-topic news.
// Plural-proofed (2026-07-22 audit): some keywords had their plural listed
// (startup/startups, chip/chips, developer/developers) but others didn't
// (llm, engineer/engineering, innovation) — since matching is strict
// \bword\b, a headline using only the missed plural form ("LLMs",
// "engineers", "innovations") was silently filtered out as "not relevant,"
// under-including real tech news with no error ever surfaced.
const GOOD_KEYWORDS = [
  'startup', 'startups', 'tech', 'ai', 'software', 'engineering', 'engineer', 'engineers', 'coding',
  'iit', 'mit', 'bangalore', 'hyderabad', 'innovation', 'innovations',
  'technology', 'google', 'openai', 'anthropic', 'llm', 'llms', 'chip', 'chips',
  'semiconductor', 'funding', 'developer', 'developers', 'programming', 'robotics',
];

function isJunk(title) {
  const upper = (title || '').toUpperCase();
  if (JUNK_KEYWORDS.some(k => upper.includes(k))) return true;
  if (title.length < 20) return true;
  return false;
}

function isRelevant(title) {
  const lower = (title || '').toLowerCase();
  // Whole-word match — "data" won't match "database", "ai" won't match "said".
  return GOOD_KEYWORDS.some(k => new RegExp(`\\b${k}\\b`, 'i').test(lower));
}

// FALLBACK removed (2026-07-13, Rule Zero audit): this returned three
// HARDCODED, dated, made-up headlines ("India emerges as top destination for
// global tech investment in 2026"…) whenever NEWSAPI_KEY was missing/failed —
// which is the DEFAULT state on every fresh install (.env.example ships it
// empty). That fake content was indistinguishable from real API results by
// the time it reached the LLM context, so Sammy would confidently state
// invented headlines as today's actual news. Every other live-data source
// (weather/crypto/cricket) already returns null/empty honestly on failure —
// this now matches that pattern. Callers already handle `[]` gracefully
// (`live.news?.length` guards the context injection in server.js).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Real resilience gap (2026-07-22 hardening pass): this had ZERO retry — one
// transient network blip (timeout/DNS hiccup) on the single fetch silently
// returned [], indistinguishable from "no API key" or "genuinely no news."
// One retry on a thrown network-level exception only (not on a non-ok HTTP
// response — a bad key or rate-limit won't fix itself within milliseconds, so
// retrying THAT just wastes the timeout budget for no gain).
async function fetchNewsOnce(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) return null;
  return res.json();
}
async function fetchNewsWithRetry(url) {
  try {
    return await fetchNewsOnce(url);
  } catch {
    await sleep(400);
    try { return await fetchNewsOnce(url); } catch { return null; }
  }
}

export async function getTopNews(count = 3) {
  const key = process.env.NEWSAPI_KEY;
  if (!key || key.startsWith('your_')) return [];
  try {
    // Specific query: India AND tech/startup/AI — no generic business/politics
    const q = encodeURIComponent('("india" OR "indian") AND (startup OR "tech" OR "software" OR "AI" OR "engineering" OR "IIT" OR "app")');
    const data = await fetchNewsWithRetry(
      `https://newsapi.org/v2/everything?q=${q}&language=en&sortBy=publishedAt&pageSize=20&apiKey=${key}`
    );
    if (!data) return [];

    // Only surface clearly on-topic articles — never pad with fake ones (that's
    // how "ocean floor mapping" used to leak into "India tech news", and how
    // fabricated headlines used to leak in when real results ran short).
    const articles = (data.articles || []).filter(a => a.title && !isJunk(a.title));
    // Dedup the same story syndicated across sources (compare title before any " | ").
    const seen = new Set();
    const dedup = articles.filter(a => {
      const key = a.title.split('|')[0].trim().toLowerCase().slice(0, 50);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const relevant = dedup.filter(a => isRelevant(a.title));

    // `url` added (2026-07-29, Research Source Enrichment): NewsAPI's article
    // objects always carry a real article URL — it was already sitting in
    // `a.url`, just never captured, because this module was built ONLY to
    // inject a headline+source into chat prompt text (the morning briefing/
    // world context), which never needed a clickable link. Capturing it is
    // purely additive (existing consumers only ever read `.title`/`.source`)
    // and is what makes these already-fetched, already-curated headlines
    // usable as a REAL, citable research source (live/research.js's
    // curatedNewsHits()) instead of headline-only text with nothing to link.
    return relevant.slice(0, count).map(a => ({ title: a.title.split('|')[0].trim(), source: a.source?.name, url: a.url }));
  } catch {
    return [];
  }
}
