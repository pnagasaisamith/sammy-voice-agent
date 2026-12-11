// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/tools/laneE.js — LANE E (personal brain) TOOLS. Same contract as every tool in toolRegistry.js; spread into the one
// registry with a single line there (shared-file rule: lanes add files, they do not rewrite each other's).
//
//   brain_find_files        find the user's files by meaning / vague memory (Phase 23)
//   brain_folder_overview   counts, biggest files, duplicates, old installers for a folder the user chose (Phase 23)
// ─────────────────────────────────────────────────────────────────────────────

import { EFFECT } from '../../../core/risk.js';
import { searchFiles, folderOverview, FILE_TYPES } from '../../../brain/fileIndex.js';
import { planOrganise, applyPlan, undoOrganise, ORGANISE_STYLES } from '../../../brain/organise.js';

const mb = (b) => (b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB');

// What was left alone, in words — so "0 would be sorted" is never read as "already tidy" when files were only skipped.
const SKIP_WORDS = { inUse: 'changed in the last minute', protected: 'protected', hidden: 'hidden/system', shortcuts: 'shortcuts', partialDownloads: 'unfinished downloads', subfolders: 'subfolders (not entered)', overCap: 'over the move cap' };
export const skippedLine = (s = {}) => { const parts = Object.entries(s || {}).filter(([k, n]) => n > 0 && SKIP_WORDS[k]).map(([k, n]) => `${n} ${SKIP_WORDS[k]}`); return parts.length ? `; left alone: ${parts.join(', ')}` : ''; };

export const LANE_E_TOOLS = {
  brain_find_files: {
    id: 'brain_find_files',
    description: 'Find the user\'s own files by what they are about or a vague memory ("the pdf my professor sent about ML", "that excel with marks"), optionally limited by type and date.',
    schema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 300, description: 'What the file is about, in the user\'s words. Empty = newest files that match the filters.' },
        type: { type: 'string', maxLength: 20, description: `One of: ${FILE_TYPES.join(', ')} (pdf, excel, photo etc. also accepted)` },
        since: { type: 'string', maxLength: 30, description: 'Only files changed since: "7d", "2 weeks", "yesterday", "last month" or 2026-11-20' },
        folder: { type: 'string', maxLength: 600, description: 'Only inside this folder' },
      },
      required: [],
    },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 30_000, retries: 0,
    handler: async (a) => searchFiles(a.query, { type: a.type, since: a.since, folder: a.folder, limit: a.limit }),
    verify: async (_a, r) => ({
      verified: r?.ok === true,
      evidence: r?.ok ? `${r.count ?? 0} file(s) found by ${r.mode} search${r.note ? ' — ' + r.note : ''}${r.count ? ': ' + r.results.slice(0, 3).map((x) => `${x.name} (${mb(x.bytes)}, ${x.modified.slice(0, 10)})`).join('; ') : ''}` : (r?.error || 'search failed'),
    }),
  },

  brain_folder_overview: {
    id: 'brain_folder_overview',
    description: 'Summarise a folder: how many files, what takes the space, the biggest files, duplicate files and old installers. Only folders the user switched on for the file brain.',
    schema: { type: 'object', properties: { path: { type: 'string', maxLength: 1000, description: 'Folder path (Downloads, Desktop, Documents…)' } }, required: ['path'] },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 120_000, retries: 0,
    handler: async (a) => folderOverview(a.path),
    verify: async (_a, r) => ({
      verified: r?.ok === true,
      evidence: r?.ok ? `${r.totalFiles} file(s), ${mb(r.totalBytes)} in ${r.folder}; ${r.duplicates.length} duplicate group(s) wasting ${mb(r.duplicateBytes)}; ${r.oldInstallers.length} old installer(s)${r.hiddenCount ? `; ${r.hiddenCount} protected item(s) not listed` : ''}` : (r?.error || 'overview failed'),
    }),
  },

  // ── Phase 30: the organiser. PLAN changes nothing; APPLY asks first; UNDO restores. It never deletes. ──
  organise_folder: {
    id: 'organise_folder',
    description: 'Preview how to tidy a folder (sort loose files into folders, move duplicate copies aside). Changes nothing; show the preview and ask before organise_apply.',
    schema: {
      type: 'object',
      properties: {
        path: { type: 'string', maxLength: 1000, description: 'Folder to tidy (Downloads, Desktop, Documents…)' },
        style: { type: 'string', enum: ORGANISE_STYLES, description: 'type (default), type-year or year' },
      },
      required: ['path'],
    },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 120_000, retries: 0,
    handler: async (a) => planOrganise(a.path, { style: a.style || 'type' }),
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.ok ? `preview only, nothing moved: ${r.moveCount} file(s) would be sorted in ${r.folder}${r.planId ? ` (plan ${r.planId})` : ''}${skippedLine(r.skipped)}` : (r?.error || 'could not plan') }),
  },

  organise_apply: {
    id: 'organise_apply',
    description: 'Carry out a previewed organise_folder plan by its planId. Moves files (never deletes) and can be undone.',
    schema: { type: 'object', properties: { planId: { type: 'string', maxLength: 40, description: 'The planId from organise_folder' } }, required: ['planId'] },
    effect: EFFECT.LOCAL_DISRUPTIVE, confirm: true, timeoutMs: 300_000, retries: 0,
    confirmText: (a) => `Apply organise plan ${a.planId}? Files are moved into folders inside the same folder (nothing is deleted) and you can undo it.`,
    handler: async (a) => applyPlan(a.planId),
    verify: async (_a, r) => ({
      verified: r?.ok === true && r.verified === r.moved,
      evidence: r?.ok ? `moved ${r.moved} file(s), ${r.verified} verified at the new place${r.skipped?.length ? `; ${r.skipped.length} skipped (${r.skipped.slice(0, 3).map((s) => `${s.file}: ${s.why}`).join('; ')})` : ''}` : (r?.error || 'apply failed'),
    }),
  },

  organise_undo: {
    id: 'organise_undo',
    description: 'Undo the last organise_apply (or a given undoId), putting every file back where it was.',
    schema: { type: 'object', properties: { undoId: { type: 'string', maxLength: 40, description: 'Optional: the undoId from organise_apply; default is the latest' } }, required: [] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 300_000, retries: 0,
    handler: async (a) => undoOrganise(a.undoId),
    verify: async (_a, r) => ({
      verified: r?.ok === true && (r.conflicts?.length || 0) === 0,
      evidence: r?.ok ? `restored ${r.restored} file(s)${r.alreadyBack ? `, ${r.alreadyBack} already back` : ''}${r.conflicts?.length ? `; ${r.conflicts.length} could not be restored (${r.conflicts.slice(0, 3).map((c) => `${c.file}: ${c.why}`).join('; ')})` : ''}` : (r?.error || 'undo failed'),
    }),
  },
};
