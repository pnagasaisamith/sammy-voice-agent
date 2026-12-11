// agent/v3/quick.js — THE INSTANT LANE.
//
// Everyday commands ("play alfaaz", "pause", "full screen", "volume up",
// "open whatsapp", "go to amazon") have one obvious way to do them. Sending
// them through the planner costs seconds per step for nothing. This does them
// directly — in Sammy Browser's current tab or on the PC — and verifies the
// outcome where it can. Anything it does not recognise returns
// { handled: false } and goes to the full mission planner.

import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { parseKeyCombo, detectActions, runAction, SITES, startAppId, searchUserFiles, ps } from '../actionEngine.js';
import { cdpNavigate, cdpEvaluate, cdpPage, cdpAvailable } from '../computer/cdpAutomation.js';
import { MEDIA_PROBE } from './claimCheck.js';
import { clickWhatIMean } from './pointAt.js';
import { parseReflex, runReflex } from './reflex.js';
import * as B from './browser.js';
import { parseRadio, setRadio } from './radio.js';
import { messagingRequest } from './messaging.js';
import { commandSentences, MAX_STEPS } from './chain.js';
import { drawRequest } from './draw.js';
import { mediaCard, cleanTitle, actionCard, stepsCard } from './cards.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (s) => String(s || '').trim().replace(/^(hey\s+)?sammy[,\s]+/i, '').replace(/\s*\b(please|pls|bro|man|dude|yaar|bhai|boss|anna|bava|sir|ji|now)\b\s*/gi, ' ').replace(/[.!?]+$/, '').replace(/\s{2,}/g, ' ').trim();

// Generic asks with no title: answered with a question, never a junk search.
const GENERIC_MEDIA = /^(?:a|an|some|any|the|me|something|nice|good|random)?\s*(?:song|songs|music|video|videos|movie|something)?$/i;
// Providers other than YouTube are the planner's job (apps, logins, catalogs).
const OTHER_PROVIDER = /\b(?:on|in)\s+(spotify|jio\s*saavn|saavn|gaana|wynk|apple music|amazon music|prime( video)?|netflix|hotstar|jio\s*hotstar|zee5|sony\s*liv)\b/i;

async function pressKey(key, code, keyCode) {
  for (const type of ['keyDown', 'keyUp']) await cdpPage('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode });
}

// Full screen as a real user gesture: the player's own button, else the video element.
async function goFullscreen() {
  await cdpPage('Runtime.evaluate', { userGesture: true, awaitPromise: true, expression: `(async () => { const b = document.querySelector('.ytp-fullscreen-button'); if (b && !document.fullscreenElement) { b.click(); return 'button'; } const v = document.querySelector('video'); if (v && !document.fullscreenElement) { await v.requestFullscreen(); return 'video'; } return 'none'; })()` });
}

async function media() { try { return await cdpEvaluate(MEDIA_PROBE); } catch { return null; } }

async function waitFor(fnSource, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await cdpEvaluate(fnSource).catch(() => null);
    if (v || Date.now() > end) return v;
    await sleep(120);
  }
}

/** Of the top results, the first whose title is in the request's script: "tum hi ho" typed in English letters should not get
 *  a Devanagari lyric video (2026-12-07) when the official one is next in the list. Pure; tested. */
export function pickVideo(found, query) {
  const list = (found || []).filter((v) => v?.id);
  const deva = (s) => /[\u0900-\u097F]/.test(String(s || ''));
  if (!deva(query)) { const latin = list.find((v) => !deva(v.name)); if (latin) return latin; }
  return list[0] || null;
}

/** play <title> [on youtube] [in full screen] — YouTube in the current tab, playback verified. */
// First real video id for a search, read from YouTube's results data without
// rendering the page (~0.5s instead of a full page load). Null on any failure.
async function youtubeFirstVideo(title) {
  try {
    const r = await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(title)}&hl=en`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36', 'Accept-Language': 'en' },
      signal: AbortSignal.timeout(4000),
    });
    const html = await r.text();
    const m = html.match(/var ytInitialData = (\{.*?\});<\/script>/s);
    if (!m) return null;
    const found = []; const seen = new Set();
    (function walk(o) { if (found.length >= 3 || !o || typeof o !== 'object' || seen.has(o)) return; seen.add(o);
      if (o.videoRenderer?.videoId) { found.push({ id: o.videoRenderer.videoId, name: o.videoRenderer.title?.runs?.[0]?.text || null }); return; }
      for (const k in o) { if (k === 'adSlotRenderer' || k === 'reelShelfRenderer') continue; walk(o[k]); } })(JSON.parse(m[1]).contents);
    return pickVideo(found, title);
  } catch { return null; }
}

export async function playOnYouTube(title, full) {
  const fast = await youtubeFirstVideo(title);
  if (fast) return startWatch(`https://www.youtube.com/watch?v=${fast.id}`, title, full, fast.name);
  await cdpNavigate(`https://www.youtube.com/results?search_query=${encodeURIComponent(title)}`, 'domcontentloaded');
  // First real video result: not an ad, not a Short, not a channel/playlist.
  // YouTube ships its results as data (ytInitialData) — read the first real
  // videoRenderer from it instead of depending on the page's changing markup.
  // Ads are adSlotRenderer and Shorts are reelShelfRenderer, so neither matches.
  const href = await waitFor(`() => {
    const d = window.ytInitialData; if (!d) return null;
    const seen = new Set(); let id = null;
    (function walk(o) { if (id || !o || typeof o !== 'object' || seen.has(o)) return; seen.add(o);
      if (o.videoRenderer && o.videoRenderer.videoId) { id = o.videoRenderer.videoId; return; }
      for (const k in o) { if (k === 'adSlotRenderer' || k === 'reelShelfRenderer') continue; walk(o[k]); } })(d.contents);
    return id ? 'https://www.youtube.com/watch?v=' + id : null;
  }`, 6000);
  if (!href) return { handled: true, ok: false, message: `I searched YouTube for "${title}" but no playable video showed up.` };
  return startWatch(href, title, full);
}

async function startWatch(href, title, full, knownName = null) {
  await cdpNavigate(href, 'none');
  B.showBrowser().catch(() => false);          // bring the video on screen while it starts
  let m = null;
  const gesturePlay = () => cdpPage('Runtime.evaluate', { userGesture: true, awaitPromise: true, expression: `(async () => { const v = document.querySelector('video'); if (v && v.paused) { try { await v.play(); } catch {} } return !!v; })()` }).catch(() => null);
  // The player is up in ~1.2 s, but the first video data can take 5 s more to arrive (measured 2026-12-06). Once the player is
  // running (not paused, no error) the answer is given; the sound follows by itself. Silence for 8 s felt broken.
  // Timed by the clock, one light check per round: while YouTube loads, its page is busy and each check costs ~0.5 s, so a
  // count of rounds (the old loop) stretched to 5-7 s.
  let starting = null; let pressed = 0;
  const t0 = Date.now();
  const LIGHT = `() => { const v = document.querySelector('video'); if (!v || !/watch|shorts/.test(location.pathname)) return { has: false };
    return { has: true, playing: !v.paused && v.readyState >= 3 && v.currentTime > 0, running: !v.paused && !v.error, paused: v.paused, title: document.title || '' }; }`;
  while (Date.now() - t0 < 5000) {
    await sleep(150);
    const s = await cdpEvaluate(LIGHT).catch(() => null);
    const el = Date.now() - t0;
    if (s?.playing) { m = { playing: true, title: s.title }; break; }
    if (s?.has && s.paused && ((el > 1500 && pressed === 0) || (el > 3200 && pressed === 1))) { pressed++; await gesturePlay(); }   // paused: press play as a user would
    if (s?.running && el > 900) { starting = s.title; break; }
  }
  if (!m?.playing && starting == null) m = await media();
  if (!m?.playing && starting != null) {
    if (full) await goFullscreen().catch(() => {});
    const fromPage = String(starting || '').replace(/^\(\d+\)\s*/, '').replace(/\s*-\s*YouTube$/, '').trim();
    const name = knownName || (fromPage && !/^youtube$/i.test(fromPage) ? fromPage : title);
    return { handled: true, ok: true, verified: 'starting', message: `Playing “${cleanTitle(name).title}”${full ? ' in full screen' : ''}.`, card: mediaCard(name, href) };
  }
  if (full) await goFullscreen().catch(() => {});
  const name = String(m?.title || title).replace(/^\(\d+\)\s*/, '').replace(/\s*-\s*YouTube$/, '');
  return m?.playing
    ? { handled: true, ok: true, verified: true, message: `Playing “${cleanTitle(name).title}”${full ? ' in full screen' : ''}.`, card: mediaCard(name, href) }
    // The video IS open on screen. Re-planning it took ~55 s and did unrelated things (2026-12-03): report honestly and stop.
    : { handled: true, ok: true, verified: false, message: `Opened “${name}”, but it hasn't started playing yet${m?.readable ? ' (an ad or sign-in prompt may be in the way)' : ''}.`, card: mediaCard(name, href) };
}

/** Controls for whatever is playing in the current tab. Null when the tab has no media. */
export async function pageMedia(cmd) {
  const m = await media();
  if (!m?.elements) return null;
  if (cmd === 'pause') await cdpEvaluate(`() => { document.querySelectorAll('video,audio').forEach((v) => v.pause()); return true; }`);
  else if (cmd === 'play') await cdpEvaluate(`() => { const v = document.querySelector('video,audio'); v && v.play(); return true; }`);
  else if (cmd === 'full') await goFullscreen();
  else if (cmd === 'next' && /youtube\./.test(await cdpEvaluate('() => location.host'))) {
    await cdpPage('Input.dispatchKeyEvent', { type: 'keyDown', key: 'N', code: 'KeyN', windowsVirtualKeyCode: 78, modifiers: 8 });
    await cdpPage('Input.dispatchKeyEvent', { type: 'keyUp', key: 'N', code: 'KeyN', windowsVirtualKeyCode: 78, modifiers: 8 });
  } else if (/^(forward|back)$/.test(cmd)) await cdpEvaluate(`() => { const v = document.querySelector('video,audio'); if (v) v.currentTime += ${cmd === 'forward' ? 10 : -10}; return true; }`);
  else return null;
  await sleep(250);
  const after = await media();
  const say = { pause: 'Paused.', play: after?.playing ? 'Playing.' : 'Pressed play.', full: 'Full screen.', next: 'Next video.', forward: 'Skipped ahead 10 seconds.', back: 'Went back 10 seconds.' }[cmd];
  return { handled: true, ok: true, message: say };
}

// Hinglish and casual phrasing → the plain English forms the lane below understands. Pure; tested.
export function normalizeCommand(s) {
  // Whisper adds a full stop ("Sound koncham penchava."); rules match without it, unmatched text keeps it.
  const end = (String(s || '').trim().match(/[.?!,]+$/) || [''])[0];
  let t = String(s || '').trim().slice(0, String(s || '').trim().length - end.length).trim();
  t = t.replace(/^(?:zara|jara|please|plz|ek baar)\s+/i, '').replace(/^open up\s+/i, 'open ').replace(/^(open|play|watch|show|find|search|go to|close|launch|start)\s+(?:for me|me|for us)\s+/i, '$1 ').replace(/\bwhat'?s\s*app\b|\bwhats\s+app\b|\bwhat\s+sapp\b/gi, 'whatsapp').replace(/^(?:could|can|will|would) you (?:please )?(?=(?:open|close|launch|start|play|search)\b)/i, '');
  // "1 minute ka timer laga do" is a timer, never "play 1 minute ka timer" (it was, 2026-12-07).
  const timer = t.match(/^(\d+)\s*(sec(?:ond)?s?|min(?:ute)?s?|nimisha(?:la|lu|m)?|ghante|ghanta|ganta(?:la|lu)?|hours?)\s+(?:(?:ka|ki|ke)\s+)?timer(?:\s+(?:laga do|lagao|laga|set karo|set kar do|chalu karo|pettu|set cheyyi|pettandi))?$/i);
  if (timer) {
    const u = /^sec/i.test(timer[2]) ? 'second' : /^(?:min|nimisha)/i.test(timer[2]) ? 'minute' : 'hour';
    return `set a timer for ${timer[1]} ${u}${timer[1] === '1' ? '' : 's'}`;
  }
  if (/\b(?:timer|alarm|reminder|yaad)\b/i.test(t)) return t + end;
  // Telugu in English letters (the user's own language, 2026-12-07): "sound tagginchu" played a song named "Tagginchu".
  const KON = '(?:konchem|koncham|kancham|kontcham|konjam|inka|inkoncham)\\s+';
  const CHEY = '(?:cheyyi|chey|cheyandi|cheyava|cheyyava|cheyavaa|chestava)';
  const te = [
    // "sound koncham penchava" (a question: "could you raise it a bit?") is the same request as "sound penchu".
    [new RegExp(`^(?:${KON})?(?:volume|sound|saund)\\s+(?:${KON})?(?:pench(?:u|ava|avaa|andi|eyyi|eyava)|pencu|perugu|(?:ekkuva|peddadi|up)\\s+${CHEY})$`, 'i'), () => 'volume up'],
    [new RegExp(`^(?:${KON})?(?:volume|sound|saund)\\s+(?:${KON})?(?:t?h?aggin(?:chu|chava|chavaa|chandi|cheyyi)|(?:takkuva|thakkuva|down)\\s+${CHEY})$`, 'i'), () => 'volume down'],
    [/^(?:volume|sound)\s+(\d{1,3})\s*(?:%|percent)?\s*(?:ki\s+)?(?:pettu|cheyyi|chey|set cheyyi)$/i, (m) => `set volume to ${m[1]}`],
    [/^(?:sound|saund)\s+(?:aapu|aapeyyi|aapey|off cheyyi)$|^mute\s+(?:cheyyi|chey)$/i, () => 'mute'],
    [/^(?:paata|pata|song|video|music)?\s*(?:aapu|aapeyyi|aapey|aapandi|pause cheyyi|pause chey|aagu)$/i, () => 'pause'],
    [/^(?:next|taruvata|tarvata|vere)\s+(?:paata|pata|song|video)(?:\s+(?:pettu|play cheyyi))?$/i, () => 'next'],
    [/^(?:ek\s+)?screenshot\s+(?:teeyi|tiyyi|teesuko|tisuko|teeyandi|tiyandi)$/i, () => 'take a screenshot'],
    [/^(.+?)\s+(?:lo|meeda)\s+(.+?)\s+(?:search cheyyi|search chey|search cheyava|vethuku|vetuku|vethukku|vethukava)$/i, (m) => `search ${m[2]} on ${m[1]}`],
    [/^(.+?)\s+(?:search cheyyi|search chey|vethuku|vetuku|vethukku|google cheyyi)$/i, (m) => `search ${m[1]}`],
    [/^(.+?)\s+(?:close cheyyi|close chey|close cheyandi|close cheyava|close cheyyava|moseyi|moosey|mooseyi|mooyi|band cheyyi|aapeyyi)$/i, (m) => `close ${m[1]}`],
    [/^(.+?)\s+(?:open cheyyi|open chey|open cheyandi|open cheyava|open cheyyava|teruvu|terichu|tericchu|teravu|on cheyyi|start cheyyi)$/i, (m) => `open ${m[1]}`],
    [/^(.+?)\s+(?:(?:song|songs|paata|paatalu|video)\s+)?(?:play cheyyi|play chey|play cheyandi|play cheyava|pettava|pettu|vinipinchu|vey|veyyi)$/i, (m) => `play ${m[1]}`],
  ];
  for (const [re, f] of te) { const m = t.match(re); if (m) return f(m).trim(); }
  const r = [
    // "search X [on youtube] and play the first video" is one thing: play X. (Seen live: planner, 105 s.)
    [/^(?:(?:open|go to)\s+(?:you ?tube|yt)\s+(?:and\s+|then\s+)?)?(?:search|look up|find)\s+(?:for\s+)?(.+?)(?:\s+(?:on|in)\s+(?:you ?tube|yt))?\s+(?:and\s+then|and|then|,)\s+(?:play|open|watch|click)\s+(?:the\s+)?(?:first|1st|top)(?:\s+(?:video|one|result|song))?$/i, (m) => `play ${m[1]}`],
    [/^(?:awaaz|awaz|aawaz|volume|sound)\s+(?:thoda\s+)?(?:badhao|badha do|tez karo|tez kar do|zyada karo|up karo|badao)$/i, () => 'volume up'],
    [/^(?:awaaz|awaz|aawaz|volume|sound)\s+(?:thoda\s+)?(?:kam karo|kam kar do|ghatao|dheere karo|dheema karo|down karo)$/i, () => 'volume down'],
    [/^(?:awaaz|awaz|aawaz|sound)\s+band\s+(?:karo|kar do)$/i, () => 'mute'],
    [/^(?:ek\s+)?(?:screenshot|ss|screen ?shot)\s+(?:le lo|lelo|le|lo|lena|khicho|kheencho|khinch lo|le do|lo na)$|^(?:screen|screen ka photo)\s+(?:capture karo|ka screenshot lo)$/i, () => 'take a screenshot'],
    [/^(?:gaana|gana|song|video|music)\s+(?:roko|rok do|band karo|pause karo)$/i, () => 'pause'],
    [/^(?:agla|next)\s+(?:gaana|gana|song|video)(?:\s+(?:chalao|lagao|bajao))?$/i, () => 'next'],
    [/^(.+?)\s+(?:pe|par|on|mein|me)\s+(.+?)\s+(?:search karo|search kar do|dhundo|dhoondo|dhundho|khojo)$/i, (m) => `search ${m[2]} on ${m[1]}`],
    [/^(.+?)\s+(?:search karo|search kar do|dhundo|dhoondo|dhundho|khojo|google karo|google kar do)$/i, (m) => `search ${m[1]}`],
    [/^(.+?)(?:\s+ko)?\s+(?:band karo|band kar do|band kardo|band kar de|band kar dena|band kijiye|band kar dijiye|bandh karo|bandh kar do|close karo|close kar do|close kar de|close kardo|hata do|hatao)$/i, (m) => `close ${m[1]}`],
    [/^(.+?)(?:\s+ko)?\s+(?:kholo|khol do|kholdo|khol de|khol dena|kholiye|khol dijiye|khol|open karo|open kar do|open kar de|open kardo|chalu karo|chalu kar do|chalu kar de|start karo|start kar do)$/i, (m) => `open ${m[1]}`],
    [/^(.+?)\s+(?:(?:ka|ki|ke)\s+)?(?:(?:koi|ek)\s+)?(?:gaana|gana|song|songs|video|music)?\s*(?:chalao|chala do|bajao|baja do|lagao|laga do|play karo|play kar do|sunao|suna do)$/i, (m) => `play ${m[1]}`],
  ];
  for (const [re, f] of r) { const m = t.match(re); if (m) return f(m).trim(); }
  return t + end;
}

export const SEARCH_URL = {
  google: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}`,
  youtube: (q) => `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`,
  amazon: (q) => `https://www.amazon.in/s?k=${encodeURIComponent(q)}`,
  flipkart: (q) => `https://www.flipkart.com/search?q=${encodeURIComponent(q)}`,
  wikipedia: (q) => `https://en.wikipedia.org/w/index.php?search=${encodeURIComponent(q)}`,
  github: (q) => `https://github.com/search?q=${encodeURIComponent(q)}`,
  reddit: (q) => `https://www.reddit.com/search/?q=${encodeURIComponent(q)}`,
  maps: (q) => `https://www.google.com/maps/search/${encodeURIComponent(q)}`,
  images: (q) => `https://www.google.com/search?tbm=isch&q=${encodeURIComponent(q)}`,
};
const ENGINE = (w) => ({ yt: 'youtube', 'you tube': 'youtube', 'google maps': 'maps', map: 'maps', 'google images': 'images', wiki: 'wikipedia' }[w] || w);
const ENGINES = '(google maps|google images|google|you ?tube|yt|amazon|flipkart|wikipedia|wiki|github|reddit|maps?|images)';

/** "search X [on Y]", "google X", "search Y for X", "open Y and search X" → { engine, query, url } or null. Pure; tested. */
export function parseSearch(s) {
  let m, engine = 'google', q = null;
  if ((m = s.match(new RegExp(`^(?:open|go to)\\s+${ENGINES}\\s+(?:and|then|&)\\s+(?:search|look up|find|type)(?:\\s+for)?\\s+(.+)$`, 'i')))) { engine = m[1]; q = m[2]; }
  else if ((m = s.match(new RegExp(`^(?:search|look up|find)\\s+(?:on\\s+)?${ENGINES}\\s+for\\s+(.+)$`, 'i')))) { engine = m[1]; q = m[2]; }
  else if ((m = s.match(new RegExp(`^(?:search|look up|find|google)(?:\\s+for)?\\s+(.+?)\\s+(?:on|in)\\s+${ENGINES}$`, 'i')))) { q = m[1]; engine = m[2]; }
  else if ((m = s.match(/^(?:search|look up|google|search for)\s+(.+)$/i))) { q = m[1]; }
  if (!q) return null;
  engine = ENGINE(engine.toLowerCase().replace(/\s+/g, ' ').replace(/^you tube$/, 'youtube'));
  q = q.trim().replace(/^(?:for|about)\s+/i, '');
  if (!q || !SEARCH_URL[engine]) return null;
  // A chained task ("search X then play the first one") is the planner's job, not a plain search.
  if (/\b(?:then|and then|after that|and (?:play|open|click|watch|buy|add|send))\b/i.test(q)) return null;
  return { engine, query: q, url: SEARCH_URL[engine](q) };
}

/** Time, date, day and plain arithmetic: answered on the spot, no model. Pure; tested. */
export function instantAnswer(s, now = new Date()) {
  const t = s.toLowerCase().replace(/[?]/g, '').trim();
  // Asked in Hinglish, answered in Hinglish (English letters).
  const hi = /\b(?:baje|kya|hua|hue|aaj|tarikh|kaun|din|hai|hain|batao|abhi)\b/.test(t);
  // Telugu: "time entha", "ippudu time enta ayindi", "ivala date enti" (answered in English, which the voice speaks well).
  if (/^(?:ippudu\s+)?time\s+(?:entha|enta|enti|entha ayindi|enta ayindi|ayindi)$/.test(t)) return `It's ${now.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true }).toUpperCase()}.`;
  if (/^(?:ivala|eeroju|ee roju)\s+(?:date|tedi|tareekhu)\s+(?:enti|entha|enta)$/.test(t)) return `Today is ${now.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}.`;
  if (/^(?:ivala|eeroju|ee roju)\s+(?:e|ee|emi)\s+(?:roju|vaaram)$/.test(t)) return `It's ${now.toLocaleDateString('en-IN', { weekday: 'long' })}.`;
  if (/^(?:what(?:'s| is)? the )?time(?: is it)?(?: now)?$|^what time is it(?: now)?$|^(?:abhi )?(?:kitne|kya) baje(?: hai| hain)?$|^(?:abhi )?(?:kya )?time (?:kya |kitna )?(?:hai|hua|hua hai|ho gaya|batao)$/.test(t)) {
    const at = now.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true }).toUpperCase();
    return hi ? `Abhi ${at} hue hain.` : `It's ${at}.`;
  }
  if (/^(?:what(?:'s| is)? )?(?:today'?s )?date(?: today)?$|^what(?:'s| is) the date(?: today)?$|^aaj (?:kya |kitni )?(?:date|tarikh) (?:kya )?hai$|^aaj kitni tarikh hai$/.test(t)) {
    const d = now.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    return hi ? `Aaj ${d} hai.` : `Today is ${d}.`;
  }
  if (/^what day is (?:it|today)$|^aaj kaun ?sa din hai$|^aaj (?:kya )?din hai$/.test(t)) {
    const d = now.toLocaleDateString('en-IN', { weekday: 'long' });
    return hi ? `Aaj ${d} hai.` : `It's ${d}.`;
  }
  const m = t.replace(/\s+(?:kitna|kitne|kya)\s*(?:hota|hote|hua|hoga)?\s*(?:hai|hain)?$/, '').match(/^(?:what(?:'s| is)|calculate|how much is)?\s*(-?\d+(?:\.\d+)?)\s*(\+|plus|-|minus|\*|x|times|into|multiplied by|guna|\/|divided by|by)\s*(-?\d+(?:\.\d+)?)$/);
  if (m) {
    const a = +m[1], b = +m[3], op = m[2];
    const add = /^(\+|plus)$/.test(op), sub = /^(-|minus)$/.test(op), mul = /^(\*|x|times|into|multiplied by|guna)$/.test(op);
    const v = add ? a + b : sub ? a - b : mul ? a * b : b === 0 ? NaN : a / b;
    const fmt = (n) => (+n.toFixed(6)).toLocaleString('en-IN', { maximumFractionDigits: 6 });
    if (Number.isFinite(v)) return `${fmt(a)} ${add ? '+' : sub ? '−' : mul ? '×' : '÷'} ${fmt(b)} = ${fmt(v)}.`;
  }
  return null;
}

export async function openUrl(url, label, storageKey, browser) {
  if (!browser) { const o = await B.openBrowser({ storageKey, front: false }).catch(() => null); if (!o?.ok) return null; }
  await cdpNavigate(url, 'none');
  B.showBrowser(storageKey).catch(() => false);   // on screen while it loads; the reply is not held for it
  return { handled: true, ok: true, message: label };
}
// PC actions safe to run instantly. Everything web-ish belongs to the browser.
const INSTANT_IDS = new Set(['volume_dir', 'volume_set', 'volume_status', 'mute', 'brightness', 'brightness_status', 'screenshot', 'lock', 'open_app', 'open_folder', 'media_playpause', 'media_next', 'media_prev', 'bluetooth_status', 'close_window']);

// Joined commands: "open notepad and set volume to 30", "pause then open whatsapp". Split only where the next word starts a
// new command, so "search tom and jerry" stays one search. Pure; tested.
const VERB = '(?:open|go to|launch|play|watch|search|google|look up|pause|resume|stop|mute|unmute|volume|set volume|turn|increase|decrease|take|lock|next|skip|full ?screen|close|like|scroll)';
// Hindi joining words split always: Hinglish puts the verb last ("calculator kholo aur volume 30 kar do"), so there is no
// verb to look ahead for. Each part must still be an instant command on its own, or the brain takes the whole sentence.
export function splitChain(s) {
  const parts = String(s).split(new RegExp(`\\s*(?:,\\s*)?(?:\\b(?:and then|after that|then|and|,)\\s+(?=${VERB}\\b)|\\s+(?:aur phir|aur fir|uske baad|aur|phir|fir|mariyu|aa taruvata|aa tarvata|taruvata|tarvata)\\s+)`, 'i')).map((x) => x.trim()).filter(Boolean);
  return parts.length > 1 && parts.length <= MAX_STEPS ? parts : null;
}

// Would the instant lane take this single command? A cheap pure check, so a chain runs only when EVERY part is instant
// (never half a chain and then a slow planner run on top).
const songTitle = (t) => String(t).replace(/\b(?:in |on )?full ?screen\b/gi, '').replace(/\b(?:on|in|from) (?:you ?tube|yt)\b/gi, '').replace(/\b(song|songs|video|track)\b/gi, '').replace(/\s{2,}/g, ' ').trim();
// No real name to search for: "a song", "it again", "that one".
const vagueTitle = (title) => GENERIC_MEDIA.test(title) || (/\b(it|that|this|again|same|previous|last|one)\b/i.test(title) && title.split(/\s+/).length <= 4);

/** "What is playing" and its common forms: Windows knows the title, so no model is needed (it took 2 to 5 s). Pure; tested. */
export function asksNowPlaying(raw) {
  const t = String(raw || '').toLowerCase().replace(/[?.!,]/g, ' ').replace(/\bwhat s\b|\bwhat's\b|\bwhats\b/g, 'what is').replace(/\s+/g, ' ').trim();
  return /^(?:what is (?:playing|this song|the song|this track)(?: (?:now|right now))?|what is playing in (?:the )?(?:background|spotify|youtube)|(?:what|which) (?:song|track|music) is (?:this|that|playing)(?: now)?|(?:which|what) (?:song|track) is it|now playing|name of this song|(?:ee|idi) (?:paata|song) (?:enti|em paata)|em (?:paata|song) (?:idi|play avutundi)|(?:ye|yeh) (?:kaun ?sa )?(?:gaana|gana|song) (?:hai|chal raha hai)|(?:kaun ?sa|konsa) (?:gaana|gana|song) (?:hai|chal raha hai))$/.test(t);
}

export function quickable(s, guess = true) {
  if (instantAnswer(s) || asksNowPlaying(s) || parseSearch(s)) return true;
  const song = s.match(/^(?:play|put on|start playing|listen to|watch)\s+(\S.*)$/i);
  // A title the lane will refuse ("play a song") must fail here, before the earlier steps of a chain have already run.
  if (song && !OTHER_PROVIDER.test(s)) return guess || !vagueTitle(songTitle(song[1]));
  if (/^(?:pause|stop|resume|continue|unpause|play|full ?screen|next|skip|mute|unmute)(?:\s+(?:it|this|the (?:song|video|music)))?$/i.test(s)) return true;
  const site = s.match(/^(?:open|go to|goto|visit|launch)\s+(?:my\s+|the\s+)?([a-z0-9][a-z0-9 .-]{1,40})$/i);
  if (site && (SITES[site[1].toLowerCase()] || SITES[site[1].toLowerCase().replace(/\s+/g, '')])) return true;
  const steps = detectActions(s);
  return steps.length > 0 && steps.every((st) => INSTANT_IDS.has(st.action.id));
}

// guess:false (used ahead of the brain) skips the lane's guesses: an unknown "open X" or a title-less "play something" goes to
// the brain, which understands it, instead of to a Start-menu → file → Google-search guess.
// "open the file at C:\...": that exact path, never the nearest well-known folder (it opened Documents for Documents\My Pictures).
const PATH_ASK = /^\s*(?:hey sammy[,\s]+)?(?:(?:can|could|would|will) you\s+)?(?:please\s+)?open\s+(?:(?:the|this|my)\s+)?(?:(?:file|folder|path)\s+)?(?:(?:at|in|from)\s+)?["']?([a-z]:[\\/][^"'<>|?*]*?)["']?(?:\s+(?:folder|file))?(?:,?\s*please)?\s*[.?!]*$/i;
const RUNS_CODE = /\.(?:exe|msi|bat|cmd|com|scr|ps1|vbs|vbe|js|jse|wsf|hta|reg|lnk|url|jar|pif|cpl|msc)[ .]*$/i;
export const askedPath = (text) => PATH_ASK.exec(String(text || ''))?.[1]?.replace(/\//g, '\\') || null;
export function openAskedPath(target, { exists = fs.existsSync, follow = (p) => { try { return fs.readlinkSync(p); } catch { return p; } }, open = (p) => spawn('explorer.exe', [p], { detached: true, stdio: 'ignore' }).unref() } = {}) {
  if (!exists(target)) return { handled: true, ok: false, message: `I can't find ${target}.` };
  const real = follow(target);   // old folder names like "Documents\My Pictures" are links Explorer refuses to open directly
  if (RUNS_CODE.test(real)) return { handled: true, ok: false, message: "That file runs a program, so I won't start it from a path." };
  open(real);
  return { handled: true, ok: true, message: `Opened ${real}.` };
}

/** What the quick lane WOULD do with a spoken command, decided without doing it (no browser, no PC action, no model).
 *  Mirrors the order of quickCommand's pure decisions; used by testing/train to measure phrasing coverage in English,
 *  Telugu and Hindi. kind: instant | now_playing | search | open_site | play | media | open_app | close_app | action:<id> |
 *  chain (parts) | brain (the lane does not know it, the model takes it). */
export function previewCommand(raw) {
  const spoken = commandSentences(raw);
  const whole = clean(normalizeCommand(clean(raw)));
  const oneThing = whole !== clean(raw) || parseSearch(whole) || /^(?:open|go to)\s+(?:you ?tube|yt)\s+(?:and|then|&)\s+(?:play|watch)\s/i.test(whole);
  const hindiChain = /\s(?:aur|phir|fir|uske baad|mariyu|taruvata|tarvata)\s/i.test(clean(raw)) ? splitChain(clean(raw)) : null;
  const chain = spoken || hindiChain || (oneThing ? null : splitChain(whole));
  if (chain) {
    const parts = chain.map((p) => clean(normalizeCommand(p)));
    if (!parts.every((p) => quickable(p, true))) return { kind: 'brain', why: 'a step of the chain is not quick' };
    const planned = parts.map((p) => previewCommand(p));
    if (planned.some((p) => p.kind === 'open_app' && p.generic)) return { kind: 'brain', why: 'a chain part names something that is not a known app or site: a step inside what was just opened' };
    return { kind: 'chain', parts: planned };
  }
  const s = whole;
  if (!s || s.split(/\s+/).length > 12) return { kind: 'brain', why: 'empty or long' };
  if (!oneThing && !/^(?:play|watch|listen to|put on)\s/i.test(s) && /\s(?:and|then|and then|after that)\s+\S/i.test(s)) return { kind: 'brain', why: 'second step unknown' };
  if (instantAnswer(s)) return { kind: 'instant' };
  if (asksNowPlaying(raw) || asksNowPlaying(s)) return { kind: 'now_playing' };
  const sr = parseSearch(s);
  if (sr) return { kind: 'search', engine: sr.engine, query: sr.query };
  const op = s.match(/^(?:open|go to)\s+(?:you ?tube|yt)\s+(?:and|then|&)\s+(?:play|watch)\s+(.+)$/i);
  if (op) return { kind: 'play', title: op[1].replace(/\b(song|songs|video|track)\b/gi, '').trim() };
  if (/^(?:(pause|stop)|(resume|continue|unpause|play)|(?:go |make it |put it )?(full ?screen)|(next|skip)(?: (?:song|video|one))?|(?:skip |go )?(forward|ahead|back(?:ward)?)(?: 10 seconds)?)(?: (?:it|this|the (?:song|video|music)|that))?$/i.test(s)) return { kind: 'media', say: s };
  const p = s.match(/^(?:play|put on|start playing|listen to|watch)\s+(.+)$/i);
  if (p && !OTHER_PROVIDER.test(p[1]) && !GENERIC_MEDIA.test(songTitle(p[1])) && !/^(it|that|this|them|again)$/i.test(songTitle(p[1]))) return { kind: 'play', title: songTitle(p[1]) };
  const site = s.match(/^(?:open|go to|goto|visit|launch)\s+(?:my\s+|the\s+)?([a-z0-9][a-z0-9 .-]{1,40})$/i);
  if (site) {
    const key = site[1].toLowerCase().replace(/\s+/g, '').replace(/\.com$/, '');
    const url = SITES[site[1].toLowerCase()] || SITES[key] || (/^[a-z0-9-]+(\.[a-z]{2,})+$/i.test(site[1]) ? 'https://' + site[1] : null);
    if (url) return { kind: 'open_site', url };
  }
  const steps = detectActions(s);
  if (steps.length === 1 && INSTANT_IDS.has(steps[0].action.id)) {
    const st = steps[0], id = st.action.id;
    if (id === 'open_app') return { kind: 'open_app', name: st.params?.name || '', generic: Boolean(st.params?.generic), url: st.params?.url || '' };
    if (id === 'close_window') return { kind: 'close_app', name: st.params?.named || '', target: st.params?.target || '' };
    return { kind: `action:${id}`, name: st.params?.named || st.params?.name || '' };
  }
  // Anything the lane does not run itself goes to the brain (quickCommand returns handled:false for it).
  if (steps.length) return { kind: 'brain', why: `planner action ${steps.map((x) => x.action.id).join('+')}` };
  return { kind: 'brain', why: 'no rule' };
}

export async function quickCommand(raw, { storageKey, guess = true } = {}) {
  const t0 = Date.now();
  const done = (r) => ({ ...r, ms: Date.now() - t0 });
  const asked = askedPath(raw);
  // A path that is not there is answered too (ok:false, ask:true keeps it from falling through to a guess).
  if (asked) { const r = openAskedPath(asked); return done(r.ok ? r : { ...r, ask: true }); }
  // Wi-Fi / Bluetooth switches, checked on the words as spoken (the normalizer turns "band kar do" into "close"). Typed, this
  // works with no internet ("wifi on" after Wi-Fi was turned off); spoken commands need online Whisper. No second "yes" (the
  // user's rule); Wi-Fi off says how to get back, because Sammy cannot hear without internet.
  const spoken = commandSentences(raw);                       // "Open Chrome. Go to YouTube. Play a song."
  const radio = !spoken && parseRadio(clean(raw));
  if (radio) {
    const r = await setRadio(radio.device, radio.state);
    if (r?.ok && radio.device === 'wifi' && radio.state === 'off') r.message = `${r.message} I can't hear you without internet; turn it back on from the taskbar, or type "wifi on" to me.`;
    return done(r);
  }
  // A message to a person is one request; the brain handles it. Splitting it once Googled "mom on type hi" (messaging.js).
  if (messagingRequest(raw)) return { handled: false };
  if (drawRequest(raw)) return { handled: false };           // "open paint and draw ..." is one job (draw.js)
  const whole = clean(normalizeCommand(clean(raw)));
  // Whole-sentence forms win over splitting: "open amazon and search headphones" is ONE Amazon search, not "open amazon"
  // plus a Google search; "search X and play the first one" was already rewritten to "play X".
  const oneThing = whole !== clean(raw) || parseSearch(whole) || /^(?:open|go to)\s+(?:you ?tube|yt)\s+(?:and|then|&)\s+(?:play|watch)\s/i.test(whole);
  // Hindi joins are split on the words as spoken: the normalizer reads a whole chain as one command ("volume 50 kar do phir
  // notepad kholo" became "open volume 50 kar do phir notepad").
  const hindiChain = /\s(?:aur|phir|fir|uske baad|mariyu|taruvata|tarvata)\s/i.test(clean(raw)) ? splitChain(clean(raw)) : null;
  const chain = spoken || hindiChain || (oneThing ? null : splitChain(whole));
  if (chain) {
    const parts = chain.map((p) => clean(normalizeCommand(p)));
    if (!parts.every((p) => quickable(p, guess))) return { handled: false };
    // A part that names something that is neither a known site/app nor installed ('open reels' after 'open instagram') is a step INSIDE
    // what was just opened, not an app to launch: the brain takes the whole sentence instead of searching the web for the word.
    for (const part of parts) {
      const st = detectActions(part);
      if (st.length === 1 && st[0].action.id === 'open_app' && st[0].params?.generic && !(await startAppId(st[0].params.name).catch(() => null))) return { handled: false };
    }
    const out = []; const cards = [];
    for (const part of parts) {
      const r = await quickCommand(part, { storageKey, guess });
      if (r.handled) cards.push(r.card || actionCard(r));
      if (!r.handled && !out.length) return { handled: false };   // nothing done yet: the brain takes the whole sentence
      // partial: some steps already ran, so nothing else may run the whole sentence again.
      if (!r.handled) return done({ handled: true, ok: false, partial: true, message: `${out.join(' ')} I couldn't do "${part}" quickly, so I stopped there.`.trim() });
      out.push(r.message);
      if (!r.ok) return done({ handled: true, ok: false, partial: out.length > 1, message: out.join(' ') });
      await sleep(300);                                      // let a just-opened page or app settle before the next step
    }
    return done({ handled: true, ok: true, message: out.join(' '), card: stepsCard(cards) });
  }
  const s = clean(normalizeCommand(clean(raw)));
  if (!s || s.split(/\s+/).length > 12) return { handled: false };
  // A second step this lane does not know ("open paint and pick the red colour") is not dropped: the brain takes the whole
  // sentence. Found live 2026-12-07: only Paint opened. Song and video names keep their "and" ("play tom and jerry").
  if (!oneThing && !/^(?:play|watch|listen to|put on)\s/i.test(s) && /\s(?:and|then|and then|after that)\s+\S/i.test(s)) return { handled: false };
  const answer = instantAnswer(s);
  if (answer) return done({ handled: true, ok: true, answered: true, message: answer });
  if (asksNowPlaying(raw) || asksNowPlaying(s)) {
    const r = await (await import('../actionEngine.js')).nowPlaying().catch(() => null);
    if (r?.ok) return done({ handled: true, ok: true, answered: true, message: r.message });
  }
  const browser = await cdpAvailable().catch(() => false);

  // ── search X [on Y] / open Y and search X ──
  const sr = parseSearch(s);
  if (sr) {
    const r = await openUrl(sr.url, `Searching ${sr.engine} for “${sr.query}”.`, storageKey, browser);
    if (r) return done(r);
  }
  // ── open youtube and play X ──
  const op = s.match(/^(?:open|go to)\s+(?:you ?tube|yt)\s+(?:and|then|&)\s+(?:play|watch)\s+(.+)$/i);
  if (op && browser) return done(await playOnYouTube(op[1].replace(/\b(song|songs|video|track)\b/gi, '').trim(), false));

  // ── Reflexes: like / next / scroll / seek / pause / back … exact, verified, and aware of what is on screen ──
  if (browser) {
    const rx = parseReflex(s);
    if (rx) { const r = await runReflex(rx).catch(() => ({ handled: false })); if (r.handled) return done(r); }
  }

  // ── Click what I mean: "click the top-left icon", "the blue button", "the 2nd one" ──
  if (browser) {
    const ORDW = '(?:first|second|third|fourth|fifth|sixth|last|\\d+(?:st|nd|rd|th)?)';
    const pointing = new RegExp(`^(?:click|press|tap|hit|select|choose|check|uncheck|toggle)\\b`, 'i').test(s)
      || new RegExp(`^(?:open|play|go to)\\s+(?:the\\s+|that\\s+|this\\s+)?(?:${ORDW}\\b|top|bottom|left|right|blue|red|green|that|this)`, 'i').test(s)
      || new RegExp(`^(?:the\\s+)?(?:number\\s+)?(?:${ORDW}|\\d+)(?:\\s+one)?$`, 'i').test(s);
    // "press enter" / "press delete" is the keyboard key, never a button on the page that happens to carry that word.
    if (pointing && !(/^(?:press|hit)\b/i.test(s) && parseKeyCombo(s))) {
      const r = await clickWhatIMean(s).catch(() => ({ handled: false }));
      if (r.handled) return done(r);
    }
  }

  // ── Media in the current tab ──
  if (browser) {
    const ctl = s.match(/^(?:(pause|stop)|(resume|continue|unpause|play)|(?:go |make it |put it )?(full ?screen)|(next|skip)(?: (?:song|video|one))?|(?:skip |go )?(forward|ahead|back(?:ward)?)(?: 10 seconds)?)(?: (?:it|this|the (?:song|video|music)|that))?$/i);
    if (ctl) {
      const cmd = ctl[1] ? 'pause' : ctl[2] ? 'play' : ctl[3] ? 'full' : ctl[4] ? 'next' : /^back/i.test(ctl[5] || '') ? 'back' : 'forward';
      const r = await pageMedia(cmd).catch(() => null);
      if (r) return done(r);
    }
  }

  // ── play <title> ──
  const p = s.match(/^(?:play|put on|start playing|listen to|watch)\s+(.+)$/i);
  if (p && browser && !OTHER_PROVIDER.test(p[1])) {
    let title = p[1];
    const full = /\b(?:in |on )?full ?screen\b/i.test(title);
    title = songTitle(title);
    // "play it again", "play that one", "play the same song": the brain knows what "it" was; the lane would search the words.
    if (!guess && vagueTitle(title)) return { handled: false };
    if (GENERIC_MEDIA.test(title)) return done({ handled: true, ok: false, ask: true, message: 'Which one? Tell me the song or video name (and the artist or film if you know it).' });
    if (!/^(it|that|this|them|again)$/i.test(title)) return done(await playOnYouTube(title, full));
  }

  // ── open / go to a known site → in this browser ──
  const site = s.match(/^(?:open|go to|goto|visit|launch)\s+(?:my\s+|the\s+)?([a-z0-9][a-z0-9 .-]{1,40})$/i);
  if (site) {
    const key = site[1].toLowerCase().replace(/\s+/g, '').replace(/\.com$/, '');
    const url = SITES[site[1].toLowerCase()] || SITES[key] || (/^[a-z0-9-]+(\.[a-z]{2,})+$/i.test(site[1]) ? 'https://' + site[1] : null);
    if (url) {
      const r = await openUrl(url, `Opened ${site[1]}.`, storageKey, browser);
      return r ? done(r) : { handled: false };
    }

  }

  // ── PC actions (volume, brightness, apps, folders…) ──
  const steps = detectActions(s);
  // "5 minute ka timer laga do" (normalized above): one scheduled alarm, no model needed. Seconds have no alarm time yet.
  const tm = /^set a timer for (\d+) (minutes?|hours?)$/.exec(s);
  if (tm && steps.length === 1 && steps[0].action.id === 'set_alarm' && steps[0].params?.date) {
    const r = await runAction(steps[0].action, steps[0].params, storageKey);
    if (r?.needsConfirm || r?.dispatch || r?.needsInput) return { handled: false };
    const at = new Date(steps[0].params.date).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true }).toUpperCase();
    return done(r?.ok ? { handled: true, ok: true, message: `Timer set for ${tm[1]} ${tm[2]}. It rings at ${at}. ⏰` } : { handled: true, ok: false, message: r?.message || 'I could not set that timer.' });
  }
  // "open <something not in the tables>": Start Menu (cached) → a file with that name → a web search in Sammy Browser.
  // The old chain asked Windows 3-4 slow questions first and could take 5+ s (measured 2026-12-03).
  if (steps.length === 1 && steps[0].action.id === 'open_app' && steps[0].params?.generic) {
    const name = steps[0].params.name;
    const id = await startAppId(name);
    if (id) { await ps(`Start-Process ('shell:AppsFolder\\' + '${id.replace(/'/g, "''")}') -ErrorAction Stop`).catch(() => null); return done({ handled: true, ok: true, message: `Opening ${name}.` }); }
    if (!guess) return { handled: false };
    const files = await Promise.race([searchUserFiles(name).catch(() => null), sleep(1500).then(() => null)]);
    if (files?.candidates?.length === 1) {
      const fp = files.candidates[0].path;
      await ps(`Start-Process -FilePath '${fp.replace(/'/g, "''")}'`).catch(() => null);
      return done({ handled: true, ok: true, message: `Opening ${files.candidates[0].name}.` });
    }
    if (!files?.candidates?.length) {
      const r = await openUrl(SEARCH_URL.google(name), `I couldn't find an app called "${name}", so I searched for it.`, storageKey, browser);
      if (r) return done(r);
    }
  }
  if (steps.length && steps.every((st) => INSTANT_IDS.has(st.action.id) && !(st.action.id === 'open_app' && st.params?.url && !st.params?.launch))) {
    const out = [];
    for (const st of steps) {
      const r = await runAction(st.action, st.params, storageKey);
      if (r?.needsConfirm || r?.dispatch || r?.needsInput) return { handled: false }; // the planner owns approvals and questions
      out.push(r);
    }
    return done({ handled: true, ok: out.every((r) => r?.ok), message: out.map((r) => r?.message).filter(Boolean).join(' ') || 'Done.' });
  }
  return { handled: false };
}
