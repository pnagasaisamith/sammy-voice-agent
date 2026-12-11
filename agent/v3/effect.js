// agent/v3/effect.js — Phase 4: every browser action reports WHAT CHANGED.
//
// A click that the model cannot see the result of gets repeated, or reported as success. So each click/type takes a signature
// of the page before and after (URL, title, size, focus, open dialogs, and the state of the clicked control itself), polls for
// up to 1.5 s, and returns { changed, effect } in plain words. No visible change is UNKNOWN, never success.
//
// This module knows no site, phrase or example. It compares standard structure (ARIA state, dialogs, focus, URL).
import { cdpEvaluate } from '../computer/cdpAutomation.js';
import { SIGNATURE_FN, markAtFn } from '../computer/pageState.js';

const short = (s, n = 60) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const shortUrl = (u) => { try { const x = new URL(u); return (x.host + x.pathname + x.search + x.hash).replace(/\/$/, '').slice(0, 90); } catch { return short(u, 90); } };
const q = (s) => `"${short(s, 50)}"`;

// ── pure: compare two signatures ──────────────────────────────────────────────

/**
 * What changed between `before` and `after`?  `clickedBefore` is the state of the control that was acted on, read just
 * before the action. Returns { changed, kind, effect } — `effect` is one line the model can read.
 * Order matters: the strongest, least ambiguous evidence first.
 */
export function describeEffect(before, after, clickedBefore = null, { ignoreFocus = false } = {}) {
  if (!before || !after) return { changed: false, kind: 'unreadable', effect: 'nothing visible changed (the page could not be read afterwards)' };

  if (before.url !== after.url) return { changed: true, kind: 'url', effect: `URL changed to ${shortUrl(after.url)}` };

  const bd = before.dialogs || [], ad = after.dialogs || [];
  if (ad.length > bd.length) { const name = ad.find((n) => !bd.includes(n)) ?? ad[ad.length - 1]; return { changed: true, kind: 'dialog', effect: `dialog opened: ${short(name || 'untitled') || 'untitled'}` }; }
  if (ad.length < bd.length) { const name = bd.find((n) => !ad.includes(n)) ?? bd[bd.length - 1]; return { changed: true, kind: 'dialog', effect: `dialog closed${name ? `: ${short(name)}` : ''}` }; }

  const a = after.clicked, b = clickedBefore;
  if (a && b) {
    const role = b.role && b.role !== 'div' && b.role !== 'span' ? b.role : 'control';
    if (!a.connected || (b.visible && !a.visible)) return { changed: true, kind: 'removed', effect: `the clicked ${role} ${q(b.label)} went away` };   // a removed control's other state means nothing
    const flipped = (x, y) => x !== y && (x != null || y != null);
    const labelChanged = a.label !== b.label && Boolean(a.label || b.label);
    const lblPair = `${short(b.label) || 'unlabelled'} → ${short(a.label) || 'unlabelled'}`;
    if (flipped(b.pressed, a.pressed)) return { changed: true, kind: 'state', effect: `${role} now ${a.pressed === 'true' ? 'pressed' : a.pressed === 'mixed' ? 'partly pressed' : 'unpressed'} (${labelChanged ? lblPair : short(a.label) || 'unlabelled'})` };
    if (flipped(b.checked, a.checked)) return { changed: true, kind: 'state', effect: `${role} now ${a.checked === 'true' ? 'checked' : a.checked === 'mixed' ? 'partly checked' : 'unchecked'} (${short(a.label) || 'unlabelled'})` };
    if (flipped(b.expanded, a.expanded)) return { changed: true, kind: 'expanded', effect: `${a.expanded === 'true' ? 'menu opened' : 'menu closed'} (${short(a.label) || 'unlabelled'})` };
    if (flipped(b.selected, a.selected)) return { changed: true, kind: 'state', effect: `${role} now ${a.selected === 'true' ? 'selected' : 'unselected'} (${short(a.label) || 'unlabelled'})` };
    if (a.value != null && b.value != null && a.value !== b.value) return { changed: true, kind: 'state', effect: `value changed to ${q(a.value)}` };
    if (labelChanged) return { changed: true, kind: 'label', effect: `${role} now reads ${q(a.label)} (was ${q(b.label)})` };
  }

  const bf = before.focus, af = after.focus;
  if (!ignoreFocus && af?.editable && (!bf || bf.label !== af.label || bf.role !== af.role)) return { changed: true, kind: 'focus', effect: `focus moved to ${af.role} ${q(af.label)}` };

  const dEl = (after.elCount || 0) - (before.elCount || 0), dTx = (after.textLen || 0) - (before.textLen || 0);
  if (Math.abs(dEl) >= 1 || Math.abs(dTx) >= 5) return { changed: true, kind: 'content', effect: `page content changed (${dEl >= 0 ? '+' : ''}${dEl} elements, ${dTx >= 0 ? '+' : ''}${dTx} characters of text)` };

  if (before.title !== after.title) return { changed: true, kind: 'title', effect: `page title changed to ${q(after.title)}` };

  const dead = b?.disabled || a?.disabled;
  return { changed: false, kind: 'none', effect: `nothing visible changed${dead ? ' (the control is disabled)' : ''}` };
}

// ── page access (injectable, so the logic is testable without a browser) ─────

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

/** Read the page signature now. Returns null if the page cannot be read (e.g. mid-navigation). */
export async function captureSignature(evaluate = cdpEvaluate) {
  try { return await evaluate(SIGNATURE_FN); } catch { return null; }
}

/** Remember the interactive element at (x, y) as the clicked one; returns its state before the click. */
export async function markClickedAt(x, y, evaluate = cdpEvaluate) {
  try { return await evaluate(markAtFn(x, y)); } catch { return null; }
}

/**
 * Poll for the effect of an action that has just happened. Stops early once something changed (after one more tick so a
 * second-stage change such as a menu finishing opening is included), and gives up after `timeoutMs` — never longer.
 */
export async function observeEffect(before, { clickedBefore = null, evaluate = cdpEvaluate, sleep = sleepReal, now = Date.now, settle = null, timeoutMs = 1500, intervalMs = 150, ignoreFocus = false } = {}) {
  const t0 = now(); let first = null, last = null, polls = 0;
  const opts = { ignoreFocus };
  while (true) {
    const sig = await captureSignature(evaluate); polls++;
    if (sig) last = sig;
    const d = sig ? describeEffect(before, sig, clickedBefore, opts) : null;
    if (d?.changed) { first = d; break; }
    if (now() - t0 >= timeoutMs) break;
    await sleep(intervalMs);
  }
  if (first) {                                                     // let a multi-stage change finish, then describe where it ended up
    await sleep(intervalMs);
    const fin = await captureSignature(evaluate); if (fin) last = fin;
    const d = fin ? describeEffect(before, fin, clickedBefore, opts) : null;
    return { ...(d?.changed ? d : first), polls };
  }
  if (settle) {                                                    // a slow navigation: wait for it, look once more
    try { await settle(); } catch { /* best effort */ }
    const fin = await captureSignature(evaluate); if (fin) last = fin;
    const d = describeEffect(before, last, clickedBefore, opts);
    if (d.changed) return { ...d, polls };
  }
  return { ...describeEffect(before, last, clickedBefore, opts), polls };
}

/**
 * Run `act` and report what it changed.
 *   act()  may return { el } (the state of the element it clicked, read before the click).
 *   point  { x, y } marks the element under a coordinate first (for coordinate clicks).
 * Returns { result, changed, effect, kind }. `act`'s errors propagate untouched.
 */
export async function trackEffect(act, { point = null, evaluate = cdpEvaluate, sleep = sleepReal, now = Date.now, settle = null, timeoutMs = 1500, intervalMs = 150, ignoreFocus = false } = {}) {
  const before = await captureSignature(evaluate);
  let clickedBefore = point ? await markClickedAt(point.x, point.y, evaluate) : null;
  const result = await act();
  if (!clickedBefore && result && typeof result === 'object' && result.el) clickedBefore = result.el;
  const eff = await observeEffect(before, { clickedBefore, evaluate, sleep, now, settle, timeoutMs, intervalMs, ignoreFocus });
  return { result, changed: eff.changed, effect: eff.effect, kind: eff.kind };
}

/**
 * The verify() outcome for a tool whose result carries { changed, effect }. A change is verified. No change is UNKNOWN
 * (mission.js maps verified:'unknown' to "unknown"), never success and never a failure that triggers blind retries.
 */
export function verifyFromEffect(r, label = '') {
  if (!r?.ok) return { verified: false, evidence: r?.error || 'the action did not run' };
  if (r.changed === true) return { verified: true, evidence: `${label}${r.effect}` };
  return { verified: 'unknown', evidence: `${label}no visible change${r.effect && !/^nothing visible changed$/.test(r.effect) ? ` — ${r.effect}` : ''}` };
}
