import fetch from 'node-fetch';

const JUNK_KEYWORDS = [
  'DEADLINE', 'SEC ', 'LAWSUIT', 'CRYPTO', 'BITCOIN', 'ETF', 'INVESTOR',
  'SHARES RISE', 'SHARES FALL', 'STOCK', 'MARKET CAP', 'WIPED OUT',
  'CLASS ACTION', 'SETTLEMENT', 'MEMECOIN', 'PYPI', 'NPM PACKAGE',
  'INDEX ', 'DUMMY', 'RELEASE NOTES', 'SUPER PAC', 'MIDTERM', 'ELECTION',
  'SHOW HN:', 'ASK HN:', 'TELL HN:', 'HACKER NEWS', 'PRIVACY',
];

const GOOD_KEYWORDS = [
  'openai', 'anthropic', 'google ai', 'gemini', 'claude', 'gpt', 'llm',
  'ai model', 'language model', 'chatgpt', 'deepmind', 'meta ai',
  'machine learning', 'neural', 'ai research', 'foundation model',
];

// Whole-word matching for bare single-word keywords (2026-07-24 audit): plain
// substring .includes() made 'STOCK' junk "Stockholm" and 'llm' match inside
// "wellmade". Phrases and punctuated markers ("SHARES RISE", "SHOW HN:") are
// specific enough to stay substring; only bare words get \b boundaries (with an
// optional trailing s so 'STOCK' still catches "stocks").
function matchKw(text, kw) {
  const k = kw.trim();
  if (/[\s:]/.test(k)) return text.toUpperCase().includes(k.toUpperCase());
  return new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?\\b`, 'i').test(text);
}
function isJunk(title) {
  if (!title || title.length < 25) return true;
  return JUNK_KEYWORDS.some(k => matchKw(title, k));
}

function isGood(title) {
  return GOOD_KEYWORDS.some(k => matchKw(title, k));
}

// FALLBACK removed (2026-07-13, Rule Zero audit): these were three
// completely INVENTED headlines about real companies ("Anthropic Claude
// shows new benchmark results...") that never actually happened, served as
// if real whenever NEWSAPI_KEY was missing/failed — the default state on any
// fresh install. Matches the same fix in live/news.js: honest empty on
// failure, no fabricated content ever.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Same hardening as live/news.js (2026-07-22): one retry on a thrown
// network-level exception only — a transient blip used to look identical to
// "no key"/"genuinely no AI news" with zero recovery attempt.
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

export async function getAINews(count = 3) {
  const key = process.env.NEWSAPI_KEY;
  if (!key || key.startsWith('your_')) return [];
  try {
    const q = encodeURIComponent('(ChatGPT OR OpenAI OR Anthropic OR "Google AI" OR "Gemini AI" OR "Claude AI" OR "LLM" OR "language model" OR "AI model" OR DeepMind OR "Meta AI")');
    const data = await fetchNewsWithRetry(
      `https://newsapi.org/v2/everything?q=${q}&language=en&sortBy=publishedAt&pageSize=20&apiKey=${key}`
    );
    if (!data) return [];

    const articles = (data.articles || []).filter(a => a.title && !isJunk(a.title));
    const good = articles.filter(a => isGood(a.title));
    const picked = good.length >= count ? good : [...good, ...articles.filter(a => !good.includes(a))];

    // `url` added (2026-07-29, Research Source Enrichment) — same reasoning as
    // the identical change in live/news.js: NewsAPI already returns a real
    // article URL, it just wasn't captured because this module only ever fed
    // a headline into chat prompt text before. Purely additive field.
    return picked.slice(0, count).map(a => ({ title: a.title, source: a.source?.name, url: a.url }));
  } catch {
    return [];
  }
}
