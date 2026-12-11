// ─────────────────────────────────────────────────────────────────────────────
// live/wikipedia.js — REAL, CITABLE facts from Wikipedia's keyless REST API
// (2026-07-24). This is primarily an ANTI-HALLUCINATION grounding source: for
// "who is X" / "what is Y" factual asks, a real Wikipedia summary + link beats
// an LLM possibly inventing details. Rule Zero-aligned: on a miss (no such
// page / disambiguation) it returns null and the caller says so honestly,
// never fabricating.
//
// Endpoints (both keyless, no rate-key, CORS-open):
//   • Summary: https://en.wikipedia.org/api/rest_v1/page/summary/{title}
//   • On this day: https://api.wikimedia.org/feed/v1/wikipedia/en/onthisday/events/{MM}/{DD}
// Verified live against real responses before writing the parsers.
// ─────────────────────────────────────────────────────────────────────────────
import fetch from 'node-fetch';
import { cached } from './liveData.js';

const UA = 'Sammy/1.0 (personal assistant; keyless Wikipedia grounding)';

// Real one-paragraph summary for a topic, or null on a genuine miss (no page,
// or a disambiguation page — which is NOT a real answer, so we don't pass it
// off as one).
export async function getWikiSummary(topic) {
  const t = String(topic || '').trim();
  if (t.length < 2) return null;
  // Cache by normalized title — the same fact rarely changes minute to minute;
  // 6h keeps it fresh enough while sharing across users (THE LAW).
  const key = `wiki:${t.toLowerCase()}`;
  return cached(key, 6 * 3600_000, async () => {
    const title = encodeURIComponent(t.replace(/\s+/g, '_'));
    const r = await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${title}`, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null; // 404 = no such page → honest miss
    const d = await r.json();
    // type 'disambiguation' means "could be many things" — not a real fact, so
    // treat it as a miss rather than reciting the disambiguation blurb.
    if (!d?.extract || d.type === 'disambiguation') return null;
    return {
      title: d.title,
      extract: d.extract,
      description: d.description || '',
      url: d.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${title}`,
    };
  });
}

// A few "on this day" historical events for the CURRENT date (local), for the
// morning briefing. Returns [{year, text}] or [] — never invented.
export async function getOnThisDay(max = 3) {
  const now = new Date();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const data = await cached(`wiki:otd:${mm}-${dd}`, 12 * 3600_000, async () => {
    const r = await fetch(`https://api.wikimedia.org/feed/v1/wikipedia/en/onthisday/events/${mm}/${dd}`, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null;
    const d = await r.json();
    if (!Array.isArray(d?.events)) return null;
    // Prefer the OLDEST few (more "on this day in history" flavour than a 2025
    // news item) — but keep it real, straight from the feed.
    return d.events
      .filter((e) => e.year && e.text)
      .sort((a, b) => a.year - b.year)
      .map((e) => ({ year: e.year, text: String(e.text).slice(0, 200) }));
  });
  return Array.isArray(data) ? data.slice(0, max) : [];
}
