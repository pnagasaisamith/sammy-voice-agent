// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/research.js — MULTI-SOURCE RESEARCH WITH DATE VALIDATION (§11/§18/§35).
//
// ── WHY THIS IS ONE TOOL AND NOT TEN MODEL STEPS ────────────────────────────
//
// Sammy can already search, open a result and read a page as separate tool
// calls, and the model will happily drive that loop. Measured, it costs ~10
// model round trips and 50-70 seconds to read three sources, and the model
// tends to wander — searching for reviews of the thing it was told to read.
//
// Reading N sources is not a reasoning problem. It is a fixed procedure:
// search → open each → extract → date → return. Doing it in code makes it one
// model call instead of ten, and — more importantly — makes the DATE CHECK
// unskippable. A model asked politely to check publication dates sometimes
// does. A function that always returns them cannot forget.
//
// ── WHAT COMES BACK ─────────────────────────────────────────────────────────
//
// Structured, per source: url, host, title, publication date, freshness verdict,
// and an extract. The model then does the part that IS a reasoning problem —
// comparing sources, spotting contradictions, deciding what to trust — with the
// staleness of every source already established as fact rather than vibe.
//
// This is also the shape Headroom compresses best (structured JSON tool result),
// so the cheaper path is also the more truthful one.
// ─────────────────────────────────────────────────────────────────────────────

import { search, navigate, readPage, ensureBrowserSilently } from './browser.js';
import { fetchMany, httpSearch } from './researchFast.js';
import { pageDates, assessSource, freshnessIntent, todayContext, currentYear } from './temporal.js';
import { rankCandidates, noteHost } from './learn/answerCache.js';

// Error/placeholder pages that a search engine still lists. Checked on the
// TITLE and on the body length: a real article has substance, an error page
// says one sentence. Both signals are needed — some 404s have long boilerplate
// nav, and some thin pages are legitimately short.
const DEAD_TITLE = /\b(page not found|404|not found|error|access denied|forbidden|are you a robot|just a moment|enable javascript|captcha)\b/i;

function deadPage(page) {
  const title = String(page?.pageName || page?.title || '');
  const text = String(page?.text || '');
  if (DEAD_TITLE.test(title)) return `dead page — title says "${title.slice(0, 60)}"`;
  if (text.replace(/\s+/g, ' ').trim().length < 400) return 'page had almost no readable content';
  return null;
}

/**
 * Research a question across several real sources.
 *
 * @param {string} question
 * @param {object} [opts]
 * @param {number} [opts.sources=3]   how many pages to actually open and read
 * @param {string} [opts.storageKey]  ensures Sammy's browser exists — SILENTLY,
 *        never forced to the foreground. Research is an informational step,
 *        not something the user asked to watch; see ensureBrowserSilently().
 * @param {AbortSignal} [opts.signal]
 */
export async function researchTopic(question, opts = {}) {
  const q = String(question || '').trim();
  if (!q) return { ok: false, error: 'empty_question' };

  // 12, not 5 — raised live, 2026-08-27, after "make it full deep research"
  // meant an actual comparison with real depth, and the previous ceiling
  // (further capped to 3 at the tool-call layer) made every research answer
  // read like three search-result snippets regardless of what was asked.
  const wanted = Math.max(1, Math.min(12, Number(opts.sources) || 3));
  const intent = freshnessIntent(q);
  const today = todayContext();

  // The browser is only started when something actually needs it (a browser-search fallback or a page that plain HTTP cannot read).
  // noBrowser (answer-only questions, agent/v3/answerIntent.js): plain HTTP only. Sammy Browser is never started or navigated;
  // a search HTTP cannot run fails honestly and a page HTTP cannot read is skipped. opts.browser / opts.fetchImpl are test seams.
  const noBrowser = Boolean(opts.noBrowser);
  const B = opts.browser || { search, navigate, readPage, ensureBrowserSilently, pageDates };
  const http = opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {};
  let browserReady = null;
  const needBrowser = () => (browserReady ||= B.ensureBrowserSilently(opts.storageKey).catch(() => {}));

  // For a question that demands current information, bias the SEARCH itself
  // toward current material rather than filtering stale results afterwards.
  // Cheaper, and it changes what the engine surfaces rather than what we throw
  // away — but the year is only added when it is genuinely wanted, because
  // pinning a year on a timeless question makes results worse, not better.
  const searchQuery = intent.needsFresh && !/\b(19|20)\d{2}\b/.test(q)
    ? `${q} ${currentYear()}`
    : q;

  // HTTP search first (~1 s); the browser is the fallback, not the default (5-13 s per results page).
  const tSearch = Date.now();
  let found = opts.fast === false && !noBrowser ? { ok: false } : await httpSearch(searchQuery, { signal: opts.signal, ...http });
  let searchVia = 'http';
  if (!found.ok && !noBrowser) { await needBrowser(); found = await B.search(searchQuery); searchVia = 'browser'; }
  const searchMs = Date.now() - tSearch;
  if (!found.ok) {
    return { ok: false, error: found.error || 'search_failed', question: q,
      explain: found.explain || 'I could not run the search.' };
  }

  // A single results page tops out around ten to twenty organic links. When
  // real depth is asked for, one more query (not the same words rephrased —
  // a genuinely different angle) surfaces links the first page never showed,
  // deduped by host+path so the same article under two URLs doesn't count
  // twice. This is still one extra page load, not an unbounded crawl.
  const seenKey = (u) => { try { const x = new URL(u); return x.hostname.replace(/^www\./, '') + x.pathname.replace(/\/+$/, ''); } catch { return u; } };
  const byKey = new Map();
  for (const r of (found.results || [])) byKey.set(seenKey(r.url), r);

  // The extra search costs a whole page load; only pay it when the first page cannot even cover the sources asked for.
  if (byKey.size < wanted + 1) {
    const broaden = intent.needsFresh ? `${q} details` : `${q} review OR specifications OR comparison`;
    let more = searchVia === 'http' ? await httpSearch(broaden, { signal: opts.signal, ...http }) : { ok: false };
    if (!more?.ok && !noBrowser) { await needBrowser(); more = await B.search(broaden).catch(() => null); }
    if (more?.ok) for (const r of (more.results || [])) if (!byKey.has(seenKey(r.url))) byKey.set(seenKey(r.url), r);
  }

  const allCandidates = [...byKey.values()];
  const ranked = opts.rank ?? !(opts.fetchImpl || opts.browser);   // test seams keep the engine order and learn nothing
  // Read likely-readable hosts first: learned per-host reputation (agent/v3/learn/answerCache.js), engine order as tie-break.
  const candidates = (!ranked ? allCandidates : rankCandidates(allCandidates)).slice(0, wanted + 6);
  const sources = [];
  const skipped = [];

  // Judge one fetched page and keep it as a source, or record why not. Shared by the fast and browser paths.
  const consider = (c, url, page, dates) => {
    // A DEAD PAGE IS NOT A SOURCE. Observed live: techpropoint.com returned
    // "Page not found" and was accepted as a CURRENT source purely because its
    // URL carried "2026" — a 404 masquerading as fresh evidence. Freshness is
    // meaningless on a page with no content, so this check comes first.
    const dead = deadPage(page);
    if (dead) { skipped.push({ url: c.url, host: c.host, title: c.title, why: dead }); return; }

    const freshness = assessSource(dates, intent);

    // A stale source is REPORTED, not silently dropped — the user asked what is
    // current, and "the top results are all from 2024" is a real finding about
    // the world, not noise to hide. But it does not consume a source slot when
    // fresher material is still available.
    if (!freshness.acceptable && candidates.indexOf(c) < candidates.length - 1) {
      skipped.push({ url: c.url, host: c.host, title: c.title,
        why: `too old for this question — ${freshness.label}`, freshness: freshness.verdict });
      return;
    }

    sources.push({
      rank: sources.length + 1,
      url: url || c.url,
      host: c.host,
      title: page?.pageName || c.title,
      publishedDate: freshness.bestDate,
      freshness: freshness.verdict,
      freshnessBasis: freshness.basis,
      freshnessNote: freshness.label,
      visibleDateText: (dates.visible || []).slice(0, 2),
      extract: String(page?.text || '').slice(0, 2000),
    });
  };

  // SPEED PATH: read the top candidates with plain parallel HTTP (a few seconds in total) instead of loading each one
  // in the browser one after another (~10-20 s each). Anything that fails there (JS-only page, bot block, timeout)
  // is retried in the browser below, so coverage is never lower than before.
  const tFast = Date.now();
  const fast = opts.fast === false && !noBrowser ? [] : await fetchMany(candidates.slice(0, wanted + 3).map((c) => c.url), { limit: 6, signal: opts.signal, ...http });
  const viaBrowser = [];
  for (let i = 0; i < fast.length; i++) {
    const c = candidates[i]; const f = fast[i];
    if (ranked && c?.url) noteHost(c.url, Boolean(f?.ok && !deadPage(f)));   // learn which sites are readable
    if (sources.length >= wanted) break;
    if (f?.ok && !deadPage(f)) consider(c, f.url, f, f.dates);
    else viaBrowser.push(c);
  }
  const fastMs = Date.now() - tFast;

  for (const c of [...viaBrowser, ...candidates.slice(fast.length)]) {
    if (sources.length >= wanted) break;
    if (opts.signal?.aborted) break;
    if (noBrowser) { if (viaBrowser.includes(c)) skipped.push({ url: c.url, host: c.host, title: c.title, why: 'could not be read over plain HTTP (browser not used for a quick answer)' }); continue; }
    await needBrowser();
    const nav = await B.navigate(c.url, { settleMs: 900 }).catch((e) => ({ ok: false, error: String(e?.message || e) }));
    if (!nav?.ok) { skipped.push({ url: c.url, why: 'could not open: ' + (nav?.error || 'unknown') }); continue; }
    const [dates, page] = await Promise.all([B.pageDates(), B.readPage({ maxText: 2500, maxLinks: 0 })]);
    consider(c, nav.url, page, dates);
  }

  // Recent dated headlines (Google News RSS via httpSearch) as ONE source: real outlets and real dates, honestly labelled as
  // headlines rather than read articles. Counts as current only when the newest headline is from the last 60 days.
  const heads = (found.headlines || []).slice(0, 10);
  if (heads.length && sources.length < wanted + 1) {
    const newest = heads.map((h) => h.date).filter(Boolean).sort().pop() || null;
    const ageDays = newest ? (Date.now() - Date.parse(newest)) / 864e5 : Infinity;
    sources.push({
      rank: sources.length + 1, url: `https://news.google.com/search?q=${encodeURIComponent(q)}`, host: 'news.google.com',
      title: `Recent news headlines for "${q}" (headlines only, articles not opened)`, publishedDate: newest,
      freshness: ageDays <= 60 ? 'current' : 'stale', freshnessBasis: 'headline dates', freshnessNote: newest ? `newest headline ${newest.slice(0, 10)}` : 'no dates',
      visibleDateText: [], extract: heads.map((h) => `- ${h.date ? h.date.slice(0, 10) : 'undated'} | ${h.outlet || 'unknown outlet'} | ${h.title}`).join('\n'),
    });
  }

  const current = sources.filter((s) => s.freshness === 'current').length;
  const undated = sources.filter((s) => s.freshness === 'undated').length;

  return {
    ok: true,
    question: q,
    searchedFor: searchQuery,
    today: today.iso,
    freshnessRequirement: intent.needsFresh
      ? `${intent.level} — ${intent.why}` : 'none — recency does not matter here',
    sourcesRead: sources.length,
    timing: { searchMs, searchVia, fastMs, browserFallbacks: viaBrowser.length },
    sourcesCurrent: current,
    sourcesUndated: undated,
    // The honest headline. If a question demanded current information and
    // nothing current was found, that IS the answer, and the model is told so
    // in a form it cannot mistake for success.
    coverageWarning: intent.needsFresh && current === 0
      ? `Today is ${today.iso} and NONE of the sources I could open carries a confirmed current date. `
        + 'Do not present these as current — state the dates they actually carry, and say the information may be out of date.'
      : null,
    sources,
    skipped: skipped.slice(0, 6),
    // Every distinct link the search(es) actually turned up, read or not —
    // "collect 90-100 resources... when user needs to see them he clicks and
    // sees all sources Sammy was involved in" (2026-08-27). sourcesRead ones
    // were opened and are backing the answer; the rest are real, found links
    // that were not opened (time/relevance), offered for further reading —
    // never claimed as read. List ALL of these as links in the final answer.
    totalFound: allCandidates.length,
    allFound: allCandidates.map((c) => ({
      url: c.url, host: c.host, title: c.title,
      read: sources.some((s) => s.url === c.url),
    })),
  };
}
