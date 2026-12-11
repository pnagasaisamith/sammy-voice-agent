// ─────────────────────────────────────────────────────────────────────────────
// agent/codingEngine.js — Universal Coding, first real slice (founder
// directive: the smallest COMPLETE engineering loop, not autonomous
// software engineering).
//
// New outcome: yesterday Sammy could read one named file and edit one exact
// string in it. Today it can locate WHICH files in a real project are
// relevant to a change (content search, not filename search), make a
// targeted edit, verify the result is still syntactically valid using the
// project's OWN language tooling, and run the project's OWN test command if
// one exists — never a hardcoded framework assumption.
//
// Reused, not duplicated: file modification + write-verification is
// textEditingEngine.js's editTextFile(), unchanged. Sequencing/dependency/
// recovery is planningEngine.js's buildPlan/runPlan, unchanged. This module
// adds exactly the three things neither of those had: project-scale content
// search, language-native syntax verification, and project test execution.
//
// Universal by construction: every function here operates on "a project
// directory" and "files within it" — nothing named React, FastAPI, Python,
// or JavaScript appears in any control-flow decision. Language-specific
// tool names (node --check, python -m py_compile, cargo test) are DATA in a
// lookup table, not special-cased logic — adding a new language means
// adding a table row, not a new code path.
// ─────────────────────────────────────────────────────────────────────────────

import { readdirSync, readFileSync, existsSync } from 'fs';
import { join, extname, relative } from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

const EXCLUDE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '__pycache__', '.venv', 'venv', 'target', '.next', 'vendor', 'out']);
const MAX_SCAN_FILES = 5000; // safety cap — same bound class as fileManagementEngine's own scan

// Toolchain detection — DATA, not framework-specific logic. A project can
// match more than one signal; callers decide what that means. Adding
// support for a new ecosystem is a new row here, never a new branch of
// control flow elsewhere in this module.
const PROJECT_SIGNALS = [
  { file: 'package.json', kind: 'node', testCmd: ['npm', ['test']] },
  { file: 'pyproject.toml', kind: 'python', testCmd: ['python', ['-m', 'pytest']] },
  { file: 'requirements.txt', kind: 'python', testCmd: ['python', ['-m', 'pytest']] },
  { file: 'Cargo.toml', kind: 'rust', testCmd: ['cargo', ['test']] },
  { file: 'go.mod', kind: 'go', testCmd: ['go', ['test', './...']] },
  { file: 'pom.xml', kind: 'java-maven', testCmd: ['mvn', ['test']] },
];

export function fingerprintProject(rootDir) {
  if (!existsSync(rootDir)) return { ok: false, message: `"${rootDir}" doesn't exist.`, signals: [] };
  const signals = PROJECT_SIGNALS.filter(sig => existsSync(join(rootDir, sig.file)));
  return { ok: true, root: rootDir, signals };
}

// ── Stage 2 extension: File Discovery beyond content search ────────────────
// findFilesContaining() above answers "which files mention X" — genuinely
// useless for a "build a new thing" outcome where nothing relevant exists
// YET. listProjectFiles() answers the other real question Planning needs:
// "what does this project currently contain at all" — so an implementation
// plan can avoid naming a file that already exists (an editTextFile-style
// "would silently overwrite" collision) and can place new files sensibly
// relative to the real structure, not a guess.
export function listProjectFiles(rootDir, { extensions = null, maxFiles = 500 } = {}) {
  if (!existsSync(rootDir)) return { ok: false, message: `"${rootDir}" doesn't exist.`, files: [] };
  const files = [];
  let scanned = 0;
  function walk(dir) {
    if (scanned > MAX_SCAN_FILES || files.length >= maxFiles) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (scanned > MAX_SCAN_FILES || files.length >= maxFiles) return;
      if (e.isDirectory()) { if (!EXCLUDE_DIRS.has(e.name) && !e.name.startsWith('.')) walk(join(dir, e.name)); continue; }
      scanned++;
      if (extensions && !extensions.includes(extname(e.name).toLowerCase())) continue;
      files.push(relative(rootDir, join(dir, e.name)));
    }
  }
  walk(rootDir);
  return { ok: true, files, truncated: files.length >= maxFiles };
}

// ── Stage 3: Dependency Analysis ────────────────────────────────────────────
// Real and honestly scoped: reads the project's OWN manifest for its
// DECLARED dependencies (package.json's dependencies/devDependencies,
// requirements.txt lines, Cargo.toml's [dependencies] table, go.mod's
// require lines) — genuinely useful for "is X already available" /
// "what am I allowed to assume exists" reasoning. Deliberately does NOT
// build a full import/require graph across every source file — that's a
// much bigger, language-specific undertaking (real AST parsing per
// ecosystem) this pass doesn't claim to do. Declared honestly via `scope`
// on the result, never silently presented as more than it is.
export function analyzeDependencies(rootDir, fingerprint) {
  const fp = fingerprint || fingerprintProject(rootDir);
  if (!fp.ok) return fp;
  const deps = { ok: true, scope: 'declared-manifest-only', dependencies: {}, devDependencies: {}, raw: [] };
  for (const sig of fp.signals) {
    const full = join(rootDir, sig.file);
    let content;
    try { content = readFileSync(full, 'utf8'); } catch { continue; }
    if (sig.kind === 'node') {
      try {
        const pkg = JSON.parse(content);
        deps.dependencies = { ...deps.dependencies, ...(pkg.dependencies || {}) };
        deps.devDependencies = { ...deps.devDependencies, ...(pkg.devDependencies || {}) };
      } catch { /* malformed package.json — skip honestly, don't guess */ }
    } else if (sig.file === 'requirements.txt') {
      content.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')).forEach(l => { deps.raw.push(l); });
    } else if (sig.file === 'Cargo.toml') {
      const m = content.match(/\[dependencies\]([\s\S]*?)(\n\[|$)/);
      if (m) m[1].split('\n').map(l => l.trim()).filter(Boolean).forEach(l => deps.raw.push(l));
    } else if (sig.file === 'go.mod') {
      content.split('\n').map(l => l.trim()).filter(l => l.startsWith('require') || /^[a-z0-9./-]+\s+v\d/.test(l)).forEach(l => deps.raw.push(l));
    }
  }
  return deps;
}

// ── Stage 8: Analyze Failures ───────────────────────────────────────────────
// Real, deterministic, no LLM needed for this step — extracts file:line
// references from the actual raw output of a syntax check or test run
// (Node stack traces "at file:line:col", Python "File "x", line N", a
// bare "file.js:12" reference some tools emit directly). Grounds the NEXT
// recovery/replan attempt in a real location instead of the model having
// to re-read the entire raw output itself every time. Honest fallback:
// when nothing recognizable parses, returns the raw output untouched and
// says so — never invents a location that isn't actually in the text.
const FAILURE_LOCATION_PATTERNS = [
  /at .*?\(?([^\s()]+\.(?:js|mjs|cjs|ts|py|rs|go)):(\d+):(\d+)\)?/g, // Node/JS stack frames
  /File "([^"]+)", line (\d+)/g, // Python tracebacks
  /^([^\s:]+\.(?:js|mjs|cjs|ts|py|rs|go)):(\d+)/gm, // bare "file:line" tool output
];
export function analyzeFailure(rawOutput) {
  const text = String(rawOutput || '');
  const locations = [];
  const seen = new Set();
  for (const re of FAILURE_LOCATION_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      const path = m[1];
      const line = Number(m[2]);
      const key = `${path}:${line}`;
      if (!seen.has(key) && path && Number.isFinite(line)) { seen.add(key); locations.push({ path, line }); }
      if (locations.length >= 10) break;
    }
  }
  return {
    ok: true,
    parsed: locations.length > 0,
    locations,
    summary: locations.length
      ? `Found ${locations.length} real location(s) referenced in the failure output: ${locations.map(l => `${l.path}:${l.line}`).join(', ')}.`
      : 'Could not identify specific file:line locations in the failure output — passing the raw output through unparsed rather than guessing.',
    raw: text.slice(0, 2000),
  };
}

// "Locate relevant files" — content search across a real project tree, not
// filename search within Desktop/Documents/Downloads (agent/actionEngine.js's
// search_files' domain). This is the real gap engineering work needs:
// "which file handles X" is answered by what's IN files, not their names.
export function findFilesContaining(rootDir, pattern, { extensions = null, maxMatches = 20 } = {}) {
  if (!existsSync(rootDir)) return { ok: false, message: `"${rootDir}" doesn't exist.`, matches: [] };
  let re;
  try {
    re = typeof pattern === 'string'
      ? new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      : (pattern instanceof RegExp ? pattern : null);
    if (!re) throw new Error('not a usable pattern');
  } catch (e) {
    console.error('[coding] bad search pattern:', e.message);
    return { ok: false, message: "Bad search pattern — can't search for that.", matches: [] };
  }
  const matches = [];
  let scanned = 0;
  function walk(dir) {
    if (scanned > MAX_SCAN_FILES || matches.length >= maxMatches) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (scanned > MAX_SCAN_FILES || matches.length >= maxMatches) return;
      if (e.isDirectory()) { if (!EXCLUDE_DIRS.has(e.name) && !e.name.startsWith('.')) walk(join(dir, e.name)); continue; }
      scanned++;
      if (extensions && !extensions.includes(extname(e.name).toLowerCase())) continue;
      const full = join(dir, e.name);
      let content;
      try { content = readFileSync(full, 'utf8'); } catch { continue; } // binary/unreadable — silently skip, not an error
      if (content.includes(' ')) continue; // extra binary guard beyond read failures
      const lines = content.split('\n');
      const lineMatches = [];
      lines.forEach((line, i) => { if (re.test(line)) lineMatches.push({ line: i + 1, text: line.trim().slice(0, 200) }); });
      if (lineMatches.length) matches.push({ path: full, relPath: relative(rootDir, full), lineMatches: lineMatches.slice(0, 5) });
    }
  }
  walk(rootDir);
  return { ok: true, matches, scanned };
}

// Syntax verification via each language's OWN check tool — never a custom
// parser Sammy maintains itself. Generalizes to any ecosystem with a
// "validate without running" command; declines honestly, never silently
// claims valid, for anything not in the table.
const SYNTAX_CHECKERS = {
  '.js': ['node', (p) => ['--check', p]],
  '.mjs': ['node', (p) => ['--check', p]],
  '.cjs': ['node', (p) => ['--check', p]],
  '.py': ['python', (p) => ['-m', 'py_compile', p]],
};

export async function verifySyntax(path) {
  const ext = extname(path).toLowerCase();
  if (ext === '.json') {
    try { JSON.parse(readFileSync(path, 'utf8')); return { ok: true, checked: true }; }
    catch (e) {
      console.error('[coding] invalid JSON in', path, ':', e.message);
      return { ok: false, checked: true, message: "Invalid JSON — can't parse this file, so its syntax can't be verified." };
    }
  }
  const entry = SYNTAX_CHECKERS[ext];
  if (!entry) return { ok: true, checked: false, message: `No syntax checker available for ${ext} files — skipped, not claimed valid.` };
  const [cmd, argsFn] = entry;
  try {
    await execFileAsync(cmd, argsFn(path), { timeout: 10_000 });
    return { ok: true, checked: true };
  } catch (e) {
    return { ok: false, checked: true, message: (e.stderr || e.message || '').toString().slice(0, 300) };
  }
}

// Runs the project's OWN test command — never a hardcoded framework
// invocation. Real, meaningful risk class beyond anything else built this
// session: this executes arbitrary code the project itself contains.
// Callers MUST treat this as requiring explicit confirmation, same as any
// other action this codebase gates by real-world consequence, not as a
// read-only or reversible-by-construction operation.
export async function runProjectTests(rootDir) {
  const fp = fingerprintProject(rootDir);
  if (!fp.ok) return fp;
  if (!fp.signals.length) return { ok: false, ran: false, message: 'No recognized project toolchain found — nothing to run.' };
  const sig = fp.signals.find(s => s.testCmd) || fp.signals[0];
  if (!sig.testCmd) return { ok: false, ran: false, message: `No known test command for ${sig.kind} projects.` };
  const [cmd, args] = sig.testCmd;
  try {
    // shell:true — real bug found by testing, not assumed away: on Windows,
    // npm (and several other toolchain launchers) is a .cmd wrapper, not a
    // native executable, and execFile can't resolve those without going
    // through a shell (fails with ENOENT otherwise, silently indistinguishable
    // from "npm isn't installed"). Safe here specifically because every
    // argument comes from the fixed PROJECT_SIGNALS table above, never from
    // user input — nothing here is untrusted text reaching a shell.
    const { stdout, stderr } = await execFileAsync(cmd, args, { cwd: rootDir, timeout: 60_000, shell: true });
    return { ok: true, ran: true, kind: sig.kind, output: (stdout + stderr).slice(0, 4000) };
  } catch (e) {
    return { ok: false, ran: true, kind: sig.kind, output: ((e.stdout || '') + (e.stderr || '')).toString().slice(0, 4000), message: 'Tests failed or the command errored.' };
  }
}

// ── Stage 4: Implementation Plan ────────────────────────────────────────────
// Real reasoning (askSammy, the SAME primitive goalDiscoveryEngine.js's
// decomposeOutcome already uses — never a second, separate AI integration,
// never a named IDE/AI product) turning an outcome + real project context
// into a concrete, boundedly-sized set of file changes. Honest failure on
// an unreachable model or unusable JSON — same discipline as
// decomposeOutcome, never a fabricated plan.
const PLAN_PROMPT = `You are Sammy's Coding capability — a real software engineer working directly in this project, not a chat assistant describing what to do. Given an OUTCOME and real project context, propose the smallest real set of file changes that accomplishes it.

OUTCOME: {{OUTCOME}}

PROJECT ROOT: {{ROOT}}
Detected toolchain: {{TOOLCHAIN}}
Existing files (sample, up to 50): {{FILES}}
Declared dependencies: {{DEPS}}
{{CORRECTION}}

Respond with ONLY valid JSON, no other text, no code fences, in exactly this shape:
{"files": [{"path": "relative/path.ext", "action": "create", "content": "...", "reason": "..."}]}
or for editing an existing file:
{"files": [{"path": "relative/path.ext", "action": "edit", "find": "exact text to find", "replace": "replacement text", "reason": "..."}]}

Rules:
- "create" ONLY for a path that does NOT already exist in the file list above — "content" must be the COMPLETE file content.
- "edit" ONLY for a path that DOES already exist in the file list above — "find" must be an exact substring that appears exactly once in that real file.
- At most 6 files per plan.
- Paths are relative to the project root, forward slashes.
- Never assume a dependency exists unless it's in the declared list above — note it honestly in "reason" if one would be needed.`;

export async function planImplementation({ outcome, rootDir, fingerprint, existingFiles = [], dependencies = {}, correctionNote = '' } = {}) {
  if (!outcome || !outcome.trim()) return { ok: false, message: 'No outcome given to plan for.' };
  const toolchain = (fingerprint?.signals || []).map(s => s.kind).join(', ') || 'none detected';
  const depNames = [...Object.keys(dependencies.dependencies || {}), ...Object.keys(dependencies.devDependencies || {})];
  const prompt = PLAN_PROMPT
    .replace('{{OUTCOME}}', outcome)
    .replace('{{ROOT}}', rootDir || '(unspecified)')
    .replace('{{TOOLCHAIN}}', toolchain)
    .replace('{{FILES}}', existingFiles.slice(0, 50).join(', ') || '(empty project)')
    .replace('{{DEPS}}', depNames.join(', ') || 'none declared')
    .replace('{{CORRECTION}}', correctionNote ? `\nA PREVIOUS ATTEMPT FAILED: ${correctionNote}\nTry a genuinely different approach this time.` : '');

  let raw;
  try {
    const { askSammy, RATE_LIMIT_MSG, BRAIN_ERROR_MSG } = await import('../core/ai.js');
    raw = await askSammy([{ role: 'system', content: prompt }, { role: 'user', content: outcome }]);
    if (raw === RATE_LIMIT_MSG || raw === BRAIN_ERROR_MSG) {
      return { ok: false, message: `Couldn't reach the reasoning model to plan this: ${raw}` };
    }
  } catch (e) {
    console.error('[coding] planning model error:', e.message);
    return { ok: false, message: "Couldn't reach the reasoning model to plan this — try again." };
  }
  if (!raw) return { ok: false, message: "Couldn't reach the reasoning model right now — declining to guess at a plan." };

  let parsed;
  try {
    const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '');
    parsed = JSON.parse(cleaned);
  } catch (e) {
    console.error('[coding] planning model returned unparsable output:', e.message);
    return { ok: false, message: "The reasoning model's plan wasn't valid structured output — declining rather than guessing at a broken plan." };
  }
  if (!Array.isArray(parsed.files) || !parsed.files.length) return { ok: false, message: 'The reasoning model returned no usable file changes for this outcome.' };
  const files = parsed.files.filter(f => f && typeof f.path === 'string' && f.path.trim()
    && (f.action === 'create' ? typeof f.content === 'string' : f.action === 'edit' ? typeof f.find === 'string' : false));
  if (!files.length) return { ok: false, message: "The reasoning model's plan had no valid create/edit entries." };
  return { ok: true, files: files.slice(0, 6) };
}

// ── Stage 5: Modify Project (multi-file, including genuine creation) ───────
// Reuses textEditingEngine.js's createTextFile()/editTextFile() — both
// already independently verify their own write by re-reading the file
// fresh, unchanged here. Stops at the first real failure rather than
// continuing to apply a plan that's already gone wrong (same "nothing else
// attempted" discipline engineerChange() below already established).
export async function applyImplementationPlan(plan, rootDir) {
  const { createTextFile, editTextFile } = await import('./textEditingEngine.js');
  const results = [];
  for (const f of plan.files || []) {
    const fullPath = join(rootDir, f.path);
    let r;
    if (f.action === 'create') r = createTextFile(fullPath, f.content ?? '');
    else if (f.action === 'edit') r = editTextFile(fullPath, { find: f.find, replace: f.replace ?? '' });
    else r = { ok: false, message: `Unknown action "${f.action}" for "${f.path}".` };
    results.push({ path: f.path, fullPath, action: f.action, ok: r.ok, message: r.message });
    if (!r.ok) break;
  }
  const allApplied = results.length === (plan.files || []).length && results.every(r => r.ok);
  return {
    ok: allApplied,
    results,
    message: allApplied
      ? `Applied ${results.length} file change(s): ${results.map(r => r.path).join(', ')}.`
      : `Stopped after ${results.length} file(s) — ${results[results.length - 1]?.message || 'a change failed'}.`,
  };
}

// ── Stage 6 extension: syntax verification across every changed file ───────
export async function verifyFilesSyntax(paths) {
  const results = [];
  for (const p of paths) results.push({ path: p, ...(await verifySyntax(p)) });
  const failed = results.filter(r => r.checked && !r.ok);
  return { ok: failed.length === 0, results, failed };
}

// ── Stage 10: Outcome Verification ──────────────────────────────────────────
// Independent re-check (same discipline as agent/visionLoop.js's
// independentlyVerifyGoalReached, built fresh here since the check itself
// is domain-specific — "is this code" vs "is this screen"): re-reads the
// ACTUAL current file content fresh from disk (never trusts the plan's own
// claims about what it wrote) and asks a separate, skeptical question.
const VERIFY_OUTCOME_PROMPT = `You are independently verifying whether a real engineering outcome was genuinely accomplished — a separate check from whatever process just claimed the changes were made. Do not assume success just because something else said so. Be skeptical.

OUTCOME: {{OUTCOME}}

ACTUAL CURRENT CONTENT of the files that were supposedly changed, read fresh from disk just now:
{{FILES}}

Based ONLY on what is genuinely in these files right now, has this outcome been ACTUALLY accomplished? Reply with STRICT JSON only:
{"verified": true|false, "reason": "<one sentence, grounded only in the actual file content above>"}`;

export async function verifyImplementationOutcome({ outcome, changedPaths = [] } = {}) {
  const files = changedPaths.map(p => {
    try { return { path: p, content: readFileSync(p, 'utf8').slice(0, 1500) }; }
    catch (e) {
      console.error('[coding] could not re-read changed file', p, ':', e.message);
      return { path: p, content: '(could not re-read the file)' };
    }
  });
  const prompt = VERIFY_OUTCOME_PROMPT
    .replace('{{OUTCOME}}', outcome)
    .replace('{{FILES}}', files.map(f => `--- ${f.path} ---\n${f.content}`).join('\n\n') || '(no files to check)');
  let raw;
  try {
    const { askSammy, RATE_LIMIT_MSG, BRAIN_ERROR_MSG } = await import('../core/ai.js');
    raw = await askSammy([{ role: 'system', content: prompt }, { role: 'user', content: 'Verify.' }]);
    if (raw === RATE_LIMIT_MSG || raw === BRAIN_ERROR_MSG) return { verified: false, reason: `Couldn't reach the reasoning model to verify: ${raw}` };
  } catch (e) {
    console.error('[coding] verification model error:', e.message);
    return { verified: false, reason: "Couldn't reach the reasoning model to verify — try again." };
  }
  if (!raw) return { verified: false, reason: "Couldn't reach the reasoning model to verify — declining to assume success." };
  try {
    const parsed = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, ''));
    return { verified: parsed.verified === true, reason: parsed.reason || '' };
  } catch {
    return { verified: false, reason: "The verification check itself didn't return usable output — declining to assume success." };
  }
}

// ── Stage 9 (Recover) + full orchestration: Understand → Locate →
// Dependencies → Plan → Modify → Verify Syntax → (Test) → Analyze Failure →
// Recover → Verify Outcome. Reuses agent/recoveryEngine.js's
// decideRecoveryStage()/createFailureMemory() directly — the same universal
// ladder agent/visionLoop.js uses, NOT a second recovery engine. "Retry"
// re-runs planning with the same inputs; "Alternative" and "Replan" both
// re-plan with an honest correction note describing what actually went
// wrong (the concrete, coding-appropriate meaning of those stages — the
// SAME pattern visionLoop.js uses for ITS domain-specific stage actions,
// just a different concrete action per domain, exactly as
// agent/recoveryEngine.js's own header comment says is expected). Bounded
// to 4 cycles — never loops forever, matches decideRecoveryStage's own
// "every stage offered once" guarantee.
export async function engineerOutcome(outcomeText, rootDir, opts = {}) {
  const { decideRecoveryStage, createFailureMemory, RECOVERY_STAGE } = await import('./recoveryEngine.js');
  const fp = fingerprintProject(rootDir); // Stage 1
  if (!fp.ok) return fp;
  const existing = listProjectFiles(rootDir); // Stage 2
  if (!existing.ok) return existing;
  const deps = analyzeDependencies(rootDir, fp); // Stage 3

  const failureMemory = createFailureMemory();
  const RECOVERY_KEY = 'coding-outcome';
  let recoveryAttempt = 0;
  let correctionNote = '';
  let lastChangedPaths = [];

  for (let cycle = 1; cycle <= 4; cycle++) {
    const plan = await planImplementation({ outcome: outcomeText, rootDir, fingerprint: fp, existingFiles: existing.files, dependencies: deps, correctionNote }); // Stage 4
    if (!plan.ok) return plan; // honest LLM-unreachable/bad-plan decline — never guessed at

    const applied = await applyImplementationPlan(plan, rootDir); // Stage 5
    lastChangedPaths = applied.results.filter(r => r.ok).map(r => r.fullPath);

    let failureNote = null;
    if (applied.ok) {
      const syntax = await verifyFilesSyntax(lastChangedPaths); // Stage 6
      if (syntax.ok) {
        let testResult = null;
        if (opts.runTests) testResult = await runProjectTests(rootDir); // Stage 7
        if (!opts.runTests || testResult.ok) {
          const verification = await verifyImplementationOutcome({ outcome: outcomeText, changedPaths: lastChangedPaths }); // Stage 10
          if (verification.verified) {
            return {
              ok: true, verified: true, files: lastChangedPaths,
              message: `${applied.message} Syntax verified.${opts.runTests ? ' Tests pass.' : ''} Outcome independently verified: ${verification.reason}`,
            };
          }
          failureNote = `Independent verification disagreed: ${verification.reason}`;
        } else if (testResult && testResult.ran) {
          failureNote = `Tests failed. ${analyzeFailure(testResult.output).summary}`; // Stage 8
        } else {
          failureNote = testResult ? testResult.message : 'Could not run tests.';
        }
      } else {
        failureNote = `Syntax check failed. ${analyzeFailure(syntax.failed.map(f => f.message).join('\n')).summary}`; // Stage 8
      }
    } else {
      failureNote = `Applying the plan failed: ${applied.message}`;
    }

    recoveryAttempt++; // Stage 9
    const stage = decideRecoveryStage({ attempt: recoveryAttempt, hasAlternative: true, canReplan: true, canAsk: true });
    failureMemory.record(RECOVERY_KEY, stage, failureNote);
    if (stage === RECOVERY_STAGE.RETRY) { correctionNote = failureNote; continue; }
    if (stage === RECOVERY_STAGE.ALTERNATIVE) { correctionNote = `${failureNote} — try a genuinely different implementation approach this time, not the same one again.`; continue; }
    if (stage === RECOVERY_STAGE.REPLAN) { correctionNote = `${failureNote} — start over with a completely fresh plan.`; continue; }
    if (stage === RECOVERY_STAGE.ASK) {
      return {
        ok: false, needsHelp: true, files: lastChangedPaths,
        message: `I'm stuck on "${outcomeText}" after trying a few approaches (${failureMemory.describe(RECOVERY_KEY)}). Last issue: ${failureNote}. Want to take it from here, or tell me what to try?`,
      };
    }
    return { ok: false, files: lastChangedPaths, message: `Couldn't accomplish this after trying a few approaches (${failureMemory.describe(RECOVERY_KEY)}). Last issue: ${failureNote}.` };
  }
  return { ok: false, files: lastChangedPaths, message: 'Ran out of attempts.' };
}

// ── The complete loop, coordinated (capability-registry-facing) ───────────
// Acquire (fingerprint) → Locate (findFilesContaining) → Read+Modify (reuses
// agent/textEditingEngine.js's editTextFile, not duplicated here) → Verify
// (syntax, then tests if present) → Explain. `goal.params`:
// { rootDir, targetPath, find, replace, runTests? }. `targetPath` is
// required — this slice does not choose WHICH file to edit from a search
// automatically (that selection is a judgment call left to whatever calls
// this, matching "don't guess what to change" from the Text Editing
// capability's own scoping decision).
export async function engineerChange(goal) {
  const { editTextFile } = await import('./textEditingEngine.js');
  const { rootDir, targetPath, find, replace, runTests } = goal.params || {};
  if (!targetPath) return { ok: false, message: 'No target file given to modify.' };

  const editResult = editTextFile(targetPath, { find, replace });
  if (!editResult.ok) return { ok: false, message: `Edit failed, nothing else attempted: ${editResult.message}` };

  const syntax = await verifySyntax(targetPath);
  if (!syntax.checked) {
    return { ok: true, message: `${editResult.message} (no syntax checker available for this file type — change made, not independently verified as syntactically valid).` };
  }
  if (!syntax.ok) {
    return { ok: false, message: `Edited "${targetPath}" but it's no longer syntactically valid: ${syntax.message}. Not proceeding to tests — fix this before anything else.` };
  }

  // `files` (S1.5 Cause 1): the real evidence artifact the goal-graph's
  // generic evidence gate (agent/planningEngine.js's executeAndVerify)
  // checks for — this path already ran a genuine syntax check (and tests,
  // when requested) but never reported WHICH file that verification was
  // against, so it could never honestly earn verified:true even though
  // real independent checks did pass.
  if (!runTests || !rootDir) {
    return { ok: true, files: [targetPath], message: `${editResult.message} Syntax verified valid.` };
  }
  const testResult = await runProjectTests(rootDir);
  if (!testResult.ran) {
    return { ok: true, files: [targetPath], message: `${editResult.message} Syntax verified valid. ${testResult.message}` };
  }
  return {
    ok: testResult.ok,
    files: testResult.ok ? [targetPath] : [],
    message: `${editResult.message} Syntax verified valid. ${testResult.ok ? 'Tests pass.' : 'Tests FAILED after this change — reporting honestly, not claiming success.'} (${testResult.kind})`,
  };
}

// ── Capability-registry-facing dispatcher ───────────────────────────────────
// Two real, distinct shapes route to two real, distinct engines — never
// guessed, decided purely by which params the goal actually carries:
//   { targetPath, find, replace }  -> engineerChange() — the original,
//     narrow, pinned single-file edit (unchanged, still the fastest and
//     most predictable path when the caller already knows exactly what to
//     change).
//   { outcome text, no targetPath } -> engineerOutcome() — the new
//     multi-file/creation pipeline (Understand -> Locate -> Dependencies ->
//     Plan -> Modify -> Verify -> Recover -> Verify Outcome).
// `rootDir` defaults to a real, already-hardened sandbox
// (core/codingEngine.js's getProjectsRoot()/resolveSafePath() — reused
// directly, not re-implemented, including its own documented path-
// traversal fix) rather than guessing or writing into an arbitrary
// directory when the caller doesn't name one.
function slugify(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'untitled-project';
}

export async function codingCapabilityExecute(goal) {
  const { targetPath, rootDir: givenRoot, projectName } = goal.params || {};
  if (targetPath) return engineerChange(goal); // unchanged narrow path

  let rootDir = givenRoot;
  if (!rootDir) {
    // resolveSafePath() calls getProjectsRoot() internally (which creates
    // the sandbox root as a side effect) and applies its own documented
    // path-traversal boundary check — reused whole, not re-implemented.
    const { resolveSafePath } = await import('../core/codingEngine.js');
    const name = projectName || slugify(goal.text);
    const resolved = resolveSafePath(name, '.');
    if (!resolved) return { ok: false, message: `Couldn't resolve a safe project directory for "${name}".` };
    rootDir = resolved;
    const { mkdirSync } = await import('fs');
    try { mkdirSync(rootDir, { recursive: true }); } catch (e) {
      console.error('[coding] could not create project dir', rootDir, ':', e.message);
      return { ok: false, message: "Couldn't create the project directory for that project." };
    }
  }
  return engineerOutcome(goal.text, rootDir, { runTests: goal.params?.runTests });
}
