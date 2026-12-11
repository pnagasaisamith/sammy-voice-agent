// ─────────────────────────────────────────────────────────────────────────────
// brain/profile.js — PHASE 28: a ≤ 250-token profile brief, so the Thinker knows the user at the start of every task.
//
// Built from what the user switched ON: remembered facts (memory), standing rules (userRules '*'), active lessons, and habits from app
// usage (activity). Plain, deterministic text — no model call, so it costs nothing per task. Rebuilt ONLY when a source changed (facts,
// rules, lessons, the on/off switches, or the calendar day for habits); otherwise the cached copy is returned.
//
// HEAD wiring (agent/v3/mission.js belongs to Lane G, not edited here) — one line where the planner context is assembled:
//     import { profileBriefPrompt } from '../../brain/profile.js';   ...   ctx += profileBriefPrompt({ storageKey });
// ─────────────────────────────────────────────────────────────────────────────

import { isOn, personalSources, fileVersion, DAY } from './personal.js';
import { listFacts } from './curator.js';
import { listLessons } from './lessons.js';
import { dailyTotals } from './activity.js';
import { readLines } from './personal.js';
import { estimateTokens } from '../agent/v3/skills.js';

export const BRIEF_MAX_TOKENS = 250;
let cache = { sig: null, brief: null };

function habits(now) {
  if (!isOn('activity')) return [];
  const rows = readLines('activity.jsonl').filter((r) => r.t >= now - 14 * DAY); if (rows.length < 40) return [];
  const days = Object.values(dailyTotals(rows, { now })); const sum = (k) => { const o = {}; for (const d of days) for (const [n, ms] of Object.entries(d[k])) o[n] = (o[n] || 0) + ms; return o; };
  const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);
  const total = days.reduce((a, d) => a + d.totalMs, 0), late = days.reduce((a, d) => a + d.lateNightMs, 0);
  const out = []; const apps = top(sum('byApp'), 3), sites = top(sum('bySite'), 3);
  if (apps.length) out.push(`Mostly uses ${apps.join(', ')}.`);
  if (sites.length) out.push(`Frequent sites: ${sites.join(', ')}.`);
  if (total > 0 && late / total > 0.25) out.push('Often on the computer late at night.');
  return out;
}

/** The sources a brief depends on. Same signature → same brief, no rebuild. */
export function briefSignature(storageKey = 'local', now = Date.now()) {
  const s = personalSources(); const dayKey = new Date(now).toISOString().slice(0, 10);
  let rulesV = '0'; try { rulesV = String(listRulesSafe(storageKey).map((r) => r.id + r.at).join(',')); } catch { /* none */ }
  return [dayKey, ['activity', 'history', 'memory', 'lessons'].map((k) => (s[k].enabled ? 1 : 0)).join(''), fileVersion('facts.json'), fileVersion('lessons.json'), rulesV].join('|');
}
let _listRules = null;
function listRulesSafe(k) { return _listRules ? _listRules(k) : []; }
async function ensureRules() { if (!_listRules) { try { _listRules = (await import('../agent/v3/userRules.js')).listRules; } catch { _listRules = () => []; } } }

/** Build the brief (cached). `facts/rules/lessons/habitLines` are injectable for tests. */
export async function profileBrief({ storageKey = 'local', now = Date.now(), force = false, inputs } = {}) {
  await ensureRules();
  const sig = inputs ? null : briefSignature(storageKey, now);
  if (!force && sig && cache.sig === sig) return { ...cache.brief, cached: true };
  const facts = inputs?.facts ?? listFacts({ now }), rules = inputs?.rules ?? listRulesSafe(storageKey).filter((r) => r.when === '*'), lessons = inputs?.lessons ?? listLessons({ status: 'active' }), hab = inputs?.habits ?? habits(now);
  const byKind = (k) => facts.filter((f) => f.kind === k).map((f) => f.value);
  const sentences = [];                                               // in priority order: the LAST ones are dropped first when over the cap
  const who = [byKind('name')[0] ? `The user is ${byKind('name')[0]}` : 'The user', (byKind('course')[0] && `studies ${byKind('course')[0]}`) || (byKind('occupation')[0] && `works as ${byKind('occupation')[0]}`), byKind('college')[0] && `at ${byKind('college')[0]}`, byKind('city')[0] && `in ${byKind('city')[0]}`].filter(Boolean);
  if (who.length === 1 && !byKind('name')[0]) who.length = 0;
  if (who.length) sentences.push(who.join(' ').replace(/ ([,.])/g, '$1') + '.');
  if (rules.length) sentences.push('Standing preferences: ' + rules.slice(0, 4).map((r) => r.means.replace(/\.$/, '')).join('; ') + '.');
  if (byKind('language').length) sentences.push(`Languages: ${byKind('language').slice(0, 3).join(', ')}.`);
  if (byKind('favourite').length) sentences.push(`Likes: ${byKind('favourite').slice(0, 5).join(', ')}.`);
  const commit = facts.filter((f) => f.kind === 'commitment').slice(0, 2).map((f) => f.value); if (commit.length) sentences.push(`Coming up: ${commit.join('; ')}.`);
  if (byKind('project').length) sentences.push(`Projects: ${byKind('project').slice(0, 3).join(', ')}.`);
  const prefs = [...byKind('preference'), ...byKind('routine')].slice(0, 3); if (prefs.length) sentences.push(`Habits and preferences: ${prefs.join('; ')}.`);
  if (hab.length) sentences.push(hab.join(' '));
  if (lessons.length) sentences.push('Learned: ' + lessons.slice(0, 2).map((l) => l.right.replace(/\.$/, '')).join('; ') + '.');
  const people = byKind('person').slice(0, 3); if (people.length) sentences.push(`People: ${people.join(', ')}.`);
  let text = ''; const kept = [];
  for (const s of sentences) { const next = text ? text + ' ' + s : s; if (estimateTokens(next) > BRIEF_MAX_TOKENS) continue; text = next; kept.push(s); }
  const brief = { text, tokens: estimateTokens(text), sources: { memory: isOn('memory') && facts.length > 0, rules: rules.length > 0, lessons: lessons.length > 0, activity: hab.length > 0 }, cached: false };
  if (sig) cache = { sig, brief };
  return brief;
}
/** What to append to the planner context. Empty string when there is nothing to say. */
export async function profileBriefPrompt(opts) { const b = await profileBrief(opts); return b.text ? `\n\nABOUT THE USER (a short profile built from what they let you know; use it to pick sensible defaults, never recite it):\n${b.text}` : ''; }
export const resetProfileCache = () => { cache = { sig: null, brief: null }; };
