// ─────────────────────────────────────────────────────────────────────────────
// live/githubSource.js — GitHub as a research source (issues, discussions via
// issue search, repos). 2026-07-16: standalone, self-contained, NOT wired into
// live/research.js or live/deepResearch.js yet — a future integration pass
// will slot this into the evidence-gathering pipeline (see webSearch()'s
// {title, url, snippet} shape in live/research.js, which this module MATCHES
// on purpose so that future wiring is a drop-in, not a redesign).
//
// HONEST RATE-LIMIT TRADEOFF (keyless mode): GitHub's REST/Search API allows
// UNAUTHENTICATED use for all public data with NO key at all — but caps it at
// 60 requests/hour PER IP (search endpoints are further capped at 10/min
// regardless of auth). That is real and low: a handful of research calls in a
// session can burn through it, especially on a shared dev network/IP. This is
// not hidden — see the rateLimited flag below, which callers must check
// instead of silently getting an empty-but-indistinguishable-from-"no
// results" array. Setting a GITHUB_TOKEN env var (checked in .env — not
// required, and this module works fully without it) raises the ceiling to
// 5000/hour and 30/min for search, via one line: Authorization: Bearer
// <token>. No other code here changes when a token is added later — same
// functions, same return shape, just a higher ceiling. This mirrors the
// GITHUB_TOKEN pattern already used in live/github.js.
// ─────────────────────────────────────────────────────────────────────────────

import fetch from 'node-fetch';

// GitHub REJECTS unauthenticated API requests that have no User-Agent header
// at all (confirmed live — see scripts/githubsource-eval.mjs's raw-fetch
// no-UA test). Always send one, token or not.
const UA = 'sammy-v0-githubsource';

function githubHeaders() {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': UA };
  // One-line PAT lift: if GITHUB_TOKEN is set (and isn't an unfilled template
  // placeholder like "your_token_here"), authenticate for the 5000/hr limit.
  // Absent, everything below still works — just at the 60/hr keyless ceiling.
  const token = process.env.GITHUB_TOKEN;
  if (token && !token.startsWith('your_')) headers.Authorization = `Bearer ${token}`;
  return headers;
}

// Detect GitHub's rate-limit response honestly. GitHub signals exhaustion via
// HTTP 403 (classic) or 429 (secondary rate limit) with X-RateLimit-Remaining:
// 0, or a message body containing "rate limit". Treat any of these as
// rateLimited rather than guessing from status code alone.
function isRateLimited(res, bodyText) {
  if (res.status === 403 || res.status === 429) {
    const remaining = res.headers.get('x-ratelimit-remaining');
    if (remaining === '0') return true;
    if (/rate limit/i.test(bodyText || '')) return true;
    // A 403 with no rate-limit signal (e.g. blocked/abuse-detection) is still
    // safest to report as rate-limited-shaped — we genuinely got zero results
    // back for a reason unrelated to "no matches", and the caller needs to
    // know that, not silently see an empty array.
    if (res.status === 403) return true;
  }
  return false;
}

// Shared search runner for /search/issues and /search/repositories — same
// honest {results, rateLimited} wrapper, same never-throw discipline as this
// codebase's webSearch()/fetchReadable() (live/research.js).
async function runSearch(endpoint, qString, limit, mapItem) {
  const url = `https://api.github.com/search/${endpoint}?q=${encodeURIComponent(qString)}&per_page=${Math.max(1, Math.min(limit, 30))}`;
  try {
    const res = await fetch(url, { headers: githubHeaders(), signal: AbortSignal.timeout(9000) });
    const bodyText = await res.text();
    if (isRateLimited(res, bodyText)) return { results: [], rateLimited: true };
    if (!res.ok) return { results: [], rateLimited: false };
    let json;
    try { json = JSON.parse(bodyText); } catch { return { results: [], rateLimited: false }; }
    const items = Array.isArray(json.items) ? json.items : [];
    const results = items.slice(0, limit).map(mapItem);
    return { results, rateLimited: false };
  } catch {
    // Network blip, timeout, DNS failure, etc — never throw into the caller.
    return { results: [], rateLimited: false };
  }
}

// ── searchGithubIssues — GitHub issues AND discussions-as-issues search. ─────
// Note: GitHub's REST search/issues endpoint covers issues + pull requests;
// true "Discussions" live on a separate GraphQL-only API GitHub does not
// expose over REST search, so this covers issues/PRs, the REST-reachable
// slice of "issues, discussions, code" from the brief.
export async function searchGithubIssues(query, { repo, limit = 5 } = {}) {
  if (!query || !String(query).trim()) return { results: [], rateLimited: false };
  // Build the qualifier-laden query STRING first (repo:, in: stay as literal
  // GitHub search syntax), THEN URL-encode the whole thing in runSearch — never
  // encode the qualifiers themselves, or "repo:owner/name" becomes unparsable
  // to GitHub's search grammar.
  // is:issue is REQUIRED, not optional — discovered live (2026-07-16) while
  // building this module: GitHub's /search/issues endpoint now also indexes
  // Discussions, and AUTHENTICATED requests (i.e. once GITHUB_TOKEN is set)
  // are rejected with 422 "Query must include 'is:issue' or
  // 'is:pull-request'" if the qualifier is missing. Unauthenticated requests
  // happened to still work without it at test time, but that's an
  // inconsistency across auth states, not something to rely on — always send
  // it explicitly so behavior is identical keyless or with a token.
  let qString = `${query} in:title,body is:issue`;
  if (repo) qString += ` repo:${repo}`;
  return runSearch('issues', qString, limit, (item) => ({
    title: item.title,
    url: item.html_url,
    snippet: (item.body || '').slice(0, 300),
  }));
}

// ── searchGithubRepos — repository search. ────────────────────────────────────
export async function searchGithubRepos(query, { limit = 5 } = {}) {
  if (!query || !String(query).trim()) return { results: [], rateLimited: false };
  return runSearch('repositories', query, limit, (item) => ({
    title: item.full_name || item.name,
    url: item.html_url,
    snippet: (item.description || '').slice(0, 300),
  }));
}
