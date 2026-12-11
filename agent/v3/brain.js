// agent/v3/brain.js - SAMMY'S BRAIN.
//
// One fast model call decides what a spoken or typed request means; a small set of verified actions does it.
//   quick lane (exact phrases, no model) -> brain (this file, one model call) -> the old planner (long web tasks only)
//
// The model never touches the PC itself: it can only pick from TOOLS below, and every tool runs code that already exists and
// was timed live (agent/v3/quick.js, agent/actionEngine.js). Anything the brain cannot do in one or two steps it hands to the
// planner (deep_task) or to the research path (live_answer). If every model is slow or rate-limited, the brain steps aside
// and the old path runs as before.
//
// Free models only, tried in order, each skipped while it is rate-limited:
//   Groq qwen3.8-27b -> Gemini Flash-Lite -> Groq gpt-oss-20b -> Gemini Flash.
// Picked by a live eval on 2026-12-06 (scripts/brain-eval.mjs). Free limits: Groq 1000 requests/day and 8000 tokens/minute
// per model, so the prompt and tool list are kept short (one request is ~1k tokens).

import { detectActions, runAction, describeScreen, nowPlaying, getActionById, captureScreenB64 } from '../actionEngine.js';
import { drawPicture, drawRequest } from './draw.js';
import { messagingRequest } from './messaging.js';
import { isCommandChain, MAX_STEPS, stepsFor, runSteps } from './chain.js';
import { cdpAvailable, cdpEvaluate } from '../computer/cdpAutomation.js';
import { clickWhatIMean } from './pointAt.js';
import { screenAct, foregroundProcess } from './screen.js';
import { activateWindow, foregroundTitle } from '../actionEngine.js';
import { classifyGoalRisk, needsConfirmation } from '../../core/risk.js';
import { beyondRequest } from './toolsExtra.js';
import { parseReflex, runReflex } from './reflex.js';
import { quickCommand, playOnYouTube, openUrl, SEARCH_URL, instantAnswer, splitChain } from './quick.js';
import * as B from './browser.js';
import { setRadio } from './radio.js';
import { isFromPhone, soundsLikeCutOff, CUTS_OFF } from './fromPhone.js';
import { checkLoginWall } from './loginWall.js';
import { liveCard, actionCard, stepsCard, sayCard, speakCard } from './cards.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const SITES_ENUM = Object.keys(SEARCH_URL);   // google, youtube, amazon, flipkart, wikipedia, github, reddit, maps, images

// --- The tools the model can pick. Small on purpose: each one is a thing Sammy does reliably. ---
const fn = (name, description, properties = {}, required = []) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });
const str = { type: 'string' };
const pick = (...values) => ({ type: 'string', enum: values });
export const TOOLS = [
  fn('play_media', 'Play a song/video/music on YouTube. Vague ask ("koi gaana")? pick a popular query yourself.', { query: str, fullscreen: { type: 'boolean' } }, ['query']),
  fn('web_search', 'Show search results on a site.', { query: str, site: { type: 'string', enum: SITES_ENUM } }, ['query']),
  fn('open_website', 'Open a website or page, e.g. instagram.com, instagram.com/reels, web.whatsapp.com, youtube.com/shorts.', { domain: str }, ['domain']),
  fn('open_app', 'Open an installed Windows app (Notepad, Calculator, WhatsApp, Spotify, Settings, Word...).', { name: str }, ['name']),
  fn('close_app', 'Close an open app or window.', { name: str }, ['name']),
  fn('media_control', 'Control what is playing.', { action: pick('pause', 'resume', 'next', 'previous', 'fullscreen', 'exit_fullscreen', 'forward', 'back', 'like') }, ['action']),
  fn('volume', 'PC volume; level 0-100 with set.', { action: pick('up', 'down', 'mute', 'unmute', 'set'), level: { type: 'integer' } }, ['action']),
  fn('brightness', 'Screen brightness; level 0-100 with set.', { action: pick('up', 'down', 'set'), level: { type: 'integer' } }, ['action']),
  fn('browser', 'Act on the current web page.', { action: pick('scroll_down', 'scroll_up', 'top', 'bottom', 'back', 'forward', 'reload', 'close_tab') }, ['action']),
  fn('click', 'Click, double-click, right-click or point at ONE thing anywhere on the screen or on my browser page, named in words ("File menu", "Save button", "Recycle Bin", "first video", "subscribe"). Never coordinates: you cannot see the screen.', { target: str, action: pick('click', 'double_click', 'right_click', 'hover') }, ['target']),
  fn('screen_task', 'Do a job on the screen in any app the way a person would, when one click, key or other tool is not enough: look, click menus and buttons, type, scroll, check, repeat ("in Paint pick red", "open the Bluetooth page in Settings", "rename this file to notes").', { goal: { type: 'string', description: 'what should be true on screen when done, in clear English' }, app: { type: 'string', description: 'the app it happens in (Paint, Notepad, Settings, File Explorer...), if any' } }, ['goal']),
  fn('pc', 'Other PC actions. screenshot = SAVE a picture of the screen to a file, only when asked to take one.', { action: pick('screenshot', 'lock', 'show_desktop', 'minimize', 'maximize') }, ['action']),
  fn('now_playing', 'Which song or video is playing or paused on the PC (exact titles from Windows).'),
  fn('look_at_screen','Look at the real screen and answer about it: what is on the screen, what am I looking at, read this, what does this error say, explain this.', { question: { type: 'string', description: 'the question, in English' } }, ['question']),
  fn('radio', 'Wi-Fi or Bluetooth: turn on, turn off ("band karo" = off, "chalu karo" = on), or status.', { device: pick('wifi', 'bluetooth'), state: pick('on', 'off', 'status') }, ['device', 'state']),
  fn('pc_command', 'Any other PC job, as a short plain-English command: "set an alarm for 6 am", "set a timer for 10 minutes", "remind me to drink water in 20 minutes", "type hello world", "press enter", "press alt tab", "press ctrl shift esc", "copy", "paste", "open downloads folder", "switch to chrome", "turn on dark mode", "battery status", "new tab".', { command: str }, ['command']),
  fn('live_answer', 'Question needing fresh internet info: weather, news, scores, prices, recent events.', { question: str, kind: pick('weather', 'crypto', 'stock', 'forex', 'news', 'cricket', 'other'), place: str, query: { type: 'string', description: 'company/stock, coin, or BASE/QUOTE like USD/INR' } }, ['question', 'kind']),
  fn('remember', 'Save something the user asks you to remember, or tells you about themselves (names of family and friends, likes, college, work, dates). One full sentence per call with every name and detail, in their words.', { fact: str }, ['fact']),
  fn('deep_task', 'Multi-step job that must be DONE on sites/apps: send a message or email, fill a form, book, add to cart, anything needing login or 3+ steps.', { goal: { type: 'string', description: 'restated in clear English' } }, ['goal']),
  fn('draw_picture', 'Draw anything (a logo, flag, object, scene) and open it in Paint, or copy the picture showing on the screen into Paint. Always use this for drawing, never screen_task.', { subject: { type: 'string', description: 'what to draw, with any colours asked for' }, from_screen: { type: 'boolean', description: 'true to copy the picture that is on the screen' } }, ['subject']),
  fn('ignore', 'Not a request to Sammy: lyrics, video dialogue, people talking, noise.'),
];

const SYSTEM = `You are Sammy, a fast voice assistant controlling the user's Windows laptop and its browser.
The user speaks English or Telugu (Telugu script, or Telugu in English letters: "notepad open cheyyi", "sound tagginchu" = lower the volume, "paata aapu" = pause), sometimes Hindi, casually, through speech-to-text with mistakes. Work out what they mean.
- To DO something, call tool(s); two things in one sentence = two calls in order.
- play_media opens YouTube itself (no open_website before it). Searching any site = web_search, never deep_task.
- "you tube"/"u tube" = YouTube. Fix misheard app, site and song names.
- General knowledge, chat, maths, advice: answer yourself in at most 2 short sentences, no tool: English if they spoke English or Telugu, Hinglish in English letters if they used Hindi words (never Devanagari or Telugu script: the voice reads English letters only).
- Weather, news, scores, prices, recent events: live_answer. Never guess live facts. Comparing prices or looking
  something up just to TELL the user (kitna, batao, compare) is live_answer (kind other), not deep_task; asking to SEE it
  (show, dikhao, dhundo, search) is web_search.
- A question is never answered by DOING something (opening, closing, changing): answer it with a tool that reads
  (now_playing, look_at_screen, live_answer, battery or Wi-Fi status), from the conversation, or say you don't know.
- Which song/video is playing: now_playing. Anything else about what is on the screen: look_at_screen. You cannot see the screen yourself; the "Sammy Browser tab" line
  below is only Sammy's own browser, often hidden behind other windows, so never describe the screen from it.
- Hands on the PC: a key or shortcut = pc_command "press ..." ("press alt tab", "press win d", "press f5"); one visible thing to
  click/double-click/right-click (a button, menu, colour, icon, file) = click, named in words; screen_task only for jobs of several steps.
- "Remember ...", or the user telling you about themselves or their family: call remember. Never answer "noted" or "saved" without calling it.
- Never invent contacts or messages. Too unclear to act on: ask one short question.
- Words that are not English, Telugu or Hindi ("Pense a mi", "svo stofn") are the microphone mishearing: reply exactly "Sorry, I didn't catch that. Say it again?" Never answer in Spanish or any other language.
- "it", "that", "again", "next one" refer to the conversation so far.
- A bare list of names, or speech with no request in it (lyrics, someone else talking), is not for you: ignore.`;

// --- Model calls: free providers in order, rate-limited ones skipped until their cooldown ends. ---
const groqKey = () => process.env.SAMMY_BRAIN_GROQ_KEY || process.env.GROQ_API_KEY || process.env.GROK_API_KEY_1 || '';
const geminiKey = () => process.env.SAMMY_BRAIN_GEMINI_KEY || process.env.GEMINI_API_KEY_1 || process.env.GEMINI_API_KEY || '';
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions';
export const PROVIDERS = [
  { id: 'groq:qwen', url: GROQ_URL, key: groqKey, model: process.env.SAMMY_BRAIN_MODEL || 'qwen/qwen3.8-27b', extra: { reasoning_effort: 'none' } },
  { id: 'gemini:flash-lite', url: GEMINI_URL, key: geminiKey, model: 'gemini-flash-lite-latest', extra: {} },
  // 120b before 20b: on the hard cases 20b paused on overheard dialogue, sent "compare prices" to one search and spoke
  // "capital of Australia" as a live search; 120b got those right (2026-12-07).
  { id: 'groq:gpt-oss-120b', url: GROQ_URL, key: groqKey, model: 'openai/gpt-oss-120b', extra: { reasoning_effort: 'low' } },
  { id: 'groq:gpt-oss-20b', url: GROQ_URL, key: groqKey, model: 'openai/gpt-oss-20b', extra: { reasoning_effort: 'low' } },
  { id: 'gemini:flash', url: GEMINI_URL, key: geminiKey, model: 'gemini-flash-latest', extra: { reasoning_effort: 'none' } },
];
const cooldown = new Map();                       // provider id -> time it may be tried again
const stats = { calls: 0, failed: 0, by: {}, lastMs: 0, lastProvider: null, lastError: null };
export const brainStats = () => ({ ...stats, providers: PROVIDERS.map((p) => ({ id: p.id, model: p.model, coolingFor: Math.max(0, (cooldown.get(p.id) || 0) - Date.now()) })), configured: Boolean(groqKey() || geminiKey()) });

async function chat(p, body, timeoutMs) {
  const r = await fetch(p.url, { method: 'POST', headers: { Authorization: `Bearer ${p.key()}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, model: p.model, ...p.extra }), signal: AbortSignal.timeout(timeoutMs) });
  if (r.status === 429 || r.status === 503) {
    const wait = Number(r.headers.get('retry-after')) || 20;
    cooldown.set(p.id, Date.now() + Math.min(300, Math.max(5, wait)) * 1000);
  }
  if (!r.ok) {
    const text = await r.text().catch(() => '');
    if (r.status === 429 && /per day|TPD|RPD|daily/i.test(text)) {
      // Daily cap: rest it until the provider says (Gemini: "retry in 12h35m47s"; Gemini flash-lite free = 500 requests a
      // day), else an hour.
      const m = text.match(/retry in (?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/i);
      const ms = m ? ((Number(m[1]) || 0) * 3600 + (Number(m[2]) || 0) * 60 + (Number(m[3]) || 0)) * 1000 : 0;
      cooldown.set(p.id, Date.now() + Math.max(60 * 60_000, Math.min(24 * 3600_000, ms)));
    }
    throw new Error(`${p.id} ${r.status} ${text.slice(0, 140)}`);
  }
  const m = (await r.json())?.choices?.[0]?.message;
  if (!m) throw new Error(`${p.id} empty reply`);
  return m;
}

// The first call after the server starts paid for DNS + TLS on a busy machine and timed out on every model, so a two-action
// command fell to the 56 s planner (seen live 2026-12-07). Open the connections at start-up with free model-list requests.
if (!process.env.NODE_TEST_CONTEXT && process.env.SAMMY_BRAIN !== '0') {
  setTimeout(() => {
    if (groqKey()) fetch('https://api.groq.com/openai/v1/models', { headers: { Authorization: `Bearer ${groqKey()}` }, signal: AbortSignal.timeout(10000) }).catch(() => {});
    if (geminiKey()) fetch('https://generativelanguage.googleapis.com/v1beta/openai/models', { headers: { Authorization: `Bearer ${geminiKey()}` }, signal: AbortSignal.timeout(10000) }).catch(() => {});
  }, 1500).unref?.();
}

/** messages -> { text, calls:[{name,args}], provider, ms } or throws. Exported for the eval script. */
// A slow line (seen 2026-12-09: plain requests took 2-5 s) made every short timeout fail and cooled every provider in turn.
// Waits stretch with consecutive timeouts (up to 3x) and any answer resets them, instead of giving up on the whole chain.
let slow = 0;
const patience = (ms) => ms * (1 + Math.min(2, slow * 0.5));

export async function think(messages, { timeoutMs: t = 4000, budgetMs: b = 8000 } = {}) {
  const timeoutMs = patience(t), budgetMs = patience(b);
  const t0 = Date.now(); stats.calls++;
  const body = { messages, tools: TOOLS, tool_choice: 'auto', temperature: 0, max_tokens: 300 };
  let lastErr = null;
  for (const p of PROVIDERS) {
    if (!p.key() || (cooldown.get(p.id) || 0) > Date.now()) continue;
    const left = budgetMs - (Date.now() - t0);
    if (left < 800) break;
    try {
      const m = await chat(p, body, Math.min(timeoutMs, left));
      const calls = (m.tool_calls || []).map((c) => {
        let args = {}; try { args = c.function?.arguments ? JSON.parse(c.function.arguments) : {}; } catch { args = null; }
        return { name: c.function?.name, args };
      });
      if (calls.some((c) => c.args === null || !TOOLS.some((t) => t.function.name === c.name))) throw new Error(`${p.id} malformed tool call`);
      const text = String(m.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
      slow = 0; stats.lastMs = Date.now() - t0; stats.lastProvider = p.id; stats.by[p.id] = (stats.by[p.id] || 0) + 1;
      return { text, calls, provider: p.id, ms: stats.lastMs };
    } catch (e) {
      lastErr = e;
      if (/timeout|aborted/i.test(String(e?.name) + String(e?.message))) { slow++; if (slow <= 2) cooldown.set(p.id, Date.now() + 15_000); }   // slow right now: skip it for a bit (not once the whole line is slow)
    }
  }
  stats.failed++; stats.lastError = String(lastErr?.message || lastErr || 'no brain key or all providers cooling down').slice(0, 200);
  throw lastErr || new Error(stats.lastError);
}

/** A plain text reply through the same free chain, no tools (used to put live data into words). '' if nothing answered. */
async function say(messages, { timeoutMs: t = 3000, budgetMs: b = 5000 } = {}) {
  const timeoutMs = patience(t), budgetMs = patience(b);
  const t0 = Date.now();
  for (const p of PROVIDERS) {
    if (!p.key() || (cooldown.get(p.id) || 0) > Date.now()) continue;
    const left = budgetMs - (Date.now() - t0);
    if (left < 800) break;
    try {
      const m = await chat(p, { messages, temperature: 0.2, max_tokens: 400 }, Math.min(timeoutMs, left));   // 200 left reasoning models with no words
      const text = String(m.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
      if (process.env.SAMMY_DEBUG_BRAIN) console.log(`[say] ${p.id} ${Date.now() - t0} ms -> ${JSON.stringify(text.slice(0, 120))}`);
      if (text) { slow = 0; return text; }
    } catch (e) { if (process.env.SAMMY_DEBUG_BRAIN) console.log(`[say] ${p.id} failed ${Date.now() - t0} ms: ${String(e?.message || e).slice(0, 120)}`); stats.lastError = String(e?.message || e).slice(0, 160); if (/timeout|aborted/i.test(String(e?.name) + String(e?.message))) { slow++; if (slow <= 2) cooldown.set(p.id, Date.now() + 15_000); } }
  }
  return '';
}

/** The desktop agent's text step (agent/v3/screenTask.js), also used by the planner's computer_do. */
export const askForScreenStep = (messages) => say(messages, { timeoutMs: 8000, budgetMs: 15000 });

// --- Live answers in ~1-4 s instead of the research path's ~50 s (measured 2026-12-07: weather 52 s, a score >90 s). ---
// 1) the direct APIs the old path already had (Open-Meteo, CoinGecko, Yahoo, news feeds; 0.2-2 s), put into words by one
//    short model call; 2) else Groq's own web search on gpt-oss (2-5 s, ~4k tokens a question, so ~2 a minute on the free
//    tier); 3) else '' and the research path runs as before.
const SEARCHERS = [
  { id: 'groq:search-20b', url: GROQ_URL, key: groqKey, model: 'openai/gpt-oss-20b', extra: { reasoning_effort: 'low', tools: [{ type: 'browser_search' }], tool_choice: 'required' } },
  { id: 'groq:search-120b', url: GROQ_URL, key: groqKey, model: 'openai/gpt-oss-120b', extra: { reasoning_effort: 'low', tools: [{ type: 'browser_search' }], tool_choice: 'required' } },
];
const LIVE_KINDS = new Set(['weather', 'crypto', 'stock', 'forex', 'news', 'cricket']);
const nowLine = () => `Now: ${new Date().toLocaleString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' })}. The user is in India.`;
const spoken = (t) => String(t || '').replace(/【[^】]*】/g, '').replace(/\[\d+\]/g, '').replace(/[*_#`]/g, '').replace(/\s+/g, ' ').trim();

function trimLive(d) {
  if (!d || typeof d !== 'object') return d;
  if (Array.isArray(d.headlines)) return { ...d, headlines: d.headlines.slice(0, 6).map((h) => h.title) };
  if (d.now?.hourly) { const { hourly, ...now } = d.now; return { ...d, now }; }
  return d;
}

/** The language to answer in, from the user's own words: Hinglish (in English letters, never Devanagari) when they used any
 *  Hindi, otherwise English. The model's rewritten question is no guide (it turned "What is the weather" into Hinglish). */
const HINDI_WORDS = /\b(hai|hain|kya|kitna|kitni|kitne|kaisa|kaisi|kaise|ka|ki|ke|ko|mein|aaj|batao|bata|karo|kar do|chalao|kholo|aur|nahi|nahin|kyu|kyun|kab|kahan|abhi|thoda|zara|yaar|bhai|accha|achha|raha|rahi|wala|wali|kaun|kitne)\b/i;
export function replyLanguage(text) {
  return /[\u0900-\u097F]/.test(String(text || '')) || HINDI_WORDS.test(String(text || '')) ? 'Hinglish (Hindi written in English letters, never Devanagari)' : 'English';
}

/** `out.card` receives the on-screen card when the answer came from live data (the web-search path has no numbers to lay out). */
export async function liveAnswer({ question, kind, place, query } = {}, goal = '', out = {}) {
  const q = String(question || goal || '').trim();
  if (!q) return '';
  // The model sometimes drops the place it wrote into its own question ("Will it rain tomorrow in Delhi?", place empty):
  // the home city's data then cannot answer it (seen 2026-12-07). Take the place from the question.
  if (!place && kind === 'weather') place = (/\b(?:in|at|for)\s+([A-Z][a-zA-Z]+(?:\s+[A-Z][a-zA-Z]+)?)/.exec(q) || [])[1] || place;
  if (LIVE_KINDS.has(kind)) {
    const LD = await import('./liveData.js');
    const data = await Promise.race([LD.getLiveData({ kind, place: place || undefined, query: query || undefined }).catch(() => null), sleep(6000).then(() => null)]);
    const useful = data?.ok && !(kind === 'cricket' && !data.matches?.length);
    if (useful) {
      out.card = liveCard(data);
      const text = spoken(await say([
        { role: 'system', content: `${nowLine()} Answer the question from this live data only, for speaking aloud: 1-2 short sentences in ${replyLanguage(goal || q)}, no markdown. At most 25 words: the one or two facts asked, not every field. Numbers in digits, written the way a person reads them: "$47,146", "₹43.9 lakh", "₹1.2 crore", "31°C", "up 2.4%"; never spelled out in words and never raw like 4383061. If the data does not answer it, reply exactly NO_DATA.` },
        { role: 'user', content: `Data: ${JSON.stringify(trimLive(data)).slice(0, 1800)}\nQuestion: ${q}` },
      ]));
      if (text && !/\bNO[\s_-]?DATA\b/i.test(text)) return text;   // models also write NODATA / No data
      // The data is real but no model worded it (all busy, or a reasoning model spent its tokens thinking): read the card
      // plainly rather than drop it for a web search with rounder-sounding but older numbers.
      if (!text && out.card) { const plain = speakCard(out.card); if (plain) return plain; }
      console.log(`[live] ${kind} ${place || ''}: data ok but the wording said "${String(text).slice(0, 60)}"; trying a web search`);
      out.card = null;
    } else console.log(`[live] ${kind} ${place || ''}: no usable data (${data ? data.error || 'not ok' : 'timed out'}); trying a web search`);
  }
  for (const p of SEARCHERS) {
    if (!p.key() || (cooldown.get(p.id) || 0) > Date.now()) continue;
    try {
      const m = await chat(p, { messages: [
        { role: 'system', content: `${nowLine()} Search the web, then answer for speaking aloud: 1-2 short sentences with the specific facts asked (for a match: both scores, who won, and the date), from the most recent results, in ${replyLanguage(goal || q)}, no markdown, no citations.` },
        { role: 'user', content: q },
      ], temperature: 0.2, max_tokens: 400 }, 12000);
      const text = spoken(m.content);
      if (text) return text;
    } catch (e) { if (/timeout|aborted/i.test(String(e?.name) + String(e?.message))) cooldown.set(p.id, Date.now() + 30_000); }
  }
  return '';
}

export async function rememberFact(fact, storageKey, store = null) {
  const f = String(fact || '').trim().slice(0, 500);
  if (f.length < 4) return { handled: true, ok: false, message: 'What should I remember?' };
  const { sensitivityOf } = await import('../../brain/curator.js');
  if (sensitivityOf(f) === 'secret') return { handled: true, ok: false, message: "I don't save passwords, codes or ID numbers." };
  try {
    const m = store || await import('../../memory/memoryManager.js');
    await m.saveFact(storageKey || 'local', f, { source: 'user_asked', confidence: 1, literal: true });
    if ((await m.getLearnedFacts(storageKey || 'local')).includes(f)) return { handled: true, ok: true, message: 'Saved. You can see it on the Memory page.' };
  } catch (e) { console.log('[brain] remember failed:', String(e?.message || e).slice(0, 120)); }
  return { handled: true, ok: false, message: 'I could not save that just now.' };
}

/** A reply that says "noted" / "I'll remember" with no remember call: nothing was kept. Pure; tested. */
export const claimsRemembered = (reply) => /\b(noted|i(?:'ll| will) (?:remember|keep (?:that|it|this) in mind)|(?:i(?:'ve| have) )?(?:remembered|saved) (?:it|that|this|them|your)|^\W*(?:saved|remembered)\b|yaad rakh|gurthu pettuk)/i.test(String(reply || '').trim());
// Questions that may be answered from what the user told Sammy: only then do saved facts go along with the request.
export const aboutMe = (text) => /\b(my|me|am i|about me|remember|naa|naaku|nenu|mera|meri|mere|mujhe)\b/i.test(String(text || ''));

// Tools that change something. A plain question must never run only these.
const DOING = /^(pc_command|open_app|open_website|close_app|pc|click|browser|screen_task)$/;
const screenGoalNeedsYes = (g) => { try { return needsConfirmation(classifyGoalRisk(g).risk); } catch { return true; } };
/** "what did I open last", "which tab was that", "ippudu enti" — asking, not "can you open...". Pure; tested. */
export function isPlainQuestion(text) {
  const t = String(text || '').trim().toLowerCase();
  if (/^(?:hey sammy,?\s*)?(?:can|could|would|will) you\b|^please\b|^(?:open|close|play|show|go|turn|set|take|start|search|switch)\b/.test(t)) return false;
  return /^(?:what|which|who|whom|whose|when|where|why|how (?:much|many|long|old)|did|was|were|have i|has|kya|kaun|kab|kahan|kitna|enti|emi|em\b|evaru|eppudu|ekkada|entha)\b/.test(t);
}

/** "what did I open last", "last song you played", "emi open chesanu": answered from Sammy's own record of what it did, not by
 *  a model that only sees the last 3 turns (it said "I cannot know it", 2026-12-07). Null when it is not such a question or
 *  nothing matches. Pure; tested. */
// [asked about, Sammy's own reply when it did it, what the request starts with, past tense]. The reply is checked first: the
// user asks politely ("can you please open Sammy browser?"), and a request that failed was never done.
const RECALL_VERBS = [
  [/\b(?:open(?:ed)?|khol\w*|teri\w*)\b/, /^\W*(?:opened|opening)\b/i, /^(?:open|launch|go to|visit|start)\b|\b(?:khol\w*|open cheyyi|teruvu)$/i, 'opened'],
  [/\b(?:play(?:ed)?|bajaya|chalaya|song|video|music|paata|gaana)\b/, /^\W*(?:playing|played|now playing)\b/i, /^(?:play|put on|watch|listen)\b|\b(?:chalao|bajao|pettu|play cheyyi)$/i, 'played'],
  [/\b(?:search(?:ed)?|googled|looked up)\b/, /^\W*(?:searching|searched)\b/i, /^(?:search|google|look up|find)\b/i, 'searched'],
  [/\b(?:clos(?:e|ed)|band)\b/, /^\W*(?:closed|closing)\b/i, /^(?:close|quit|exit)\b|\b(?:band kar\w*|close cheyyi)$/i, 'closed'],
];
const bareRequest = (s) => String(s || '').trim().replace(/^(?:hey sammy,?\s*)?(?:(?:can|could|would|will) you\s+)?(?:please\s+)?/i, '');
export function recallAnswer(text, turns = [], now = Date.now()) {
  const t = String(text || '').trim().toLowerCase();
  if (!/\b(?:last|before|earlier|previous(?:ly)?|recently|just now|ago|akhri|pichhla|pehle|mundu|chivari)\b/.test(t)
    && !/^what (?:did|have) (?:i|you)\b/.test(t)) return null;
  if (!isPlainQuestion(t) && !/^(?:tell me|remind me)\b/.test(t)) return null;
  const verb = RECALL_VERBS.find(([asked]) => asked.test(t));
  if (!verb && !/\bwhat (?:did|have) (?:i|you) (?:do|ask|say)\b|\bwhat was my last\b/.test(t)) return null;
  const hit = [...turns].reverse().find((x) => x && x.ok !== false && !isPlainQuestion(bareRequest(x.goal))
    && (!verb || verb[1].test(String(x.summary || '')) || verb[2].test(bareRequest(x.goal))));
  const mins = (x) => { const s = Math.round((now - x.at) / 1000); return s < 90 ? `${s} seconds ago` : s < 5400 ? `${Math.round(s / 60)} minutes ago` : `${Math.round(s / 3600)} hours ago`; };
  if (!hit) return verb ? `I haven't ${verb[3]} anything for you in the last day.` : "You haven't asked me to do anything in the last day.";
  const what = String(hit.summary || hit.goal).replace(/\s+/g, ' ').trim().replace(/\.$/, '');
  return `${verb ? `The last thing I ${verb[3]} for you` : 'Your last request'} was "${String(hit.goal).trim().slice(0, 80)}", ${mins(hit)}: ${what}.`;
}

/** Speech-to-text noise often comes out as another language ("Pense a mi.", "Hvaði, svo stofn?"). The user speaks English, Telugu
 *  or Hindi only, so a reply in Spanish/Portuguese/Icelandic is a made-up answer to noise. Pure; tested. */
export function foreignReply(goal, reply) {
  const r = String(reply || '');
  if (/[¿¡ðþ]/i.test(r)) return true;
  // One accented name ("Mbappé", "café") is normal English; several accented words are another language.
  const words = new Set(r.match(/\S*[ñãõçæøåßéèêëáàâíìîóòôúùûü]\S*/gi) || []);
  for (const w of String(goal || '').split(/\s+/)) words.delete(w);
  return words.size >= 2;
}

// --- What the brain sees besides the request: recent turns and what is on screen (~50 ms when the browser is open). ---
async function screenLine() {
  if (!(await cdpAvailable().catch(() => false))) return 'Sammy Browser: closed.';
  const p = await Promise.race([cdpEvaluate(`() => ({ t: document.title, u: location.href, v: !!document.querySelector('video'), playing: [...document.querySelectorAll('video,audio')].some(v => !v.paused) })`).catch(() => null), sleep(400).then(() => null)]);
  return p ? `Sammy Browser tab (may be behind other windows): "${String(p.t).slice(0, 70)}" ${String(p.u).slice(0, 90)}${p.v ? (p.playing ? ' (video playing)' : ' (video paused)') : ''}.` : 'Sammy Browser: open.';
}

export function buildMessages(goal, { turns = [], screen = '', facts = [] } = {}) {
  const now = new Date();
  const ctx = [`Now: ${now.toLocaleString('en-IN', { weekday: 'short', hour: 'numeric', minute: '2-digit', day: 'numeric', month: 'short' })}.`, screen].filter(Boolean).join(' ');
  const known = facts.slice(-30).map((f) => `- ${String(f?.text || f).slice(0, 200)}`).join('\n').slice(-2000);
  const msgs = [{ role: 'system', content: `${SYSTEM}\n${ctx}${known ? `\nWhat the user told you to remember (answer from this when asked; newest last):\n${known}` : ''}` }];
  for (const t of turns.slice(-3)) { msgs.push({ role: 'user', content: String(t.goal).slice(0, 160) }); msgs.push({ role: 'assistant', content: String(t.summary || 'Done.').slice(0, 160) }); }
  msgs.push({ role: 'user', content: goal });
  return msgs;
}

// --- Confirmation by voice: "Close Notepad? Say yes." then a plain "yes" does it. Never blocks waiting for an answer. ---
// A typed-but-unsent message: remember the send, ask, and only a "yes" does it.
function askToSend(r, storageKey) {
  const c = r.needsSendConfirm;
  pending.set(String(storageKey || 'local'), { at: Date.now(), send: true, ask: c.summary, run: () => runAction(getActionById(c.actionId), c.params, storageKey, { confirmed: true }) });
  return { handled: true, ok: false, ask: true, message: `${String(r.message || c.summary).replace(/\s*—\s*want me to hit send.*$/i, '.')} Say yes to go ahead.` };
}
const pending = new Map();                       // storageKey -> { run, ask, at }
const YES = /^\s*(yes|yeah|yep|ya|yaa|yup|haa?n?|ha ji|ok(ay)?|sure|do it|go ahead|confirm(ed)?|kar do|haan kar do)\b[\s.!]*$/i;
const NO = /^\s*(no|nah|nope|cancel|don'?t|mat karo|rehne do|leave it)\b/i;
// Sending to another person needs a clearer yes than "okay": Whisper can produce a stray "Okay." from background noise.
const SEND_YES = /^\s*(yes|yeah|yep|yup|yes,? send( it)?|send( it)?|do it|go ahead|confirm(ed)?|haa?n( kar do| bhejo)?|avunu|pampu|pampinchu)\b[\s.!]*$/i;
export const isYes = (text) => YES.test(String(text || '').trim()) || SEND_YES.test(String(text || '').trim());
export const hasPending = (storageKey) => { const p = pending.get(String(storageKey || 'local')); return Boolean(p && Date.now() - p.at < 2 * 60_000); };

async function runPc(phrase, storageKey) {
  const steps = detectActions(phrase);
  if (!steps.length) return { handled: false };
  const out = [];
  for (const st of steps) {
    let r = await runAction(st.action, st.params, storageKey);
    // The user said it, so it is done without a second "yes" (their rule, 2026-12-07): closing apps, locking, sleep, Wi-Fi.
    // Only what cannot be taken back still asks: a message to someone else (outbound) or permanent deletion (destructive).
    if (r?.needsConfirm && r.reason === 'risk_requires_confirmation' && !/^(outbound|destructive)$/.test(String(r.effect || ''))) {
      r = await runAction(st.action, st.params, storageKey, { confirmed: true });
    }
    if (r?.needsConfirm) {
      const label = String(st.action.preview?.(st.params || {}) || st.action.label || phrase).replace(/\s*[-—(].*$/, '');
      pending.set(String(storageKey || 'local'), { at: Date.now(), ask: label, run: () => runAction(st.action, st.params, storageKey, { confirmed: true }) });
      return { handled: true, ok: false, ask: true, message: `${label}? Say yes to go ahead.` };
    }
    // A drafted message waits, typed and visible, until the user says yes (messages to others always ask).
    if (r?.needsSendConfirm) return askToSend(r, storageKey);
    if (r?.needsInput || r?.dispatch || r?.denied) return { handled: true, ok: false, message: r.message || 'I could not do that.' };
    out.push(r);
  }
  return { handled: true, ok: out.every((r) => r?.ok), message: out.map((r) => r?.message).filter(Boolean).join(' ') || 'Done.' };
}

/** Bring an app's window to the front, opening it if needed; true once its title is the one in front. */
async function frontApp(app, storageKey) {
  // "MS Paint" is titled "Untitled - Paint": compare without the maker's name.
  const name = String(app).replace(/^(?:ms|microsoft|windows)\s+/i, '').trim() || String(app);
  const isFront = async () => String(await foregroundTitle().catch(() => '')).toLowerCase().includes(name.toLowerCase());
  if (await isFront()) return true;
  if (await activateWindow(name).catch(() => false)) return true;
  await quickCommand(`open ${name}`, { storageKey }).catch(() => null);
  for (let i = 0; i < 8; i++) { await sleep(400); if (await isFront()) return true; }
  return activateWindow(name).catch(() => false);
}

async function ensureBrowser(storageKey) {
  if (await cdpAvailable().catch(() => false)) return true;
  const o = await B.openBrowser({ storageKey, front: true }).catch(() => null);
  return Boolean(o?.ok);
}

const cleanDomain = (d) => String(d || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\s+/g, '');
const browserUp = () => cdpAvailable().catch(() => false);

// Each tool returns { handled, ok, message, ask?, route?, goal? }. handled:false means "I could not do it here".
const RUN = {
  async draw_picture({ subject, from_screen }) {
    const s = String(subject || '').trim(); if (!s && !from_screen) return { handled: false };
    const r = await drawPicture({ subject: s, fromScreen: Boolean(from_screen) }, { capture: captureScreenB64 })
      .catch((e) => ({ ok: false, message: `The drawing failed: ${String(e?.message || e).slice(0, 80)}` }));
    return { handled: true, ok: r.ok, message: r.message };
  },
  async play_media({ query, fullscreen }, ctx) {
    const q = String(query || '').trim(); if (!q) return { handled: false };
    if (!(await ensureBrowser(ctx.storageKey))) return { handled: true, ok: false, message: 'I could not open my browser to play that.' };
    return playOnYouTube(q, Boolean(fullscreen));
  },
  async web_search({ query, site }, ctx) {
    const s = SEARCH_URL[site] ? site : 'google';
    const q = String(query || '').trim(); if (!q) return { handled: false };
    const r = await openUrl(SEARCH_URL[s](q), `Searching ${s} for "${q}".`, ctx.storageKey, await browserUp());
    return r || { handled: true, ok: false, message: 'I could not open my browser for that search.' };
  },
  async open_website({ domain }, ctx) {
    const raw = String(domain || '').trim().replace(/^https?:\/\//i, '');
    const d = cleanDomain(raw);
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d)) return RUN.web_search({ query: domain }, ctx);
    const pathPart = (raw.match(/^[^/]+(\/[^\s]*)?$/)?.[1] || '').replace(/[^\w\-./?=&%#~+]/g, '');
    const label = `Opened ${d}${pathPart && pathPart !== '/' ? pathPart : ''}.`;
    const r = await openUrl(`https://${d}${pathPart}`, label, ctx.storageKey, await browserUp());
    if (!r) return { handled: true, ok: false, message: 'I could not open my browser.' };
    // "Opened" must be true: a site that bounced to its sign-in page is not open for what comes next (found live 2026-12-09:
    // "open Instagram reels and scroll" said "Opened instagram.com/reels. Scrolled." while the browser showed the login page).
    for (let i = 0; i < 8; i++) { const st = await cdpEvaluate('() => document.readyState').catch(() => ''); if (st === 'complete') break; await sleep(400); }
    const wall = await checkLoginWall(cdpEvaluate);
    if (wall.wall) return { handled: true, ok: false, message: `${label} But ${wall.site || d} is asking you to sign in first (${wall.why}), so I can't go further until you do. Sign in once and say it again.`, loginWall: true };
    return r;
  },
  async open_app({ name }, ctx) {
    const n = String(name || '').trim(); if (!n) return { handled: false };
    const q = await quickCommand(`open ${n}`, { storageKey: ctx.storageKey });
    return q?.handled ? q : runPc(`open ${n}`, ctx.storageKey);
  },
  async close_app({ name }, ctx) { const n = String(name || '').trim(); return n ? runPc(`close ${n}`, ctx.storageKey) : { handled: false }; },
  async media_control({ action }, ctx) {
    const phrase = { pause: 'pause', resume: 'resume', next: 'next', previous: 'previous', fullscreen: 'full screen', exit_fullscreen: 'exit full screen', forward: 'forward 10 seconds', back: 'rewind 10 seconds', like: 'like it' }[action];
    if (!phrase) return { handled: false };
    if (await browserUp()) {
      const rx = parseReflex(phrase);
      if (rx) { const r = await runReflex(rx).catch(() => null); if (r?.handled && r.ok) return r; }
    }
    // Nothing playing in the browser: the PC's media keys (Spotify, any player).
    const key = { pause: 'pause', resume: 'resume', next: 'next track', previous: 'previous track' }[action];
    return key ? runPc(key, ctx.storageKey) : { handled: true, ok: false, message: 'Nothing is playing in my browser.' };
  },
  async volume({ action, level }, ctx) {
    const phrase = action === 'set' ? `set volume to ${Math.max(0, Math.min(100, Number(level) || 0))}` : { up: 'volume up', down: 'volume down', mute: 'mute', unmute: 'unmute' }[action];
    return phrase ? runPc(phrase, ctx.storageKey) : { handled: false };
  },
  async brightness({ action, level }, ctx) {
    const phrase = action === 'set' ? `set brightness to ${Math.max(0, Math.min(100, Number(level) || 0))}` : { up: 'brightness up', down: 'brightness down' }[action];
    return phrase ? runPc(phrase, ctx.storageKey) : { handled: false };
  },
  async browser({ action }) {
    if (!(await browserUp())) return { handled: true, ok: false, message: 'My browser is not open.' };
    const phrase = { scroll_down: 'scroll down', scroll_up: 'scroll up', top: 'scroll to top', bottom: 'scroll to bottom', back: 'go back', forward: 'go forward', reload: 'reload', close_tab: 'close this tab' }[action];
    const rx = phrase && parseReflex(phrase);
    if (!rx) return { handled: false };
    return (await runReflex(rx).catch(() => null)) || { handled: false };
  },
  async click({ target, action = 'click' }) {
    const t = String(target || '').trim().replace(/^(?:click|press|tap)\s+(?:on\s+)?/i, ''); if (!t) return { handled: false };
    // Sammy's own browser in front: click inside the page (it knows the page's links and buttons). Anything else: the real screen.
    const [fg, up] = action === 'click' ? await Promise.all([foregroundProcess(), browserUp()]) : ['', false];
    if (fg === 'electron' && up) {
      const r = await clickWhatIMean(`click ${t}`).catch(() => null);
      if (r?.handled) return r;
    }
    return screenAct({ target: t, action });
  },
  async screen_task({ goal, app }, ctx) {
    if (isFromPhone() && (soundsLikeCutOff(goal) || soundsLikeCutOff(ctx?.userGoal))) return { handled: true, ok: false, message: CUTS_OFF };
    const g = String(goal || '').trim(); if (!g) return { handled: false };
    const appName = String(app || '').trim();
    // Sending, buying or deleting goes through the planner, which asks first.
    if (screenGoalNeedsYes(g)) return { handled: false, route: 'planner', goal: g };
    const go = async () => {
      // The app must be the window in front before anything is touched (2026-12-07: Paint was behind, the model pressed Win).
      // Best effort: the loop itself opens or switches to the app it needs when this did not manage to.
      if (appName) await frontApp(appName, ctx?.storageKey).catch(() => false);
      // The one desktop agent: the app's own controls (fast, exact), a screenshot only where Windows names nothing.
      const { doOnScreen } = await import('./screenTask.js');
      const d = await doOnScreen(g, { ask: (m) => say(m, { timeoutMs: 6000, budgetMs: 10000 }) }).catch(() => null);
      if (d) return { handled: true, ok: d.ok, message: d.message };
      const { runVisionGoal } = await import('../visionLoop.js');
      const r = await runVisionGoal(g, { maxSteps: 10, storageKey: ctx?.storageKey }).catch((e) => ({ ok: false, message: `That stopped: ${String(e?.message || e).slice(0, 80)}` }));
      return { handled: true, ok: Boolean(r?.ok), message: String(r?.message || (r?.ok ? 'Done.' : 'I could not finish that on the screen.')) };
    };
    // The goal is the model's restatement. A change the user never mentioned is asked about, not done (found live
    // 2026-11-12: "get to the Display settings page" became a goal that switched Night light on).
    const extra = beyondRequest(g, ctx?.userGoal);
    if (extra) {
      pending.set(String(ctx?.storageKey || 'local'), { at: Date.now(), ask: g, run: go });
      return { handled: true, ok: false, ask: true, message: `Should I ${g.charAt(0).toLowerCase()}${g.slice(1).replace(/[.!]+$/, '')}? Say yes to go ahead.` };
    }
    return go();
  },  async pc({ action }, ctx) {
    const phrase = { screenshot: 'take a screenshot', lock: 'lock the computer', show_desktop: 'show desktop', minimize: 'minimize this window', maximize: 'maximize this window' }[action];
    return phrase ? runPc(phrase, ctx.storageKey) : { handled: false };
  },
  // A real screenshot read by a vision model, with the windows Windows says are open (2026-12-07: "what are you seeing"
  // was answered from the hidden browser tab's title, describing a Google search while the desktop was showing).
  async now_playing() {
    const r = await nowPlaying().catch(() => null);
    return r?.ok ? { handled: true, ok: true, answered: true, message: r.message } : { handled: true, ok: false, message: 'I could not check what is playing.' };
  },
  async look_at_screen({ question }) {
    const q = String(question || '').trim() || 'What is on the screen?';
    const r = await describeScreen(`${q} Answer in plain sentences (no markdown), at most 3.`).catch(() => null);
    if (!r?.ok) return { handled: true, ok: false, message: r?.message || 'I could not look at the screen just now.' };
    return { handled: true, ok: true, answered: true, message: String(r.message).trim() };
  },
  async pc_command({ command }, ctx) {
    const c = String(command || '').trim().replace(/[.!]+$/, '');
    if (!c || c.length > 140) return { handled: false };
    // Read-only answers (battery, network) come back as text; everything else runs through the same policy gate as always.
    const r = await runPc(c, ctx.storageKey);
    // No direct action for it ("show hidden files", "rename this file"): do it on the screen like a person, never hand it to a
    // path that answers in words (2026-12-07: "press shift" got a made-up reply that way).
    return r?.handled ? r : RUN.screen_task({ goal: c }, ctx);
  },
  async radio({ device, state }, ctx) {
    if (device === 'wifi' && state === 'off') {
      // Done straight away (the user's rule: no second yes). Wi-Fi off also cuts Sammy's hearing: voice goes through online
      // Whisper (the offline Vosk engine only spots "Hey Sammy"). Only TYPED "wifi on" works offline, so say so honestly.
      const r = await setRadio('wifi', 'off');
      return r?.ok ? { ...r, message: `${r.message} I can't hear you without internet; turn it back on from the taskbar, or type "wifi on" to me.` } : r;
    }
    return setRadio(device, state === 'on' || state === 'off' ? state : undefined);
  },
  // Saved means READ BACK: a model once answered "noted" to the user's family names and kept nothing.
  async remember({ fact }, ctx) { return rememberFact(fact, ctx.storageKey); },
  async live_answer({ question }) { return { handled: false, route: 'answer', goal: String(question || '') }; },
  async deep_task({ goal }) { return { handled: false, route: 'planner', goal: String(goal || '') }; },
  async ignore() { return { handled: true, ok: true, silent: true, message: '' }; },
};

// --- Facts a model must never answer from memory. Seen live 2026-12-07 on the fallback model: "bitcoin ka price kya hai" ->
// "$67,500" (the live price was $46,932), "battery kitni hai" -> "85%" and "bluetooth on hai kya" -> "Haan", all without
// a tool. A text reply about these is thrown away and the fact is fetched. Pure routing; tested.
const DEVICE_FACTS = [
  [/\b(battery|charging)\b/i, { pc: 'battery status' }],
  [/\bbluetooth\b/i, { radio: 'bluetooth' }],
  [/\b(wi-?fi|wifi|internet)\b/i, { radio: 'wifi' }],
  [/\b(volume|awaa?z)\b/i, { pc: 'what is the volume' }],
  [/\bbrightness\b/i, { pc: 'what is the brightness' }],
  [/\b(storage|disk space|free space|space left)\b/i, { pc: 'storage' }],
  [/\bram\b/i, { pc: 'how much ram' }],
];
const LIVE_FACTS = [
  [/\b(weather|mausam|temperature|tapmaan|garmi|thand|baarish|barish|rain|humidity|aqi|pollution)\b/i, 'weather'],
  [/\b(bitcoin|btc|ethereum|eth|crypto|solana|dogecoin|doge|xrp)\b/i, 'crypto'],
  [/\b(dollar|usd|rupee|rupaye|inr|euro|pound|dirham|exchange rate)\b/i, 'forex'],
  [/\b(score|match|cricket|ipl|wicket)\b/i, 'other'],
  [/\b(news|khabar|headlines?)\b/i, 'news'],
  [/\b(price|rate|bhav|daam|kitne ka|share|stock|sensex|nifty|petrol|diesel|gold|silver|sona|chandi)\b/i, 'other'],
];
/** A text reply that claims something was done, to a request to do something: the model did nothing. Seen live 2026-12-07:
 *  "notepad band karo" -> "Notepad band kar diya. ✅" with no tool call, and Notepad still open. Pure; tested. */
export function claimsUndoneAction(goal, reply) {
  const asked = /\b(open|close|kholo|khol|band|bandh|chalao|chala|bajao|play|pause|stop|start|launch|set|turn|mute|unmute|badha|badhao|kam|lock|delete|send|bhejo|type|likho|minimi[sz]e|maximi[sz]e)\b/i.test(String(goal || ''));
  const claims = /(kar diya|kar di\b|kar dia|ho gaya|ho gya|khol diya|band kar|chala diya|laga diya|\bdone\b|\bopened\b|\bclosed\b|\bstarted\b|\bplaying\b|\bpaused\b|set to|turned (on|off)|✅)/i.test(String(reply || ''));
  return asked && claims;
}

/** A request that is only device-state questions ("battery kitni hai aur bluetooth on hai kya"): each part with what to check,
 *  so it is answered from the real source with no model call. null when any part is a command or not a device question. Pure. */
export function deviceQuestions(text) {
  const parts = String(text || '').split(/[.?!]+\s+|\s+(?:and then|aur|and|or|ya|phir|then)\s+/i).map((p) => p.trim()).filter(Boolean);
  const out = [];
  for (const p of parts) {
    const need = mustLookUp(p);
    if (!need?.device) return null;
    if (!/\b(kya|kitn[aie]|kaisa|kaisi|status|level|what|how much|is|are|hai)\b|\?/i.test(p)) return null;
    if (/\b(karo|kar do|kardo|chalu|band|bandh|turn|switch|set|enable|disable|open|close|kholo|badha|badhao|kam|mute|unmute|laga|up|down)\b/i.test(p)) return null;
    out.push([p, need]);
  }
  return out.length ? out : null;
}

export function mustLookUp(text) {
  const t = String(text || '');
  for (const [rx, how] of DEVICE_FACTS) if (rx.test(t)) return { device: how };
  for (const [rx, kind] of LIVE_FACTS) if (rx.test(t)) return { live: kind };
  return null;
}
async function lookUp(g, need, storageKey) {
  if (need.device) {
    const r = need.device.radio ? await setRadio(need.device.radio) : await runPc(need.device.pc, storageKey);
    if (!r?.handled) return null;
    const card = r.card || actionCard(r);
    return { ...r, card, message: (r.ok && sayCard(card)) || r.message };   // "Battery is at 100% and charging.", not the raw tool line
  }
  const lo = {};
  const a = await liveAnswer({ question: g, kind: need.live, query: need.live === 'crypto' || need.live === 'forex' ? g : undefined }, g, lo).catch(() => '');
  return a ? { handled: true, ok: true, answered: true, message: a, tools: ['live_answer'], ...(lo.card ? { card: lo.card } : {}) } : null;
}

/** "Spotify, YouTube, Netflix, Discord, Telegram." - three or more short comma-separated names and no verb: heard from a
 *  video, not said to Sammy (it opened five apps once, 2026-12-06). Decided without a model call. */
export function isBareList(text) {
  const parts = String(text || '').replace(/[.!?]+$/, '').split(/\s*,\s*/).filter(Boolean);
  if (parts.length < 3) return false;
  if (/\b(open|close|play|start|launch|search|kholo|khol|chalao|chala|band|karo|kar|and|aur|then|phir|pause|resume|stop|next|skip|mute|unmute|volume|lock|up|down|scroll|back)\b/i.test(text)) return false;
  return parts.every((p) => p.split(/\s+/).length <= 2);
}

/**
 * The brain's entry point. Returns
 *   { handled:true, ok, message, ask?, silent? }          done (or asked a question)
 *   { handled:false, route:'answer'|'planner', goal }      hand to the research path / the planner, with a clear goal
 *   { handled:false }                                       models unavailable or nothing sensible: old path as before
 */
export async function brainCommand(goal, { storageKey, turns = [], retried = false, step = false } = {}) {
  const t0 = Date.now();
  const done = (r) => ({ card: r.silent ? null : actionCard(r), ...r, brain: true, ms: Date.now() - t0 });
  const g = String(goal || '').trim();
  if (!g) return { handled: false };

  // A yes/no to the question asked a moment ago.
  const key = String(storageKey || 'local');
  const p = pending.get(key);
  if (p && Date.now() - p.at < 2 * 60_000) {
    if (p.send && YES.test(g) && !SEND_YES.test(g)) return done({ handled: true, ok: false, ask: true, message: 'Not sent yet. Say yes to go ahead.' });
    if (p.send ? SEND_YES.test(g) : YES.test(g)) {
      pending.delete(key);
      const r = await p.run();
      if (r?.needsSendConfirm) return done(askToSend(r, storageKey));
      return done({ handled: true, ok: Boolean(r?.ok), message: r?.message || (r?.ok ? 'Done.' : 'That did not work.') });
    }
    if (NO.test(g)) { pending.delete(key); return done({ handled: true, ok: true, message: 'Okay, I left it.' }); }
  }
  if (p) pending.delete(key);
  // Drawing has its own path: the screen helper cannot draw (Paint's canvas has no controls).
  const art = drawRequest(g);
  if (art) return done(await RUN.draw_picture({ subject: art.subject, from_screen: art.fromScreen }));
  // A WhatsApp message with a clear person and words is drafted directly; no model guess can turn it into a search.
  const msg = messagingRequest(g);
  if (msg?.to) {
    const r = await runPc(`send a message to ${msg.to} on whatsapp saying ${msg.text}`, storageKey);
    if (r.handled) return done(r);
  }
  // A bare "yes" / "okay" with no question on the table starts nothing (it used to start a new planner run each time).
  const last = turns[turns.length - 1];
  // After something that did not happen, say so: "Okay." would sound like it was approved.
  if (YES.test(g) && !/\?\s*$/.test(String(last?.summary || ''))) {
    if (last && last.ok === false) return done({ handled: true, ok: false, message: 'I have not done that. Approve it in the Sammy window, or tell me the whole request again.' });
    return done({ handled: true, ok: true, message: 'Okay.' });
  }

  // Several steps in one breath: each is done in turn, so none is lost.
  const steps = !step && stepsFor(g, splitChain);
  if (steps) {
    const r = await runSteps(steps, async (part, _i, before) => {
      const q = await quickCommand(part, { storageKey, guess: false }).catch(() => ({ handled: false }));
      if (q.handled && (q.ok || q.ask || q.partial)) return q;
      return brainCommand(part, { storageKey, turns: [...turns, ...before], step: true });
    });
    return r.handled ? done(r) : r;
  }

  const answer = instantAnswer(g.toLowerCase());
  if (answer) return done({ handled: true, ok: true, answered: true, message: answer });
  if (isBareList(g)) return done({ handled: true, ok: true, silent: true, message: '' });

  // Device-state questions need no model: read the real state (~0.3-1 s) and show it.
  const dq = deviceQuestions(g);
  if (dq) {
    const rs = (await Promise.all(dq.slice(0, 3).map(([p, n]) => lookUp(p, n, storageKey).catch(() => null)))).filter((r) => r?.handled);
    if (rs.length) {
      return done({ handled: true, ok: rs.every((r) => r.ok), message: rs.map((r) => r.message).join(' '), grounded: true, tools: ['lookup'],
        card: stepsCard(rs.map((r) => r.card || actionCard(r))) });
    }
  }

  const recalled = recallAnswer(g, turns);
  if (recalled) return done({ handled: true, ok: true, answered: true, grounded: true, message: recalled });

  let facts = [];
  if (aboutMe(g)) facts = await import('../../memory/memoryManager.js').then((m) => m.getLearnedFacts(key)).catch(() => []);
  let plan;
  try { plan = await think(buildMessages(g, { turns, screen: await screenLine(), facts })); }
  catch { return { handled: false }; }

  // "awaz kam kar aur notepad khol": the fallback model (gpt-oss-120b) returns only the first action, and asking again
  // does not help (tried, 2026-12-07). So the part after the joining word is decided on its own and added. Skipped for
  // tools whose own argument may contain "and" (a song, a search, a task).
  if (plan.calls.length === 1 && !/^(play_media|web_search|deep_task|live_answer|pc_command|remember|ignore)$/.test(plan.calls[0].name)) {
    const tail = g.split(/\s+(?:aur|and|then|phir|uske baad)\s+/i).slice(1).join(' and ').trim();
    if (tail.split(/\s+/).length >= 2) {
      const more = await think(buildMessages(tail)).catch(() => null);
      const extra = (more?.calls || []).filter((c) => !/^(ignore|deep_task|live_answer)$/.test(c.name));
      if (extra.length && !(extra.length === 1 && extra[0].name === plan.calls[0].name && JSON.stringify(extra[0].args) === JSON.stringify(plan.calls[0].args))) plan = { ...plan, calls: [...plan.calls, ...extra] };
    }
  }
  if (!plan.calls.length) {
    if (!plan.text) return { handled: false };
    // Some models write the tool call as text ('{"type":"ignore"}'). Never read JSON aloud.
    if (/^\s*[{[]/.test(plan.text)) {
      if (/\bignore\b/i.test(plan.text)) return done({ handled: true, ok: true, silent: true, message: '' });
      return { handled: false };
    }
    if (claimsRemembered(plan.text)) {
      if (/\b(remember|my|naa|mera|meri)\b/i.test(g) && !isPlainQuestion(g)) return done({ ...(await rememberFact(g, storageKey)), provider: plan.provider });
      return done({ handled: true, ok: false, message: "I haven't saved anything. Say 'remember that' and the detail.", provider: plan.provider });
    }
    const need = mustLookUp(g);
    if (need) {
      // "battery kitni hai aur bluetooth on hai kya": each part is its own fact.
      const parts = g.split(/\s+(?:aur|and|or|ya|phir)\s+/i).map((p) => [p, mustLookUp(p)]).filter(([, n]) => n);
      if (parts.length > 1) {
        const rs = (await Promise.all(parts.slice(0, 3).map(([p, n]) => lookUp(p, n, storageKey).catch(() => null)))).filter((r) => r?.handled);
        if (rs.length) {
          return done({ handled: true, ok: rs.every((r) => r.ok), message: rs.map((r) => r.message).join(' '), provider: plan.provider, grounded: true,
            card: stepsCard(rs.map((r) => r.card || actionCard(r))) });
        }
      }
      const r = await lookUp(g, need, storageKey).catch(() => null);
      if (r?.handled) return done({ ...r, provider: plan.provider, grounded: true });
      // No source answered: say so rather than read out a remembered number.
      return done({ handled: true, ok: false, message: 'I could not check that right now.', provider: plan.provider });
    }
    if (claimsUndoneAction(g, plan.text)) {
      // Usually the recent turns misled it (an earlier "band kar diya" gets copied). Decide once more without them; if it still
      // only talks, hand it on rather than report a success that never happened.
      if (!retried) return brainCommand(g, { storageKey, turns: [], retried: true });
      return { handled: false };
    }
    // The voice reads English letters only: a Telugu- or Devanagari-script answer is asked for again (2026-12-07).
    if (/[\u0900-\u097F\u0C00-\u0C7F]/.test(plan.text)) {
      const again = await think([...buildMessages(g, { turns }), { role: 'system', content: 'Answer again in English letters only, in at most 2 short sentences: the voice cannot read Telugu or Devanagari script.' }]).catch(() => null);
      if (again?.text && !/[\u0900-\u097F\u0C00-\u0C7F]/.test(again.text)) plan = { ...plan, text: again.text };
    }
    if (foreignReply(g, plan.text)) return done({ handled: true, ok: true, answered: true, message: "Sorry, I didn't catch that. Say it again?", provider: plan.provider });
    return done({ handled: true, ok: true, answered: true, message: plan.text, provider: plan.provider });
  }
  // Many actions from a sentence with no joining word is a list overheard from a video ("Spotify, YouTube, Netflix, Discord,
  // Telegram" opened five things in a test, 2026-12-06), not a request: stay quiet.
  const opens = plan.calls.filter((c) => /^(open_app|open_website|play_media|close_app)$/.test(c.name)).length;
  if (opens >= 3 && !/\b(and|aur|then|phir|also|bhi|plus)\b/i.test(g) && !isCommandChain(g)) return done({ handled: true, ok: true, silent: true, message: '' });
  // A question answered by DOING something is a guess dressed as an answer: "what did I open last" opened the task
  // switcher (2026-12-07). Plain questions (not "can you open...") get words instead: what it knows, or that it doesn't.
  const reads = (c) => c.name === 'pc_command' && /\b(?:status|battery|charge|network|connected|storage|disk|ram|memory|cpu|ip address|uptime|time|date)\b/i.test(String(c.args?.command || '')) && !/^(?:open|close|start|launch|switch|turn|set|run)\b/i.test(String(c.args?.command || '').trim());
  if (isPlainQuestion(g) && plan.calls.every((c) => DOING.test(c.name) && !reads(c))) {
    const a = await say([...buildMessages(g, { turns }), { role: 'system', content: 'This is a question: do not act. Answer in at most 2 short sentences in English letters from the conversation above. If you cannot know it, say so plainly and say what you can check instead (what is on the screen, what is playing).' }]).catch(() => '');
    return done({ handled: true, ok: true, answered: true, message: a || "I don't keep track of that. I can tell you what's on the screen or what's playing.", provider: plan.provider });
  }
  // A hand-off anywhere in the plan hands over the whole request (the planner does it end to end).
  const handoff = plan.calls.find((c) => c.name === 'deep_task' || c.name === 'live_answer');
  if (handoff?.name === 'live_answer') {
    const lo = {};
    const a = await liveAnswer(handoff.args || {}, g, lo).catch(() => '');
    if (a) return done({ handled: true, ok: true, answered: true, message: a, provider: plan.provider, tools: ['live_answer'], ...(lo.card ? { card: lo.card } : {}) });
  }
  if (handoff) { const r = await RUN[handoff.name](handoff.args || {}); return { ...r, goal: r.goal || g, brain: true, ms: Date.now() - t0, provider: plan.provider }; }

  const msgs = []; const cards = []; let ok = true;
  for (const [i, c] of plan.calls.slice(0, MAX_STEPS).entries()) {
    // Let a just-opened page or app settle; longer before acting on the screen, so the new window is the one in front.
    if (i) await sleep(/^(open_app|open_website)$/.test(plan.calls[i - 1].name) && /^(screen_task|click)$/.test(c.name) ? 1500 : 300);
    const r = await RUN[c.name](c.args || {}, { storageKey, userGoal: g }).catch((e) => ({ handled: true, ok: false, message: `That failed: ${String(e?.message || e).slice(0, 80)}` }));
    if (r?.silent) return done(r);
    if (!r?.handled) {
      if (!msgs.length) return { handled: false };            // nothing done yet: let the old path try the whole request
      msgs.push(`I couldn't do the ${c.name.replace(/_/g, ' ')} part.`); cards.push({ type: 'error', text: msgs[msgs.length - 1] }); ok = false; break;
    }
    if (r.message) msgs.push(r.message);
    cards.push(r.card || actionCard({ message: r.message, ok: r.ok, ask: r.ask, answered: r.answered, tool: c.name, args: c.args || {} }));
    if (r.ask) return done({ handled: true, ok: false, ask: true, message: msgs.join(' ') });
    if (!r.ok) { ok = false; break; }
  }
  const card = cards.length > 1 ? stepsCard(cards) : cards[0];
  return done({ handled: true, ok, message: msgs.join(' ') || 'Done.', provider: plan.provider, tools: plan.calls.map((c) => c.name), ...(card ? { card } : {}) });
}
