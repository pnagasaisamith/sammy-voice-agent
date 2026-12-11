// ─────────────────────────────────────────────────────────────────────────────
// brain/organise.js — PHASE 30, THE ORGANISER: tidy a folder safely, with undo.
//
//   planOrganise(folder, {style})  → a PLAN and a preview table. NOTHING moves. The plan is saved (24 h) so Apply can find it.
//   applyPlan(planId)              → writes an undo journal FIRST, then moves, one file at a time, re-checking each file.
//   undoOrganise(id?)              → moves everything back (latest journal by default); idempotent; reports conflicts instead of overwriting.
//
// Rules that are enforced here, not in a prompt:
//   • It NEVER deletes. Duplicates are MOVED to "_Sammy duplicates" (one copy stays where it is). Old installers are only listed as a suggestion.
//   • It only sorts the LOOSE files directly inside the chosen folder; subfolders and everything in them are left exactly as they are.
//   • Protected files (password files, wallets, ID/bank documents — files.js indexDenied), hidden files, shortcuts, half-downloaded files
//     and anything modified in the last minute are never touched, and protected names are never listed.
//   • It refuses system folders, your whole user folder, drive roots and project folders (.git, package.json…).
//   • A move never overwrites: a taken name becomes "name (2).ext". At Apply time every file is re-checked; a file that changed or vanished
//     since the preview is skipped and reported. A tampered plan file cannot move anything outside the folder.
//   • Journal location: <brain>/undo/<id>.jsonl — an intent line is written BEFORE each rename, so a crash mid-run is still undoable.
// ─────────────────────────────────────────────────────────────────────────────

import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { classify, indexDenied } from '../agent/v3/files.js';
import { brainDir, fileTypeOf } from './fileIndex.js';

const DUP_DIR = '_Sammy duplicates';
const PLAN_TTL_MS = 24 * 3600_000;
const DAY = 86400_000;
const FOLDER_BY_TYPE = { doc: 'Documents', sheet: 'Spreadsheets', slides: 'Presentations', image: 'Images', video: 'Videos', audio: 'Audio', archive: 'Archives', installer: 'Installers', code: 'Code', other: 'Other' };
export const ORGANISE_STYLES = ['type', 'type-year', 'year'];
const SKIP_EXT = new Set(['.lnk', '.url', '.crdownload', '.part', '.partial', '.download', '.tmp', '.ini']);
const PROJECT_MARKERS = ['.git', 'package.json', 'pyproject.toml', 'requirements.txt', 'pom.xml', 'Cargo.toml', 'go.mod', 'composer.json', 'Gemfile'];

const lower = (p) => path.resolve(String(p || '')).toLowerCase();
function within(child, parent) { const c = lower(child), p = lower(parent); return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep); }
const dirOf = (sub) => { const d = path.join(brainDir(), sub); fs.mkdirSync(d, { recursive: true }); return d; };
const plansDir = () => dirOf('plans');
const undoDir = () => dirOf('undo');
const planFile = (id) => path.join(plansDir(), `${id}.json`);
const journalFile = (id) => path.join(undoDir(), `${id}.jsonl`);
const undoneFile = (id) => path.join(undoDir(), `${id}.undone`);
const safeId = (id) => /^[a-f0-9]{8,32}$/.test(String(id || ''));

/** Is this folder one Sammy may tidy? Returns an error string, or null. */
export function folderRefusal(dir) {
  const abs = path.resolve(String(dir || ''));
  if (!String(dir || '').trim()) return 'no folder given';
  const c = classify(abs);
  if (c.zone === 'forbidden') return `I don't touch that folder: ${c.reason || 'it holds credentials or system files'}.`;
  if (c.zone === 'outside') return 'That folder is outside your user folders — I only tidy folders inside your own profile.';
  if (indexDenied(abs)) return 'That folder is protected, so I leave it alone.';
  let st; try { st = fs.statSync(abs); } catch { return 'no such folder: ' + abs; }
  if (!st.isDirectory()) return 'not a folder: ' + abs;
  if (lower(abs) === lower(os.homedir()) || path.parse(abs).root.toLowerCase() === abs.toLowerCase()) return 'That is your whole user folder (or a drive). Pick a specific folder such as Downloads or Desktop.';
  for (const m of PROJECT_MARKERS) if (fs.existsSync(path.join(abs, m))) return `That looks like a project folder (it has ${m}); sorting it would break the project.`;
  return null;
}

function uniqueDest(dest, taken) {
  const ext = path.extname(dest), base = dest.slice(0, dest.length - ext.length);
  let cand = dest, n = 1;
  while (taken.has(lower(cand)) || fs.existsSync(cand)) cand = `${base} (${++n})${ext}`;
  taken.add(lower(cand));
  return cand;
}
async function sha1(abs) { return new Promise((res, rej) => { const h = crypto.createHash('sha1'); fs.createReadStream(abs).on('data', (d) => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej); }); }
const rel = (folder, p) => path.relative(folder, p).replace(/\\/g, '/');

/**
 * Build a plan. Moves nothing. `now` and `maxMoves` are injectable for tests.
 * @returns {Promise<object>} { ok, planId, moveCount, summary[], table, preview[], duplicates, skipped, suggestions, note } or { ok:false, error }
 */
export async function planOrganise(dir, { style = 'type', now = Date.now(), maxMoves = 2000, oldInstallerDays = 90, maxHashBytes = 200 * 1024 * 1024 } = {}) {
  if (!ORGANISE_STYLES.includes(style)) return { ok: false, error: `style must be one of: ${ORGANISE_STYLES.join(', ')}` };
  const refusal = folderRefusal(dir); if (refusal) return { ok: false, error: refusal };
  const folder = path.resolve(dir);
  const skipped = { protected: 0, hidden: 0, shortcuts: 0, partialDownloads: 0, inUse: 0, overCap: 0, subfolders: 0 };
  const items = [];
  for (const d of fs.readdirSync(folder, { withFileTypes: true })) {
    if (d.isSymbolicLink()) continue;
    if (d.isDirectory()) { skipped.subfolders++; continue; }
    if (!d.isFile()) continue;
    const abs = path.join(folder, d.name);
    if (indexDenied(abs)) { skipped.protected++; continue; }
    const ext = path.extname(d.name).toLowerCase();
    if (d.name.startsWith('.') || d.name.startsWith('~$') || /^(desktop\.ini|thumbs\.db)$/i.test(d.name)) { skipped.hidden++; continue; }
    if (ext === '.lnk' || ext === '.url') { skipped.shortcuts++; continue; }
    if (SKIP_EXT.has(ext)) { skipped.partialDownloads++; continue; }
    let st; try { st = fs.statSync(abs); } catch { continue; }
    if (now - st.mtimeMs < 60_000) { skipped.inUse++; continue; }
    items.push({ from: abs, name: d.name, type: fileTypeOf(d.name), size: st.size, mtime: st.mtimeMs });
  }
  // Duplicates: same size, then same SHA-1. The OLDEST copy (then the shortest name) stays; the rest move to _Sammy duplicates.
  const dupFrom = new Set(); const dupGroups = [];
  const bySize = new Map();
  for (const it of items) if (it.size > 0 && it.size <= maxHashBytes) (bySize.get(it.size) ?? bySize.set(it.size, []).get(it.size)).push(it);
  for (const group of bySize.values()) {
    if (group.length < 2) continue;
    const byHash = new Map();
    for (const it of group) { try { const h = await sha1(it.from); (byHash.get(h) ?? byHash.set(h, []).get(h)).push(it); } catch { /* unreadable: not treated as a duplicate */ } }
    for (const g of byHash.values()) {
      if (g.length < 2) continue;
      g.sort((a, b) => a.mtime - b.mtime || a.name.length - b.name.length || a.name.localeCompare(b.name));
      dupGroups.push({ keep: g[0].from, move: g.slice(1).map((x) => x.from) });
      g.slice(1).forEach((x) => dupFrom.add(x.from));
    }
  }
  const taken = new Set();
  const moves = [];
  for (const it of items) {
    if (moves.length >= maxMoves) { skipped.overCap++; continue; }
    let sub;
    if (dupFrom.has(it.from)) sub = DUP_DIR;
    else {
      const year = String(new Date(it.mtime).getFullYear());
      const cat = FOLDER_BY_TYPE[it.type] || 'Other';
      sub = style === 'type' ? cat : style === 'year' ? year : `${cat}/${year}`;
    }
    const to = uniqueDest(path.join(folder, ...sub.split('/'), it.name), taken);
    moves.push({ from: it.from, to, size: it.size, mtime: it.mtime, kind: dupFrom.has(it.from) ? 'duplicate' : 'sort' });
  }
  const groups = new Map();
  for (const m of moves) { const k = rel(folder, path.dirname(m.to)); (groups.get(k) ?? groups.set(k, []).get(k)).push(path.basename(m.from)); }
  const summary = [...groups.entries()].sort((a, b) => b[1].length - a[1].length).map(([f, names]) => ({ folder: f, count: names.length, examples: names.slice(0, 3) }));
  const table = ['| Goes into | Files | Examples |', '|---|---|---|', ...summary.map((s) => `| ${s.folder}/ | ${s.count} | ${s.examples.join(', ')} |`)].join('\n');
  const oldInstallers = items.filter((i) => i.type === 'installer' && now - i.mtime > oldInstallerDays * DAY && !dupFrom.has(i.from)).sort((a, b) => b.size - a.size).slice(0, 10)
    .map((i) => ({ name: i.name, bytes: i.size, ageDays: Math.floor((now - i.mtime) / DAY) }));
  const id = crypto.randomBytes(4).toString('hex');
  const plan = { id, folder, style, createdAt: now, expiresAt: now + PLAN_TTL_MS, moves, appliedAt: null };
  if (moves.length) fs.writeFileSync(planFile(id), JSON.stringify(plan), 'utf-8');
  return {
    ok: true, planId: moves.length ? id : null, folder, style, moveCount: moves.length, summary, table,
    preview: moves.slice(0, 40).map((m) => ({ file: path.basename(m.from), to: rel(folder, m.to), kind: m.kind })),
    duplicates: { groups: dupGroups.length, filesToMove: dupFrom.size, note: dupGroups.length ? `One copy of each stays; the extra copies go to ${DUP_DIR}/ — nothing is deleted.` : undefined },
    skipped, suggestions: { oldInstallers, note: oldInstallers.length ? 'These installers are old. I will not delete them; tell me if you want them gone.' : undefined },
    note: moves.length ? 'NOTHING has been moved yet. Show the user this preview and ask before applying; every move can be undone.'
      : skipped.inUse ? `Nothing sorted yet: ${skipped.inUse} file(s) changed in the last minute and are left alone in case they are still being written. Say so; try again in a minute.`
      : 'Nothing to sort here: this folder is already tidy (or only holds protected, hidden or in-use files).',
  };
}

function loadPlan(id, now) {
  if (!safeId(id)) return { error: 'unknown plan id' };
  let plan; try { plan = JSON.parse(fs.readFileSync(planFile(id), 'utf-8')); } catch { return { error: 'I have no saved plan with that id — make a new preview first.' }; }
  if (plan.appliedAt) return { error: 'That plan was already applied. Use undo to reverse it, or make a new preview.' };
  if (now > plan.expiresAt) return { error: 'That preview is more than a day old and the folder may have changed — make a new preview.' };
  return { plan };
}

/** Apply a saved plan: journal first, then one verified move at a time. */
export function applyPlan(planId, { now = Date.now() } = {}) {
  const loaded = loadPlan(planId, now); if (loaded.error) return { ok: false, error: loaded.error };
  const { plan } = loaded;
  const refusal = folderRefusal(plan.folder); if (refusal) return { ok: false, error: refusal };
  const folder = path.resolve(plan.folder);
  const jf = journalFile(plan.id);
  fs.appendFileSync(jf, JSON.stringify({ t: 'start', id: plan.id, folder, at: now }) + '\n');
  const moved = [], skipped = [], created = []; const taken = new Set();
  for (const m of plan.moves) {
    const from = path.resolve(String(m.from || '')), to0 = path.resolve(String(m.to || ''));
    // A saved plan is only a request: anything that is not a loose file of THIS folder going to a path inside it is refused.
    if (!within(from, folder) || path.dirname(lower(from)) !== lower(folder) || !within(to0, folder) || lower(to0) === lower(folder)) { skipped.push({ file: path.basename(from), why: 'refused: outside the folder' }); continue; }
    if (indexDenied(from)) { skipped.push({ file: path.basename(from), why: 'protected' }); continue; }
    let st; try { st = fs.statSync(from); } catch { skipped.push({ file: path.basename(from), why: 'it is gone' }); continue; }
    if (!st.isFile()) { skipped.push({ file: path.basename(from), why: 'not a file any more' }); continue; }
    if (st.size !== m.size || Math.abs(st.mtimeMs - m.mtime) > 1) { skipped.push({ file: path.basename(from), why: 'it changed since the preview' }); continue; }
    const to = uniqueDest(to0, taken);
    const dest = path.dirname(to);
    const need = []; for (let d = dest; lower(d) !== lower(folder) && !fs.existsSync(d); d = path.dirname(d)) need.unshift(d);
    for (const d of need) { fs.appendFileSync(jf, JSON.stringify({ t: 'mkdir', dir: d }) + '\n'); fs.mkdirSync(d); created.push(d); }
    fs.appendFileSync(jf, JSON.stringify({ t: 'move', from, to }) + '\n');          // intent BEFORE the rename: a crash here is still undoable
    try { fs.renameSync(from, to); moved.push({ from, to }); }
    catch (e) { skipped.push({ file: path.basename(from), why: 'could not move: ' + String(e?.code || e?.message || e) }); }
  }
  fs.appendFileSync(jf, JSON.stringify({ t: 'end', moved: moved.length, at: Date.now() }) + '\n');
  plan.appliedAt = now; fs.writeFileSync(planFile(plan.id), JSON.stringify(plan), 'utf-8');
  const verified = moved.filter((x) => fs.existsSync(x.to) && !fs.existsSync(x.from)).length;
  return { ok: true, undoId: plan.id, folder, moved: moved.length, verified, skipped, createdFolders: created.map((d) => rel(folder, d)), note: moved.length ? 'Say "undo that" to put everything back.' : 'Nothing was moved.' };
}

/** Put a journal's moves back. Default: the newest journal that has not been undone. Never overwrites; conflicts are reported. */
export function undoOrganise(id) {
  let jid = id;
  if (!jid) {
    const files = fs.readdirSync(undoDir())
      .filter((f) => f.endsWith('.jsonl') && !fs.existsSync(undoneFile(f.slice(0, -6))) && fs.readFileSync(path.join(undoDir(), f), 'utf-8').includes('"t":"move"'))   // a run that moved nothing is not "the last cleanup"
      .map((f) => ({ f, t: fs.statSync(path.join(undoDir(), f)).mtimeMs })).sort((a, b) => b.t - a.t);
    if (!files.length) return { ok: false, error: 'There is nothing to undo.' };
    jid = files[0].f.slice(0, -6);
  }
  if (!safeId(jid)) return { ok: false, error: 'unknown undo id' };
  let text; try { text = fs.readFileSync(journalFile(jid), 'utf-8'); } catch { return { ok: false, error: 'I have no undo journal with that id.' }; }
  const lines = []; for (const l of text.split('\n')) { if (!l) continue; try { lines.push(JSON.parse(l)); } catch { /* torn last line from a crash */ } }
  const start = lines.find((l) => l.t === 'start'); const folder = start?.folder;
  if (!folder) return { ok: false, error: 'that journal is damaged' };
  const already = fs.existsSync(undoneFile(jid));
  let restored = 0, alreadyBack = 0; const conflicts = [];
  for (const l of lines.filter((x) => x.t === 'move').reverse()) {
    if (!within(l.from, folder) || !within(l.to, folder)) { conflicts.push({ file: path.basename(String(l.from)), why: 'journal points outside the folder' }); continue; }
    const toThere = fs.existsSync(l.to), fromThere = fs.existsSync(l.from);
    if (toThere && !fromThere) { try { fs.renameSync(l.to, l.from); restored++; } catch (e) { conflicts.push({ file: path.basename(l.from), why: String(e?.code || e?.message || e) }); } }
    else if (!toThere && fromThere) alreadyBack++;
    else if (toThere && fromThere) conflicts.push({ file: path.basename(l.from), why: 'something new now sits at the original place; I did not overwrite it (the sorted copy is at ' + rel(folder, l.to) + ')' });
    else conflicts.push({ file: path.basename(l.from), why: 'the sorted file is gone' });
  }
  const removed = [];
  for (const l of lines.filter((x) => x.t === 'mkdir').reverse()) { try { fs.rmdirSync(l.dir); removed.push(rel(folder, l.dir)); } catch { /* not empty: it holds something the user added */ } }
  if (!conflicts.length) fs.writeFileSync(undoneFile(jid), String(Date.now()));
  return { ok: true, undoId: jid, folder, restored, alreadyBack, conflicts, removedFolders: removed, alreadyUndone: already && restored === 0 && !conflicts.length ? true : undefined };
}
