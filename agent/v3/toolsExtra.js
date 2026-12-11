// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/toolsExtra.js — FILES, DOCUMENTS, DESKTOP INPUT, BROWSER TABS.
//
// Same contract as every tool in toolRegistry.js (id / description / schema /
// effect / handler / verify), spread into the one TOOLS registry — this is a
// second FILE, not a second registry.
//
// ── effectFor: the risk of a call can depend on its ARGUMENTS ───────────────
//
// "Write a file" is not one risk. A new report in Sammy's own folder is the
// whole point of asking for a report; replacing an existing file on the Desktop
// is the user's decision. A single static `confirm: true` forced a human yes
// for BOTH — so "research X and save a summary" could never finish on its own.
// effectFor(args) lets a tool tell the policy gate which case this call is. It
// runs in code, before the handler, and the model cannot influence it except
// by choosing arguments that are then judged on their merits.
// ─────────────────────────────────────────────────────────────────────────────

import fs from 'fs';
import path from 'path';
import * as B from './browser.js';
import * as C from './computer.js';
import * as F from './files.js';
import * as A from './artifacts.js';
import { EFFECT } from '../../core/risk.js';

import { classifyGoalRisk, needsConfirmation } from '../../core/risk.js';

// Does this on-screen goal change something the user's request never named?
// Returns the unmentioned thing, or null. Navigation ("go to", "open") is always
// in scope; a state change must name an object the user's own words contain.
const CHANGE_VERB = /\b(turn(?:ed)?\s+(?:on|off)|switch(?:ed)?\s+(?:on|off)|enable|disable|toggle|set|change|delete|remove|uninstall|install|reset|clear)\b\s+((?:the\s+|a\s+|an\s+|my\s+)?[a-z0-9][\w-]*(?:\s+[a-z0-9][\w-]*){0,2})/gi;
const STOP = new Set(['the', 'a', 'an', 'my', 'it', 'this', 'that', 'to', 'on', 'off', 'of', 'in', 'and', 'then', 'now', 'button', 'setting', 'settings', 'option']);
export function beyondRequest(goal, userGoal) {
  if (!userGoal) return null; // no request to compare against (direct calls, tests)
  const said = new Set(String(userGoal).toLowerCase().match(/[a-z0-9]+/g) || []);
  const stem = (w) => w.replace(/(ing|ed|s)$/, '');
  const saidStems = new Set([...said].map(stem));
  for (const m of String(goal).matchAll(CHANGE_VERB)) {
    const verb = m[1].toLowerCase().split(/\s+/)[0];
    const words = (m[2].toLowerCase().match(/[a-z0-9]+/g) || []).filter((w) => !STOP.has(w));
    if (!words.length) continue;
    const verbSaid = said.has(verb) || saidStems.has(stem(verb));
    const objectSaid = words.some((w) => said.has(w) || saidStems.has(stem(w)));
    if (!verbSaid || !objectSaid) return m[0].trim();
  }
  return null;
}
const goalNeedsYes = (goal) => { try { return needsConfirmation(classifyGoalRisk(String(goal || '')).risk); } catch { return true; } };
const SAFE = { effect: EFFECT.LOCAL_REVERSIBLE, confirm: false };
const ASK = { effect: EFFECT.LOCAL_DISRUPTIVE, confirm: true };
const writeAsk = (p, what) => { const w = F.writeCheck(p); if (!w.ok) return null; return w.exists ? `${w.abs} already exists. Replace it with ${what}?` : `Save ${what} to ${w.abs}? That is outside my workspace folder.`; };
const writeEffect = (p) => { const w = F.writeCheck(p); return w.ok && !w.needsConfirm ? SAFE : ASK; };

// Shell commands that are never run, confirmed or not. Deliberately narrow:
// the confirmation gate handles ordinary risk; this is for the unrecoverable.
const NEVER_RUN = [
  /\bformat(\.com)?\s+[a-z]:/i, /\bdiskpart\b/i, /\bbcdedit\b/i, /\bcipher\s+\/w/i,
  /\b(rd|rmdir|del|erase|remove-item|rm)\b[^|&;]*\s(["']?)([a-z]:\\?|\\|\/|~|%userprofile%|\$env:userprofile|\$home)\2(\s|$)/i,
  /\breg(\.exe)?\s+delete\s+hk(lm|cr)/i, /\bvssadmin\s+delete/i, /\bnet\s+user\b.*\/(add|delete)/i,
  /\b(invoke-webrequest|iwr|curl|wget)\b[^|]*\|\s*(iex|invoke-expression|powershell|cmd|sh|bash)\b/i,
  /\b(set-mppreference|netsh\s+advfirewall\s+set)\b/i,
  /(^|[\\/\s"'])\.env(\.|\b)|\bid_(rsa|ed25519)\b|\\\.ssh\\|login data/i,
];

export const EXTRA_TOOLS = {
  // ── Files ─────────────────────────────────────────────────────────────────
  file_list: {
    id: 'file_list',
    description: 'List the files and folders inside a folder.',
    schema: { type: 'object', properties: { path: { type: 'string', maxLength: 1000, description: 'Folder path. Relative paths are inside Sammy\'s workspace folder.' } }, required: ['path'] },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 10_000, retries: 0,
    handler: async (a) => F.list(a.path),
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.ok ? `listed ${r.totalFiles} file(s), ${r.totalDirs} folder(s) in ${r.path}` : (r?.error || 'listing failed') }),
  },

  file_info: {
    id: 'file_info',
    description: 'Get the size, type and dates of a file or folder, or check whether it exists.',
    schema: { type: 'object', properties: { path: { type: 'string', maxLength: 1000 } }, required: ['path'] },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 5_000, retries: 0,
    handler: async (a) => F.info(a.path),
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.ok ? `${r.kind} ${r.path}, ${r.bytes} bytes, modified ${r.modified}` : (r?.error || 'not found') }),
  },

  file_read: {
    id: 'file_read',
    description: 'Read a plain-text file (txt, md, csv, json, code, logs). For PDF, Word, Excel or PowerPoint use read_document instead.',
    schema: { type: 'object', properties: { path: { type: 'string', maxLength: 1000 }, maxChars: { type: 'integer', description: 'Most characters to return (default 10000)' } }, required: ['path'] },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 10_000, retries: 0,
    handler: async (a) => F.readText(a.path, a.maxChars),
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.ok ? `read ${r.path} (${r.size} bytes)` : (r?.error || 'read failed') }),
  },

  read_document: {
    id: 'read_document',
    description: 'Read the text of a document: PDF, Word (.docx), Excel (.xlsx), PowerPoint (.pptx), CSV, Markdown or text. Returns the text plus page / slide / sheet counts.',
    schema: { type: 'object', properties: { path: { type: 'string', maxLength: 1000 }, maxChars: { type: 'integer', description: 'Most characters to return (default 12000)' } }, required: ['path'] },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 60_000, retries: 0,
    handler: async (a) => A.readDocument(a.path, a.maxChars),
    verify: async (_a, r) => ({ verified: r?.ok === true && r.chars > 0, evidence: r?.ok ? `read ${path.basename(r.path)} (${r.format}), ${r.chars} characters${r.truncated ? ', truncated' : ''}` : (r?.error || 'read failed') }),
  },

  file_search: {
    id: 'file_search',
    description: 'Find files or folders by name under a folder. Pattern may use * and ? ("*.pdf", "report*") or be a plain word matched anywhere in the name. To search the user\'s Desktop, Documents or Downloads, pass that folder as `directory`.',
    schema: { type: 'object', properties: { pattern: { type: 'string', maxLength: 200 }, directory: { type: 'string', maxLength: 1000, description: 'Folder to search under (default: Sammy\'s workspace)' } }, required: ['pattern'] },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 30_000, retries: 0,
    handler: async (a) => F.search(a.pattern, a.directory),
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.ok ? `${r.count} match(es) for "${r.pattern}" under ${r.directory}${r.capped ? ' (list capped)' : ''}` : (r?.error || 'search failed') }),
  },

  file_write: {
    id: 'file_write',
    description: 'Create a plain-text file (txt, md, json, csv, code) with the given content. A relative path is saved in Sammy\'s workspace folder and needs no confirmation; replacing an existing file, or writing outside the workspace, asks the user first. For Word/Excel/PowerPoint/PDF use create_document.',
    schema: { type: 'object', properties: { path: { type: 'string', maxLength: 1000 }, content: { type: 'string', maxLength: 60000 } }, required: ['path', 'content'] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 10_000, retries: 0,
    effectFor: (a) => writeEffect(a.path),
    confirmText: (a) => writeAsk(a.path, 'this file'),
    handler: async (a) => F.writeText(a.path, a.content),
    // Read it back: the bytes on disk must be the bytes that were asked for.
    verify: async (a, r) => {
      if (!r?.ok) return { verified: false, evidence: r?.error || 'not written' };
      const back = fs.existsSync(r.path) ? fs.readFileSync(r.path, 'utf-8') : null;
      const same = back === String(a.content);
      return { verified: same, evidence: same ? `${r.path} written and read back (${r.bytes} bytes)` : 'the file on disk does not match what was written' };
    },
  },

  file_make_folder: {
    id: 'file_make_folder',
    description: 'Create a folder (and any missing parent folders).',
    schema: { type: 'object', properties: { path: { type: 'string', maxLength: 1000 } }, required: ['path'] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 5_000, retries: 0,
    effectFor: (a) => { const c = F.classify(a.path); return c.zone === 'workspace' || c.zone === 'home' ? SAFE : ASK; },
    handler: async (a) => F.makeFolder(a.path),
    verify: async (_a, r) => { const ok = r?.ok && fs.existsSync(r.path) && fs.statSync(r.path).isDirectory(); return { verified: Boolean(ok), evidence: ok ? `folder exists: ${r.path}` : (r?.error || 'folder was not created') }; },
  },

  file_copy: {
    id: 'file_copy',
    description: 'Copy a file or folder. Never overwrites: if the destination name is taken, pick another. If `to` is an existing folder the item is copied into it.',
    schema: { type: 'object', properties: { from: { type: 'string', maxLength: 1000 }, to: { type: 'string', maxLength: 1000 } }, required: ['from', 'to'] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 60_000, retries: 0,
    effectFor: (a) => { const c = F.classify(a.to); return c.zone === 'workspace' || c.zone === 'home' ? SAFE : ASK; },
    confirmText: (a) => `Copy ${F.classify(a.from).abs} to ${F.classify(a.to).abs}? The destination is outside your user folders.`,
    handler: async (a) => F.transfer(a.from, a.to, { move: false }),
    verify: async (_a, r) => { const ok = r?.ok && fs.existsSync(r.to) && fs.existsSync(r.from); return { verified: Boolean(ok), evidence: ok ? `copy exists at ${r.to}; original still at ${r.from}` : (r?.error || 'copy not found') }; },
  },

  file_move: {
    id: 'file_move',
    description: 'Move or rename a file or folder. Never overwrites an existing destination. Moving something out of the user\'s own folders asks first.',
    schema: { type: 'object', properties: { from: { type: 'string', maxLength: 1000 }, to: { type: 'string', maxLength: 1000 } }, required: ['from', 'to'] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 60_000, retries: 0,
    // A move is undone by moving it back, so inside the user's profile it runs;
    // anything touching another location is confirmed.
    effectFor: (a) => { const s = F.classify(a.from).zone; const d = F.classify(a.to).zone; const ok = (z) => z === 'workspace' || z === 'home'; return ok(s) && ok(d) ? SAFE : ASK; },
    confirmText: (a) => `Move ${F.classify(a.from).abs} to ${F.classify(a.to).abs}? One of those is outside your user folders.`,
    handler: async (a) => F.transfer(a.from, a.to, { move: true }),
    verify: async (_a, r) => { const ok = r?.ok && fs.existsSync(r.to) && !fs.existsSync(r.from); return { verified: Boolean(ok), evidence: ok ? `now at ${r.to}; no longer at ${r.from}` : (r?.error || 'move did not complete') }; },
  },

  // Destructive, and therefore always gated (§12). The gate is the policy
  // engine, not this description.
  file_delete: {
    id: 'file_delete',
    description: 'Delete a file from disk. This is destructive and always requires the user to confirm.',
    schema: { type: 'object', properties: { path: { type: 'string', maxLength: 1000, description: 'Absolute path of the file to delete' } }, required: ['path'] },
    effect: EFFECT.DESTRUCTIVE, confirm: true, timeoutMs: 10_000, retries: 0,
    confirmText: (a) => `Permanently delete ${F.classify(a.path).abs}? This can't be undone.`,
    handler: async (a) => {
      const w = F.writeCheck(a.path);
      if (!w.ok) return w;
      if (!fs.existsSync(w.abs)) return { ok: false, error: 'no_such_file: ' + w.abs };
      if (fs.statSync(w.abs).isDirectory()) return { ok: false, error: 'that is a folder — I only delete single files' };
      fs.unlinkSync(w.abs);
      return { ok: true, deleted: w.abs };
    },
    verify: async (a) => { const abs = F.classify(a.path).abs; const gone = !fs.existsSync(abs); return { verified: gone, evidence: gone ? `${abs} no longer exists` : 'file is still on disk' }; },
  },

  // ── Documents ─────────────────────────────────────────────────────────────
  create_document: {
    id: 'create_document',
    description: 'Create a real document file and save it: Word (docx), Excel (xlsx), PowerPoint (pptx), PDF (pdf), CSV (csv), Markdown (md) or text (txt). Write the WHOLE content as Markdown in `content`: "# Title", "## Section" (a new slide in pptx, a new sheet in xlsx), "- bullets", and "| col | col |" tables (the rows of an xlsx/csv). Saved in Sammy\'s workspace folder unless `folder` says otherwise. Use this whenever the user asks for a report, document, spreadsheet, presentation or PDF — never paste the content into chat instead of creating the file.',
    schema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: A.FORMATS },
        filename: { type: 'string', maxLength: 120, description: 'File name without extension, e.g. "Laptop comparison"' },
        folder: { type: 'string', maxLength: 600, description: 'Optional folder. Absolute, or relative to Sammy\'s workspace.' },
        content: { type: 'string', maxLength: 60000, description: 'The full document content, as Markdown' },
      },
      required: ['format', 'filename', 'content'],
    },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 90_000, retries: 0,
    effectFor: (a) => writeEffect(A.resolveTarget(a)),
    confirmText: (a) => writeAsk(A.resolveTarget(a), `the new ${a.format} document`),
    handler: async (a) => A.createDocument(a),
    verify: async (_a, r) => A.verifyDocument(r),
  },

  // ── Desktop input ─────────────────────────────────────────────────────────
  computer_read_window: {
    id: 'computer_read_window',
    description: 'Read a window\'s controls (buttons, menus, fields) and the text of the focused document. Call this before computer_click to learn the exact control names.',
    schema: { type: 'object', properties: { window: { type: 'string', maxLength: 200, description: 'Part of the window title, e.g. "Notepad"' } }, required: ['window'] },
    effect: EFFECT.OBSERVE_PRIVATE, confirm: false, timeoutMs: 30_000, retries: 0,
    handler: (a) => C.windowControls(a.window),
    verify: async (_a, r) => ({ verified: r?.ok === true && r.count > 0, evidence: r?.ok ? `${r.count} control(s) read from "${r.window}"` : (r?.error || 'could not read the window') }),
  },

  computer_click: {
    id: 'computer_click',
    description: 'Click a button, menu item, tab or link in a desktop application window, by the control\'s visible name. Not for web pages — use browser_click there.',
    schema: { type: 'object', properties: { window: { type: 'string', maxLength: 200, description: 'Part of the window title' }, element: { type: 'string', maxLength: 200, description: 'Visible name of the control to click' } }, required: ['window', 'element'] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 40_000, retries: 0,
    handler: (a) => C.clickElement(a.window, a.element),
    // A click can legitimately change nothing observable — reported UNKNOWN.
    verify: null,
  },

  computer_type: {
    id: 'computer_type',
    description: 'Type text into a desktop application window (it is brought to the front first). The text goes wherever that window\'s cursor is.',
    schema: { type: 'object', properties: { window: { type: 'string', maxLength: 200 }, text: { type: 'string', maxLength: 8000 } }, required: ['window', 'text'] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 40_000, retries: 0,
    handler: (a) => C.typeInto(a.window, a.text),
    verify: async (_a, r) => {
      if (!r?.ok) return { verified: false, evidence: r?.error || 'not typed' };
      if (r.readBack === true) return { verified: true, evidence: `typed ${r.typedChars} character(s) into "${r.window}" and read them back from the document` };
      if (r.readBack === false) return { verified: false, evidence: 'the keys were sent, but the text was not found in the focused document afterwards' };
      return { verified: false, evidence: `sent ${r.typedChars} character(s) to "${r.window}"; this control does not expose its text, so it could not be read back` };
    },
  },

  // ── Click what the user means, from words (position, colour, order, label) ──
  browser_point_click: {
    id: 'browser_point_click',
    description: 'Click an element on the current browser page described in plain words, the way the user said it: "the top left icon", "the blue button", "the third option", "the search icon on the right", "the first video", "the agree checkbox". Highlights it, clicks it like a mouse and reports whether the page changed. If several elements fit equally it does NOT click: it returns the numbered candidates — ask the user which one.',
    schema: { type: 'object', properties: { description: { type: 'string', maxLength: 200 } }, required: ['description'] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 20_000, retries: 0,
    effectFor: (a) => (goalNeedsYes(a.description) ? { effect: EFFECT.DESTRUCTIVE, confirm: true } : SAFE),
    confirmText: (a) => `Click "${String(a.description).slice(0, 120)}"? It could send, delete or buy something.`,
    handler: async (a) => {
      const { clickWhatIMean } = await import('./pointAt.js');
      const r = await clickWhatIMean(/^(click|press|tap|select|open|check)\b/i.test(a.description) ? a.description : 'click ' + a.description);
      if (!r.handled) return { ok: false, error: 'Nothing on the page matches that description.' };
      return r.ask ? { ok: false, ambiguous: true, error: r.message } : { ok: true, result: r.message, changed: r.verified };
    },
    verify: (a, r) => ({ verified: Boolean(r?.ok && r?.changed), evidence: r?.result || r?.error }),
  },

  // ── Routines the user taught Sammy (Teach Sammy) ──
  routine_list: {
    id: 'routine_list', description: 'List the workflows the user has taught Sammy ("download my daily report", …) with their variables.',
    schema: { type: 'object', properties: {} }, effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 10_000, retries: 0,
    handler: async (a, ctx) => { const W = await import('./workflow.js'); return { ok: true, routines: (await W.listRoutines(ctx?.storageKey || 'local')).map((r) => ({ name: r.name, steps: r.steps.length, variables: r.variables, lastRun: r.lastRun })) }; },
    verify: null,
  },
  routine_run: {
    id: 'routine_run',
    description: 'Run a workflow the user taught Sammy, in the current browser tab, by its name. Provide values for its variables (e.g. {"date":"2026-11-12"}). It finds each control by meaning and verifies each step; if it cannot be sure which control to use, or a password/code is needed, it stops and returns needsYou with the reason — relay that to the user, never improvise a click.',
    schema: { type: 'object', properties: { name: { type: 'string', maxLength: 80 }, vars: { type: 'object' }, startAt: { type: 'integer', description: 'step index to resume from after the user helped' } }, required: ['name'] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 240_000, retries: 0,
    // A taught routine can click Submit/Send/Pay; running one always asks first.
    effectFor: () => ASK,
    confirmText: (a) => `Run your taught routine "${String(a.name).slice(0, 60)}"? It will repeat the steps you showed me.`,
    handler: async (a, ctx) => {
      const W = await import('./workflow.js'); const r = await W.findRoutine(ctx?.storageKey || 'local', a.name);
      if (!r) return { ok: false, error: `I haven't been taught a routine called "${a.name}".` };
      const out = await W.runRoutine(r, a.vars || {}, { startAt: a.startAt || 0 });
      return out.ok ? { ok: true, status: 'done', steps: out.steps.map((s) => s.text + ' — ' + s.status) } : { ok: false, status: out.status, needsYou: out.status === 'needs-you', reason: out.reason || out.error, stepIndex: out.stepIndex, candidates: out.candidates };
    },
    verify: (a, r) => ({ verified: Boolean(r?.ok), evidence: r?.ok ? 'every step verified' : (r?.reason || r?.error || 'did not complete') }),
  },

  // ── Scheduler: run a mission later or repeatedly (persistent, backend-run) ──
  schedule_task: {
    id: 'schedule_task',
    description: 'Schedule something for Sammy to do later or repeatedly: "check my college portal every weekday at 8", "research X at 6 PM", "every Monday open my project folder". Persistent — survives restarts. kind: once (with at = ISO date-time, local time), daily (time HH:MM), weekly (time + days like mon,tue,wed,thu,fri for weekdays), interval (everyMinutes). Unattended runs cannot confirm risky actions. For a simple alarm/reminder the user wants to HEAR, prefer the alarm tool instead.',
    schema: { type: 'object', properties: { goal: { type: 'string', maxLength: 600, description: 'What Sammy should do, written as a standalone instruction' }, kind: { type: 'string', enum: ['once', 'daily', 'weekly', 'interval'] }, at: { type: 'string', description: 'ISO date-time for once' }, time: { type: 'string', description: 'HH:MM 24h for daily/weekly' }, days: { type: 'array', items: { type: 'string' } }, everyMinutes: { type: 'integer' } }, required: ['goal', 'kind'] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 15_000, retries: 0,
    handler: async (a, ctx) => {
      const SCH = await import('./scheduler.js');
      const job = await SCH.addJob(ctx?.storageKey || 'local', a);
      return { ok: true, id: job.id, next: job.next, duplicate: Boolean(job.duplicate), note: 'Runs only while Sammy is running; if the PC is off at that time it is recorded as missed, not run.' };
    },
    verify: (a, r) => ({ verified: Boolean(r?.ok && r?.next), evidence: r?.next ? 'stored; next run ' + r.next : 'not stored' }),
  },
  schedule_list: {
    id: 'schedule_list', description: 'List the user\'s scheduled tasks with next/last run and status.',
    schema: { type: 'object', properties: {} }, effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 10_000, retries: 0,
    handler: async (a, ctx) => { const SCH = await import('./scheduler.js'); return { ok: true, jobs: (await SCH.listJobs(ctx?.storageKey || 'local')).map((j) => ({ id: j.id, goal: j.goal, kind: j.kind, next: j.next, status: j.status, lastResult: j.history?.[0]?.result })) }; },
    verify: null,
  },
  schedule_cancel: {
    id: 'schedule_cancel', description: 'Cancel a scheduled task by id (use schedule_list first).',
    schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }, effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 10_000, retries: 0,
    handler: async (a, ctx) => { const SCH = await import('./scheduler.js'); return { ok: await SCH.cancelJob(ctx?.storageKey || 'local', a.id) }; },
    verify: (a, r) => ({ verified: Boolean(r?.ok), evidence: r?.ok ? 'cancelled' : 'no such task' }),
  },

  // ── PC controls: real volume / mute / brightness, read back after setting ──
  system_control: {
    id: 'system_control',
    description: 'Change the PC\'s own settings directly: volume to an exact level, volume up/down, mute/unmute, screen brightness. ALWAYS use this for volume/brightness/mute — never press keys in a window for that. The result reports the real level read back from Windows.',
    schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['volume_set', 'volume_up', 'volume_down', 'mute', 'unmute', 'volume_status', 'brightness_set'] },
        level: { type: 'integer', description: '0-100, for volume_set and brightness_set' },
      },
      required: ['action'],
    },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 20_000, retries: 0,
    handler: async (a) => {
      const { getActionById, runAction } = await import('../actionEngine.js');
      const lvl = Math.max(0, Math.min(100, Number(a.level ?? 50)));
      const [id, params] = {
        volume_set: ['volume_set', { level: lvl }], volume_up: ['volume_dir', { dir: 'up', steps: 5 }], volume_down: ['volume_dir', { dir: 'down', steps: 5 }],
        mute: ['mute', { wantMute: true }], unmute: ['mute', { wantMute: false }], volume_status: ['volume_status', {}], brightness_set: ['brightness', { level: lvl }],
      }[a.action] || [];
      if (!id) return { ok: false, error: 'unknown action ' + a.action };
      const r = await runAction(getActionById(id), params, null, { preAuthorized: true }); // the mission policy gate already decided
      return r?.ok ? { ok: true, result: r.message } : { ok: false, error: r?.message || 'did not work' };
    },
    verify: (a, r) => ({ verified: Boolean(r?.ok), evidence: r?.result || r?.error }),
  },

  // Deliberate pauses the user asked for ("hold 1 second, then…").
  wait: {
    id: 'wait',
    description: 'Wait a number of seconds before the next step, only when the user asked for a pause or a page/app needs time.',
    schema: { type: 'object', properties: { seconds: { type: 'number', description: '0.2 to 30' } }, required: ['seconds'] },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 35_000, retries: 0,
    handler: async (a) => { const s = Math.max(0.2, Math.min(30, Number(a.seconds) || 1)); await new Promise((r) => setTimeout(r, s * 1000)); return { ok: true, waited: s }; },
    verify: null,
  },

  computer_press_keys: {
    id: 'computer_press_keys',
    description: 'Press a key or keyboard shortcut in a desktop window: "enter", "tab", "esc", "ctrl+s", "ctrl+a", "alt+f4", "f5". One key or one combination per call. Shortcuts that close things ask the user first.',
    schema: { type: 'object', properties: { window: { type: 'string', maxLength: 200 }, keys: { type: 'string', maxLength: 40 } }, required: ['window', 'keys'] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 30_000, retries: 0,
    effectFor: (a) => (C.keysAreDisruptive(a.keys) ? ASK : SAFE),
    confirmText: (a) => `Press ${String(a.keys).toLowerCase()} in "${a.window}"? That can close it or discard work.`,
    handler: (a) => C.pressKeys(a.window, a.keys),
    verify: null,
  },

  // ── Operate the screen like a person (agent/visionLoop.js) ────────────────
  // The see → decide → click/type → check loop that already existed in the
  // older engine and was never reachable from this one. It reads the window's
  // controls first (fast, exact names) and falls back to looking at pixels,
  // re-checks the screen after every action, recovers when an action changed
  // nothing, and only reports success when the goal is independently seen to
  // be reached.
  computer_do: {
    id: 'computer_do',
    description: 'Do something in whatever is on the user\'s screen, the way a person would: look at the screen, click buttons and menus, type, scroll, and check the result after each action, until the goal is reached. Use this when the user is stuck ("I need to get to X", "turn on Y in this app", "where is the setting for Z"), or for any task inside a desktop app that the other tools cannot name exactly. The goal must be what the user actually asked for, in their own words; never add a change they did not ask for. Bring the right app to the front first (computer_open_app / computer_focus_window) when it is not already.',
    schema: {
      type: 'object',
      properties: {
        goal: { type: 'string', maxLength: 400, description: 'What should be true on screen when this is done' },
        maxSteps: { type: 'integer', description: 'Most see-and-act cycles (default 10, at most 16)' },
      },
      required: ['goal'],
    },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 240_000, retries: 0,
    // A goal that would send, post, buy or delete is asked about first — the
    // loop itself would otherwise refuse it, and asking is the useful answer.
    effectFor: (a) => (goalNeedsYes(a.goal) ? { effect: EFFECT.DESTRUCTIVE, confirm: true } : SAFE),
    confirmText: (a) => `Let me do this on your screen? "${String(a.goal).slice(0, 200)}" — it could send, delete or buy something.`,
    handler: async (a, ctx) => {
      // Hard check, in code: a goal that would CHANGE something the user never
      // mentioned is refused before anything is clicked. Found live 2026-11-12:
      // asked to "get to the Display settings page", the model passed an
      // example goal that switched Night light on.
      const scope = beyondRequest(String(a.goal), String(ctx?.userGoal || ''));
      if (scope) return { ok: false, error: `That goes beyond what was asked: the request never mentioned "${scope}". Do only what the user asked ? navigating there is fine, changing it is not.` };
      // The one desktop agent (agent/v3/screenTask.js): the same loop a spoken "control my screen" uses. The older vision loop
      // below runs only when nothing at all could be read from the screen.
      const { doOnScreen } = await import('./screenTask.js');
      const { askForScreenStep } = await import('./brain.js');
      const d = await doOnScreen(String(a.goal), {
        ask: askForScreenStep,
        onStep: (line) => { try { ctx?.progress?.(String(line).slice(0, 160)); } catch { /* UI only */ } },
      }).catch(() => null);
      if (d) {
        return { ok: d.ok, error: d.ok ? undefined : d.message, message: d.message, actions: d.steps.length, trail: d.steps.slice(-12).map((s) => String(s).slice(0, 140)) };
      }
      const { runVisionGoal } = await import('../visionLoop.js');
      const steps = Math.min(16, Math.max(2, Number(a.maxSteps) || 10));
      const r = await runVisionGoal(String(a.goal), {
        maxSteps: steps,
        storageKey: ctx?.storageKey,
        // Reached only after the policy gate passed: a goal that needs a yes
        // was asked about (effectFor above), so it has been approved here.
        confirmed: goalNeedsYes(a.goal),
        onStep: (line) => { try { ctx?.progress?.(String(line).slice(0, 160)); } catch { /* UI only */ } },
      });
      if (r?.needsConfirmation) return { ok: false, error: r.message || 'this needs your confirmation' };
      return {
        ok: Boolean(r?.ok),
        error: r?.ok ? undefined : (r?.message || 'could not reach the goal on screen'),
        message: r?.message, actions: (r?.steps || []).length,
        trail: (r?.steps || []).slice(-12).map((s) => (typeof s === 'string' ? s : (s?.line || s?.action || JSON.stringify(s)).slice(0, 140))),
        sawAtEnd: r?.sawAtEnd ? String(r.sawAtEnd).slice(0, 400) : undefined,
      };
    },
    verify: async (_a, r) => ({
      verified: r?.ok === true,
      evidence: r?.ok ? `reached on screen after ${r.actions} action(s): ${String(r.message || '').slice(0, 160)}` : (r?.error || 'not reached'),
    }),
  },

  // ── Browser tabs, scrolling, capture ──────────────────────────────────────
  browser_scroll: {
    id: 'browser_scroll',
    description: 'Scroll the current web page: down, up, top or bottom.',
    schema: { type: 'object', properties: { direction: { type: 'string', enum: ['down', 'up', 'top', 'bottom'] } }, required: ['direction'] },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 15_000, retries: 0,
    handler: (a) => B.scroll(a.direction),
    verify: null,
  },

  browser_new_tab: {
    id: 'browser_new_tab',
    description: 'Open a URL in a NEW tab of Sammy\'s browser, keeping the current tab open. Use for comparing pages side by side.',
    schema: { type: 'object', properties: { url: { type: 'string', maxLength: 2000 } }, required: ['url'] },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 30_000, retries: 0,
    handler: async (a, ctx) => {
      const u = String(a.url || '').trim();
      if (!/^https?:\/\//i.test(u)) return { ok: false, error: 'bad_url: ' + u };
      const o = await B.openBrowser({ storageKey: ctx?.storageKey, front: false });
      if (!o.ok) return o;
      const before = (await B.tabs()).count;
      await B.newTab(u);
      await new Promise((r) => setTimeout(r, 1500));
      const after = await B.tabs();
      return { ok: true, opened: u, tabsBefore: before, tabsAfter: after.count, tabs: after.tabs };
    },
    verify: async (_a, r) => ({ verified: r?.ok && r.tabsAfter > r.tabsBefore, evidence: r?.ok ? `${r.tabsAfter} tab(s) open (was ${r.tabsBefore})` : (r?.error || 'tab not opened') }),
  },

  browser_switch_tab: {
    id: 'browser_switch_tab',
    description: 'Switch Sammy\'s browser to another open tab, by its number from browser_tabs or by part of its title or URL.',
    schema: { type: 'object', properties: { tab: { type: 'string', maxLength: 300, description: 'Tab number ("2") or part of its title/URL' } }, required: ['tab'] },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 15_000, retries: 0,
    handler: async (a) => {
      const raw = String(a.tab).trim();
      const r = await B.switchTab(/^\d+$/.test(raw) ? Number(raw) : raw);
      return { ok: true, url: r.url, title: r.title };
    },
    verify: async (_a, r) => ({ verified: Boolean(r?.url), evidence: r?.url ? `now on tab "${r.title || r.url}"` : 'tab not found' }),
  },

  browser_close_tab: {
    id: 'browser_close_tab',
    description: 'Close the current tab in Sammy\'s browser.',
    schema: { type: 'object', properties: {}, required: [] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 15_000, retries: 0,
    handler: async () => {
      const before = (await B.tabs()).count;
      if (before <= 1) return { ok: false, error: 'that is the only tab — closing it would close the browser' };
      await B.closeTab();
      await new Promise((r) => setTimeout(r, 400));
      const after = await B.tabs();
      if (after.tabs[0]) await B.switchTab(1).catch(() => {});
      return { ok: true, tabsBefore: before, tabsAfter: after.count };
    },
    verify: async (_a, r) => ({ verified: r?.ok && r.tabsAfter < r.tabsBefore, evidence: r?.ok ? `${r.tabsAfter} tab(s) open (was ${r.tabsBefore})` : (r?.error || 'not closed') }),
  },

  browser_screenshot: {
    id: 'browser_screenshot',
    description: 'Save a screenshot (PNG) of the current web page to Sammy\'s workspace folder.',
    schema: { type: 'object', properties: { filename: { type: 'string', maxLength: 100, description: 'Optional file name without extension' } }, required: [] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 30_000, retries: 0,
    handler: async (a) => {
      const shot = await B.screenshot();
      if (!shot?.b64) return { ok: false, error: 'the browser returned no image' };
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const name = (String(a.filename || '').replace(/\.png$/i, '').replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').trim() || `screenshot-${stamp}`) + '.png';
      let w = F.writeCheck(path.join('Screenshots', name));
      if (w.ok && w.exists) w = F.writeCheck(path.join('Screenshots', name.replace(/\.png$/, `-${stamp}.png`)));
      if (!w.ok) return w;
      fs.mkdirSync(path.dirname(w.abs), { recursive: true });
      fs.writeFileSync(w.abs, Buffer.from(shot.b64, 'base64'));
      return { ok: true, path: w.abs, bytes: fs.statSync(w.abs).size };
    },
    // A PNG starts with a fixed 8-byte signature — check it is really an image.
    verify: async (_a, r) => {
      if (!r?.ok || !fs.existsSync(r.path)) return { verified: false, evidence: r?.error || 'no file' };
      const head = Buffer.alloc(8); const fd = fs.openSync(r.path, 'r'); fs.readSync(fd, head, 0, 8, 0); fs.closeSync(fd);
      const png = head.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      return { verified: png && r.bytes > 1000, evidence: png ? `PNG saved at ${r.path} (${r.bytes} bytes)` : 'the saved file is not a valid PNG' };
    },
  },

  // ── Shell ─────────────────────────────────────────────────────────────────
  execute_command: {
    id: 'execute_command',
    description: 'Run a shell command on the user\'s computer (cmd syntax). Always requires the user to confirm. Prefer the dedicated file / document / app tools; use this for things they cannot do, such as running tests, git, or a build.',
    schema: { type: 'object', properties: { command: { type: 'string', maxLength: 2000 }, cwd: { type: 'string', maxLength: 1000, description: 'Working directory (optional)' } }, required: ['command'] },
    effect: EFFECT.LOCAL_DISRUPTIVE, confirm: true, timeoutMs: 130_000, retries: 0,
    confirmText: (a) => `Run this command on your computer?\n${String(a.command).slice(0, 300)}`,
    handler: async (a) => {
      const cmd = String(a.command || '').trim();
      const hit = NEVER_RUN.find((rx) => rx.test(cmd));
      if (hit) return { ok: false, error: 'I do not run that command: it can destroy data, change security settings or expose credentials.' };
      const cwd = a.cwd ? F.readCheck(a.cwd) : { ok: true, abs: F.workspaceDir() };
      if (!cwd.ok) return cwd;
      const { exec } = await import('child_process');
      return new Promise((resolve) => {
        // Async on purpose: execSync froze the whole server — every other
        // request, including STOP — for as long as the command ran.
        exec(cmd, { cwd: cwd.abs, timeout: 120_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
          const out = String(stdout || '').slice(-6000);
          const errText = String(stderr || '').slice(-3000);
          if (err) return resolve({ ok: false, error: `exit ${err.code ?? '?'}${err.killed ? ' (timed out)' : ''}: ${(errText || err.message).slice(0, 1500)}`, output: out });
          resolve({ ok: true, command: cmd, cwd: cwd.abs, exitCode: 0, output: out, stderr: errText || undefined });
        });
      });
    },
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.ok ? 'command exited 0' : (r?.error || 'command failed') }),
  },
};
