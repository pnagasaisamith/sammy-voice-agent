// agent/v3/snapshot.js — Phase 6: a NUMBERED snapshot of what is clickable on ANY page.
//
// On an unfamiliar page a small model guesses at selectors and text. This gives it a short numbered list of the visible,
// enabled, interactive elements grouped by page region:
//
//   [dialog: Cookies]  [1] button "Accept all"  [2] button "Reject"
//   [header]           [3] textbox "Search"  [4] button "Search"
//   [main]             [5] link "Second article title…"  [6] button "Like" (pressed=false)
//
// browser_click / browser_type then accept "#6". The click is a real mouse click at the element's centre, after checking the
// page has not changed since the snapshot (otherwise: "page changed — read it again"), and that nothing is covering it.
//
// Nothing here knows a site or an example: it reads standard structure only (roles, ARIA, landmarks, dialogs).
// The element references live IN THE PAGE (window.__sammySnap), so a number can never point at a different element after the
// page re-renders; only small metadata is kept on the mission (world.snapshot).
import { cdpEvaluate, cdpPage } from '../computer/cdpAutomation.js';
import { PAGE_STATE_SRC } from '../computer/pageState.js';
import { trackEffect } from './effect.js';

export const SNAPSHOT_LIMIT = 60;
const LABEL_MAX = 70;

// Page side. No backticks, no dollar-brace, doubled backslashes (this is a template literal).
const TAKE_FN = (limit) => `() => {
  ${PAGE_STATE_SRC}
  const LIMIT = ${Number(limit) || 60};
  const SEL = 'a[href],button,input:not([type=hidden]),textarea,select,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[role=switch],[role=checkbox],[role=radio],[role=combobox],[role=searchbox],[role=textbox],[contenteditable=true],[onclick],[tabindex="0"]';
  const REGION_ORDER = ['dialog', 'header', 'nav', 'main', 'aside', 'footer'];
  const hiddenByAncestor = (el) => !!el.closest('[aria-hidden=true],[inert],[hidden]');
  const clickable = (el) => el.closest('button,[role=button],[role=link],[role=tab],[role=menuitem],[role=switch],[role=checkbox],a[href],summary,[onclick]') || el;
  const regionOf = (el) => {
    const d = el.closest('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]');
    if (d && __vis(d)) return 'dialog: ' + (__dialogName(d) || 'untitled');
    if (el.closest('header,[role=banner]')) return 'header';
    if (el.closest('nav,[role=navigation]')) return 'nav';
    if (el.closest('footer,[role=contentinfo]')) return 'footer';
    if (el.closest('aside,[role=complementary]')) return 'aside';
    return 'main';
  };
  const vw = innerWidth, vh = innerHeight;
  const seen = new Set(), found = [];
  let order = 0, below = 0, above = 0;
  for (const raw of document.querySelectorAll(SEL)) {
    const el = clickable(raw);
    if (seen.has(el)) continue; seen.add(el);
    if (hiddenByAncestor(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) continue;
    if (r.right <= 0 || r.left >= vw) continue;
    if (r.top >= vh || r.bottom <= 0) {                // on the page but not on screen: only counted, so the model knows to scroll
      const csx = getComputedStyle(el);
      if (csx.visibility !== 'hidden' && csx.display !== 'none' && !el.disabled) { if (r.top >= vh) below++; else above++; }
      continue;
    }
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0 || cs.pointerEvents === 'none') continue;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
    if (el.tagName === 'A' && !el.getAttribute('href') && !el.getAttribute('role') && !el.hasAttribute('onclick')) continue;
    const st = __state(el);
    const isField = /^(textbox|combobox|checkbox|radio)$/.test(st.role) || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
    let label = st.label;
    if (!label && el.id && isField) { const l = document.querySelector('label[for="' + el.id.replace(/"/g, '') + '"]'); if (l) label = __norm(l.innerText).slice(0, 60); }
    if (!label && isField) { const l = el.closest('label'); if (l) label = __norm(l.innerText).slice(0, 60); }
    if (!label && isField) label = __norm(el.getAttribute('placeholder') || el.getAttribute('name') || el.getAttribute('id') || '').slice(0, 60);
    found.push({ el, region: regionOf(el), role: st.role, label, pressed: st.pressed, expanded: st.expanded, checked: st.checked, selected: st.selected,
                 type: (el.getAttribute('type') || '').toLowerCase(), order: order++, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) });
  }
  // A popup comes first (it is what the person must deal with), then the page by region, each in reading order.
  const total = found.length;
  const rank = (r) => { const base = r.startsWith('dialog') ? 'dialog' : r; const i = REGION_ORDER.indexOf(base); return i < 0 ? 3 : i; };
  const ordered = found.slice().sort((a, b) => rank(a.region) - rank(b.region) || a.order - b.order);
  // The page's own content keeps a share of the list: on a shop or a ticket site the header and menus alone used up all 60
  // slots and the "Add to cart" / "Book" buttons in the main part never reached the model (found by testing/train).
  const picked = new Set();
  for (const f of ordered) if (f.region.startsWith('dialog')) picked.add(f);
  let mainTaken = 0; const mainBudget = Math.ceil(LIMIT * 0.6);
  for (const f of ordered) if (f.region === 'main' && picked.size < LIMIT && mainTaken < mainBudget) { picked.add(f); mainTaken++; }
  for (const f of ordered) if (picked.size < LIMIT) picked.add(f);
  let kept = ordered.filter((f) => picked.has(f));
  kept = kept.slice(0, LIMIT);
  const id = (window.__sammySnapId = (window.__sammySnapId || 0) + 1);
  window.__sammySnap = { id, url: location.href, title: document.title, els: kept.map((k) => k.el), labels: kept.map((k) => k.label) };
  return {
    id, url: location.href, title: document.title, total, truncated: Math.max(0, total - kept.length), below, above,
    items: kept.map((k, i) => ({ n: i + 1, region: k.region, role: k.role, label: k.label, pressed: k.pressed, expanded: k.expanded, checked: k.checked, selected: k.selected, type: k.type, x: k.x, y: k.y })),
  };
}`;

const short = (s, n = LABEL_MAX) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

/** One item as text: `[5] link "Second article…"` or `[6] button "Like" (pressed=false)`. Pure. */
export function formatItem(it) {
  const state = it.pressed != null ? ` (pressed=${it.pressed})` : it.expanded != null ? ` (expanded=${it.expanded})` : it.checked != null ? ` (checked=${it.checked})` : it.selected != null ? ` (selected=${it.selected})` : '';
  const kind = it.role === 'textbox' && it.type === 'password' ? 'password field' : it.role;
  return `[${it.n}] ${kind} "${short(it.label)}"${state}`;
}

/** The whole snapshot as the short text the model reads: one line per region, then a note if more is off screen. Pure. */
export function formatSnapshot(items, { below = 0, above = 0, truncated = 0 } = {}) {
  const lines = []; let cur = null;
  for (const it of items || []) {
    if (!cur || cur.region !== it.region) { cur = { region: it.region, parts: [] }; lines.push(cur); }
    cur.parts.push(formatItem(it));
  }
  const out = lines.map((l) => `[${l.region}] ${l.parts.join('  ')}`);
  const more = [];
  if (truncated) more.push(`${truncated} more on screen not listed`);
  if (below) more.push(`${below} below (scroll down)`);
  if (above) more.push(`${above} above (scroll up)`);
  if (more.length) out.push(`(${more.join('; ')})`);
  return out.join('\n');
}

/** Read the page now. Returns { ok, id, url, title, count, total, truncated, items, text } or { ok:false, error }. */
export async function takeSnapshot({ limit = SNAPSHOT_LIMIT, evaluate = cdpEvaluate } = {}) {
  let s;
  try { s = await evaluate(TAKE_FN(limit)); } catch (e) { return { ok: false, error: `could not read the page: ${String(e?.message || e).slice(0, 120)}` }; }
  if (!s) return { ok: false, error: 'no page is open' };
  return { ok: true, id: s.id, url: s.url, title: s.title, count: s.items.length, total: s.total, truncated: s.truncated, below: s.below, above: s.above, items: s.items, text: formatSnapshot(s.items, s) };
}

/** Keep only small metadata on the mission (the element references stay in the page). */
export function rememberSnapshot(world, snap) {
  if (!world || !snap?.ok) return;
  world.snapshot = { id: snap.id, url: snap.url, title: snap.title, count: snap.count, takenAt: Date.now() };
}

export const isNumberedTarget = (t) => /^\s*#\s*\d{1,3}\s*$/.test(String(t ?? ''));
export const numberOf = (t) => Number(String(t).replace(/[^\d]/g, ''));

// Page side: find element #n of the CURRENT snapshot; refuse if the page changed; scroll it into view; report its centre and
// whether something else covers that point.
const RESOLVE_FN = (n, snapId) => `() => {
  ${PAGE_STATE_SRC}
  const S = window.__sammySnap;
  if (!S) return { ok: false, reason: 'no_snapshot' };
  ${snapId == null ? '' : `if (S.id !== ${Number(snapId)}) return { ok: false, reason: 'stale', detail: 'a newer snapshot exists' };`}
  const el = S.els[${Number(n) - 1}];
  if (!el) return { ok: false, reason: 'out_of_range', count: S.els.length };
  if (location.href !== S.url) return { ok: false, reason: 'stale', detail: 'the address changed' };
  if (!el.isConnected) return { ok: false, reason: 'stale', detail: 'that element is gone' };
  if (S.labels[${Number(n) - 1}] !== __label(el) && !/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && !el.isContentEditable) return { ok: false, reason: 'stale', detail: 'that element now reads differently' };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return { ok: false, reason: 'stale', detail: 'that element is no longer visible' };
  const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
  const top = document.elementFromPoint(x, y);
  const covered = top && top !== el && !el.contains(top) && !top.contains(el);
  window.__sammyClicked = el;
  return { ok: true, x, y, covered: covered ? (__label(top) || top.tagName.toLowerCase()) : null, label: S.labels[${Number(n) - 1}], state: __state(el) };
}`;

/**
 * Resolve "#n" to a point on screen, or an honest refusal. Never throws.
 * The number is checked against the page itself (same address, element still there, same name): that is what "the page
 * changed since the snapshot" means. (The element references live in the page, so a number can never silently point at a
 * different element after a re-render.)
 */
export async function resolveNumbered(target, { evaluate = cdpEvaluate } = {}) {
  const n = numberOf(target);
  if (!(n >= 1)) return { ok: false, error: `"${target}" is not a snapshot number` };
  let r;
  try { r = await evaluate(RESOLVE_FN(n, null)); } catch (e) { return { ok: false, error: `could not reach the page: ${String(e?.message || e).slice(0, 100)}` }; }
  if (!r?.ok) {
    if (r?.reason === 'no_snapshot') return { ok: false, error: `there is no numbered snapshot yet — call browser_read_page or browser_controls first, then use #${n}` };
    if (r?.reason === 'stale') return { ok: false, stale: true, error: `page changed — read it again (browser_read_page), then pick the number from the new list (${r.detail})` };
    if (r?.reason === 'out_of_range') return { ok: false, error: `#${n} does not exist: the snapshot has ${r.count} numbered controls` };
    return { ok: false, error: 'could not resolve that number' };
  }
  if (r.covered) return { ok: false, covered: true, error: `#${n} is covered by something else on the page ("${short(r.covered, 40)}"): deal with that first (a popup or banner), then read the page again` };
  return { ok: true, n, x: r.x, y: r.y, label: r.label, el: r.state };
}

/** A real mouse click at a point. */
export async function mouseClickAt(x, y) {
  await cdpPage('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdpPage('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await cdpPage('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
}

/** Click "#n" with a real mouse click and report what it changed (Phase 4). Refusals are { ok:false, error } — nothing is clicked. */
export async function clickNumbered(target, { settle = null } = {}) {
  const r = await resolveNumbered(target);
  if (!r.ok) return r;
  const t = await trackEffect(async () => { await mouseClickAt(r.x, r.y); return { el: r.el }; }, { settle });
  return { ok: true, n: r.n, clicked: r.label ? `#${r.n} ${r.label}` : `#${r.n}`, label: r.label, role: r.el?.role, changed: t.changed, effect: t.effect };
}

const TEXT_ROLES = /^(textbox|searchbox|combobox)$/;
/** For typing: confirm "#n" is a text field and mark it so the normal typing code can find exactly that element. */
export async function tagNumberedField(target, { evaluate = cdpEvaluate } = {}) {
  const r = await resolveNumbered(target, { evaluate });
  if (!r.ok) return r;
  if (!TEXT_ROLES.test(r.el?.role || '') && !['input', 'textarea'].includes(r.el?.tag)) return { ok: false, error: `#${r.n} is a ${r.el?.role || 'control'} ("${short(r.label, 40)}"), not a text field` };
  try { await evaluate(`() => { document.querySelectorAll('[data-sammy-n]').forEach((e) => e.removeAttribute('data-sammy-n')); const el = window.__sammySnap && window.__sammySnap.els[${r.n - 1}]; if (el) el.setAttribute('data-sammy-n', '1'); return Boolean(el); }`); }
  catch { return { ok: false, error: 'could not reach the field' }; }
  return { ok: true, selector: '[data-sammy-n="1"]', n: r.n, label: r.label };
}
export async function untagNumberedField({ evaluate = cdpEvaluate } = {}) {
  try { await evaluate(`() => { document.querySelectorAll('[data-sammy-n]').forEach((e) => e.removeAttribute('data-sammy-n')); return true; }`); } catch { /* page gone */ }
}
