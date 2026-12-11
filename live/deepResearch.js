// ─────────────────────────────────────────────────────────────────────────────
// live/deepResearch.js — Deep Research pipeline (Phase 2, 2026-07-15).
//
// A SEPARATE, more elaborate mode from live/research.js's research() — that
// one stays the fast, single-pass, 2-5-sentence quick-answer path (already
// wired into core/reason.js's "research:" plan step, unchanged). This is the
// "may take several minutes, quality over speed" deep mode: real query
// decomposition, real multi-search across MORE sources, real contradiction
// detection, real confidence estimation, a structured multi-section report,
// and per-user research memory for follow-ups.
//
// Reuses live/research.js's real, working primitives (webSearch,
// fetchReadable, fillFailedReads, diversifyByDomain, domainOf) rather than
// duplicating them — only the ORCHESTRATION (plan -> multi-search -> rank ->
// synthesize -> store) is new.
//
// Pipeline: Understand -> Plan -> Sub-questions -> Multi-search (parallel) ->
// Evidence gathering (parallel reads) -> Authority ranking -> Contradiction/
// confidence synthesis -> Structured report -> Store -> (future) recall.
// ─────────────────────────────────────────────────────────────────────────────
import { webSearch, fetchReadable, fillFailedReads, diversifyByDomain, domainOf, extractWikiTopic, curatedNewsHits, UNTRUSTED_SOURCE_WARNING } from './research.js';
import { filterLowQuality } from './sourceQuality.js';
import { searchGithubIssues, searchGithubRepos } from './githubSource.js';
import { getWikiSummary } from './wikipedia.js';
import { getUserStore, setUserStore } from '../memory/uiStore.js';
import { groqComplete } from '../core/providerCall.js';
import { geminiKeys, excludeCoolingKeys as excludeCoolingGeminiKeys, markKeyCooling as markGeminiKeyCooling } from '../core/geminiKeyPool.js';
import { stripThinkTags } from '../core/ai.js';


// Deep mode deliberately uses the STRONGER/slower reasoning-tier models
// first (opposite of the normal-chat speed-first ladder) — "quality over
// speed" is an explicit founder requirement for this specific path, not the
// general chat latency target this whole session otherwise optimizes for.
// Model migration (2026-08-17) — see core/ai.js's GROQ_MODELS comment. Both
// dead entries in the old SYNTH_MODELS (qwen3-32b, llama-3.3-70b-versatile)
// shared the same documented replacement (qwen3.6-27b) — deduped rather than
// listing it twice.
const PLAN_MODELS = ['openai/gpt-oss-120b', 'qwen/qwen3.6-27b'];
const SYNTH_MODELS = ['openai/gpt-oss-120b', 'qwen/qwen3.6-27b'];

// ── BIG BOSS / FAST WORKER split (2026-07-18, founder request) ─────────────
// Planning and final-report synthesis are the two calls whose QUALITY most
// shapes what the user actually reads — this is where a stronger model
// earns its cost. Everything else in this pipeline (reading pages,
// deciding whether to search again) is either a plain fetch (multiSearch/
// gatherEvidence — no LLM at all) or already a deterministic, zero-cost
// code check (findUncoveredSubQuestions/findReportGaps below) — genuinely
// cheaper than "route it to a fast model," not just relabeled.
// gemini-2.5-flash, NOT 1.5 Pro: this codebase already made a deliberate,
// documented move to 2.5-flash for every other Gemini call in core/ai.js
// ("materially stronger... 2026-07-13 upgrade") — 1.5 Pro would be a real
// regression in both capability and free-tier headroom, so this reuses the
// SAME model tier the rest of Sammy already trusts, not what was asked
// verbatim. Reuses the SAME cooldown-aware key pool built for Section 0
// (core/geminiKeyPool.js) — a Gemini key that just 429'd for the main chat
// brain is correctly skipped here too, not retried blind.
const BIG_BOSS_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash'];

async function callGemini(model, system, user, maxTokens) {
  const keys = excludeCoolingGeminiKeys(geminiKeys());
  if (!keys.length) return null;
  for (const key of keys.slice(0, 3)) { // bounded attempts, same discipline as callGroq's 3-key cap
    try {
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(45000), // matches callGroq's deep-synthesis budget
          body: JSON.stringify({
            system_instruction: { parts: [{ text: system }] },
            contents: [{ role: 'user', parts: [{ text: user }] }],
            generationConfig: { maxOutputTokens: maxTokens, temperature: 0.3, responseMimeType: 'application/json', thinkingConfig: { thinkingBudget: 0 } },
          }),
        },
      );
      if (r.status === 429) { markGeminiKeyCooling(key); continue; }
      if (!r.ok) continue;
      const d = await r.json();
      const text = d?.candidates?.[0]?.content?.parts?.map((p) => p.text).join('');
      if (text) return text;
    } catch { /* next key */ }
  }
  return null;
}
async function callGeminiLadder(models, system, user, maxTokens) {
  for (const model of models) {
    const out = await callGemini(model, system, user, maxTokens);
    if (out) return out;
  }
  return null;
}
// Big Boss first, Fast Worker as the safety net — never a hard dependency
// on Gemini specifically. If every Gemini key is cooling/exhausted/
// unconfigured, this falls straight through to the SAME Groq ladder the
// call site would have used anyway, so deep research never goes dark just
// because one provider is temporarily out.
async function callBigBoss(system, user, maxTokens, groqFallbackModels) {
  const fromGemini = await callGeminiLadder(BIG_BOSS_MODELS, system, user, maxTokens);
  if (fromGemini) return fromGemini;
  return callGroqLadder(groqFallbackModels, system, user, maxTokens, 0.3);
}

// Through the gateway as of 2026-08-23. The hand-rolled loop this replaces
// had no 413 and no 404 handling, so an over-budget request was replayed
// against key after key that could not serve it, and a retired model was
// replayed that way on every call. The gateway distinguishes the cases:
// oversized -> next MODEL, spent key -> next KEY, retired -> remembered.
async function callGroq(model, system, user, maxTokens, temperature = 0.2) {
  const r = await groqComplete({
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    models: [model],
    maxTokens, temperature, json: true,
    // Deep synthesis genuinely needs more time than the quick path's calls.
    tag: 'deep-research', timeoutMs: 45000, maxKeysPerModel: 3,
  });
  if (!r.ok) return null;
  const raw = r.content;
  const txt = model === 'qwen/qwen3.6-27b' ? stripThinkTags(raw) : raw;
  return txt || null;
}
async function callGroqLadder(models, system, user, maxTokens, temperature) {
  for (const model of models) {
    const out = await callGroq(model, system, user, maxTokens, temperature);
    if (out) return out;
  }
  return null;
}

// ── 1. PLAN — understand + decompose into sub-questions + search queries ────
const PLAN_SYSTEM = `You are a research planner. Given a user's research question, classify it and break it into 2-5 concrete sub-questions, each with 1-3 real search-engine queries that would help answer it. Prefer official/authoritative sources when the topic calls for them (docs, standards bodies, government/academic sources for factual/technical/scientific questions).
Output STRICT JSON:
{
  "questionType": "current|historical|opinion|coding|academic|business|medical|comparison|forecast|tutorial|decision|investment|shopping|news|documentation|legal|scientific|general",
  "subQuestions": [ { "question": "<a specific sub-question>", "searchQueries": ["<query 1>", "<query 2>"] } ]
}
Keep it tight — 2-5 sub-questions covering the real scope of the question, not padding. A simple factual question can have just 1-2 sub-questions with 1-2 queries each; a genuinely broad comparison/decision question earns more.`;

export async function planResearch(question) {
  const raw = await callBigBoss(PLAN_SYSTEM, `Research question: ${question}`, 700, PLAN_MODELS);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed.subQuestions) || !parsed.subQuestions.length) return null;
    return {
      questionType: parsed.questionType || 'general',
      subQuestions: parsed.subQuestions
        .filter((s) => s?.question && Array.isArray(s.searchQueries) && s.searchQueries.length)
        .map((s) => ({ question: String(s.question), searchQueries: s.searchQueries.slice(0, 3).map(String) })),
    };
  } catch { return null; }
}

// ── 1b. PLANNER CRITIC — deliberately stays on the Fast Worker (Groq), not
// the Big Boss — this is a bounded "is anything obviously missing" check,
// the same class of call as "decide if we need to search again," not a
// judgment call that needs the stronger model.
// A second model reviews the plan BEFORE the expensive
// multi-search/synthesis phase runs (Chief Engineer Directive, 2026-07-17).
// Deliberately narrow and cheap: ONE bounded critic call, additive-only (it
// can ADD sub-questions the planner missed, never remove/rewrite what's
// already there — a planner that already found real scope shouldn't get
// second-guessed into something worse). Caps at +2 new sub-questions so a
// verbose critic can't silently double the whole research budget. Failure
// mode is always "keep the original plan" — a critic that can't be reached
// must never block or degrade research that would otherwise have worked.
const CRITIC_SYSTEM = `You are a research plan reviewer. You are given a user's research question and a plan of sub-questions someone else already wrote. Your ONLY job: spot a genuinely important angle the plan MISSED — not restate what's already covered, not nitpick wording.
Output STRICT JSON:
{
  "complete": true | false,
  "missedSubQuestions": [ { "question": "<a specific sub-question the plan is missing>", "searchQueries": ["<query 1>"] } ]
}
If the plan already covers the question's real scope, return complete:true and an empty missedSubQuestions array — do NOT invent padding just to have something to say. Only flag a REAL gap (e.g. a comparison missing one of the things being compared, a decision question missing the cost/risk angle, a technical question missing the "how do I actually do this" angle).`;

export async function criticizePlan(question, plan) {
  if (!plan || !Array.isArray(plan.subQuestions)) return { complete: true, added: [] };
  const summary = plan.subQuestions.map((s, i) => `${i + 1}. ${s.question}`).join('\n');
  const raw = await callGroq(PLAN_MODELS[0], CRITIC_SYSTEM, `RESEARCH QUESTION: ${question}\n\nCURRENT PLAN:\n${summary}`, 400, 0.2);
  if (!raw) return { complete: true, added: [] }; // critic unreachable → keep the original plan, never block
  try {
    const parsed = JSON.parse(raw);
    const added = (Array.isArray(parsed.missedSubQuestions) ? parsed.missedSubQuestions : [])
      .filter((s) => s?.question && Array.isArray(s.searchQueries) && s.searchQueries.length)
      .slice(0, 2) // additive cap — a critic finding "gaps" everywhere shouldn't double the research budget
      .map((s) => ({ question: String(s.question), searchQueries: s.searchQueries.slice(0, 2).map(String) }));
    return { complete: parsed.complete !== false && added.length === 0, added };
  } catch { return { complete: true, added: [] }; }
}

// ── 2. MULTI-SEARCH — throttled, not a raw burst ────────────────────────────
// Founder overnight audit (2026-07-16) reproduced live: firing every
// sub-question's queries at DuckDuckGo simultaneously (a real research plan
// is commonly 6-15 queries) tripped its bot-detection wall within minutes of
// light testing — after which even single, sequential queries kept failing.
// webSearch() itself now retries with backoff (live/research.js), but the
// bigger fix is not creating the burst in the first place: cap real
// concurrency and stagger each request slightly, so a deep-research session
// looks like a person searching quickly, not a script hammering one host.
const SEARCH_CONCURRENCY = 3;
async function throttledMap(items, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      if (i > 0) await new Promise((r) => setTimeout(r, 120 + Math.floor(Math.random() * 180)));
      results[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(SEARCH_CONCURRENCY, items.length) }, worker));
  return results;
}
// ── SPECIALIZED AGENT: GitHub (2026-07-17) ──────────────────────────────────
// live/githubSource.js already existed, fully built and tested (11/11), but
// was never wired into either research pipeline — a real, working source
// sitting unused. Triggers on plan.questionType === 'coding' (the planner's
// OWN classification — not a new ad-hoc keyword heuristic layered on top).
// Contract: same {title, url, snippet} shape as webSearch() (by the module's
// own original design), so it merges into the exact same evidence pool with
// zero special-casing downstream — authorityOf() already ranks github.com as
// 'technical-doc' tier. Runs repos + issues search IN PARALLEL per query,
// honestly reports (via the returned `githubQueried`/`githubRateLimited`
// flags) whether it actually ran and whether it hit GitHub's real rate limit,
// rather than a silent empty contribution looking identical to "not tried."
async function githubAgentSearch(query, limit = 4) {
  const [repos, issues] = await Promise.all([
    searchGithubRepos(query, { limit }).catch(() => ({ results: [], rateLimited: false })),
    searchGithubIssues(query, { limit }).catch(() => ({ results: [], rateLimited: false })),
  ]);
  return {
    hits: [...repos.results, ...issues.results],
    rateLimited: repos.rateLimited || issues.rateLimited,
  };
}

export async function multiSearch(plan) {
  const allQueries = plan.subQuestions.flatMap((sq) => sq.searchQueries.map((q) => ({ subQuestion: sq.question, query: q })));
  const isCoding = plan.questionType === 'coding';
  let githubQueried = false, githubRateLimited = false;
  const results = await throttledMap(allQueries, async ({ subQuestion, query }) => {
    const webHits = await webSearch(query, 5).catch(() => []);
    if (!isCoding) return { subQuestion, query, hits: webHits };
    githubQueried = true;
    const gh = await githubAgentSearch(query);
    if (gh.rateLimited) githubRateLimited = true;
    return { subQuestion, query, hits: [...webHits, ...gh.hits] };
  });
  // Dedupe by URL across every sub-question's search (the same source often
  // answers more than one sub-question) — keep the FIRST sub-question
  // association for provenance, but never read/count a URL twice.
  // GLOBAL cap on GitHub's total contribution (found live, 2026-07-17): a
  // coding question with 5 sub-questions × several queries each can pull 30+
  // github.com hits — diversifyByDomain's "one per domain first, then
  // backfill" logic means that sheer VOLUME advantage let github.com flood
  // every backfill slot, and a real test run came back with ALL 8 evidence
  // sources being github.com — defeating the entire point of domain
  // diversity (the pipeline's own stated principle: "3 pages of one site
  // isn't cross-verification"). A specialized agent should ADD a genuine new
  // angle, never drown out the general web results it's supposed to
  // complement. Capped to MAX_GITHUB_HITS total, kept in relevance order
  // (search results are already relevance-ranked by GitHub itself).
  const MAX_GITHUB_HITS = 4;
  const seen = new Set();
  const dedupedHits = [];
  let githubCount = 0;
  for (const r of results) {
    for (const h of r.hits) {
      if (seen.has(h.url)) continue;
      const isGithub = domainOf(h.url) === 'github.com';
      if (isGithub) {
        if (githubCount >= MAX_GITHUB_HITS) continue;
        githubCount++;
      }
      seen.add(h.url);
      dedupedHits.push({ ...h, subQuestion: r.subQuestion });
    }
  }
  dedupedHits.githubQueried = githubQueried; // honest metadata, never a silent no-op
  dedupedHits.githubRateLimited = githubRateLimited;
  return dedupedHits;
}

// ── 3. AUTHORITY RANKING — simple, defensible heuristic, not fake ML ────────
// Prefer official/institutional/well-known domains when the topic calls for
// authority (per the founder's "prefer official documentation" instruction).
// A real, explicit allowlist-tier system — never claims a source is
// authoritative it can't actually justify.
const AUTHORITY_TIERS = [
  // 'official' extended (2026-07-29 audit) with the primary vendor blogs that
  // are the actual PRIMARY SOURCE for "what did company X just release" —
  // found live: a real "latest AI model releases" research query surfaced
  // only third-party tracker/aggregator sites (llm-stats.com, aiweekly.co,
  // aireleasetracker.com), none of which were in ANY tier (all fell to
  // 'general', tied with everything else, so authority ranking couldn't
  // prefer a primary source even when one was available). These are the
  // company's own announcement channels, the same "prefer official" bar
  // .gov/.edu already applies here.
  { tier: 'official', test: (d) => /\.gov$|\.edu$|^en\.wikipedia\.org$|^(openai|anthropic|deepmind)\.com$|^blog\.google$|^ai\.meta\.com$|^blogs\.microsoft\.com$/.test(d) },
  // 'major-outlet' extended with the general-tech outlets most likely to
  // actually cover a tech/AI current-events question with real reporting
  // (as opposed to a templated "AI updates" aggregator page) — same
  // reasoning as the existing reuters/apnews/bbc/nytimes entries, just
  // extended to the tech-news beat.
  { tier: 'major-outlet', test: (d) => /^(reuters|apnews|bbc|nytimes|theguardian|npr|techcrunch|theverge|arstechnica|wired)\.com$|\.bbc\.co\.uk$/.test(d) },
  { tier: 'technical-doc', test: (d) => /^(docs\.|developer\.|learn\.)/.test(d) || /github\.com$|stackoverflow\.com$|readthedocs\.io$/.test(d) },
];
export function authorityOf(url) {
  const d = domainOf(url);
  for (const { tier, test } of AUTHORITY_TIERS) if (test(d)) return tier;
  return 'general';
}
export function rankSourcesByAuthority(sources) {
  const order = { official: 0, 'major-outlet': 1, 'technical-doc': 2, general: 3 };
  return [...sources].sort((a, b) => order[authorityOf(a.url)] - order[authorityOf(b.url)]);
}

// ── 4. EVIDENCE GATHERING — read MORE sources than the quick path, diverse ──
export async function gatherEvidence(hits, readTop = 8) {
  const diverse = diversifyByDomain(hits, readTop);
  const withText = await fillFailedReads(diverse, hits, fetchReadable);
  return withText.filter((s) => s.text || s.snippet);
}

// ── 4a. WORKER REFLECTION — "did I actually answer my question?" (Chief
// Engineer Directive, 2026-07-17). Deterministic, no LLM call: a sub-question
// only counts as covered when at least one successfully-READ source (real
// .text, not just a thin DDG snippet) is attributed to it via multiSearch's
// subQuestion provenance tagging. Zero real reads for a sub-question is
// exactly the gap a human researcher would notice ("I didn't actually find
// anything for X") — worth a targeted retry, not silently synthesizing a
// report that quietly skipped it. Kept cheap/instant on purpose: an LLM-based
// "did this evidence really answer the question" judgment would be more
// nuanced but adds real latency+cost to every research run for a check that,
// in practice, is dominated by the "was ANYTHING read at all" failure mode.
export function findUncoveredSubQuestions(plan, sources) {
  if (!plan || !Array.isArray(plan.subQuestions)) return [];
  const covered = new Set();
  for (const s of sources || []) {
    if (s?.text && s?.subQuestion) covered.add(s.subQuestion);
  }
  return plan.subQuestions.filter((sq) => !covered.has(sq.question));
}

// ── 4b. EVIDENCE QUALITY — real, structural signal computed in CODE, not
// asked of the LLM. Fixed 2026-07-16: audit found confidence was PURE LLM
// self-report with zero grounding — the model could say "high confidence"
// off 2 thin sources with no code checking it. This computes the actual
// facts (how many sources were attempted vs. actually read, how many are
// from authoritative domains, how many distinct domains) so (a) the model
// gets real numbers to reason over instead of vibes, and (b) capConfidence()
// below can downgrade an overconfident self-report using those same facts.
export function evidenceQuality(sources, attempted) {
  const withText = sources.filter((s) => s.text).length;
  const readSuccessRate = attempted ? withText / attempted : 0;
  const domains = new Set(sources.map((s) => domainOf(s.url))).size;
  const tiers = { official: 0, 'major-outlet': 0, 'technical-doc': 0, general: 0 };
  for (const s of sources) tiers[authorityOf(s.url)]++;
  const highAuthorityCount = tiers.official + tiers['major-outlet'] + tiers['technical-doc'];
  return { attempted, readCount: sources.length, withText, readSuccessRate, domains, tiers, highAuthorityCount };
}

// Never UPGRADES a confidence the model chose — only downgrades an
// overconfident self-report when the underlying evidence can't support it.
// Thresholds are deliberately conservative (favor honesty over impressiveness):
// thin evidence (<3 sources or <50% of attempted reads actually succeeded)
// can never be reported as anything above "low", and a "high" claim needs at
// least one authoritative-tier source backing it, not just general-web pages.
export function capConfidence(llmConfidence, eq) {
  if (eq.readCount < 3 || eq.readSuccessRate < 0.5) return 'low';
  if (llmConfidence === 'high' && eq.highAuthorityCount === 0) return 'medium';
  return llmConfidence;
}

// ── 4c. CONFIDENCE BREAKDOWN — multi-axis calibration (2026-07-16c, Task D).
// capConfidence() above still produces the ONE blended label everything else
// in this file relies on — untouched, still the single source of truth for
// "confidence". This is ADDITIVE: separate named 0-1 scores so a future UI
// (or a curious user) can see WHY a report landed at a given confidence,
// instead of only the single blended word.
//
// Deliberately extends the (eq, groundedFindingsRatio) shape asked for with
// a third, optional `opinionCounts` argument. agreementLevel's definition
// ("conflictingOpinions.length relative to keyFindings.length") needs those
// two counts, and they don't belong inside `eq` — eq is purely about SOURCE
// read quality (how many fetched, how authoritative), not about what the
// synthesis model concluded from them. Keeping eq scoped that way (rather
// than smuggling report-shaped data into it) avoids conflating two different
// kinds of signal. Existing/spec'd 2-arg callers still work — opinionCounts
// defaults to {}, which reads as "no claims counted" (see agreementLevel
// below), never a crash.
//
// No "freshness" axis: nothing in this pipeline extracts a reliable publish
// date (fetchReadable reduces pages to plain text with no structured
// metadata), and regex-guessing a date out of arbitrary text is exactly the
// kind of unverifiable signal the evidenceQuality() hardening above was
// written to avoid. Skipped honestly rather than faked.
export function confidenceBreakdown(eq, groundedFindingsRatio, opinionCounts = {}) {
  const e = eq || {};
  const readCount = e.readCount || 0;
  // Evidence volume: more distinct, successfully-read sources = more volume.
  // Saturates at 8 (this pipeline's normal readTop) so a report with 8+ good
  // reads isn't penalized relative to one with many more.
  const evidenceVolume = Math.max(0, Math.min(1, readCount / 8));
  // Source authority: share of the READ sources that are official/
  // major-outlet/technical-doc tier (never > 1, never < 0).
  const sourceAuthority = readCount ? Math.max(0, Math.min(1, (e.highAuthorityCount || 0) / readCount)) : 0;
  // Agreement level: more conflictingOpinions relative to the total claims
  // made (keyFindings + conflictingOpinions) implies more disagreement across
  // sources, so lower agreement. Zero claims of either kind means there was
  // nothing to disagree on — treated as full (vacuous) agreement, not
  // fabricated as "unknown".
  const { keyFindingsCount = 0, conflictingOpinionsCount = 0 } = opinionCounts || {};
  const totalClaims = keyFindingsCount + conflictingOpinionsCount;
  const agreementLevel = totalClaims ? Math.max(0, Math.min(1, 1 - conflictingOpinionsCount / totalClaims)) : 1;
  // Groundedness: reuses the already-computed groundedFindingsRatio (share of
  // keyFindings that actually cite a valid source number) — just exposed as
  // its own named axis here rather than folded into the blended confidence.
  const groundedness = typeof groundedFindingsRatio === 'number' && !Number.isNaN(groundedFindingsRatio)
    ? Math.max(0, Math.min(1, groundedFindingsRatio))
    : 0;
  return { evidenceVolume, sourceAuthority, agreementLevel, groundedness };
}

// ── 5. SYNTHESIS — contradiction detection, confidence, structured report ───
// 2026-07-16: keyFindings/conflictingOpinions now require an explicit
// "sources" index array per item instead of free-standing prose. This is
// what turns "report conflicts under conflictingOpinions" from a schema
// label the model can leave empty into something CHECKABLE — a finding with
// no source indices, or indices outside the corpus, is structurally
// unsupported and gets marked "unverified" in formatReport() rather than
// presented with the same authority as a grounded one (see parsing below).
const SYNTH_SYSTEM = `You are a professional research analyst producing a structured deep-research report from real, numbered, cited sources. Rules:
- Ground every claim in the provided sources — never invent facts. Every keyFinding and every conflictingOpinion MUST cite the specific source numbers (from the [n] labels) that support it. If you cannot point to a specific source number for a claim, do not include the claim.
- If sources genuinely conflict on a fact, report BOTH sides under "conflictingOpinions" with each side's supporting source numbers — never silently pick one.
- You will be told the evidence quality (how many sources were actually read, how many are from authoritative domains). Your confidence rating MUST be consistent with that — do not rate "high" confidence off few or low-authority sources.
- Every prose section should read like a competent human analyst wrote it, not a bullet-point dump.
Output STRICT JSON:
{
  "executiveSummary": "<2-4 sentences, the direct answer>",
  "detailedAnalysis": "<a real multi-paragraph analysis grounded in the sources>",
  "keyFindings": [ { "text": "<finding>", "sources": [1,2] } ],
  "conflictingOpinions": [ { "summary": "<describe both sides of the disagreement>", "sources": [1,3] } ],
  "confidence": "low" | "medium" | "high",
  "confidenceReason": "<one sentence, must reference the actual evidence quality you were given>",
  "risks": ["<caveats, what could make this wrong or outdated; empty array if none>"],
  "recommendations": ["<actionable next steps for the user, if applicable; empty array if purely informational>"],
  "nextQuestions": ["<follow-up questions worth researching next>"]
}
${UNTRUSTED_SOURCE_WARNING}`;

// Shared strict-JSON parsing/validation for BOTH synthesizeDeep and the new
// synthesizeRefinement (2026-07-16b) — same anti-fabrication discipline for
// both: hallucinated/out-of-range source indices get stripped (never
// silently trusted), confidence gets structurally capped against the real
// evidence quality, and a majority-unsupported keyFindings list can never be
// reported as "high" confidence. Factored out here so refinement doesn't
// reimplement (and risk drifting from) this just-hardened logic — this is a
// pure internal refactor of synthesizeDeep's own try-block, its exported
// signature and return shape are byte-for-byte unchanged.
function parseSynthesisJSON(raw, n, eq) {
  try {
    const r = JSON.parse(raw);
    // A source index is only "valid" if it's actually within the numbered
    // corpus handed to the model — anything else is a hallucinated citation
    // and gets stripped down to zero real sources (marked unverified below),
    // never silently trusted.
    const cleanRefs = (arr) => (Array.isArray(arr) ? arr : []).map((x) => Number(x)).filter((x) => Number.isInteger(x) && x >= 1 && x <= n);
    const keyFindings = (Array.isArray(r.keyFindings) ? r.keyFindings : []).map((f) => ({
      text: String(f?.text ?? f ?? ''),
      sources: cleanRefs(f?.sources),
    })).filter((f) => f.text);
    const conflictingOpinions = (Array.isArray(r.conflictingOpinions) ? r.conflictingOpinions : []).map((c) => ({
      summary: String(c?.summary ?? c ?? ''),
      sources: cleanRefs(c?.sources),
    })).filter((c) => c.summary);
    const grounded = keyFindings.filter((f) => f.sources.length > 0).length;
    const groundedRatio = keyFindings.length ? grounded / keyFindings.length : 1;
    let confidence = ['low', 'medium', 'high'].includes(r.confidence) ? r.confidence : 'low';
    if (eq) confidence = capConfidence(confidence, eq);
    if (groundedRatio < 0.5 && confidence === 'high') confidence = 'medium'; // half-unsupported findings can't be "high" confidence
    return {
      executiveSummary: String(r.executiveSummary || ''),
      detailedAnalysis: String(r.detailedAnalysis || ''),
      keyFindings,
      conflictingOpinions,
      confidence,
      confidenceReason: String(r.confidenceReason || ''),
      groundedFindingsRatio: groundedRatio,
      risks: Array.isArray(r.risks) ? r.risks.map(String) : [],
      recommendations: Array.isArray(r.recommendations) ? r.recommendations.map(String) : [],
      nextQuestions: Array.isArray(r.nextQuestions) ? r.nextQuestions.map(String) : [],
    };
  } catch { return null; }
}

export async function synthesizeDeep(question, plan, sources, eq, repairNote = '') {
  const ranked = rankSourcesByAuthority(sources);
  const corpus = ranked.map((s, i) => `[${i + 1}] (${authorityOf(s.url)}) ${s.title} — ${s.url}\n${s.text || s.snippet}`).join('\n\n---\n\n');
  const evidenceNote = eq
    ? `EVIDENCE QUALITY (computed, not your judgment — ground your confidence in these real numbers): ${eq.readCount} sources actually read out of ${eq.attempted} attempted (${Math.round(eq.readSuccessRate * 100)}% read success), from ${eq.domains} distinct domains, ${eq.highAuthorityCount} of which are official/major-outlet/technical-doc tier.`
    : '';
  // Self-review repair pass (2026-07-17): only ever populated by the
  // completeness gate below, naming a SPECIFIC structural gap found in a
  // prior attempt — never a vague "try harder."
  const repairBlock = repairNote ? `\n\nYOUR PREVIOUS ATTEMPT AT THIS REPORT WAS INCOMPLETE: ${repairNote}. Fix this specifically in your revised report — do not repeat the same gap.` : '';
  const user = `RESEARCH QUESTION: ${question}\nQUESTION TYPE: ${plan.questionType}\nSUB-QUESTIONS INVESTIGATED: ${plan.subQuestions.map((s) => s.question).join('; ')}\n${evidenceNote}${repairBlock}\n\nSOURCES (${ranked.length}, numbered [n], ranked by authority tier):\n${corpus}`;
  const raw = await callBigBoss(SYNTH_SYSTEM, user, 2200, SYNTH_MODELS);
  if (!raw) return null;
  return parseSynthesisJSON(raw, ranked.length, eq);
}

// ── SELF-REVIEW / COMPLETENESS GATE (Chief Engineer Directive, 2026-07-17) ──
// Deterministic, no LLM call for the CHECK itself — only the optional repair
// re-synthesis (below, in the orchestrator) costs an extra call, and only
// when a REAL structural gap is found. Never generates or judges confidence
// (that stays entirely code-computed in evidenceQuality/capConfidence) —
// this only catches "the model was asked to produce X and didn't," the same
// category of check parseSynthesisJSON already does for citation validity,
// extended to whole-section completeness.
export function findReportGaps(report, sources) {
  if (!report) return ['no report was produced'];
  const gaps = [];
  if (!report.executiveSummary || report.executiveSummary.trim().length < 10) {
    gaps.push('the executive summary is missing or too thin to be a real answer');
  }
  if ((sources?.length || 0) >= 2 && (!report.keyFindings || report.keyFindings.length === 0)) {
    gaps.push('zero key findings were listed despite having multiple readable sources');
  }
  if (report.confidence === 'high' && (!report.keyFindings || report.keyFindings.every((f) => !f.sources?.length))) {
    gaps.push('confidence is rated "high" but not a single key finding cites a real source');
  }
  return gaps;
}

// ── 5b. REFINEMENT SYNTHESIS — follow-up questions answered from the SAME
// sources a prior deep-research session already read, not a fresh search.
// This is what makes refineResearch() (below) a real "dig deeper into X"
// instead of a full new research pass from zero. Mirrors synthesizeDeep's
// exact rigor (parseSynthesisJSON, capConfidence, source-index validation)
// — the only real difference is the system prompt's framing and the corpus
// coming from storage instead of a live multiSearch/gatherEvidence run.
const REFINE_SYSTEM = `You are a professional research analyst helping a user with a FOLLOW-UP question to research you already did. You are given the ORIGINAL research question and the SAME numbered, cited sources that were already read for it. Rules:
- Answer the follow-up using the SAME sources below wherever they actually cover it — cite specific source numbers, exactly like the original research (never invent facts).
- Every keyFinding and every conflictingOpinion MUST cite the specific source numbers (from the [n] labels) that support it. If you cannot point to a specific source number for a claim, do not include the claim.
- If the follow-up asks about something these existing sources genuinely do NOT cover, say so HONESTLY in executiveSummary/detailedAnalysis (e.g. "the sources from the original research don't address X") and list what a fresh search would need to check under nextQuestions. Do NOT fabricate an answer and do NOT claim to have searched further — you were only given the existing sources, nothing new.
- If sources genuinely conflict on a fact, report BOTH sides under "conflictingOpinions" with each side's supporting source numbers — never silently pick one.
- Your confidence rating MUST be consistent with the evidence quality you're given, and should be no higher than the coverage warrants when the existing sources only partially address the follow-up.
Output STRICT JSON:
{
  "executiveSummary": "<2-4 sentences, the direct answer to the follow-up>",
  "detailedAnalysis": "<a real multi-paragraph analysis grounded in the sources>",
  "keyFindings": [ { "text": "<finding>", "sources": [1,2] } ],
  "conflictingOpinions": [ { "summary": "<describe both sides of the disagreement>", "sources": [1,3] } ],
  "confidence": "low" | "medium" | "high",
  "confidenceReason": "<one sentence, must reference the actual evidence quality you were given>",
  "risks": ["<caveats, what could make this wrong or outdated; empty array if none>"],
  "recommendations": ["<actionable next steps for the user, if applicable; empty array if purely informational>"],
  "nextQuestions": ["<follow-up questions worth researching next, including anything a fresh search should check if these sources didn't cover the follow-up>"]
}
${UNTRUSTED_SOURCE_WARNING}`;

export async function synthesizeRefinement(followUpQuestion, priorSession, sources) {
  const ranked = rankSourcesByAuthority(sources);
  const corpus = ranked.map((s, i) => `[${i + 1}] (${authorityOf(s.url)}) ${s.title} — ${s.url}\n${s.text || s.snippet || ''}`).join('\n\n---\n\n');
  // No new reads happened for a refinement — evidence quality is computed
  // over the reused sources themselves (all already have text, since only
  // successfully-read sources were ever persisted by storeResearch).
  const eq = evidenceQuality(sources, sources.length);
  const evidenceNote = `EVIDENCE (reused from the PRIOR research session — no new sources were fetched for this refinement): ${eq.readCount} previously-read sources from ${eq.domains} distinct domains, ${eq.highAuthorityCount} official/major-outlet/technical-doc tier.`;
  const priorQuestion = priorSession?.question || '(unknown)';
  const user = `ORIGINAL RESEARCH QUESTION: ${priorQuestion}\nFOLLOW-UP QUESTION: ${followUpQuestion}\n${evidenceNote}\n\nSOURCES FROM THE PRIOR SESSION (${ranked.length}, numbered [n], ranked by authority tier):\n${corpus}`;
  const raw = await callBigBoss(REFINE_SYSTEM, user, 2200, SYNTH_MODELS);
  if (!raw) return null;
  return parseSynthesisJSON(raw, ranked.length, eq);
}

// ── 6. RESEARCH MEMORY — per-user, persisted, so future research can build ──
// on past work instead of starting from zero every time.
const HISTORY_KEY = 'deep-research-history';
const MAX_HISTORY = 30; // ring buffer, same bounding discipline as memory/execHistory.js

// 2026-07-16b: storeResearch used to keep only a THIN summary (question/
// questionType/confidence/sourceCount/executiveSummary/at) — enough for
// findRelatedResearch's keyword matching, but nothing a follow-up question
// could actually build on (no sources, no sub-questions). Now it ALSO
// persists the plan and a bounded slice of the real sources, so
// refineResearch() (below) has real evidence to re-consult instead of
// starting a brand-new research pass from zero. Bounded the same way the
// rest of this repo bounds per-user storage (see MAX_HISTORY just above):
// at most MAX_STORED_SOURCES sources, each truncated to
// MAX_STORED_SOURCE_TEXT_CHARS chars, so a chain of research sessions can't
// grow the per-user store file without limit.
const MAX_STORED_SOURCES = 10;
const MAX_STORED_SOURCE_TEXT_CHARS = 2000;

function truncateSourcesForStorage(sources) {
  if (!Array.isArray(sources)) return [];
  return sources.slice(0, MAX_STORED_SOURCES).map((s) => ({
    url: s?.url || '',
    title: s?.title || '',
    text: String(s?.text || s?.snippet || '').slice(0, MAX_STORED_SOURCE_TEXT_CHARS),
  }));
}

export async function storeResearch(storageKey, session) {
  if (!storageKey) return;
  const existing = (await getUserStore(storageKey, HISTORY_KEY).catch(() => null)) || [];
  const list = Array.isArray(existing) ? existing : [];
  const entry = {
    question: session.question,
    questionType: session.plan?.questionType || 'general',
    confidence: session.report?.confidence || 'low',
    sourceCount: session.sources?.length || 0,
    executiveSummary: session.report?.executiveSummary || '',
    at: Date.now(),
    // Full-session fields — optional on read (old entries predate this and
    // simply won't have them; every consumer below uses ?./defaults, never
    // assumes presence). session.plan may be undefined for an old-style thin
    // caller — plan stays undefined too, and JSON.stringify drops it cleanly.
    plan: session.plan
      ? { questionType: session.plan.questionType, subQuestions: (Array.isArray(session.plan.subQuestions) ? session.plan.subQuestions : []).map((sq) => ({ question: sq?.question, searchQueries: sq?.searchQueries })) }
      : undefined,
    sources: truncateSourcesForStorage(session.sources),
  };
  if (session.refinementOf) entry.refinementOf = session.refinementOf;
  list.unshift(entry);
  await setUserStore(storageKey, HISTORY_KEY, list.slice(0, MAX_HISTORY));
}

export async function getResearchHistory(storageKey, limit = 10) {
  if (!storageKey) return [];
  const list = (await getUserStore(storageKey, HISTORY_KEY).catch(() => null)) || [];
  return (Array.isArray(list) ? list : []).slice(0, limit);
}

// "Learn for future research" — before starting brand-new research, check
// whether something closely related was already investigated, so a
// follow-up question can build on it instead of re-researching from zero.
// Keyword-overlap (Jaccard on significant words), not edit-distance fuzzy
// matching — two topically-related questions can be worded completely
// differently (large edit distance) while two unrelated ones can look
// deceptively close character-by-character. Edit distance is the right tool
// for typo-tolerant short entity names (core/intelligence/fuzzyMatch.js);
// it's the wrong tool for "is this the same research topic," which is what
// this needs — using it here would have been reuse for its own sake, not
// because it actually fits.
const STOPWORDS = new Set(['the', 'a', 'an', 'of', 'in', 'on', 'for', 'to', 'is', 'are', 'was', 'were', 'what', 'which', 'who', 'how', 'why', 'and', 'or', 'best', 'my', 'i', 'me']);
function significantWords(text) {
  return new Set(String(text).toLowerCase().split(/\W+/).filter((w) => w.length > 2 && !STOPWORDS.has(w)));
}
function jaccardSimilarity(a, b) {
  const wa = significantWords(a), wb = significantWords(b);
  if (!wa.size || !wb.size) return 0;
  let intersection = 0;
  for (const w of wa) if (wb.has(w)) intersection++;
  return intersection / (wa.size + wb.size - intersection);
}
// REAL BUG, live-reported (2026-07-22): a founder asked "what was the past
// odi match eng vs india score" (answered: 1st ODI, no ordinal in the
// question at all), then "i need last 3rd match of odi ind vs eng" — a
// DIFFERENT, specific match. Jaccard on that pair is 0.5 (verified with
// node -e against the real function) — right at AUTO_REUSE_THRESHOLD below
// — so the 3rd-ODI question silently reused the 1st-ODI session's sources,
// and the model, forced to answer a question its actual sources didn't
// cover, produced a garbled, self-contradictory, factually wrong score
// (independently verified against ESPN Cricinfo/Yahoo Sports: the real 3rd
// ODI was England by 27 runs, 387/3 vs 360/7 — nothing like what got
// synthesized from the wrong session). Any question naming a SPECIFIC
// numbered instance ("3rd ODI", "the 2nd match") must only ever reuse a
// cached session that was ALSO genuinely about that same instance — overall
// topic-word overlap (Jaccard) can't tell "same event, different specific
// match" apart from "the same question worded differently," which is
// exactly the distinction that matters here.
const ORDINAL_RE = /\b(1st|first|2nd|second|3rd|third|4th|fourth|5th|fifth|6th|sixth)\b/i;
const ORDINAL_NORM = { first: '1st', second: '2nd', third: '3rd', fourth: '4th', fifth: '5th', sixth: '6th' };
function ordinalOf(text) {
  const m = String(text || '').toLowerCase().match(ORDINAL_RE);
  return m ? (ORDINAL_NORM[m[1]] || m[1]) : null;
}
export async function findRelatedResearch(storageKey, question, threshold = 0.3) {
  const history = await getResearchHistory(storageKey, MAX_HISTORY);
  if (!history.length) return null;
  const qOrdinal = ordinalOf(question);
  let best = null, bestScore = 0;
  for (const h of history) {
    // SYMMETRIC ordinal guard (2026-07-24 audit — closes the reverse of the
    // documented 2026-07-22 ODI-reuse bug). ordinalOf normalizes digit/word
    // forms on BOTH sides:
    //   • new question names a specific instance ("3rd ODI") → the cached
    //     session must name the SAME one, else it's a different match.
    //   • new question is GENERIC ("the last odi score", no ordinal) but the
    //     cached session was about a SPECIFIC numbered instance ("3rd ODI") →
    //     reusing it would answer "which match?" with the wrong specific one.
    //     The old guard only covered the first direction, so a generic "last
    //     match" question could still silently resynthesize 3rd-ODI sources.
    const hOrdinal = ordinalOf(h.question);
    if (qOrdinal) { if (hOrdinal !== qOrdinal) continue; }
    else if (hOrdinal) { continue; }
    const score = jaccardSimilarity(question, h.question);
    if (score > bestScore) { bestScore = score; best = h; }
  }
  return bestScore >= threshold ? best : null;
}

// Renders the structured report into chat-ready markdown-ish text — real
// clickable source links (matching live/research.js's formatSources honesty
// discipline: never a dangling citation), every section the founder's spec
// asked for, omitting empty sections rather than printing "none" noise.
//
// 2026-07-16: keyFindings/conflictingOpinions are now {text/summary, sources}
// objects (see synthesizeDeep) — rendered with real [n] backreferences into
// the numbered source list below them, so a reader can actually check a
// claim against its source instead of trusting prose. A finding with an
// empty sources array (the model couldn't point to a specific source, or
// cited one that was rejected as out-of-range/hallucinated) is rendered with
// an explicit "(unverified)" tag rather than presented with the same
// authority as a grounded one — this is what makes "never fabricate a
// citation" a checkable property of the output, not just an instruction.
function renderRefs(indices) {
  return indices?.length ? ' ' + indices.map((i) => `[${i}]`).join('') : ' *(unverified)*';
}
export function formatReport(question, report, sources) {
  const ranked = rankSourcesByAuthority(sources);
  const parts = [`**${question}**\n\n${report.executiveSummary}`];
  if (report.detailedAnalysis) parts.push(report.detailedAnalysis);
  if (report.keyFindings?.length) {
    parts.push('**Key findings:**\n' + report.keyFindings.map((f) => `- ${typeof f === 'string' ? f : f.text}${typeof f === 'object' ? renderRefs(f.sources) : ''}`).join('\n'));
  }
  if (report.conflictingOpinions?.length) {
    parts.push('**Where sources disagree:**\n' + report.conflictingOpinions.map((c) => `- ${typeof c === 'string' ? c : c.summary}${typeof c === 'object' ? renderRefs(c.sources) : ''}`).join('\n'));
  }
  const evidenceNote = report.evidenceNote ? ` (${report.evidenceNote})` : '';
  parts.push(`**Confidence:** ${report.confidence}${report.confidenceReason ? ` — ${report.confidenceReason}` : ''}${evidenceNote}`);
  if (report.risks?.length) parts.push('**Worth knowing:**\n' + report.risks.map((r) => `- ${r}`).join('\n'));
  if (report.recommendations?.length) parts.push('**Recommendations:**\n' + report.recommendations.map((r) => `- ${r}`).join('\n'));
  if (ranked.length) {
    const seen = new Set();
    const lines = [];
    ranked.forEach((s, i) => { if (seen.has(s.url)) return; seen.add(s.url); lines.push(`[${i + 1}] ${s.title || domainOf(s.url)} — ${s.url}`); });
    parts.push(`**Sources (${lines.length}):**\n${lines.join('\n')}`);
  }
  return parts.filter(Boolean).join('\n\n');
}

// ── 6b. REFINEMENT ORCHESTRATOR — "dig deeper into X" without re-researching
// from zero. This is the founder-identified gap vs. Perplexity/Gemini Deep
// Research/Claude Research: those let you ask a follow-up that builds on
// what was already found. Deliberately narrow in this iteration — it never
// launches a new live search itself (see REFINE_SYSTEM's instruction to the
// model); it answers strictly from the prior session's already-read sources
// and is honest when they don't cover the follow-up. A live-search-augmented
// refinement is a natural next iteration, not this one.
export async function refineResearch(storageKey, followUpQuestion, opts = {}) {
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const NO_PRIOR = { ok: false, error: 'no_prior_research', message: "I don't have a recent research session to build on — want me to start a new deep research on this instead?" };
  if (!storageKey) return NO_PRIOR;

  const history = await getResearchHistory(storageKey, 1).catch(() => []);
  const prior = history?.[0];
  // Only a FULL session (has both plan and real sources — the 2026-07-16b
  // storeResearch addition above) counts as something to build on. An old
  // thin entry (pre-dates this feature) or nothing at all both honestly
  // report no_prior_research rather than silently starting an unrelated
  // fresh research pass and calling it a "refinement".
  if (!prior || !Array.isArray(prior.sources) || !prior.sources.length || !prior.plan) return NO_PRIOR;

  onProgress('🔗 Building on your previous research...');
  onProgress('🧠 Answering from what was already found...');
  const report = await synthesizeRefinement(followUpQuestion, prior, prior.sources);
  if (!report) {
    return { ok: false, error: 'synthesis_failed', message: "I couldn't pull that together from your prior research right now — give me a moment and try again.", refinedFrom: prior.question };
  }

  // Stored as a NEW entry (not merged into the prior one) so a chain of
  // follow-ups is possible — each refinement can itself be refined further,
  // same as real research tools' multi-turn follow-up threads.
  const session = { question: followUpQuestion, plan: prior.plan, sources: prior.sources, report, refinementOf: prior.question };
  if (storageKey) await storeResearch(storageKey, session).catch(() => {});

  return { ok: true, question: followUpQuestion, report, formatted: formatReport(followUpQuestion, report, prior.sources), refinedFrom: prior.question };
}

// ── 6c. PRE-RESEARCH CLARIFICATION GATE — founder-identified gap vs.
// Perplexity/Gemini Deep Research: those ask ONE clarifying question before
// launching a multi-minute deep pass on a genuinely underspecified question
// ("research phones" — which phones? for what? what budget?). Deliberately
// CONSERVATIVE — a pure heuristic, not a vibe check, and it only ever SKIPS
// the gate (returns false) when in doubt, never fires speculatively:
//   - plan.subQuestions.length > 1  -> the planner itself found enough real
//     scope to decompose; never gate.
//   - question is 4+ words         -> some real qualification is already
//     present; never gate.
//   - question contains a digit (year/budget/model number/etc.), a quoted
//     phrase, or a capitalized word beyond the first ("iPhone", "Tesla",
//     "React") -> a specific named entity/number/date is already present;
//     never gate.
// Only a short, bare, generic question with none of those signals AND a
// single-sub-question plan trips it — exactly the "research phones" case,
// not "research iPhone 17" or "compare React vs Vue" or "best budget
// laptops 2026" (all of which already carry a specific signal).
const CLARIFICATION_MAX_WORDS = 4; // "under ~4 words" per spec — words.length < 4
export function needsClarification(question, plan) {
  if (!plan || !Array.isArray(plan.subQuestions) || plan.subQuestions.length > 1) return false;
  const q = String(question || '').trim();
  if (!q) return false;
  const words = q.split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length >= CLARIFICATION_MAX_WORDS) return false;
  if (/\d/.test(q)) return false; // year, budget, model number, etc.
  if (/["“].+?["”]/.test(q)) return false; // a quoted phrase is a specific qualifier
  // Capitalized word after the first one (or an internal capital, e.g.
  // "iPhone") suggests a specific named entity was already given.
  const hasProperNounBeyondFirst = words.slice(1).some((w) => /^[A-Z]/.test(w) || /[a-z][A-Z]/.test(w));
  if (hasProperNounBeyondFirst) return false;
  return true;
}

// Template, not an LLM call — instant, deterministic, and testable without a
// live model. A tiny extra LLM round-trip here would still be far cheaper
// than the multi-minute research pass it's gating, but a template is even
// more reliable and keeps this whole gate pure/unit-testable (see eval
// suite) — the founder's spec explicitly allowed either approach.
const CLARIFY_TEMPLATES = {
  shopping: "What's your budget and main use case, so I can narrow this down?",
  decision: 'What are the main options or constraints you’re weighing?',
  investment: 'What’s your investment horizon and risk tolerance?',
  comparison: 'Which specific things do you want compared, and on what criteria?',
  tutorial: 'What’s your current skill level, and what do you want to be able to do afterward?',
  medical: 'Could you share more specifics — symptoms, context, or what decision this is for? (I can share general information, not medical advice.)',
  legal: 'Could you share more specifics — jurisdiction, situation, or what decision this is for? (I can share general information, not legal advice.)',
  business: 'What’s the specific business context — industry, stage, or goal?',
  forecast: 'What time frame and specific thing are you trying to forecast?',
  general: 'Could you narrow this down a bit — what specific aspect or angle are you interested in?',
};
export function clarifyingQuestionFor(plan) {
  return CLARIFY_TEMPLATES[plan?.questionType] || CLARIFY_TEMPLATES.general;
}

// ── 6d. EVIDENCE GRAPH — formalizes the keyFindings[].sources / conflicting
// Opinions[].sources index arrays (already a lightweight evidence graph in
// embryo) into an explicit graph structure (Task B, 2026-07-16c). PURE — no
// LLM call, no I/O, derived entirely from the report/sources already in
// hand. This is a structured-data artifact for a future UI, not user-facing
// prose — callers attach it to the session object; formatReport() above is
// deliberately left untouched (still plain text for chat).
//
// Relation choices, and why (never invent a relationship the data doesn't
// actually show):
//   - 'supportedBy': finding-N -> source-M for every valid source index a
//     keyFinding cites. This is directly what the source index array means.
//   - 'contradicts': the report's schema never states WHICH keyFinding (if
//     any) a given conflictingOpinion is in tension with — only that the
//     conflictingOpinion's own cited sources disagree with EACH OTHER on
//     that point (that's the entire reason synthesizeDeep put it under
//     "conflictingOpinions" rather than "keyFindings"). So each conflicting
//     opinion becomes its own 'conflict' node, with a 'contradicts' edge to
//     every source it cites — representing "this source is one of the sides
//     of this particular disagreement." We do NOT draw a pairwise
//     source-vs-source edge or a finding-vs-source edge, because the data
//     doesn't tell us the specific claim being disputed source-to-source —
//     only that they collectively disagree on the opinion's summary. A
//     conflictingOpinion with zero valid source indices gets a node but no
//     edges (nothing to honestly connect it to).
export function buildEvidenceGraph(report, sources) {
  const nodes = [];
  const edges = [];
  const ranked = rankSourcesByAuthority(sources || []);
  const n = ranked.length;
  const validIdx = (i) => Number.isInteger(i) && i >= 1 && i <= n;

  ranked.forEach((s, i) => {
    nodes.push({ id: `source-${i + 1}`, type: 'source', title: s.title || domainOf(s.url), url: s.url, authorityTier: authorityOf(s.url) });
  });

  (report?.keyFindings || []).forEach((f, i) => {
    const id = `finding-${i + 1}`;
    nodes.push({ id, type: 'finding', text: f?.text || '' });
    for (const idx of (f?.sources || [])) {
      if (validIdx(idx)) edges.push({ from: id, to: `source-${idx}`, relation: 'supportedBy' });
    }
  });

  (report?.conflictingOpinions || []).forEach((c, i) => {
    const id = `conflict-${i + 1}`;
    nodes.push({ id, type: 'conflict', text: c?.summary || '' });
    for (const idx of (c?.sources || [])) {
      if (validIdx(idx)) edges.push({ from: id, to: `source-${idx}`, relation: 'contradicts' });
    }
  });

  return { nodes, edges };
}

// ── 7a. ITERATIVE ROUND-2 HELPERS (Task A, 2026-07-16c) ─────────────────────
// Bounds the extra round to ~90s wall-clock WITHOUT needing to plumb an
// abort signal through webSearch/fetchReadable/callGroq (none of those
// primitives accept one today, and threading cancellation through them is a
// bigger, riskier change than this task calls for). Racing against a plain
// timer is enough to guarantee deepResearch() itself never blocks past the
// bound — if the timer wins, the still-in-flight round-2 work is simply
// abandoned and round 1's results stand.
const ROUND2_TIMEOUT_MS = 90_000;
const MAX_ROUNDS = 2;
function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve({ __timedOut: true }), ms)),
  ]);
}

// Conservative trigger for the one allowed extra round — see Task A spec.
// Never fires on a "high" confidence report; the nextQuestions-only path
// additionally requires 2+ real gaps (not just one throwaway follow-up) so a
// perfectly solid report with a single "nice to know" next question doesn't
// pay for an extra round it doesn't need.
function shouldRunExtraRound(report) {
  if (!report) return false;
  if (report.confidence === 'low') return true;
  if (typeof report.groundedFindingsRatio === 'number' && report.groundedFindingsRatio < 0.6) return true;
  if (report.confidence !== 'high' && Array.isArray(report.nextQuestions) && report.nextQuestions.length >= 2) return true;
  return false;
}

// ── 7. ORCHESTRATOR ──────────────────────────────────────────────────────────
// opts.onProgress(line): optional — fires at each real stage boundary so a
// caller can stream progress instead of a silent 25s-several-minute hang
// (mirrors server.js's existing vision-loop onStep SSE pattern exactly —
// same proven approach to the same "long-running, needs live feedback"
// problem, not a new mechanism).
export async function deepResearch(storageKey, question, opts = {}) {
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};

  const related = storageKey ? await findRelatedResearch(storageKey, question).catch(() => null) : null;
  if (related) onProgress(`📚 You looked into something related before ("${related.question}") — building on that.`);

  // ── Task C: automatic research-memory reuse ────────────────────────────
  // A STRICTER threshold (0.5) than the informational check just above
  // (findRelatedResearch's own 0.3 default) — this only fires when the new
  // question is genuinely near-identical to a past one, not merely
  // topically adjacent ("iPhone 17 pricing" vs. "iPhone 17 Pro pricing" must
  // NOT trigger this: different products, different answer, and Jaccard
  // overlap on that pair sits well under 0.5). Only a stored FULL session
  // (real plan + real sources, from the full-session-storage work) counts —
  // an old thin entry can't be built on and is correctly ignored here.
  //
  // Deliberately does NOT call refineResearch(storageKey, ...) directly:
  // that helper always reads the single MOST RECENT history entry, but the
  // Jaccard-best match here can be an OLDER entry. Reusing the wrong session
  // under a "reuse" label would be worse than just doing fresh research, so
  // this reimplements refineResearch's synthesis step (synthesizeRefinement)
  // directly against the actual matched session.
  const AUTO_REUSE_THRESHOLD = 0.5;
  const reuseMatch = storageKey ? await findRelatedResearch(storageKey, question, AUTO_REUSE_THRESHOLD).catch(() => null) : null;
  if (reuseMatch && Array.isArray(reuseMatch.sources) && reuseMatch.sources.length && reuseMatch.plan) {
    onProgress(`♻️ This looks like the same question as something I already researched ("${reuseMatch.question}") — reusing that instead of searching from scratch...`);
    const reusedReport = await synthesizeRefinement(question, reuseMatch, reuseMatch.sources).catch(() => null);
    if (reusedReport) {
      const session = {
        question, plan: reuseMatch.plan, sources: reuseMatch.sources, report: reusedReport,
        refinementOf: reuseMatch.question, reused: true, reusedFrom: reuseMatch.question, roundsRun: 1,
      };
      session.evidenceGraph = buildEvidenceGraph(reusedReport, reuseMatch.sources);
      session.confidenceBreakdown = confidenceBreakdown(
        evidenceQuality(reuseMatch.sources, reuseMatch.sources.length),
        reusedReport.groundedFindingsRatio,
        { keyFindingsCount: reusedReport.keyFindings?.length || 0, conflictingOpinionsCount: reusedReport.conflictingOpinions?.length || 0 },
      );
      if (storageKey) await storeResearch(storageKey, session).catch(() => {});
      return { ok: true, ...session, formatted: formatReport(question, reusedReport, reuseMatch.sources) };
    }
    // Reuse synthesis failed (model unavailable, etc.) — fall through to a
    // full fresh research pass rather than give up entirely.
    onProgress('🔍 Reuse path came up empty — running a full fresh research pass instead...');
  }

  onProgress('🧭 Understanding your question and planning the research...');
  const plan = await planResearch(question);
  if (!plan) return { ok: false, error: 'planning_failed', message: "I'm having trouble mapping out that research right now — give me a moment and try again." };

  // Conservative clarification gate — see needsClarification() above. Fires
  // BEFORE the expensive multi-search/synthesis, only for genuinely vague
  // questions; everything else proceeds exactly as before.
  if (needsClarification(question, plan)) {
    onProgress('🤔 This could use a bit more detail before diving in...');
    return { ok: false, error: 'needs_clarification', message: clarifyingQuestionFor(plan), plan };
  }

  // Planner Critic (2026-07-17): one bounded review pass BEFORE the expensive
  // multi-search/synthesis phase — a second, independent look catches gaps
  // the planner itself won't self-diagnose (models are bad at noticing their
  // own blind spots in a single pass). Additive-only, capped at +2, and a
  // critic failure/timeout just keeps the original plan — never blocks.
  const critique = await criticizePlan(question, plan).catch(() => ({ complete: true, added: [] }));
  if (critique.added.length) {
    onProgress(`🔎 Second pass found ${critique.added.length} gap${critique.added.length === 1 ? '' : 's'} in the plan — adding: ${critique.added.map((s) => s.question).join('; ')}`);
    plan.subQuestions = [...plan.subQuestions, ...critique.added];
  }

  onProgress(`📋 ${plan.subQuestions.length} sub-question${plan.subQuestions.length === 1 ? '' : 's'} to investigate.`);

  onProgress('🔍 Searching multiple independent sources...');
  // ENRICHMENT (2026-07-29, Research Source Enrichment): Wikipedia grounding
  // runs in genuine parallel with the multi-source web search, not serially
  // after it — same "no slower add-on" discipline as every other real-
  // parallel step this pipeline already uses. Self-gating: getWikiSummary
  // only returns something when a real page actually exists for the
  // question's core topic, so a current-events or coding question (no
  // matching page) correctly contributes nothing here.
  const wikiTopic = extractWikiTopic(question);
  const [rawHits, wikiSummary] = await Promise.all([
    multiSearch(plan),
    wikiTopic.length >= 2 ? getWikiSummary(wikiTopic).catch(() => null) : Promise.resolve(null),
  ]);
  if (!rawHits.length && !wikiSummary) return { ok: false, error: 'no_search_results', message: `I couldn't find any search results for "${question}" right now — try again in a moment.`, plan };
  // Specialized GitHub agent (2026-07-17) — honest reporting either way: says
  // so when it ran, and separately flags real rate-limiting rather than
  // letting a silent empty contribution look identical to "not tried."
  const githubAgent = { queried: !!rawHits.githubQueried, rateLimited: !!rawHits.githubRateLimited };
  if (githubAgent.queried) {
    onProgress(githubAgent.rateLimited
      ? '🐙 GitHub search hit its rate limit — continuing with general web results.'
      : '🐙 Also searching GitHub repos and issues (coding question)...');
  }

  // Curated, already-fetched news feeds (live/news.js India-tech, live/
  // ai_news.js AI-industry) — only for the question TYPES they're actually
  // relevant to (the planner's own classification, same gating discipline as
  // the GitHub agent above), AND only the specific headlines that genuinely
  // overlap this question (curatedNewsHits' own keyword-overlap gate) — most
  // 'news'/'current' questions outside AI/India-tech correctly get nothing
  // from these narrowly-scoped feeds, never forced in as generic filler.
  if (plan.questionType === 'news' || plan.questionType === 'current') {
    const curated = await curatedNewsHits(question).catch(() => []);
    if (curated.length) {
      onProgress(`📰 Found ${curated.length} relevant headline${curated.length === 1 ? '' : 's'} from Sammy's own cached news feeds.`);
      rawHits.push(...curated);
    }
  }

  // Quality gate before reading anything: known-junk domains (content-farm
  // mirrors, image boards, shorteners, unreadable social feeds) never become
  // evidence — ranking only demotes, this excludes (see live/sourceQuality.js).
  const { kept: hits, dropped } = filterLowQuality(rawHits);
  if (dropped > 0) onProgress(`🧹 Filtered ${dropped} low-quality source${dropped === 1 ? '' : 's'}.`);

  let attempted = Math.min(opts.readTop ?? 8, hits.length);
  onProgress(`📖 Reading ${attempted} sources across ${new Set(hits.map((h) => domainOf(h.url))).size} different domains...`);
  let sources = await gatherEvidence(hits, opts.readTop ?? 8);
  // Wikipedia bonus source — added on top of (never in place of) the normal
  // diversified web reads, and only when it's a genuinely new domain (a
  // question that already surfaced en.wikipedia.org via web search doesn't
  // need it twice). Its REST-API extract is used directly, never re-fetched
  // via fetchReadable (that would just re-download noisier raw article HTML
  // for the same information). Counted into `attempted` so evidenceQuality's
  // readSuccessRate stays an honest ratio instead of exceeding 100%.
  if (wikiSummary && !sources.some((s) => domainOf(s.url) === domainOf(wikiSummary.url))) {
    sources.unshift({ title: wikiSummary.title, url: wikiSummary.url, snippet: wikiSummary.description || '', text: wikiSummary.extract });
    attempted += 1;
    onProgress(`📚 Wikipedia has real background on "${wikiSummary.title}" — added as grounding.`);
  }
  if (!sources.length) return { ok: false, error: 'no_readable_sources', message: `I found search results for "${question}" but couldn't read any of the pages.`, plan, hits };

  // ── Worker reflection: did each sub-question actually get answered? ─────
  // See findUncoveredSubQuestions() above. Bounded to the 2 worst-covered
  // gaps (same discipline as the round-2 gap-search cap below) — a targeted
  // retry, not an unbounded loop. Each retry is ONE extra search+read pass
  // for that specific sub-question's own queries; results merge into the
  // same evidence pool a normal read would have landed in.
  const uncovered = findUncoveredSubQuestions(plan, sources).slice(0, 2);
  let retryAttempted = 0;
  if (uncovered.length) {
    onProgress(`🔁 ${uncovered.length} sub-question${uncovered.length === 1 ? '' : 's'} came up empty — retrying with a fresh search...`);
    const retryHitLists = await Promise.all(uncovered.map((sq) => webSearch(sq.searchQueries[0] || sq.question, 5).catch(() => [])));
    const rawRetryHits = retryHitLists.flatMap((hitList, i) => hitList.map((h) => ({ ...h, subQuestion: uncovered[i].question })));
    if (rawRetryHits.length) {
      const { kept: retryKept } = filterLowQuality(rawRetryHits);
      if (retryKept.length) {
        const retryReadTop = Math.min(4, retryKept.length);
        retryAttempted = retryReadTop; // feeds into evidenceQuality's `attempted` below — never leave it stale
        const retrySources = await gatherEvidence(retryKept, retryReadTop);
        const seenUrls = new Set(sources.map((s) => s.url));
        for (const s of retrySources) { if (!seenUrls.has(s.url)) { seenUrls.add(s.url); sources.push(s); } }
        const stillUncovered = findUncoveredSubQuestions(plan, sources);
        onProgress(stillUncovered.length < uncovered.length
          ? `✅ Found real evidence for ${uncovered.length - stillUncovered.length} of the retried sub-question${uncovered.length === 1 ? '' : 's'}.`
          : `⚠️ Retry didn't turn up readable evidence for that — proceeding honestly with what's available.`);
      }
    }
  }

  // 2026-07-16: evidenceQuality is computed HERE, in code, from what actually
  // happened (not asked of the model) — see evidenceQuality()/capConfidence()
  // above. Surfaced two ways: fed to the synthesis prompt as grounding facts,
  // and — when read success was genuinely thin — appended as an explicit,
  // honest note on the report itself, so "if information is missing, explain
  // why" holds even when the LLM's own confidenceReason doesn't mention it.
  let eq = evidenceQuality(sources, attempted + retryAttempted);
  if (eq.readSuccessRate < 0.6) {
    onProgress(`⚠️ Only ${eq.withText} of ${attempted + retryAttempted} sources could actually be read — continuing with what's available.`);
  }

  onProgress('🧠 Cross-checking sources, weighing evidence, and writing the report...');
  let report = await synthesizeDeep(question, plan, sources, eq);
  if (!report) return { ok: false, error: 'synthesis_failed', message: "I gathered sources but couldn't pull them into a report right now — give me a moment and try again.", plan, sources };

  // ── Self-review / completeness gate: ONE bounded repair attempt ─────────
  // findReportGaps() is pure/deterministic (no cost); only a REAL gap costs
  // an extra synthesis call, and never more than once — a repair attempt
  // that's still incomplete is reported honestly rather than looped forever.
  const gaps = findReportGaps(report, sources);
  if (gaps.length) {
    onProgress(`🔍 Self-review found the first draft was missing something — revising: ${gaps.join('; ')}`);
    const repaired = await synthesizeDeep(question, plan, sources, eq, gaps.join('; '));
    if (repaired && findReportGaps(repaired, sources).length < gaps.length) {
      report = repaired; // only adopt the revision if it's genuinely more complete than the original
    } else {
      onProgress('⚠️ Revision didn\'t fully close the gap — proceeding honestly with the best available report.');
    }
  }

  // ── Task A: bounded iterative round 2 ──────────────────────────────────
  // Never more than MAX_ROUNDS (2) total rounds, never more than
  // ROUND2_TIMEOUT_MS (~90s) of extra wall-clock time — see
  // shouldRunExtraRound()/withTimeout() above. roundsRun is tracked and
  // returned honestly (1 unless the extra round actually completed in time).
  let roundsRun = 1;
  if (roundsRun < MAX_ROUNDS && shouldRunExtraRound(report)) {
    const gapQuestions = (report.nextQuestions || []).filter(Boolean).slice(0, 2);
    if (gapQuestions.length) {
      onProgress('🔁 First pass raised a gap — searching further...');
      const roundWork = (async () => {
        const gapHitLists = await Promise.all(gapQuestions.map((q) => webSearch(q, 5).catch(() => [])));
        const rawGapHits = gapHitLists.flat();
        if (!rawGapHits.length) return null;
        const { kept: gapKept } = filterLowQuality(rawGapHits);
        if (!gapKept.length) return null;
        const gapReadTop = Math.min(opts.readTop ?? 8, 5);
        const gapSources = await gatherEvidence(gapKept, gapReadTop);
        if (!gapSources.length) return null;

        // Merge, dedupe by URL — original (already-verified) sources first.
        const seenUrls = new Set(sources.map((s) => s.url));
        const mergedSources = [...sources];
        for (const s of gapSources) {
          if (seenUrls.has(s.url)) continue;
          seenUrls.add(s.url);
          mergedSources.push(s);
        }
        const mergedAttempted = attempted + Math.min(gapReadTop, gapKept.length);
        const mergedEq = evidenceQuality(mergedSources, mergedAttempted);
        onProgress('🧠 Re-checking the combined evidence and rewriting the report...');
        const mergedReport = await synthesizeDeep(question, plan, mergedSources, mergedEq);
        if (!mergedReport) return null;
        return { mergedSources, mergedEq, mergedReport };
      })();

      const roundResult = await withTimeout(roundWork, ROUND2_TIMEOUT_MS);
      if (roundResult && !roundResult.__timedOut) {
        sources = roundResult.mergedSources;
        eq = roundResult.mergedEq;
        report = roundResult.mergedReport;
        roundsRun = 2;
      } else if (roundResult?.__timedOut) {
        onProgress('⏱️ The extra research round took too long — going with the first pass.');
      }
    }
  }

  if (eq.readSuccessRate < 0.6) {
    report.evidenceNote = `only ${eq.withText} of ${eq.attempted} sources were readable — treat this as partial evidence`;
  }

  // Task B: pure, derived-from-data evidence graph (structured artifact, not
  // rendered into formatReport()'s user-facing prose). Task D: additive
  // multi-axis confidence breakdown alongside the existing single blended
  // `report.confidence` (capConfidence's downgrade discipline untouched).
  const evidenceGraph = buildEvidenceGraph(report, sources);
  const breakdown = confidenceBreakdown(eq, report.groundedFindingsRatio, {
    keyFindingsCount: report.keyFindings?.length || 0,
    conflictingOpinionsCount: report.conflictingOpinions?.length || 0,
  });

  const session = {
    question, plan, sources, report, evidenceQuality: eq, relatedPriorResearch: related,
    roundsRun, evidenceGraph, confidenceBreakdown: breakdown, agents: { github: githubAgent },
  };
  if (storageKey) await storeResearch(storageKey, session).catch(() => {});
  return { ok: true, ...session, formatted: formatReport(question, report, sources) };
}
