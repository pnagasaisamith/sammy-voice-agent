// ─────────────────────────────────────────────────────────────────────────────
// agent/taskPlanner.js — REAL compound multi-step task planning.
//
// Root-cause fix for the live incident where "Find my assignment PDF, tell me
// what I need to do, remind me tomorrow evening, then open it." got flat-split
// into independent fragments and mis-matched against unrelated actions (disk
// check, screen vision, a scene that opened apps + music) with zero real
// understanding of SEQUENCE or REFERENCE. The batch-size safety cap in
// server.js's runSteps stops the damage but doesn't fix the intelligence gap.
//
// This module is intentionally narrow: it only takes over for messages that
// show REAL task structure — a clause that establishes a "thing" (a file
// search) followed by clause(s) that refer back to it ("it"/"that") or ask
// about it ("tell me what I need to do"). Every other compound message (e.g.
// "open youtube and play X") still flows through the existing, already-
// verified detectActions()/extractIntents()/runSteps() flat-step path
// unchanged — planCompoundTask() returns null for those so nothing regresses.
//
// A Task step never runs before its dependency has resolved. If a dependency
// fails or is ambiguous, ONLY the steps that depend on it are blocked —
// independent steps (e.g. "remind me tomorrow evening") still run and get
// honestly reported regardless of what happened to the file-search branch.
// ─────────────────────────────────────────────────────────────────────────────

import { detectActions, getActionById, runAction, describeAction, isSafe } from './actionEngine.js';
import { verifyStep } from './verifyStep.js';
import { pushEntity } from './conversationState.js';

const BACKREF_RE = /\b(it|that|this|the file|the pdf|the document)\b/i;
// Matches a positive file-ish keyword ANYWHERE in the object (not requiring
// a trailing word boundary before it) OR just a generic "find/search my X"
// shape with a non-file exclusion list — same approach the standalone
// search_files action already uses. Found live: the old version required
// \bassignment\b etc as a STANDALONE word, so a squished-together filename
// reference like "find my labreport" (no space before "report") never
// matched at all, silently downgrading the whole message to the old flat
// path where the summarize/open steps have no home and just vanish.
const FILE_SEARCH_NONFILE_RE = /\b(phone|location|keys|way|car|glasses|answer|word|number|restaurant|place (?:to|near)|flight|deal|recipe|job|quote|hotel|price|route|song|video|movie)\b/i;
function isFileSearchClause(text) {
  const m = text.match(/\b(?:find|search for|look for|locate)\s+(?:my\s+|the\s+)?(.+)$/i);
  if (!m) return false;
  const obj = m[1].trim();
  if (!obj || FILE_SEARCH_NONFILE_RE.test(obj)) return false;
  return true;
}
const SUMMARIZE_RE = /\b(tell me what i (?:need|have) to do|what (?:do|should) i (?:need to |)do|summar(?:y|ize)|what does it say|read (?:it|that) (?:out|to me)|what'?s in it)\b/i;
const OPEN_RE = /\bopen\b/i;

// Very small, honest clause splitter — split on commas / "then" / semicolons,
// preserving raw clause text and ORDER (unlike actionEngine's splitSteps,
// which immediately tries to match each fragment against every action).
function splitClauses(input) {
  const parts = input
    .split(/\s*,\s*(?:then\s+)?|\s+(?:and\s+)?then\s+|\s*;\s*/i)
    .map(s => s.trim())
    .filter(Boolean);
  return parts.length ? parts : [input.trim()];
}

function extractSearchQuery(clauseText) {
  const m = clauseText.match(/\b(?:find|search for|look for|locate)\s+(?:my\s+|the\s+)?(.+?)\s*[?.!]*$/i);
  return m ? m[1].trim() : clauseText.trim();
}

// Returns null if this message doesn't show real multi-step task structure —
// callers should fall back to the normal flat-step path in that case.
export function planCompoundTask(message) {
  const clauses = splitClauses(message);
  if (clauses.length < 2) return null;

  const steps = clauses.map((text, i) => ({
    index: i, text, kind: null, dependsOn: [], query: null,
    actionMatch: null, status: 'pending', result: null,
  }));

  let lastFileEntityStep = null;
  let sawFileFlow = false;

  for (const step of steps) {
    if (isFileSearchClause(step.text)) {
      step.kind = 'file_search';
      step.query = extractSearchQuery(step.text);
      lastFileEntityStep = step.index;
      sawFileFlow = true;
      continue;
    }
    if (SUMMARIZE_RE.test(step.text) && lastFileEntityStep != null) {
      step.kind = 'file_summarize';
      step.dependsOn = [lastFileEntityStep];
      sawFileFlow = true;
      continue;
    }
    if (BACKREF_RE.test(step.text) && OPEN_RE.test(step.text) && lastFileEntityStep != null) {
      step.kind = 'file_open';
      step.dependsOn = [lastFileEntityStep];
      sawFileFlow = true;
      continue;
    }
    // Everything else: try the SAME single-clause matcher the flat path uses,
    // so "remind me tomorrow evening" or "open spotify" inside a compound
    // message still resolve to a real, independently-runnable action.
    const singleMatch = detectActions(step.text);
    if (singleMatch.length === 1) {
      step.kind = 'action';
      step.actionMatch = singleMatch[0];
      continue;
    }
    // Nothing real matched and it's not a recognized file-flow clause.
    // Honestly unsupported — NOT force-matched to a random unrelated action
    // (this is exactly what caused the live incident).
    step.kind = 'unsupported';
  }

  // Only take over if there's an actual file-flow chain (the specific gap
  // this module exists to fix). A plain "open X and play Y" message has no
  // file_search/file_summarize/file_open steps and no dependency edges —
  // return null so the existing flat path (already tested) keeps owning it.
  if (!sawFileFlow) return null;
  return { goal: message, steps };
}

// Execute a planned compound task. Returns { ok, message, pending? } —
// `pending` is set when a file-search step is ambiguous and needs the user
// to pick one (caller should turn this into a pendingTask, same mechanism
// as the existing multi-task confirm/cancel system).
// Real execute -> observe -> verify. After runAction reports success we OBSERVE
// real state (filesystem / processes / window) and, if the observation
// contradicts the claimed success, downgrade it to a real failure so dependent
// steps are blocked and the overall task is never reported ok when it wasn't.
async function runActionVerified(action, params, storageKey) {
  const r = await runActionVerified(action, params, storageKey);
  if (r.ok) {
    const v = await verifyStep(action, params, r, storageKey).catch(() => null);
    if (v && v.method === 'observation' && !v.verified) {
      return { ...r, ok: false, message: (r.message || '') + ' (verification failed: ' + (v.observed || 'unexpected state') + ')' };
    }
  }
  return r;
}

export async function executeCompoundTask(task, storageKey, confirm = false) {
  const messages = [];
  const resolvedEntities = {}; // stepIndex -> { path, name }

  for (const step of task.steps) {
    if (step.dependsOn.length && step.dependsOn.some(d => !resolvedEntities[d])) {
      const depStep = task.steps[step.dependsOn[0]];
      if (depStep?.status === 'ambiguous') {
        // Already reported by the file_search step itself — don't pile on.
        step.status = 'blocked';
        continue;
      }
      step.status = 'blocked';
      messages.push(`(Skipped "${step.text}" — I don't have the file to work with yet.)`);
      continue;
    }

    if (step.kind === 'file_search') {
      const action = getActionById('search_files');
      // Defense in depth (2026-07-28): search_files is always tier:'read' →
      // isSafe() today, so this has never actually gated anything — but every
      // OTHER runAction() call site in this file (file_open, action steps)
      // checks isSafe() first, and this one didn't, so a future action id
      // reused here would silently skip confirmation. Mirrors those sites
      // exactly.
      if (!isSafe(action) && !confirm) {
        step.status = 'needs_confirm';
        messages.push(`This needs a yes: ${describeAction(action, { query: step.query })}`);
        continue;
      }
      const r = await runActionVerified(action, { query: step.query }, storageKey);
      step.result = r;
      if (!r.ok) {
        step.status = 'failed';
        messages.push(r.message);
        continue;
      }
      if (r.ambiguous) {
        step.status = 'ambiguous';
        messages.push(r.message);
        continue; // dependent steps below will see no resolvedEntities[step.index] and get blocked
      }
      step.status = 'done';
      resolvedEntities[step.index] = r.candidates[0];
      // Remember this beyond the current task — a LATER separate message
      // ("open it" in a new turn, not part of this compound sentence) should
      // still resolve against the file this task just found.
      if (storageKey) pushEntity(storageKey, 'file', r.candidates[0].name, { path: r.candidates[0].path });
      messages.push(r.message);
      continue;
    }

    if (step.kind === 'file_summarize') {
      const file = resolvedEntities[step.dependsOn[0]];
      const action = getActionById('read_file_summary');
      // Defense in depth (2026-07-28) — see file_search above: read_file_summary
      // is always tier:'read' → isSafe() today, but gate explicitly like every
      // other call site here rather than relying on that never changing.
      if (!isSafe(action) && !confirm) {
        step.status = 'needs_confirm';
        messages.push(`This needs a yes: ${describeAction(action, { path: file.path, name: file.name })}`);
        continue;
      }
      const r = await runActionVerified(action, { path: file.path, name: file.name }, storageKey);
      step.status = r.ok ? 'done' : 'failed';
      messages.push(r.message);
      continue;
    }

    if (step.kind === 'file_open') {
      const file = resolvedEntities[step.dependsOn[0]];
      const action = getActionById('open_file');
      if (!isSafe(action) && !confirm) {
        step.status = 'needs_confirm';
        messages.push(`This needs a yes: ${describeAction(action, { path: file.path, name: file.name })}`);
        continue;
      }
      const r = await runAction(action, { path: file.path, name: file.name }, storageKey);
      step.status = r.ok ? 'done' : 'failed';
      messages.push(r.message);
      continue;
    }

    if (step.kind === 'action') {
      const { action, params } = step.actionMatch;
      if (!isSafe(action) && !confirm) {
        step.status = 'needs_confirm';
        messages.push(`This needs a yes: ${describeAction(action, params)}`);
        continue;
      }
      const r = await runAction(action, params, storageKey);
      step.status = r.ok ? 'done' : 'failed';
      messages.push(r.message);
      continue;
    }

    // unsupported — honest decline, never silently dropped and never
    // force-matched to something unrelated.
    step.status = 'unsupported';
    messages.push(`I don't have a way to do "${step.text}" yet.`);
  }

  const anyAmbiguous = task.steps.some(s => s.status === 'ambiguous');
  const anyNeedsConfirm = task.steps.some(s => s.status === 'needs_confirm');
  return {
    ok: task.steps.every(s => s.status === 'done'),
    message: messages.join(' '),
    pending: anyAmbiguous || anyNeedsConfirm,
    steps: task.steps,
  };
}

// Match a free-text selection ("the first one", "2", "the math one") against
// a list of file candidates. Shared by the compound-task disambiguation
// resume AND the standalone (non-compound) "find X" disambiguation in
// server.js — one matching algorithm, not two copies to keep in sync.
export function matchCandidateSelection(candidates, selectionText) {
  if (!candidates?.length) return null;
  const t = (selectionText || '').trim().toLowerCase();
  const ORDINALS = { first: 0, second: 1, third: 2, fourth: 3, fifth: 4, last: candidates.length - 1 };
  let chosen = null;
  const numMatch = t.match(/^\D*(\d+)\D*$/);
  if (numMatch) chosen = candidates[parseInt(numMatch[1], 10) - 1] || null;
  if (!chosen) {
    for (const [word, idx] of Object.entries(ORDINALS)) {
      if (t.includes(word)) { chosen = candidates[idx] || null; break; }
    }
  }
  if (!chosen) chosen = candidates.find(c => t.includes(c.name.toLowerCase()) || c.name.toLowerCase().includes(t));
  // Word-overlap fallback: "the math one" won't substring-match a filename
  // like "assignment_math_delete_me.txt", but the meaningful word ("math")
  // does appear in it — split the filename into word-ish tokens and check
  // for a real (3+ char, non-generic) overlap with the selection text.
  if (!chosen) {
    const STOPWORDS = new Set(['the', 'one', 'file', 'my', 'a', 'an', 'that', 'this', 'delete', 'me', 'pdf', 'doc', 'txt']);
    const selWords = t.split(/[^a-z0-9]+/i).filter(w => w.length > 2 && !STOPWORDS.has(w));
    chosen = candidates.find(c => {
      const nameWords = c.name.toLowerCase().split(/[^a-z0-9]+/i).filter(w => w.length > 2 && !STOPWORDS.has(w));
      // Substring containment, not exact equality — "quantum" must match
      // "quantumzzz" (found live: exact-match `includes()` on the array
      // missed this, since "quantum" !== "quantumzzz" as whole tokens).
      return selWords.some(w => nameWords.some(nw => nw.includes(w) || w.includes(nw)));
    });
  }
  return chosen || null;
}

// A file_search step came back ambiguous (2+ candidates) — the user's NEXT
// message should be able to pick one ("the first one", "2", or a name/part of
// a filename) and have the rest of the task (summarize/open) resume against
// that specific file, without re-running the search or losing the other
// already-completed independent steps (e.g. the reminder that already fired).
export function resolveTaskSelection(task, selectionText) {
  const ambiguousStep = task.steps.find(s => s.status === 'ambiguous');
  if (!ambiguousStep) return null;
  const candidates = ambiguousStep.result?.candidates || [];
  return matchCandidateSelection(candidates, selectionText);
}

// Re-run only the steps that depended on the now-resolved ambiguous search,
// using the user's chosen candidate. Independent steps that already ran are
// left untouched (their messages aren't repeated).
export async function resumeTaskWithSelection(task, chosen, storageKey, confirm = false) {
  const ambiguousStep = task.steps.find(s => s.status === 'ambiguous');
  ambiguousStep.status = 'done';
  const resolvedEntities = { [ambiguousStep.index]: chosen };
  const messages = [`Got it — using ${chosen.name}.`];
  if (storageKey) pushEntity(storageKey, 'file', chosen.name, { path: chosen.path });

  for (const step of task.steps) {
    if (step.status !== 'blocked' && step.status !== 'pending') continue;
    if (!step.dependsOn.includes(ambiguousStep.index)) continue;

    if (step.kind === 'file_summarize') {
      const action = getActionById('read_file_summary');
      // Defense in depth (2026-07-28) — same rationale as executeCompoundTask's
      // file_search/file_summarize gates above: mirror the isSafe() check
      // file_open already has here, even though read_file_summary is always
      // safe today.
      if (!isSafe(action) && !confirm) {
        step.status = 'needs_confirm';
        messages.push(`This needs a yes: ${describeAction(action, { path: chosen.path, name: chosen.name })}`);
        continue;
      }
      const r = await runAction(action, { path: chosen.path, name: chosen.name }, storageKey);
      step.status = r.ok ? 'done' : 'failed';
      messages.push(r.message);
    } else if (step.kind === 'file_open') {
      const action = getActionById('open_file');
      if (!isSafe(action) && !confirm) {
        step.status = 'needs_confirm';
        messages.push(`This needs a yes: ${describeAction(action, { path: chosen.path, name: chosen.name })}`);
        continue;
      }
      const r = await runAction(action, { path: chosen.path, name: chosen.name }, storageKey);
      step.status = r.ok ? 'done' : 'failed';
      messages.push(r.message);
    }
  }
  return { ok: true, message: messages.join(' '), pending: task.steps.some(s => s.status === 'needs_confirm') };
}
