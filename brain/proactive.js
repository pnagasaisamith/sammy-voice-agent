// ─────────────────────────────────────────────────────────────────────────────
// brain/proactive.js — PHASE 31: proactive and self-improving. Everything here only SUGGESTS; nothing runs, sends or deletes by itself.
//
//  1. nextStepChip(): after a finished mission, at most ONE chip ("Open it?", "Deploy it?", "Like the next one too?"). A chip is text the
//     user may tap; tapping it sends `chip.prompt` as an ordinary message, so every normal confirmation still applies. Chips the user keeps
//     dismissing stop appearing.
//  2. Weekly self-review (local, no model call): tally last 7 days vs the 7 before by outcome and CAUSE, write DRAFT playbooks (skills/learned/,
//     unused until kept) for failures that repeat on the same site, and build a "Sammy learned N things this week" card the user keeps/deletes.
//
// State (proactive-state.json in the brain folder) holds only counters, ids and timestamps — never goal text or lesson text.
// ─────────────────────────────────────────────────────────────────────────────

import { readJson, writeJson, clip, DAY } from './personal.js';
import { listLessons, approveLesson, deleteLesson, siteOf, normaliseStatus } from './lessons.js';
import { redactSecrets, writeLearnedDraft, listDrafts, keepDraft, deleteDraft } from '../agent/v3/skills.js';

const SFILE = 'proactive-state.json';
export const WEEK = 7 * DAY;
export const REPEAT_MIN = 3;           // a failure cause on one site must happen this many times in a week to earn a draft
export const MAX_CARD_ITEMS = 6;
export const SUPPRESS_AFTER = 2;       // dismissals in a row (with no accept) that silence one kind of chip

const load = () => { const j = readJson(SFILE, {}); return { lastReviewAt: j.lastReviewAt || 0, chips: j.chips || {}, decided: j.decided || [], drafts: j.drafts || [] }; };
const save = (s) => writeJson(SFILE, { ...s, decided: s.decided.slice(-200), drafts: s.drafts.slice(-60) });

// ── 1. next-step chip ───────────────────────────────────────────────────────
const URL_RE = /\bhttps?:\/\/[^\s)>"']+/i;
const PATH_RE = /\b[A-Za-z]:\\(?:[^\\/:*?"<>|\r\n]+\\)*[^\\/:*?"<>|\r\n\s]+\.[A-Za-z0-9]{1,6}\b/;
const BUILD_GOAL = /\b(build|make|create|design|generate)\b[^.]{0,40}\b(website|web ?site|web ?page|landing page|portfolio|web app|site)\b/i;
const DEPLOY_WORD = /\b(deploy|deployed|publish|vercel|netlify|go live|live url)\b/i;
const LIVE_HOST = /\.(vercel\.app|netlify\.app|github\.io|pages\.dev|onrender\.com)\b/i;

const used = (steps, re) => (steps || []).some((s) => s && s.status !== 'failed' && re.test(String(s.tool || s.id || '')));

/** Pure. Which chip (if any) fits a FINISHED mission? Never more than one; none for anything but a success. */
export function pickChip({ goal = '', status, succeeded, summary = '', steps = [], url = '' } = {}) {
  if (normaliseStatus({ status, succeeded }) !== 'success') return null;
  const g = String(goal), sum = redactSecrets(String(summary));
  const link = sum.match(URL_RE)?.[0]?.replace(/[.,;]+$/, '') || null;
  const file = sum.match(PATH_RE)?.[0] || null;
  const goalOpens = /^\s*(please\s+)?(open|show|launch|start)\b/i.test(g);

  // Built a site but nothing public yet → deploy is the obvious next step.
  if (BUILD_GOAL.test(g) && !DEPLOY_WORD.test(g) && !(link && LIVE_HOST.test(link))) return { kind: 'deploy', label: 'Deploy it?', prompt: 'deploy the site we just built', why: 'you just built a site that is only on this PC' };
  if (link && !goalOpens && !/^https?:\/\/(localhost|127\.)/i.test(link) && url.replace(/\/$/, '') !== link.replace(/\/$/, '')) return { kind: 'open', label: 'Open it?', prompt: `open ${link}`, target: link, why: 'the task produced a link' };
  if (file && !goalOpens) return { kind: 'open', label: 'Open it?', prompt: `open ${file}`, target: file, why: 'the task produced a file' };
  // Feed work: one like → offer the next; a watch run → offer more.
  if (used(steps, /^media_like$/) && !used(steps, /^media_watch_feed$/)) return { kind: 'like-next', label: 'Like the next one too?', prompt: 'go to the next one and like it', why: 'you liked one item' };
  if (used(steps, /^media_watch_feed$/)) return { kind: 'more-feed', label: 'Watch a few more?', prompt: 'watch 5 more and keep going the same way', why: 'a feed run finished' };
  return null;
}

/** pickChip + the user's history: a kind they dismissed twice in a row (never accepted since) stays quiet. Records that it was shown. */
export function nextStepChip(mission, { record = true } = {}) {
  const c = pickChip(mission); if (!c) return null;
  const st = load(); const h = (st.chips[c.kind] ||= { shown: 0, accepted: 0, dismissed: 0, streak: 0 });
  if (h.streak >= SUPPRESS_AFTER) return null;
  if (record) { h.shown++; save(st); }
  return { ...c, id: `${c.kind}-${Date.now().toString(36)}`, autoRun: false };
}
/** The user tapped or dismissed a chip. Accepting only RETURNS the text to send as a normal message; this module runs nothing. */
export function chipFeedback(kind, action) {
  const st = load(); const h = (st.chips[String(kind)] ||= { shown: 0, accepted: 0, dismissed: 0, streak: 0 });
  if (action === 'accept') { h.accepted++; h.streak = 0; } else if (action === 'dismiss') { h.dismissed++; h.streak++; } else return { ok: false, error: 'action must be accept or dismiss' };
  save(st); return { ok: true, kind, ...h, silenced: h.streak >= SUPPRESS_AFTER };
}

// ── 2a. failure causes and the weekly tally (pure) ──────────────────────────
const CAUSES = [
  ['rate_limit', /rate.?limit|\b429\b|quota|too many requests|no (?:model|provider)s? (?:available|reachable)|all (?:models|providers)/i],
  ['login_needed', /log ?in|sign ?in|captcha|verify it'?s you|\botp\b|2fa|two[- ]factor|authenticat/i],
  ['browser_unavailable', /econnrefused|:9222|browser (?:is )?(?:not|isn'?t) (?:running|open|connected)|no (?:browser )?tab|cdp|could not (?:reach|connect)/i],
  ['element_not_found', /not found|no such|could ?n[o']?t find|cannot find|can'?t find|no (?:matching )?(?:element|button|control|result)|selector|not visible/i],
  ['timeout', /time[sd]? ?out|took too long|stalled|no progress|did not (?:finish|respond)/i],
  ['wrong_result', /not verified|unverified|did not (?:work|change)|nothing changed|still (?:shows|on)/i],
];
export const CAUSE_ADVICE = {
  rate_limit: 'The free model quota ran out. Do fewer model calls, prefer direct tools, and say so plainly instead of retrying in a loop.',
  login_needed: 'The site asked for a sign-in or a check. Stop and ask the user to sign in themselves; never guess or type credentials.',
  browser_unavailable: 'The browser was not reachable. Check the browser is running (status tool) before using page tools; open it first if allowed.',
  element_not_found: 'The control was not found. Re-read the page controls before clicking and never repeat the same target twice; try the accessible name instead.',
  timeout: 'The task stalled. Split it into smaller verified steps and re-check the page state after each one.',
  wrong_result: 'The step ran but the result did not change. Verify after each action and try a different approach rather than repeating it.',
};
export function classifyCause(task) {
  const text = `${task?.summary || ''} ${task?.error || ''}`;
  for (const [id, re] of CAUSES) if (re.test(text)) return id;
  return 'other';
}
const hostOfTask = (t) => siteOf(t.tabUrl || t.url || '') || null;

/**
 * taskLog rows → this week vs the week before. Cancelled / interrupted / needs_you are not failures of Sammy and are counted apart.
 * @returns {{thisWeek, lastWeek, trend, failures:[{cause, site, count, taskIds, examples}]}}
 */
export function tallyWeek(tasks = [], { now = Date.now() } = {}) {
  const row = (from, to) => ({ from, to, done: 0, failed: 0, other: 0 });
  const cur = row(now - WEEK, now), prev = row(now - 2 * WEEK, now - WEEK);
  const groups = new Map();
  for (const t of tasks) {
    const at = t.endedAt || t.startedAt || 0; const w = at >= cur.from && at <= cur.to ? cur : at >= prev.from && at < prev.to ? prev : null; if (!w) continue;
    const st = normaliseStatus(t);
    if (st === 'success') w.done++; else if (st === 'failed' && t.status !== 'needs_you') w.failed++; else { w.other++; continue; }
    if (w === cur && st === 'failed' && t.status !== 'needs_you') {
      const cause = classifyCause(t), site = hostOfTask(t), k = `${cause}|${site || ''}`;
      const g = groups.get(k) || { cause, site, count: 0, taskIds: [], examples: [] };
      if (!g.taskIds.includes(t.id)) { g.count++; g.taskIds.push(t.id); if (g.examples.length < 3) g.examples.push(clip(redactSecrets(t.goal), 80)); }
      groups.set(k, g);
    }
  }
  const rate = (r) => (r.done + r.failed ? Math.round((r.done / (r.done + r.failed)) * 100) : null);
  const thisWeek = { ...cur, rate: rate(cur) }, lastWeek = { ...prev, rate: rate(prev) };
  const trend = thisWeek.rate == null || lastWeek.rate == null ? 'not enough data' : thisWeek.rate > lastWeek.rate ? 'better' : thisWeek.rate < lastWeek.rate ? 'worse' : 'same';
  return { thisWeek, lastWeek, trend, failures: [...groups.values()].sort((a, b) => b.count - a.count) };
}

// ── 2b. draft playbooks for repeat failures (pure builder + writer) ─────────
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'general';
/** A repeat failure (same cause, same site, ≥3 distinct tasks this week) → a draft playbook; anything else → null. */
export function draftForFailure(f, { minRepeat = REPEAT_MIN } = {}) {
  if (!f || f.cause === 'other' || !CAUSE_ADVICE[f.cause] || f.count < minRepeat) return null;
  const brand = f.site ? f.site.split('.').slice(-2, -1)[0] || f.site : 'general';
  const trap = `${CAUSE_ADVICE[f.cause]} (This failed ${f.count} times in one week${f.site ? ' on ' + f.site : ''}, e.g. ${f.examples.map((e) => `"${e}"`).join(', ')}.)`;
  return {
    name: `${slug(brand)}-${f.cause.replace(/_/g, '-')}-fix`, sites: f.site ? [f.site] : [], apps: [], status: 'draft', reason: 'repeat-failure',
    triggers: [...new Set(f.cause.split('_').concat(f.examples.join(' ').toLowerCase().match(/[a-z]{4,}/g) || []))].slice(0, 8),
    body: `How it works: a draft written by Sammy's weekly self-review from repeated failures.\nTraps: ${redactSecrets(trap)}`,
  };
}

// ── 2c. the weekly review ───────────────────────────────────────────────────
export const reviewDue = (now = Date.now()) => now - load().lastReviewAt >= WEEK;

/** Run the review: tally, write drafts for repeat failures, remember when. Only writes DRAFTS. Pass `force` to run before a week is up. */
export function runWeeklyReview({ tasks = [], now = Date.now(), force = false, learnedDir } = {}) {
  const st = load();
  if (!force && now - st.lastReviewAt < WEEK) return { ran: false, reason: `last review was ${Math.floor((now - st.lastReviewAt) / DAY)} day(s) ago`, ...reviewCard({ now, learnedDir }) };
  const tally = tallyWeek(tasks, { now });
  const written = [];
  for (const f of tally.failures) {
    const d = draftForFailure(f); if (!d) continue;
    if (st.decided.includes(`playbook:${d.name}`)) continue;                 // the user already kept or deleted this one: do not nag
    const w = writeLearnedDraft(d, learnedDir ? { learnedDir } : undefined);
    if (w.ok) { written.push(d.name); if (!st.drafts.includes(d.name)) st.drafts.push(d.name); }
  }
  st.lastReviewAt = now; save(st);
  return { ran: true, tally, draftsWritten: written, ...reviewCard({ now, learnedDir }) };
}

/** The "Sammy learned N things this week" card, built from live data each time (no personal text is stored for it). */
export function reviewCard({ now = Date.now(), learnedDir } = {}) {
  const st = load(); const items = [];
  const since = now - WEEK;
  for (const l of listLessons()) {
    if (st.decided.includes(`lesson:${l.id}`) || !l.right || (l.updatedAt || l.at || 0) < since) continue;
    items.push({ kind: 'lesson', id: l.id, key: `lesson:${l.id}`, text: `When ${l.situation}${l.site ? ' (' + l.site + ')' : ''}: ${clip(l.right, 140)}`, status: l.status, evidence: l.evidence?.length || 0, actions: ['keep', 'delete'] });
  }
  const drafts = listDrafts(learnedDir ? { learnedDir } : undefined);
  for (const n of st.drafts) {
    const d = drafts.find((x) => x.name === n); if (!d || d.status !== 'draft' || st.decided.includes(`playbook:${n}`)) continue;
    items.push({ kind: 'playbook', id: n, key: `playbook:${n}`, text: `Playbook draft ${n}: ${clip(d.body.split('Traps:')[1] || d.body, 170)}`, status: 'draft', actions: ['keep', 'delete'] });
  }
  const shown = items.slice(0, MAX_CARD_ITEMS);
  return { card: { title: shown.length ? `Sammy learned ${shown.length} thing${shown.length === 1 ? '' : 's'} this week` : 'Nothing new learned this week', count: shown.length, items: shown, more: items.length - shown.length, lastReviewAt: st.lastReviewAt ? new Date(st.lastReviewAt).toISOString() : null } };
}

/** The user's decision on one card item. keep = approve the lesson / keep the playbook; delete = remove it. Remembered so it is not offered again. */
export function decideItem({ kind, id, action, learnedDir } = {}) {
  if (!['keep', 'delete'].includes(action)) return { ok: false, error: 'action must be keep or delete' };
  let r;
  if (kind === 'lesson') r = action === 'keep' ? approveLesson(id) : deleteLesson(id);
  else if (kind === 'playbook') { const o = learnedDir ? { learnedDir } : undefined; r = action === 'keep' ? keepDraft(id, o) : deleteDraft(id, o); if (!r.ok && r.reason) r.error = r.reason; }
  else return { ok: false, error: 'kind must be lesson or playbook' };
  if (r.ok) { const st = load(); st.decided.push(`${kind}:${id}`); st.drafts = st.drafts.filter((n) => n !== id); save(st); }
  return { ok: r.ok === true, kind, id, action, ...(r.ok ? {} : { error: r.error || 'failed' }) };
}
