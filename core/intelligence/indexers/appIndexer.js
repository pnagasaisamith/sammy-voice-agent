// ─────────────────────────────────────────────────────────────────────────────
// core/intelligence/indexers/appIndexer.js — AppIndexer (Indexer interface,
// per 17-LOCAL-INTELLIGENCE-ARCHITECTURE.md).
//
// Two sources, merged: (1) the existing, tuned APPS/SITES tables in
// agent/actionEngine.js (~90/~70 entries) as source:'seed' entities — reused,
// not duplicated (Rule Zero); (2) a live Windows Start Menu scan (.lnk
// shortcuts, both the machine-wide and per-user Programs folders) for real
// installed apps NOT already covered by the seed tables, as source:'indexed'.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'fs';
import path from 'path';
import { APPS, SITES } from '../../../agent/actionEngine.js';

export const id = 'app';

// 2026-07-16 (production audit): machine-wide Start Menu root derived from
// the ProgramData env var, not a hardcoded "C:\ProgramData" — correct on any
// system drive / relocated-ProgramData setup; the literal is only the
// last-resort default when the env var is somehow absent.
const START_MENU_DIRS = [
  path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
  process.env.APPDATA ? path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs') : null,
].filter(Boolean);

// Bounded recursive walk — Start Menu is normally 2-3 levels deep, but a
// hard depth+count cap keeps this safe against any pathological structure
// (matches this codebase's existing discipline of never doing an unbounded
// filesystem crawl — see FileIndexer's own documented bound).
const MAX_DEPTH = 6;
const MAX_ENTRIES = 5000;
function walkLnk(dir, depth, out) {
  if (depth > MAX_DEPTH || out.length >= MAX_ENTRIES) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (out.length >= MAX_ENTRIES) return;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkLnk(full, depth + 1, out);
    else if (e.isFile() && /\.lnk$/i.test(e.name)) out.push(full);
  }
}

function seedEntities() {
  const now = Date.now();
  const out = [];
  for (const [alias, target] of Object.entries(APPS)) {
    out.push({ id: `app:${alias}`, kind: 'app', displayName: alias, target, aliases: [alias], source: 'seed', lastSeen: now });
  }
  for (const [alias, target] of Object.entries(SITES)) {
    out.push({ id: `website:${alias}`, kind: 'website', displayName: alias, target, aliases: [alias], source: 'seed', lastSeen: now });
  }
  return out;
}

function startMenuEntities(seededNames) {
  const now = Date.now();
  const lnkPaths = [];
  for (const dir of START_MENU_DIRS) walkLnk(dir, 0, lnkPaths);
  const out = [];
  const seenNames = new Set(); // dedupe machine-wide vs per-user duplicates of the same shortcut name
  for (const full of lnkPaths) {
    const displayName = path.basename(full, '.lnk');
    const key = displayName.toLowerCase();
    if (seededNames.has(key) || seenNames.has(key)) continue;
    seenNames.add(key);
    out.push({ id: `app:lnk:${key}`, kind: 'app', displayName, target: full, aliases: [displayName], source: 'indexed', lastSeen: now });
  }
  return out;
}

// refresh(sinceMs?) -> Entity[]. Start Menu scanning is cheap enough (a few
// thousand files at most) that "incremental" here means re-scanning but only
// returning entities whose backing .lnk file's mtime is newer than sinceMs
// PLUS the full seed set (seed entities have no filesystem mtime to compare,
// so they're always included — they're static data, re-including them is
// free). A genuinely huge Start Menu would need real incremental tracking;
// documented as a real bound, not silently unbounded.
export async function refresh(sinceMs) {
  const seed = seedEntities();
  const seededNames = new Set(seed.map((e) => e.displayName.toLowerCase()));
  let indexed = startMenuEntities(seededNames);
  if (sinceMs) {
    indexed = indexed.filter((e) => {
      try { return fs.statSync(e.target).mtimeMs > sinceMs; } catch { return true; } // can't stat -> include, don't silently drop
    });
  }
  return [...seed, ...indexed];
}

export function isStale(lastRefreshMs) {
  return !lastRefreshMs || (Date.now() - lastRefreshMs) > 60 * 60 * 1000; // apps rarely change — 1hr TTL
}
