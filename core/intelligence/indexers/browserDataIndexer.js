// ─────────────────────────────────────────────────────────────────────────────
// core/intelligence/indexers/browserDataIndexer.js — BrowserDataIndexer
// (Indexer interface, per 17-LOCAL-INTELLIGENCE-ARCHITECTURE.md).
//
// Founder directive (2026-07-16): Sammy should understand references like
// "open the PDF I downloaded from Gmail yesterday." Two REAL, keyless,
// on-disk data sources every Chromium browser already writes make that
// possible — no API, no extension, no new dependency:
//
// 1. Bookmarks — Chrome/Edge/Brave each keep a JSON tree at
//    ...\User Data\Default\Bookmarks. bookmarkIndexer.js (sibling file, NOT
//    modified here) already parses Chrome+Edge into kind:'bookmark'
//    entities. This is a SECOND, additive source: it also reads Brave (which
//    bookmarkIndexer.js does not), and dedupes against bookmarkIndexer.js's
//    own output by URL so the two indexers never emit the same bookmark
//    twice — verified by calling bookmarkIndexer.refresh() directly rather
//    than guessing at overlap.
//
// 2. Downloaded-file origin — Windows stamps every internet-downloaded file
//    with an NTFS Alternate Data Stream named Zone.Identifier, containing
//    (when the browser recorded it) HostUrl=/ReferrerUrl= lines: real,
//    per-file, no API. Read via PowerShell's `Get-Content -Stream
//    Zone.Identifier` (fs has no ADS support). Verified against THIS real
//    machine before writing the parser: of 285 real files in the real
//    Downloads folder, 101 carry a Zone.Identifier stream with a populated
//    HostUrl/ReferrerUrl line (real observed data, not assumed — see the
//    build report for the exact numbers). These entities get kind:'file'
//    (same kind fileIndexer.js emits, so they flow through the SAME
//    resolution path) plus two EXTRA fields, sourceHost/downloadedAt, that
//    only entities from THIS indexer carry — entityResolver.js's
//    resolveByFilter() uses them.
//
// 3. Browser history — Chrome's History file is SQLite and is LOCKED while
//    the browser runs. This repo has no SQLite driver in package.json
//    (checked: no better-sqlite3, no sql.js) and this codebase's discipline
//    is ₹0/no new packages without an explicit reason — so history reading
//    is DELIBERATELY SKIPPED here, not faked with a broken parser. If a
//    driver is ever added, a `historyEntities()` sibling function should
//    follow the same "copy first, never touch a live-locked file" rule
//    described in the build task.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as bookmarkIndexer from './bookmarkIndexer.js';

export const id = 'browserdata';

const pexecFile = promisify(execFile);
// Same PS_EXE resolution strategy as agent/actionEngine.js (full path +
// execFile, bypassing cmd.exe) — duplicated locally rather than imported
// since actionEngine.js doesn't export it and this task must not touch that
// file.
const PS_EXE = process.env.SystemRoot
  ? `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
  : 'powershell.exe';

// ── 1. Bookmarks (Brave + safety-net re-parse of chrome/edge, deduped) ──────
function bookmarkFiles() {
  const local = process.env.LOCALAPPDATA || '';
  if (!local) return [];
  return [
    ['chrome', path.join(local, 'Google', 'Chrome', 'User Data', 'Default', 'Bookmarks')],
    ['edge', path.join(local, 'Microsoft', 'Edge', 'User Data', 'Default', 'Bookmarks')],
    ['brave', path.join(local, 'BraveSoftware', 'Brave-Browser', 'User Data', 'Default', 'Bookmarks')],
  ];
}

const BOOKMARK_MAX_DEPTH = 6; // bounded recursion, per the build task
function walkBookmarkNode(node, browser, depth, out, now) {
  if (!node || depth > BOOKMARK_MAX_DEPTH) return;
  if (node.type === 'url' && node.url) {
    out.push({
      id: `bookmark:browserdata:${browser}:${node.guid || node.id || node.url}`,
      kind: 'bookmark',
      displayName: node.name || node.url,
      target: node.url,
      aliases: [node.name].filter(Boolean),
      source: 'indexed',
      lastSeen: now,
    });
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) walkBookmarkNode(child, browser, depth + 1, out, now);
  }
}

async function bookmarkEntities() {
  const now = Date.now();
  const out = [];
  for (const [browser, file] of bookmarkFiles()) {
    let json;
    try { json = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; } // honest skip — not installed/readable
    const roots = json?.roots || {};
    for (const rootName of Object.keys(roots)) walkBookmarkNode(roots[rootName], browser, 0, out, now);
  }
  if (!out.length) return [];
  // Dedupe by URL against bookmarkIndexer.js's OWN real output — never
  // fabricate overlap by assumption, actually call it and compare.
  let already;
  try { already = await bookmarkIndexer.refresh(); } catch { already = []; }
  const seenUrls = new Set(already.map((e) => e.target));
  const deduped = [];
  for (const e of out) {
    if (seenUrls.has(e.target)) continue;
    seenUrls.add(e.target); // also dedupe within this pass (same URL bookmarked in 2 folders/browsers)
    deduped.push(e);
  }
  return deduped;
}

// ── 2. Downloads with origin (Zone.Identifier ADS) ──────────────────────────
// Same bounded-walk discipline as fileIndexer.js, scoped to Downloads only.
const DL_MAX_DEPTH = 4;
const DL_MAX_SCANNED = 2000;
const DL_TIME_BUDGET_MS = 4000;
// Bound the PowerShell round trip itself — never check an unbounded number
// of files in one call. Newest files first: most likely what a "yesterday's
// download" query cares about, and if the list is truncated by the cap it's
// the OLDEST candidates that get dropped, not the most relevant ones.
const MAX_ZONE_CHECK = 600;
// Real machine testing (2026-07-16) found a single -EncodedCommand batch of
// ~650 real Downloads paths fails outright with spawn ENAMETOOLONG — Windows
// caps the argument Node hands to CreateProcess. Chunking keeps each spawn's
// encoded argument comfortably under that limit while still amortizing the
// ~300-600ms-per-spawn cost across many files per call, not one.
const ZONE_CHUNK_SIZE = 150;
const ZONE_PS_TIMEOUT_MS = 8000; // per chunk
const ZONE_TOTAL_BUDGET_MS = 20000; // across all chunks combined

function walkDownloads(root) {
  const out = [];
  const started = Date.now();
  let scanned = 0;
  // Two-pass per directory: collect THIS directory's own files fully before
  // descending into any subdirectory. Real-machine testing (2026-07-16)
  // found a naive single-pass depth-first walk (file-or-recurse interleaved
  // in one loop) lets one large early subfolder (e.g. an extracted zip)
  // exhaust the whole MAX_SCANNED budget before ever reaching sibling files
  // in the SAME top-level directory — exactly the directly-downloaded files
  // a "PDF I downloaded" query cares about most, versus their much-less-
  // relevant extracted contents several levels deep.
  function walk(dir, depth) {
    if (depth > DL_MAX_DEPTH || scanned > DL_MAX_SCANNED || Date.now() - started > DL_TIME_BUDGET_MS) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const subdirs = [];
    for (const e of entries) {
      if (scanned > DL_MAX_SCANNED || Date.now() - started > DL_TIME_BUDGET_MS) return;
      scanned++;
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '$RECYCLE.BIN') continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { subdirs.push(full); continue; }
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      out.push({ full, name: e.name, mtimeMs: st.mtimeMs });
    }
    for (const sub of subdirs) {
      if (scanned > DL_MAX_SCANNED || Date.now() - started > DL_TIME_BUDGET_MS) return;
      walk(sub, depth + 1);
    }
  }
  walk(root, 0);
  return out;
}

// Build a PowerShell script that reads Zone.Identifier for a BATCH of paths
// in one process spawn (spawning powershell.exe per-file would cost
// ~300-600ms x hundreds of files — far outside any sane budget). Paths are
// passed as a JSON array inside a single-quoted (literal, non-interpolating)
// here-string, so Windows path backslashes and any odd filename characters
// survive intact through ConvertFrom-Json without PowerShell quoting rules
// ever touching them.
function buildZoneScript(paths) {
  const json = JSON.stringify(paths);
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$json = @'",
    json,
    "'@",
    '$paths = $json | ConvertFrom-Json',
    'if ($paths -isnot [System.Array]) { $paths = @($paths) }',
    '$results = New-Object System.Collections.ArrayList',
    'foreach ($p in $paths) {',
    '  $lines = Get-Content -LiteralPath $p -Stream Zone.Identifier -ErrorAction SilentlyContinue',
    '  if ($lines) {',
    "    $hostUrl = [string](($lines | Where-Object { $_ -match '^HostUrl=' }) -replace '^HostUrl=', '')",
    "    $refUrl = [string](($lines | Where-Object { $_ -match '^ReferrerUrl=' }) -replace '^ReferrerUrl=', '')",
    '    if ($hostUrl -or $refUrl) {',
    '      [void]$results.Add([PSCustomObject]@{ path = $p; hostUrl = $hostUrl; referrerUrl = $refUrl })',
    '    }',
    '  }',
    '}',
    "if ($results.Count -eq 0) { Write-Output '[]' } else { ConvertTo-Json -InputObject $results -Compress }",
  ].join('\n');
}

async function runPsScript(script, timeoutMs) {
  // -EncodedCommand (base64 UTF-16LE) sidesteps every quoting hazard a
  // multi-line -Command string would hit — same approach used for the
  // scheduled-alarm script in agent/actionEngine.js.
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const { stdout } = await pexecFile(
    PS_EXE,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    { timeout: timeoutMs, windowsHide: true, maxBuffer: 10 * 1024 * 1024 }
  );
  return stdout;
}

// Fetch Zone.Identifier data for a (possibly large) list of paths, chunked
// into safely-sized PowerShell spawns. One chunk failing/timing out (e.g. a
// path with a locked stream, or a slow single call) doesn't abort the rest
// — this returns whatever real data it collected within the overall budget,
// never throws, and never silently returns nothing just because one chunk
// had a problem.
async function fetchZoneDataBatched(paths) {
  const started = Date.now();
  const byPath = new Map();
  for (let i = 0; i < paths.length; i += ZONE_CHUNK_SIZE) {
    if (Date.now() - started > ZONE_TOTAL_BUDGET_MS) break; // bounded overall — stop, return the honest partial
    const chunk = paths.slice(i, i + ZONE_CHUNK_SIZE);
    const script = buildZoneScript(chunk);
    let stdout;
    try { stdout = await runPsScript(script, ZONE_PS_TIMEOUT_MS); } catch { continue; }
    let parsed;
    try { parsed = JSON.parse((stdout || '').trim() || '[]'); } catch { continue; }
    const arr = Array.isArray(parsed) ? parsed : [parsed];
    for (const r of arr) { if (r && r.path) byPath.set(r.path, r); }
  }
  return byPath;
}

function extractHost(urlStr) {
  if (!urlStr) return null;
  try { return new URL(urlStr).hostname || null; } catch { return null; }
}

async function downloadEntities(sinceMs) {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (!home) return [];
  const downloadsRoot = path.join(home, 'Downloads');
  let candidates;
  try { candidates = walkDownloads(downloadsRoot); } catch { return []; }
  if (sinceMs) candidates = candidates.filter((c) => c.mtimeMs > sinceMs);
  if (!candidates.length) return [];
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const capped = candidates.slice(0, MAX_ZONE_CHECK);
  const byPath = await fetchZoneDataBatched(capped.map((c) => c.full));
  const out = [];
  for (const c of capped) {
    const r = byPath.get(c.full);
    if (!r) continue;
    const host = extractHost(r.hostUrl) || extractHost(r.referrerUrl);
    if (!host) continue;
    out.push({
      id: `file:downloaded:${c.full}`,
      kind: 'file',
      displayName: c.name,
      target: c.full,
      aliases: [c.name, path.parse(c.name).name],
      source: 'indexed',
      lastSeen: c.mtimeMs,
      // Extra fields beyond the standard Entity shape — deliberate, per the
      // build task, so resolveByFilter() can answer "downloaded from gmail" /
      // "downloaded yesterday" queries.
      sourceHost: host,
      downloadedAt: c.mtimeMs,
    });
  }
  return out;
}

// refresh(sinceMs?) -> Entity[]. Bookmarks are always re-parsed in full (the
// file is small and bookmarkIndexer.js does the same); downloads honor
// sinceMs for incremental re-scans, same philosophy as fileIndexer.js.
export async function refresh(sinceMs) {
  const [bookmarks, downloads] = await Promise.all([
    bookmarkEntities().catch(() => []),
    downloadEntities(sinceMs).catch(() => []),
  ]);
  return [...bookmarks, ...downloads];
}

export function isStale(lastRefreshMs) {
  return !lastRefreshMs || (Date.now() - lastRefreshMs) > 20 * 60 * 1000; // between file's 15min and bookmark's 30min TTL — this covers both
}
