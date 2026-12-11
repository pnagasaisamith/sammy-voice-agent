// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/modes.js — HOW MUCH SAMMY MAY DO WITHOUT ASKING.
//
// Three modes, chosen by the user in Settings and enforced in mission.js — in
// code, before a tool runs. A model cannot change its own mode and cannot argue
// its way past one.
//
//   observe      Look, research, read, plan. Nothing that changes the computer
//                or anything outside it is even offered to the model.
//   assist       (default) Ordinary reversible work runs. Anything riskier —
//                replacing a file, writing outside the workspace, looking at
//                the screen, closing things, commands — asks first.
//   autonomous   For approved multi-step work. Sammy may also create NEW files
//                anywhere in the user's own folders and read the windows it is
//                working in, without stopping to ask each time.
//
// What NO mode unlocks: deleting, overwriting an existing file, shell commands,
// shortcuts that close things, anything outbound (messages, purchases, forms),
// and anything the policy engine forbids. Those always ask, or are refused.
// ─────────────────────────────────────────────────────────────────────────────

import { getUserStore, setUserStore } from '../../memory/uiStore.js';
import { EFFECT } from '../../core/risk.js';
import { writeCheck, classify } from './files.js';

export const MODES = ['observe', 'assist', 'autonomous'];
const KEY = 'v3-autonomy-mode';

export async function getMode(storageKey) {
  const v = await getUserStore(storageKey, KEY).catch(() => null);
  return MODES.includes(v?.mode) ? v.mode : 'assist';
}

export async function setMode(storageKey, mode) {
  if (!MODES.includes(mode)) return { ok: false, error: 'unknown_mode', known: MODES };
  await setUserStore(storageKey, KEY, { mode, at: new Date().toISOString() });
  return { ok: true, mode };
}

const READ_ONLY = new Set([EFFECT.INFORMATIONAL, EFFECT.OBSERVE_PRIVATE]);

/** Tool ids withheld from the model entirely in this mode. */
export function withheldIn(mode, tools) {
  if (mode !== 'observe') return [];
  return Object.values(tools)
    .filter((t) => !READ_ONLY.has(t.effect) && !t.terminal)
    // A tool whose effect varies per call is withheld too: in Observe there is
    // no "safe variant" of writing a file.
    .map((t) => t.id);
}

/** Would Observe mode refuse this specific call? (Second line of defence.) */
export function blockedInObserve(tool, risk) {
  return !tool.terminal && !(READ_ONLY.has(tool.effect) && READ_ONLY.has(risk.effect));
}

// The only calls Autonomous mode may wave through a confirmation for.
const NEW_FILE_TOOLS = { file_write: (a) => a.path, file_make_folder: (a) => a.path, file_copy: (a) => a.to, file_move: (a) => a.to };
const WINDOW_READS = new Set(['computer_read_window', 'computer_list_windows']);

/**
 * In Autonomous mode, may this confirmation be skipped?
 * @returns {string|null} the reason it is allowed, or null to ask as usual
 */
export async function autonomousAllows(tool, args, resolveDocTarget) {
  if (WINDOW_READS.has(tool.id)) return 'reading a window during an autonomous mission';
  let target = null;
  if (NEW_FILE_TOOLS[tool.id]) target = NEW_FILE_TOOLS[tool.id](args);
  else if (tool.id === 'create_document' && resolveDocTarget) target = resolveDocTarget(args);
  if (!target) return null;
  const w = writeCheck(target);
  if (!w.ok || w.exists) return null;               // never an overwrite
  if (w.zone !== 'home' && w.zone !== 'workspace') return null; // only the user's own folders
  if (tool.id === 'file_move' && !['home', 'workspace'].includes(classify(args.from).zone)) return null;
  return 'creating a new file in your own folders during an autonomous mission';
}

export const MODE_PROMPT = {
  observe: `
YOU ARE IN OBSERVE MODE
- You may look, read, research and plan. You may NOT change anything: no files
  created or moved, no apps opened, no typing or clicking, no reminders.
- Do the investigation, then finish with what you found and the exact steps you
  WOULD take. Say that Observe mode is on and can be changed in Settings.`,
  assist: '',
  autonomous: `
YOU ARE IN AUTONOMOUS MODE
- The user has asked you to carry multi-step work through without checking in
  at every step. Keep going until the whole goal is done and verified.
- Deleting, overwriting, commands and anything sent to other people still stop
  for their approval. Do not look for ways around that.`,
};
