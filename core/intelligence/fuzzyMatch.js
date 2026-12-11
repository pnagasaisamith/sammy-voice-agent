// ─────────────────────────────────────────────────────────────────────────────
// core/intelligence/fuzzyMatch.js — FuzzyMatchEngine (per
// 17-LOCAL-INTELLIGENCE-ARCHITECTURE.md). Generalizes agent/actionEngine.js's
// fuzzyApp()/editDistance() (single-token, app/site-name-only, ≤2 edits,
// unambiguous-only) to ANY entity's alias set: multi-word names, word-order
// tolerance ("vs code" vs "code vs"), and the same "no confusing tie" safety
// discipline that made the original safe to run unconfirmed.
//
// Deliberately reuses the ORIGINAL bounded edit-distance algorithm rather than
// rewriting it — it's tuned and tested (world-guard-test.mjs, 33/33). This
// file only widens WHERE it's applied (single-token app names -> any
// candidate string) and adds multi-token / word-order handling on top.
// ─────────────────────────────────────────────────────────────────────────────

// Bounded Levenshtein — identical algorithm to agent/actionEngine.js's
// editDistance(); duplicated rather than imported because actionEngine.js is
// explicitly out of scope to edit/import-from this wave (see architecture
// doc's "do not touch actionEngine.js this wave" rule) — a later integration
// pass should make actionEngine.js's fuzzyApp() call THIS module instead of
// keeping two copies, once this subsystem is wired in.
function editDistance(a, b) {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 3) return 4; // early out: too different
  const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) {
    dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return dp[m][n];
}

function tokenize(s) {
  return String(s).toLowerCase().trim().split(/\s+/).filter(Boolean);
}

// Single-token distance, same bound as the original fuzzyApp (≤2 for a clean
// unambiguous typo). Widened slightly (length ≥3 not ≥4) since generalized
// candidates (file/folder names) skew shorter than app names on average.
function singleTokenDistance(query, candidate) {
  if (query.length < 3 || candidate.length < 3) return query === candidate ? 0 : 4;
  return editDistance(query, candidate);
}

// Multi-token candidates: order-independent — for each QUERY token, find the
// candidate token that best matches it (within tolerance), sum the distances.
// Handles "vs code" vs "code vs" and partial multi-word overlap.
//
// 2026-07-16: was previously driven by CANDIDATE tokens (every candidate
// token needed a query-token match or the whole thing scored 999) — which
// meant a real abbreviation like "vs" for "VS Code" could never match: "vs"
// pairs fine with candidate token "vs", but "code" has no query token left
// to pair with, so the old code hard-rejected the entire candidate. Verified
// live: "vs" -> "VS Code" never resolved. Driving the loop by QUERY tokens
// instead asks the right question — "does the candidate explain what the
// user typed?" — not the reverse. A shorter query matching PART of a longer
// candidate name (an abbreviation, or "chrome" -> "chrome beta") is now a
// normal, bounded-confidence case instead of an automatic disqualification;
// each candidate token the query DIDN'T reference still costs a small
// penalty so a genuinely wrong candidate doesn't score as well as a real
// abbreviation.
function multiTokenDistance(queryTokens, candidateTokens) {
  if (queryTokens.length === 0 || candidateTokens.length === 0) return 999;
  const used = new Set();
  let total = 0;
  for (const qt of queryTokens) {
    let best = 999, bestIdx = -1;
    candidateTokens.forEach((ct, i) => {
      if (used.has(i)) return;
      const d = singleTokenDistance(qt, ct);
      if (d < best) { best = d; bestIdx = i; }
    });
    if (bestIdx === -1 || best > 2) return 999; // a query word with no reasonable match at all — never guess
    used.add(bestIdx);
    total += best;
  }
  // Candidate tokens the query never referenced (abbreviation/partial-name
  // case) cost less than a genuine token mismatch — otherwise "vs" would
  // score identically to a candidate that's actually wrong.
  total += (candidateTokens.length - used.size) * 0.5;
  return total;
}

function distanceOf(query, candidate) {
  const q = String(query || '').toLowerCase().trim();
  const c = String(candidate || '').toLowerCase().trim();
  if (!q || !c) return 999;
  if (q === c) return 0;
  const qTokens = tokenize(q), cTokens = tokenize(c);
  if (qTokens.length <= 1 && cTokens.length <= 1) return singleTokenDistance(q, c);
  return multiTokenDistance(qTokens, cTokens);
}

// match(query, candidates, opts) -> { match, distance } | null
// candidates: string[]. Returns the single best, unambiguous match, or null
// if nothing is close enough or the top two are too close to call safely
// (same "never guess on a tie" discipline as the original fuzzyApp).
export function match(query, candidates, opts = {}) {
  const maxDistance = opts.maxDistance ?? 2;
  if (!query || !Array.isArray(candidates) || !candidates.length) return null;
  let best = null, bestD = Infinity, secondD = Infinity;
  for (const cand of candidates) {
    const d = distanceOf(query, cand);
    if (d < bestD) { secondD = bestD; bestD = d; best = cand; }
    else if (d < secondD) secondD = d;
  }
  if (best == null || bestD > maxDistance) return null;
  if (bestD === secondD) return null; // ambiguous tie — never guess
  return { match: best, distance: bestD };
}

// Convenience: rank ALL candidates within tolerance (for "did you mean one of
// these?" alternatives), not just the single best — used by EntityResolver
// when nothing is unambiguous enough to auto-resolve.
export function rank(query, candidates, opts = {}) {
  const maxDistance = opts.maxDistance ?? 2;
  const limit = opts.limit ?? 5;
  if (!query || !Array.isArray(candidates)) return [];
  return candidates
    .map((c) => ({ candidate: c, distance: distanceOf(query, c) }))
    .filter((r) => r.distance <= maxDistance)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, limit);
}
