// ─────────────────────────────────────────────────────────────────────────────
// brain/brief.js — PHASE 32, THE DAILY BRIEF AND GENTLE NUDGES.
//
// A short, plain summary built ONLY from local data Sammy already has: reminders/alarms, open tasks, yesterday's screen time vs the user's
// goal (needs the "activity" source ON), Downloads that could be tidied (read-only look), and what Sammy learned (lessons + facts, only
// when those sources are ON). No model call, no network: ₹0 and deterministic. A section whose source is off says so instead of faking data.
//
// Everything is OFF by default: the scheduled morning brief (`enabled`) and the nudges (`nudges.enabled`) are separate switches. Showing a
// brief on demand (dashboard / "give me my brief") always works. Nudges are gentle: at most `maxPerDay` (default 2) per day, one per kind
// per day, never inside quiet hours (default 22:00–07:00), and each kind can be muted on its own.
// State lives in the brain folder (brief.json, brief-last.json, brief-state.json): this PC only.
// ─────────────────────────────────────────────────────────────────────────────

import fs from 'fs';
import os from 'os';
import path from 'path';
import { readJson, writeJson, personalSources, DAY } from './personal.js';
import { activitySummary, fmtDur } from './activity.js';
import { listLessons } from './lessons.js';
import { listFacts } from './curator.js';

const CFG = 'brief.json', LAST = 'brief-last.json', STATE = 'brief-state.json';

export const NUDGE_KINDS = {
  screen: 'yesterday\'s or today\'s screen time went past your goal',
  late: 'late-night screen use',
  downloads: 'a big pile in Downloads',
  tasks: 'an overdue task',
};
export const DEFAULTS = {
  enabled: false, time: '08:00', screenGoalMin: 240, downloadsDir: null,
  nudges: { enabled: false, maxPerDay: 2, quietFrom: '22:00', quietTo: '07:00', muted: [] },
};

const hhmm = (s, d) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '')); if (!m) return d; const h = +m[1], n = +m[2]; return h < 24 && n < 60 ? `${String(h).padStart(2, '0')}:${m[2]}` : d; };
const minsOf = (s) => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
const dayKey = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

// ── Settings ────────────────────────────────────────────────────────────────
export function briefConfig() {
  const j = readJson(CFG, {}) || {}; const n = j.nudges || {};
  return {
    enabled: j.enabled === true, time: hhmm(j.time, DEFAULTS.time),
    screenGoalMin: Math.min(1440, Math.max(10, Number(j.screenGoalMin) || DEFAULTS.screenGoalMin)),
    downloadsDir: typeof j.downloadsDir === 'string' && j.downloadsDir ? j.downloadsDir : null,
    nudges: {
      enabled: n.enabled === true, maxPerDay: Math.min(5, Math.max(1, Number(n.maxPerDay) || DEFAULTS.nudges.maxPerDay)),
      quietFrom: hhmm(n.quietFrom, DEFAULTS.nudges.quietFrom), quietTo: hhmm(n.quietTo, DEFAULTS.nudges.quietTo),
      muted: Array.isArray(n.muted) ? n.muted.filter((k) => NUDGE_KINDS[k]) : [],
    },
  };
}
/** Merge a partial update (validated) into the stored settings. */
export function setBriefConfig(patch = {}) {
  const cur = briefConfig(); const p = patch || {}; const pn = p.nudges || {};
  const next = {
    ...cur,
    ...(typeof p.enabled === 'boolean' ? { enabled: p.enabled } : {}),
    ...(p.time !== undefined ? { time: hhmm(p.time, cur.time) } : {}),
    ...(p.screenGoalMin !== undefined ? { screenGoalMin: Math.min(1440, Math.max(10, Number(p.screenGoalMin) || cur.screenGoalMin)) } : {}),
    nudges: {
      ...cur.nudges,
      ...(typeof pn.enabled === 'boolean' ? { enabled: pn.enabled } : {}),
      ...(pn.maxPerDay !== undefined ? { maxPerDay: Math.min(5, Math.max(1, Number(pn.maxPerDay) || cur.nudges.maxPerDay)) } : {}),
      ...(pn.quietFrom !== undefined ? { quietFrom: hhmm(pn.quietFrom, cur.nudges.quietFrom) } : {}),
      ...(pn.quietTo !== undefined ? { quietTo: hhmm(pn.quietTo, cur.nudges.quietTo) } : {}),
      ...(Array.isArray(pn.muted) ? { muted: pn.muted.filter((k) => NUDGE_KINDS[k]) } : {}),
    },
  };
  writeJson(CFG, next);
  return briefConfig();
}

// ── Downloads: a read-only look (names, sizes, ages — never contents, never moves anything) ──
const INSTALLER = /\.(exe|msi|msix|iso|dmg|apk)$/i;
export function scanDownloads(dir, { now = Date.now(), maxFiles = 3000 } = {}) {
  const d = dir || path.join(os.homedir(), 'Downloads');
  let names; try { names = fs.readdirSync(d); } catch { return { ok: false, dir: d, error: 'Downloads folder not found' }; }
  let files = 0, bytes = 0, oldInstallers = 0, oldBytes = 0, older30 = 0, scanned = 0; const biggest = [];
  for (const n of names) {
    if (scanned++ >= maxFiles) break;
    if (/\.(crdownload|part|tmp)$/i.test(n)) continue;                   // still downloading
    let st; try { st = fs.statSync(path.join(d, n)); } catch { continue; }
    if (!st.isFile()) continue;
    files++; bytes += st.size; const age = (now - st.mtimeMs) / DAY;
    if (age > 30) older30++;
    if (INSTALLER.test(n) && age > 30) { oldInstallers++; oldBytes += st.size; }
    biggest.push({ name: n, mb: Math.round(st.size / 1048576) });
  }
  biggest.sort((a, b) => b.mb - a.mb);
  return { ok: true, dir: d, files, mb: Math.round(bytes / 1048576), older30, oldInstallers, oldInstallersMb: Math.round(oldBytes / 1048576), biggest: biggest.slice(0, 3) };
}

// ── Building the brief ──────────────────────────────────────────────────────
const fmtWhen = (ms, now) => {
  const d = new Date(ms), t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const diff = Math.round((new Date(dayKey(ms)).getTime() - new Date(dayKey(now)).getTime()) / DAY);
  return diff === 0 ? `today ${t}` : diff === 1 ? `tomorrow ${t}` : `${d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })} ${t}`;
};

/**
 * Collect the brief. All inputs are injectable for tests: `alarms` [{at,label,dismissed}], `tasks` [{name,deadline,status}],
 * `activity` (an activitySummary-shaped object for yesterday, or {ok:false,error}), `downloads` (scanDownloads result), `lessons`, `facts`.
 */
export function composeBrief({ now = Date.now(), cfg = briefConfig(), alarms = [], tasks = [], activity, today, downloads, lessons, facts } = {}) {
  const sections = []; const goalMs = cfg.screenGoalMin * 60_000;

  // 1) Reminders & schedule: what is due in the next 24 h, plus anything overdue.
  const live = alarms.filter((a) => a && !a.dismissed && a.at).map((a) => ({ ...a, t: new Date(a.snoozeUntil || a.at).getTime() })).filter((a) => Number.isFinite(a.t));
  const overdue = live.filter((a) => a.t < now && now - a.t < 6 * 3600_000), upcoming = live.filter((a) => a.t >= now && a.t < now + DAY).sort((a, b) => a.t - b.t);
  sections.push({
    id: 'reminders', title: 'Reminders and schedule',
    items: [...overdue.map((a) => `Overdue: ${a.label || 'reminder'} (was ${fmtWhen(a.t, now)})`), ...upcoming.slice(0, 6).map((a) => `${a.label || 'Reminder'} — ${fmtWhen(a.t, now)}`)],
    empty: 'Nothing due in the next 24 hours.',
  });

  // 2) Screen time yesterday vs the goal.
  if (activity?.ok) {
    const over = activity.totalMs > goalMs; const items = [];
    if (activity.totalMs > 0) {
      items.push(`${activity.total} on the computer yesterday (goal ${fmtDur(goalMs)}) — ${over ? `${fmtDur(activity.totalMs - goalMs)} over` : 'within your goal'}`);
      if (activity.topApps?.length) items.push('Most time: ' + activity.topApps.slice(0, 3).map((x) => `${x.name} ${fmtDur(x.ms)}`).join(', '));
      if (activity.lateNightMs >= 30 * 60_000) items.push(`${activity.lateNight} of it was late at night`);
      if (activity.previous && Math.abs(activity.previous.deltaMs) >= 5 * 60_000) items.push(`${activity.previous.delta} compared with the day before`);
    }
    sections.push({ id: 'screen', title: 'Screen time', items, empty: activity.note || 'Nothing recorded yesterday.', ...(activity.coverage ? { note: activity.coverage } : {}), over });
  } else sections.push({ id: 'screen', title: 'Screen time', items: [], off: true, empty: activity?.error || 'App usage is off — switch it on in Settings → What Sammy can know and tomorrow\'s brief will have this.' });

  // 3) Downloads to tidy.
  if (downloads?.ok) {
    const items = [];
    if (downloads.oldInstallers) items.push(`${downloads.oldInstallers} old installer(s) (${downloads.oldInstallersMb} MB) older than 30 days`);
    if (downloads.older30 >= 10) items.push(`${downloads.older30} files untouched for over 30 days (${downloads.files} files, ${downloads.mb} MB in total)`);
    if (downloads.biggest?.length && items.length) items.push('Biggest: ' + downloads.biggest.map((b) => `${b.name} (${b.mb} MB)`).join(', '));
    sections.push({ id: 'downloads', title: 'Downloads to tidy', items, empty: `Downloads looks tidy (${downloads.files} files).`, hint: items.length ? 'Say "organise my Downloads" and I will show you the plan before moving anything.' : undefined });
  } else sections.push({ id: 'downloads', title: 'Downloads to tidy', items: [], empty: downloads?.error || 'Could not look at Downloads.' });

  // 4) Unfinished tasks.
  const open = tasks.filter((t) => t && t.status === 'open');
  const dl = (t) => (t.deadline ? new Date(t.deadline).getTime() : NaN);
  open.sort((a, b) => (Number.isFinite(dl(a)) ? dl(a) : Infinity) - (Number.isFinite(dl(b)) ? dl(b) : Infinity));
  const lateTasks = open.filter((t) => Number.isFinite(dl(t)) && dl(t) < now);
  sections.push({
    id: 'tasks', title: 'Unfinished tasks',
    items: open.slice(0, 6).map((t) => `${t.name}${Number.isFinite(dl(t)) ? ` — ${dl(t) < now ? 'was due' : 'due'} ${fmtWhen(dl(t), now)}` : ''}`),
    empty: 'No open tasks.', lateCount: lateTasks.length,
  });

  // 5) What Sammy learned (only from sources the user switched on).
  const learned = [];
  for (const l of (lessons || []).filter((x) => x.status === 'active').slice(0, 3)) learned.push(`Lesson: ${l.right || l.situation}`);
  for (const f of (facts || []).filter((x) => x.at && now - x.at < 7 * DAY).slice(0, 3)) learned.push(`Remembered: ${f.value}`);
  const src = personalSources();
  sections.push({ id: 'learned', title: 'What Sammy learned', items: learned, empty: (src.memory.enabled || src.lessons.enabled) ? 'Nothing new this week.' : 'Memory and lessons are off, so nothing is being learned.', off: !src.memory.enabled && !src.lessons.enabled });

  // A spoken-length summary of just the things that need attention.
  const bits = [];
  const rem = overdue.length + upcoming.length; if (rem) bits.push(`${rem} reminder${rem > 1 ? 's' : ''}`);
  if (open.length) bits.push(`${open.length} open task${open.length > 1 ? 's' : ''}${lateTasks.length ? ` (${lateTasks.length} overdue)` : ''}`);
  const sc = sections.find((s) => s.id === 'screen'); if (sc?.items.length) bits.push(`${activity.total} of screen time yesterday${sc.over ? ' (over your goal)' : ''}`);
  const dsec = sections.find((s) => s.id === 'downloads'); if (dsec?.items.length) bits.push('Downloads could use a tidy');
  const h = new Date(now).getHours(); const greet = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  const summary = bits.length ? `${greet}. ${bits.join('; ')}.` : `${greet}. Nothing needs your attention right now.`;
  return { ok: true, generatedAt: new Date(now).toISOString(), day: dayKey(now), summary, sections };
}

/** Gather the real local data and compose. `deps` lets tests or the server substitute sources. */
export async function generateBrief({ storageKey = 'local', now = Date.now(), cfg = briefConfig(), deps = {}, save = true, markScheduled = false } = {}) {
  const safe = async (fn, d) => { try { return await fn(); } catch { return d; } };
  const alarms = await safe(() => (deps.alarms ? deps.alarms(storageKey) : []), []);
  const tasks = await safe(() => (deps.tasks ? deps.tasks(storageKey) : []), []);
  const activity = deps.activity ? await safe(() => deps.activity(), { ok: false, error: 'screen time unavailable' }) : activitySummary({ range: 'yesterday', now });
  const downloads = deps.downloads ? await safe(() => deps.downloads(), { ok: false }) : scanDownloads(cfg.downloadsDir, { now });
  const lessons = deps.lessons ? deps.lessons() : listLessons();
  const facts = deps.facts ? deps.facts() : listFacts({ now });
  const brief = composeBrief({ now, cfg, alarms, tasks, activity, downloads, lessons, facts });
  if (save) { try { writeJson(LAST, brief); } catch { /* showing it matters more than caching it */ } }
  if (markScheduled) { try { writeJson(STATE, { ...briefState(), lastBriefDay: brief.day }); } catch { /* retried next tick */ } }
  return brief;
}
export const lastBrief = () => readJson(LAST, null);

// ── Nudges ──────────────────────────────────────────────────────────────────
export const briefState = () => { const s = readJson(STATE, {}) || {}; return { lastBriefDay: s.lastBriefDay || null, nudgeDay: s.nudgeDay || null, firedToday: Array.isArray(s.firedToday) ? s.firedToday : [], history: Array.isArray(s.history) ? s.history.slice(-20) : [] }; };
export const inQuietHours = (cfg, now = Date.now()) => {
  const d = new Date(now), m = d.getHours() * 60 + d.getMinutes(), a = minsOf(cfg.nudges.quietFrom), b = minsOf(cfg.nudges.quietTo);
  return a === b ? false : a < b ? (m >= a && m < b) : (m >= a || m < b);
};

/**
 * Which nudges would be worth saying right now? Pure. Each is { kind, text }. Wording is a soft offer, never a command.
 * `brief` is a composed brief; `todayMs` is today's screen time so far (optional).
 */
export function candidateNudges({ brief, cfg = briefConfig(), todayMs = null, now = Date.now() } = {}) {
  const out = []; if (!brief) return out; const goalMs = cfg.screenGoalMin * 60_000;
  const sc = brief.sections.find((s) => s.id === 'screen');
  if (todayMs != null && todayMs > goalMs) out.push({ kind: 'screen', text: `You have been on the computer ${fmtDur(todayMs)} today, past your ${fmtDur(goalMs)} goal. A short break might feel good — I can set a reminder if you like.` });
  else if (sc?.over) out.push({ kind: 'screen', text: 'Yesterday ran past your screen-time goal. No pressure — want a gentle reminder to stop earlier tonight?' });
  if (sc && sc.items.some((i) => /late at night/.test(i))) out.push({ kind: 'late', text: 'A good chunk of yesterday\'s screen time was late at night. Want me to remind you to wind down tonight?' });
  const dl = brief.sections.find((s) => s.id === 'downloads');
  if (dl?.items.length && dl.items.some((i) => /old installer|untouched/.test(i))) out.push({ kind: 'downloads', text: 'Your Downloads folder has some old files. Say "organise my Downloads" whenever you like — I will show a plan first and move nothing without your OK.' });
  const tk = brief.sections.find((s) => s.id === 'tasks');
  if (tk?.lateCount) out.push({ kind: 'tasks', text: `You have ${tk.lateCount} task${tk.lateCount > 1 ? 's' : ''} past the deadline. Want to look at ${tk.lateCount > 1 ? 'them' : 'it'} together?` });
  return out;
}

/**
 * Decide and (if allowed) deliver ONE nudge. Returns { ok, fired, reason }. Never fires when nudges are off, in quiet hours, over the
 * daily cap, for a muted kind, or for a kind already sent today. `deliver(kind, text)` does the actual notification.
 */
export async function runNudge({ brief, cfg = briefConfig(), todayMs = null, now = Date.now(), deliver, force = false } = {}) {
  if (!cfg.nudges.enabled && !force) return { ok: true, fired: null, reason: 'nudges are switched off' };
  if (!force && inQuietHours(cfg, now)) return { ok: true, fired: null, reason: 'quiet hours' };
  let st = briefState(); const today = dayKey(now);
  if (st.nudgeDay !== today) st = { ...st, nudgeDay: today, firedToday: [] };
  if (!force && st.firedToday.length >= cfg.nudges.maxPerDay) return { ok: true, fired: null, reason: `already sent ${st.firedToday.length} today (your cap)` };
  const cand = candidateNudges({ brief, cfg, todayMs, now }).find((c) => !cfg.nudges.muted.includes(c.kind) && !st.firedToday.includes(c.kind));
  if (!cand) return { ok: true, fired: null, reason: 'nothing worth mentioning' };
  const r = deliver ? await deliver(cand.kind, cand.text) : { delivered: false };
  if (r?.delivered === false) return { ok: true, fired: null, reason: r.reason || 'not delivered', candidate: cand };
  writeJson(STATE, { ...st, firedToday: [...st.firedToday, cand.kind], history: [...st.history, { at: new Date(now).toISOString(), kind: cand.kind, text: cand.text }].slice(-20) });
  return { ok: true, fired: cand };
}

/** Is it time for the scheduled brief? (enabled, past the chosen time, not yet generated today.) */
export function briefDue({ cfg = briefConfig(), now = Date.now(), st = briefState() } = {}) {
  if (!cfg.enabled) return false; const d = new Date(now);
  return st.lastBriefDay !== dayKey(now) && d.getHours() * 60 + d.getMinutes() >= minsOf(cfg.time);
}

export function briefStatus() { const cfg = briefConfig(); return { ok: true, config: cfg, state: briefState(), kinds: NUDGE_KINDS, quietNow: inQuietHours(cfg), last: lastBrief()?.generatedAt || null }; }
