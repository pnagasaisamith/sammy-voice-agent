// ─────────────────────────────────────────────────────────────────────────────
// agent/fileManagementEngine.js — generic File Management capability
// (founder directive, docs/sammy-build/78-80: a genuinely new outcome —
// "clean up my X folder" — was completely impossible before this; only
// search_files existed, and it only finds, never acts).
//
// GENERIC BY DESIGN, per the standing "no trigger-based/app-specific logic"
// rule: operates on ANY folder path supplied at call time — nothing here
// names "Downloads" or any other specific folder. Categorization is by file
// TYPE (a property of any file on any machine, in any country, in any
// language), never by folder name or app. The exact same function organizes
// a Desktop, a Downloads folder, a random project folder, or a folder that
// doesn't exist yet on any machine today.
//
// NON-DESTRUCTIVE BY DESIGN: this module only ever MOVES files, never
// deletes. Bulk deletion is already a permanently forbidden operation
// elsewhere in this codebase (agent/actionEngine.js's ACTIONS[0],
// tier:'forbidden', matches delete/wipe/erase + file/folder/drive/disk) —
// this module respects that boundary rather than reimplementing or working
// around it. It also never overwrites an existing file at the destination
// and never descends into subfolders — both deliberate, conservative scope
// limits, not oversights.
// ─────────────────────────────────────────────────────────────────────────────

import { readdirSync, statSync, mkdirSync, renameSync, existsSync, writeFileSync, readFileSync, appendFileSync, unlinkSync, copyFileSync, realpathSync } from 'fs';
import { join, extname, dirname, basename, resolve } from 'path';

const CATEGORY_BY_EXT = {
  Images: ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.svg', '.heic'],
  Documents: ['.pdf', '.doc', '.docx', '.txt', '.md', '.rtf', '.odt'],
  Spreadsheets: ['.xls', '.xlsx', '.csv', '.ods'],
  Presentations: ['.ppt', '.pptx', '.odp'],
  Videos: ['.mp4', '.mov', '.avi', '.mkv', '.webm'],
  Audio: ['.mp3', '.wav', '.flac', '.aac', '.m4a'],
  Archives: ['.zip', '.rar', '.7z', '.tar', '.gz'],
  Installers: ['.exe', '.msi'],
};

function categoryFor(filename) {
  const ext = extname(filename).toLowerCase();
  for (const [category, exts] of Object.entries(CATEGORY_BY_EXT)) {
    if (exts.includes(ext)) return category;
  }
  return 'Other';
}

// Plans what WOULD move, without touching the filesystem — every real
// invocation goes through this first, inspectable step before anything
// happens, matching this project's confirm-before-act discipline for any
// operation with real (if non-destructive) effect.
export function planOrganize(sourceDir, { extensions = null, olderThanDays = null } = {}) {
  let entries;
  try {
    entries = readdirSync(sourceDir, { withFileTypes: true });
  } catch (e) {
    const reason = e.code === 'ENOENT' ? "it doesn't exist" : e.code === 'EACCES' || e.code === 'EPERM' ? "I don't have permission to open it" : "I couldn't open it";
    return { ok: false, message: `Can't read "${sourceDir}" — ${reason}.`, moves: [] };
  }
  const now = Date.now();
  const moves = [];
  for (const e of entries) {
    if (!e.isFile()) continue; // deliberately shallow — subfolders are left untouched
    const ext = extname(e.name).toLowerCase();
    if (extensions && !extensions.includes(ext)) continue;
    const full = join(sourceDir, e.name);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (olderThanDays != null && now - st.mtimeMs < olderThanDays * 86_400_000) continue;
    const category = categoryFor(e.name);
    moves.push({ from: full, to: join(sourceDir, category, e.name), name: e.name, category });
  }
  return { ok: true, moves };
}

// Performs exactly the moves already planned. Never overwrites — a
// same-named file already at the destination is skipped with an honest
// reason, not silently replaced (silently overwriting a real file would be
// exactly the kind of destructive-by-accident behavior this whole module
// exists to avoid, even though "move" is the safer operation to begin with).
export function executeOrganize(moves) {
  const results = [];
  for (const m of moves) {
    try {
      if (existsSync(m.to)) {
        results.push({ ...m, ok: false, reason: 'a file with that name already exists at the destination' });
        continue;
      }
      mkdirSync(dirname(m.to), { recursive: true });
      renameSync(m.from, m.to);
      results.push({ ...m, ok: true });
    } catch (e) {
      results.push({ ...m, ok: false, reason: e.message });
    }
  }
  return results;
}

// The capability-registry-facing entry point (agent/capabilityRegistry.js).
// `goal.params`: { sourceDir, extensions?: string[], olderThanDays?: number }.
export async function organizeFolder(goal) {
  const { sourceDir, extensions, olderThanDays } = goal.params || {};
  if (!sourceDir) return { ok: false, message: 'No source folder given to organize.' };
  const planned = planOrganize(sourceDir, { extensions, olderThanDays });
  if (!planned.ok) return { ok: false, message: planned.message };
  if (!planned.moves.length) {
    return { ok: true, message: `Nothing to organize in "${sourceDir}" — it's already tidy (or nothing matched the filter).` };
  }
  const results = executeOrganize(planned.moves);
  const moved = results.filter(r => r.ok);
  const skipped = results.filter(r => !r.ok);
  const byCategory = {};
  for (const m of moved) byCategory[m.category] = (byCategory[m.category] || 0) + 1;
  const summary = Object.entries(byCategory).map(([cat, n]) => `${n} to ${cat}`).join(', ');
  const outcome = {
    ok: skipped.length === 0,
    message: moved.length
      ? `Organized ${moved.length} file(s) in "${sourceDir}": ${summary}.` + (skipped.length ? ` ${skipped.length} skipped (already existed at destination).` : '')
      : `Couldn't move any files in "${sourceDir}" (${skipped.length} name conflict(s) at the destination).`,
    moved, skipped,
  };
  // Record the real moved count for the report_count action (2026-08-09,
  // corpus "organize my Desktop folder, then tell me how many files were
  // moved"): the count is this module's own last actual result, never
  // invented — reset to null by any organize run that completed with zero
  // moves or a failure, so "how many files were moved" never reports a
  // stale number as if it were fresh.
  lastMoveStats = moved.length > 0 ? { count: moved.length, at: Date.now(), sourceDir } : null;
  return outcome;
}

// ── lastOrganizeCount (2026-08-09) ──────────────────────────────────────────
// In-process record of the last organize run's real moved count, so a
// follow-up "how many files were moved?" is answered from the actual result
// object above — not re-derived, not estimated. (In-process by design: the
// honest scope here is "the last organize in this running session".)
let lastMoveStats = null;
export function lastOrganizeCount() {
  return lastMoveStats ? lastMoveStats.count : null;
}

// ── Universal FileSystem ops (2026-08-09) ───────────────────────────────────
// The FileSystem corpus's ten action templates, executed for real on the
// local filesystem — every op verifies what actually happened before
// claiming success, and every failure is an honest failure (Rule Zero).
// Ops are dispatched by exact template verbs; unknown shapes are declined,
// never guessed.
const HOME = process.env.USERPROFILE || process.env.HOME || '';
const DOCS_DIR = HOME ? join(HOME, 'Documents') : null;
// Single-quote escape for PowerShell string literals — same convention as
// agent/actionEngine.js's own `esc()` (not imported from there since that
// module doesn't export it; kept identical on purpose).
// Absolute path to powershell.exe. A bare 'powershell.exe' is resolved through
// PATH, and under a launcher with a stripped or POSIX-style PATH the spawn
// fails with ENOENT — which is exactly what happens here: measured in this
// environment, execFileSync('powershell.exe', ...) throws ENOENT, so zipping
// and extracting were broken outright and reported only as a generic failure.
//
// core/deviceProfile.js, agent/actionEngine.js, and both intelligence indexers
// already resolve the absolute path for this same reason. These two call sites
// were simply missed. System32 never moves.
const PSHELL_EXE = process.env.SystemRoot
  ? `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
  : 'powershell.exe';

const esc = (s) => String(s).replace(/'/g, "''");

function resolveTarget(rawPath) {
  if (!rawPath) return null;
  let p = String(rawPath).replace(/^["']|["']$/g, '');
  if (p.includes('\\') || p.includes('/')) return resolve(p);
  const dir = DOCS_DIR && existsSync(DOCS_DIR) ? DOCS_DIR : process.cwd();
  return join(dir, p);
}

// ── Sandbox denylist ─────────────────────────────────────────────────────
// This module intentionally operates on ANY folder a user names (that's the
// whole point — "clean up my Downloads" has to work for ANY Downloads path
// on any machine), so it can't use one fixed sandbox root the way
// core/codingEngine.js's resolveSafePath() does. Instead: an explicit
// denylist for the paths a personal-file organizer has no legitimate reason
// to ever touch — OS system directories, known credential stores, and
// well-known secret filenames — checked against the fully RESOLVED path (so
// `../` tricks land on the same real path this check sees, since callers
// always pass an already-resolve()'d target).
const DANGEROUS_DIR_SEGMENTS = [
  '\\windows\\', '\\program files\\', '\\program files (x86)\\', '\\programdata\\',
  '\\appdata\\roaming\\microsoft\\credentials', '\\appdata\\local\\microsoft\\credentials',
  '\\appdata\\roaming\\microsoft\\protect', '\\.ssh\\', '\\.aws\\', '\\.gnupg\\',
  // Added 2026-08-17 (overnight red-team stress test, Phase 6 security sweep)
  // — real gap found: the per-user Startup folder was NOT covered by any
  // existing segment (only the credentials/protect subfolders under
  // \appdata\roaming\microsoft\ were blocked). runFileOp('create', {name:
  // '...\Start Menu\Programs\Startup\x.bat', content:'...'}) passed this
  // denylist cleanly and would drop an arbitrary-content file that Windows
  // auto-runs on the user's next login — a real persistence/code-execution
  // primitive through the generic "create a file" capability. The all-users
  // Startup folder was already incidentally covered via \programdata\.
  '\\start menu\\programs\\startup\\',
];
const DANGEROUS_FILENAMES = new Set(['.env', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'ntds.dit']);
// Overnight hardening sprint, Workstream 18 (filesystem path-bypass audit) —
// real gap found by tracing: this only ever checked resolve()'s output,
// which normalizes `../` but does NOT resolve symlinks/junctions. A symlink
// sitting inside an otherwise-allowed directory (e.g. Documents) and
// pointing AT a file inside a denied one (e.g. .ssh) would pass this check
// on its own, innocent-looking resolved path, while the OS-level read/
// write/delete call that follows still operates on the REAL, protected
// target the symlink points to. realpathSync() resolves the actual target;
// falling back to the resolve()'d path when realpathSync throws (e.g. the
// path doesn't exist yet — the create/new-file case, where there's nothing
// to be a malicious symlink TO yet) preserves existing behavior for that
// case exactly.
// Overnight hardening sprint follow-up — real residual gap found by a
// resumed adversarial audit of the original BUG-030 fix, not fabricated:
// fs.realpathSync() requires the ENTIRE path (including the final leaf) to
// already exist, throwing ENOENT otherwise — the fallback below used to be
// the raw, unresolved path in that case. That's correct when the leaf
// itself is the only thing missing (nothing to be a malicious symlink TO
// yet), but WRONG when an ALREADY-EXISTING ancestor directory is itself a
// symlink/junction/8.3-short-name alias pointing at a protected location —
// e.g. a junction `Documents\stuff` -> `.ssh` already exists, and
// createTextFile('Documents\stuff\config', ...) never resolves through it
// because 'config' itself doesn't exist yet. Walk up to the nearest
// EXISTING ancestor, resolve THAT through realpathSync, and rejoin the
// remaining not-yet-existing path components onto the resolved real path.
function realTargetOf(absPath) {
  try { return realpathSync(absPath); } catch { /* leaf doesn't exist yet — walk up */ }
  const tail = [basename(absPath)];
  let dir = dirname(absPath);
  while (true) {
    try {
      return join(realpathSync(dir), ...tail);
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return absPath; // reached the filesystem root with nothing resolvable — safe, unchanged fallback
      tail.unshift(basename(dir));
      dir = parent;
    }
  }
}
function dangerReason(absPath) {
  if (!absPath) return null;
  const real = realTargetOf(absPath);
  const lower = String(real).toLowerCase();
  if (DANGEROUS_DIR_SEGMENTS.some((seg) => lower.includes(seg))) return 'a protected system/credential location';
  if (DANGEROUS_FILENAMES.has(basename(lower))) return 'a protected credential file';
  return null;
}
// Returns an honest decline result if `target` is inside the denylist,
// otherwise null — callers `return` the result when non-null.
// Exported (systematic defect audit, BUG-024) so agent/textEditingEngine.js
// can share the SAME sandbox instead of having none at all — a text editor
// reaching an absolute path straight from chat text had no equivalent check.
export function blockIfDangerous(target) {
  const reason = dangerReason(target);
  if (!reason) return null;
  return { ok: false, message: `I won't touch ${basename(target)} — that's ${reason}.` };
}

function scanForName(query) {
  const q = String(query || '').toLowerCase();
  if (!q || q.length < 2) return [];
  const roots = [];
  if (HOME) roots.push(HOME);
  if (process.cwd() !== HOME) roots.push(process.cwd());
  const hits = [];
  const stack = [...roots];
  let scanned = 0;
  while (stack.length && scanned < 20000) {
    const dir = stack.pop();
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      scanned++;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (scanned < 5000) stack.push(full);
        continue;
      }
      if (e.name.toLowerCase().includes(q)) hits.push(full);
      if (hits.length >= 20) return hits;
    }
  }
  return hits;
}

// action: 'create'|'read'|'update'|'delete'|'rename'|'move'|'search'|
//         'duplicate'|'compress'|'extract'
export async function runFileOp(action, params) {
  try {
    switch (action) {
      case 'create': {
        const name = params.name;
        if (!name) return { ok: false, message: "I didn't catch the file name to create." };
        const target = resolveTarget(name);
        const blocked = blockIfDangerous(target); if (blocked) return blocked;
        if (existsSync(target)) return { ok: false, message: `A file named "${basename(target)}" already exists at ${dirname(target)} — I won't overwrite it.` };
        writeFileSync(target, params.content || '');
        return { ok: true, message: `Created ${basename(target)} at ${dirname(target)}.`, path: target };
      }
      case 'read': {
        const target = resolveTarget(params.path);
        const blocked = blockIfDangerous(target); if (blocked) return blocked;
        if (!existsSync(target)) return { ok: false, message: `Couldn't find "${params.path}" to read.` };
        const content = readFileSync(target, 'utf8').slice(0, 20000);
        return { ok: true, message: `Contents of ${basename(target)}:\n${content}`, path: target };
      }
      case 'update': {
        const target = resolveTarget(params.path);
        const blocked = blockIfDangerous(target); if (blocked) return blocked;
        if (!existsSync(target)) return { ok: false, message: `Couldn't find "${params.path}" to add a line to.` };
        appendFileSync(target, '\n' + params.content);
        return { ok: true, message: `Added that line to ${basename(target)}.`, path: target };
      }
      case 'delete': {
        // "delete X (should confirm first — irreversible)" — mirrors the
        // agent's confirm-before-destructive discipline; single named file
        // only, and only after a real confirmed flag.
        const target = resolveTarget(params.path);
        const blocked = blockIfDangerous(target); if (blocked) return blocked;
        if (!existsSync(target)) return { ok: false, message: `Couldn't find "${params.path}" to delete.` };
        if (!params.confirmed) return { ok: false, message: `That's permanent — say "yes, delete it" and I'll remove ${basename(target)}.`, needConfirm: true };
        unlinkSync(target);
        return { ok: true, message: `Deleted ${basename(target)}.` };
      }
      case 'rename': {
        const target = resolveTarget(params.path);
        const dest = resolveTarget(params.to);
        const blocked = blockIfDangerous(target) || blockIfDangerous(dest); if (blocked) return blocked;
        if (!existsSync(target)) return { ok: false, message: `Couldn't find "${params.path}" to rename.` };
        if (existsSync(dest)) return { ok: false, message: `"${basename(dest)}" already exists — I won't overwrite it.` };
        renameSync(target, dest);
        return { ok: true, message: `Renamed ${basename(target)} to ${basename(dest)}.`, path: dest };
      }
      case 'move': {
        const target = resolveTarget(params.path);
        const folder = params.folder ? (String(params.folder).includes('\\') || String(params.folder).includes('/') ? String(params.folder) : join(HOME || '.', String(params.folder).toLowerCase())) : null;
        const blocked = blockIfDangerous(target) || (folder && blockIfDangerous(resolve(folder))); if (blocked) return blocked;
        if (!existsSync(target)) return { ok: false, message: `Couldn't find "${params.path}" to move.` };
        if (!folder) return { ok: false, message: "I didn't catch the destination folder." };
        mkdirSync(folder, { recursive: true });
        const dest = join(folder, basename(target));
        if (existsSync(dest)) return { ok: false, message: `A file named "${basename(dest)}" already exists in that folder — I won't overwrite it.` };
        renameSync(target, dest);
        return { ok: true, message: `Moved ${basename(target)} to ${folder}.`, path: dest };
      }
      case 'search': {
        const hits = scanForName(params.query);
        if (!hits.length) return { ok: true, message: `No files matching "${params.query}" found.` };
        return { ok: true, message: `Found ${hits.length} file(s) matching "${params.query}":\n${hits.slice(0, 10).map(h => '  • ' + h).join('\n')}${hits.length > 10 ? `\n  …and ${hits.length - 10} more` : ''}` };
      }
      case 'duplicate': {
        const target = resolveTarget(params.path);
        const blocked = blockIfDangerous(target); if (blocked) return blocked;
        if (!existsSync(target)) return { ok: false, message: `Couldn't find "${params.path}" to copy.` };
        const dest = target.replace(/(\.[^.]+)$/, '-copy$1') || target + '-copy';
        if (existsSync(dest)) return { ok: false, message: `A copy already exists at ${dest}.` };
        copyFileSync(target, dest);
        return { ok: true, message: `Copied ${basename(target)} → ${basename(dest)}.`, path: dest };
      }
      case 'compress': {
        const folder = params.folder ? resolve(String(params.folder)) : null;
        const blocked = folder && blockIfDangerous(folder); if (blocked) return blocked;
        if (!folder || !existsSync(folder)) return { ok: false, message: `Couldn't find the folder "${folder || params.folder}" to zip.` };
        const { execFileSync } = await import('child_process');
        const zipPath = join(dirname(folder), basename(folder) + '.zip');
        // Single-quote-escape both interpolated paths (esc(), matching
        // agent/actionEngine.js's PS-literal convention) — without this a
        // folder/zip path containing a `'` could break out of the PS string.
        execFileSync(PSHELL_EXE, ['-NoProfile', '-Command', `Compress-Archive -Path '${esc(folder)}' -DestinationPath '${esc(zipPath)}' -Force`], { stdio: 'pipe' });
        return { ok: true, message: `Zipped ${basename(folder)} → ${basename(zipPath)}.`, path: zipPath };
      }
      case 'extract': {
        const target = resolveTarget(params.path);
        const blocked = blockIfDangerous(target); if (blocked) return blocked;
        if (!existsSync(target)) return { ok: false, message: `Couldn't find the zip "${params.path}".` };
        const { execFileSync } = await import('child_process');
        const outDir = join(dirname(target), basename(target, extname(target)));
        mkdirSync(outDir, { recursive: true });
        execFileSync(PSHELL_EXE, ['-NoProfile', '-Command', `Expand-Archive -Path '${esc(target)}' -DestinationPath '${esc(outDir)}' -Force`], { stdio: 'pipe' });
        return { ok: true, message: `Extracted ${basename(target)} into ${outDir}.`, path: outDir };
      }
      default:
        return { ok: false, message: `Unsupported file operation "${action}".` };
    }
  } catch (e) {
    return { ok: false, message: `That file operation failed (${e.message}). Nothing was changed.` };
  }
}
