// ─────────────────────────────────────────────────────────────────────────────
// brain/personal.js — LANE L shared plumbing for Phases 24–28: the per-source on/off switches and small local stores.
//
// Privacy rules (Blueprint "Privacy rules for Phases 23–28"), enforced HERE in code:
//   • Everything lives in the brain folder (%LOCALAPPDATA%\Sammy\brain\, override SAMMY_BRAIN_DIR), on this PC only.
//   • Every source is OFF until the user switches it on; switching a source OFF deletes its data at once.
//   • forgetEverything() wipes every file this lane owns. It never touches the repo's memory/ folder.
// The Phase 23 file source keeps its own switch in fileIndex.js (sources.json); this file owns activity, history, memory, lessons.
// ─────────────────────────────────────────────────────────────────────────────

import fs from 'fs';
import path from 'path';
import { brainDir } from './fileIndex.js';

export const PERSONAL_SOURCES = {
  activity: 'which app and window title is in front, and for how long (never keystrokes, screenshots, passwords, cookies or page contents)',
  history: 'page titles and addresses from your browser history (never cookies, passwords or form data)',
  memory: 'facts you tell Sammy about yourself (name, college, city, likes, deadlines), each shown with the sentence it came from',
  lessons: 'what Sammy learns when you correct it, so it does not repeat the mistake',
};
export const SOURCE_FILES = {
  activity: ['activity.jsonl'],
  history: ['browsing.jsonl'],
  memory: ['facts.json'],
  lessons: ['lessons.json', 'lessons-state.json'],
};
const SWITCHES = 'personal-sources.json';
const dir = () => brainDir();

export function atomicWrite(file, text) {
  const tmp = file + '.tmp'; fs.writeFileSync(tmp, text, 'utf-8');
  for (let i = 0; i < 5; i++) {                                   // Windows: a scanner/indexer can briefly hold the target (EPERM/EBUSY)
    try { fs.renameSync(tmp, file); return; } catch (e) { if (!/EPERM|EBUSY|EACCES/.test(e.code)) throw e; const t = Date.now() + 20 * (i + 1); while (Date.now() < t) { /* brief spin */ } }
  }
  fs.writeFileSync(file, text, 'utf-8'); try { fs.rmSync(tmp, { force: true }); } catch { /* temp */ }
}
export function readJson(name, fallback) { try { return JSON.parse(fs.readFileSync(path.join(dir(), name), 'utf-8')); } catch { return fallback; } }
export function writeJson(name, value) { atomicWrite(path.join(dir(), name), JSON.stringify(value)); }
export function readLines(name) {
  let txt; try { txt = fs.readFileSync(path.join(dir(), name), 'utf-8'); } catch { return []; }
  const out = []; for (const l of txt.split('\n')) { if (!l) continue; try { out.push(JSON.parse(l)); } catch { /* torn line: skipped */ } } return out;
}
export function appendLines(name, rows) { if (rows.length) fs.appendFileSync(path.join(dir(), name), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8'); }
export function writeLines(name, rows) { atomicWrite(path.join(dir(), name), rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '')); }
export function fileVersion(name) { try { const s = fs.statSync(path.join(dir(), name)); return `${s.mtimeMs}:${s.size}`; } catch { return '0'; } }

export function personalSources() {
  const j = readJson(SWITCHES, {});
  const out = {}; for (const k of Object.keys(PERSONAL_SOURCES)) out[k] = { enabled: j[k]?.enabled === true, since: j[k]?.since || null };
  return out;
}
export const isOn = (name) => personalSources()[name]?.enabled === true;

/** Switch a source on/off. Off deletes that source's data immediately (Privacy rule 2). */
export function setPersonalSource(name, enabled) {
  if (!PERSONAL_SOURCES[name]) return { ok: false, error: `unknown source "${name}". One of: ${Object.keys(PERSONAL_SOURCES).join(', ')}` };
  const j = readJson(SWITCHES, {});
  j[name] = { enabled: !!enabled, since: enabled ? (j[name]?.since || new Date().toISOString()) : null };
  writeJson(SWITCHES, j);
  let wiped = false;
  if (!enabled) { wipeSource(name); wiped = true; }
  return { ok: true, source: name, enabled: !!enabled, wiped };
}
export function wipeSource(name) { for (const f of SOURCE_FILES[name] || []) for (const x of [f, f + '.tmp']) { try { fs.rmSync(path.join(dir(), x), { force: true }); } catch { /* best effort */ } } }

/** "Forget everything" for this lane's data: all four sources off and wiped. (The file brain has its own wipe in fileIndex.js.) */
export function forgetEverything() { for (const k of Object.keys(PERSONAL_SOURCES)) setPersonalSource(k, false); return { ok: true, wiped: Object.keys(PERSONAL_SOURCES) }; }

export const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
export const DAY = 86400_000;
