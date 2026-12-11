// ─────────────────────────────────────────────────────────────────────────────
// brain/fileIndex.js — PHASE 23, THE FILE BRAIN: find the user's files by meaning.
//
// What it stores, per file: path, name, type, size, dates, and for documents the first ~2,000 characters of text, plus a small
// embedding vector of (name + folder + that text). All of it lives on THIS PC under %LOCALAPPDATA%\Sammy\brain\ (override:
// SAMMY_BRAIN_DIR — the tests use a temp folder). Nothing is uploaded; only the few results a request needs are ever shown to a model.
//
// Privacy rules enforced HERE, in code (Blueprint "Privacy rules for Phases 23–28"):
//   • OFF by default. Nothing is scanned until the user switches the source on and picks folders.
//   • Turning the source off (or removing a folder) deletes that data.
//   • agent/v3/files.js indexDenied() runs on every directory AND file before anything is read: .env, password files, *.kdbx, id_rsa,
//     wallets, ID / bank scans are never listed, never read, never embedded — and never appear in a search result.
//   • Symlinks/junctions are never followed.
//
// Embeddings: `embedder(texts[]) => Promise<number[][]>` is injectable. The default (defaultEmbedder) lazily loads
// @xenova/transformers (all-MiniLM-L6-v2); if that is unavailable (offline first run, not installed) search falls back to honest
// KEYWORD mode and says so in `mode` — it never pretends to be semantic. No native modules, no node:sqlite (Node 20.18): the store is
// one JSON-lines file, rewritten atomically.
// ─────────────────────────────────────────────────────────────────────────────

import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { indexDenied, classify, knownFolders } from '../agent/v3/files.js';

const FILE_NAME = 'file-index.jsonl';
const SOURCES_NAME = 'sources.json';
const SNIPPET_CHARS = 2000;
const MAX_DEPTH = 8;
const DEFAULT_MAX_FILES = 20000;
const DOC_EXT = new Set(['.pdf', '.docx', '.xlsx', '.pptx']);                       // read via artifacts.readDocument
const TEXT_EXT = new Set(['.txt', '.md', '.csv', '.json', '.log', '.html', '.htm', '.xml', '.yml', '.yaml', '.js', '.mjs', '.ts', '.py', '.java', '.c', '.cpp', '.h', '.css', '.rtf', '.tex', '.ini']);
const TYPE_BY_EXT = {
  doc: ['.pdf', '.doc', '.docx', '.txt', '.md', '.rtf', '.odt', '.tex'],
  sheet: ['.xls', '.xlsx', '.csv', '.ods'],
  slides: ['.ppt', '.pptx', '.odp', '.key'],
  image: ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.heic', '.svg', '.tif', '.tiff'],
  video: ['.mp4', '.mkv', '.mov', '.avi', '.webm', '.wmv'],
  audio: ['.mp3', '.wav', '.flac', '.m4a', '.aac', '.ogg'],
  archive: ['.zip', '.rar', '.7z', '.tar', '.gz'],
  installer: ['.exe', '.msi', '.msix', '.apk', '.dmg'],
  code: ['.js', '.mjs', '.ts', '.py', '.java', '.c', '.cpp', '.h', '.cs', '.go', '.rs', '.html', '.css', '.json', '.ipynb'],
};
const EXT_TO_TYPE = {};
for (const [t, list] of Object.entries(TYPE_BY_EXT)) for (const e of list) EXT_TO_TYPE[e] ??= t;   // first listing wins (.pdf → doc, .csv → sheet)
export const FILE_TYPES = [...Object.keys(TYPE_BY_EXT), 'other'];
const TYPE_ALIASES = { pdf: 'doc', document: 'doc', documents: 'doc', docs: 'doc', word: 'doc', docx: 'doc', text: 'doc', excel: 'sheet', spreadsheet: 'sheet', sheets: 'sheet', xlsx: 'sheet', xls: 'sheet',
  ppt: 'slides', pptx: 'slides', powerpoint: 'slides', presentation: 'slides', deck: 'slides', photo: 'image', photos: 'image', picture: 'image', pictures: 'image', images: 'image', screenshot: 'image',
  videos: 'video', movie: 'video', song: 'audio', music: 'audio', zip: 'archive', setup: 'installer', installers: 'installer', exe: 'installer' };
export const fileTypeOf = (p) => EXT_TO_TYPE[path.extname(p).toLowerCase()] || 'other';
export function normaliseType(t) {
  const k = String(t || '').trim().toLowerCase();
  if (!k) return null;
  if (FILE_TYPES.includes(k)) return k;
  return TYPE_ALIASES[k] || null;
}

// ── Where the data lives ────────────────────────────────────────────────────
export function brainDir() {
  const dir = process.env.SAMMY_BRAIN_DIR || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Sammy', 'brain');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
const indexFile = () => path.join(brainDir(), FILE_NAME);
const sourcesFile = () => path.join(brainDir(), SOURCES_NAME);
function atomicWrite(file, text) { const tmp = file + '.tmp'; fs.writeFileSync(tmp, text, 'utf-8'); fs.renameSync(tmp, file); }

// ── Sources: opt-in, off by default ─────────────────────────────────────────
const DEFAULT_SOURCES = { files: { enabled: false, folders: [], lastIndexedAt: null, lastStats: null } };
export function loadSources() {
  try { const j = JSON.parse(fs.readFileSync(sourcesFile(), 'utf-8')); return { files: { ...DEFAULT_SOURCES.files, ...(j.files || {}) } }; }
  catch { return structuredClone(DEFAULT_SOURCES); }
}
function saveSources(s) { atomicWrite(sourcesFile(), JSON.stringify(s, null, 1)); }

/** Folders the UI can SUGGEST (never switched on by themselves). */
export function suggestedFolders() {
  const k = knownFolders();
  const home = os.homedir();
  const cands = [k.desktop, k.documents, k.downloads, path.join(home, 'Pictures'), path.join(home, 'OneDrive')];
  return [...new Set(cands)].filter((p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } });
}

/** Switch the file source on/off and choose folders. Off, or a removed folder, deletes that data at once. */
export function setFileSource({ enabled, folders } = {}) {
  const s = loadSources();
  const before = new Set(s.files.folders);
  if (Array.isArray(folders)) {
    const clean = [];
    for (const f of folders) {
      const abs = path.resolve(String(f || ''));
      const why = indexDenied(abs);
      if (why) return { ok: false, error: `I won't index that folder: ${why}.`, folder: abs };
      try { if (!fs.statSync(abs).isDirectory()) return { ok: false, error: 'not a folder: ' + abs }; } catch { return { ok: false, error: 'no such folder: ' + abs }; }
      if (!clean.includes(abs)) clean.push(abs);
    }
    s.files.folders = clean;
  }
  if (typeof enabled === 'boolean') s.files.enabled = enabled;
  let wiped = false;
  if (!s.files.enabled) { wipeFileIndex(); s.files.lastIndexedAt = null; s.files.lastStats = null; wiped = true; }
  else if ([...before].some((f) => !s.files.folders.includes(f))) { pruneToFolders(s.files.folders); wiped = 'partial'; }
  saveSources(s);
  return { ok: true, enabled: s.files.enabled, folders: s.files.folders, wiped };
}

export function wipeFileIndex() { for (const f of [indexFile(), indexFile() + '.tmp']) { try { fs.rmSync(f, { force: true }); } catch { /* best effort */ } } cache = null; }
function pruneToFolders(folders) {
  const keep = readIndex().filter((e) => folders.some((f) => within(e.p, f)));
  writeIndex(keep);
}

// ── Store ───────────────────────────────────────────────────────────────────
let cache = null;   // { mtimeMs, entries }
function readIndex() {
  const file = indexFile();
  let st; try { st = fs.statSync(file); } catch { return []; }
  if (cache && cache.file === file && cache.mtimeMs === st.mtimeMs && cache.size === st.size) return cache.entries;
  const entries = [];
  for (const line of fs.readFileSync(file, 'utf-8').split('\n')) { if (!line) continue; try { const o = JSON.parse(line); if (o.p) entries.push(o); } catch { /* a torn line is skipped, never fatal */ } }
  cache = { file, mtimeMs: st.mtimeMs, size: st.size, entries };
  return entries;
}
function writeIndex(entries) { atomicWrite(indexFile(), entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '')); cache = null; }

const lower = (p) => path.resolve(String(p || '')).toLowerCase();
function within(child, parent) { const c = lower(child), p = lower(parent); return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep); }

// ── Embedding ───────────────────────────────────────────────────────────────
function normalise(v) { let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1; return v.map((x) => Math.round((x / n) * 1e4) / 1e4); }
const dot = (a, b) => { let s = 0; const n = Math.min(a.length, b.length); for (let i = 0; i < n; i++) s += a[i] * b[i]; return s; };

let _defaultEmbedder; // undefined = not tried; null = unavailable
/** The real local embedder, or null when it can't load (offline first run, package missing). Never throws. */
export async function defaultEmbedder() {
  if (_defaultEmbedder !== undefined) return _defaultEmbedder;
  try {
    const tf = await import('@xenova/transformers');
    try { tf.env.cacheDir = path.join(brainDir(), 'models'); } catch { /* optional */ }
    const extractor = await tf.pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', { quantized: true });
    _defaultEmbedder = async (texts) => { const out = []; for (const t of texts) { const r = await extractor(String(t).slice(0, 1500), { pooling: 'mean', normalize: true }); out.push(Array.from(r.data)); } return out; };
  } catch { _defaultEmbedder = null; }
  return _defaultEmbedder;
}

// ── Reading a file's text (never for a denied path) ─────────────────────────
async function defaultReadContent(abs) {
  const ext = path.extname(abs).toLowerCase();
  try {
    if (TEXT_EXT.has(ext)) {
      const fd = fs.openSync(abs, 'r'); const buf = Buffer.alloc(8192);
      const n = fs.readSync(fd, buf, 0, 8192, 0); fs.closeSync(fd);
      if (buf.subarray(0, n).includes(0)) return '';
      return buf.subarray(0, n).toString('utf-8').replace(/\s+/g, ' ').trim().slice(0, SNIPPET_CHARS);
    }
    if (DOC_EXT.has(ext)) {
      const { readDocument } = await import('../agent/v3/artifacts.js');
      const r = await readDocument(abs, SNIPPET_CHARS);
      return r?.ok ? String(r.text || r.content || '').replace(/\s+/g, ' ').trim().slice(0, SNIPPET_CHARS) : '';
    }
  } catch { /* unreadable → indexed by name only */ }
  return '';
}

// ── Indexing ────────────────────────────────────────────────────────────────
let indexing = false;
const tick = () => new Promise((r) => setImmediate(r));

/**
 * Scan the enabled folders; add new/changed files, drop vanished ones. Incremental: unchanged files (same size + mtime) keep their
 * stored text and vector. `shouldPause()` lets the caller hold it off (battery); `maxFiles` bounds the work.
 */
export async function indexFiles({ embedder, readContent = defaultReadContent, maxFiles = DEFAULT_MAX_FILES, shouldPause = async () => false, now = Date.now(), yieldEvery = 50 } = {}) {
  const src = loadSources().files;
  if (!src.enabled || !src.folders.length) return { ok: false, error: 'The file brain is off. Switch it on in Settings and choose the folders Sammy may know.' };
  if (indexing) return { ok: false, error: 'already indexing' };
  if (await shouldPause()) return { ok: false, paused: true, error: 'paused (on battery or busy)' };
  indexing = true;
  const stats = { scanned: 0, added: 0, updated: 0, unchanged: 0, removed: 0, denied: 0, capped: false, embedded: 0, embedError: null };
  try {
    const old = new Map(readIndex().map((e) => [e.p, e]));
    const seen = new Set(); const fresh = [];
    const stack = src.folders.map((f) => ({ dir: f, depth: 0 }));
    let n = 0;
    while (stack.length) {
      const { dir, depth } = stack.pop();
      let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const d of entries) {
        if (stats.scanned >= maxFiles) { stats.capped = true; break; }
        if (d.isSymbolicLink()) continue;
        const abs = path.join(dir, d.name);
        if (indexDenied(abs)) { stats.denied++; continue; }
        if (d.isDirectory()) { if (depth < MAX_DEPTH) stack.push({ dir: abs, depth: depth + 1 }); continue; }
        if (!d.isFile()) continue;
        let st; try { st = fs.statSync(abs); } catch { continue; }
        stats.scanned++; seen.add(abs);
        const prev = old.get(abs);
        if (prev && prev.s === st.size && prev.m === Math.round(st.mtimeMs)) { fresh.push(prev); stats.unchanged++; }
        else {
          const text = await readContent(abs);
          fresh.push({ p: abs, n: d.name, e: path.extname(d.name).toLowerCase(), t: fileTypeOf(d.name), s: st.size, m: Math.round(st.mtimeMs), c: Math.round(st.birthtimeMs || st.mtimeMs), x: text, v: null });
          if (prev) stats.updated++; else stats.added++;
        }
        if (++n % yieldEvery === 0) await tick();
      }
      if (stats.capped) break;
    }
    stats.removed = [...old.keys()].filter((p) => !seen.has(p) && src.folders.some((f) => within(p, f))).length;
    // Entries under folders that are no longer chosen were already pruned by setFileSource; anything not seen is gone from disk.
    const emb = embedder === undefined ? await defaultEmbedder() : embedder;
    if (emb) {
      const todo = fresh.filter((e) => !e.v);
      for (let i = 0; i < todo.length; i += 16) {
        const batch = todo.slice(i, i + 16);
        try {
          const vecs = await emb(batch.map(embedText));
          batch.forEach((e, k) => { if (Array.isArray(vecs?.[k])) { e.v = normalise(vecs[k]); stats.embedded++; } });
        } catch (err) { stats.embedError = String(err?.message || err); break; }   // keep what we have; keyword search still works
        await tick();
      }
    }
    writeIndex(fresh);
    const s = loadSources(); s.files.lastIndexedAt = now; s.files.lastStats = stats; saveSources(s);
    return { ok: true, ...stats, total: fresh.length, mode: fresh.some((e) => e.v) ? 'semantic' : 'keyword' };
  } finally { indexing = false; }
}
const embedText = (e) => `${e.n.replace(/\.[^.]*$/, '').replace(/[._-]+/g, ' ')} (${e.t}) in ${path.basename(path.dirname(e.p))}. ${e.x || ''}`.slice(0, 1800);

/** Small debounce used by the watcher; timers are injectable so it is testable. */
export function makeDebouncer(fn, ms, { setT = setTimeout, clearT = clearTimeout } = {}) {
  let t = null;
  const d = () => { if (t) clearT(t); t = setT(() => { t = null; fn(); }, ms); t?.unref?.(); };
  d.cancel = () => { if (t) clearT(t); t = null; };
  return d;
}

/** Watch the chosen folders (debounced) plus a nightly rescan. Returns stop(). Not started automatically — the server wires it. */
export function startFileWatcher({ embedder, shouldPause, debounceMs = 30_000, rescanMs = 24 * 3600_000, onRun } = {}) {
  const run = () => indexFiles({ embedder, shouldPause }).then((r) => onRun?.(r)).catch(() => {});
  const debounced = makeDebouncer(run, debounceMs);
  const watchers = [];
  for (const f of loadSources().files.folders) {
    try { const w = fs.watch(f, { recursive: true }, () => debounced()); w.on('error', () => {}); watchers.push(w); } catch { /* folder gone or recursive watch unsupported: the nightly rescan still covers it */ }
  }
  const timer = setInterval(run, rescanMs); timer.unref?.();
  return () => { debounced.cancel(); clearInterval(timer); for (const w of watchers) { try { w.close(); } catch { /* */ } } };
}

// ── Searching ───────────────────────────────────────────────────────────────
const STOP = new Set(['find', 'show', 'open', 'get', 'me', 'my', 'the', 'a', 'an', 'of', 'that', 'this', 'with', 'file', 'files', 'from', 'about', 'i', 'to', 'for', 'is', 'was', 'were', 'in', 'on', 'and', 'or', 'it', 'any', 'one', 'kaha', 'hai', 'bro', 'please', 'plz', 'where', 'what', 'which', 'had', 'have', 'sent', 'made', 'did', 'do', 'know', 'vachindi']);
export function queryTokens(q) { return (String(q || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter((w) => w.length > 1 && !STOP.has(w)); }
function lev1(a, b) { // true when edit distance ≤ 1
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++; else if (a.length < b.length) j++; else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}
const fuzzyHit = (tok, word) => word === tok || (tok.length >= 3 && word.startsWith(tok)) || (word.length >= 4 && tok.startsWith(word)) || (tok.length >= 5 && lev1(tok, word));
function keywordScore(tokens, e) {
  if (!tokens.length) return 0;
  const nameWords = e.n.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const pathWords = path.dirname(e.p).toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const body = (e.x || '').toLowerCase();
  let s = 0;
  for (const t of tokens) {
    if (nameWords.some((w) => fuzzyHit(t, w))) s += 3;
    else if (pathWords.some((w) => fuzzyHit(t, w))) s += 1;
    if (body && body.includes(t)) s += 1.5;
  }
  return s / (tokens.length * 3);          // 0..~1
}

const DAY = 86400_000;
/** "7d", "2 weeks", "yesterday", "last month", or an ISO date → epoch ms (or null). */
export function parseSince(s, now = Date.now()) {
  if (s == null || s === '') return null;
  if (typeof s === 'number') return s;
  const t = String(s).trim().toLowerCase();
  if (/^(today)$/.test(t)) { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); }
  if (/^yesterday$/.test(t)) { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime() - DAY; }
  if (/^last\s+week$/.test(t)) return now - 7 * DAY;
  if (/^last\s+month$/.test(t)) return now - 31 * DAY;
  if (/^last\s+year$/.test(t)) return now - 366 * DAY;
  const m = t.match(/^(\d+)\s*(h|hr|hrs|hours?|d|days?|w|wks?|weeks?|mo|months?|y|yrs?|years?)(\s+ago)?$/);
  if (m) { const n = +m[1]; const u = m[2]; const ms = /^h/.test(u) ? 3600_000 : /^d/.test(u) ? DAY : /^w/.test(u) ? 7 * DAY : /^mo/.test(u) ? 31 * DAY : 366 * DAY; return now - n * ms; }
  const iso = Date.parse(t); return Number.isNaN(iso) ? null : iso;
}

/**
 * Find files by meaning (or, with no embeddings, by words). Results never include a denied path (re-checked here, not trusted from the file).
 * @returns {{ok:boolean, mode?:'semantic'|'keyword'|'recent', results?:object[], error?:string}}
 */
export async function searchFiles(query, { type, since, folder, limit = 8, embedder, now = Date.now() } = {}) {
  const src = loadSources().files;
  if (!src.enabled) return { ok: false, error: 'The file brain is off — switch it on in Settings and pick the folders Sammy may know. Until then use file_search (names only).' };
  const wantType = type ? normaliseType(type) : null;
  if (type && !wantType) return { ok: false, error: `unknown type "${type}". Use one of: ${FILE_TYPES.join(', ')}` };
  const sinceMs = parseSince(since, now);
  if (since && sinceMs == null) return { ok: false, error: `could not read the date "${since}". Try "7d", "2 weeks", "yesterday" or 2026-11-20.` };
  let pool = readIndex().filter((e) => !indexDenied(e.p));
  if (wantType) pool = pool.filter((e) => e.t === wantType);
  if (sinceMs != null) pool = pool.filter((e) => e.m >= sinceMs);
  if (folder) pool = pool.filter((e) => within(e.p, folder));
  if (!readIndex().length) return { ok: true, mode: 'keyword', results: [], note: 'The index is empty — run an index first.' };
  const tokens = queryTokens(query);
  const emb = embedder === undefined ? (pool.some((e) => e.v) ? await defaultEmbedder() : null) : embedder;
  let qv = null;
  if (emb && tokens.length) { try { qv = (await emb([String(query)]))?.[0]; if (qv) qv = normalise(qv); } catch { qv = null; } }
  let mode, scored;
  if (!tokens.length) { mode = 'recent'; scored = pool.map((e) => ({ e, score: e.m / now })); }
  else if (qv && pool.some((e) => e.v)) {
    mode = 'semantic';
    scored = pool.map((e) => ({ e, score: (e.v ? dot(qv, e.v) : 0) + 0.35 * keywordScore(tokens, e) })).filter((r) => r.score >= 0.25);
  } else {
    mode = 'keyword';
    scored = pool.map((e) => ({ e, score: keywordScore(tokens, e) })).filter((r) => r.score > 0);
  }
  scored.sort((a, b) => b.score - a.score || b.e.m - a.e.m);
  const results = scored.slice(0, Math.max(1, Math.min(30, limit))).map(({ e, score }) => ({
    path: e.p, name: e.n, type: e.t, bytes: e.s, modified: new Date(e.m).toISOString(), score: Math.round(score * 1000) / 1000, snippet: (e.x || '').slice(0, 160) || undefined,
  }));
  return { ok: true, mode, query: String(query || ''), count: results.length, results, ...(mode === 'keyword' && qv === null && tokens.length ? { note: 'Matched on words only — meaning search is unavailable right now.' } : {}) };
}

export function fileBrainStatus() {
  const s = loadSources().files; let bytes = 0; try { bytes = fs.statSync(indexFile()).size; } catch { /* none */ }
  const entries = s.enabled ? readIndex() : [];
  return { enabled: s.enabled, folders: s.folders, files: entries.length, withVectors: entries.filter((e) => e.v).length, lastIndexedAt: s.lastIndexedAt, lastStats: s.lastStats, bytesOnDisk: bytes,
    reads: 'name, type, size, dates and the first ~2,000 characters of documents', neverIndexed: ['.env and key files', 'password files and *.kdbx', 'wallets and recovery phrases', 'ID and bank documents'], dir: brainDir() };
}

// ── Folder overview ─────────────────────────────────────────────────────────
async function hashFile(abs) { return new Promise((res, rej) => { const h = crypto.createHash('sha1'); fs.createReadStream(abs).on('data', (d) => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej); }); }

/**
 * Counts, biggest files, duplicates (same size, then same SHA-1), and old installers for a folder the user chose.
 * Reads the disk live (names/sizes only; file contents are read ONLY to hash same-size candidates, and never for a denied path).
 */
export async function folderOverview(dirPath, { now = Date.now(), oldInstallerDays = 90, biggest = 10, maxEntries = 50000, maxHashBytes = 200 * 1024 * 1024 } = {}) {
  const src = loadSources().files;
  if (!src.enabled) return { ok: false, error: 'The file brain is off — switch it on in Settings and pick the folders Sammy may know.' };
  const abs = path.resolve(String(dirPath || ''));
  if (!src.folders.some((f) => within(abs, f))) return { ok: false, error: `${abs} is not one of the folders the file brain may know. Folders: ${src.folders.join(', ') || '(none)'}` };
  if (indexDenied(abs) || classify(abs).zone === 'forbidden') return { ok: false, error: 'I do not look inside that folder.' };
  let st; try { st = fs.statSync(abs); } catch { return { ok: false, error: 'no such folder: ' + abs }; }
  if (!st.isDirectory()) return { ok: false, error: 'not a folder: ' + abs };
  const files = []; let hidden = 0, capped = false;
  const stack = [{ dir: abs, depth: 0 }];
  while (stack.length && !capped) {
    const { dir, depth } = stack.pop();
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const d of ents) {
      if (files.length >= maxEntries) { capped = true; break; }
      if (d.isSymbolicLink()) continue;
      const p = path.join(dir, d.name);
      if (indexDenied(p)) { hidden++; continue; }
      if (d.isDirectory()) { if (depth < MAX_DEPTH) stack.push({ dir: p, depth: depth + 1 }); continue; }
      if (!d.isFile()) continue;
      try { const s = fs.statSync(p); files.push({ p, n: d.name, t: fileTypeOf(d.name), s: s.size, m: s.mtimeMs }); } catch { /* vanished */ }
    }
  }
  const byType = {};
  let total = 0;
  for (const f of files) { const b = (byType[f.t] ??= { count: 0, bytes: 0 }); b.count++; b.bytes += f.s; total += f.s; }
  const big = files.slice().sort((a, b) => b.s - a.s).slice(0, biggest).map((f) => ({ path: f.p, bytes: f.s, type: f.t }));
  const oldInstallers = files.filter((f) => f.t === 'installer' && now - f.m > oldInstallerDays * DAY).sort((a, b) => b.s - a.s).slice(0, 15)
    .map((f) => ({ path: f.p, bytes: f.s, ageDays: Math.floor((now - f.m) / DAY) }));
  const bySize = new Map();
  for (const f of files) if (f.s >= 1024) (bySize.get(f.s) ?? bySize.set(f.s, []).get(f.s)).push(f);
  const duplicates = []; let wasted = 0;
  for (const group of bySize.values()) {
    if (group.length < 2 || group[0].s > maxHashBytes) continue;
    const byHash = new Map();
    for (const f of group) { try { const h = await hashFile(f.p); (byHash.get(h) ?? byHash.set(h, []).get(h)).push(f); } catch { /* unreadable */ } }
    for (const g of byHash.values()) if (g.length > 1) { duplicates.push({ bytes: g[0].s, copies: g.length, paths: g.map((f) => f.p) }); wasted += g[0].s * (g.length - 1); }
  }
  duplicates.sort((a, b) => b.bytes * (b.copies - 1) - a.bytes * (a.copies - 1));
  return { ok: true, folder: abs, totalFiles: files.length, totalBytes: total, byType, biggest: big, oldInstallers, duplicates: duplicates.slice(0, 20), duplicateBytes: wasted, hiddenCount: hidden, capped };
}
