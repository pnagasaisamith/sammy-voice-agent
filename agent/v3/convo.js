// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/convo.js — SAMMY'S SHORT-TERM MEMORY AND "WHAT IS ON SCREEN RIGHT NOW".
//
// The bug this fixes: every mission used to start from nothing but the user's current sentence. "Go back", "do it again", "the
// next one", "like it", "that one" have nothing to refer to, so the planner guessed — it once played a SONG called "go back".
//
// Two inputs are now given to the planner with every goal (see buildContext):
//   1. the last few things you asked and what actually happened (per user, kept for 24 hours, saved ONLY in your own Sammy folder
//      on this PC — %LOCALAPPDATA%\\Sammy\\conversation.json — so it survives a restart; nothing is sent anywhere by this module);
//   2. the live state of the browser tab: the page title/address and, if a video is on screen, its position and play state.
// Plus a few plain rules for resolving short or pronoun commands against those two things.
// ─────────────────────────────────────────────────────────────────────────────

import fs from 'fs';
import os from 'os';
import path from 'path';

const TTL_MS = 24 * 3_600_000;
const KEEP = 20;
const turns = new Map();                                    // storageKey -> [{ goal, summary, ok, url, title, tools, at }]
let loaded = false;
const file = () => process.env.SAMMY_CONVO_FILE || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Sammy', 'conversation.json');
function load() {
  if (loaded) return; loaded = true;
  try { const j = JSON.parse(fs.readFileSync(file(), 'utf8')); for (const [k, v] of Object.entries(j || {})) if (Array.isArray(v)) turns.set(k, v.filter((x) => x && Date.now() - x.at < TTL_MS).slice(-KEEP)); } catch { /* none yet */ }
}
function save() {
  try { const f = file(); fs.mkdirSync(path.dirname(f), { recursive: true }); const o = {}; for (const [k, v] of turns) o[k] = v; const tmp = f + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(o), { mode: 0o600 }); fs.renameSync(tmp, f); } catch { /* unwritable: memory still works for this run */ }
}
/** Test hook: forget what is loaded in memory (the file stays), so the next read comes from disk. */
export function _dropMemoryCache() { turns.clear(); loaded = false; }

export function rememberTurn(key, t) {
  load();
  const k = String(key || 'local'); const list = (turns.get(k) || []).filter((x) => Date.now() - x.at < TTL_MS);
  list.push({
    goal: String(t.goal || '').slice(0, 400), summary: String(t.summary || '').replace(/\s+/g, ' ').slice(0, 400), ok: t.ok !== false,
    url: t.url ? String(t.url).slice(0, 300) : null, title: t.title ? String(t.title).slice(0, 160) : null, tools: (t.tools || []).slice(0, 10),
    entities: (t.entities || []).slice(0, 5), at: Date.now(),
  });
  turns.set(k, list.slice(-KEEP)); save();
}
export const recentTurns = (key) => { load(); return (turns.get(String(key || 'local')) || []).filter((x) => Date.now() - x.at < TTL_MS); };
export const forgetTurns = (key) => { load(); if (key == null) turns.clear(); else turns.delete(String(key)); save(); };

/** Best-effort, never slow: the active tab's page and any video. null when there is no browser to look at. */
export async function liveScreen({ timeoutMs = 1500 } = {}) {
  const work = (async () => {
    const { cdpAvailable, cdpEvaluate } = await import('../computer/cdpAutomation.js');
    if (!(await cdpAvailable())) return null;
    const page = await cdpEvaluate(`() => ({ url: location.href, title: document.title, canBack: history.length > 1 })`).catch(() => null);
    if (!page) return null;
    let media = null; try { const { mediaState } = await import('./media.js'); const m = await mediaState(); if (m?.ok) media = { t: m.t, d: m.d, paused: m.paused, muted: m.muted }; } catch { /* no video */ }
    return { ...page, media };
  })();
  return Promise.race([work.catch(() => null), new Promise((r) => setTimeout(() => r(null), timeoutMs))]);
}

const ago = (ms) => { const s = Math.round(ms / 1000); return s < 90 ? `${s}s ago` : `${Math.round(s / 60)} min ago`; };
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

/** The block appended to the planner's instructions. Pure given its inputs (tested). */
export function renderContext({ turns: ts = [], screen = null, now = Date.now() } = {}) {
  const lines = ['', '── WHAT YOU KNOW ABOUT THIS CONVERSATION (use it to understand short or pronoun commands) ──'];
  if (ts.length) {
    lines.push('Recent requests, oldest first:');
    // capped (5 turns, clipped fields): this block is sent with every request, and uncapped summaries were thousands of tokens
    const cut = (s, n) => { const x = String(s ?? '').replace(/\s+/g, ' ').trim(); return x.length > n ? x.slice(0, n - 1) + '…' : x; };
    for (const t of ts.slice(-5)) lines.push(`- (${ago(now - t.at)}) "${cut(t.goal, 80)}" → ${t.ok ? 'done' : 'did NOT work'}${t.summary ? `: ${cut(t.summary, 100)}` : ''}${t.tools?.length ? ` [tools: ${t.tools.slice(0, 4).join(', ')}]` : ''}${t.entities?.length ? ` [about: ${cut(t.entities.slice(0, 3).join(', '), 60)}]` : ''}`);
    const lastOk = [...ts].reverse().find((t) => t.ok);
    if (lastOk) lines.push(`Last successful action: "${cut(lastOk.goal, 80)}"${lastOk.url ? ` on ${cut(lastOk.title || lastOk.url, 60)}` : ''}`);
  } else lines.push('No earlier requests in this conversation.');
  if (screen) {
    lines.push(`The browser is showing: "${screen.title || '(untitled)'}" — ${screen.url}`);
    if (screen.media) lines.push(`A video/audio player on that page is ${screen.media.paused ? 'PAUSED' : 'PLAYING'}${screen.media.d ? ` at ${mmss(screen.media.t)} of ${mmss(screen.media.d)}` : ''}${screen.media.muted ? ', muted' : ''}.`);
    if (screen.canBack) lines.push('The browser has history (back is possible).');
  } else lines.push('No browser page is open right now.');
  lines.push(
    'How to read the user\'s words:',
    '- Short or pronoun commands ("go back", "do it again", "the next one", "that one", "like it", "close it", "play it", "no, the other one", "undo that") refer to the recent requests and the page above. Resolve them against that; never treat them as a topic to search for or a title to play.',
    '- "go back" / "back" = go BACK A PAGE in the browser (browser_back), exactly like the Back button. It is only a media command when the user clearly says so: "rewind", "back 10 seconds", "previous song", "previous video", "skip back".',
    '- "next" / "previous" mean the next/previous item of whatever was just being used (a reel or Short = feed_step, a playlist = the next track, a page of results = the next page). Use the last request and the page to decide.',
    '- "again" / "do that again" / "one more time" repeats the last request that worked. "Stop" / "pause" act on what is playing now.',
    '- "it" / "this" / "that" = the thing from the last request or the thing on screen. "Open it" after searching = open the top result. "Save it" after a video = save this video. "Share it" = share what is on screen.',
    '- "no" / "not that" / "wrong one" / "the other one" = the last action picked the wrong item. Try the next candidate or ask which one.',
    '- If a command is genuinely ambiguous and a wrong guess would be annoying or irreversible, ask ONE short question instead of guessing. If it is cheap and reversible, do the most likely thing and say what you did.',
  );
  return lines.join('\n');
}

export async function buildContext(key) {
  const [screen] = await Promise.all([liveScreen().catch(() => null)]);
  return renderContext({ turns: recentTurns(key), screen });
}
