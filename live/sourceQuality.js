// ─────────────────────────────────────────────────────────────────────────────
// live/sourceQuality.js — source-quality gate for the research paths
// (2026-07-16). Audit finding: NO quality/spam filtering anywhere — a
// low-quality domain in the general tier is cited with the same treatment
// as a real source. deepResearch.js's authority tiers only RANK sources;
// nothing ever EXCLUDES one, so a content farm that outranks real pages on
// DDG gets read and cited like evidence ("never fabricate sources" — §15).
//
// Design rule — honesty over aggressiveness: a false positive (blocking a
// legitimate source) is WORSE than letting one mediocre source through,
// because authority ranking already demotes mediocre sources. So this is a
// short, hardcoded blocklist of UNAMBIGUOUS junk categories only:
//   - Social feeds a plain fetch can't read anyway (login/JS walls) — they
//     produce empty "sources" that still get cited.
//   - Pinterest (all country variants) — image boards, never textual evidence.
//   - URL shorteners — a shortener is never the actual source of anything.
//   - Known scraper mirrors that republish Stack Overflow/docs content
//     verbatim for ad revenue — citing them credits the scraper, not the source.
// Debatable domains (Quora/answers.com-tier Q&A, mediocre tutorial sites)
// are deliberately NOT here — ranking handles mediocre; this handles junk.
// Unknown domains are ALWAYS allowed: this list never grows by heuristic.
// ─────────────────────────────────────────────────────────────────────────────
import { domainOf } from './research.js';

// Exact domains, matched by suffix (blocks the domain and any subdomain).
const BLOCKED_DOMAINS = [
  // Social feeds — unreadable by a plain fetch (login/JS wall), never text evidence.
  'facebook.com', 'instagram.com', 'tiktok.com', 'twitter.com', 'x.com', 'threads.net',
  // URL shorteners — a redirect is not a source.
  'bit.ly', 't.co', 'tinyurl.com', 'goo.gl', 'ow.ly',
  // Known scraper mirrors — republish Stack Overflow answers verbatim for SEO/ads.
  'newbedev.com', 'stackoom.com', 'codegrepper.com',
];

// Pattern entries, for domains with many country-TLD variants.
const BLOCKED_PATTERNS = [
  /(^|\.)pinterest\.[a-z.]+$/, // pinterest.com, pinterest.co.uk, pinterest.de, ...
];

export function isLowQualityDomain(url) {
  const d = domainOf(url);
  if (!d) return false;
  for (const b of BLOCKED_DOMAINS) {
    if (d === b || d.endsWith('.' + b)) return true;
  }
  return BLOCKED_PATTERNS.some((re) => re.test(d));
}

// Filter a hit list ({ url, title, snippet }) down to non-junk. NEVER starves
// the pipeline: if filtering would leave fewer than 3 hits, the ORIGINAL list
// is returned unchanged with dropped: 0 — evidence-starved research is worse
// than one weak source (ranking demotes it, and the thin-evidence disclosure
// downstream already tells the user when evidence is weak).
export function filterLowQuality(hits) {
  const list = Array.isArray(hits) ? hits : [];
  const kept = list.filter((h) => !isLowQualityDomain(h?.url));
  if (kept.length < 3) return { kept: list, dropped: 0 };
  return { kept, dropped: list.length - kept.length };
}
