// agent/v3/tools/laneF.js — Lane F tools (Phase 29 Builder). Registered by a one-line spread in toolRegistry.js.
import { EFFECT } from '../../../core/risk.js';
import * as BLD from '../builder.js';

/** Names offered together when a request is about building something (used by toolSelect). */
export const BUILDER_TOOL_NAMES = ['project_create', 'project_write_files', 'project_run', 'project_preview', 'project_logs'];
export const BUILDER_REQUEST_RE = /\b(build|make|create|code|develop|generate|write)\b[^.]{0,60}\b(website|web ?site|web ?page|landing page|portfolio|app|game|script|program|tool|cli|page|site|dashboard|chart|calculator|bot|project)\b|\b(todo|to-do) (app|list)\b|\bpython script\b|\bnode (cli|script)\b|\bhtml\b|\bthree\.?js\b|\bvite\b/i;

const slugArg = { type: 'string', maxLength: 40, description: 'Project folder name, as returned by project_create' };

export const LANE_F_TOOLS = {
  project_create: {
    id: 'project_create',
    description: 'Start a build: make a project folder (a sandbox inside the workspace) for a website, app, game or script. Returns the project name to use in the other project_* tools. Do this first when the user asks you to build or code something.',
    schema: { type: 'object', properties: { name: { type: 'string', maxLength: 60, description: 'Short project name' } }, required: ['name'] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 10_000, retries: 0,
    handler: async (a) => BLD.createProject(a.name),
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.ok ? `project folder ready at ${r.path}` : (r?.error || 'not created') }),
  },
  project_write_files: {
    id: 'project_write_files',
    description: 'Write several files into a project at once. files = [{path, content}] with paths RELATIVE to the project (never absolute, never ".."). Keep each content under 4000 characters; for a bigger file give {path, spec} instead (a precise description) and it is generated in one separate call. Split large sites into several files (index.html, style.css, main.js).',
    schema: { type: 'object', properties: { project: slugArg, files: { type: 'array', description: 'List of {path, content} or {path, spec}', items: { type: 'object' } } }, required: ['project', 'files'] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 120_000, retries: 0,
    handler: async (a) => BLD.writeFiles(a.project, a.files),
    verify: async (_a, r) => ({ verified: r?.ok === true && (r.written || []).length > 0, evidence: r?.ok ? `wrote ${r.written.map((w) => w.path).join(', ')}` : (r?.error || 'nothing written') }),
  },
  project_run: {
    id: 'project_run',
    description: 'Run an allowed command inside the project folder: npm init -y, npm install <packages>, npm run <script>, npx vite, python -m http.server <port>, python file.py, node file.js. One plain command, no pipes or &&. Read the output and fix errors, then run again. Servers (http.server, npm run dev) start in the background; read them with project_logs. The first npm install in a project asks the user once. Anything else is refused: use execute_command (it asks the user).',
    schema: { type: 'object', properties: { project: slugArg, command: { type: 'string', maxLength: 300 } }, required: ['project', 'command'] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 130_000, retries: 0,
    effectFor: (a) => (BLD.needsInstallConfirm(a.project, a.command) ? { effect: EFFECT.LOCAL_DISRUPTIVE, confirm: true } : { effect: EFFECT.LOCAL_REVERSIBLE, confirm: false }),
    confirmText: (a) => `Install packages for project "${a.project}"?\n${String(a.command).slice(0, 200)}\n(Asked once per project. Packages download from the npm registry into the project folder only.)`,
    handler: async (a) => BLD.runCommand(a.project, a.command),
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.ok ? (r.started ? `started ${r.kind}${r.port ? ` on port ${r.port}` : ''}` : 'command exited 0') : (r?.error || 'command failed') }),
  },
  project_preview: {
    id: 'project_preview',
    description: 'Open the project\'s page, then check it in a real browser: does it load, are there console errors, and are the success criteria visible on the page? Pass criteria = short texts that must be visible (headings, button labels, scores). Returns done:true only when it loads with no console errors and every criterion is visible, plus a screenshot path. If done is false, fix what it lists and preview again (limited rounds).',
    schema: { type: 'object', properties: { project: slugArg, criteria: { type: 'array', description: 'Texts that must be visible on the page', items: { type: 'string' } }, page: { type: 'string', maxLength: 100, description: 'Optional page inside the project, e.g. game.html' } }, required: ['project'] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 60_000, retries: 0,
    handler: async (a) => {
      const r = await BLD.previewProject(a.project, { criteria: a.criteria, page: a.page });
      if (r.ok && r.url) { try { const B = await import('../browser.js'); await B.navigate(r.url, { settleMs: 500 }); r.shownInSammyBrowser = true; } catch { r.shownInSammyBrowser = false; } }
      return r;
    },
    verify: async (_a, r) => ({ verified: r?.ok === true && r.done === true, evidence: r?.ok ? (r.done ? `page loads, no console errors, criteria visible (${r.screenshot || 'no screenshot'})` : `not done: ${!r.loaded ? 'did not load; ' : ''}${r.consoleErrors?.length ? `${r.consoleErrors.length} console error(s); ` : ''}${r.missingCriteria?.length ? `missing: ${r.missingCriteria.join(', ')}` : ''}`) : (r?.error || 'preview failed') }),
  },
  project_logs: {
    id: 'project_logs',
    description: 'Read the recent output of a project: commands run, server output, preview results and console errors.',
    schema: { type: 'object', properties: { project: slugArg }, required: ['project'] },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 5_000, retries: 0,
    handler: async (a) => BLD.getLogs(a.project),
    verify: null,
  },
};
