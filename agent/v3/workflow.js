// agent/v3/workflow.js — TEACH SAMMY: record a task once, replay it later.
//
// Recording captures MEANING, not mouse coordinates: for every action the element's role, accessible
// name, label, placeholder, id, link target, the page it was on, and what the page did next.
// Replay finds each control again by that meaning in the page as it is NOW; if the site changed a bit
// it recovers (fuzzy name match, only when exactly one candidate fits); if it cannot be sure it
// STOPS AND ASKS — it never clicks a guess.
//
// Safety: password fields, one-time codes, card numbers etc. are never recorded (value = hidden, and
// replay waits for the user to type them). Nothing is recorded unless the visible recording mode is on,
// and the user reviews exactly what will be kept before saving.

import { randomUUID } from 'crypto';
import { cdpStartRecorder, cdpEvaluate, cdpPage, cdpNavigate, cdpWaitForSettle } from '../computer/cdpAutomation.js';
import { MAP_PAGE, realClick } from './pointAt.js';
import { getUserStore, setUserStore } from '../../memory/uiStore.js';

const KEY = 'v3-routines';

// ── what runs inside the page while recording ───────────────────────────────────────────────────
export const REC_SOURCE = `
(() => {
  if (window.__sammyRecOn === true) return;
  window.__sammyRecOn = true;
  const send = (o) => { try { if (window.__sammyRecOn && window.sammyRec) window.sammyRec(JSON.stringify(o)); } catch (e) {} };
  const SECRET = /pass(word)?|otp|one.?time|verification|2fa|mfa|cvv|cvc|card.?(number|no)|ssn|pin\\b|secret|token|security.?code/i;
  const INTERACTIVE = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=option],[role=switch],[role=combobox],[onclick],label';
  const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const roleOf = (el) => { const t = (el.type || '').toLowerCase(); return el.getAttribute('role') || ({ A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', SUMMARY: 'button', INPUT: t === 'checkbox' ? 'checkbox' : t === 'radio' ? 'radio' : /^(submit|button|reset|image)$/.test(t) ? 'button' : t === 'search' ? 'searchbox' : 'textbox' })[el.tagName] || 'button'; };
  const labelOf = (el) => (el.labels && el.labels[0] && norm(el.labels[0].innerText)) || (el.getAttribute && el.getAttribute('aria-labelledby') && norm((document.getElementById(el.getAttribute('aria-labelledby')) || {}).innerText)) || '';
  const nameOf = (el) => norm(el.getAttribute('aria-label') || el.getAttribute('title') || labelOf(el) || el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('alt') || el.getAttribute('name') || '').slice(0, 90);
  const secretField = (el) => { const t = (el.type || '').toLowerCase(); const ac = (el.getAttribute('autocomplete') || '').toLowerCase(); return t === 'password' || ac === 'one-time-code' || ac.startsWith('cc-') || SECRET.test([el.name, el.id, el.getAttribute('aria-label'), labelOf(el), el.getAttribute('placeholder')].join(' ')); };
  const describe = (raw) => {
    const el = raw.closest ? (raw.closest(INTERACTIVE) || raw) : raw;
    const role = roleOf(el), name = nameOf(el);
    const same = [...document.querySelectorAll(INTERACTIVE)].filter((x) => roleOf(x) === role && nameOf(x) === name);
    const r = el.getBoundingClientRect();
    let href = ''; try { if (el.href) { const u = new URL(el.href); href = u.host + u.pathname; } } catch (e) {}
    return { role, name, tag: el.tagName.toLowerCase(), type: (el.type || '').toLowerCase(), label: labelOf(el), ph: el.getAttribute('placeholder') || '', id: /^[A-Za-z][\\w-]{0,40}$/.test(el.id || '') && !/\\d{4,}/.test(el.id) ? el.id : '', href,
      nth: Math.max(0, same.indexOf(el)), of: same.length, pos: [Math.round((r.left + r.width / 2) / innerWidth * 100) / 100, Math.round((r.top + r.height / 2) / innerHeight * 100) / 100], secret: secretField(el) };
  };
  const page = () => ({ url: location.href, host: location.host, path: location.pathname, title: document.title });
  send({ k: 'page', ...page(), t: Date.now() });
  document.addEventListener('click', (e) => {
    const el = e.target; if (!el || !el.closest) return;
    const tgt = describe(el); const tag = tgt.tag;
    if ((tag === 'input' && /^(text|search|email|url|tel|number|password|date|time|datetime-local|month|week)$/.test(tgt.type || 'text')) || tag === 'textarea' || tag === 'select') { send({ k: 'focus', target: tgt, ...page(), t: Date.now() }); return; }
    send({ k: 'click', target: tgt, checked: !!(el.closest('input') && el.closest('input').checked), ...page(), t: Date.now() });
  }, true);
  document.addEventListener('change', (e) => {
    const el = e.target; if (!el || !el.tagName) return; const tgt = describe(el);
    if (el.tagName === 'SELECT') send({ k: 'select', target: tgt, value: norm(el.options[el.selectedIndex] ? el.options[el.selectedIndex].text : el.value), ...page(), t: Date.now() });
    else if (tgt.type === 'checkbox' || tgt.type === 'radio') return;      // recorded by the click
    else send({ k: 'type', target: tgt, value: tgt.secret ? null : String(el.value), ...page(), t: Date.now() });
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return; const el = e.target; if (!el || el.tagName === 'TEXTAREA') return;
    send({ k: 'key', key: 'Enter', target: describe(el), ...page(), t: Date.now() });
  }, true);
  window.addEventListener('pagehide', () => {}, true);
})();`;

// ── recording session (one at a time) ───────────────────────────────────────────────────────────
let rec = null;   // { recorder, events, paused, startedAt, storageKey }
export const recordingState = () => rec ? { recording: true, paused: rec.paused, events: rec.events.filter((e) => e.k !== 'page' && e.k !== 'focus').length, startedAt: rec.startedAt } : { recording: false };

export async function startRecording(storageKey) {
  if (rec) throw new Error('Already recording. Stop or save the current one first.');
  const events = [];
  const state = { events, paused: false, startedAt: Date.now(), storageKey };
  state.recorder = await cdpStartRecorder(REC_SOURCE, (payload) => { if (state.paused) return; try { events.push(JSON.parse(payload)); } catch { /* ignore */ } });
  rec = state; return recordingState();
}
export function pauseRecording(on = true) { if (!rec) return recordingState(); rec.paused = !!on; return recordingState(); }
export async function discardRecording() { if (rec) { await rec.recorder.stop().catch(() => {}); rec = null; } return { ok: true }; }
export async function stopRecording() {
  if (!rec) throw new Error('Nothing is being recorded.');
  const events = rec.events; await rec.recorder.stop().catch(() => {}); rec = null;
  return compile(events);
}

// ── events → steps ───────────────────────────────────────────────────────────────────────────────
const describeTarget = (t) => t ? `${t.role} “${t.name || t.label || t.ph || t.id || '?'}”` : '';
export function stepText(s) {
  const where = s.url ? ` on ${s.url.host}` : '';
  switch (s.action) {
    case 'navigate': return `Open ${s.url.host}${s.url.path}`;
    case 'click': return `Click ${describeTarget(s.target)}${where}`;
    case 'type': return s.secret ? `Wait for you to enter ${s.target.label || s.target.name || 'a secret'} (never recorded)` : `Type ${s.variable ? `{{${s.variable}}}` : `“${s.value}”`} into ${describeTarget(s.target)}`;
    case 'select': return `Choose ${s.variable ? `{{${s.variable}}}` : `“${s.value}”`} in ${describeTarget(s.target)}`;
    case 'press': return `Press ${s.key} in ${describeTarget(s.target)}`;
    default: return s.action;
  }
}

/** Turn raw events into a clean list of steps (pure — unit tested below). */
export function compile(events) {
  const steps = [];
  const last = () => steps[steps.length - 1];
  const urlOf = (e) => ({ host: e.host, path: e.path });
  for (const e of events) {
    if (e.k === 'page') {
      const prev = last();
      if (!prev) { steps.push({ action: 'navigate', url: urlOf(e), href: e.url }); continue; }
      // The page that loaded is what the previous click/Enter caused: remember it as the expected outcome.
      if (!prev.expect && (prev.action === 'click' || prev.action === 'press') && (prev.url.host !== e.host || prev.url.path !== e.path)) prev.expect = urlOf(e);
      else if (!prev.expect && (prev.action === 'click' || prev.action === 'press')) prev.expect = urlOf(e);
      continue;
    }
    if (e.k === 'focus') continue;                       // focusing a field is implied by typing into it
    if (e.k === 'click') {
      // A repeat of the same click within the same second is a double-fire, not two steps.
      const prev = last(); if (prev && prev.action === 'click' && JSON.stringify(prev.target) === JSON.stringify(e.target) && e.t - (prev.t || 0) < 800) continue;
      if (e.target.secret) { steps.push({ action: 'click', target: e.target, url: urlOf(e), t: e.t }); continue; }
      steps.push({ action: 'click', target: e.target, url: urlOf(e), t: e.t }); continue;
    }
    if (e.k === 'type' || e.k === 'select') {
      const prev = last();
      const same = prev && prev.action === (e.k === 'type' ? 'type' : 'select') && prev.target.id === e.target.id && prev.target.name === e.target.name && prev.target.role === e.target.role;
      const step = { action: e.k === 'type' ? 'type' : 'select', target: e.target, url: urlOf(e), value: e.k === 'type' && e.target.secret ? null : e.value, secret: Boolean(e.target.secret), t: e.t };
      if (same) steps[steps.length - 1] = step; else steps.push(step);
      continue;
    }
    if (e.k === 'key') { steps.push({ action: 'press', key: e.key, target: e.target, url: urlOf(e), t: e.t }); continue; }
  }
  const out = steps.map((s, i) => ({ n: i + 1, ...s, text: stepText(s) }));
  return { steps: out, retained: retentionSummary(out) };
}
function retentionSummary(steps) {
  const hosts = [...new Set(steps.map((s) => s.url?.host).filter(Boolean))];
  return {
    steps: steps.length, sites: hosts,
    keeps: ['which site and page each step happened on', 'the name, role and label of each control you used', 'text you typed into ordinary fields (you can turn any of it into a variable or delete the step)'],
    neverKeeps: ['passwords', 'one-time codes', 'card numbers', 'anything typed into a field that looks like a secret', 'mouse coordinates as instructions', 'page contents'],
    hiddenFields: steps.filter((s) => s.secret).length,
  };
}

// ── routines (stored per user) ───────────────────────────────────────────────────────────────────
async function load(k) { const v = await getUserStore(k, KEY).catch(() => null); return Array.isArray(v) ? v : []; }
export const listRoutines = (k) => load(k);
export async function saveRoutine(k, { name, steps, variables = [], profile = '' }) {
  const nm = String(name || '').trim().slice(0, 60); if (!nm) throw new Error('Give the routine a name.');
  if (!Array.isArray(steps) || !steps.length) throw new Error('A routine needs at least one step.');
  const clean = steps.map((s, i) => { const { text, t, ...rest } = s; const st = { ...rest, n: i + 1 }; return { ...st, text: stepText(st) }; });
  const vars = [...new Set(clean.map((s) => s.variable).filter(Boolean))].map((name2) => ({ name: name2, default: variables.find((v) => v.name === name2)?.default ?? clean.find((s) => s.variable === name2)?.value ?? '' }));
  const list = await load(k);
  const existing = list.find((r) => r.name.toLowerCase() === nm.toLowerCase());
  const r = { id: existing?.id || randomUUID().slice(0, 8), name: nm, steps: clean, variables: vars, profile, createdAt: existing?.createdAt || new Date().toISOString(), updatedAt: new Date().toISOString(), runs: existing?.runs || 0, lastRun: existing?.lastRun || null };
  await setUserStore(k, KEY, [r, ...list.filter((x) => x.id !== r.id)].slice(0, 100)); return r;
}
export async function deleteRoutine(k, id) { await setUserStore(k, KEY, (await load(k)).filter((r) => r.id !== id)); return true; }
export async function findRoutine(k, nameOrId) {
  const list = await load(k); const q = String(nameOrId || '').toLowerCase().trim();
  return list.find((r) => r.id === q) || list.find((r) => r.name.toLowerCase() === q) || list.find((r) => r.name.toLowerCase().includes(q) || q.includes(r.name.toLowerCase())) || null;
}

// ── finding the control again, by meaning ────────────────────────────────────────────────────────
const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
const toks = (s) => new Set(norm(s).split(/[^a-z0-9]+/).filter((w) => w.length > 1));
const jaccard = (a, b) => { const A = toks(a), B = toks(b); if (!A.size || !B.size) return 0; let i = 0; for (const x of A) if (B.has(x)) i++; return i / (A.size + B.size - i); };
const ROLE_GROUP = { textbox: 'text', searchbox: 'text', combobox: 'text', button: 'press', link: 'press', menuitem: 'press', tab: 'press', option: 'press', checkbox: 'check', switch: 'check', radio: 'check' };

/** Score one page item against a recorded target. Pure. */
export function scoreItem(item, t) {
  const want = t.name || t.label || t.ph;
  const have = [item.name, item.ph].filter(Boolean);
  let name = 0;
  if (want) {
    for (const h of have) {
      if (norm(h) === norm(want)) name = Math.max(name, 1);
      else if (norm(h) && (norm(h).includes(norm(want)) || norm(want).includes(norm(h))) && Math.min(norm(h).length, norm(want).length) >= 3) name = Math.max(name, 0.75);
      else name = Math.max(name, 0.8 * jaccard(h, want));
    }
  } else if (t.id && item.id === t.id) name = 0.7;
  const role = item.role === t.role ? 1 : (ROLE_GROUP[item.role] && ROLE_GROUP[item.role] === ROLE_GROUP[t.role] ? 0.6 : 0);
  if (!role) return 0;
  let s = name * 0.75 + role * 0.15;
  if (t.id && item.id === t.id) s += 0.1;
  if (t.href && item.href && item.href.replace(/^https?:\/\//, '').startsWith(t.href)) s += 0.1;
  return Math.min(1, s);
}
/** Decide: use it, use it with lower confidence, or ask. Pure. */
export function locate(items, t) {
  const ranked = items.filter((i) => !i.disabled).map((item) => ({ item, score: scoreItem(item, t) })).filter((x) => x.score >= 0.45).sort((a, b) => b.score - a.score);
  if (!ranked.length) return { found: false, reason: `I can't find ${describeTarget(t)} on this page.`, candidates: [] };
  const [a, b] = ranked;
  const sameName = ranked.filter((x) => x.score >= a.score - 0.02);
  if (a.score >= 0.85) {
    if (sameName.length === 1) return { found: true, item: a.item, confidence: a.score, how: 'exact' };
    // several identical controls: use the position among them recorded in the original run, but only if the count still matches
    if (t.of && sameName.length === t.of) { const ordered = [...sameName].sort((p, q) => (Math.abs(p.item.y - q.item.y) > 8 ? p.item.y - q.item.y : p.item.x - q.item.x)); const pick = ordered[t.nth]; if (pick) return { found: true, item: pick.item, confidence: a.score - 0.05, how: 'same-name, by order' }; }
    return { found: false, reason: `${sameName.length} controls match ${describeTarget(t)} equally — which one?`, candidates: sameName.slice(0, 4).map((x) => x.item) };
  }
  // the page changed: recover only when exactly ONE candidate is plausible and clearly ahead
  if (a.score >= 0.6 && (!b || a.score - b.score >= 0.2)) return { found: true, item: a.item, confidence: a.score, how: 'recovered (similar name)' };
  return { found: false, reason: `The page changed and I'm not sure which control is ${describeTarget(t)}.`, candidates: ranked.slice(0, 4).map((x) => x.item) };
}

// ── replay ───────────────────────────────────────────────────────────────────────────────────────
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
export const fill = (s, vars) => String(s ?? '').replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => (k in vars ? String(vars[k]) : k === 'date' || k === 'today' ? today() : m));
const pageNow = () => cdpEvaluate(`() => ({ host: location.host, path: location.pathname, url: location.href })`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function typeInto(item, text) {
  await realClick(item);
  await cdpEvaluate(`() => { const e = document.activeElement; if (e && e.select) e.select(); return 1; }`);
  await cdpPage('Input.insertText', { text });
  await cdpEvaluate(`() => { const e = document.activeElement; if (e) { e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); } return 1; }`);
}

/**
 * Run a routine in the active browser tab. Returns { ok, status, steps:[{n,text,status,evidence}], needsYou? }
 * status: done | needs-you | failed.  Never guesses: when unsure it stops with the reason and candidates.
 */
export async function runRoutine(routine, vars = {}, { onProgress = () => {}, shouldStop = () => false, startAt = 0 } = {}) {
  const v = { ...Object.fromEntries((routine.variables || []).map((x) => [x.name, x.default])), ...vars };
  const log = [];
  const end = (status, extra = {}) => ({ ok: status === 'done', status, routine: routine.name, steps: log, ...extra });
  for (const [i, s] of routine.steps.entries()) {
    if (i < startAt) continue;                                  // resuming after the user helped
    if (shouldStop()) return end('failed', { error: 'Stopped by you.' });
    const text = s.text || stepText(s); const entry = { n: i + 1, text, status: 'running' }; log.push(entry); onProgress(entry);
    try {
      if (s.action === 'navigate') {
        const href = s.href || `https://${s.url.host}${s.url.path}`;
        await cdpNavigate(href, 'domcontentloaded'); await cdpWaitForSettle({ timeoutMs: 4000 }).catch(() => {});
        entry.status = 'ok'; entry.evidence = 'opened ' + href; continue;
      }
      if (s.secret) { entry.status = 'needs-you'; entry.evidence = 'sensitive field'; return end('needs-you', { stepIndex: i, reason: `Please enter ${s.target.label || s.target.name || 'the secret'} yourself — I never record or store passwords or codes. Tell me when you're done and I'll continue.`, resumeFrom: i + 1 }); }
      // right page?  (a login wall, a redirect, an expired session)
      const here = await pageNow();
      if (s.url?.host && here.host !== s.url.host) { entry.status = 'needs-you'; return end('needs-you', { stepIndex: i, reason: `I expected to be on ${s.url.host} but I'm on ${here.host}. If that is a sign-in page, please sign in and I'll continue.`, resumeFrom: i }); }
      // find the control — retry briefly, pages load late
      let loc = null;
      for (let tries = 0; tries < 4; tries++) {
        const map = await cdpEvaluate(MAP_PAGE);
        loc = locate(map?.items || [], s.target);
        if (loc.found) break;
        await sleep(600);
      }
      if (!loc.found) { entry.status = 'needs-you'; entry.evidence = loc.reason; return end('needs-you', { stepIndex: i, reason: loc.reason, candidates: loc.candidates.map((c) => ({ role: c.role, name: c.name, x: Math.round(c.x), y: Math.round(c.y) })), resumeFrom: i }); }
      const before = await pageNow();
      const value = s.action === 'type' || s.action === 'select' ? fill(s.variable ? '{{' + s.variable + '}}' : s.value, v) : null;   // a step marked as a variable always takes the variable's value
      if (/\{\{/.test(value || '')) { entry.status = 'needs-you'; return end('needs-you', { stepIndex: i, reason: `I need a value for ${value.match(/\{\{\s*(\w+)\s*\}\}/)[1]}.`, resumeFrom: i }); }
      if (s.action === 'click') { await realClick(loc.item); }
      else if (s.action === 'press') { for (const type of ['rawKeyDown', 'keyUp']) await cdpPage('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: type === 'rawKeyDown' ? '\r' : undefined }); }
      else if (s.action === 'type') { await typeInto(loc.item, value); }
      else if (s.action === 'select') {
        const set = await cdpEvaluate(`() => { const e = document.querySelector('[data-sammy-i="${loc.item.i}"]'); if (!e || e.tagName !== 'SELECT') return false; const o = [...e.options].find((x) => x.text.trim().toLowerCase() === ${JSON.stringify(norm(value))}); if (!o) return false; e.value = o.value; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); return true; }`);
        if (!set) { entry.status = 'needs-you'; return end('needs-you', { stepIndex: i, reason: `I can't find the option “${value}” in ${describeTarget(s.target)}.`, resumeFrom: i }); }
      }
      await cdpWaitForSettle({ timeoutMs: 3500, quietMs: 350 }).catch(() => {});
      // verify
      const after = await pageNow();
      if (s.expect && (after.host !== s.expect.host || after.path !== s.expect.path)) {
        // single-page apps rewrite the URL late: give it a moment before calling it wrong
        await sleep(800); const again = await pageNow();
        if (again.host !== s.expect.host || again.path !== s.expect.path) { entry.status = 'failed'; entry.evidence = `ended up on ${again.host}${again.path}, expected ${s.expect.host}${s.expect.path}`; return end('failed', { stepIndex: i, error: `Step ${i + 1} did not lead where it did when you taught me (${entry.evidence}).` }); }
        entry.evidence = `now on ${again.host}${again.path}`;
      } else if (s.action === 'type') {
        const got = await cdpEvaluate(`() => { const e = document.querySelector('[data-sammy-i="${loc.item.i}"]'); return e ? e.value : null; }`);
        entry.evidence = got === value ? 'field holds the typed value' : 'typed (field not re-readable)';
        if (got !== null && got !== value && got !== undefined) { entry.status = 'failed'; entry.evidence = `field shows “${String(got).slice(0, 40)}” instead of “${value.slice(0, 40)}”`; return end('failed', { stepIndex: i, error: `Typing in step ${i + 1} did not take effect.` }); }
      } else entry.evidence = before.url !== after.url ? 'page changed' : 'clicked (no page change expected)';
      entry.status = 'ok'; entry.confidence = Math.round(loc.confidence * 100) / 100; if (loc.how !== 'exact') entry.note = loc.how;
    } catch (e) { entry.status = 'failed'; entry.evidence = String(e?.message || e).slice(0, 120); return end('failed', { stepIndex: i, error: `Step ${i + 1} failed: ${entry.evidence}` }); }
  }
  return end('done');
}

// Self-check: node agent/v3/workflow.js
if (process.argv[1] && process.argv[1].endsWith('workflow.js')) {
  const assert = (await import('node:assert')).default;
  const ev = (k, o = {}) => ({ k, host: 'portal.test', path: '/', url: 'https://portal.test/', t: 1, ...o });
  const tg = (name, role = 'button', extra = {}) => ({ role, name, tag: 'button', type: '', label: '', ph: '', id: '', href: '', nth: 0, of: 1, pos: [0.5, 0.5], secret: false, ...extra });
  const c = compile([ev('page'), ev('click', { target: tg('Reports', 'link', { href: 'portal.test/reports' }) }), ev('page', { path: '/reports' }),
    ev('type', { path: '/reports', target: tg('Date', 'textbox', { tag: 'input', type: 'text' }), value: '2026-11-12' }), ev('type', { path: '/reports', target: tg('Date', 'textbox', { tag: 'input', type: 'text' }), value: '2026-11-13' }),
    ev('type', { path: '/reports', target: tg('Password', 'textbox', { tag: 'input', type: 'password', secret: true }), value: null }), ev('click', { path: '/reports', target: tg('Download') })]);
  assert.equal(c.steps[0].action, 'navigate'); assert.deepEqual(c.steps[1].expect, { host: 'portal.test', path: '/reports' });   // click remembers where it led
  assert.equal(c.steps.filter((s) => s.action === 'type' && !s.secret).length, 1); assert.equal(c.steps.find((s) => s.action === 'type' && !s.secret).value, '2026-11-13');   // typing merged, last value kept
  const sec = c.steps.find((s) => s.secret); assert.equal(sec.value, null); assert.match(sec.text, /never recorded/); assert.equal(c.retained.hiddenFields, 1);
  // locating: exact, recovered, ambiguous, missing
  const it = (name, role = 'button', extra = {}) => ({ i: 0, role, name, x: 10, y: 10, w: 80, h: 30, ...extra });
  assert.equal(locate([it('Download'), it('Cancel')], tg('Download')).how, 'exact');
  assert.equal(locate([it('Download report'), it('Cancel')], tg('Download')).found, true);                     // renamed a little: recovered
  assert.equal(locate([it('Download report'), it('Download all')], tg('Download')).found, false);              // two plausible: ASK
  assert.equal(locate([it('Cancel'), it('Help')], tg('Download')).found, false);                               // gone: ASK
  assert.equal(locate([it('Download', 'link')], tg('Download', 'button')).found, true);                        // same group of role is fine
  assert.equal(locate([it('Download', 'textbox')], tg('Download', 'button')).found, false);                    // but not a different kind of control
  assert.equal(fill('report-{{date}}-{{who}}', { who: 'sam' }), `report-${today()}-sam`);
  console.log('workflow: pure checks pass');
}
