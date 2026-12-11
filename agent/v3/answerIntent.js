// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/answerIntent.js — "JUST ANSWER ME": TELL A QUESTION FROM A COMMAND.
//
// The user's words (2026-12): "when ask things its opening and showing even weather or things no bro no needed".
// Asked "what's the weather" or "who is X", the planner was offered the whole browser/desktop tool set (toolSelect's
// `web` group fires on words like news/read/search, and an unmatched request gets web+see+computer), and research_topic
// fell back to launching Sammy Browser. So a plain question could pop a window or tab.
//
// This file decides, by the SHAPE of the request rather than by its topic, whether the user wants an ANSWER (words
// only, nothing opened) or an ACTION (open/show/play/do something). It is pure and synchronous (tested in
// tests/answer-intent.test.mjs). Anything it is unsure about is 'act', i.e. today's behaviour, unchanged.
//
//   answer = the request is shaped like a question or a lookup  AND  nothing in it asks Sammy to open, show, play or
//            operate something, and it is not about the screen, the PC or the user's own files/schedule.
//
// The lists below are DATA (cue words for sentence shape), not a list of supported topics: "who is X", "what's 17% of
// 3400", "is it raining in Pune" and "meaning of serendipity" are all caught by the same question-shape rule.
// ─────────────────────────────────────────────────────────────────────────────

import { groupsFor } from './toolSelect.js';
import { predictIntent } from './learn/intentModel.js';

// Words a question starts with (after any polite lead-in is removed).
const ASK_OPENERS = [
  'what', "what's", 'whats', 'what’s', 'who', "who's", 'whos', 'whom', 'whose', 'when', "when's", 'where', "where's",
  'which', 'why', 'how', "how's", 'is', 'isn\'t', 'are', 'was', 'were', 'will', "won't", 'would', 'does', 'do', 'did',
  'should', 'has', 'have', 'had', 'can', 'could', 'shall', 'am',
  'tell', 'define', 'explain', 'describe', 'calculate', 'compute', 'convert', 'translate', 'spell', 'solve', 'suggest', 'recommend',
];
// Multi-word lookup phrases that mark an information request wherever they appear.
const ASK_PHRASES = /\b(?:tell me|do you know|any idea|i (?:want|need|would like|wanna) to know|i wonder|meaning of|definition of|what does .{1,40} mean|find out|look up|how (?:much|many|long|far|old|big|tall|hot|cold))\b/i;
// Short noun-phrase lookups with no question word ("weather in delhi", "bitcoin price", "news today"). These are the
// things live_data answers directly (its kinds), plus time/date — data, kept in step with the live_data tool schema.
const LOOKUP_TOPICS = /\b(?:weather|temperature|forecast|humidity|rain(?:ing)?|aqi|air quality|news|headlines?|score|scores|cricket|ipl|match result|price|prices|rate|rates|exchange rate|stock|share price|bitcoin|btc|ethereum|crypto|sensex|nifty|time|date|day|population|capital|meaning|definition|synonym|antonym)\b/i;
const LOOKUP_MAX_WORDS = 7;

// Lead-ins and filler that carry no intent ("hey sammy", "bro", "please", "can you").
const LEAD = /^(?:(?:hey|hi|hello|ok|okay|yo|oi)\s+)?(?:sammy[,!:\s]+)?(?:(?:bro|bhai|yaar|dude|man|please|pls|plz|kindly|quickly|just|so|um+|uh+)[,\s]+)*/i;
const POLITE = /^(?:(?:can|could|would|will) (?:you|u)|(?:i (?:want|need) you to)|go ahead and|please|pls|kindly)\s+/i;

// Imperative verbs that ask Sammy to OPEN, SHOW, PLAY or OPERATE something. When the request leads with one (after
// a polite lead-in), or chains one with "and/then", it is an action — the user asked for something to happen.
const ACT_VERBS = [
  'open', 'show', 'display', 'play', 'watch', 'stream', 'listen', 'launch', 'start', 'run', 'execute', 'go', 'goto',
  'visit', 'take', 'pull', 'bring', 'navigate', 'browse', 'click', 'tap', 'press', 'type', 'download', 'install',
  'uninstall', 'close', 'put', 'search', 'google', 'book', 'order', 'buy', 'send', 'message', 'email', 'mail', 'call',
  'text', 'post', 'share', 'save', 'create', 'make', 'write', 'draft', 'set', 'turn', 'switch', 'remind', 'schedule',
  'add', 'delete', 'remove', 'move', 'copy', 'rename', 'organise', 'organize', 'clean', 'pause', 'resume', 'stop',
  'skip', 'mute', 'unmute', 'like', 'follow', 'subscribe', 'scroll', 'login', 'log', 'sign', 'fill', 'record', 'build',
  'remember', 'forget', 'note', 'research', 'summarise', 'summarize', 'compare',
];
const ACT_LEAD = new RegExp(`^(?:${ACT_VERBS.join('|')})\\b`, 'i');
const ACT_CHAINED = new RegExp(`\\b(?:and|then|also|&)\\s+(?:then\\s+|also\\s+)?(?:${ACT_VERBS.join('|')})\\b`, 'i');
const WANTS_TO_SEE = /\b(?:i (?:want|wanna|need|would like) to (?:see|watch|listen|hear|play|open|visit))\b|\bshow me\b|\bfor me\b.*\b(?:open|show|play)\b|\b(?:on|in) (?:youtube|spotify|chrome|edge|the browser|my browser|a new tab|google maps)\b/i;

// About the screen / the page / something already open: needs the browser's or the desktop's eyes.
const SCREEN = /\b(?:this|that|current|the) (?:page|tab|site|website|video|reel|song|window|screen|article|post|image|pic|photo|app|chat|email|file|doc|document|pdf)\b|\bon (?:my|the) (?:screen|page|display)\b|\bwhat am i (?:looking at|watching|reading|listening to)\b|\bwhat'?s (?:on|playing)\b/i;
// The user's own PC and own stuff: battery, volume, files, inbox, calendar, reminders, tabs… needs real tools.
const OWN_STUFF = /\b(?:my|the) (?:pc|computer|laptop|system|battery|volume|brightness|wi-?fi|bluetooth|cpu|ram|memory usage|disk|storage|files?|folders?|downloads?|desktop|documents?|clipboard|inbox|emails?|mails?|messages?|whatsapp|calendar|meetings?|reminders?|alarms?|schedule|tasks?|to-?dos?|tabs?|apps?|browser|history|screen ?time|notes?|photos?|pictures?)\b|\b(?:remind|reminder|alarm|timer|wake me)\b/i;
// The PC's own state, asked without "my"/"the" ("is bluetooth on", "what's my ip", "which song is playing", "what apps are
// running"): only system/desktop/media tools can check it, so it must keep the full planner.
const DEVICE_STATE = /\b(?:battery|bluetooth|wi-?fi|wifi|cpu|ram|gpu|disk(?: space)?|space left|free space|ip(?: address)?|volume|brightness|uptime|internet (?:connection|speed)|connected to (?:the )?(?:internet|wi-?fi|network))\b|\b(?:apps?|programs?|windows?|processes|tabs?) (?:are |is )?(?:running|open)\b|\b(?:is|song|video|music|track|audio) (?:is )?(?:playing|paused)\b|\bplaying (?:now|right now)\b/i;
// Tool groups that only real tools can serve (personal brain, real Chrome via the companion, saved routines, builder,
// daily brief). Reused from toolSelect so the two never disagree about what those requests are.
const TOOL_ONLY_GROUPS = ['brain', 'personal', 'companion', 'routines', 'builder', 'brief'];

const ARITH = /^[\s\d.,+\-*/x×÷^%()=?]+$|\b\d+(?:\.\d+)?\s*(?:%|percent)\s+of\s+\d|\b\d+(?:\.\d+)?\s*(?:[+\-*/×÷^]|plus|minus|times|multiplied by|divided by|over|into)\s*\d/i;

function stripLead(text) {
  let s = String(text || '').trim().replace(/\s+/g, ' ');
  for (let i = 0; i < 3; i++) {
    const before = s;
    s = s.replace(LEAD, '').replace(POLITE, '').trim();
    if (s === before) break;
  }
  return s;
}

/**
 * Decide whether a request wants an ANSWER (words only) or an ACTION.
 * @param {string} goal  the user's raw words (classify these, not a rewrite: understand.js turns "I'd like to know more
 *                       about X" into "search X", which would read as an action)
 * @returns {{kind:'answer'|'act', why:string}}
 */
export function classifyRequest(goal, opts = {}) {
  const raw = String(goal || '').trim();
  if (!raw) return { kind: 'act', why: 'empty' };
  if (raw.length > 300 || /\n/.test(raw)) return { kind: 'act', why: 'long or multi-line request' };
  if (/https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|in|org|net|io|dev|ai|co)\b/i.test(raw)) return { kind: 'act', why: 'names a web address' };

  const s = stripLead(raw);
  const first = (s.match(/^[^\s,?.!]+/) || [''])[0].toLowerCase();

  if (ACT_LEAD.test(s)) return { kind: 'act', why: `starts with an action ("${first}")` };
  if (first === 'tell' && !/^tell (?:me|us)\b/i.test(s)) return { kind: 'act', why: 'a message for someone else' };
  if (ACT_CHAINED.test(s)) return { kind: 'act', why: 'chains an action' };
  if (WANTS_TO_SEE.test(raw)) return { kind: 'act', why: 'asks to see, open or play something' };
  if (SCREEN.test(raw)) return { kind: 'act', why: 'about what is on screen' };
  if (OWN_STUFF.test(raw)) return { kind: 'act', why: 'about the PC or the user\'s own things' };
  if (DEVICE_STATE.test(raw)) return { kind: 'act', why: 'about the PC\'s own state' };
  const groups = groupsFor(raw);
  const tool = TOOL_ONLY_GROUPS.find((g) => groups.has(g));
  if (tool) return { kind: 'act', why: `needs the ${tool} tools` };

  if (ARITH.test(s)) return { kind: 'answer', why: 'a calculation' };
  if (ASK_OPENERS.includes(first)) return { kind: 'answer', why: `a question ("${first}")` };
  if (/\?\s*$/.test(raw)) return { kind: 'answer', why: 'ends with a question mark' };
  if (ASK_PHRASES.test(s)) return { kind: 'answer', why: 'asks to know something' };
  if (LOOKUP_TOPICS.test(s) && s.split(/\s+/).length <= LOOKUP_MAX_WORDS) return { kind: 'answer', why: 'a short lookup' };
  // No rule fired either way (Hinglish, typos, unusual phrasing: "virat kohli kaun hai", "explian blak holes"). Ask the trained
  // model (agent/v3/learn/intentModel.js). It only gets here after every explicit action/screen/own-stuff check said nothing,
  // and it must be confident: an unsure request stays an action, exactly as before.
  if (opts.model !== false) {
    const p = (opts.predict || predictIntent)(raw);
    // Both halves must lean the same way: one confident half alone was how held-out actions ("mere liye X pe Y dhundo") slipped through.
    if (p && p.pAnswer >= MODEL_ANSWER_MIN && p.nb >= 0.6 && p.knn >= 0.6) return { kind: 'answer', why: `trained model: a question (p=${p.pAnswer.toFixed(2)})`, model: p.pAnswer };
  }
  return { kind: 'act', why: 'not shaped like a question' };
}
const MODEL_ANSWER_MIN = 0.8;

// Tools an answer-only mission may use: live facts, http-only research, the user's memory, and the loop's own controls.
// Nothing here can open a window, a tab or an app.
export const ANSWER_TOOLS = Object.freeze(['finish', 'wait', 'plan', 'live_data', 'research_topic', 'memory_recall']);

/**
 * The extra system-prompt lines for a mission: the answer-only rules, and/or the spoken-reply rule for a voice request.
 * Empty for a typed action, so ordinary missions are unchanged.
 * @param {{answerOnly?:boolean, voice?:boolean}} [o]
 */
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MON_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const monthIndex = (m) => MONTHS.findIndex((x) => x.startsWith(String(m).toLowerCase().slice(0, 3)));

/**
 * Exact calendar facts for the dates a question mentions, computed here, never guessed by a model (a model said 15 Aug 2027
 * was a Monday; it is a Sunday). Returns lines like "15 August 2027 is a Sunday (in 620 days)". Pure; `now` is injectable.
 */
export function dateFacts(text, now = new Date()) {
  const s = String(text || '');
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const out = [`Today is ${WEEKDAYS[today.getDay()]}, ${today.getDate()} ${MONTHS[today.getMonth()][0].toUpperCase()}${MONTHS[today.getMonth()].slice(1)} ${today.getFullYear()}.`];
  const seen = new Set();
  const add = (d, m, y) => {
    if (!(m >= 0 && m < 12 && d >= 1 && d <= 31)) return;
    let yr = y;
    if (!yr) { yr = today.getFullYear(); if (new Date(yr, m, d) < today) yr += 1; }
    else if (yr < 100) yr += 2000;
    const dt = new Date(yr, m, d);
    if (dt.getMonth() !== m) return;   // 31 June etc.
    const key = dt.toDateString(); if (seen.has(key)) return; seen.add(key);
    const days = Math.round((dt - today) / 86400000);
    const rel = days === 0 ? 'today' : days > 0 ? `in ${days} day${days === 1 ? '' : 's'}` : `${-days} day${days === -1 ? '' : 's'} ago`;
    out.push(`${d} ${MONTHS[m][0].toUpperCase()}${MONTHS[m].slice(1)} ${yr} is a ${WEEKDAYS[dt.getDay()]} (${rel}).`);
  };
  for (const x of s.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?(?:\\s+of)?\\s+${MON_RE}\\b,?\\s*(\\d{4})?`, 'gi'))) add(Number(x[1]), monthIndex(x[2]), x[3] && Number(x[3]));
  for (const x of s.matchAll(new RegExp(`\\b${MON_RE}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b,?\\s*(\\d{4})?`, 'gi'))) add(Number(x[2]), monthIndex(x[1]), x[3] && Number(x[3]));
  for (const x of s.matchAll(/\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})\b/g)) add(Number(x[1]), Number(x[2]) - 1, Number(x[3]));   // Indian order: dd/mm/yyyy
  return out;
}

export function answerPrompt({ answerOnly = true, voice = false, goal = '' } = {}) {
  if (!answerOnly && !voice) return '';
  let out = answerOnly ? `

ANSWER ONLY
- The user asked a question. Answer it in words with finish. Do not open, show or play anything: no browser, no tabs, no apps, no windows.
- Live facts (weather, scores, prices, exchange rates, news, location) -> live_data (currency: kind "forex", query like "USD to INR"). Other facts that may have changed -> research_topic. Settled knowledge and arithmetic -> answer directly; do the arithmetic step by step.
- A number live_data returned IS the answer: quote it exactly; never replace it with a figure from research, memory or your own estimate.
- Calendar facts below are computed exactly; use them, never work out a weekday yourself:
  ${dateFacts(goal).join('\n  ')}` : '\n';
  if (voice) out += `
- The reply will be SPOKEN aloud: one to three short, plain sentences. Lead with the answer itself. No links, no markdown, no lists, no emoji, no source names unless asked.`;
  return out;
}

/**
 * runMission options for a request, given how it arrived. Pure (tested): the route merges these into its call.
 * @param {string} goal          the user's raw words
 * @param {object} [o]
 * @param {string} [o.source]    'voice' when the request was spoken
 * @param {string[]} [o.allowTools]  the caller's own allow-list wins: an explicit list is never narrowed or widened here
 */
export function missionOptionsFor(goal, { source, allowTools = null } = {}) {
  const c = classifyRequest(goal);
  const voice = String(source || '').toLowerCase() === 'voice';
  if (c.kind !== 'answer' || (Array.isArray(allowTools) && allowTools.length)) return { answerOnly: false, voice, why: c.why };
  return { answerOnly: true, voice, why: c.why, allowTools: [...ANSWER_TOOLS], thinker: false };
}
