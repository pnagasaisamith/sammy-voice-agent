// agent/v3/scheduler.js — PERSISTENT MISSION SCHEDULER.
//
// "Check this page every morning", "research this at 6 PM", "every Monday open
// my project folder". Jobs live in the user store (survive restarts), a backend
// tick decides what is due, and each firing runs a real mission — never a
// browser timer.
//
// Honest limits (also shown to the user):
//  - This runs inside Sammy's server. If the PC is off or Sammy is not running
//    at the due time, the job does NOT run then. On the next start it is
//    detected as MISSED and recorded as missed; a one-time job still inside its
//    grace window is run once (clearly labelled late), a recurring one waits
//    for its next occurrence. Nothing is ever reported as run when it did not.
//  - Unattended missions cannot confirm risky actions: a step that needs a yes
//    stops and the job is recorded as "needs you".
//  - Times are the PC's local time zone.

import { randomUUID } from 'crypto';
import { getUserStore, setUserStore } from '../../memory/uiStore.js';

const KEY = 'v3-schedule';
const TICK_MS = 20_000;
const GRACE_MS = 12 * 3600_000;     // a one-time job this late is still worth running once
const MAX_HISTORY = 20;
const MAX_JOBS = 100;
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

const pad = (n) => String(n).padStart(2, '0');
const localHM = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

/** Next time a job should run strictly after `from`, or null when it is finished. */
export function nextRun(job, from = new Date()) {
  if (job.kind === 'once') { const t = new Date(job.at); return t > from ? t : null; }
  if (job.kind === 'interval') return new Date((job.lastRunAt ? new Date(job.lastRunAt) : from).getTime() + job.everyMinutes * 60_000);
  const [h, m] = String(job.time || '09:00').split(':').map(Number);
  const days = job.kind === 'weekly' ? (job.days?.length ? job.days : ['mon']) : DAYS;
  for (let add = 0; add < 8; add++) {                         // today first, then the next 7 days
    const d = new Date(from); d.setDate(d.getDate() + add); d.setHours(h, m, 0, 0);
    if (d > from && days.includes(DAYS[d.getDay()])) return d;
  }
  return null;
}

async function load(storageKey) { const v = await getUserStore(storageKey, KEY).catch(() => null); return Array.isArray(v) ? v : []; }
const save = (storageKey, jobs) => setUserStore(storageKey, KEY, jobs);

function validate(spec) {
  const goal = String(spec.goal || '').trim().slice(0, 600);
  if (!goal) throw new Error('A task needs a goal — what should Sammy do?');
  const kind = ['once', 'daily', 'weekly', 'interval'].includes(spec.kind) ? spec.kind : 'once';
  const job = { goal, kind };
  if (kind === 'once') {
    const at = new Date(spec.at); if (Number.isNaN(+at)) throw new Error('I need a valid date and time for a one-time task.');
    if (at.getTime() < Date.now() - 60_000) throw new Error('That time has already passed.');
    job.at = at.toISOString();
  } else if (kind === 'interval') {
    const e = Math.round(Number(spec.everyMinutes));
    if (!(e >= 5 && e <= 7 * 24 * 60)) throw new Error('Repeat interval must be between 5 minutes and 7 days.');
    job.everyMinutes = e;
  } else {
    if (!/^\d{1,2}:\d{2}$/.test(String(spec.time || ''))) throw new Error('I need a time like 18:30.');
    job.time = spec.time.padStart(5, '0');
    if (kind === 'weekly') job.days = (spec.days || []).map((d) => String(d).slice(0, 3).toLowerCase()).filter((d) => DAYS.includes(d));
  }
  return job;
}

export async function addJob(storageKey, spec) {
  const jobs = await load(storageKey);
  if (jobs.length >= MAX_JOBS) throw new Error(`You already have ${MAX_JOBS} scheduled tasks.`);
  const job = { id: randomUUID().slice(0, 8), ...validate(spec), status: 'scheduled', createdAt: new Date().toISOString(), history: [], runs: 0 };
  // Same goal at the same time twice in a row is a duplicate, not two tasks.
  const dup = jobs.find((j) => j.goal === job.goal && j.kind === job.kind && j.at === job.at && j.time === job.time && j.everyMinutes === job.everyMinutes && j.status !== 'cancelled');
  if (dup) return { ...dup, duplicate: true };
  job.next = nextRun(job)?.toISOString() || null;
  await save(storageKey, [job, ...jobs]);
  return job;
}
export const listJobs = (storageKey) => load(storageKey);
export async function cancelJob(storageKey, id) {
  const jobs = await load(storageKey); const j = jobs.find((x) => x.id === id); if (!j) return false;
  j.status = 'cancelled'; j.next = null; await save(storageKey, jobs); return true;
}
export async function removeJob(storageKey, id) { const jobs = await load(storageKey); await save(storageKey, jobs.filter((j) => j.id !== id)); return true; }

/** Process one user's jobs. `run(goal)` runs a mission and returns { succeeded, summary }. Exported for tests. */
export async function tick(storageKey, run, now = new Date(), notify = async () => {}) {
  const jobs = await load(storageKey); let dirty = false; const fired = [];
  for (const job of jobs) {
    if (job.status === 'cancelled' || job.status === 'done' || !job.next) continue;
    const due = new Date(job.next);
    if (due > now) continue;
    // Duplicate prevention: this exact occurrence is claimed before running, and persisted.
    if (job.claimed === job.next) continue;
    const late = now - due;
    const rec = { at: now.toISOString(), due: job.next, late: late > TICK_MS * 3 };
    if (job.kind === 'once' && late > GRACE_MS) {
      Object.assign(rec, { result: 'missed', summary: 'Sammy was not running at the due time and it is too late to run it now.' });
      job.status = 'missed'; job.next = null;
    } else if (job.kind !== 'once' && late > GRACE_MS) {
      Object.assign(rec, { result: 'missed', summary: 'Sammy was not running at the due time; waiting for the next occurrence.' });
      job.next = nextRun(job, now)?.toISOString() || null;
    } else {
      job.claimed = job.next; await save(storageKey, jobs);          // claim BEFORE running
      let out;
      try { out = await run(job.goal); } catch (e) { out = { succeeded: false, summary: 'Failed to run: ' + String(e?.message || e) }; }
      Object.assign(rec, { result: out.awaiting ? 'needs-you' : out.succeeded ? 'done' : 'failed', summary: String(out.summary || '').slice(0, 400) });
      job.runs++; job.lastRunAt = now.toISOString();
      if (job.kind === 'once') { job.status = rec.result === 'done' ? 'done' : rec.result; job.next = null; }
      else { job.next = nextRun(job, now)?.toISOString() || null; }
    }
    job.history = [rec, ...(job.history || [])].slice(0, MAX_HISTORY);
    fired.push({ job, rec }); dirty = true;
  }
  if (dirty) await save(storageKey, jobs);
  for (const f of fired) await notify(f.job, f.rec).catch(() => {});
  return fired;
}

let timer = null;
/** Start the backend tick. `storageKeys()` lists whose jobs to run; `run(storageKey, goal)` starts a mission. */
export function startScheduler({ storageKeys, run, notify, log = console.log }) {
  if (timer) return;
  let busy = false;
  const go = async () => {
    if (busy) return; busy = true;
    try { for (const k of await storageKeys()) await tick(k, (goal) => run(k, goal), new Date(), notify); }
    catch (e) { log('[scheduler]', e?.message || e); } finally { busy = false; }
  };
  setTimeout(go, 4000); timer = setInterval(go, TICK_MS); timer.unref?.();
}
export const stopScheduler = () => { clearInterval(timer); timer = null; };

// Self-check: node agent/v3/scheduler.js
if (process.argv[1] && process.argv[1].endsWith('scheduler.js')) {
  const assert = (await import('node:assert')).default;
  const at = (s) => new Date(s);
  // next occurrences
  assert.equal(localHM(nextRun({ kind: 'daily', time: '07:30' }, at('2026-11-12T09:00:00'))), '07:30');
  assert.equal(nextRun({ kind: 'daily', time: '07:30' }, at('2026-11-12T09:00:00')).getDate(), 13);        // already past today -> tomorrow
  assert.equal(nextRun({ kind: 'daily', time: '23:00' }, at('2026-11-12T09:00:00')).getDate(), 12);        // later today
  const mon = nextRun({ kind: 'weekly', time: '08:00', days: ['mon'] }, at('2026-11-12T09:00:00'));         // Thu -> Mon
  assert.equal(DAYS[mon.getDay()], 'mon'); assert.equal(mon.getDate(), 16);
  assert.equal(nextRun({ kind: 'once', at: '2020-01-01T00:00:00Z' }), null);
  assert.equal(nextRun({ kind: 'interval', everyMinutes: 30, lastRunAt: '2026-11-12T09:00:00' }, at('2026-11-12T09:10:00')).getMinutes(), 30);
  assert.throws(() => validate({ goal: '', kind: 'once' }), /goal/);
  assert.throws(() => validate({ goal: 'x', kind: 'interval', everyMinutes: 1 }), /interval/);
  assert.throws(() => validate({ goal: 'x', kind: 'once', at: '2001-01-01' }), /passed/);
  console.log('scheduler: pure checks pass');
}
