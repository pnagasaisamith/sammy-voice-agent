// ─────────────────────────────────────────────────────────────────────────────
// core/codingEngine.js — Phase 5: Coding & Execution Engine (2026-07-16).
//
// Understand → Plan → Create/edit files → Run → Debug → Fix → Verify → Repeat,
// bounded. Built on the SAME primitives and discipline as every other real
// action in this codebase, not a parallel unsafe path:
//   - File writes are SANDBOXED to a per-user project root (never system
//     files, never outside it — path-traversal is checked, not trusted).
//   - Command execution reuses agent/actionEngine.js's `ps()` (the one real,
//     tested PowerShell channel this whole app already runs through), wrapped
//     to capture a REAL numeric exit code — `ps()` alone only returns stdout
//     text and throws on a PS-level error, which is NOT the same as "the
//     program you ran exited non-zero." Rule Zero: never claim verified
//     success without checking the real exit code.
//   - A destructive-command classifier feeds core/risk.js's EXISTING
//     effect-class assessment (the same one every device action and
//     connector action already goes through) — this engine does not get a
//     separate, weaker safety model just because it runs code.
//   - The debug-fix loop is bounded (never infinite) and always shows its
//     real work: the actual error output that drove each fix attempt.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'fs';
import path from 'path';
import os from 'os';
import { ps } from '../agent/actionEngine.js';
import { EFFECT, assess } from './risk.js';
import { groqComplete, parseJsonReply } from './providerCall.js';

// Strong model first — same "quality over speed" tradeoff live/deepResearch.js
// already made deliberately for a non-chat, structured-output task; code
// generation correctness matters far more here than shaving a second off
// latency.
// Model migration (2026-08-17) — see core/ai.js's GROQ_MODELS comment.
const CODE_MODELS = ['openai/gpt-oss-120b', 'qwen/qwen3.6-27b'];

// ── Sandbox: every file operation and every command's cwd must resolve
// inside this root. Never hardcoded to one machine/user — derived from the
// OS's own home directory, auto-created if missing, works identically for
// any future user.
export function getProjectsRoot() {
  const root = path.join(os.homedir(), 'Sammy Projects');
  try { fs.mkdirSync(root, { recursive: true }); } catch { /* already exists or genuinely can't — caller's fs calls will surface the real error */ }
  return root;
}

// Resolves a project name + relative file path to a real, sandboxed absolute
// path. Returns null (never guesses/escapes) if the resolved path would
// fall OUTSIDE the projects root — blocks "../../../Windows/System32"-style
// traversal regardless of how the path was spelled.
//
// SECURITY FIX (2026-07-22): the two boundary checks used to be a bare
// `.startsWith(root)` / `.startsWith(projectDir)` — a well-known path-
// traversal bug class, missing the path-separator boundary. Verified live
// (node -e) that projectName = "..\Sammy Projects-Evil" resolves to a
// SIBLING directory (`...\Sammy Projects-Evil`, outside the sandbox) whose
// name merely starts with the same string as the real root, and the old
// check let it through because "Sammy Projects-Evil".startsWith("Sammy
// Projects") is true even though it's a completely different directory.
// Requiring an exact match OR a trailing path.sep closes that gap.
export function resolveSafePath(projectName, relativePath) {
  const root = getProjectsRoot();
  const projectDir = path.resolve(root, String(projectName || '').trim());
  if (projectDir !== root && !projectDir.startsWith(root + path.sep)) return null; // a malicious/weird project name escaping the root
  const full = path.resolve(projectDir, String(relativePath || '').trim());
  if (full !== projectDir && !full.startsWith(projectDir + path.sep)) return null; // relativePath tried to escape via ../
  return full;
}

// ── Destructive-command detection — feeds the SAME risk.js effect-class
// gate every other action in this codebase goes through (see
// connectors/dispatch.js for the identical pattern with connector actions).
// Conservative: patterns with essentially no legitimate place in a normal
// "build/run/test my code" workflow.
const DESTRUCTIVE_PATTERNS = [
  /\bdel\s+\/s\b/i, /\brmdir\s+\/s\b/i, /\b(rd|rmdir)\s+.*\/s\b/i, /\bformat\b/i,
  /\bdrop\s+(table|database)\b/i, /\bsudo\b/i, /\bshutdown\b/i, /\bdiskpart\b/i,
  /curl[^|]*\|\s*(bash|sh|iex)/i, /\bwget[^|]*\|\s*(bash|sh)/i, /\biex\s*\(/i,
  /:\s*\(\)\s*\{.*\|.*&\s*\}\s*;/i, // classic fork-bomb shape
  /\btaskkill\b.*\/f\b/i, /\breg\s+delete\b/i, /\bshutil\.rmtree\b/i,
  // Matches on the function name itself, not a "fs." prefix — found live
  // that "require('fs').rmSync(...)" (calling it directly on the require()
  // result, no intermediate `fs` variable to prefix-match against) slipped
  // through a version of this pattern anchored to "fs.rmSync".
  /\brm(dir)?Sync\s*\(.{0,120}recursive/i,
  // Overnight hardening sprint follow-up (real gap found by adversarial
  // audit): the curl/wget patterns above never matched PowerShell's own
  // NATIVE download-and-execute idiom — no "curl"/"wget" token, no literal
  // "(" after iex. `irm <url> | iex` / `iwr <url> | Invoke-Expression` is
  // the single most common real-world "fetch and run a remote script"
  // one-liner on Windows (used by installers and malware alike) and
  // previously sailed through as EFFECT.LOCAL_REVERSIBLE with zero
  // confirmation.
  /\b(irm|iwr|invoke-webrequest|invoke-restmethod)\b[^|]*\|\s*(iex|invoke-expression)\b/i,
  // Junction/symlink creation was not classified as destructive at all —
  // chains directly into the filesystem-denylist ancestor-resolution gap
  // (BUG-035/BUG-030): create a junction pointing at a protected directory,
  // then a later, separately-innocuous "create a file" request writes past
  // the denylist through it. mklink covers /J (junction), /D (directory
  // symlink), /H (hardlink) and the plain file-symlink form in one match;
  // New-Item's -ItemType Junction/SymbolicLink is the PowerShell-native
  // equivalent.
  /\bmklink\b/i, /\bnew-item\b.*-itemtype\s+(junction|symboliclink)\b/i,
];
// SECURITY FIX (2026-07-22, live audit): the classifier was trivially
// bypassed — verified live with node -e that "rm -fr node_modules" (flag
// order swapped from the only literal "-rf" this list checked for),
// "Remove-Item -Recurse -Force ..." (the PowerShell-native equivalent of
// rm -rf, not covered at all), and several other real destructive shapes
// all fell through to EFFECT.LOCAL_REVERSIBLE — the SAFE tier — meaning
// runCodingTask (below) ran them with ZERO confirmation. Since `command`
// here is LLM-GENERATED, not authored by whoever wrote this pattern list, a
// hallucinated or adversarially-influenced runCommand using either shape
// silently executes. Fixed with order/flag-independent checks for the two
// most common force+recursive delete shapes (bash `rm`, PowerShell
// `Remove-Item`) instead of one literal substring each.
function looksLikeForceRecursiveDelete(c) {
  const m = c.match(/\brm\s+((?:-{1,2}\S+\s*)+)/i);
  if (!m) return false;
  const flags = m[1];
  const hasRecursive = /(-[a-z]*r[a-z]*\b|--recursive)/i.test(flags);
  const hasForce = /(-[a-z]*f[a-z]*\b|--force)/i.test(flags);
  return hasRecursive && hasForce;
}
function looksLikePsForceRecursiveDelete(c) {
  return /\bRemove-Item\b/i.test(c) && /-Recurse\b/i.test(c) && /-Force\b/i.test(c);
}
export function classifyCommandRisk(command) {
  const c = String(command || '');
  if (DESTRUCTIVE_PATTERNS.some((re) => re.test(c))) return EFFECT.DESTRUCTIVE;
  if (looksLikeForceRecursiveDelete(c) || looksLikePsForceRecursiveDelete(c)) return EFFECT.DESTRUCTIVE;
  return EFFECT.LOCAL_REVERSIBLE; // scoped to the project sandbox, easily undone (delete the project folder)
}

// ── Real command execution with a REAL captured exit code. ps() alone only
// gives stdout text and throws on a PowerShell-level error — that's not the
// same as "the program exited non-zero," which is what a debug loop needs
// to actually know. Real bug found + fixed live (2026-07-16): an earlier
// version embedded the command as a re-escaped string inside a `cmd /c
// "..."` wrapper — any command that itself contained double quotes (e.g.
// `node -e "process.exit(1)"`, extremely common in real dev commands) broke,
// because escaping a quote through TWO shells (PowerShell's string, then
// cmd.exe's own quote parsing) doesn't compose the way a single naive
// backslash-escape assumes. Fixed by writing the command VERBATIM to a temp
// .bat file (real file content needs no shell re-escaping at all) and
// invoking that file — sidesteps the double-shell quoting problem entirely.
export async function runShellCommand(command, cwd, timeoutMs = 60000) {
  const marker = `SAMMY_EXIT_${Math.random().toString(36).slice(2)}`;
  const tmpBat = path.join(os.tmpdir(), `sammy_cmd_${Date.now()}_${Math.random().toString(36).slice(2)}.bat`);
  try {
    fs.writeFileSync(tmpBat, `@echo off\r\n${command}\r\n`, 'utf8');
  } catch (e) {
    console.error('[codingEngine] runShellCommand failed to stage command:', e);
    return { ok: false, exitCode: null, output: '', error: "couldn't stage that command to run" };
  }
  const safeCwd = String(cwd || '').replace(/'/g, "''");
  const safeBat = tmpBat.replace(/'/g, "''");
  const script = [
    `Set-Location -LiteralPath '${safeCwd}'`,
    `$out = & '${safeBat}' 2>&1`,
    `$code = $LASTEXITCODE`,
    `Write-Output ($out -join "\`n")`,
    `Write-Output "${marker}:$code"`,
  ].join('; ');
  let raw;
  try {
    raw = await ps(script, timeoutMs);
  } catch (e) {
    // A PowerShell-level failure (couldn't even launch, host timeout) — real,
    // honest, distinct from "the program ran and exited non-zero" below.
    // Sanitized (2026-08-08 leakage sweep): this is Sammy's own shell host
    // failing to launch, not the user's code failing — e.message here is
    // internal (OS/PowerShell plumbing), never anything a user should see.
    // Unlike below, where a real npm/compiler error IS the useful signal.
    console.error('[codingEngine] runShellCommand failed to launch:', e);
    return { ok: false, exitCode: null, output: '', error: "couldn't get that command running — the shell itself didn't start cleanly" };
  } finally {
    try { fs.unlinkSync(tmpBat); } catch { /* best-effort cleanup, not fatal if it lingers in the OS temp dir */ }
  }
  const markerIdx = raw.lastIndexOf(`${marker}:`);
  if (markerIdx === -1) {
    return { ok: false, exitCode: null, output: raw, error: 'could not determine a real exit code from the output' };
  }
  const exitCode = parseInt(raw.slice(markerIdx + marker.length + 1).trim(), 10);
  const output = raw.slice(0, markerIdx).trim();
  return { ok: exitCode === 0, exitCode: Number.isFinite(exitCode) ? exitCode : null, output, error: exitCode === 0 ? null : output };
}

// ── File operations, sandboxed. Never write outside resolveSafePath's root. ─
export function writeProjectFile(projectName, relativePath, content) {
  const full = resolveSafePath(projectName, relativePath);
  if (!full) return { ok: false, error: `refusing to write outside the project sandbox: "${relativePath}"` };
  try {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
    return { ok: true, path: full };
  } catch (e) {
    return { ok: false, error: String(e.message).slice(0, 200) };
  }
}

export function readProjectFile(projectName, relativePath) {
  const full = resolveSafePath(projectName, relativePath);
  if (!full) return null;
  try { return fs.readFileSync(full, 'utf8'); } catch { return null; }
}

// Real "edit existing code" capability (Founder overnight audit, 2026-07-16):
// planCodingTask() used to plan blind to whatever already existed in the
// project — a "add dark mode to my todo app" request for an EXISTING project
// got a fresh regeneration guess with zero knowledge of the real code, which
// only counts as "editing" by accident (if the LLM happens to reuse the same
// filenames, silently blowing away anything it didn't think to preserve).
// This reads the real project tree so the plan is grounded in what's
// actually there. Bounded (skip binaries/huge files/node_modules-style dirs)
// so a real project doesn't blow the prompt budget.
const SKIP_DIR_NAMES = new Set(['node_modules', '.git', 'dist', 'build', '__pycache__', '.venv', 'venv']);
const MAX_LISTED_FILES = 25;
const MAX_TOTAL_CHARS = 20_000;
export function listProjectFiles(projectName) {
  const root = resolveSafePath(projectName, '.');
  if (!root || !fs.existsSync(root)) return [];
  const out = [];
  let totalChars = 0;
  function walk(dir, rel) {
    if (out.length >= MAX_LISTED_FILES || totalChars >= MAX_TOTAL_CHARS) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= MAX_LISTED_FILES || totalChars >= MAX_TOTAL_CHARS) return;
      if (e.isDirectory()) {
        if (SKIP_DIR_NAMES.has(e.name)) continue;
        walk(path.join(dir, e.name), rel ? `${rel}/${e.name}` : e.name);
        continue;
      }
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      let content;
      try { content = fs.readFileSync(path.join(dir, e.name), 'utf8'); } catch { continue; } // binary/unreadable — skip, don't fake it
      if (content.includes('\0')) continue; // binary heuristic
      const remaining = MAX_TOTAL_CHARS - totalChars;
      if (remaining <= 0) return;
      const truncated = content.length > remaining;
      out.push({ path: relPath, content: truncated ? content.slice(0, remaining) : content, truncated });
      totalChars += Math.min(content.length, remaining);
    }
  }
  walk(root, '');
  return out;
}

// ── LLM planning/fix calls — reuses core/ai.js's askSammy, the SAME brain
// call path every other LLM-backed feature in this codebase already uses,
// not a new model integration.
const PLAN_SYSTEM = `You are a careful software engineer. Given a coding request, produce a COMPLETE, REAL, WORKING implementation — not a sketch, not a TODO-filled skeleton. Output STRICT JSON:
{
  "summary": "<one sentence: what you're building>",
  "language": "<primary language/runtime, e.g. python, node, bash>",
  "files": [ { "path": "<relative file path, e.g. main.py>", "content": "<the REAL, complete file content>" } ],
  "runCommand": "<the exact shell command that runs/tests this, e.g. 'python main.py' or 'node index.js'>"
}
Rules:
- Every file's content must be complete and syntactically real — no "// ... rest of implementation", no placeholders.
- runCommand must be a normal, safe dev command (run the script, run a test suite) — never a destructive or system-level command.
- Keep the file set minimal and focused on exactly what was asked.
- If EXISTING FILES are shown below, this is an EDIT to a real project, not a fresh build: only include files that actually need to change. Preserve existing structure, style, and anything unrelated to the request — do not regenerate working files from scratch just because you're touching the project. A file marked "(truncated — showing the first part only)" was cut for length — you cannot see the rest of it. Never guess or invent its unseen content; only edit a truncated file if your change is entirely within the shown portion, otherwise leave it out and say so in "summary".`;

const FIX_SYSTEM = `You are debugging a REAL failure from actually running the code. You will be shown the current file contents and the REAL error output from running it. Produce a fix. Output STRICT JSON:
{
  "diagnosis": "<one sentence: what actually went wrong, based on the real error shown>",
  "files": [ { "path": "<relative file path to rewrite>", "content": "<the COMPLETE new content for that file>" } ]
}
Only include files that actually need to change. Never guess at a fix unrelated to the real error shown — ground the diagnosis in the actual error text.`;

// Direct Groq call with `response_format: json_object` — the SAME strict-
// JSON discipline core/reason.js and live/deepResearch.js already use for
// structured output. Found live (2026-07-16): the general conversational
// brain (core/ai.js's askSammy) does NOT enforce this and, for a coding
// prompt, wrapped the requested JSON in prose plus a SECOND alternative
// JSON block ("here's another approach...") — askSammy is built for chat
// replies, not structured extraction, and this is the wrong tool for that.
async function callBrainJSON(system, user, maxTokens = 3000) {
  for (const model of CODE_MODELS) {
    // Same non-429-retry-before-demote discipline already established and
    // documented in core/reason.js's llmReason() (2026-07-14 hardening) and
    // live/deepResearch.js — found live here too (2026-07-16): a single
    // transient non-429 failure (bad/revoked key, one-off 5xx, occasional
    // json_validate_failed) was immediately demoting to a WEAKER model
    // instead of trying one more key on the SAME model first. With Groq's
    // real per-model daily token limits (observed live: llama-3.3-70b at
    // 97%+ of its 100k TPD cap from this session's own heavy usage), a
    // premature demote away from a perfectly healthy model wastes the
    // model that actually works.
// Through the gateway as of 2026-08-23. The hand-rolled loop this replaces
// had no 413 and no 404 handling, so an over-budget request was replayed
// against key after key that could not serve it, and a retired model was
// replayed that way on every call. The gateway distinguishes the cases:
// oversized -> next MODEL, spent key -> next KEY, retired -> remembered.
    const r = await groqComplete({
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
      models: [model],
      maxTokens, temperature: 0.2, json: true,
      tag: 'coding', timeoutMs: 45000, maxKeysPerModel: 5,
    });
    // parseJsonReply already handles the ```json fence the old code stripped by
    // hand on a second attempt, so both paths collapse into one.
    if (r.ok) { const parsed = parseJsonReply(r.content); if (parsed) return parsed; }
  }
  return null;
}

export async function planCodingTask(request, existingFiles = []) {
  const existingBlock = existingFiles.length
    ? `\n\nEXISTING FILES in this project (you are EDITING, not starting fresh):\n${existingFiles.map((f) => `--- ${f.path}${f.truncated ? ' (truncated — showing the first part only)' : ''} ---\n${f.content}`).join('\n\n')}`
    : '';
  const plan = await callBrainJSON(PLAN_SYSTEM, `Coding request: ${request}${existingBlock}`);
  if (!plan || !Array.isArray(plan.files) || !plan.files.length) return null;
  return {
    summary: String(plan.summary || request).slice(0, 200),
    language: String(plan.language || '').slice(0, 40),
    files: plan.files.filter((f) => f?.path && typeof f.content === 'string').map((f) => ({ path: String(f.path).replace(/^[/\\]+/, ''), content: f.content })),
    runCommand: typeof plan.runCommand === 'string' ? plan.runCommand.trim() : null,
  };
}

export async function planFix(request, files, errorOutput) {
  const fileBlock = files.map((f) => `--- ${f.path} ---\n${f.content}`).join('\n\n');
  const user = `Original request: ${request}\n\nCURRENT FILES:\n${fileBlock}\n\nREAL ERROR OUTPUT FROM RUNNING THE CODE:\n${errorOutput.slice(0, 4000)}`;
  const fix = await callBrainJSON(FIX_SYSTEM, user, 3000);
  if (!fix || !Array.isArray(fix.files) || !fix.files.length) return null;
  return {
    diagnosis: String(fix.diagnosis || '').slice(0, 300),
    files: fix.files.filter((f) => f?.path && typeof f.content === 'string').map((f) => ({ path: String(f.path).replace(/^[/\\]+/, ''), content: f.content })),
  };
}

const MAX_DEBUG_ROUNDS = 3;
const COMMAND_TIMEOUT_MS = 90_000;

// ── The ONE orchestrator: understand → plan → create → run → debug → fix →
// verify → repeat, bounded. opts.onProgress mirrors the SAME live-progress
// pattern deep research already uses (server.js's SSE wiring, not a new
// mechanism). opts.confirmDestructive(cmd) — if the plan's runCommand
// classifies as DESTRUCTIVE, this is called for explicit confirmation before
// EVER running it; if omitted or returns false, a destructive command is
// refused outright, never silently run.
export async function runCodingTask(projectName, request, opts = {}) {
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const project = String(projectName || 'untitled').trim().replace(/[<>:"|?*]/g, '_') || 'untitled';

  // Founder overnight audit (2026-07-16): read what's ALREADY in this project
  // before planning — otherwise "add X to my existing app" plans blind and
  // only counts as editing by accident (the LLM has to happen to reuse the
  // same filenames, and anything it doesn't think to preserve gets silently
  // regenerated away). Empty for a genuinely new/empty project — same code
  // path either way, no separate "create" vs "edit" mode to keep in sync.
  const existingFiles = listProjectFiles(project);
  onProgress(existingFiles.length
    ? `🧭 Understanding the request — reading ${existingFiles.length} existing file(s) in "${project}" first...`
    : '🧭 Understanding the request and planning the implementation...');
  const plan = await planCodingTask(request, existingFiles);
  if (!plan) return { ok: false, error: 'planning_failed', message: "I'm having trouble thinking that through right now — give me a moment and try again." };

  onProgress(`📝 Writing ${plan.files.length} file${plan.files.length === 1 ? '' : 's'}: ${plan.files.map((f) => f.path).join(', ')}`);
  // Merge onto the REAL existing tree, not just the planned delta — a fix
  // round later in this function only has `files` to fall back to when
  // re-running/re-fixing, so it must reflect the whole real project, not just
  // what this round happened to touch.
  let files = existingFiles.map((f) => ({ path: f.path, content: f.content }));
  for (const f of plan.files) {
    const idx = files.findIndex((existing) => existing.path === f.path);
    if (idx >= 0) files[idx] = f; else files.push(f);
    const w = writeProjectFile(project, f.path, f.content);
    if (!w.ok) return { ok: false, error: 'write_failed', message: `Couldn't write ${f.path}: ${w.error}`, plan };
  }

  const projectDir = resolveSafePath(project, '.');
  if (!plan.runCommand) {
    return { ok: true, project, projectDir, files: files.map((f) => f.path), verified: false, message: `Created ${files.length} file(s) in "${project}" — no run command was given, so this wasn't executed/verified.` };
  }

  const risk = classifyCommandRisk(plan.runCommand);
  if (risk === EFFECT.DESTRUCTIVE) {
    const { confirm } = assess({ id: 'coding:run_command', effect: risk, tier: 'act', category: 'coding' });
    const allowed = typeof opts.confirmDestructive === 'function' ? await opts.confirmDestructive(plan.runCommand) : false;
    if (confirm && !allowed) {
      return { ok: false, error: 'refused_destructive', message: `The planned command ("${plan.runCommand}") looks destructive — refusing to run it without explicit confirmation. Files were created, but nothing was executed.`, plan, project, projectDir };
    }
  }

  let round = 0;
  let lastResult = null;
  while (round <= MAX_DEBUG_ROUNDS) {
    onProgress(round === 0 ? `▶️ Running: ${plan.runCommand}` : `🔁 Retrying after a fix (attempt ${round + 1}/${MAX_DEBUG_ROUNDS + 1})...`);
    // Founder Directive 2026-07-16 latency audit: runShellCommand can legitimately
    // take up to COMMAND_TIMEOUT_MS (90s) with zero output in between — a user
    // watching the SSE stream saw dead silence. Heartbeat every 15s so "still
    // running" is visibly true, not indistinguishable from "hung." Purely a
    // progress signal — doesn't touch runShellCommand's own timeout/exit-code logic.
    const heartbeat = setInterval(() => {
      onProgress(`⏳ Still running "${plan.runCommand}"...`);
    }, 15000);
    try {
      lastResult = await runShellCommand(plan.runCommand, projectDir, COMMAND_TIMEOUT_MS);
    } finally {
      clearInterval(heartbeat);
    }
    if (lastResult.ok) {
      onProgress('✅ Ran successfully — real exit code 0.');
      return {
        ok: true, project, projectDir, files: files.map((f) => f.path), runCommand: plan.runCommand,
        verified: true, roundsRun: round + 1, output: lastResult.output,
        message: `Built and verified "${plan.summary}" in "${project}" (${files.length} file(s)). Ran \`${plan.runCommand}\` — real exit code 0.${round > 0 ? ` Took ${round} fix round(s).` : ''}`,
      };
    }
    if (round === MAX_DEBUG_ROUNDS) break; // no more attempts — report honestly below
    onProgress(`❌ Failed (exit code ${lastResult.exitCode ?? 'unknown'}) — diagnosing from the real error...`);
    const fix = await planFix(request, files, lastResult.error || lastResult.output || 'no output captured');
    if (!fix) { onProgress('Could not produce a fix from that error.'); break; }
    onProgress(`🔧 ${fix.diagnosis}`);
    for (const f of fix.files) {
      const w = writeProjectFile(project, f.path, f.content);
      if (!w.ok) { onProgress(`Couldn't write the fix to ${f.path}: ${w.error}`); break; }
      const existingIdx = files.findIndex((existing) => existing.path === f.path);
      if (existingIdx >= 0) files[existingIdx] = f; else files.push(f);
    }
    round++;
  }

  return {
    ok: false, error: 'verification_failed', project, projectDir, files: files.map((f) => f.path), runCommand: plan.runCommand,
    verified: false, roundsRun: round + 1, output: lastResult?.output || '', exitCode: lastResult?.exitCode ?? null,
    message: `Created the files in "${project}", but couldn't get \`${plan.runCommand}\` to run cleanly after ${round + 1} attempt(s). Last real error: ${(lastResult?.error || lastResult?.output || 'unknown').slice(0, 300)}`,
  };
}
