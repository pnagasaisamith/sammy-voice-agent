// ─────────────────────────────────────────────────────────────────────────────
// core/intelligence/indexers/fileIndexer.js — FileIndexer (Indexer interface,
// per 17-LOCAL-INTELLIGENCE-ARCHITECTURE.md).
//
// Indexes Desktop/Documents/Downloads (+ OneDrive if present) into 'file' and
// 'folder' Entity kinds. Reuses the SAME bounds/root-folder philosophy as
// agent/actionEngine.js's searchUserFiles() (SEARCH_ROOTS/MAX_DEPTH/
// MAX_SCANNED/TIME_BUDGET_MS, read there first) rather than inventing
// different limits — but this is a genuinely different operation (build a
// full index of everything vs. filter-search for one query), so it's a real
// reimplementation of the walk, not an import, per the architecture doc's
// "reuse the traversal LOGIC where sensible" framing.
//
// Bound, always: this must never become an unbounded full-disk crawl. Same
// caps as the existing live search (depth 4, 4000 entries scanned, 4s time
// budget PER ROOT) — reasonable for a background indexer since it isn't
// blocking an interactive request, and consistent with a value already
// proven safe in production for the same folders.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'fs';
import path from 'path';

export const id = 'file';

const SEARCH_ROOTS = ['Desktop', 'Documents', 'Downloads'];
const MAX_DEPTH = 4;
const MAX_SCANNED_PER_ROOT = 4000;
const TIME_BUDGET_MS_PER_ROOT = 4000;

export function oneDriveRoot() {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (!home) return null;
  const candidate = path.join(home, 'OneDrive');
  try { return fs.statSync(candidate).isDirectory() ? candidate : null; } catch { return null; }
}

// Founder Vision rebuild (2026-07-17), Phase 5 — Memory Confirmation's
// folder-exclusion toggles: a directory is excluded if its path starts with
// any of the user's chosen exclude paths (case-insensitive — Windows paths
// aren't case-sensitive). Checked once per directory the walk is ABOUT to
// enter, not per-file, so an excluded folder's entire subtree is skipped
// without wasting a single readdir call on it.
function isExcluded(dir, excludeDirs) {
  if (!excludeDirs || !excludeDirs.length) return false;
  const d = dir.toLowerCase();
  return excludeDirs.some((ex) => ex && d.startsWith(String(ex).toLowerCase()));
}

function walkRoot(rootDir, sinceMs, out, excludeDirs) {
  if (!rootDir || isExcluded(rootDir, excludeDirs)) return;
  const started = Date.now();
  let scanned = 0;
  function walk(dir, depth) {
    if (depth > MAX_DEPTH || scanned > MAX_SCANNED_PER_ROOT || Date.now() - started > TIME_BUDGET_MS_PER_ROOT) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (scanned > MAX_SCANNED_PER_ROOT || Date.now() - started > TIME_BUDGET_MS_PER_ROOT) return;
      scanned++;
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '$RECYCLE.BIN') continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory() && isExcluded(full, excludeDirs)) continue;
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (e.isDirectory()) {
        if (!sinceMs || st.mtimeMs > sinceMs) {
          out.push({ id: `folder:${full}`, kind: 'folder', displayName: e.name, target: full, aliases: [e.name], source: 'indexed', lastSeen: st.mtimeMs });
        }
        walk(full, depth + 1);
      } else {
        if (!sinceMs || st.mtimeMs > sinceMs) {
          out.push({ id: `file:${full}`, kind: 'file', displayName: e.name, target: full, aliases: [e.name, path.parse(e.name).name], source: 'indexed', lastSeen: st.mtimeMs });
        }
      }
    }
  }
  walk(rootDir, 0);
}

// refresh(sinceMs?, opts?) -> Entity[]. Incremental: when sinceMs is given,
// only entities whose mtime is newer are returned (an unchanged file/folder
// is skipped, not re-emitted) — real incremental support, not just accepting
// the param and ignoring it. opts.excludeDirs (Founder Vision rebuild,
// 2026-07-17) — OPTIONAL, additive: every existing call site that doesn't
// pass it scans exactly as before.
export async function refresh(sinceMs, opts = {}) {
  const excludeDirs = opts.excludeDirs || [];
  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (!home) return [];
  const out = [];
  for (const rel of SEARCH_ROOTS) walkRoot(path.join(home, rel), sinceMs, out, excludeDirs);
  const od = oneDriveRoot();
  if (od) walkRoot(od, sinceMs, out, excludeDirs);
  return out;
}

// Ranked "recent files" subset — sorted by mtime, files only (not folders).
export function recentFiles(entities, limit = 20) {
  return entities.filter((e) => e.kind === 'file').sort((a, b) => b.lastSeen - a.lastSeen).slice(0, limit);
}

export function isStale(lastRefreshMs) {
  return !lastRefreshMs || (Date.now() - lastRefreshMs) > 15 * 60 * 1000; // files change more often than apps — 15min TTL
}
