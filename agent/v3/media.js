// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/media.js — VIDEOS, REELS, SHORTS, FEEDS AND ICON-ONLY BUTTONS.
//
// Why this exists. The planner used to have no way to scroll, seek or like:
//   • window.scrollBy does nothing on a reels/Shorts feed (the feed scrolls inside
//     its own snap container), so "scroll" either failed or was retried forever;
//   • `document.querySelector('video')` is the FIRST video on the page, which on a
//     feed is not the one on screen;
//   • reels LOOP, so "wait until it ends" never fires — completion is a wrap-around;
//   • Like is an icon (an <svg aria-label="Like">), so text matching never finds it.
//
// Rules this file keeps:
//   1. Act on the video the user is actually looking at (largest visible, playing).
//   2. Use real input (mouse wheel / mouse / key events), then READ THE PAGE BACK.
//      A tool reports success only when the page shows the change.
//   3. One step per call. Looping ("each reel") is done here with explicit bounds,
//      never by the model re-calling a tool until something happens.
//   4. Never toggle blindly: Like on an already-liked item would UNLIKE it, so the
//      state is read first.
// ─────────────────────────────────────────────────────────────────────────────

import { cdpEvaluate, cdpPage } from '../computer/cdpAutomation.js';
import { EFFECT } from '../../core/risk.js';
import { trackEffect, verifyFromEffect } from './effect.js';
import { isNumberedTarget, clickNumbered, takeSnapshot } from './snapshot.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ev = (src) => cdpEvaluate(src);

// ── time parsing (pure; unit-tested) ─────────────────────────────────────────
/** "1:30hr" → 5400, "1:30" → 90, "1:30:00" → 5400, "90 minutes" → 5400, "1h 30m" → 5400. null if unreadable. */
export function parseTimeSpec(input) {
  const t = String(input ?? '').toLowerCase().replace(/,/g, ' ').trim();
  if (!t) return null;
  let m = t.match(/^(\d+):(\d{1,2})(?::(\d{1,2}))?\s*(h|hr|hrs|hour|hours)?$/);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]), c = m[3] == null ? null : Number(m[3]);
    if (b > 59 || (c != null && c > 59)) return null;
    if (c != null) return a * 3600 + b * 60 + c;           // h:mm:ss
    if (m[4]) return a * 3600 + b * 60;                    // 1:30hr  → one hour thirty minutes
    return a * 60 + b;                                     // 1:30    → one minute thirty seconds
  }
  const re = /(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/g;
  let total = 0, any = false, rest = t;
  for (const x of t.matchAll(re)) {
    any = true; rest = rest.replace(x[0], ' ');
    const n = Number(x[1]), u = x[2][0];
    total += u === 'h' ? n * 3600 : u === 'm' ? n * 60 : n;
  }
  if (any) return /[a-z0-9]/.test(rest.replace(/\b(and|at|to|the|mark)\b/g, '').replace(/\s+/g, '')) ? null : Math.round(total);
  if (/^\d+(?:\.\d+)?$/.test(t)) return Number(t);         // a bare number is seconds
  return null;
}

export const fmtTime = (s) => {
  s = Math.max(0, Math.round(Number(s) || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`;
};

// ── real input ────────────────────────────────────────────────────────────────
const KEYS = {
  ArrowDown: [40], ArrowUp: [38], ArrowLeft: [37], ArrowRight: [39], PageDown: [34], PageUp: [33],
  ' ': [32, ' '], j: [74, 'j'], k: [75, 'k'], l: [76, 'l'], m: [77, 'm'], f: [70, 'f'], n: [78, 'N', 8],
};
async function pressKey(name) {
  const [vk, text, modifiers] = KEYS[name] || [0];
  const base = { key: name === 'n' ? 'N' : name, code: /^[a-z]$/.test(name) ? 'Key' + name.toUpperCase() : name === ' ' ? 'Space' : name, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, ...(modifiers ? { modifiers } : {}) };
  await cdpPage('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text } : {}) });
  await cdpPage('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}
async function mouse(type, x, y, extra = {}) { await cdpPage('Input.dispatchMouseEvent', { type, x, y, ...extra }); }
async function realClick(x, y) {
  await mouse('mouseMoved', x, y);
  await mouse('mousePressed', x, y, { button: 'left', buttons: 1, clickCount: 1 });
  await mouse('mouseReleased', x, y, { button: 'left', buttons: 0, clickCount: 1 });
}
export { realClick as clickAt };
async function wheel(x, y, deltaY) { await mouse('mouseWheel', x, y, { deltaX: 0, deltaY }); }
async function viewport() { return ev(`() => ({ w: innerWidth, h: innerHeight, host: location.host })`); }

// ── page-side helpers, prepended to every evaluated function ─────────────────
const LIB = `
const area = (el) => { const r = el.getBoundingClientRect(); const w = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)); const h = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0)); return w * h; };
const isPlaying = (v) => !v.paused && !v.ended && v.readyState > 2;
const activeVideo = () => {
  let best = null, bs = 0;
  for (const v of document.querySelectorAll('video')) {
    const cs = getComputedStyle(v); if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const s = area(v) * (isPlaying(v) ? 2 : 1) * (v === document.fullscreenElement ? 3 : 1);
    if (s > bs) { bs = s; best = v; }
  }
  return best;
};
const permalink = (v) => { const c = v.closest('article') || v.closest('[role=presentation]') || v.parentElement; const a = c && c.querySelector('a[href*="/reel/"],a[href*="/p/"],a[href*="/shorts/"],a[href*="watch?v="]'); return a ? a.getAttribute('href') : ''; };
const sig = (v) => [v.currentSrc || v.src || '', permalink(v), location.pathname].join('|');
const vstate = (v) => { const r = v.getBoundingClientRect(); return { sig: sig(v), t: +v.currentTime.toFixed(2), d: isFinite(v.duration) ? +v.duration.toFixed(2) : null, paused: v.paused, ended: v.ended, muted: v.muted, loop: v.loop, ready: v.readyState, rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } }; };
const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
const labelOf = (el) => {
  let s = el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title')) || '';
  if (!s && el.querySelector) { const sv = el.querySelector('svg[aria-label],svg title,img[alt]'); if (sv) s = sv.getAttribute('aria-label') || sv.getAttribute('alt') || sv.textContent || ''; }
  if (!s) s = el.innerText || el.value || el.alt || el.placeholder || '';
  return norm(s).slice(0, 120);
};
const clickableOf = (el) => el.closest('button,[role=button],[role=link],[role=tab],[role=menuitem],[role=switch],[role=checkbox],a[href],[onclick],[tabindex="0"]') || el;
const visibleRect = (el) => { const r = el.getBoundingClientRect(); if (r.width < 2 || r.height < 2) return null; if (area(el) < 4) return null; const cs = getComputedStyle(el); if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return null; return r; };
`;

const fn = (body) => `() => { ${LIB} ${body} }`;

export async function mediaState() {
  return ev(fn(`const v = activeVideo(); return v ? { ok: true, ...vstate(v), url: location.href, title: document.title } : { ok: false, reason: 'no_video' };`));
}

// ── one step in a feed (reels / Shorts / TikTok / any snap-scroller) ─────────
/**
 * Move to the next (or previous) item. Real wheel input at the middle of the video,
 * then keys as fallbacks; success means the ACTIVE VIDEO CHANGED (or the page moved).
 */
export async function feedStep(direction = 'next') {
  const down = direction !== 'previous';
  const before = await mediaState();
  const vp = await viewport();
  const cx = Math.round(vp.w / 2), cy = Math.round(vp.h / 2);
  const probe = async () => {
    const s = await ev(fn(`const v = activeVideo(); let sy = [window.scrollY]; for (const e of document.querySelectorAll('*')) { if (e.scrollHeight > e.clientHeight + 40 && e.scrollTop > 0) sy.push(Math.round(e.scrollTop)); } return { sig: v ? sig(v) : null, scroll: sy.join(',') };`));
    return s;
  };
  const b = await probe();
  const moved = async (ms) => { const end = Date.now() + ms; for (;;) { const a = await probe(); if ((b.sig && a.sig && a.sig !== b.sig) || (!b.sig && a.scroll !== b.scroll)) return a; if (Date.now() > end) return null; await sleep(120); } };

  const attempts = [
    ['wheel', async () => wheel(cx, cy, (down ? 1 : -1) * Math.round(vp.h * 0.9))],
    ['arrow key', async () => pressKey(down ? 'ArrowDown' : 'ArrowUp')],
    ['page key', async () => pressKey(down ? 'PageDown' : 'PageUp')],
  ];
  if (/youtube\./.test(vp.host)) attempts.push(['next-button', async () => { const r = await ev(fn(`const b = document.querySelector(${JSON.stringify(down ? '#navigation-button-down button, button[aria-label*="Next video" i]' : '#navigation-button-up button, button[aria-label*="Previous video" i]')}); if (!b) return null; const r = b.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };`)); if (r) await realClick(r.x, r.y); }]);
  for (const [how, act] of attempts) {
    await act().catch(() => {});
    const a = await moved(1600);
    if (a) {
      await sleep(350);                                   // let the new item mount and start
      const after = await mediaState();
      return { ok: true, moved: true, how, from: before?.ok ? before : null, to: after?.ok ? after : null };
    }
  }
  return { ok: false, moved: false, error: `Tried the mouse wheel, arrow keys and page keys; the ${direction === 'previous' ? 'previous' : 'next'} item did not appear.`, from: before?.ok ? before : null };
}

/** Wait until the video on screen has played through once (end, loop wrap, auto-advance, or near the end). */
export async function waitVideoComplete({ maxSeconds = 120, endMargin = 0.4, signal } = {}) {
  const t0 = Date.now();
  let prev = await mediaState();
  if (!prev?.ok) return { ok: false, reason: 'no_video', error: 'No video is on screen.' };
  const startSig = prev.sig; let lastProgressAt = Date.now(), lastT = prev.t;
  for (;;) {
    if (signal?.aborted) return { ok: false, reason: 'cancelled', error: 'Cancelled.' };
    await sleep(250);
    const s = await mediaState();
    if (!s?.ok) return { ok: false, reason: 'no_video', error: 'The video went away.' };
    const secs = +((Date.now() - t0) / 1000).toFixed(1);
    if (s.sig !== startSig) return { ok: true, how: 'advanced', seconds: secs, state: s };
    if (s.ended) return { ok: true, how: 'ended', seconds: secs, state: s };
    if (s.t < lastT - 1 && lastT > 1) return { ok: true, how: 'looped', seconds: secs, state: s };      // reels loop: a wrap IS the end
    if (s.d && s.t >= s.d - endMargin) return { ok: true, how: 'near_end', seconds: secs, state: s };
    if (s.t > lastT + 0.05) { lastProgressAt = Date.now(); lastT = s.t; }
    else if (Date.now() - lastProgressAt > 9000) return { ok: false, reason: 'stalled', seconds: secs, state: s, error: s.paused ? 'The video is paused.' : 'The video stopped making progress (buffering, an ad, or a prompt may be in the way).' };
    if (secs > maxSeconds) return { ok: false, reason: 'timeout', seconds: secs, state: s, error: `The video had not finished after ${maxSeconds}s.` };
    prev = s;
  }
}

// ── transport: play / pause / mute / seek, each verified by reading back ─────
export async function mediaControl({ action, time, by }) {
  const s0 = await mediaState();
  if (!s0?.ok) return { ok: false, error: 'No video is on screen.' };
  const sets = {
    pause: `v.pause();`, play: `v.play().catch(() => {});`, mute: `v.muted = true;`, unmute: `v.muted = false; if (v.volume === 0) v.volume = 0.6;`,
  };
  if (sets[action]) {
    await ev(fn(`const v = activeVideo(); if (!v) return false; ${sets[action]} return true;`));
    await sleep(450);
    const s = await mediaState();
    const ok = action === 'pause' ? s.paused : action === 'play' ? !s.paused : action === 'mute' ? s.muted : !s.muted;
    return ok ? { ok: true, action, state: s } : { ok: false, action, state: s, error: `I pressed ${action} but the player did not change${action === 'play' ? ' (an ad, sign-in or consent prompt may be blocking it)' : ''}.` };
  }
  if (action !== 'seek') return { ok: false, error: `Unknown action "${action}".` };

  let target = by != null ? s0.t + Number(by) : parseTimeSpec(time);
  if (target == null || !Number.isFinite(target)) return { ok: false, error: `I could not read "${time}" as a time. Try 1:30, 1:30:00, "90 seconds" or "1h 30m".` };
  if (!s0.d) return { ok: false, error: 'This player does not report a length, so I cannot seek to a time in it.', state: s0 };
  target = Math.max(0, Math.min(target, s0.d - 1));
  const near = (s) => s?.ok && Math.abs(s.t - target) <= 4 + 1.5;   // playback keeps moving while we read it back
  const tried = [];

  // 1) the player's own clock
  await ev(fn(`const v = activeVideo(); if (v) v.currentTime = ${target}; return true;`)); await sleep(800);
  let s = await mediaState(); tried.push('set the playback position');
  if (near(s)) return { ok: true, action: 'seek', method: 'playback position', target, state: s };

  // 2) the keyboard (YouTube: J/L = 10 s; elsewhere the arrows = 5-10 s) — only for modest distances
  const dist = target - s.t, stepS = /youtube\./.test((await viewport()).host) ? 10 : 5;
  const presses = Math.round(Math.abs(dist) / stepS);
  if (presses > 0 && presses <= 40) {
    tried.push('keyboard');
    const key = stepS === 10 ? (dist > 0 ? 'l' : 'j') : (dist > 0 ? 'ArrowRight' : 'ArrowLeft');
    for (let i = 0; i < presses; i++) { await pressKey(key); await sleep(60); }
    await sleep(700); s = await mediaState();
    if (near(s)) return { ok: true, action: 'seek', method: 'keyboard', target, state: s };
  }

  // 3) click the progress bar at the right fraction (works on custom players)
  tried.push('progress bar');
  const reveal = async () => { const r = s.rect; await mouse('mouseMoved', r.x + Math.round(r.w / 2), r.y + Math.round(r.h / 2)); await sleep(500); };
  await reveal();
  const bar = await ev(fn(`const v = activeVideo(); if (!v) return null; const vr = v.getBoundingClientRect();
    const cands = [...document.querySelectorAll('[role=slider],input[type=range],[class*="progress" i],[class*="seek" i],[class*="scrub" i],[class*="timeline" i]')].map((e) => ({ e, r: visibleRect(e) })).filter((c) => c.r && c.r.width > 150 && c.r.height < 48 && c.r.right > vr.left && c.r.left < vr.right && c.r.bottom > vr.top - 10 && c.r.top < vr.bottom + 120);
    cands.sort((a, b) => b.r.width - a.r.width); const c = cands[0]; if (!c) return null;
    return { x: Math.round(c.r.left), y: Math.round(c.r.top + c.r.height / 2), w: Math.round(c.r.width) };`));
  if (bar) {
    await realClick(bar.x + Math.round(bar.w * (target / s0.d)), bar.y); await sleep(900);
    s = await mediaState();
    if (near(s)) return { ok: true, action: 'seek', method: 'progress bar', target, state: s };
  }
  return { ok: false, action: 'seek', target, state: s, error: `I tried to jump to ${fmtTime(target)} (${tried.join(', ')}) but the player stayed at ${fmtTime(s?.t)}. This site's player may block seeking.` };
}

// ── Like ──────────────────────────────────────────────────────────────────────
const FIND_LIKE = `
// "Like"/"Unlike"/"Liked", "Like this video…", "Like video…" — and NEVER "Liked by someone and 123 others" or "View likes", which open the list of who liked it.
const LIKE = /^(?:(?:un)?like|liked)\\s*$|^(?:un)?like (?:this |video |reel |post |short )+\\b|^i like this\\b/i, NOT = /liked by|view likes|who liked|comment|reply|photo|story|message|page|channel|dislike/i;
const seen = new Set(), out = [];
for (const el of document.querySelectorAll('[aria-label],[title],button,[role=button]')) {
  const lab = labelOf(el); if (!LIKE.test(lab) || NOT.test(lab)) continue;
  const c = clickableOf(el); if (seen.has(c)) continue; seen.add(c);
  if (c.tagName === 'A' && /liked_by|\\/likes\\b|\\/likers/.test(c.getAttribute('href') || '')) continue;   // a link to the likers list is not the Like button
  const r = visibleRect(c); if (!r) continue;
  const pressed = c.getAttribute('aria-pressed') === 'true' || el.getAttribute('aria-pressed') === 'true';
  out.push({ label: lab, liked: /^(?:un)?liked\\b|^unlike/i.test(lab) || pressed, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) });
}
const v = activeVideo(); let cx = innerWidth / 2, cy = innerHeight / 2; if (v) { const r = v.getBoundingClientRect(); cx = r.x + r.width / 2; cy = r.y + r.height / 2; }
out.sort((a, b) => Math.hypot(a.x - cx, a.y - cy) - Math.hypot(b.x - cx, b.y - cy));
`;
/** Double-tap the middle of the video: how Instagram Reels and TikTok like something when there is no usable Like button on screen. */
export async function doubleTapVideo() {
  const s = await mediaState(); if (!s?.ok) return false;
  const x = s.rect.x + Math.round(s.rect.w / 2), y = s.rect.y + Math.round(s.rect.h / 2);
  await mouse('mouseMoved', x, y);
  for (const n of [1, 2]) { await mouse('mousePressed', x, y, { button: 'left', buttons: 1, clickCount: n }); await mouse('mouseReleased', x, y, { button: 'left', buttons: 0, clickCount: n }); await sleep(70); }
  return true;
}
export async function likeCurrent({ unlike = false } = {}) {
  const find = () => ev(fn(`${FIND_LIKE} return out[0] || null;`));
  const a = await find();
  if (a) {
    if (a.liked === !unlike) return { ok: true, already: true, liked: a.liked, label: a.label, verified: true };      // never toggle the wrong way
    await realClick(a.x, a.y); await sleep(900);
    const b = await find();                                          // the item can re-render; accept a flipped label or aria-pressed
    if (b && b.liked === !unlike) return { ok: true, liked: b.liked, label: b.label, method: 'button', verified: true };
  }
  if (unlike) return { ok: false, error: a ? 'I clicked the Like button but the page did not show it as unliked.' : 'I could not find a Like button to un-like with.' };
  // No usable button (or it did not take): double-tap the video. It only ever likes (it never un-likes), so it is safe to try.
  if (!(await doubleTapVideo())) return { ok: false, error: 'There is no video on screen to like.' };
  await sleep(1000);
  const c = await find();
  if (c && c.liked) return { ok: true, liked: true, label: c.label, method: 'double-tap', verified: true };
  return { ok: true, verified: false, method: 'double-tap', note: 'I double-tapped the video, which likes it on Instagram and TikTok, but I could not see a Like button to confirm it worked.' };
}

// ── icon-only buttons: list what is on screen, click by accessible name ──────
export async function listControls(limit = 60) {
  return ev(fn(`const seen = new Set(), out = [];
    for (const el of document.querySelectorAll('a[href],button,[role=button],[role=link],[role=tab],[role=menuitem],[role=switch],[role=checkbox],input:not([type=hidden]),textarea,select,[onclick],[tabindex="0"],svg[aria-label]')) {
      const c = clickableOf(el); if (seen.has(c)) continue; seen.add(c);
      const r = visibleRect(c); if (!r) continue;
      const lab = labelOf(el) || labelOf(c); if (!lab) continue;
      out.push({ label: lab, role: c.getAttribute('role') || c.tagName.toLowerCase(), state: c.getAttribute('aria-pressed') || c.getAttribute('aria-checked') || c.getAttribute('aria-expanded') || null, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) });
    }
    out.sort((a, b) => a.y - b.y || a.x - b.x); return { ok: true, count: out.length, controls: out.slice(0, ${Number(limit)}), url: location.href };`));
}
export async function clickControl(name) {
  if (isNumberedTarget(name)) return clickNumbered(name);            // Phase 6: "#n" from the numbered snapshot
  const want = String(name || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!want) return { ok: false, error: 'Say which control to click.' };
  const r = await listControls(400);
  const score = (l) => { const x = l.toLowerCase(); return x === want ? 3 : x.startsWith(want) ? 2 : x.includes(want) ? 1 : 0; };
  const ranked = r.controls.map((c) => ({ ...c, s: score(c.label) })).filter((c) => c.s > 0).sort((a, b) => b.s - a.s);
  if (!ranked.length) return { ok: false, error: `Nothing on screen is labelled "${name}".`, available: r.controls.slice(0, 25).map((c) => c.label) };
  const top = ranked.filter((c) => c.s === ranked[0].s);
  if (top.length > 1 && top.some((c) => Math.abs(c.x - top[0].x) > 20 || Math.abs(c.y - top[0].y) > 20)) {
    return { ok: false, ambiguous: true, error: `Several controls match "${name}": ${top.slice(0, 5).map((c, i) => `${i + 1}. ${c.label} (${c.role})`).join('; ')}. Say which one.`, candidates: top.slice(0, 5) };
  }
  const c = top[0];
  // Phase 4: compare the page (and the clicked control's own state) before and after, and say what changed.
  const t = await trackEffect(() => realClick(c.x, c.y), { point: { x: c.x, y: c.y } });
  return { ok: true, clicked: c.label, role: c.role, changed: t.changed, effect: t.effect };
}

// ── general page scroll (real wheel; verified against the scroller that moved) ─
export async function pageScroll({ direction = 'down', amount } = {}) {
  const vp = await viewport();
  const dy = direction === 'up' ? -1 : 1;
  const read = () => ev(fn(`const l = [Math.round(scrollY)]; for (const e of document.querySelectorAll('*')) if (e.scrollHeight > e.clientHeight + 40 && e.clientHeight > 150 && e.scrollTop > 0) l.push(Math.round(e.scrollTop)); return l.join(',');`));
  const b = await read();
  const n = direction === 'top' || direction === 'bottom' ? 12 : 1;
  for (let i = 0; i < n; i++) { await wheel(Math.round(vp.w / 2), Math.round(vp.h / 2), (direction === 'top' ? -1 : direction === 'bottom' ? 1 : dy) * (Number(amount) || Math.round(vp.h * 0.85))); await sleep(direction === 'top' || direction === 'bottom' ? 120 : 0); }
  await sleep(450);
  const a = await read();
  return a !== b ? { ok: true, moved: true } : { ok: false, moved: false, error: direction === 'down' ? 'The page did not move — it is probably already at the bottom.' : direction === 'up' ? 'The page did not move — it is probably already at the top.' : 'The page did not move.' };
}

// ── "watch each reel, then go to the next" — bounded, verified, cancellable ──
export async function watchFeed({ count = 5, like = false, maxSecondsEach = 90, signal, onItem } = {}) {
  count = Math.max(1, Math.min(30, Math.floor(Number(count) || 1)));
  const log = []; const t0 = Date.now(); const CAP_MS = 25 * 60_000;
  for (let i = 1; i <= count; i++) {
    if (signal?.aborted) { log.push({ n: i, note: 'cancelled' }); break; }
    if (Date.now() - t0 > CAP_MS) { log.push({ n: i, note: 'stopped: 25 minute limit' }); break; }
    const w = await waitVideoComplete({ maxSeconds: maxSecondsEach, signal });
    const item = { n: i, finished: w.ok, how: w.how || w.reason, watchedSeconds: w.seconds };
    if (!w.ok && (w.reason === 'no_video' || w.reason === 'cancelled')) { item.error = w.error; log.push(item); break; }
    if (like) { const l = await likeCurrent().catch((e) => ({ ok: false, error: String(e?.message || e) })); item.liked = l.ok ? (l.already ? 'already liked' : 'liked') : `not liked: ${l.error}`; }
    if (i < count) {
      const s = await feedStep('next');
      item.next = s.ok ? `moved (${s.how})` : `did not move: ${s.error}`;
      if (!s.ok) { log.push(item); onItem?.(item); break; }
    }
    log.push(item); onItem?.(item);
  }
  const done = log.filter((x) => x.finished).length;
  return { ok: done > 0, watched: done, requested: count, items: log, stoppedEarly: log.length < count || log.some((x) => x.next?.startsWith('did not move')) };
}

// ── tools ─────────────────────────────────────────────────────────────────────
const SAFE = { effect: EFFECT.LOCAL_REVERSIBLE, confirm: false };
const stateLine = (s) => s ? `${fmtTime(s.t)}${s.d ? ' / ' + fmtTime(s.d) : ''}${s.paused ? ', paused' : ', playing'}${s.muted ? ', muted' : ''}` : 'no video';

export const MEDIA_TOOLS = {
  media_status: {
    id: 'media_status',
    description: 'What video is on screen right now (the one the user is looking at, even in a feed of many): position, length, paused/playing, muted.',
    schema: { type: 'object', properties: {} },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 15_000, retries: 0,
    handler: async () => { const s = await mediaState(); return s?.ok ? { ok: true, ...s } : { ok: false, error: 'No video is on screen.' }; },
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.ok ? stateLine(r) : (r?.error || 'no video') }),
  },

  media_control: {
    id: 'media_control',
    description: 'Control the video on screen: play, pause, mute, unmute, or seek. For seek pass `time` exactly as the user said it ("1:30", "1:30:00", "1:30hr" = 1 hour 30 minutes, "90 seconds", "1h 30m") or `by` for a relative jump in seconds (+30, -10). Every action is read back from the player; if the site blocks it, this says so.',
    schema: { type: 'object', properties: { action: { type: 'string', enum: ['play', 'pause', 'mute', 'unmute', 'seek'] }, time: { type: 'string', maxLength: 40 }, by: { type: 'number' } }, required: ['action'] },
    ...SAFE, timeoutMs: 45_000, retries: 0,
    handler: (a) => mediaControl(a),
    verify: async (a, r) => ({ verified: r?.ok === true, evidence: r?.ok ? `${a.action}${r.method ? ' via ' + r.method : ''} — now ${stateLine(r.state)}` : (r?.error || 'did not change') }),
  },

  feed_step: {
    id: 'feed_step',
    description: 'Go to the NEXT (or previous) reel / Short / video in a vertical feed, exactly one step. Uses real mouse-wheel and key input and only reports success if a different video is now on screen. Use this, not browser scrolling, on Instagram Reels, YouTube Shorts and TikTok.',
    schema: { type: 'object', properties: { direction: { type: 'string', enum: ['next', 'previous'] } } },
    ...SAFE, timeoutMs: 30_000, retries: 0,
    handler: (a) => feedStep(a.direction || 'next'),
    verify: async (_a, r) => ({ verified: r?.ok === true && r?.moved === true, evidence: r?.ok ? `a different video is now on screen (via ${r.how})` : (r?.error || 'did not move') }),
  },

  media_watch_feed: {
    id: 'media_watch_feed',
    description: 'Watch reels / Shorts one after another: let each one play through (reels loop, so one full loop counts), optionally Like it, then go to the next, for `count` items (max 30). Use for "scroll after each reel completes", "watch 10 reels and like them". Bounded and verified; stops and reports if a step fails.',
    schema: { type: 'object', properties: { count: { type: 'integer', minimum: 1, maximum: 30 }, like: { type: 'boolean', description: 'Like each one (never un-likes)' }, maxSecondsEach: { type: 'integer', minimum: 5, maximum: 600 } }, required: ['count'] },
    ...SAFE, timeoutMs: 26 * 60_000, retries: 0,
    handler: (a, ctx) => watchFeed({ count: a.count, like: Boolean(a.like), maxSecondsEach: a.maxSecondsEach || 90, signal: ctx?.signal }),
    verify: async (a, r) => ({ verified: r?.ok === true && r.watched >= 1 && !r.stoppedEarly, evidence: r ? `watched ${r.watched} of ${a.count}${r.stoppedEarly ? ' (stopped early — see items)' : ''}` : 'no result' }),
  },

  media_like: {
    id: 'media_like',
    description: 'Like (or unlike) the video / reel / Short currently on screen by clicking its Like button, even when it is only an icon. Reads the state first so it never toggles the wrong way, and checks the page afterwards.',
    schema: { type: 'object', properties: { unlike: { type: 'boolean' } } },
    ...SAFE, timeoutMs: 25_000, retries: 0,
    handler: (a) => likeCurrent({ unlike: Boolean(a.unlike) }),
    verify: async (_a, r) => ({ verified: r?.ok === true && r.verified !== false, evidence: r?.ok ? (r.verified === false ? r.note : r.already ? `already ${r.liked ? 'liked' : 'not liked'}` : `now shows "${r.label}"${r.method ? ` (via ${r.method})` : ''}`) : (r?.error || 'not liked') }),
  },

  browser_controls: {
    id: 'browser_controls',
    description: 'List the buttons, icons, links and fields visible on the current page with their accessible names (including icon-only buttons like Like, Comment, Share, Mute, Menu). Call this to learn what can be clicked before browser_click_control.',
    schema: { type: 'object', properties: {} },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 20_000, retries: 0,
    handler: async () => { const s = await takeSnapshot(); return s.ok ? { ok: true, count: s.count, controls: s.text, url: s.url } : listControls(60); },   // Phase 6: numbered, grouped by region; click with browser_click "#n"
    verify: async (_a, r) => ({ verified: r?.ok === true && r.count > 0, evidence: r?.ok ? `${r.count} visible control(s)` : 'could not read the page' }),
  },

  browser_click_control: {
    id: 'browser_click_control',
    description: 'Click a visible button or icon by its accessible name ("Share", "Comment", "Mute", "Settings", "Next"). Uses a real mouse click at its position. If several fit it does not click and lists them.',
    schema: { type: 'object', properties: { name: { type: 'string', maxLength: 120 } }, required: ['name'] },
    ...SAFE, timeoutMs: 25_000, retries: 0,
    handler: (a) => clickControl(a.name),
    verify: async (_a, r) => (r?.ok ? verifyFromEffect(r, `clicked "${r.clicked}": `) : { verified: false, evidence: r?.error || 'not clicked' }),
  },

  browser_scroll: {
    id: 'browser_scroll',
    description: 'Scroll the current page with the mouse wheel: down, up, top or bottom. Works on pages that scroll inside a panel. Reports whether the page actually moved. For reels/Shorts use feed_step instead.',
    schema: { type: 'object', properties: { direction: { type: 'string', enum: ['down', 'up', 'top', 'bottom'] }, amount: { type: 'integer', description: 'pixels (default about one screen)' } } },
    ...SAFE, timeoutMs: 20_000, retries: 0,
    handler: (a) => pageScroll(a),
    verify: async (_a, r) => ({ verified: r?.moved === true, evidence: r?.moved ? 'the page moved' : (r?.error || 'the page did not move') }),
  },
};
