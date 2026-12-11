// ─────────────────────────────────────────────────────────────────────────────
// core/intelligence/indexers/bookmarkIndexer.js — BookmarkIndexer (Indexer
// interface, per 17-LOCAL-INTELLIGENCE-ARCHITECTURE.md).
//
// Chrome and Edge (Chromium family) store bookmarks as a real, readable JSON
// tree at ...\User Data\Default\Bookmarks — verified against THIS machine's
// actual file before writing this (Chrome not installed here; Edge's real
// file has {roots: {bookmark_bar, other, synced}, each a folder node with
// children[] of {type:'url'|'folder', name, url, children?}}). If neither
// browser's file exists/is readable, this returns [] honestly — never
// fabricates bookmarks that don't exist.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'fs';
import path from 'path';

export const id = 'bookmark';

function bookmarkFiles() {
  const local = process.env.LOCALAPPDATA || '';
  if (!local) return [];
  return [
    ['chrome', path.join(local, 'Google', 'Chrome', 'User Data', 'Default', 'Bookmarks')],
    ['edge', path.join(local, 'Microsoft', 'Edge', 'User Data', 'Default', 'Bookmarks')],
  ];
}

function walkNode(node, browser, out, now) {
  if (!node) return;
  if (node.type === 'url' && node.url) {
    out.push({
      id: `bookmark:${browser}:${node.guid || node.id || node.url}`,
      kind: 'bookmark',
      displayName: node.name || node.url,
      target: node.url,
      aliases: [node.name].filter(Boolean),
      source: 'indexed',
      lastSeen: now,
    });
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) walkNode(child, browser, out, now);
  }
}

export async function refresh(_sinceMs) {
  const now = Date.now();
  const out = [];
  for (const [browser, file] of bookmarkFiles()) {
    let json;
    try { json = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; } // honest skip — not installed/readable
    const roots = json?.roots || {};
    for (const rootName of Object.keys(roots)) walkNode(roots[rootName], browser, out, now);
  }
  // Dedupe by URL across browsers/folders (the same site bookmarked in both
  // Chrome and Edge, or in multiple folders, should resolve to one entity).
  const seen = new Map();
  for (const e of out) {
    const key = e.target;
    if (!seen.has(key)) seen.set(key, e);
  }
  return [...seen.values()];
}

export function isStale(lastRefreshMs) {
  return !lastRefreshMs || (Date.now() - lastRefreshMs) > 30 * 60 * 1000; // bookmarks change rarely — 30min TTL
}
