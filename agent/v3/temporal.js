// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/temporal.js — TIME AWARENESS AND SOURCE FRESHNESS (directive §18/§35).
//
// ── THE FAILURE THIS EXISTS FOR ─────────────────────────────────────────────
//
// The founder observed Sammy answer "best laptops under ₹1 lakh right now" from
// a 2024 article, in 2026, and present it as current. That is not a small
// inaccuracy: it is Sammy asserting something it has no evidence for, which is
// the one thing this product must never do.
//
// Two separate mechanisms produced it, and both are fixed:
//
//   1. STALE DOM — Sammy could read the page it was NAVIGATING AWAY FROM.
//      Reproduced live: search('best laptops under 1 lakh') returned ten NPTEL
//      course results. Fixed in browser.js (navigateConfirmed).
//   2. NO TIME MODEL — nothing anywhere asked "how old is this source, and does
//      this question even care?" That is this file.
//
// ── WHAT IT DOES ────────────────────────────────────────────────────────────
//
//   freshnessIntent(goal)   does this question demand current information?
//   pageDates()             when was the page in the browser published/updated?
//   assessSource(...)       how old is it, and is that acceptable HERE?
//
// ── WHAT IT DELIBERATELY DOES NOT DO ────────────────────────────────────────
//
// It does not guess. A page with no discoverable date returns `unknown`, and
// `unknown` is never quietly upgraded to `current`. For a question that demands
// freshness, an undated source is reported as undated — the user can then judge
// it, which is the honest outcome. Silently treating undated as fresh would
// recreate the exact bug this file exists to prevent.
// ─────────────────────────────────────────────────────────────────────────────

import { cdpEvaluate } from '../computer/cdpAutomation.js';

/** Sammy's own clock. One place, so tests can reason about it. */
export function now() { return new Date(); }
export function currentYear() { return now().getFullYear(); }

/**
 * Human-readable "today", for the system prompt. A model with no date in
 * context will happily assume its training cutoff is the present — which is
 * itself a way to produce stale answers confidently.
 */
export function todayContext() {
  const d = now();
  return {
    iso: d.toISOString().slice(0, 10),
    year: d.getFullYear(),
    human: d.toLocaleDateString('en-IN', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }),
    // The local clock, 24-hour. Without it "remind me in 2 minutes" cannot be computed and the model asks "what time is it?" or guesses.
    time: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`,
  };
}

// ── Does this question demand current information? ──────────────────────────
//
// Deliberately a small deterministic classifier rather than a model call: it
// runs on every mission, the signal is lexical, and spending a round trip to
// decide whether to spend round trips is the wrong trade.
const FRESH_NOW = /\b(right now|currently|today|as of now|at the moment|this (week|month)|latest|newest|current|up[- ]?to[- ]?date|recent(ly)?|nowadays|these days|in \d{4})\b/i;
const TIMELESS = /\b(history of|what is|who was|definition|explain|how does .* work|theory|concept|proof|formula)\b/i;

// A market question is a PRODUCT noun plus a shopping/ranking verb. Split into
// two checks on purpose: the single-regex version was `best .*(laptop|phone)\b`,
// which silently failed on the PLURAL — "best laptops" did not match because
// \b cannot sit between "laptop" and "s". The founder's own example query was
// the one that slipped through.
const PRODUCT = /\b(laptops?|notebooks?|phones?|smartphones?|gpus?|graphics cards?|tvs?|televisions?|cameras?|headphones?|earbuds?|monitors?|tablets?|smartwatch(es)?|processors?|cpus?)\b/i;
const SHOPPING = /\b(price[sd]?|pricing|cost|buy|buying|purchase|deal|offer|discount|in stock|available|launch(ed|es)?|release[sd]?|best|top|cheapest|recommend(ed|ation)?|worth|under|budget)\b/i;
const PRICE_ONLY = /\b(price[sd]?|pricing|cost|deal|discount|in stock)\b/i;

function isMarketQuestion(g) {
  return (PRODUCT.test(g) && SHOPPING.test(g)) || PRICE_ONLY.test(g);
}

/**
 * @returns {{needsFresh:boolean, level:'strict'|'preferred'|'none', maxAgeDays:number|null, why:string}}
 */
export function freshnessIntent(goal) {
  const g = String(goal || '');
  if (TIMELESS.test(g) && !FRESH_NOW.test(g)) {
    return { needsFresh: false, level: 'none', maxAgeDays: null, why: 'timeless question' };
  }
  if (FRESH_NOW.test(g)) {
    // "right now" about a market is the strictest case there is.
    const strict = isMarketQuestion(g);
    return {
      needsFresh: true,
      level: strict ? 'strict' : 'preferred',
      maxAgeDays: strict ? 365 : 730,
      why: strict ? 'explicitly current + market/price question' : 'explicitly asks for current information',
    };
  }
  if (isMarketQuestion(g)) {
    return { needsFresh: true, level: 'preferred', maxAgeDays: 548, why: 'product/price question — recency matters' };
  }
  return { needsFresh: false, level: 'none', maxAgeDays: null, why: 'no recency signal' };
}

// ── Reading a page's date ───────────────────────────────────────────────────
//
// Ordered by trustworthiness. Structured metadata first (a publisher stating
// its own date), visible text last (a date that merely appears somewhere).
const PAGE_DATES_FN = `() => {
  const out = { published: null, modified: null, source: null, titleYear: null, visible: [] };
  const pick = (v) => (typeof v === 'string' && v.trim()) ? v.trim() : null;

  // 1. JSON-LD — the most explicit statement a publisher makes.
  try {
    for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
      let data; try { data = JSON.parse(s.textContent); } catch { continue; }
      const nodes = Array.isArray(data) ? data : (data['@graph'] || [data]);
      for (const n of nodes) {
        if (!n || typeof n !== 'object') continue;
        if (!out.published && pick(n.datePublished)) { out.published = pick(n.datePublished); out.source = 'json-ld'; }
        if (!out.modified && pick(n.dateModified)) { out.modified = pick(n.dateModified); out.source = out.source || 'json-ld'; }
      }
    }
  } catch {}

  // 2. Open Graph / article meta.
  const meta = (sel, attr) => { const el = document.querySelector(sel); return el ? pick(el.getAttribute(attr || 'content')) : null; };
  if (!out.published) {
    const m = meta('meta[property="article:published_time"]') || meta('meta[name="pubdate"]')
           || meta('meta[name="publish-date"]') || meta('meta[name="date"]') || meta('meta[itemprop="datePublished"]');
    if (m) { out.published = m; out.source = out.source || 'meta'; }
  }
  if (!out.modified) {
    const m = meta('meta[property="article:modified_time"]') || meta('meta[name="lastmod"]') || meta('meta[itemprop="dateModified"]');
    if (m) { out.modified = m; out.source = out.source || 'meta'; }
  }

  // 3. <time datetime="...">
  if (!out.published) {
    const t = document.querySelector('time[datetime]');
    if (t) { out.published = pick(t.getAttribute('datetime')); out.source = out.source || 'time-tag'; }
  }

  // 4. A year in the title is weak but real evidence — "Best Laptops (2024)".
  const title = (document.title || '') + ' ' + location.pathname;
  const ym = title.match(/\\b(19|20)\\d{2}\\b/g);
  if (ym && ym.length) out.titleYear = ym.map(Number).sort((a,b)=>b-a)[0];

  // 5. Visible "Updated on ..." style text near the top of the document.
  try {
    const txt = (document.body ? document.body.innerText : '').slice(0, 4000);
    const re = /(updated|published|posted|last modified)[^\\n]{0,30}?((19|20)\\d{2}-\\d{2}-\\d{2}|\\d{1,2} [A-Za-z]{3,9},? (19|20)\\d{2}|[A-Za-z]{3,9} \\d{1,2},? (19|20)\\d{2})/gi;
    let m; let n = 0;
    while ((m = re.exec(txt)) && n < 4) { out.visible.push(m[0].replace(/\\s+/g,' ').trim()); n++; }
  } catch {}

  return out;
}`;

/** Read whatever date evidence the CURRENT page carries. Never throws. */
export async function pageDates() {
  try { return await cdpEvaluate(PAGE_DATES_FN); }
  catch { return { published: null, modified: null, source: null, titleYear: null, visible: [] }; }
}

function parseDate(s) {
  if (!s) return null;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return null;
  // A date in the future, or absurdly old for a web page, is bad data.
  const y = d.getFullYear();
  if (y < 1995 || d.getTime() > Date.now() + 86_400_000) return null;
  return d;
}

/**
 * Judge one source against what the question actually needs.
 *
 * @returns {{verdict:'current'|'aging'|'stale'|'undated', ageDays:number|null,
 *            bestDate:string|null, basis:string, label:string, acceptable:boolean}}
 */
export function assessSource(dates, intent = { needsFresh: false, maxAgeDays: null }) {
  const pub = parseDate(dates?.modified) || parseDate(dates?.published);
  const nowMs = now().getTime();

  if (pub) {
    const ageDays = Math.floor((nowMs - pub.getTime()) / 86_400_000);
    const max = intent.maxAgeDays;
    let verdict = 'current';
    if (max && ageDays > max) verdict = 'stale';
    else if (ageDays > 540) verdict = 'aging';
    const iso = pub.toISOString().slice(0, 10);
    return {
      verdict, ageDays, bestDate: iso,
      basis: dates.source || 'page metadata',
      label: verdict === 'stale'
        ? `published ${iso} — ${Math.floor(ageDays / 365)}y old, likely out of date`
        : `published ${iso}`,
      acceptable: verdict !== 'stale',
    };
  }

  // No real date. A year in the title is weaker evidence but still evidence,
  // and it is exactly what "Best Laptops 2024" gives us.
  const ty = Number(dates?.titleYear) || null;
  if (ty) {
    const yearsOld = currentYear() - ty;
    const stale = intent.needsFresh && yearsOld >= 1;
    return {
      verdict: stale ? 'stale' : (yearsOld >= 2 ? 'aging' : 'current'),
      ageDays: yearsOld * 365,
      bestDate: String(ty),
      basis: 'year in title/URL',
      label: `dated ${ty} in its title${stale ? ` — ${yearsOld} year(s) behind ${currentYear()}` : ''}`,
      acceptable: !stale,
    };
  }

  return {
    verdict: 'undated', ageDays: null, bestDate: null, basis: 'no date found',
    // Undated is NOT current. For a question that needs freshness we say so
    // plainly rather than letting silence read as recency.
    label: 'no publication date found on the page',
    acceptable: !intent.needsFresh,
  };
}

/** A one-line note the model can put in front of the user, in plain language. */
export function freshnessNote(assessment, intent) {
  if (!intent?.needsFresh) return null;
  switch (assessment.verdict) {
    case 'stale':   return `This source is out of date (${assessment.label}). Today is ${todayContext().iso}.`;
    case 'aging':   return `This source is getting old (${assessment.label}).`;
    case 'undated': return 'This source carries no publication date, so I cannot confirm it is current.';
    default:        return null;
  }
}
