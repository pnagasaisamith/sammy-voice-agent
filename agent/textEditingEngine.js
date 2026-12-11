// ─────────────────────────────────────────────────────────────────────────────
// agent/textEditingEngine.js — generic Text Editing capability (permanent
// engineering law: capability, not example — this is not "edit my resume"
// or "fix my Python file," it's arbitrary text-file editing. Works
// identically on a .txt, .py, .js, .html, .css, .csv, .md, .json, or a file
// extension that doesn't exist yet, because it operates on TEXT, never on
// any language's syntax or any specific application/IDE).
//
// New outcome, stated honestly: nothing before this could write a single
// byte into a real file. Everything else built tonight reads (search_files),
// moves (fileManagementEngine), or executes device actions — none of it
// PRODUCES new content in a file the user already has. This is the first
// capability that does.
//
// Scoped deliberately narrow, not because bigger isn't possible, but because
// bigger isn't PROVEN yet: targeted edits only (find/replace one exact
// occurrence set, insert at a line, or append) — never a full-file rewrite.
// A full-file rewrite is a much larger blast radius for a capability being
// exercised for the very first time; a targeted, verifiable change is the
// honest "smallest complete capability" this project has built everything
// else on. Every edit is verified by re-reading the file afterward — Rule
// Zero applies to file writes exactly as it applies to device actions:
// never claim a change happened without evidence it actually did.
// ─────────────────────────────────────────────────────────────────────────────

import { readFileSync, writeFileSync, copyFileSync, mkdirSync, existsSync, statSync } from 'fs';
import { dirname, resolve } from 'path';
// Shares fileManagementEngine.js's sandbox denylist (systematic defect
// audit, BUG-024): this module previously had NO equivalent check at all —
// a chat message with an absolute path could reach editTextFile/
// createTextFile pointed at e.g. .ssh/config with nothing to stop it, an
// inconsistent trust boundary compared to its sibling file-management
// capability. Reusing the SAME denylist rather than inventing a second one.
import { blockIfDangerous } from './fileManagementEngine.js';

const MAX_EDITABLE_BYTES = 2_000_000; // ~2MB — real source/text files are nowhere near this; guards against accidentally treating a huge/binary file as text
const BINARY_EXT_RE = /\.(exe|dll|png|jpg|jpeg|gif|zip|rar|7z|pdf|docx?|xlsx?|pptx?|mp3|mp4|mov|avi|bin|dat)$/i;

function assertEditable(path) {
  // Checked against the fully resolved path, same convention
  // fileManagementEngine.js's own denylist relies on, so a `../` trick
  // lands on the same real path this check sees.
  const blocked = blockIfDangerous(resolve(path));
  if (blocked) return blocked;
  if (!existsSync(path)) return { ok: false, message: `"${path}" doesn't exist.` };
  if (BINARY_EXT_RE.test(path)) return { ok: false, message: `"${path}" doesn't look like a text file — this capability only edits text.` };
  const size = statSync(path).size;
  if (size > MAX_EDITABLE_BYTES) return { ok: false, message: `"${path}" is too large (${Math.round(size / 1e6)}MB) to edit safely this way.` };
  return { ok: true };
}

export function readTextFile(path) {
  const check = assertEditable(path);
  if (!check.ok) return check;
  try {
    return { ok: true, content: readFileSync(path, 'utf8') };
  } catch (e) {
    const reason = e.code === 'ENOENT' ? "it doesn't exist" : e.code === 'EACCES' || e.code === 'EPERM' ? "I don't have permission to open it" : "I couldn't open it";
    return { ok: false, message: `Couldn't read "${path}" — ${reason}.` };
  }
}

// One targeted change per call — deliberately not a batch/multi-edit API
// yet, matching this project's own "prove the smallest real case before
// generalizing" discipline. `edit` is exactly one of:
//   { find, replace }        — replace an exact substring (must occur
//                               exactly once — ambiguous/absent matches fail
//                               honestly rather than guessing which one, or
//                               silently replacing every occurrence)
//   { insertAtLine, text }   — insert a new line at a 1-based line number
//   { appendText }           — add text at the end of the file
export function editTextFile(path, edit) {
  const before = readTextFile(path);
  if (!before.ok) return before;

  let after;
  if ('find' in edit) {
    const occurrences = before.content.split(edit.find).length - 1;
    if (occurrences === 0) return { ok: false, message: `Couldn't find "${edit.find}" in "${path}" — nothing changed.` };
    if (occurrences > 1) return { ok: false, message: `"${edit.find}" appears ${occurrences} times in "${path}" — too ambiguous to safely replace just one. Be more specific.` };
    after = before.content.replace(edit.find, edit.replace);
  } else if ('insertAtLine' in edit) {
    const lines = before.content.split('\n');
    const i = Math.max(0, Math.min(lines.length, edit.insertAtLine - 1));
    lines.splice(i, 0, edit.text);
    after = lines.join('\n');
  } else if ('appendText' in edit) {
    after = before.content + (before.content.endsWith('\n') ? '' : '\n') + edit.appendText;
  } else {
    return { ok: false, message: 'No recognized edit given (expected find/replace, insertAtLine, or appendText).' };
  }

  // Version/backup before modification (2026-08-14, Computer Intelligence
  // architecture item 263) — real gap: editTextFile() overwrote the file
  // with zero way to recover the pre-edit version if the change was wrong
  // (a find/replace that matched the RIGHT text in the WRONG intended
  // place, or the user just regrets it) — the original content was simply
  // gone once writeFileSync completed. Mirrors the EXACT convention this
  // codebase already uses for its own memory files (memory/memoryManager.js's
  // save(): snapshot the current good copy to `<file>.bak` before writing
  // the new one) rather than inventing a second backup scheme. Best-effort —
  // a failed backup must never block a wanted edit (matches memoryManager.js's
  // own "backup is best effort" comment), but IS logged so a silent failure
  // here isn't invisible.
  try { copyFileSync(path, path + '.bak'); } catch (e) { console.error(`[textEditingEngine] backup of "${path}" failed (edit proceeds anyway):`, e.message); }

  try {
    writeFileSync(path, after, 'utf8');
  } catch (e) {
    const reason = e.code === 'EACCES' || e.code === 'EPERM' ? "I don't have permission to write there" : "I couldn't save it";
    return { ok: false, message: `Couldn't write to "${path}" — ${reason}.` };
  }

  // Verification checkpoint (Rule Zero applied to file writes): re-read the
  // file for real rather than trusting that writeFileSync not throwing means
  // the content is actually correct — a full round-trip proof, the same
  // standard every other capability built this session has been held to.
  const verify = readTextFile(path);
  if (!verify.ok) return { ok: false, message: `Wrote to "${path}" but couldn't verify the result: ${verify.message}` };
  const changeLanded = verify.content === after;
  if (!changeLanded) return { ok: false, message: `Wrote to "${path}" but the file doesn't match what was expected on re-read — reporting this honestly rather than claiming success.` };

  return { ok: true, message: `Edited "${path}" and verified the change is really there. (Previous version saved as "${path}.bak" if you need to undo.)` };
}

// createTextFile: the missing primitive found while building Universal
// Coding (2026-08-07) — editTextFile() above deliberately REFUSES anything
// that doesn't already exist (assertEditable's existsSync check), which is
// correct for "edit," but means Sammy had NO way to create a genuinely new
// file at all — a hard blocker for any "build X" outcome, not just "fix X".
// Same safety discipline as the rest of this file: NEVER overwrites an
// existing file (that's still editTextFile's job, with its own explicit
// find/replace/insert contract) — this is create-only, and refuses
// honestly the moment the target already exists rather than silently
// clobbering it. Creates parent directories as needed (a real "build a
// project" outcome routinely needs a fresh subfolder), verified by the
// same re-read-after-write round-trip every other write in this file uses.
export function createTextFile(path, content) {
  const blocked = blockIfDangerous(resolve(path));
  if (blocked) return blocked;
  if (existsSync(path)) return { ok: false, message: `"${path}" already exists — use an edit, not a create, so nothing gets silently overwritten.` };
  if (BINARY_EXT_RE.test(path)) return { ok: false, message: `"${path}" doesn't look like a text file — this capability only creates text.` };
  const text = content ?? '';
  if (Buffer.byteLength(text, 'utf8') > MAX_EDITABLE_BYTES) return { ok: false, message: `That content is too large (${Math.round(Buffer.byteLength(text, 'utf8') / 1e6)}MB) to create safely this way.` };
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, 'utf8');
  } catch (e) {
    const reason = e.code === 'EACCES' || e.code === 'EPERM' ? "I don't have permission to write there" : "I couldn't save it";
    return { ok: false, message: `Couldn't create "${path}" — ${reason}.` };
  }
  const verify = readTextFile(path);
  if (!verify.ok) return { ok: false, message: `Created "${path}" but couldn't verify the result: ${verify.message}` };
  if (verify.content !== text) return { ok: false, message: `Created "${path}" but the file doesn't match what was expected on re-read — reporting this honestly rather than claiming success.` };
  return { ok: true, message: `Created "${path}" and verified the content is really there.` };
}

// Capability-registry-facing entry point. `goal.params`:
// { path, find?, replace?, insertAtLine?, text?, appendText? }
export async function editFile(goal) {
  const { path, find, replace, insertAtLine, text, appendText } = goal.params || {};
  if (!path) return { ok: false, message: 'No file given to edit.' };
  let edit;
  if (find !== undefined) edit = { find, replace: replace ?? '' };
  else if (insertAtLine !== undefined) edit = { insertAtLine, text: text ?? '' };
  else if (appendText !== undefined) edit = { appendText };
  else return { ok: false, message: 'No edit instruction given (need find/replace, insertAtLine, or appendText).' };
  return editTextFile(path, edit);
}
