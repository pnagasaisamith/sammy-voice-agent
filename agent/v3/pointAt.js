// agent/v3/pointAt.js — "CLICK WHAT I MEAN".
//
// "click the top-left icon", "press the blue button", "open the third
// option", "the search icon on the right", "the second one". Resolves the
// user's words against a live map of the page's visible, interactive,
// top-most elements (role, accessible name, position, colour), highlights
// the pick, clicks it like a mouse, and checks something actually changed.
// Ambiguous → numbered candidates on the page and a question, never a guess.

import { cdpEvaluate, cdpPage } from '../computer/cdpAutomation.js';

// Runs in the page. Marks each candidate with data-sammy-i for highlighting.
export const MAP_PAGE = `() => {
  const SEL = 'a[href],button,input:not([type=hidden]),select,textarea,summary,video,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=option],[role=switch],[role=combobox],[role=searchbox],[onclick],[tabindex]:not([tabindex="-1"])';
  const vw = innerWidth, vh = innerHeight, out = [], seen = new Set();
  document.querySelectorAll('[data-sammy-i]').forEach((e) => e.removeAttribute('data-sammy-i'));
  for (const el of document.querySelectorAll(SEL)) {
    const r = el.getBoundingClientRect();
    if (r.width < 6 || r.height < 6 || r.bottom <= 0 || r.right <= 0 || r.top >= vh || r.left >= vw) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || +cs.opacity < 0.1 || cs.pointerEvents === 'none') continue;
    const cx = Math.min(vw - 1, Math.max(0, r.left + r.width / 2)), cy = Math.min(vh - 1, Math.max(0, r.top + r.height / 2));
    const hit = document.elementFromPoint(cx, cy);
    if (!hit || !(hit === el || el.contains(hit) || hit.contains(el))) continue;          // covered
    const key = Math.round(r.left) + ':' + Math.round(r.top) + ':' + Math.round(r.width);
    if (seen.has(key)) continue; seen.add(key);                                         // nested twins
    const img = el.querySelector('img[alt],svg title');
    const name = (el.getAttribute('aria-label') || el.getAttribute('title') || (el.labels && el.labels[0] && el.labels[0].innerText) || (el.innerText || '').trim() || el.value || el.getAttribute('placeholder') || el.getAttribute('alt') || (img && (img.getAttribute('alt') || img.textContent)) || el.getAttribute('name') || '').replace(/\\s+/g, ' ').trim().slice(0, 90);
    const t = (el.type || '').toLowerCase();
    const role = el.getAttribute('role') || ({ A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', VIDEO: 'video', SUMMARY: 'button',
      INPUT: t === 'checkbox' ? 'checkbox' : t === 'radio' ? 'radio' : /^(submit|button|reset|image)$/.test(t) ? 'button' : t === 'search' ? 'searchbox' : 'textbox' })[el.tagName] || 'button';
    const icon = !(el.innerText || '').trim() && !!el.querySelector('svg,img,i,[class*=icon],[class*=Icon]');
    const bg = cs.backgroundColor !== 'rgba(0, 0, 0, 0)' ? cs.backgroundColor : '';
    el.setAttribute('data-sammy-i', out.length);
    out.push({ i: out.length, role, name, icon, id: el.id || '', ph: el.getAttribute('placeholder') || '', type: t, x: r.left, y: r.top, w: r.width, h: r.height, bg, fg: cs.color,
      disabled: !!el.disabled || el.getAttribute('aria-disabled') === 'true', checked: !!el.checked, href: el.href || '',
      inNav: !!el.closest('header,nav,[role=banner],[role=navigation],[role=toolbar]'), inList: !!el.closest('li,[role=listbox],[role=menu],[role=list],[role=radiogroup],[role=listitem],table') });
    if (out.length >= 500) break;
  }
  return { vw, vh, url: location.href, items: out };
}`;

const ORD = { first: 1, '1st': 1, one: 1, second: 2, '2nd': 2, two: 2, third: 3, '3rd': 3, three: 3, fourth: 4, '4th': 4, four: 4, fifth: 5, '5th': 5, five: 5,
  sixth: 6, '6th': 6, six: 6, seventh: 7, '7th': 7, seven: 7, eighth: 8, '8th': 8, eight: 8, ninth: 9, '9th': 9, nine: 9, tenth: 10, '10th': 10, ten: 10, last: -1 };
const POS = ['top', 'bottom', 'left', 'right', 'middle', 'center', 'centre', 'upper', 'lower'];
const COLORS = ['red', 'blue', 'green', 'yellow', 'orange', 'purple', 'pink', 'white', 'black', 'gray', 'grey'];
const ROLE_WORDS = {
  button: ['button'], icon: ['button', 'link'], link: ['link'], tab: ['tab', 'link', 'button'], checkbox: ['checkbox', 'switch'], box: ['checkbox', 'textbox'],
  toggle: ['switch', 'checkbox', 'button'], switch: ['switch', 'checkbox'], menu: ['button', 'menuitem', 'link'], option: ['option', 'radio', 'menuitem', 'link', 'button'],
  radio: ['radio'], field: ['textbox', 'searchbox', 'combobox'], input: ['textbox', 'searchbox'], dropdown: ['combobox', 'button'],
  video: ['link', 'video'], result: ['link'], item: ['link', 'button', 'menuitem', 'option'], image: ['link', 'button'], picture: ['link', 'button'],
};
const FILLER = new Set('the a an on in at of to that this thing one please now it its near beside next by with and for me my button icon link tab item option field box menu video result image picture click press tap hit select choose open play check uncheck toggle side corner page screen'.split(' '));

export function parseRef(text) {
  const s = String(text || '').toLowerCase().replace(/[^\w\s-]/g, ' ');
  const words = s.split(/\s+/).filter(Boolean);
  const verb = (words[0] || '').match(/^(click|press|tap|hit|select|choose|open|play|check|uncheck|toggle)$/) ? words.shift() : 'click';
  const ref = { verb, ordinal: null, pos: [], colors: [], roleWord: null, terms: [] };
  for (const w of words) {
    if (ORD[w] != null && ref.ordinal == null) ref.ordinal = ORD[w];
    else if (POS.includes(w)) ref.pos.push(w === 'upper' ? 'top' : w === 'lower' ? 'bottom' : w === 'centre' ? 'center' : w);
    else if (COLORS.includes(w)) ref.colors.push(w === 'grey' ? 'gray' : w);
    else if (ROLE_WORDS[w.replace(/s$/, '')] && !ref.roleWord) ref.roleWord = w.replace(/s$/, '');
    else if (!FILLER.has(w) && !/^\d+$/.test(w)) ref.terms.push(w);
  }
  if (/\bsearch\b/.test(s) && !ref.terms.includes('search')) ref.terms.push('search');
  return ref;
}

function colorName(css) {
  const m = String(css || '').match(/(\d+),\s*(\d+),\s*(\d+)/); if (!m) return null;
  const [r, g, b] = m.slice(1, 4).map(Number), mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 510, d = mx - mn;
  if (d < 28) return l > 0.85 ? 'white' : l < 0.15 ? 'black' : 'gray';
  let h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; h = (h * 60 + 360) % 360;
  return h < 15 || h >= 340 ? (l > 0.7 ? 'pink' : 'red') : h < 45 ? 'orange' : h < 70 ? 'yellow' : h < 165 ? 'green' : h < 255 ? 'blue' : h < 290 ? 'purple' : 'pink';
}

/** Score page items against a parsed reference. Pure — unit-tested below. */
export function rank(map, ref) {
  const { vw, vh } = map;
  let items = map.items.filter((it) => !it.disabled);
  if (ref.roleWord) {
    const roles = ROLE_WORDS[ref.roleWord];
    let f = items.filter((it) => roles.includes(it.role));
    if (ref.roleWord === 'icon') { const real = f.filter((it) => it.icon); f = real.length ? real : f.filter((it) => it.name.length <= 3 || (it.w <= 64 && it.h <= 64)); }
    // 'the third option / item / result': the list in the content, not the toolbar.
    if (/^(option|item|result|video)$/.test(ref.roleWord)) { const body = f.filter((it) => !it.inNav); if (body.length) f = body; const listed = f.filter((it) => it.inList); if (listed.length >= 2) f = listed; }
    if (ref.roleWord === 'video') { const v = f.filter((it) => it.role === 'video' || /\/watch\?|\/video|\/shorts\/|vimeo\.com\/\d/.test(it.href || '')); f = v.length ? v : f.filter((it) => it.name.length >= 12); }
    if (ref.roleWord === 'result') f = f.filter((it) => it.name.length >= 12);
    // Asked for a kind of thing (video, checkbox…) and none is there: no click at all, never 'anything'.
    if (!f.length) return [];
    items = f;
  }
  const tokens = (n) => String(n).toLowerCase().split(/[^\w]+/).filter(Boolean);
  const scored = items.map((it) => {
    const nt = tokens(it.name);
    const nameHit = ref.terms.length ? ref.terms.filter((t) => nt.some((w) => w === t || w.startsWith(t) || (t.length > 4 && w.includes(t)))).length / ref.terms.length : 0;
    const cx = (it.x + it.w / 2) / vw, cy = (it.y + it.h / 2) / vh;
    let pos = 0;
    for (const p of ref.pos) pos += p === 'top' ? 1 - cy : p === 'bottom' ? cy : p === 'left' ? 1 - cx : p === 'right' ? cx : 1 - Math.hypot(cx - 0.5, cy - 0.5) * 1.4;
    if (ref.pos.length) pos /= ref.pos.length;
    const col = ref.colors.length ? (ref.colors.includes(colorName(it.bg)) || ref.colors.includes(colorName(it.fg)) ? 1 : 0) : 0;
    const score = (ref.terms.length ? nameHit * 2 : 0) + pos + col * 1.2;
    return { it, score, nameHit, col };
  });
  let pool = scored;
  if (ref.terms.length) pool = pool.filter((s) => s.nameHit > 0);
  if (ref.colors.length) { const c = pool.filter((s) => s.col); if (c.length) pool = c; else pool = []; }
  if (ref.ordinal != null) {
    // "the third option": reading order among what matches the rest of the description.
    const ordered = [...pool].sort((a, b) => (Math.abs(a.it.y - b.it.y) > 12 ? a.it.y - b.it.y : a.it.x - b.it.x));
    const pick = ref.ordinal === -1 ? ordered[ordered.length - 1] : ordered[ref.ordinal - 1];
    return pick ? [{ ...pick, score: 99 }] : [];
  }
  return pool.sort((a, b) => b.score - a.score);
}

/** Highlight: chosen (blue), or numbered candidates (red labels). Auto-clears. */
async function highlight(indices, { numbered = false, ms = 1800 } = {}) {
  await cdpEvaluate(`() => {
    document.querySelectorAll('.__sammy_hl').forEach((n) => n.remove());
    ${JSON.stringify(indices)}.forEach((i, k) => {
      const el = document.querySelector('[data-sammy-i="' + i + '"]'); if (!el) return;
      const r = el.getBoundingClientRect(), d = document.createElement('div');
      d.className = '__sammy_hl';
      d.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;border-radius:8px;transition:opacity .3s;' +
        'left:' + (r.left - 4) + 'px;top:' + (r.top - 4) + 'px;width:' + (r.width + 8) + 'px;height:' + (r.height + 8) + 'px;' +
        'border:2px solid ${numbered ? '#FF354F' : '#287BFF'};box-shadow:0 0 0 4px ${numbered ? 'rgba(255,53,79,.25)' : 'rgba(40,123,255,.3)'},0 0 24px ${numbered ? 'rgba(255,53,79,.4)' : 'rgba(72,166,255,.5)'};';
      ${numbered ? `const b = document.createElement('span'); b.textContent = k + 1;
      b.style.cssText = 'position:absolute;left:-12px;top:-12px;min-width:22px;height:22px;border-radius:11px;background:#FF354F;color:#fff;font:700 12px/22px system-ui;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,.5)';
      d.appendChild(b);` : ''}
      document.body.appendChild(d);
    });
    setTimeout(() => document.querySelectorAll('.__sammy_hl').forEach((n) => { n.style.opacity = 0; setTimeout(() => n.remove(), 300); }), ${ms});
    return true;
  }`);
}

export async function realClick(it) {
  const x = Math.round(it.x + it.w / 2), y = Math.round(it.y + it.h / 2);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await cdpPage('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
  }
}

const fingerprint = `() => location.href + '|' + document.title + '|' + document.body.innerText.length + '|' + (document.activeElement && document.activeElement.tagName) + '|' + document.querySelectorAll('[aria-expanded=true],[aria-checked=true],:checked,dialog[open]').length + '|' + (document.fullscreenElement ? 1 : 0)`;

let lastAsk = null; // { url, items } — for "the second one" after a question

function label(it) { return it.name ? `“${it.name.slice(0, 50)}”` : `the ${it.icon ? 'icon' : it.role} at ${Math.round(it.x)},${Math.round(it.y)}`; }

async function act(it) {
  await highlight([it.i], { ms: 1400 });
  const before = await cdpEvaluate(fingerprint).catch(() => '');
  await new Promise((r) => setTimeout(r, 220)); // let the user see the outline first
  await realClick(it);
  let after = before;
  for (let k = 0; k < 8 && after === before; k++) { await new Promise((r) => setTimeout(r, 150)); after = await cdpEvaluate(fingerprint).catch(() => 'navigated'); }
  return after !== before
    ? { handled: true, ok: true, verified: true, message: `Clicked ${label(it)}.` }
    : { handled: true, ok: true, verified: false, message: `Clicked ${label(it)} — I couldn't see anything change on the page, so check it did what you wanted.` };
}

/**
 * Resolve and click. Returns { handled:false } when the words don't describe
 * anything on this page (the planner / vision takes over).
 */
export async function clickWhatIMean(text, retried = false) {
  const map = await cdpEvaluate(MAP_PAGE);
  if (!map?.items?.length) { if (retried) return { handled: false }; await new Promise((r) => setTimeout(r, 700)); return clickWhatIMean(text, true); }

  // Follow-up to a question: "2", "the second one", "number 3".
  const follow = String(text).toLowerCase().match(/^(?:the\s+)?(?:number\s+)?(\d+|first|second|third|fourth|fifth|last)(?:\s+one)?$/);
  if (follow && lastAsk && lastAsk.url === map.url) {
    const n = /^\d+$/.test(follow[1]) ? Number(follow[1]) : ORD[follow[1]];
    const want = n === -1 ? lastAsk.items[lastAsk.items.length - 1] : lastAsk.items[n - 1];
    const it = want && map.items.find((x) => x.name === want.name && Math.abs(x.x - want.x) < 30 && Math.abs(x.y - want.y) < 30);
    lastAsk = null;
    if (it) return act(it);
  }

  const ref = parseRef(text);
  if (!ref.terms.length && !ref.pos.length && !ref.colors.length && ref.ordinal == null && !ref.roleWord) return { handled: false };
  const ranked = rank(map, ref);
  // Still rendering (results arrive after load): look once more before giving up.
  if (!ranked.length) { if (retried) return { handled: false }; await new Promise((r) => setTimeout(r, 700)); return clickWhatIMean(text, true); }
  const [a, b] = ranked;
  // Clear winner, or a description specific enough to stand on its own.
  const clear = !b || a.score >= 99 || a.score - b.score >= 0.25 || (ref.terms.length && a.nameHit === 1 && b.nameHit < 1);
  if (clear) return act(a.it);
  const top = ranked.slice(0, Math.min(4, ranked.length)).map((s) => s.it);
  lastAsk = { url: map.url, items: top };
  await highlight(top.map((it) => it.i), { numbered: true, ms: 15000 });
  return { handled: true, ok: false, ask: true, message: `I see ${top.length} that could be it (numbered on the page): ${top.map((it, k) => `${k + 1}. ${it.name ? it.name.slice(0, 40) : (it.icon ? 'icon' : it.role)}`).join('  ')}. Which one?` };
}

// Self-check: node agent/v3/pointAt.js
if (process.argv[1] && process.argv[1].endsWith('pointAt.js')) {
  const assert = (await import('node:assert')).default;
  const map = { vw: 1000, vh: 800, items: [
    { i: 0, role: 'button', name: '', icon: true, x: 10, y: 10, w: 30, h: 30, bg: '', fg: 'rgb(255,255,255)' },          // top-left icon (menu)
    { i: 1, role: 'link', name: 'YouTube Home', icon: false, x: 60, y: 10, w: 90, h: 30, bg: '', fg: '' },
    { i: 2, role: 'button', name: 'Search', icon: true, x: 900, y: 10, w: 40, h: 30, bg: '', fg: '' },                       // search icon right
    { i: 3, role: 'button', name: 'Subscribe', icon: false, x: 300, y: 500, w: 100, h: 36, bg: 'rgb(204,0,0)', fg: '' },     // red button
    { i: 4, role: 'button', name: 'Join', icon: false, x: 450, y: 500, w: 80, h: 36, bg: 'rgb(40,123,255)', fg: '' },         // blue button
    { i: 5, role: 'button', name: 'Share', icon: false, x: 560, y: 500, w: 80, h: 36, bg: 'rgb(40,123,255)', fg: '' },        // blue button 2
    { i: 6, role: 'link', name: 'Channa Mereya Full Video', icon: false, x: 300, y: 150, w: 300, h: 20, bg: '', fg: '', href: 'https://www.youtube.com/watch?v=a' },
    { i: 7, role: 'link', name: 'Kesariya Full Song Video', icon: false, x: 300, y: 250, w: 300, h: 20, bg: '', fg: '', href: 'https://www.youtube.com/watch?v=b' },
  ] };
  const top = (t) => rank(map, parseRef(t))[0]?.it.i;
  assert.equal(top('click the top left icon'), 0);
  assert.equal(top('click the search icon on the right'), 2);
  assert.equal(top('press the red button'), 3);
  assert.equal(top('click subscribe'), 3);
  assert.equal(top('open the second video'), 7);
  assert.equal(top('play the first video'), 6);
  const blue = rank(map, parseRef('press the blue button'));
  assert.equal(blue.length, 2); assert.ok(blue[0].score - blue[1].score < 0.25, 'two blue buttons must be ambiguous');
  assert.equal(rank(map, parseRef('click the purple button')).length, 0);
  console.log('pointAt: all checks pass');
}
