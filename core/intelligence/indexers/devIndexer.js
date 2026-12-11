// ─────────────────────────────────────────────────────────────────────────────
// core/intelligence/indexers/devIndexer.js — DevIndexer: gitRepo + vscodeWorkspace
// Entity kinds from ONE file (per 17-LOCAL-INTELLIGENCE-ARCHITECTURE.md, which
// explicitly allows either shape — combined here since both scan largely the
// same directory tree and share a bounded-walk helper).
//
// Verified against THIS real machine before writing the detection strategy:
// VS Code/Cursor's storage.json `backupWorkspaces.folders` was EMPTY here
// (real observed state, not assumed) — so that alone would give poor real
// results. Detection instead prioritizes signals that are reliably present:
// (1) .code-workspace files, (2) folders containing a .vscode/ directory
// (a strong "this is a VS Code project" signal), (3) opportunistically reads
// storage.json's backupWorkspaces.folders too, when it IS populated, since
// that's real data worth using when available.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'fs';
import path from 'path';

export const id = 'dev'; // emits BOTH 'gitRepo' and 'vscodeWorkspace' kind entities

const MAX_DEPTH = 4;
const MAX_SCANNED = 6000;
const TIME_BUDGET_MS = 5000;

function devRoots() {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const roots = [];
  if (home) roots.push(path.join(home, 'Desktop'), path.join(home, 'Documents'));
  // Common dev-folder locations — only include ones that actually exist on
  // THIS machine. 2026-07-16 (production audit): drive letter derived from
  // SystemDrive instead of a hardcoded "C:" (a machine with Windows on D:
  // would silently miss every root), and the same conventional folder names
  // are ALSO checked under the user's home directory (~/Projects, ~/dev, …)
  // — many users keep projects there rather than at the drive root. Every
  // candidate is existence-checked, so nonexistent ones cost one stat call.
  const sysDrive = (process.env.SystemDrive || 'C:') + '\\';
  const DEV_FOLDER_NAMES = ['Projects', 'dev', 'code', 'repos', 'src', 'workspace'];
  const candidates = DEV_FOLDER_NAMES.flatMap((name) => [
    path.join(sysDrive, name),
    ...(home ? [path.join(home, name)] : []),
  ]);
  for (const c of candidates) {
    try { if (fs.statSync(c).isDirectory()) roots.push(c); } catch { /* doesn't exist here, skip */ }
  }
  return roots;
}

function scan(roots) {
  const gitRepos = [];
  const vscodeWorkspaces = [];
  const now = Date.now();
  const started = Date.now();
  let scanned = 0;

  function walk(dir, depth) {
    if (depth > MAX_DEPTH || scanned > MAX_SCANNED || Date.now() - started > TIME_BUDGET_MS) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    let isGitRepo = false, isVscodeProject = false;
    for (const e of entries) {
      if (e.name === '.git') isGitRepo = true;
      if (e.name === '.vscode') isVscodeProject = true;
      if (e.isFile() && /\.code-workspace$/i.test(e.name)) {
        const full = path.join(dir, e.name);
        vscodeWorkspaces.push({ id: `vscodeWorkspace:${full}`, kind: 'vscodeWorkspace', displayName: path.parse(e.name).name, target: full, aliases: [path.parse(e.name).name], source: 'indexed', lastSeen: now });
      }
    }
    if (isGitRepo) {
      gitRepos.push({ id: `gitRepo:${dir}`, kind: 'gitRepo', displayName: path.basename(dir), target: dir, aliases: [path.basename(dir)], source: 'indexed', lastSeen: now });
    }
    if (isVscodeProject) {
      // Emitted even when the same folder is ALSO a gitRepo — a distinct
      // vscodeWorkspace entity so "open my editor for X" resolves via the
      // workspace kind specifically, not only the gitRepo kind.
      vscodeWorkspaces.push({ id: `vscodeWorkspace:folder:${dir}`, kind: 'vscodeWorkspace', displayName: path.basename(dir), target: dir, aliases: [path.basename(dir)], source: 'indexed', lastSeen: now });
    }
    // Don't recurse INTO a found git repo (a repo's own subfolders are
    // implementation detail, not separate projects) — but DO continue
    // scanning siblings/other branches of the tree.
    if (isGitRepo) return;
    for (const e of entries) {
      if (scanned > MAX_SCANNED || Date.now() - started > TIME_BUDGET_MS) return;
      scanned++;
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      if (e.isDirectory()) walk(path.join(dir, e.name), depth + 1);
    }
  }

  for (const root of roots) walk(root, 0);
  return { gitRepos, vscodeWorkspaces };
}

// Opportunistic: real data from VS Code/Cursor's own recent-folders list,
// when it's actually populated (verified this machine's current state has
// it EMPTY, so this is a bonus signal, not the primary detection strategy).
function fromEditorStorage() {
  const out = [];
  const now = Date.now();
  const appdata = process.env.APPDATA;
  if (!appdata) return out;
  for (const editor of ['Code', 'Cursor']) {
    const storagePath = path.join(appdata, editor, 'User', 'globalStorage', 'storage.json');
    try {
      const j = JSON.parse(fs.readFileSync(storagePath, 'utf8'));
      const folders = j?.backupWorkspaces?.folders || [];
      for (const f of folders) {
        const uri = f?.folderUri || f;
        if (typeof uri !== 'string') continue;
        const localPath = uri.startsWith('file:///') ? decodeURIComponent(uri.replace('file:///', '')) : uri;
        out.push({ id: `vscodeWorkspace:recent:${localPath}`, kind: 'vscodeWorkspace', displayName: path.basename(localPath), target: localPath, aliases: [path.basename(localPath)], source: 'indexed', lastSeen: now });
      }
    } catch { /* not present/readable on this machine right now — honest skip, not an error */ }
  }
  return out;
}

export async function refresh(_sinceMs) {
  const { gitRepos, vscodeWorkspaces } = scan(devRoots());
  const fromStorage = fromEditorStorage();
  // Dedupe vscodeWorkspaces by target path (folder-scan + storage.json could
  // both surface the same real project).
  const seen = new Set();
  const merged = [];
  for (const e of [...vscodeWorkspaces, ...fromStorage]) {
    if (seen.has(e.target)) continue;
    seen.add(e.target);
    merged.push(e);
  }
  return [...gitRepos, ...merged];
}

export function isStale(lastRefreshMs) {
  return !lastRefreshMs || (Date.now() - lastRefreshMs) > 15 * 60 * 1000; // projects come/go — 15min TTL, same as files
}
