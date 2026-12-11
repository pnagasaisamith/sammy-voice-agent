// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/tools/laneL.js — LANE L (personal brain, Phases 24–28) TOOLS. Same contract as every tool in toolRegistry.js, spread into the
// registry with one line there.
//
//   activity_summary        screen time by app/site for a range, vs the previous period (24)
//   browsing_search         meaning search over browser-history titles/urls (24)
//   browsing_import         read Chrome/Edge history (url, title, time only) into the local store (24)
//   recall_personal         answer "my / last week / that file" questions from the switched-on sources (25)
//   lessons_list            what Sammy learned from corrections: active and pending (26)
//   personal_facts             "What Sammy knows about you": every fact with its source sentence (27)
//   personal_remember         store a fact the user explicitly asks to be remembered (27)
//   personal_forget           delete a stored fact by words (27)
//   profile_brief           the ≤250-token profile brief (28)
//   personal_status         which personal sources are on and what each holds
//   personal_source_set     switch a source on/off (asks first; off deletes that source's data)
// ─────────────────────────────────────────────────────────────────────────────

import { EFFECT } from '../../../core/risk.js';
import { activitySummary, browsingSearch, importBrowserHistory, activityStatus, startActivityTracker, stopActivityTracker, recentSegments } from '../../../brain/activity.js';
import { recallFor } from '../../../brain/recall.js';
import { listLessons } from '../../../brain/lessons.js';
import { listFacts, curateTurn, deleteFactByText } from '../../../brain/curator.js';
import { profileBrief } from '../../../brain/profile.js';
import { personalSources, setPersonalSource, PERSONAL_SOURCES } from '../../../brain/personal.js';

const key = (ctx) => ctx?.storageKey || 'local';

export const LANE_L_TOOLS = {
  activity_summary: {
    id: 'activity_summary',
    description: 'How much time the user spent on the computer, or on one app/site ("instagram", "chrome", "youtube"), for a range (today, yesterday, this week, last week, 3d, monday), with the previous period for comparison and late-night use. Only works if app-usage tracking is switched on.',
    schema: { type: 'object', properties: { range: { type: 'string', maxLength: 30, description: 'today | yesterday | this week | last week | this month | 3d | monday…' }, app: { type: 'string', maxLength: 60, description: 'Optional app or site name to measure on its own' }, detail: { type: 'boolean', description: 'Also list what was open in order (titles), for "what was I doing"' } }, required: [] },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 20_000, retries: 0,
    handler: async (a) => { const r = activitySummary({ range: a.range || 'today', app: a.app }); if (r.ok && a.detail) r.recent = recentSegments({ range: a.range || 'today' }); return r; },
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.ok ? `${r.range}: ${r.total}${r.app ? ' on ' + r.app : ''}; vs before ${r.previous.delta}; late night ${r.lateNight}${r.coverage ? ' (' + r.coverage + ')' : ''}${r.note ? ' — ' + r.note : ''}` : (r?.error || 'failed') }),
  },

  browsing_search: {
    id: 'browsing_search',
    description: 'Find a page the user visited by what it was about ("that GPU site", "the cricket article") in their browser history, optionally since a date. Only works if browsing history is switched on.',
    schema: { type: 'object', properties: { query: { type: 'string', maxLength: 200 }, since: { type: 'string', maxLength: 30, description: '"7d", "yesterday", "last month" or a date' } }, required: ['query'] },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 40_000, retries: 0,
    handler: async (a) => browsingSearch(a.query, { since: a.since }),
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.ok ? `${r.count} page(s) by ${r.mode} search${r.count ? ': ' + r.results.slice(0, 3).map((x) => `${x.title || x.site} (${x.visited.slice(0, 10)})`).join('; ') : ''}` : (r?.error || 'failed') }),
  },

  browsing_import: {
    id: 'browsing_import',
    description: 'Copy the user\'s Chrome or Edge browsing history (page address, title and visit time only — never cookies, passwords or form data) into the local search store. Needs browsing history switched on.',
    schema: { type: 'object', properties: { browser: { type: 'string', enum: ['chrome', 'edge'] }, sinceDays: { type: 'number', description: 'How far back (default 60)' } }, required: [] },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 60_000, retries: 0,
    handler: async (a) => importBrowserHistory({ browser: a.browser || 'chrome', sinceDays: a.sinceDays || 60 }),
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.ok ? `read ${r.scanned} history rows from ${r.browser}, kept ${r.kept} recent, ${r.total} pages now searchable` : (r?.error || 'failed') }),
  },

  recall_personal: {
    id: 'recall_personal',
    description: 'Look up the user\'s OWN past or things ("the notes I was reading yesterday", "the video I watched last night", "what did I ask you on Monday", "my college") from the sources they switched on: files, history, app usage, memories, past tasks, rules. Returns at most 6 short dated snippets.',
    schema: { type: 'object', properties: { question: { type: 'string', maxLength: 300, description: 'The user\'s question in their own words' } }, required: ['question'] },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 60_000, retries: 0,
    handler: async (a, ctx) => { const r = await recallFor(a.question, { storageKey: key(ctx), force: true }); return { ok: true, usedText: r.usedText, queried: r.queried, snippets: r.snippets.map((s) => ({ source: s.source, date: s.date, text: s.text })), note: r.snippets.length ? undefined : (r.queried.length ? 'Nothing matching found in the sources that are on.' : 'No personal source is switched on (files, history, app usage, memory). Ask the user to switch one on.') }; },
    verify: async (_a, r) => ({ verified: r?.ok === true && (r.snippets?.length || 0) > 0, evidence: r?.snippets?.length ? `${r.usedText}: ${r.snippets.slice(0, 2).map((s) => `[${s.source} ${s.date}] ${s.text.slice(0, 70)}`).join(' | ')}` : (r?.note || 'nothing recalled') }),
  },

  lessons_list: {
    id: 'lessons_list',
    description: 'List what Sammy has learned from the user\'s corrections: active lessons (used automatically) and pending ones (waiting for review).',
    schema: { type: 'object', properties: { status: { type: 'string', enum: ['active', 'pending'] } }, required: [] },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 10_000, retries: 0,
    handler: async (a) => { const on = personalSources().lessons.enabled; const l = listLessons({ status: a.status }); return { ok: true, enabled: on, count: l.length, lessons: l.slice(0, 20).map((x) => ({ id: x.id, status: x.status, when: x.situation, wrong: x.wrong, right: x.right, site: x.site, confidence: x.confidence, evidence: x.evidence.length })) }; },
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.enabled ? `${r.count} lesson(s)` : 'lessons are switched off' }),
  },

  personal_facts: {
    id: 'personal_facts',
    description: 'Show everything Sammy remembers about the user ("What Sammy knows about you"), each with the sentence it came from and when.',
    schema: { type: 'object', properties: {}, required: [] },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 10_000, retries: 0,
    // Also returns what the user EXPLICITLY told Sammy to remember in the older memory store (memory_recall): that store is not behind
    // the "memory" switch, and "what do you remember about me" must never answer "nothing" while it holds facts (live regression).
    handler: async (_a, ctx) => {
      const on = personalSources().memory.enabled; const f = listFacts();
      let told = []; try { const { getLearnedFacts } = await import('../../../memory/memoryManager.js'); const t = await getLearnedFacts(key(ctx)); told = (Array.isArray(t) ? t : []).map((x) => String(x?.text || x)).filter(Boolean).slice(0, 40); } catch { told = []; }
      return { ok: true, enabled: on, count: f.length, facts: f.map((x) => ({ id: x.id, kind: x.kind, value: x.value, source: x.source, saved: new Date(x.at).toISOString().slice(0, 10), expires: x.expires ? new Date(x.expires).toISOString().slice(0, 10) : null })), toldToRemember: told };
    },
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: `${r?.toldToRemember?.length || 0} thing(s) you told Sammy to remember; ${r?.enabled ? `${r.count} learned fact(s)` : 'learned-facts memory is switched off'}` }),
  },

  personal_remember: {
    id: 'personal_remember',
    description: 'Remember something the user explicitly asked to be remembered ("remember that my exam is on 12 Dec"). Passwords, OTPs and card/ID numbers are never stored.',
    schema: { type: 'object', properties: { text: { type: 'string', maxLength: 400, description: 'What to remember, in the user\'s words' } }, required: ['text'] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 30_000, retries: 0,
    handler: async (a) => curateTurn(/remember|save this|note that/i.test(a.text) ? a.text : `remember this: ${a.text}`),
    verify: async (_a, r) => ({ verified: r?.ok === true && (r.stored?.length || 0) > 0, evidence: r?.stored?.length ? `stored: ${r.stored.map((s) => `${s.kind}=${s.value}`).join('; ')}` : `nothing stored (${r?.reason || r?.skipped?.map((s) => s.why).join('; ') || 'not worth keeping'})` }),
  },

  personal_forget: {
    id: 'personal_forget',
    description: 'Delete a remembered fact about the user, found by words ("forget my city", "forget Mangaluru").',
    schema: { type: 'object', properties: { what: { type: 'string', maxLength: 120 } }, required: ['what'] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 10_000, retries: 0,
    handler: async (a) => deleteFactByText(a.what),
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.ok ? `deleted ${r.deleted.length}: ${r.deleted.map((d) => d.value).join(', ')}` : (r?.error || 'failed') }),
  },

  profile_brief: {
    id: 'profile_brief',
    description: 'The short profile Sammy keeps of the user (≤250 tokens), built only from switched-on sources.',
    schema: { type: 'object', properties: {}, required: [] },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 10_000, retries: 0,
    handler: async (_a, ctx) => ({ ok: true, ...(await profileBrief({ storageKey: key(ctx) })) }),
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.text ? `${r.tokens} tokens: ${r.text.slice(0, 120)}` : 'no profile yet (nothing switched on or learned)' }),
  },

  personal_status: {
    id: 'personal_status',
    description: 'Which personal sources are switched on (files, app usage, browsing history, memory, lessons) and how much each holds.',
    schema: { type: 'object', properties: {}, required: [] },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 10_000, retries: 0,
    handler: async () => ({ ok: true, sources: personalSources(), what: PERSONAL_SOURCES, ...activityStatus() }),
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: Object.entries(r?.sources || {}).map(([k, v]) => `${k}:${v.enabled ? 'on' : 'off'}`).join(' ') }),
  },

  personal_source_set: {
    id: 'personal_source_set',
    description: 'Switch a personal source on or off: activity (app usage), history (browsing history), memory (facts about the user), lessons. Switching OFF deletes that source\'s stored data. Never switch one on unless the user asked for it.',
    schema: { type: 'object', properties: { source: { type: 'string', enum: Object.keys(PERSONAL_SOURCES) }, enabled: { type: 'boolean' } }, required: ['source', 'enabled'] },
    effect: EFFECT.LOCAL_DISRUPTIVE, confirm: true, timeoutMs: 20_000, retries: 0,
    confirmText: (a) => a.enabled ? `Switch ON "${a.source}"? Sammy will record: ${PERSONAL_SOURCES[a.source]}. Stays on this PC; you can switch it off any time.` : `Switch OFF "${a.source}" and delete everything stored for it?`,
    handler: async (a) => { const r = setPersonalSource(a.source, a.enabled); if (r.ok && a.source === 'activity') { if (a.enabled) startActivityTracker(); else stopActivityTracker(); } return r; },
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.ok ? `${r.source} is now ${r.enabled ? 'ON' : 'OFF'}${r.wiped ? ' (its data was deleted)' : ''}` : (r?.error || 'failed') }),
  },
};
