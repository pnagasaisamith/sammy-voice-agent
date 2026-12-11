// Speed path for research_topic: read result pages with plain parallel HTTP instead of loading each one,
// one after another, in the browser. Pages that need JavaScript, block bots or time out simply come back
// not-ok and the caller falls back to the browser for those. No success-shaped fallbacks: a failed fetch is reported as failed.

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const MAX_BYTES = 1_500_000;

const ENT = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ', '&apos;': "'" };

export function htmlToText(html) {
  return String(html || '')
    .replace(/<(script|style|noscript|svg|template|iframe)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(amp|lt|gt|quot|#39|nbsp|apos);/g, (m) => ENT[m] || ' ')
    .replace(/&#(\d+);/g, (_, n) => { const c = Number(n); return c === 183 ? '-' : (c > 31 && c < 0x10ffff ? String.fromCodePoint(c) : ' '); })
    .replace(/[ \t\r\f\v]+/g, ' ').replace(/\s*\n\s*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Same shape pageDates() returns in the browser: { published, modified, source, titleYear, visible }. */
export function datesFromHtml(html) {
  const h = String(html || '');
  const meta = (names) => {
    for (const n of names) {
      const a = h.match(new RegExp(`<meta[^>]+(?:property|name|itemprop)=["']${n}["'][^>]*content=["']([^"']+)["']`, 'i'))
        || h.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name|itemprop)=["']${n}["']`, 'i'));
      if (a) return a[1];
    }
    return null;
  };
  let published = meta(['article:published_time', 'datePublished', 'og:published_time', 'date', 'pubdate']);
  let modified = meta(['article:modified_time', 'dateModified', 'og:updated_time', 'last-modified']);
  let source = published || modified ? 'meta tags' : null;
  if (!published) { const m = h.match(/"datePublished"\s*:\s*"([^"]+)"/); if (m) { published = m[1]; source = 'json-ld'; } }
  if (!modified) { const m = h.match(/"dateModified"\s*:\s*"([^"]+)"/); if (m) { modified = m[1]; source = source || 'json-ld'; } }
  if (!published && !modified) { const m = h.match(/<time[^>]+datetime=["']([^"']+)["']/i); if (m) { published = m[1]; source = 'time tag'; } }
  const title = (h.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').trim();
  const ty = title.match(/\b(20[12]\d)\b/);
  return { published, modified, source, titleYear: ty ? Number(ty[1]) : null, visible: [] };
}

// A Wikipedia article read as HTML is mostly navigation ("Jump to content Main menu ..."). The extracts API returns the
// article's plain text, so the 2,000-character extract a source carries is actual content.
const WIKI_PAGE = /^https?:\/\/([a-z]{2,3})\.wikipedia\.org\/wiki\/([^?#]+)/i;
// Wikimedia rate-limits anonymous bursts with 429 + Retry-After (seconds). Wait once (at most 4 s) and retry, politely.
async function wikiFetch(url, fetchImpl, signal) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchImpl(url, { headers: { 'User-Agent': WIKI_UA, 'Api-User-Agent': WIKI_UA }, signal });
    if (res.status !== 429 || attempt) return res;
    const wait = Math.min(4, Number(res.headers?.get?.('retry-after')) || 2);
    await new Promise((r) => setTimeout(r, wait * 1000));
  }
}
async function fetchWiki(url, m, { timeoutMs, fetchImpl, signal }) {
  try {
    const sigs = [AbortSignal.timeout(timeoutMs)]; if (signal) sigs.push(signal);
    const title = decodeURIComponent(m[2]);
    const api = `https://${m[1]}.wikipedia.org/w/api.php?action=query&prop=extracts|info&explaintext=1&exchars=4000&redirects=1&format=json&titles=${encodeURIComponent(title)}`;
    const res = await wikiFetch(api, fetchImpl, AbortSignal.any(sigs));
    if (!res.ok) return { ok: false, error: `http ${res.status}` };
    const page = Object.values(JSON.parse(await res.text())?.query?.pages || {})[0];
    if (!page?.extract) return { ok: false, error: 'no article text' };
    return { ok: true, url, pageName: `${page.title} - Wikipedia`, text: page.extract, dates: { published: null, modified: page.touched || null, source: page.touched ? 'wikipedia last edit' : null, titleYear: null, visible: [] } };
  } catch (e) { return { ok: false, error: String(e?.message || e) }; }
}

/** Fetch one page. Never throws: { ok:false, error } on any failure. */
export async function fetchPage(url, { timeoutMs = 7000, fetchImpl = fetch, signal } = {}) {
  const wm = String(url || '').match(WIKI_PAGE);
  if (wm && fetchImpl === fetch) return fetchWiki(url, wm, { timeoutMs, fetchImpl, signal });
  try {
    const sigs = [AbortSignal.timeout(timeoutMs)]; if (signal) sigs.push(signal);
    const res = await fetchImpl(url, { headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' }, redirect: 'follow', signal: AbortSignal.any(sigs) });
    if (!res.ok) return { ok: false, error: `http ${res.status}` };
    const type = String(res.headers.get('content-type') || '');
    if (type && !/html|xml|text/i.test(type)) return { ok: false, error: `not a web page (${type.slice(0, 40)})` };
    const html = (await res.text()).slice(0, MAX_BYTES);
    const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/\s+/g, ' ').trim();
    return { ok: true, url: res.url || url, pageName: htmlToText(title).slice(0, 160), text: htmlToText(html), dates: datesFromHtml(html) };
  } catch (e) { return { ok: false, error: String(e?.name === 'TimeoutError' ? 'timeout' : e?.message || e) }; }
}

/** Fetch many in parallel, at most `limit` at once. Results keep input order. */
export async function fetchMany(urls, { limit = 5, ...opts } = {}) {
  const out = new Array(urls.length);
  let next = 0;
  const worker = async () => { while (next < urls.length) { const i = next++; out[i] = await fetchPage(urls[i], opts); } };
  await Promise.all(Array.from({ length: Math.min(limit, urls.length) }, worker));
  return out;
}

// ── HTTP SEARCH ──────────────────────────────────────────────────────────────
// Loading a results page in the browser cost 5-13 s per search (navigate + confirm + settle + read). Bing's plain HTML
// answers a normal HTTP GET in about a second and carries the destination of every result inside its /ck/a? redirect
// (`u=a1<base64url of the real URL>`), so we can decode it without following anything. DuckDuckGo answers bots with a
// 202 challenge, so it is not used here. Returns { ok:false } on any problem so the caller falls back to the browser.
export function decodeBingUrl(href) {
  try {
    const u = new URL(String(href).replace(/&amp;/g, '&'));
    if (!/bing\.com$/i.test(u.hostname) || !u.pathname.startsWith('/ck/')) return u.toString();
    const p = u.searchParams.get('u');
    if (!p || !/^a1/.test(p)) return null;
    const out = Buffer.from(p.slice(2).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    return /^https?:\/\//i.test(out) ? out : null;
  } catch { return null; }
}

/** Pure: pull organic results out of a Bing results page. */
export function parseBingResults(html) {
  const out = [];
  const seen = new Set();
  for (const block of String(html || '').split(/<li class="b_algo"/i).slice(1)) {
    const a = block.match(/<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
    if (!a) continue;
    const url = decodeBingUrl(a[1]);
    if (!url || seen.has(url)) continue;
    let host = ''; try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { continue; }
    seen.add(url);
    const title = htmlToText(a[2]).replace(/\s+/g, ' ').slice(0, 160);
    const snip = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    out.push({ rank: out.length + 1, title, url, host, snippet: snip ? htmlToText(snip[1]).slice(0, 240) : '' });
  }
  return out;
}

async function bingSearch(q, { timeoutMs, fetchImpl, signal }) {
  try {
    const sigs = [AbortSignal.timeout(timeoutMs)]; if (signal) sigs.push(signal);
    const res = await fetchImpl(`https://www.bing.com/search?q=${encodeURIComponent(q)}&setlang=en&cc=IN`, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-IN,en;q=0.9' }, signal: AbortSignal.any(sigs) });
    if (!res.ok) return { ok: false, error: `http ${res.status}` };
    const results = parseBingResults(await res.text());
    return results.length ? { ok: true, results } : { ok: false, error: 'no results parsed' };
  } catch (e) { return { ok: false, error: String(e?.name === 'TimeoutError' ? 'timeout' : e?.message || e) }; }
}

// Wikipedia's own search API: reliable, free, and the pages read cleanly over HTTP. Wikimedia asks API clients to identify
// themselves with a descriptive User-Agent (a generic browser UA gets 429); this one names the app only, nothing personal.
const WIKI_UA = 'SammyDesktopAssistant/1.0 (local personal assistant)';
export function parseWikiSearch(json, lang = 'en') {
  const list = json?.query?.search || [];
  return list.map((s, i) => ({ rank: i + 1, title: s.title, url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(s.title.replace(/ /g, '_'))}`,
    host: `${lang}.wikipedia.org`, snippet: htmlToText(String(s.snippet || '')).slice(0, 240), source: 'wikipedia' }));
}
async function wikiSearch(q, { timeoutMs, fetchImpl, signal }) {
  try {
    const sigs = [AbortSignal.timeout(timeoutMs)]; if (signal) sigs.push(signal);
    const res = await wikiFetch(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&format=json&srlimit=4&utf8=1`, fetchImpl, AbortSignal.any(sigs));
    if (!res.ok) return { ok: false, error: `http ${res.status}` };
    const results = parseWikiSearch(JSON.parse(await res.text()));
    return results.length ? { ok: true, results } : { ok: false, error: 'no results' };
  } catch (e) { return { ok: false, error: String(e?.message || e) }; }
}

// Google News RSS: recent, dated headlines from real outlets, ~1 s. Its article links are opaque redirects that cannot be read
// over plain HTTP, so headlines are returned as one dated digest (outlet + date + title), never as fake "pages".
export function parseNewsRss(xml) {
  const un = (s) => htmlToText(String(s || '').replace(/<!\[CDATA\[|\]\]>/g, ''));
  return [...String(xml || '').matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => {
    const it = m[1];
    const title = un(it.match(/<title>([\s\S]*?)<\/title>/)?.[1]);
    const outlet = un(it.match(/<source[^>]*>([\s\S]*?)<\/source>/)?.[1]);
    const date = it.match(/<pubDate>([\s\S]*?)<\/pubDate>/)?.[1] || null;
    return { title, outlet, date: date ? new Date(date).toISOString() : null };
  }).filter((h) => h.title);
}
async function newsSearch(q, { timeoutMs, fetchImpl, signal }) {
  try {
    const sigs = [AbortSignal.timeout(timeoutMs)]; if (signal) sigs.push(signal);
    const res = await fetchImpl(`https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-IN&gl=IN&ceid=IN:en`, { headers: { 'User-Agent': UA }, signal: AbortSignal.any(sigs) });
    if (!res.ok) return { ok: false, error: `http ${res.status}` };
    const headlines = parseNewsRss(await res.text()).slice(0, 12);
    return headlines.length ? { ok: true, headlines } : { ok: false, error: 'no headlines' };
  } catch (e) { return { ok: false, error: String(e?.message || e) }; }
}

// Relevance: share of the query's meaningful words found in a result's title/snippet/url. Found live: Bing's plain-HTTP
// results for "latest iphone model 2026" were Indian news homepages and for "chola dynasty capital" a wildlife resort; a result
// that shares no meaningful word with the question is dropped, whatever engine returned it.
const STOP = new Set('the a an of in on at to for and or is are was were be what which who whom whose when where why how do does did can could should would will with about from by me my i you your it its this that these those latest best top today now current price under over near cheap cheapest good kya hai ka ki ke'.split(' '));
export const queryTerms = (q) => [...new Set(String(q || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w) && !/^(19|20)\d\d$/.test(w)))];
export function relevance(terms, r) {
  if (!terms.length) return 1;
  const hay = `${r.title || ''} ${r.snippet || ''} ${r.url || ''}`.toLowerCase();
  return terms.filter((t) => hay.includes(t.length > 4 ? t.slice(0, -1) : t)).length / terms.length;
}

/**
 * Silent web search over plain HTTP: Wikipedia + Google News + Bing in parallel, merged, irrelevant results dropped, the rest
 * ranked by relevance (engine order breaks ties). { ok, results, headlines? }. ok:false only when nothing relevant came back.
 */
export async function httpSearch(query, { timeoutMs = 8000, fetchImpl = fetch, signal } = {}) {
  const q = String(query || '').trim();
  if (!q) return { ok: false, error: 'empty_query' };
  const o = { timeoutMs, fetchImpl, signal };
  const [bing, wiki, news] = await Promise.all([bingSearch(q, o), wikiSearch(q, o), newsSearch(q, o)]);
  const terms = queryTerms(q);
  const seen = new Set(); const merged = [];
  // Wikipedia first among equals: its pages are readable and stable; then Bing's survivors.
  for (const [src, r] of [['wikipedia', wiki], ['bing', bing]]) {
    for (const x of (r.ok ? r.results : [])) {
      if (seen.has(x.url)) continue;
      const rel = relevance(terms, x);
      // Wikipedia's own ranking is trustworthy, so one shared word is enough; Bing's plain-HTTP results are not, so they must match.
      if (rel < (src === 'wikipedia' ? 0.34 : terms.length <= 2 ? 1 : 0.5)) continue;
      seen.add(x.url); merged.push({ ...x, source: src, relevance: +rel.toFixed(2) });
    }
  }
  merged.sort((a, b) => b.relevance - a.relevance);   // stable: equal relevance keeps wikipedia-then-bing order
  const headlines = news.ok ? news.headlines.filter((h) => relevance(terms, h) >= 0.34) : [];
  if (!merged.length && !headlines.length) {
    return { ok: false, error: `no relevant results (bing: ${bing.ok ? 'off-topic' : bing.error}; wikipedia: ${wiki.ok ? 'off-topic' : wiki.error}; news: ${news.ok ? 'off-topic' : news.error})` };
  }
  return { ok: true, query: q, engine: 'http:wikipedia+news+bing', resultCount: merged.length, results: merged.map((r, i) => ({ ...r, rank: i + 1 })), headlines };
}
