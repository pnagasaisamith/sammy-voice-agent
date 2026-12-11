// ─────────────────────────────────────────────────────────────────────────────
// core/intelligence/indexers/driveIndexer.js — DriveIndexer (Indexer
// interface, per 17-LOCAL-INTELLIGENCE-ARCHITECTURE.md).
//
// Founder directive (2026-07-16): Sammy should index USB drives, network
// drives, cloud drives, external SSDs, and mounted folders — not just the
// fixed Desktop/Documents/Downloads/dev-folder set fileIndexer.js and
// devIndexer.js already cover on the system drive. This indexer enumerates
// EVERY mounted volume dynamically (`Get-Volume`, zero hardcoded drive
// letters — a documented existing violation lives in devIndexer.js's
// sysDrive/home-relative folder list from an earlier pass; that is left AS
// IS per the build task, this is purely additive) and, for every volume
// OTHER than the system drive (already fully covered by fileIndexer.js /
// devIndexer.js), runs a bounded scan for the same four kinds those two
// indexers already own: 'file', 'folder', 'gitRepo', 'vscodeWorkspace' — just
// reaching drive letters neither of them ever looks at.
//
// Removable/network volumes get shallower depth + a smaller entry cap, and
// EVERY drive's scan races against its own hard wall-clock timeout via
// Promise.race. That's deliberate, not just belt-and-suspenders: the
// sibling indexers bound their walks with an in-loop `Date.now()` check
// inside a SYNCHRONOUS fs.readdirSync/statSync call, which works fine for a
// local disk but does NOT protect against a genuinely hung network path —
// Node can't re-check the clock until the blocking syscall returns, so a
// stalled network share could block the walk (and everything sharing that
// thread) far longer than the intended budget. Using fs.promises here means
// a timed-out drive scan is simply abandoned (its promise never resolves,
// but nothing downstream waits on it) instead of hanging refresh().
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'fs/promises';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

export const id = 'drive'; // emits 'file' | 'folder' | 'gitRepo' | 'vscodeWorkspace'

const pexecFile = promisify(execFile);
const PS_EXE = process.env.SystemRoot
  ? `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
  : 'powershell.exe';
const ENUM_TIMEOUT_MS = 5000;

// Enumerate every mounted volume that has a drive letter — this naturally
// covers USB drives, external SSDs, and mapped network/cloud drives (a
// synced folder like OneDrive/Google Drive that mounts as a regular folder
// under the user's home directory is already covered by fileIndexer.js; a
// drive letter is the case that ISN'T, and this is what covers it for real).
// Get-Volume is preferred (real DriveType); Get-PSDrive is a fallback that
// always exists and always includes the system drive; SystemDrive env var
// is the last-resort fallback so this NEVER throws into the caller.
export async function enumerateVolumes() {
  try {
    const { stdout } = await pexecFile(
      PS_EXE,
      ['-NoProfile', '-NonInteractive', '-Command',
        'Get-Volume | Where-Object { $_.DriveLetter } | Select-Object DriveLetter, FileSystemLabel, DriveType | ConvertTo-Json -Compress'],
      { timeout: ENUM_TIMEOUT_MS, windowsHide: true }
    );
    const out = normalizeVolumeJson(stdout, (v) => ({
      driveLetter: String(v.DriveLetter || '').toUpperCase(),
      label: v.FileSystemLabel || '',
      driveType: v.DriveType || 'Unknown',
    }));
    if (out.length) return out;
    throw new Error('empty');
  } catch {
    try {
      const { stdout } = await pexecFile(
        PS_EXE,
        ['-NoProfile', '-NonInteractive', '-Command',
          'Get-PSDrive -PSProvider FileSystem | Select-Object Name | ConvertTo-Json -Compress'],
        { timeout: ENUM_TIMEOUT_MS, windowsHide: true }
      );
      const out = normalizeVolumeJson(stdout, (v) => ({ driveLetter: String(v.Name || '').toUpperCase(), label: '', driveType: 'Unknown' }));
      if (out.length) return out;
      throw new Error('empty');
    } catch {
      const sys = (process.env.SystemDrive || 'C:').replace(':', '').toUpperCase();
      return [{ driveLetter: sys, label: '', driveType: 'Fixed' }]; // honest last resort, not a fabricated list
    }
  }
}

function normalizeVolumeJson(stdout, mapFn) {
  let parsed;
  try { parsed = JSON.parse((stdout || '').trim() || '[]'); } catch { return []; }
  const arr = Array.isArray(parsed) ? parsed : [parsed]; // ConvertTo-Json on a single result isn't array-wrapped in PS 5.1
  return arr.filter(Boolean).map(mapFn).filter((v) => v.driveLetter);
}

function isConservativeType(driveType) {
  return driveType === 'Removable' || driveType === 'Network';
}

const SCAN_BUDGET_MS = { conservative: 4000, normal: 6000 };
const SCAN_DEPTH = { conservative: 2, normal: 3 };
const SCAN_MAX_ENTRIES = { conservative: 800, normal: 2000 };
const SKIP_NAMES = new Set(['node_modules', '$RECYCLE.BIN', 'System Volume Information']);

// Same exclusion semantics as fileIndexer.js's isExcluded (Founder Vision
// rebuild, 2026-07-17, Phase 5) — a path is excluded if it starts with any
// of the user's chosen exclude paths, checked once per directory before the
// walk enters it.
function isExcluded(dir, excludeDirs) {
  if (!excludeDirs || !excludeDirs.length) return false;
  const d = dir.toLowerCase();
  return excludeDirs.some((ex) => ex && d.startsWith(String(ex).toLowerCase()));
}

async function scanDriveInner(rootDir, opts, deadline, excludeDirs) {
  const out = [];
  let scanned = 0;
  async function walk(dir, depth) {
    if (depth > opts.depth || scanned > opts.maxEntries || Date.now() > deadline || isExcluded(dir, excludeDirs)) return;
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    let isGitRepo = false, isVscodeProject = false;
    for (const e of entries) {
      if (e.name === '.git') isGitRepo = true;
      if (e.name === '.vscode') isVscodeProject = true;
    }
    const now = Date.now();
    if (isGitRepo) {
      out.push({ id: `gitRepo:drive:${dir}`, kind: 'gitRepo', displayName: path.basename(dir) || dir, target: dir, aliases: [path.basename(dir) || dir], source: 'indexed', lastSeen: now });
    }
    if (isVscodeProject) {
      out.push({ id: `vscodeWorkspace:drive:folder:${dir}`, kind: 'vscodeWorkspace', displayName: path.basename(dir) || dir, target: dir, aliases: [path.basename(dir) || dir], source: 'indexed', lastSeen: now });
    }
    for (const e of entries) {
      if (scanned > opts.maxEntries || Date.now() > deadline) return;
      scanned++;
      if (e.name.startsWith('.') || SKIP_NAMES.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (isExcluded(full, excludeDirs)) continue; // excluded — don't index it OR recurse into it
        out.push({ id: `folder:drive:${full}`, kind: 'folder', displayName: e.name, target: full, aliases: [e.name], source: 'indexed', lastSeen: now });
        if (isGitRepo) continue; // don't recurse into a found repo's own subfolders — same discipline as devIndexer.js
        await walk(full, depth + 1);
      } else if (e.isFile()) {
        let st;
        try { st = await fs.stat(full); } catch { continue; }
        out.push({ id: `file:drive:${full}`, kind: 'file', displayName: e.name, target: full, aliases: [e.name, path.parse(e.name).name], source: 'indexed', lastSeen: st.mtimeMs });
        if (/\.code-workspace$/i.test(e.name)) {
          out.push({ id: `vscodeWorkspace:drive:${full}`, kind: 'vscodeWorkspace', displayName: path.parse(e.name).name, target: full, aliases: [path.parse(e.name).name], source: 'indexed', lastSeen: st.mtimeMs });
        }
      }
    }
  }
  await walk(rootDir, 0);
  return out;
}

// Scan one drive, racing against a hard wall-clock timeout. If the drive is
// unreachable, disconnected, or simply slow past its budget, this resolves
// to [] — it never throws into the caller and never blocks the other
// drives' scans (each drive gets its OWN Promise.race, run in parallel).
async function scanDriveBounded(driveLetter, driveType, excludeDirs) {
  const conservative = isConservativeType(driveType);
  const budgetMs = conservative ? SCAN_BUDGET_MS.conservative : SCAN_BUDGET_MS.normal;
  const opts = {
    depth: conservative ? SCAN_DEPTH.conservative : SCAN_DEPTH.normal,
    maxEntries: conservative ? SCAN_MAX_ENTRIES.conservative : SCAN_MAX_ENTRIES.normal,
  };
  const rootDir = `${driveLetter}:\\`;
  if (isExcluded(rootDir, excludeDirs)) return []; // the whole drive was excluded — nothing to scan
  const deadline = Date.now() + budgetMs;
  const timeoutGuard = new Promise((resolve) => setTimeout(() => resolve([]), budgetMs + 250));
  try {
    return await Promise.race([scanDriveInner(rootDir, opts, deadline, excludeDirs), timeoutGuard]);
  } catch {
    return []; // unreachable/errored drive — silent skip, per the build task
  }
}

// opts.excludeDirs (Founder Vision rebuild, 2026-07-17, Phase 5) — OPTIONAL,
// additive: every existing call site that doesn't pass it scans exactly as
// before.
export async function refresh(_sinceMs, opts = {}) {
  const excludeDirs = opts.excludeDirs || [];
  let volumes;
  try { volumes = await enumerateVolumes(); } catch { volumes = []; }
  const sysDrive = (process.env.SystemDrive || 'C:').replace(':', '').toUpperCase();
  // The system drive's real content is already fully covered by
  // fileIndexer.js (Desktop/Documents/Downloads/OneDrive) and devIndexer.js
  // (dev-folder roots) — re-walking it here would be pure duplication for
  // zero new coverage. This indexer's whole purpose is the OTHER volumes.
  const others = volumes.filter((v) => v.driveLetter !== sysDrive);
  if (!others.length) return []; // nothing beyond the system drive on this machine — honest empty, not fabricated
  const results = await Promise.all(others.map((v) => scanDriveBounded(v.driveLetter, v.driveType, excludeDirs)));
  return results.flat();
}

export function isStale(lastRefreshMs) {
  return !lastRefreshMs || (Date.now() - lastRefreshMs) > 15 * 60 * 1000; // same TTL as devIndexer.js/fileIndexer.js
}
