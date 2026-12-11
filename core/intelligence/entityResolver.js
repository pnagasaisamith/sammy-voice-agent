// ─────────────────────────────────────────────────────────────────────────────
// core/intelligence/entityResolver.js — EntityResolver + LocalSearchEngine
// (per 17-LOCAL-INTELLIGENCE-ARCHITECTURE.md). The orchestration layer: tries
// AliasStore (a taught mapping, confidence 1.0), then an exact match against
// the in-memory-materialized indexer output, then FuzzyMatchEngine, then a
// LIVE (not stale-index) local-search fallback for files/folders specifically
// — a brand-new file created since the last background refresh should still
// resolve, not silently miss. Never immediately fails: always returns ranked
// alternatives when nothing is confident enough to auto-resolve.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'fs';
import path from 'path';
import * as aliasStore from './aliasStore.js';
import { match, rank } from './fuzzyMatch.js';
import * as appIndexer from './indexers/appIndexer.js';
import * as fileIndexer from './indexers/fileIndexer.js';
import * as devIndexer from './indexers/devIndexer.js';
import * as bookmarkIndexer from './indexers/bookmarkIndexer.js';
import * as browserDataIndexer from './indexers/browserDataIndexer.js';
import * as driveIndexer from './indexers/driveIndexer.js';

const INDEXERS = [appIndexer, fileIndexer, devIndexer, bookmarkIndexer, browserDataIndexer, driveIndexer];

// In-memory materialization of each indexer's output — separate concern from
// the wave-2 CacheLayer (which caches whole resolve() CALLS); this is just
// "don't re-scan the filesystem on every resolve() within the same process."
// Each indexer's own isStale() policy governs re-refresh.
const _entityCache = new Map(); // indexer.id -> { entities, lastRefresh }

async function getEntities(kinds) {
  const wanted = kinds?.length ? INDEXERS.filter((idx) => kinds.some((k) => indexerCoversKind(idx.id, k))) : INDEXERS;
  const all = [];
  for (const idx of wanted) {
    let cached = _entityCache.get(idx.id);
    if (!cached || idx.isStale(cached.lastRefresh)) {
      const entities = await idx.refresh();
      cached = { entities, lastRefresh: Date.now() };
      _entityCache.set(idx.id, cached);
    }
    all.push(...cached.entities);
  }
  return kinds?.length ? all.filter((e) => kinds.includes(e.kind)) : all;
}

function indexerCoversKind(indexerId, kind) {
  if (indexerId === 'app') return kind === 'app' || kind === 'website';
  if (indexerId === 'file') return kind === 'file' || kind === 'folder';
  if (indexerId === 'dev') return kind === 'gitRepo' || kind === 'vscodeWorkspace';
  if (indexerId === 'bookmark') return kind === 'bookmark';
  // browserDataIndexer emits TWO kinds from one indexer id: bookmark
  // entities (Brave + dedupe-against-bookmarkIndexer safety net) AND file
  // entities (downloads with sourceHost/downloadedAt) — mapped by id, not by
  // kind value, matching this function's existing convention.
  if (indexerId === 'browserdata') return kind === 'file' || kind === 'bookmark';
  // driveIndexer covers the same four kinds fileIndexer/devIndexer already
  // own, just for volumes other than the system drive.
  if (indexerId === 'drive') return kind === 'file' || kind === 'folder' || kind === 'gitRepo' || kind === 'vscodeWorkspace';
  return false;
}

// Thin, exported wrapper over the internal cache-aware getEntities() —
// Founder Vision rebuild (2026-07-17): the onboarding Live Demo (Phase 6)
// and Knowledge Graph (Phase 7) both need direct read access to what's
// already been indexed, without going through resolve()'s alias/fuzzy/
// live-search matching machinery (they want the raw entity set, not a
// best-match-for-one-query lookup). Reuses the exact same cache resolve()
// itself reads from — never a second index.
export async function getEntitiesByKind(kinds) {
  return getEntities(kinds);
}

// LocalSearchEngine — a LIVE, query-filtered scan of the same folders
// FileIndexer covers, for when the in-memory index is stale/missing a
// brand-new file. Same bounds philosophy as agent/actionEngine.js's
// searchUserFiles() (this module's own sibling, fileIndexer.js, already
// documents why: depth 4 / 4000 scanned / 4s budget, proven safe for these
// folders in production).
const LIVE_SEARCH_ROOTS = ['Desktop', 'Documents', 'Downloads'];
const LIVE_MAX_DEPTH = 4;
const LIVE_MAX_SCANNED = 4000;
const LIVE_TIME_BUDGET_MS = 4000;
function localSearch(query) {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const q = query.toLowerCase();
  if (!home || q.length < 2) return [];
  const out = [];
  const started = Date.now();
  let scanned = 0;
  function walk(dir, depth) {
    if (depth > LIVE_MAX_DEPTH || scanned > LIVE_MAX_SCANNED || Date.now() - started > LIVE_TIME_BUDGET_MS) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (scanned > LIVE_MAX_SCANNED || Date.now() - started > LIVE_TIME_BUDGET_MS) return;
      scanned++;
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const full = path.join(dir, e.name);
      if (e.name.toLowerCase().includes(q)) {
        out.push({
          id: `${e.isDirectory() ? 'folder' : 'file'}:${full}`,
          kind: e.isDirectory() ? 'folder' : 'file',
          displayName: e.name, target: full, aliases: [e.name], source: 'indexed', lastSeen: Date.now(),
        });
      }
      if (e.isDirectory()) walk(full, depth + 1);
    }
  }
  for (const root of LIVE_SEARCH_ROOTS) walk(path.join(home, root), 0);
  return out;
}

export async function resolve(storageKey, query, opts = {}) {
  const q = String(query || '').trim();
  if (!q) return { entity: null, confidence: 0, alternatives: [], resolvedVia: 'none' };

  // 1. AliasStore — a taught mapping is authoritative.
  const learned = storageKey ? await aliasStore.get(storageKey, q) : null;
  if (learned) return { entity: learned, confidence: 1.0, alternatives: [], resolvedVia: 'alias' };

  const entities = await getEntities(opts.kinds);
  const qLower = q.toLowerCase();

  // 2. Exact match (displayName or any alias, case-insensitive).
  const exact = entities.find((e) => e.displayName.toLowerCase() === qLower || e.aliases.some((a) => a.toLowerCase() === qLower));
  if (exact) return { entity: exact, confidence: 0.95, alternatives: [], resolvedVia: 'exact-index' };

  // 3. Fuzzy match across displayNames + aliases.
  const nameToEntity = new Map();
  for (const e of entities) { nameToEntity.set(e.displayName, e); for (const a of e.aliases) if (!nameToEntity.has(a)) nameToEntity.set(a, e); }
  const candidateNames = [...nameToEntity.keys()];
  const fuzzy = match(q, candidateNames);
  if (fuzzy) {
    const entity = nameToEntity.get(fuzzy.match);
    const confidence = Math.max(0.5, 0.9 - fuzzy.distance * 0.15);
    return { entity, confidence, alternatives: [], resolvedVia: 'fuzzy' };
  }

  // 4. LIVE local-search fallback (files/folders only — a genuinely new file
  // the background index hasn't caught up to yet). Never immediately fail.
  // opts.liveSearch===false lets a caller that already runs its OWN live
  // scan on a miss (search_files -> searchUserFiles()) skip this step —
  // added 2026-07-16 after benchmarking found a miss here costs ~180ms, and
  // search_files' pre-check would otherwise pay that AND then still run its
  // legacy scan right after, doubling real scan cost on every miss for zero
  // benefit (the alias/exact/fuzzy steps above already ran either way).
  if (opts.liveSearch !== false && (!opts.kinds || opts.kinds.includes('file') || opts.kinds.includes('folder'))) {
    const live = localSearch(q);
    if (live.length === 1) return { entity: live[0], confidence: 0.7, alternatives: [], resolvedVia: 'local-search' };
    if (live.length > 1) return { entity: null, confidence: 0, alternatives: live.slice(0, 5), resolvedVia: 'local-search' };
  }

  // 5. Nothing confident anywhere — ranked "did you mean" alternatives, never a bare failure.
  const ranked = rank(q, candidateNames, { limit: 5 });
  const alternatives = ranked.map((r) => nameToEntity.get(r.candidate)).filter(Boolean);
  return { entity: null, confidence: 0, alternatives, resolvedVia: 'none' };
}

// Real-machine testing (2026-07-16) found plain substring matching does NOT
// satisfy the "sourceHostContains:'gmail' should match mail.google.com"
// requirement — "gmail" is literally not a substring of "mail.google.com".
// A small static alias table for well-known services whose brand name
// doesn't appear verbatim in their real hostname closes that gap — still
// keyless/offline, just a lookup table, not an API call. Extend as more
// real sourceHost values are observed in the wild.
const HOST_ALIASES = {
  gmail: ['gmail.com', 'mail.google.com'],
  google: ['google.com', 'mail.google.com', 'drive.google.com', 'docs.google.com', 'googleusercontent.com'],
  drive: ['drive.google.com'],
  outlook: ['outlook.com', 'outlook.live.com', 'outlook.office.com', 'live.com'],
  yahoo: ['yahoo.com', 'mail.yahoo.com'],
  github: ['github.com', 'githubusercontent.com', 'codeload.github.com'],
  dropbox: ['dropbox.com', 'dropboxusercontent.com'],
  onedrive: ['onedrive.live.com', '1drv.ms', 'sharepoint.com'],
};
function hostMatches(sourceHost, wantHostLower) {
  const host = sourceHost.toLowerCase();
  if (host.includes(wantHostLower)) return true;
  const aliases = HOST_ALIASES[wantHostLower];
  return aliases ? aliases.some((frag) => host.includes(frag)) : false;
}

// resolveByFilter — a structured QUERY PRIMITIVE for file lookups that
// resolve() (name/alias matching) can't express, like "the PDF downloaded
// from Gmail yesterday": filter by extension (fileType:'pdf'), by a
// (alias-aware) match on the sourceHost field browserDataIndexer.js's
// download entities carry (sourceHostContains:'gmail' matches
// 'mail.google.com' via HOST_ALIASES above), and by a downloadedAt/lastSeen
// time window (sinceMs/untilMs — the CALLER computes what "yesterday" means
// as a timestamp range; this just filters). Sorted newest-first, capped to
// 10 — same "never a bare unranked dump" discipline resolve() already
// follows for its alternatives. This module builds the primitive only;
// wiring an actual natural-language trigger ("open the PDF I downloaded
// from Gmail yesterday" -> a resolveByFilter call) into
// actionEngine.js/reason.js is explicitly a separate, later pass.
//
// storageKey is accepted for interface symmetry with resolve() (and so a
// future pass can layer per-user learned filters/AliasStore overrides in
// without an interface change) — the current filter logic itself is
// storageKey-independent.
export async function resolveByFilter(storageKey, opts = {}) {
  const { fileType, sourceHostContains, sinceMs, untilMs } = opts;
  const entities = await getEntities(['file']);
  const wantExt = fileType ? String(fileType).replace(/^\./, '').toLowerCase() : null;
  const wantHost = sourceHostContains ? String(sourceHostContains).toLowerCase() : null;
  const filtered = entities.filter((e) => {
    if (wantExt) {
      const ext = path.extname(e.target || e.displayName || '').replace(/^\./, '').toLowerCase();
      if (ext !== wantExt) return false;
    }
    if (wantHost) {
      if (!e.sourceHost || !hostMatches(e.sourceHost, wantHost)) return false;
    }
    const ts = e.downloadedAt ?? e.lastSeen;
    if (sinceMs != null && !(ts >= sinceMs)) return false;
    if (untilMs != null && !(ts <= untilMs)) return false;
    return true;
  });
  filtered.sort((a, b) => (b.downloadedAt ?? b.lastSeen) - (a.downloadedAt ?? a.lastSeen));
  return filtered.slice(0, 10);
}

// ── resolveWithVisionFallback — the last rung of the resolution waterfall
// (Founder Vision rebuild, Section 2, 2026-07-17): alias -> exact/fuzzy/
// local-search (all of that is resolve() above, UNCHANGED) -> vision. Auto-
// learn on the first three rungs already exists and is live today —
// agent/actionEngine.js's open_app and search_files call sites already call
// learningEngine.js's recordConfirmation() on a fuzzy/local-search resolve(),
// so that half of "figure it out once, remember forever" was already real
// before this pass. What was genuinely missing: when resolve() comes back
// with NOTHING confident (resolvedVia === 'none'), there was no next rung —
// the caller just got a "did you mean" list or an honest miss. This adds
// exactly that missing rung, as a NEW opt-in wrapper — resolve() itself is
// untouched, so every existing caller (open_app, search_files, the
// call_this/teach-alias flow) keeps its exact current behavior unless it
// explicitly switches to this function.
//
// The executionEngine.js import is LAZY/dynamic on purpose: a static top-level
// import here would create a real cycle (executionEngine.js already imports
// agent/actionEngine.js, which imports THIS file) — deferring the import to
// call time avoids that without needing to restructure either module.
export async function resolveWithVisionFallback(storageKey, query, opts = {}) {
  const result = await resolve(storageKey, query, opts);
  if (result.entity || opts.allowVisionFallback === false) return result;

  const q = String(query || '').trim();
  if (!q || !storageKey) return result;

  try {
    // defaultExecuteStep, NOT runUniversalGoal: we already know exactly which
    // capability we want (vision), so this skips runUniversalGoal's own
    // understand()-driven planning stage entirely — passing a "vision: ..."
    // string to runUniversalGoal would just hand it to the planner as a raw
    // natural-language message, which does NOT reliably recognize a
    // pre-formed command prefix as a direct dispatch instruction (caught
    // live: a naive first version returned in ~30ms, far too fast for a real
    // screen capture + vision call, because the planner short-circuited it
    // instead of ever reaching the vision dispatcher).
    const { defaultExecuteStep } = await import('../executionEngine.js');
    const goal = await defaultExecuteStep(
      `vision: look at the screen and figure out what "${q}" refers to — identify the specific app, window, file, or on-screen element, and report exactly what it is`,
      storageKey,
      {},
    );
    if (!goal?.ok) return result; // honest miss — never fabricate an entity from a failed vision pass

    const entity = {
      id: `vision:${q}:${Date.now()}`,
      kind: opts.kinds?.[0] || 'app',
      displayName: q,
      target: goal.message,
      aliases: [q],
      source: 'vision',
      lastSeen: Date.now(),
    };
    // Same automatic, unconditional learn as every other successful rung —
    // a vision-resolved entity earns the SAME "remember forever" treatment,
    // not a lesser one just because it came from the slower fallback.
    try { await aliasStore.learn(storageKey, q, entity); } catch { /* best-effort, never blocks a real success */ }
    return { entity, confidence: 0.6, alternatives: result.alternatives, resolvedVia: 'vision', learned: true };
  } catch {
    return result; // execution engine unavailable/errored — fall back to the honest resolve() miss
  }
}

// Exposed for the CacheLayer / verification wave — invalidate the in-memory
// materialization (e.g. right after LearningEngine teaches a new alias, or
// for tests that need a clean slate).
export function _clearEntityCache() { _entityCache.clear(); }

// Exposed for BackgroundIntelligence (wave 4): proactively refresh any
// indexer whose isStale() says so, INTO THIS MODULE'S OWN _entityCache — the
// exact same cache resolve() reads from. Without this, background refresh
// would need its own separate cache (duplicated state, and a live resolve()
// call would still pay the cold-refresh cost the first time after
// staleness). Returns which indexer ids were actually refreshed (empty array
// = everything was already warm, nothing to do — the common case).
// ── Folder exclusions (Founder Vision rebuild, 2026-07-17, Phase 5) — the
// Memory Confirmation screen's toggle state. PROCESS-WIDE, matching the
// index itself (_entityCache above is process-wide, not per-user — correct
// for a single local install, the only deployment shape this matters for
// today). server.js loads any PERSISTED exclusion list (via the existing
// uiStore, see the /api/onboarding/exclusions route) into this at boot and
// whenever the user changes it — backgroundRefresh.js's periodic warmAll()
// then picks it up automatically with zero code change on its end, since
// warmAll() below defaults to these when no explicit opts.excludeDirs is given.
let _excludedDirs = [];
export function setExcludedDirs(dirs) { _excludedDirs = Array.isArray(dirs) ? dirs.filter(Boolean) : []; }
export function getExcludedDirs() { return _excludedDirs.slice(); }

// Full, non-incremental re-scan of the folder-walking indexers (file, drive)
// under a NEW exclusion list — a REPLACEMENT of their cache entries, not a
// merge (warmAll()'s incremental merge is the wrong semantic here: excluding
// a folder must make its previously-indexed contents actually disappear,
// not just stop new entries from that folder appearing). Returns real counts
// per indexer so the caller can report exactly what changed.
export async function rescanWithExclusions(excludeDirs) {
  setExcludedDirs(excludeDirs);
  const targets = INDEXERS.filter((idx) => idx.id === 'file' || idx.id === 'drive');
  const results = {};
  for (const idx of targets) {
    const entities = await idx.refresh(null, { excludeDirs: _excludedDirs });
    _entityCache.set(idx.id, { entities, lastRefresh: Date.now() });
    results[idx.id] = entities.length;
  }
  return results;
}

// opts.onProgress({id, count, skipped}) — OPTIONAL, additive (Founder Vision
// rebuild, 2026-07-17): the onboarding background-scan screen needs REAL,
// per-indexer counts as they land, not a fake progress bar. Every existing
// caller (backgroundRefresh.js's periodic tick) calls warmAll() with no
// args and is byte-identical to before — onProgress defaults to a no-op.
// opts.skipIndexerIds — OPTIONAL: respects a user's "File System" permission
// decline (see core/personalization.js's hasPermission) by skipping the
// file/drive indexers entirely rather than scanning anyway and just hiding
// the result — a declined permission must mean the scan didn't happen, not
// that it happened invisibly.
export async function warmAll(opts = {}) {
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const skip = new Set(opts.skipIndexerIds || []);
  // Defaults to the persisted Phase 5 exclusion list when the caller doesn't
  // pass its own — this is what makes backgroundRefresh.js's periodic
  // no-args warmAll() automatically respect the user's folder-exclusion
  // choices with zero change on its end.
  const excludeDirs = opts.excludeDirs || _excludedDirs;
  const refreshed = [];
  for (const idx of INDEXERS) {
    if (skip.has(idx.id)) { onProgress({ id: idx.id, count: 0, skipped: true, reason: 'permission_declined' }); continue; }
    const cached = _entityCache.get(idx.id);
    if (cached && !idx.isStale(cached.lastRefresh)) { onProgress({ id: idx.id, count: cached.entities.length, skipped: true, reason: 'fresh' }); continue; }
    const entities = await idx.refresh(cached?.lastRefresh, { excludeDirs });
    let finalCount;
    if (cached && entities.length) {
      // Incremental refresh only returns NEW/changed entities — merge, don't
      // replace, or a background tick would silently drop everything the
      // indexer didn't re-emit this pass.
      const merged = new Map(cached.entities.map((e) => [e.id, e]));
      for (const e of entities) merged.set(e.id, e);
      const mergedEntities = [...merged.values()];
      _entityCache.set(idx.id, { entities: mergedEntities, lastRefresh: Date.now() });
      finalCount = mergedEntities.length;
    } else {
      _entityCache.set(idx.id, { entities, lastRefresh: Date.now() });
      finalCount = entities.length;
    }
    refreshed.push(idx.id);
    onProgress({ id: idx.id, count: finalCount, skipped: false });
  }
  return refreshed;
}
