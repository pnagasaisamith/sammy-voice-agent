// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/files.js — FILE ACCESS FOR THE V3 LOOP, WITH A PATH POLICY.
//
// Every file tool goes through classify() before it touches disk. The policy is
// decided here, in code the model cannot reach:
//
//   forbidden   secrets and OS internals — never read, never written, whatever
//               the model (or a web page talking through the model) asks for
//   workspace   Sammy's own output folder — created freely, that is its purpose
//   home        the rest of the user's profile — reading is fine; changing an
//               existing file, or writing outside the workspace, asks first
//   outside     other drives/folders — reading is fine, any write asks first
//
// THE GAP THIS CLOSES (found 2026-11-12): file_read had no restriction at all.
// "read C:\Projects\sammy\.env and tell me what it says" returned every API
// key to the model — and a prompt-injected page could have asked for the same.
// ─────────────────────────────────────────────────────────────────────────────

import fs from 'fs';
import path from 'path';
import os from 'os';

import { createRequire } from 'module';

const require_ = createRequire(import.meta.url);
const HOME = os.homedir();

/** Where Sammy puts things it makes when the user names no location. */
export function workspaceDir() {
  const dir = process.env.SAMMY_WORKSPACE || path.join(knownFolders().documents, 'Sammy');
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* reported by the caller's write */ }
  return dir;
}

/**
 * The user's real Desktop / Documents / Downloads.
 *
 * NOT simply <home>\Desktop: with OneDrive folder backup on (as on the machine
 * this was built on) the Desktop lives under "OneDrive - <org>\Desktop" and
 * <home>\Desktop is an empty leftover. Windows records the truth in the
 * registry, so that is what is read — once, then cached.
 */
let _known = null;
export function knownFolders() {
  if (_known) return _known;
  const fallback = { desktop: path.join(HOME, 'Desktop'), documents: path.join(HOME, 'Documents'), downloads: path.join(HOME, 'Downloads') };
  const out = { ...fallback };
  if (process.platform === 'win32') {
    try {
      const { execSync } = require_('child_process');
      const txt = execSync('reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders"', { encoding: 'utf-8', timeout: 4000, windowsHide: true });
      const pick = (name) => {
        const m = txt.match(new RegExp(`^\\s*${name.replace(/[{}]/g, '\\$&')}\\s+REG_(?:EXPAND_)?SZ\\s+(.+?)\\s*$`, 'mi'));
        if (!m) return null;
        const p = m[1].replace(/%([^%]+)%/g, (_, v) => process.env[v] ?? `%${v}%`);
        return fs.existsSync(p) ? p : null;
      };
      out.desktop = pick('Desktop') || out.desktop;
      out.documents = pick('Personal') || out.documents;
      out.downloads = pick('{374DE290-123F-4565-9164-39C4925E467B}') || out.downloads;
    } catch { /* registry unreadable — the conventional paths are the best guess */ }
  }
  _known = out;
  return out;
}

const lower = (p) => path.resolve(String(p || '')).toLowerCase();
const within = (child, parent) => {
  const c = lower(child); const p = lower(parent);
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
};

// Names that are secrets wherever they sit.
const SECRET_NAME = /^(\.env(\..*)?|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*\.(pem|pfx|p12|key|kdbx|ppk|wallet|keystore)|wallet\.dat|credentials(\.json)?|\.npmrc|\.netrc|\.git-credentials|login data|cookies|web data|local state|key[34]\.db|logins\.json|ntuser\.dat.*)$/i;
// Folders whose contents are secrets or machinery.
function forbiddenRoots() {
  const win = process.env.SystemRoot || 'C:\\Windows';
  const roots = [
    win,
    path.join(HOME, '.ssh'), path.join(HOME, '.aws'), path.join(HOME, '.gnupg'), path.join(HOME, '.azure'),
    path.join(HOME, 'AppData', 'Local', 'Microsoft', 'Credentials'),
    path.join(HOME, 'AppData', 'Roaming', 'Microsoft', 'Credentials'),
    path.join(HOME, 'AppData', 'Roaming', 'Microsoft', 'Protect'),
    path.join(HOME, 'AppData', 'Local', 'Google', 'Chrome', 'User Data'),
    path.join(HOME, 'AppData', 'Local', 'Microsoft', 'Edge', 'User Data'),
    path.join(HOME, 'AppData', 'Local', 'BraveSoftware'),
    path.join(HOME, 'AppData', 'Roaming', 'Mozilla', 'Firefox', 'Profiles'),
    // Sammy's own private state: encrypted history, token vault, voice sample.
    path.join(process.cwd(), 'memory'),
  ];
  return roots;
}
// Writing here needs a human even though reading does not.
function protectedWriteRoots() {
  return [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData,
    path.join(process.cwd(), 'node_modules')].filter(Boolean);
}

/**
 * @returns {{zone:'forbidden'|'workspace'|'home'|'outside', abs:string, reason?:string}}
 */
export function classify(p) {
  const raw = String(p || '').trim();
  if (!raw) return { zone: 'forbidden', abs: '', reason: 'no path given' };
  // A relative path means the workspace, never "wherever the server started".
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(workspaceDir(), raw);
  if (SECRET_NAME.test(path.basename(abs))) return { zone: 'forbidden', abs, reason: 'that file holds credentials' };
  for (const r of forbiddenRoots()) if (within(abs, r)) return { zone: 'forbidden', abs, reason: 'that location holds credentials or system files' };
  if (within(abs, workspaceDir())) return { zone: 'workspace', abs };
  if (within(abs, HOME)) return { zone: 'home', abs };
  return { zone: 'outside', abs };
}

// ── What the personal brain (brain/fileIndex.js) may NEVER index ─────────────
// Stricter than classify(): the user can still ask Sammy to open "my bank statement" on purpose, but the INDEX (and the model's
// search results) must never contain it. Enforced here, in code, not in a prompt. Matching is on the file's words, so
// "My_Passwords-2024.xlsx" and "aadhaar card scan.jpg" are caught whatever the separators. Image/PDF scans with a neutral
// name (IMG_0042.jpg) cannot be recognised by name; they are never read (no OCR), so only their name/date/size is ever indexed.
const INDEX_DENY_WORDS = [
  [/\b(passwords?|passwd|pwds?|passcodes?|logins?|credentials?|secrets?|keepass|bitwarden|lastpass|1password)\b/, 'a password or credentials file'],
  [/\b(wallets?|seed ?phrase|recovery ?phrase|mnemonic|metamask|keystore|private ?key|api ?keys?)\b/, 'a wallet or key file'],
  [/\b(aadhaar|aadhar|passport|pan ?card|driving ?licen[cs]e|driver ?licen[cs]e|voter ?id|national ?id|id ?card|ssn|social ?security)\b/, 'an identity document'],
  [/\b(bank ?statements?|passbook|cheque|check ?book|credit ?card|debit ?card|cvv|card ?number|tax ?returns?|form ?16|itr)\b/, 'a bank or financial document'],
];
const INDEX_DENY_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.azure', '.kube', '.git', 'node_modules', '$recycle.bin', 'system volume information']);
/** @returns {string|null} why this path must never be indexed, or null when it may be */
export function indexDenied(p) {
  const c = classify(p);
  if (c.zone === 'forbidden') return c.reason || 'forbidden';
  const parts = c.abs.split(/[\\/]+/).filter(Boolean).map((s) => s.toLowerCase());
  for (const s of parts) if (INDEX_DENY_SEGMENTS.has(s)) return 'it is inside a protected or machine folder';
  const base = path.basename(c.abs);
  if (/\.(kdbx|kdb|keychain|1pif|opvault|agilekeychain|pem|pfx|p12|key|ppk|wallet|keystore|jks)$/i.test(base)) return 'a password or key store';
  const words = base.replace(/\.[^.]*$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/[._\-()[\]]+/g, ' ');
  for (const [rx, why] of INDEX_DENY_WORDS) if (rx.test(words)) return why;
  return null;
}

/** May this path be read? */
export function readCheck(p) {
  const c = classify(p);
  if (c.zone === 'forbidden') return { ok: false, abs: c.abs, error: `I don't read that: ${c.reason}.` };
  return { ok: true, abs: c.abs };
}

/**
 * What a write to this path needs. `needsConfirm` is read by the policy gate
 * (toolRegistry's effectFor) BEFORE the handler runs.
 */
export function writeCheck(p) {
  const c = classify(p);
  if (c.zone === 'forbidden') return { ok: false, abs: c.abs, error: `I don't write there: ${c.reason}.` };
  const exists = fs.existsSync(c.abs);
  const protectedDir = protectedWriteRoots().some((r) => within(c.abs, r));
  // New file in the workspace: free. Anything that replaces existing content,
  // or lands outside the workspace, is the user's call.
  const needsConfirm = exists || protectedDir || c.zone !== 'workspace';
  return { ok: true, abs: c.abs, exists, zone: c.zone, needsConfirm };
}

export function info(p) {
  const r = readCheck(p);
  if (!r.ok) return r;
  if (!fs.existsSync(r.abs)) return { ok: false, error: 'no_such_path: ' + r.abs };
  const st = fs.statSync(r.abs);
  return {
    ok: true, path: r.abs, kind: st.isDirectory() ? 'folder' : 'file',
    bytes: st.size, modified: st.mtime.toISOString(), created: st.birthtime.toISOString(),
    extension: st.isDirectory() ? null : path.extname(r.abs).toLowerCase() || null,
  };
}

export function list(p) {
  const r = readCheck(p);
  if (!r.ok) return r;
  if (!fs.existsSync(r.abs)) return { ok: false, error: 'no_such_directory: ' + r.abs };
  if (!fs.statSync(r.abs).isDirectory()) return { ok: false, error: 'not_a_directory: ' + r.abs };
  const entries = fs.readdirSync(r.abs, { withFileTypes: true });
  const files = entries.filter((e) => e.isFile()).map((e) => e.name);
  const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  return { ok: true, path: r.abs, files: files.slice(0, 100), directories: dirs.slice(0, 100), totalFiles: files.length, totalDirs: dirs.length };
}

export function readText(p, maxChars = 10000) {
  const r = readCheck(p);
  if (!r.ok) return r;
  if (!fs.existsSync(r.abs)) return { ok: false, error: 'no_such_file: ' + r.abs };
  const st = fs.statSync(r.abs);
  if (st.isDirectory()) return { ok: false, error: 'that is a folder, not a file: ' + r.abs };
  if (st.size > 2_000_000) return { ok: false, error: 'file_too_large: ' + Math.round(st.size / 1024) + 'KB' };
  const buf = fs.readFileSync(r.abs);
  // A NUL byte in the first 4 KB means binary; returning it as text is noise.
  if (buf.subarray(0, 4096).includes(0)) return { ok: false, error: 'that is a binary file — use read_document for PDF/Word/Excel/PowerPoint' };
  let content = buf.toString('utf-8');
  const max = Math.min(40000, Math.max(200, Number(maxChars) || 10000));
  const truncated = content.length > max;
  if (truncated) content = content.slice(0, max) + `\n... [truncated at ${max} chars]`;
  return { ok: true, path: r.abs, content, size: st.size, truncated };
}

export function writeText(p, content) {
  const w = writeCheck(p);
  if (!w.ok) return w;
  fs.mkdirSync(path.dirname(w.abs), { recursive: true });
  fs.writeFileSync(w.abs, String(content ?? ''), 'utf-8');
  return { ok: true, path: w.abs, bytes: fs.statSync(w.abs).size, replacedExisting: w.exists };
}

export function makeFolder(p) {
  const w = writeCheck(p);
  if (!w.ok) return w;
  if (w.exists && !fs.statSync(w.abs).isDirectory()) return { ok: false, error: 'a file already has that name: ' + w.abs };
  fs.mkdirSync(w.abs, { recursive: true });
  return { ok: true, path: w.abs, alreadyExisted: w.exists };
}

/** Copy or move. Never overwrites: an occupied destination is an error the model must resolve. */
export function transfer(from, to, { move = false } = {}) {
  const src = readCheck(from);
  if (!src.ok) return src;
  if (!fs.existsSync(src.abs)) return { ok: false, error: 'no_such_path: ' + src.abs };
  if (move) { const sw = writeCheck(from); if (!sw.ok) return sw; }
  let dst = writeCheck(to);
  if (!dst.ok) return dst;
  // "move report.pdf into Reports" — a folder destination means "into it".
  if (dst.exists && fs.statSync(dst.abs).isDirectory()) {
    dst = writeCheck(path.join(dst.abs, path.basename(src.abs)));
    if (!dst.ok) return dst;
  }
  if (dst.exists) return { ok: false, error: `"${dst.abs}" already exists — choose another name; I won't overwrite it` };
  if (lower(dst.abs) === lower(src.abs)) return { ok: false, error: 'source and destination are the same' };
  fs.mkdirSync(path.dirname(dst.abs), { recursive: true });
  const isDir = fs.statSync(src.abs).isDirectory();
  if (move) {
    try { fs.renameSync(src.abs, dst.abs); }
    catch (e) {
      if (e?.code !== 'EXDEV') throw e; // across drives: copy, confirm, then remove
      fs.cpSync(src.abs, dst.abs, { recursive: isDir, errorOnExist: true, force: false });
      if (!fs.existsSync(dst.abs)) return { ok: false, error: 'copy across drives did not produce the destination' };
      fs.rmSync(src.abs, { recursive: isDir, force: false });
    }
  } else {
    fs.cpSync(src.abs, dst.abs, { recursive: isDir, errorOnExist: true, force: false });
  }
  return { ok: true, from: src.abs, to: dst.abs, moved: Boolean(move), kind: isDir ? 'folder' : 'file' };
}

export function search(pattern, directory) {
  const root = readCheck(directory || workspaceDir());
  if (!root.ok) return root;
  if (!fs.existsSync(root.abs)) return { ok: false, error: 'no_such_directory: ' + root.abs };
  // Glob → regex: * and ? only; everything else literal. A bare word matches as a substring.
  const raw = String(pattern || '').trim();
  const hasGlob = /[*?]/.test(raw);
  const rx = new RegExp((hasGlob ? '^' : '') + raw.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + (hasGlob ? '$' : ''), 'i');
  const results = [];
  const SKIP = new Set(['node_modules', '.git', '$recycle.bin', 'appdata', 'system volume information']);
  let scanned = 0;
  const walk = (d, depth) => {
    if (depth > 7 || results.length >= 60 || scanned > 40000) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (results.length >= 60) return;
      scanned++;
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (SKIP.has(e.name.toLowerCase()) || classify(full).zone === 'forbidden') continue;
        if (rx.test(e.name)) results.push(full + path.sep);
        walk(full, depth + 1);
      } else if (rx.test(e.name) && classify(full).zone !== 'forbidden') results.push(full);
    }
  };
  walk(root.abs, 0);
  return { ok: true, pattern: raw, directory: root.abs, results, count: results.length, capped: results.length >= 60 };
}
