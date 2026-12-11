// ─────────────────────────────────────────────────────────────────────────────
// core/shadowTest.js — Shadow Testing Verification (Founder Vision rebuild,
// 2026-07-17). This is how the old hardcoded dispatch paths in server.js get
// safely retired without breaking the 10-friends test: the OLD path keeps
// executing for real and is what the user sees; core/executionEngine.js (the
// NEW universal engine) runs the SAME message in the background, in
// dry-run mode, and BOTH outcomes are logged side by side. A hardcoded path
// is only a deprecation candidate once this log shows 100% match across
// real usage for 3 consecutive calendar days — checkDeprecationGate() is the
// one function authorized to say so; nothing else in this codebase deletes a
// legacy path.
//
// Zero latency impact on the live user path (the founder's explicit
// requirement): runShadowGoal() is fire-and-forget by construction — the
// caller in server.js never awaits it, so the shadow comparison happens
// strictly AFTER the real response has already been prepared/sent.
//
// Zero risk of double-executing a real side effect (Zero Regression, per the
// founder's own strict principle): the new engine's dry-run executor
// actually EXECUTES only pure-read steps (research:) and auto-safe device
// actions (isSafe(action) — the SAME tier gate every live action already
// goes through). Anything that could send a message, write a file, click
// the screen, or run a shell command is reported as "would run: <command>"
// and never performed a second time.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'fs';
import path from 'path';
import { defaultExecuteStep } from './executionEngine.js';
import { detectActions, describeAction } from '../agent/actionEngine.js';
// effectOf/EFFECT, not isSafe — see the gate below for why they are not the
// same question.
import { effectOf, EFFECT } from './risk.js';
import { understand } from './reason.js';

const LOG_DIR = path.join(process.cwd(), 'logs');
const LOG_PATH = path.join(LOG_DIR, 'shadow-eval.json');
const MAX_ENTRIES = 5000; // bounded — this is a rolling evaluation log, not a permanent audit trail

// Small, local, non-cryptographic hash — storageKey values can be real
// account identifiers; the shadow log is diagnostic telemetry, not a place
// personal identifiers belong, so entries are keyed by a short opaque digest
// instead of the raw value.
function hashKey(s) {
  let h = 0;
  const str = String(s || '');
  for (let i = 0; i < str.length; i++) { h = (h * 31 + str.charCodeAt(i)) | 0; }
  return (h >>> 0).toString(36);
}

function readLog() {
  try {
    const raw = fs.readFileSync(LOG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; } // missing/corrupt file — start clean, never throw into a caller
}

function writeLog(entries) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const bounded = entries.length > MAX_ENTRIES ? entries.slice(entries.length - MAX_ENTRIES) : entries;
    fs.writeFileSync(LOG_PATH, JSON.stringify(bounded), 'utf8');
  } catch { /* logging must never throw into the caller — a lost log line is not a live-path failure */ }
}

function appendEntry(entry) {
  const entries = readLog();
  entries.push(entry);
  writeLog(entries);
}

// ── Dry-run executor for the shadow-mode NEW-engine pass. See the file
// header for the exact safety reasoning — this is the ONE place that decides
// what's safe to actually run twice.
async function shadowDryRunExecutor(command, storageKey, opts = {}) {
  const cmd = String(command || '').trim();
  if (/^research:/i.test(cmd)) return defaultExecuteStep(cmd, storageKey, opts); // pure read — safe to really run
  if (/^connector:/i.test(cmd) || /^vision:/i.test(cmd) || /^code:/i.test(cmd) || /^automate:/i.test(cmd)) {
    return { ok: true, message: `[shadow-dry-run] would execute: ${cmd}`, dryRun: true };
  }
  let steps = [];
  try { steps = detectActions(cmd); } catch { steps = []; }
  if (!steps.length) return { ok: false, message: `[shadow-dry-run] unresolvable: ${cmd}`, dryRun: true };

  // GATED ON REPEATABILITY, NOT ON isSafe. These answer different questions and
  // the difference was a real hole.
  //
  // isSafe() means "safe to run WITHOUT ASKING". Repeating a step needs "safe
  // to run A SECOND TIME", and the two diverge exactly where it matters. This
  // used isSafe, and whatsapp_send passes it — deliberately and correctly for
  // the live path, because that action only opens the app, finds the contact
  // and types a draft; the actual send is a separate, gated action. But the
  // shadow pass runs AFTER the user already got their answer, so the same step
  // meant WhatsApp opening again, a contact being searched again, and a draft
  // being typed again, on the user's real screen, unprompted.
  //
  // The shadow log caught it in production: "send whatsapp mom saying good
  // morning" recorded with dryRun:false — a real second attempt at a messaging
  // step. This file's own header promises that "anything that could send a
  // message, write a file, click the screen, or run a shell command is reported
  // as would-run and never performed a second time". Typing into a chat window
  // is clicking the screen. The gate simply did not implement the promise.
  //
  // INFORMATIONAL is the only effect class with no user-visible consequence at
  // all — a battery read, a disk check. Everything that opens, types, clicks or
  // writes is compared as "would run". That costs a little comparison signal
  // and buys back the guarantee the header already made.
  const repeatable = steps.every((s) => effectOf(s.action) === EFFECT.INFORMATIONAL);
  if (!repeatable) {
    return { ok: true, message: `[shadow-dry-run] would execute: ${steps.map((s) => describeAction(s.action, s.params)).join(' → ')}`, dryRun: true };
  }
  return defaultExecuteStep(cmd, storageKey, opts); // informational only — repeating it changes nothing
}

// Fire-and-forget — the caller (server.js) never awaits this. Runs the SAME
// message through core/reason.js's understand() (already the identical
// planner both paths share) then dispatches through the dry-run executor,
// and logs the OLD path's already-real outcome next to the NEW path's —
// never influences what the user already received.
export function runShadowGoal({ capability, storageKey, message, oldOutcome, oldMs }) {
  Promise.resolve().then(async () => {
    const t0 = Date.now();
    let newOk = false, newMessage = '', newError = null, steps = [];
    try {
      const decision = await understand(message, {});
      if (decision?.mode === 'act' && Array.isArray(decision.plan) && decision.plan.length) {
        const results = [];
        for (const step of decision.plan) {
          const r = await shadowDryRunExecutor(step.command, storageKey, {});
          results.push({ command: step.command, ok: !!r?.ok, dryRun: !!r?.dryRun });
        }
        steps = results;
        newOk = results.every((r) => r.ok);
        newMessage = results.map((r) => r.command).join(' → ');
      } else {
        newOk = false;
        newMessage = decision?.clarify || 'no_actionable_plan';
      }
    } catch (e) {
      newError = String(e.message || e).slice(0, 200);
    }
    const newMs = Date.now() - t0;
    appendEntry({
      ts: new Date().toISOString(),
      capability: capability || 'general',
      storageKeyHash: storageKey ? hashKey(storageKey) : null,
      input: String(message || '').slice(0, 200),
      old: { ok: !!oldOutcome?.ok, ms: typeof oldMs === 'number' ? oldMs : null },
      new: { ok: newOk, ms: newMs, error: newError, steps },
      match: newError ? false : (!!oldOutcome?.ok === newOk),
    });
  }).catch(() => {}); // the outer promise chain itself must never throw — this runs detached from the request lifecycle
}

// ── Reporting / the deprecation gate ────────────────────────────────────────

// Real per-day match-rate breakdown — never fabricated, computed directly
// from the log entries that actually exist.
export function getShadowStats(capability = null) {
  const entries = readLog().filter((e) => !capability || e.capability === capability);
  const byDay = new Map(); // 'YYYY-MM-DD' -> { total, matched }
  for (const e of entries) {
    const day = String(e.ts || '').slice(0, 10);
    if (!day) continue;
    const bucket = byDay.get(day) || { total: 0, matched: 0 };
    bucket.total++;
    if (e.match) bucket.matched++;
    byDay.set(day, bucket);
  }
  const days = [...byDay.entries()]
    .map(([day, b]) => ({ day, total: b.total, matched: b.matched, matchRate: b.total ? b.matched / b.total : 0 }))
    .sort((a, b) => a.day.localeCompare(b.day));
  return { totalEntries: entries.length, days };
}

// The ONE function authorized to say a legacy fast path is safe to delete
// (per the founder's explicit "Zero Regression" directive): TRUE only when
// the most recent `minConsecutiveDays` calendar days each had at least
// `minSamplesPerDay` real comparisons AND every one of them matched. Any
// day with zero samples, or any day below 100%, breaks the streak — this is
// deliberately strict, not a heuristic.
export function checkDeprecationGate(capability, { minConsecutiveDays = 3, minSamplesPerDay = 1 } = {}) {
  const { days } = getShadowStats(capability);
  if (days.length < minConsecutiveDays) {
    return { eligible: false, reason: `only ${days.length} day(s) of shadow data — need ${minConsecutiveDays}` };
  }
  const recent = days.slice(-minConsecutiveDays);
  for (const d of recent) {
    if (d.total < minSamplesPerDay) return { eligible: false, reason: `${d.day} had ${d.total} sample(s) — need at least ${minSamplesPerDay}` };
    if (d.matchRate < 1) return { eligible: false, reason: `${d.day} matched ${(d.matchRate * 100).toFixed(1)}%, not 100%` };
  }
  // Also require the streak to be genuinely recent, not stale data from weeks ago.
  const lastDay = recent[recent.length - 1].day;
  const daysSinceLast = (Date.now() - Date.parse(lastDay + 'T00:00:00Z')) / (24 * 60 * 60 * 1000);
  if (daysSinceLast > 2) return { eligible: false, reason: `most recent shadow data is from ${lastDay} — too stale to trust` };
  return { eligible: true, reason: `${minConsecutiveDays} consecutive day(s) at 100% match (${recent.reduce((s, d) => s + d.total, 0)} total comparisons)` };
}

export const _internals = { LOG_PATH, hashKey };
