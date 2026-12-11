// ─────────────────────────────────────────────────────────────────────────────
// brain/recall.js — PHASE 25: personal recall. When a request is about the user's OWN things or past ("that file", "last week", "what did
// I ask you on Monday", "the video I was watching"), fetch a few snippets from the sources the user switched ON and hand only those to the
// model, for that request only.
//
// Hard limits (enforced in code): ≤ 6 snippets, ≤ 600 tokens, each tagged with source + date. A switched-off source is never queried.
// The result carries `usedText` ("Used: 2 files, 1 history item") for the UI and `event` for the event log — built from the SAME snippets
// that were sent, so what is shown is what was used.
//
//   const r = await recallFor(goal, { storageKey, url });   // r.prompt → append to the planner context (empty when not personal)
//   r.usedText → show in the UI;  r.event → add to the mission event log
// sammy-rag/ is a separate project and is deliberately not wired in.
// ─────────────────────────────────────────────────────────────────────────────

import { searchFiles, loadSources, normaliseType } from './fileIndex.js';
import { browsingSearch, recentSegments, activitySummary, resolveRange, fmtDur } from './activity.js';
import { isOn, clip, DAY } from './personal.js';
import { listFacts, touchFacts } from './curator.js';
import { estimateTokens } from '../agent/v3/skills.js';

export const MAX_SNIPPETS = 6, MAX_TOKENS = 600, SNIPPET_CHARS = 230;

// ── is this about "me"? ─────────────────────────────────────────────────────
const PERSONAL = /\b(my|mine|me|myself|i|i was|i were|i had|i did|i asked|i opened|i watched|i downloaded|i saved|i sent|i visited|i used|i read|i made|i worked|i studied|what did i|did i|how much (?:time|screen)|how long (?:did|have) i|yesterday|last (?:night|week|month|year|time)|earlier|before|a (?:few|couple of) days ago|that (?:file|video|site|website|page|doc|document|pdf|excel|sheet|photo|song|reel|link)|the (?:file|video|site|page|doc|pdf|link) (?:i|from|that)|(?:on|last) (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|\d+ (?:days?|weeks?|months?) ago)\b/i;
// "my" alone is too common ("open my gmail"): those are handled by the planner's normal tools. Recall needs a memory/past cue or a "find my X" shape.
const PAST = /\b(yesterday|last (?:night|week|month|year|time)|earlier|before|ago|i was|i had|i did|i asked|i opened|i watched|i downloaded|i saved|i sent|i visited|i used|i read|i made|what did i|did i|how (?:much|long)|that (?:file|video|site|website|page|doc|document|pdf|excel|sheet|photo|song|reel|link)|on (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|about me|do you know|remember|my (?:name|college|city|exam|deadline|favou?rite|project|notes?|resume|marks?|assignment|certificate))\b/i;
export function isPersonalQuestion(goal) { const g = String(goal || ''); return PERSONAL.test(g) && PAST.test(g); }

/** Does this request need the explicit personal-brain tools (screen time, history, memories, switching sources)? Used by toolSelect.js. */
const PERSONAL_INTENT = [
  /\b(screen ?time|app usage|usage (?:stats|time)|how (?:much|long) (?:time )?(?:did|have|do|was|am) (?:i|we)|time (?:i )?(?:spent|spend)|(?:spent|spend|spending) (?:\w+ ){0,3}(?:on|in|using)|hours? (?:on|in) \w+|what (?:was|am) i (?:doing|working|watching)|what did i (?:work|do|watch|open|visit|browse|read|ask)|what have i been)\b/i,
  /\b(?:that|the|a) (?:site|website|page|link|article|tab)\b.{0,40}\b(?:i|we) (?:opened|visited|saw|read|was|were|looked)\b|\b(?:i|we) (?:opened|visited|saw|looked at)\b.{0,30}\b(?:site|website|page|link|article)\b/i,
  /\b(?:browsing|browser|search) history\b/i,
  /\b(?:what|anything) (?:do you|you) (?:know|remember) about me\b|\bwhat do you (?:know|remember)\b|\bwhat have you (?:learned|learnt|remembered)\b|\bforget (?:my|that|about)\b|\bremember (?:that|this|my)\b|\bdo you know my\b/i,
  /\b(?:switch|turn|toggle) (?:on|off) (?:the )?(?:app usage|activity|screen ?time|history|memory|lessons?|tracking)\b|\b(?:start|stop) (?:tracking|recording)\b/i,
];
export const personalIntent = (goal) => PERSONAL_INTENT.some((re) => re.test(String(goal || '')));
export const PERSONAL_TOOL_NAMES = ['activity_summary', 'browsing_search', 'recall_personal', 'personal_facts', 'personal_remember', 'personal_forget', 'personal_status', 'personal_source_set'];

const ROUTES = [
  ['files', /\b(file|files|doc|docs|document|pdf|excel|sheet|spreadsheet|ppt|slides|notes?|resume|cv|marks|assignment|certificate|photo|picture|image|screenshot|download|downloaded|folder)\b/i],
  ['history', /\b(site|website|page|link|watch|watched|watching|video|read|reading|article|visited|opened|browsing|browse|open the)\b/i],
  ['activity', /\b(time|hours?|minutes?|screen ?time|spent|using|usage|how much|how long|working on|worked on|doing)\b/i],
  ['tasks', /\b(you (?:did|do|ran|opened|played|searched|sent)|i asked you|asked you|i told you|you told|last time|the task|what did i ask)\b/i],
  ['memory', /\b(about me|do you know|remember|my (?:name|college|city|exam|deadline|favou?rite|project)|where do i|what do i like|who am i)\b/i],
];
export function routeFor(goal) { const hit = ROUTES.filter(([, re]) => re.test(goal)).map(([n]) => n); return hit.length ? hit : ['files', 'history', 'memory', 'tasks']; }

/** "yesterday" / "last week" / "on monday" / "3 days ago" → { from, to } (ms), or null. */
export function timeWindow(goal, now = Date.now()) {
  const t = String(goal || '').toLowerCase();
  const m0 = new Date(now); m0.setHours(0, 0, 0, 0); const mid = m0.getTime();
  if (/\blast night\b/.test(t)) return { from: mid - 6 * 3600_000, to: mid + 5 * 3600_000 };
  if (/\byesterday\b/.test(t)) return { from: mid - DAY, to: mid };
  if (/\blast week\b|\bpast week\b/.test(t)) return { from: mid - 14 * DAY, to: now };
  if (/\blast month\b/.test(t)) return { from: now - 62 * DAY, to: now };
  if (/\b(?:a )?(?:few|couple of|several) days ago\b/.test(t)) return { from: now - 8 * DAY, to: now };
  const ago = t.match(/\b(\d+)\s*(day|week|month)s?\s+ago\b/); if (ago) { const u = { day: DAY, week: 7 * DAY, month: 30 * DAY }[ago[1 + 1]]; const c = now - +ago[1] * u; return { from: c - 3 * DAY, to: c + 3 * DAY }; }
  const wd = t.match(/\b(?:on|last)\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/); if (wd) { const r = resolveRange(wd[1], now); if (r) return { from: r.from, to: r.to }; }
  return null;
}

const FILLER_WORDS = new Set(('find send show get open give fetch bring that this those these the a an my mine me i you your we it its is was were am are be been had have has did do does done got get download downloaded downloading saved save sent send opened open watched watching watch read reading made make used use visited asked ask told tell what which where when how much many long time ago few couple days day week weeks month months year yesterday last night earlier before today tonight morning evening recently lately on in at of to for from with about and or then also please plz bro file files one ones thing things stuff').split(' '));
/** The topic words left after the personal/time phrasing is removed: "find that document I downloaded last week" → "document". */
export function topicOf(goal) {
  return (String(goal || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter((w) => !FILLER_WORDS.has(w) && !/^\d+$/.test(w) && !/^(mon|tues|wednes|thurs|fri|satur|sun)day$/.test(w)).join(' ');
}
const typeOf = (goal) => { for (const w of String(goal || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []) { const t = normaliseType(w); if (t && t !== 'other') return t; } return undefined; };

const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const sn = (source, date, text) => ({ source, date: date ? day(date) : '', text: clip(text, SNIPPET_CHARS) });
const LABEL = { files: ['file', 'files'], history: ['history item', 'history items'], activity: ['activity record', 'activity records'], tasks: ['past task', 'past tasks'], memory: ['memory', 'memories'], rules: ['rule', 'rules'] };

// Default stores — each is gated by its own on/off switch. Tests inject fakes; a fake is only called when its source is "on".
function defaultStores({ storageKey, url, now }) {
  return {
    files: { on: () => loadSources().files.enabled, get: async (goal, win) => { const r = await searchFiles(topicOf(goal), { since: win?.from, type: typeOf(goal), limit: 4, now }); return r.ok ? r.results.map((f) => sn('file', Date.parse(f.modified), `${f.name} — ${f.path}${f.snippet ? ' · ' + f.snippet : ''}`)) : []; } },
    history: { on: () => isOn('history'), get: async (goal, win) => { const r = await browsingSearch(topicOf(goal), { since: win?.from, limit: 3, now }); return r.ok ? r.results.filter((h) => !win || Date.parse(h.visited) <= win.to).map((h) => sn('history', Date.parse(h.visited), `${h.title || h.site} — ${h.url}`)) : []; } },
    activity: { on: () => isOn('activity'), get: async (goal, win) => {
      const out = []; const range = win ? { from: win.from, to: win.to } : null;
      const s = activitySummary({ range: win ? (win.to - win.from <= DAY ? (win.from === new Date(now).setHours(0, 0, 0, 0) ? 'today' : 'yesterday') : 'this week') : 'today', now });
      if (s.ok && s.totalMs) out.push(sn('activity', win?.from || now, `${s.range}: ${s.total} on screen; top apps ${s.topApps.slice(0, 3).map((a) => `${a.name} ${fmtDur(a.ms)}`).join(', ')}${s.topSites.length ? '; sites ' + s.topSites.slice(0, 3).map((a) => `${a.name} ${fmtDur(a.ms)}`).join(', ') : ''}`));
      for (const g of recentSegments({ range: win && win.to - win.from <= DAY ? (new Date(win.from).setHours(0, 0, 0, 0) === new Date(now).setHours(0, 0, 0, 0) ? 'today' : 'yesterday') : 'today', now, limit: 3, minMs: 120_000 })) out.push(sn('activity', Date.parse(g.start), `${g.app}${g.domain ? ' (' + g.domain + ')' : ''}: ${g.title || ''} — ${g.minutes} min`));
      return out;
    } },
    tasks: { on: () => true, get: async (goal, win) => {
      const { listTasks } = await import('../agent/v3/taskLog.js');
      const { similarity } = await import('./lessons.js');
      let rows = await listTasks(storageKey, { limit: 80 }); if (win) rows = rows.filter((t) => t.startedAt >= win.from && t.startedAt <= win.to);
      const scored = rows.map((t) => ({ t, s: similarity(goal, t.goal) })); const pick = win ? scored.sort((a, b) => b.t.startedAt - a.t.startedAt) : scored.filter((x) => x.s > 0.1).sort((a, b) => b.s - a.s);
      return pick.slice(0, 3).map(({ t }) => sn('task', t.startedAt, `asked: ${t.goal} → ${t.status}${t.summary ? ': ' + t.summary : ''}`));
    } },
    memory: { on: () => isOn('memory'), get: async (goal) => {
      const { similarity } = await import('./lessons.js'); const facts = listFacts({ now });
      // Questions name a KIND of fact in other words ("where do I study" → course/college): hint words per kind.
      const HINT = { college: 'study studies college university school campus', course: 'study studies course branch major degree learning', city: 'live lives city town stay from where located', occupation: 'work job company career', favourite: 'like likes love music songs listen watch show artist favourite favorite singer', commitment: 'exam deadline due test interview submission coming upcoming', person: 'friend brother sister roommate family who', project: 'project building working app startup', name: 'name called', language: 'language speak', routine: 'usually every daily habit routine', preference: 'prefer prefers preference' };
      const hit = facts.map((f) => ({ f, s: similarity(goal, `${f.kind} ${HINT[f.kind] || ''} ${f.value} ${f.source}`) })).sort((a, b) => b.s - a.s);
      const aboutMe = /\b(about me|who am i|know me|remember about)\b/i.test(goal);
      const pick = (aboutMe ? hit : hit.filter((x) => x.s > 0.05)).slice(0, 3);          // otherwise only memories that actually match the question
      touchFacts(pick.map((x) => x.f.id), now); return pick.map(({ f }) => sn('memory', f.updatedAt, `${f.kind}: ${f.value} (you said: "${f.source}")`));
    } },
    rules: { on: () => true, get: async (goal) => { try { const { rulesFor } = await import('../agent/v3/userRules.js'); return rulesFor(storageKey, { goal, url, limit: 2 }).map((r) => sn('rule', r.at, `when you say "${r.when}": ${r.means}`)); } catch { return []; } } },
  };
}

/**
 * @param {string} goal
 * @param {object} o { storageKey, url, now, stores (test fakes: { files:{on,get}, ... }), force (skip the personal-question gate) }
 * @returns {Promise<{personal:boolean, snippets:object[], used:object, usedText:string, prompt:string, event:object, queried:string[]}>}
 */
export async function recallFor(goal, { storageKey = 'local', url = '', now = Date.now(), stores, force = false } = {}) {
  const empty = { personal: false, snippets: [], used: {}, usedText: '', prompt: '', event: { recall: { used: {}, count: 0 } }, queried: [] };
  if (!force && !isPersonalQuestion(goal)) return empty;
  const S = stores || defaultStores({ storageKey, url, now });
  const win = timeWindow(goal, now);
  const route = [...routeFor(goal), 'rules'].filter((n) => S[n]);
  const queried = [], lists = {};
  for (const name of route) {
    let on = false; try { on = !!(await S[name].on()); } catch { on = false; }
    if (!on) continue;                                                       // a switched-off source is never queried
    queried.push(name);
    try { lists[name] = (await S[name].get(goal, win)) || []; } catch { lists[name] = []; }
  }
  // round-robin across sources so one chatty source cannot crowd out the others; then the hard caps
  const snippets = []; let tokens = 0;
  for (let i = 0; snippets.length < MAX_SNIPPETS; i++) {
    let any = false;
    for (const name of queried) {
      const s = lists[name]?.[i]; if (!s) continue; any = true;
      const line = `[${s.source}${s.date ? ', ' + s.date : ''}] ${s.text}`; const t = estimateTokens(line) + 2;
      if (snippets.length >= MAX_SNIPPETS || tokens + t > MAX_TOKENS) continue;
      snippets.push({ ...s, line, group: name }); tokens += t;
    }
    if (!any) break;
  }
  const used = {}; for (const s of snippets) used[s.group] = (used[s.group] || 0) + 1;
  const usedText = snippets.length ? 'Used: ' + Object.entries(used).map(([k, n]) => `${n} ${LABEL[k][n === 1 ? 0 : 1]}`).join(', ') : '';
  const prompt = snippets.length ? `\n\nTHINGS YOU KNOW ABOUT THE USER'S OWN PAST (retrieved just now for this request only; each line has its source and date; use them if they answer the request, do not invent beyond them):\n${snippets.map((s) => s.line).join('\n')}` : '';
  return { personal: true, snippets, used, usedText, prompt, tokens, queried, event: { recall: { used, count: snippets.length, sources: queried } } };
}
