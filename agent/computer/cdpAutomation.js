// ─────────────────────────────────────────────────────────────────────────────
// agent/computer/cdpAutomation.js — CHROME DEVTOOLS PROTOCOL BROWSER CONTROL.
//
// This is the PRIMARY browser mechanism: structured page understanding, not
// keyboard sequences aimed at a window. It is what lets "open the second
// result" mean something — a request that exposes, better than any other,
// whether Sammy actually understands a page or is merely typing at it.
//
// ── WHY THIS FILE WAS REWRITTEN (2026-08-23) ────────────────────────────────
//
// The previous implementation could not work, and was never able to. It called
// connectCdp() to obtain the BROWSER-level WebSocket from /json/version, and
// then issued PAGE-domain commands over it:
//
//     Page.navigate, Page.loadEventFired, DOM.getDocument, DOM.querySelector
//
// None of those exist on the browser target. The browser endpoint speaks
// Target/Browser domains only. So every call either errored or silently did
// nothing — verified live before rewriting: cdpNavigate('https://example.com')
// against a real Chrome with --remote-debugging-port=9222 returned
// "Navigation timeout" every time, because Page.loadEventFired can never fire
// on a connection that has no page attached.
//
// That is why this module sat "orphaned": it was not merely unwired, it was
// non-functional, so wiring it would have produced a browser capability that
// failed on first use.
//
// ── HOW IT WORKS NOW ────────────────────────────────────────────────────────
//
// One browser-level socket, with a FLATTENED session per page target
// (Target.attachToTarget { flatten: true }). Every page command carries its
// sessionId, which is what makes Page/DOM/Runtime domains actually available.
// Multiple tabs are therefore addressable at once — required for "return to the
// previous tab", which is a real acceptance-mission step and impossible without
// per-target sessions.
//
// DOM reading goes through Runtime.evaluate rather than DOM.querySelector node
// ids. That is deliberate: node ids are invalidated by any re-render, so a
// read-then-act sequence against a live page races constantly. Evaluating a
// function in page context reads and returns structure atomically.
//
// ── HONEST BOUNDARY ─────────────────────────────────────────────────────────
//
// Everything here requires a browser started with --remote-debugging-port.
// A browser the user launched normally does NOT expose CDP, and nothing in
// this file can change that. When it is unavailable every function throws a
// clear, catchable error and the caller falls back to UIA, then to vision —
// the documented DOM → UIA → vision ladder. It never pretends to have driven
// a page it could not reach.
// ─────────────────────────────────────────────────────────────────────────────

import { WebSocket } from 'ws';

const CDP_HOST = process.env.SAMMY_CDP_HOST || '127.0.0.1';
const CDP_PORT = Number(process.env.SAMMY_CDP_PORT || 9222);
const CONNECT_TIMEOUT_MS = 8000;
const COMMAND_TIMEOUT_MS = 20000;

let _ws = null;
let _msgId = 0;
const _pending = new Map();        // id -> { resolve, reject, timer }
const _sessions = new Map();       // targetId -> sessionId
let _activeTargetId = null;
// Each mission can be bound to ONE tab (AsyncLocalStorage): every tool call inside it resolves to that tab, so tasks
// running in different tabs at the same time never steer each other. Outside a bound mission the global "active tab" applies.
import { AsyncLocalStorage } from 'node:async_hooks';
import { PAGE_STATE_SRC } from './pageState.js';
const _tabCtx = new AsyncLocalStorage();
const getActive = () => { const s = _tabCtx.getStore(); return s ? s.targetId : _activeTargetId; };
const setActive = (id) => { const s = _tabCtx.getStore(); if (s) s.targetId = id; else _activeTargetId = id; };
/** Run fn with all browser tools pinned to the tab showing spec.url (or spec.targetId). Returns fn's result. */
export async function cdpWithTab(spec, fn) {
  let targetId = null;
  if (spec && spec.targetId && (await listTargets()).some((t) => t.id === spec.targetId)) targetId = spec.targetId;     // exact: the browser's own id for the tab
  if (!targetId && spec && spec.url) {
    const ts = await listTargets(); const u = String(spec.url); const nth = Math.max(0, Number(spec.nth) || 0);
    const hits = ts.filter((t) => t.url === u || t.url.split('#')[0] === u.split('#')[0]); targetId = (hits[nth] || hits[0])?.id || null;
  }
  if (!targetId) return fn();                       // tab not found: behave as before rather than fail the task
  return _tabCtx.run({ targetId }, fn);
}
const _eventWaiters = [];          // { method, sessionId, predicate, resolve, timer }

// ── Connection ──────────────────────────────────────────────────────────────

/** Is a CDP-enabled browser reachable right now? Never throws. */
export async function cdpAvailable() {
  // Nothing listening fails instantly (connection refused) and means "not running". A TIMEOUT means it is running but busy:
  // calling that "not running" made Sammy start a second browser on the same port under CPU load, and then every browser
  // command hung (seen twice live, 2026-12-03). A busy browser gets one longer second chance instead.
  for (const ms of [2500, 8000]) {
    try {
      const r = await fetch(`http://${CDP_HOST}:${CDP_PORT}/json/version`, { signal: AbortSignal.timeout(ms) });
      return r.ok;
    } catch (e) {
      if (!/abort|timeout/i.test(String(e?.name) + String(e?.message))) return false;
    }
  }
  return false;
}

async function listTargets() {
  const r = await fetch(`http://${CDP_HOST}:${CDP_PORT}/json/list`, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error('cdp_unavailable: /json/list not reachable');
  const all = await r.json();
  // Only real pages — service workers, extensions and devtools targets are not
  // things a user means by "a tab".
  // Sammy Browser's own toolbar/panel page is not a tab to act on.
  return all.filter((t) => t.type === 'page' && !/^(devtools|chrome-extension):\/\//.test(String(t.url)) && !/\/browser-shell\.html/.test(String(t.url)));
}

async function connectBrowser() {
  if (_ws && _ws.readyState === WebSocket.OPEN) return _ws;
  const r = await fetch(`http://${CDP_HOST}:${CDP_PORT}/json/version`, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error('cdp_unavailable: no browser with --remote-debugging-port');
  const { webSocketDebuggerUrl } = await r.json();
  if (!webSocketDebuggerUrl) throw new Error('cdp_unavailable: no browser websocket');

  const ws = new WebSocket(webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('cdp_connect_timeout')), CONNECT_TIMEOUT_MS);
    ws.once('open', () => { clearTimeout(timer); resolve(); });
    ws.once('error', (e) => { clearTimeout(timer); reject(e); });
  });

  // A new browser connection: every cached session/tab id belongs to the old one.
  _sessions.clear(); _activeTargetId = null;
  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (msg.id != null && _pending.has(msg.id)) {
      const { resolve, reject, timer } = _pending.get(msg.id);
      clearTimeout(timer);
      _pending.delete(msg.id);
      if (msg.error) reject(new Error(`cdp_error: ${msg.error.message || JSON.stringify(msg.error)}`));
      else resolve(msg.result);
      return;
    }
    // Event — generic listeners first (the workflow recorder), then anything waiting on it.
    for (const fn of _eventListeners) { try { fn(msg); } catch { /* a listener must not break the socket */ } }
    for (let i = _eventWaiters.length - 1; i >= 0; i--) {
      const w = _eventWaiters[i];
      if (w.method !== msg.method) continue;
      if (w.sessionId && msg.sessionId !== w.sessionId) continue;
      if (w.predicate && !w.predicate(msg.params || {})) continue;
      clearTimeout(w.timer);
      _eventWaiters.splice(i, 1);
      w.resolve(msg.params || {});
    }
  });
  ws.on('close', () => {
    if (_ws === ws) { _ws = null; _sessions.clear(); _activeTargetId = null; }
    // Fail everything still waiting on this socket now, not after the 20 s command timeout: a closed or restarted browser
    // made the next voice command hang for 10-20 s (2026-12-03).
    for (const [id, p] of _pending) { clearTimeout(p.timer); _pending.delete(id); p.reject(new Error('cdp_closed')); }
    for (const w of _eventWaiters.splice(0)) { clearTimeout(w.timer); w.reject?.(new Error('cdp_closed')); }
  });

  _ws = ws;
  return ws;
}

const _eventListeners = new Set();
export function cdpOnEvent(fn) { _eventListeners.add(fn); return () => _eventListeners.delete(fn); }

/**
 * Install a page script that survives navigations in the ACTIVE tab and can call back to us.
 * The script calls window.sammyRec(string); each call arrives as onMessage(string).
 * Returns { stop() } which removes the script and the listener.
 */
export async function cdpStartRecorder(source, onMessage) {
  const { sessionId } = await activeSession();
  await send('Runtime.addBinding', { name: 'sammyRec' }, sessionId);
  const { identifier } = await send('Page.addScriptToEvaluateOnNewDocument', { source }, sessionId);
  const off = cdpOnEvent((m) => { if (m.method === 'Runtime.bindingCalled' && m.sessionId === sessionId && m.params?.name === 'sammyRec') onMessage(m.params.payload); });
  await evaluate('() => { ' + source + ' ; return 1; }', sessionId).catch(() => {});
  return {
    async stop() {
      off();
      await send('Page.removeScriptToEvaluateOnNewDocument', { identifier }, sessionId).catch(() => {});
      await evaluate('() => { window.__sammyRecOn = false; return 1; }', sessionId).catch(() => {});
    },
  };
}

function send(method, params = {}, sessionId = null) {
  return new Promise(async (resolve, reject) => {
    let ws;
    try { ws = await connectBrowser(); } catch (e) { return reject(e); }
    const id = ++_msgId;
    const timer = setTimeout(() => {
      _pending.delete(id);
      reject(new Error(`cdp_timeout: ${method}`));
    }, COMMAND_TIMEOUT_MS);
    _pending.set(id, { resolve, reject, timer });
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    try { ws.send(JSON.stringify(payload)); }
    catch (e) { clearTimeout(timer); _pending.delete(id); reject(e); }
  });
}

function waitForEvent(method, { sessionId = null, predicate = null, timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const w = { method, sessionId, predicate, resolve, reject };
    w.timer = setTimeout(() => {
      const i = _eventWaiters.indexOf(w);
      if (i >= 0) _eventWaiters.splice(i, 1);
      reject(new Error(`cdp_event_timeout: ${method}`));
    }, timeoutMs);
    _eventWaiters.push(w);
  });
}

/**
 * Attach to a page target and enable the domains a page session needs.
 * THIS is what the previous implementation was missing entirely.
 */
async function attach(targetId) {
  if (_sessions.has(targetId)) return _sessions.get(targetId);
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  _sessions.set(targetId, sessionId);
  // Page for navigation events, Runtime for evaluation, DOM for coordinates.
  // Best effort, in parallel, capped at 2 s. Sammy Browser sometimes never answers these on a fresh attach; one after
  // another with the 20 s command timeout that was a 60 s stall on the first command after a (re)connect (measured
  // 2026-12-03). Navigation and evaluation work without them.
  const cap = (p) => Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, 2000))]);
  await Promise.all(['Page.enable', 'Runtime.enable', 'DOM.enable'].map((m) => cap(send(m, {}, sessionId))));
  return sessionId;
}

/** The session for the tab Sammy is currently acting on. */
async function activeSession() {
  const targets = await listTargets();
  if (!targets.length) throw new Error('cdp_no_page: browser has no open page');
  let target = getActive() && targets.find((t) => t.id === getActive());
  if (!target) { target = targets[0]; setActive(target.id); }
  const sessionId = await attach(target.id);
  return { sessionId, target };
}

/** Run a function in page context and return its JSON value. */
async function evaluate(fnSource, sessionId) {
  const res = await send('Runtime.evaluate', {
    expression: `(${fnSource})()`,
    returnByValue: true,
    awaitPromise: true,
  }, sessionId);
  if (res.exceptionDetails) {
    throw new Error(`cdp_eval_error: ${res.exceptionDetails.text || 'page script threw'}`);
  }
  return res.result?.value;
}

// ── Tabs ────────────────────────────────────────────────────────────────────

/**
 * Every open tab, with the index a person means by "the second tab".
 * `active` marks the one Sammy is currently acting on.
 */
export async function cdpListTabs() {
  const targets = await listTargets();
  return targets.map((t, i) => ({
    index: i + 1,
    id: t.id,
    title: t.title || '',
    url: t.url || '',
    active: t.id === getActive(),
  }));
}

/** Switch the tab Sammy acts on. Accepts a target id, a 1-based index, or a URL/title fragment. */
export async function cdpSwitchTab(which) {
  const targets = await listTargets();
  if (!targets.length) throw new Error('cdp_no_page');
  let target = null;
  if (typeof which === 'number') target = targets[which - 1];
  else if (typeof which === 'string') {
    target = targets.find((t) => t.id === which)
      || targets.find((t) => (t.url || '').includes(which))
      || targets.find((t) => (t.title || '').toLowerCase().includes(which.toLowerCase()));
  }
  if (!target) throw new Error(`cdp_tab_not_found: ${which}`);
  setActive(target.id);
  await attach(target.id);
  // Bring it to the front so what Sammy acts on is what the user sees — a silent background switch would make the screen
  // and the agent disagree. (Not for a tab-bound mission: it must not pull the user out of the tab they are in.)
  if (!_tabCtx.getStore()) await send('Target.activateTarget', { targetId: target.id }).catch(() => {});
  return { ok: true, id: target.id, url: target.url, title: target.title };
}

/** Make the tab showing `url` the one Sammy acts on. Returns whether one was found. */
export async function cdpFocusUrl(url) {
  const targets = await listTargets();
  const t = targets.find((x) => x.url === url) || targets.find((x) => x.url.split('#')[0] === String(url).split('#')[0]);
  if (t) setActive(t.id);
  return Boolean(t);
}

/**
 * Phase 22: a tab a background task opens must not steal the user's screen. `background` defaults to true inside a tab-bound
 * mission (the user is elsewhere) and false for a direct "open a tab" request. Sammy Browser reads the 'sammy-background'
 * window feature and opens the tab without selecting it; Chrome gets Target.createTarget {background: true}.
 */
export async function cdpNewTab(url = 'about:blank', { background } = {}) {
  const bg = background ?? Boolean(_tabCtx.getStore());
  let targetId;
  try { ({ targetId } = await send('Target.createTarget', bg ? { url, background: true } : { url })); } catch (e) {
    // Sammy Browser (Electron) has no Target.createTarget; window.open from the
    // current tab becomes a real new tab through its window-open handler.
    const before = new Set((await listTargets()).map((t) => t.id));
    const { sessionId } = await activeSession();
    await send('Runtime.evaluate', { expression: `window.open(${JSON.stringify(url)}, '_blank'${bg ? ", 'sammy-background'" : ''})`, userGesture: true }, sessionId);
    for (let i = 0; i < 20 && !targetId; i++) {
      await new Promise((r) => setTimeout(r, 150));
      targetId = (await listTargets()).find((t) => !before.has(t.id))?.id;
    }
    if (!targetId) throw e;
  }
  setActive(targetId);
  await attach(targetId);
  return { ok: true, id: targetId, url };
}

export async function cdpCloseTab(targetId) {
  const id = targetId || getActive();
  if (!id) throw new Error('cdp_no_page');
  await send('Target.closeTarget', { targetId: id });
  _sessions.delete(id);
  if (getActive() === id) setActive(null);
  return { ok: true };
}

// ── Navigation ──────────────────────────────────────────────────────────────

export async function cdpNavigate(url, waitUntil = 'load') {
  // SCHEME ALLOWLIST (2026-08-25, forensic finding C8): anything that is not
  // already http(s) and not a bare domain used to pass through VERBATIM to
  // Page.navigate — including `javascript:…`, which executes script in the
  // active page's own origin with the user's session. Goal text is untrusted
  // content; it never gets to choose an executable scheme. Unknown schemes
  // are refused rather than guessed.
  const SCHEME_SAFE = /^https?:\/\//i.test(url);
  const BARE_DOMAIN = /^[\w-]+\.[a-z]{2,}/i.test(url);
  if (!SCHEME_SAFE && !BARE_DOMAIN) {
    throw new Error(`refused non-http navigation target: ${String(url).slice(0, 60)}`);
  }
  const target = SCHEME_SAFE ? url : 'https://' + url;
  const { sessionId } = await activeSession();
  // Register the load waiter BEFORE navigating — the previous implementation
  // attached its listener after Page.navigate returned, so a fast page could
  // fire loadEventFired before anything was listening and the wait would hang
  // until timeout even on success.
  // waitUntil 'none': caller polls for its own outcome (faster than any load event).
  const loaded = waitUntil === 'none' ? null : waitForEvent(
    waitUntil === 'domcontentloaded' ? 'Page.domContentEventFired' : 'Page.loadEventFired',
    { sessionId, timeoutMs: 30000 },
  ).catch(() => null); // a slow/streaming page still navigated; don't fail the action over the event
  await send('Page.navigate', { url: target }, sessionId);
  await loaded;
  const finalUrl = await evaluate('() => location.href', sessionId).catch(() => target);
  return { ok: true, url: finalUrl };
}

export async function cdpBack() {
  const { sessionId } = await activeSession();
  const hist = await send('Page.getNavigationHistory', {}, sessionId);
  const idx = hist.currentIndex;
  if (idx <= 0) return { ok: false, message: 'Nothing to go back to in this tab.' };
  await send('Page.navigateToHistoryEntry', { entryId: hist.entries[idx - 1].id }, sessionId);
  const url = await evaluate('() => location.href', sessionId).catch(() => null);
  return { ok: true, url };
}

export function cdpCurrentUrl() { return _lastKnownUrl; }
let _lastKnownUrl = null;

// ── Page understanding ──────────────────────────────────────────────────────
// The part that makes "the second result" mean something.

// Extracted in ONE page-context evaluation so what is read is internally
// consistent — a page that re-renders between two separate reads would
// otherwise produce a link list that no longer matches the buttons list.
const READ_PAGE_FN = `() => {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const s = getComputedStyle(el);
    if (s.visibility === 'hidden' || s.display === 'none' || Number(s.opacity) === 0) return false;
    return true;
  };
  const txt = (el) => (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 300);
  const box = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x + r.width/2), y: Math.round(r.y + r.height/2), w: Math.round(r.width), h: Math.round(r.height) }; };

  const links = [];
  for (const a of document.querySelectorAll('a[href]')) {
    if (!visible(a)) continue;
    const t = txt(a);
    if (!t) continue;
    links.push({ text: t, href: a.href, box: box(a) });
    if (links.length >= 150) break;
  }
  const buttons = [];
  for (const b of document.querySelectorAll('button, [role=button], input[type=submit], input[type=button]')) {
    if (!visible(b)) continue;
    buttons.push({ text: txt(b) || b.value || b.getAttribute('aria-label') || '', box: box(b) });
    if (buttons.length >= 80) break;
  }
  const inputs = [];
  for (const i of document.querySelectorAll('input:not([type=hidden]), textarea, [contenteditable=true], select')) {
    if (!visible(i)) continue;
    inputs.push({
      type: i.type || i.tagName.toLowerCase(),
      name: i.name || '',
      placeholder: i.placeholder || '',
      label: i.getAttribute('aria-label') || '',
      value: (i.value || '').slice(0, 120),
      box: box(i),
    });
    if (inputs.length >= 60) break;
  }
  const headings = [];
  for (const h of document.querySelectorAll('h1, h2, h3')) {
    if (!visible(h)) continue;
    const t = txt(h);
    if (t) headings.push({ level: Number(h.tagName[1]), text: t });
    if (headings.length >= 60) break;
  }
  return {
    url: location.href,
    title: document.title || '',
    headings, links, buttons, inputs,
    text: (document.body ? (document.body.innerText || '') : '').replace(/\\s+/g, ' ').trim().slice(0, 20000),
    scroll: { y: Math.round(window.scrollY), max: Math.round(document.body ? document.body.scrollHeight : 0) },
  };
}`;

/** A structured, internally-consistent snapshot of the current page. */
export async function cdpReadPage() {
  const { sessionId } = await activeSession();
  const page = await evaluate(READ_PAGE_FN, sessionId);
  _lastKnownUrl = page?.url || _lastKnownUrl;
  return page;
}

// SEARCH-RESULT DETECTION, engine-agnostic and evidence-based.
//
// It does NOT hardcode Google/Bing/DuckDuckGo selectors — those break on every
// redesign and would make "the second result" a per-site feature rather than a
// capability.
//
// PRIMARY SIGNAL: a result title is a link inside an H2 or H3. That is not a
// guess — it was verified by probing the live DOM of a real search page, where
// `h2 a[href], h3 a[href]` returned exactly the ten real results in exactly the
// right order, while a naive "external links in reading order" pass returned
// the engine's own promo links (Homepage, iOS Browser, Android Browser) as
// #1–#3 and pushed the genuine first result down to #5. Search engines mark
// result titles as headings because that is what they semantically are, and
// Google, Bing and DuckDuckGo all do it.
//
// FALLBACK: when a page has no heading-wrapped links (a site search, a list
// page), fall back to visible external links — but still excluding nav, header,
// footer and aside, which is where the chrome that polluted the naive pass
// lives.
const READ_RESULTS_FN = `() => {
  const here = location.hostname.replace(/^www\\./, '');
  const CHROME = 'nav, header, footer, aside, [role=navigation], [role=banner], [role=contentinfo]';
  const isChrome = (el) => !!el.closest(CHROME);
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 40 || r.height < 8) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none';
  };
  const pack = (a) => {
    let host = '';
    try { host = new URL(a.href).hostname.replace(/^www\\./, ''); } catch { return null; }
    const text = (a.innerText || a.textContent || '').replace(/\\s+/g, ' ').trim();
    if (!text) return null;
    const r = a.getBoundingClientRect();
    return { title: text.slice(0, 200), url: a.href, host,
             y: Math.round(r.y + window.scrollY),
             box: { x: Math.round(r.x + r.width/2), y: Math.round(r.y + r.height/2) } };
  };

  const collect = (nodes, minText) => {
    const seen = new Set();
    const out = [];
    for (const a of nodes) {
      if (isChrome(a) || !visible(a)) continue;
      const p = pack(a);
      if (!p || p.title.length < minText || seen.has(p.url)) continue;
      if (/^(sign ?in|log ?in|privacy|terms|settings|help|about|next|previous|more|share|feedback)$/i.test(p.title)) continue;
      seen.add(p.url);
      out.push(p);
      if (out.length >= 30) break;
    }
    return out;
  };

  // Primary: heading-wrapped links (real result titles).
  let out = collect([...document.querySelectorAll('h1 a[href^=http], h2 a[href^=http], h3 a[href^=http]')], 4);
  // Fallback: external links outside page chrome.
  if (out.length < 3) {
    out = collect([...document.querySelectorAll('a[href^=http]')], 8).filter((p) => p.host !== here);
  }
  // Reading order is what a person means by "second".
  out.sort((a, b) => a.y - b.y);
  out.forEach((o, i) => { o.rank = i + 1; });
  return out;
}`;

/** Ordered search results on the current page. rank 1 = the first result. */
export async function cdpReadResults() {
  const { sessionId } = await activeSession();
  return (await evaluate(READ_RESULTS_FN, sessionId)) || [];
}

/**
 * Open the Nth result. THE litmus test for whether Sammy understands a page.
 * Returns the result it opened, so the caller can verify it opened the right
 * one rather than trusting that a click landed somewhere.
 */
export async function cdpOpenResult(n = 1) {
  const results = await cdpReadResults();
  if (!results.length) throw new Error('cdp_no_results: no result links found on this page');
  const pick = results[n - 1];
  if (!pick) throw new Error(`cdp_result_out_of_range: asked for #${n}, page has ${results.length}`);
  await cdpNavigate(pick.url);
  return { ok: true, opened: pick, of: results.length };
}

// ── Interaction ─────────────────────────────────────────────────────────────

/**
 * Click by CSS selector, or by visible TEXT when no selector is known.
 * Text matching is what natural language actually supplies ("click Sign in"),
 * and it is checked against the same visibility rules the page reader uses.
 */
export async function cdpClick(selectorOrText) {
  const { sessionId } = await activeSession();
  const fn = `() => {
    ${PAGE_STATE_SRC}
    const want = ${JSON.stringify(String(selectorOrText || ''))};
    let el = null;
    try { el = document.querySelector(want); } catch { el = null; }
    if (!el) {
      const cands = [...document.querySelectorAll('a, button, [role=button], input[type=submit], input[type=button], [onclick]')];
      const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
      const w = norm(want);
      el = cands.find((c) => norm(c.innerText || c.value || c.getAttribute('aria-label')) === w)
        || cands.find((c) => norm(c.innerText || c.value || c.getAttribute('aria-label')).includes(w));
    }
    if (!el) return { ok: false, reason: 'not_found' };
    el.scrollIntoView({ block: 'center' });
    const elBefore = __state(el);            // what the control looked like BEFORE the click (Phase 4: effect reporting)
    window.__sammyClicked = el;
    el.click();
    return { ok: true, text: (el.innerText || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 120), href: el.href || null, el: elBefore };
  }`;
  const r = await evaluate(fn, sessionId);
  if (!r?.ok) throw new Error(`cdp_click_failed: could not find "${selectorOrText}"`);
  return r;
}

/** Type into a field, found by selector, name, placeholder or label. */
export async function cdpType(selectorOrHint, text, { submit = false } = {}) {
  const { sessionId } = await activeSession();
  const fn = `() => {
    const want = ${JSON.stringify(String(selectorOrHint || ''))};
    const value = ${JSON.stringify(String(text ?? ''))};
    // VISIBLE first. A page often has several matches for one selector and the
    // first in the DOM is frequently a hidden duplicate (Wikipedia keeps a
    // collapsed copy of its search box): text typed there goes nowhere, and
    // Enter submits nothing. Found live 2026-11-12.
    const visible = (c) => { const r = c.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(c).visibility !== 'hidden'; };
    let el = null;
    try { const all = [...document.querySelectorAll(want)]; el = all.find(visible) || all[0] || null; } catch { el = null; }
    if (!el) {
      // TEXT fields only. A checkbox or a button is an <input> too, and "the
      // first input on the page" was Wikipedia's main-menu checkbox.
      const NOT_TEXT = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color', 'hidden']);
      const everything = [...document.querySelectorAll('input, textarea, [contenteditable=true], [role=searchbox], [role=textbox]')]
        .filter((c) => !(c.tagName === 'INPUT' && NOT_TEXT.has((c.type || 'text').toLowerCase())) && !c.disabled && !c.readOnly);
      const norm = (s) => (s || '').toLowerCase();
      const w = norm(want);
      const label = (c) => [c.placeholder, c.getAttribute('aria-label'), c.title, c.name, c.id].map(norm).join(' | ');
      // A field the user NAMED wins even if it is collapsed right now — its
      // form can still be submitted. Among equals, a visible one is preferred.
      const byRank = (list) => list.find(visible) || list[0] || null;
      const wantsSearch = /search|find|query/.test(w);
      el = byRank(everything.filter((c) => norm(c.name) === w || norm(c.id) === w))
        || (w ? byRank(everything.filter((c) => label(c).includes(w))) : null)
        || (wantsSearch ? byRank(everything.filter((c) => c.type === 'search' || c.name === 'q' || c.name === 'search' || /search/.test(label(c)))) : null)
        || everything.find(visible) || null;
    }
    if (!el) return { ok: false, reason: 'not_found' };
    el.focus();
    if (el.isContentEditable) el.textContent = value;
    else {
      const setter = Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value')?.set;
      if (setter) setter.call(el, value); else el.value = value;
    }
    // React and friends listen for these; assigning .value alone is invisible
    // to a controlled component and the typed text silently vanishes.
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    window.__sammyLastTyped = el;
    return { ok: true, into: el.name || el.placeholder || el.getAttribute('aria-label') || el.tagName.toLowerCase(), url: location.href };
  }`;
  const r = await evaluate(fn, sessionId);
  if (!r?.ok) throw new Error(`cdp_type_failed: no field matching "${selectorOrHint}"`);
  if (submit) {
    // A real Enter keypress, not form.submit() — many search boxes bind to the
    // key event and ignore programmatic submission entirely.
    for (const type of ['keyDown', 'char', 'keyUp']) {
      await send('Input.dispatchKeyEvent', {
        type, windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
        key: 'Enter', code: 'Enter', text: type === 'char' ? '\r' : undefined,
      }, sessionId).catch(() => {});
    }
    // Poll the ADDRESS rather than wait for a load event: the event can fire
    // before a listener is attached (a fast page) and then the wait burns its
    // whole timeout on a navigation that already happened.
    const href = () => evaluate('() => location.href', sessionId).catch(() => null);
    const changedWithin = async (ms) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        await new Promise((res) => setTimeout(res, 250));
        const h = await href();
        if (h && h !== r.url) return h;
      }
      return null;
    };
    let moved = await changedWithin(2500);
    // Enter went nowhere (a collapsed field, or a form that ignores synthetic
    // keys): submit the field's own form, which is what Enter would have done.
    if (!moved) {
      const sub = await evaluate(`() => { const el = window.__sammyLastTyped; const f = el && el.form; if (!f) return { submitted: false };
        if (typeof f.requestSubmit === 'function') f.requestSubmit(); else f.submit(); return { submitted: true }; }`, sessionId).catch(() => null);
      if (sub?.submitted) moved = await changedWithin(7000);
    }
    r.urlAfter = moved || await href();
    r.navigated = Boolean(r.urlAfter && r.urlAfter !== r.url);
  }
  return r;
}

export async function cdpScroll(direction = 'down', amount = null) {
  const { sessionId } = await activeSession();
  const fn = `() => {
    const d = ${JSON.stringify(direction)};
    const step = ${amount ? Number(amount) : 0} || Math.round(window.innerHeight * 0.85);
    if (d === 'top') window.scrollTo({ top: 0 });
    else if (d === 'bottom') window.scrollTo({ top: document.body.scrollHeight });
    else if (d === 'up') window.scrollBy({ top: -step });
    else window.scrollBy({ top: step });
    return { ok: true, y: Math.round(window.scrollY) };
  }`;
  return evaluate(fn, sessionId);
}

/** Visible text of the page, or of one selector. */
export async function cdpExtractText(selector = 'body') {
  const { sessionId } = await activeSession();
  const fn = `() => {
    const el = document.querySelector(${JSON.stringify(selector)}) || document.body;
    return (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40000);
  }`;
  return evaluate(fn, sessionId);
}

export async function cdpExtract(selector) { return cdpExtractText(selector); }

export async function cdpWaitForSelector(selector, timeoutMs = 15000) {
  const { sessionId } = await activeSession();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await evaluate(`() => !!document.querySelector(${JSON.stringify(selector)})`, sessionId).catch(() => false);
    if (found) return { ok: true };
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`cdp_wait_timeout: ${selector}`);
}

/**
 * Wait until the page STOPS CHANGING rather than for a fixed duration.
 * A blind sleep is either too short (acting on a mid-transition page, a real
 * correctness bug) or wasted time. This is the browser twin of the UIA
 * settle-signature wait the vision loop already uses.
 */
export async function cdpWaitForSettle({ timeoutMs = 8000, quietMs = 450 } = {}) {
  const { sessionId } = await activeSession();
  const deadline = Date.now() + timeoutMs;
  let last = null, stableSince = null;
  while (Date.now() < deadline) {
    const sig = await evaluate(
      `() => location.href + '|' + document.readyState + '|' + (document.body ? document.body.innerText.length : 0)`,
      sessionId,
    ).catch(() => null);
    if (sig && sig === last) {
      if (stableSince && Date.now() - stableSince >= quietMs) return { ok: true, settled: true, signature: sig };
      if (!stableSince) stableSince = Date.now();
    } else {
      last = sig; stableSince = null;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return { ok: true, settled: false, signature: last };
}

export async function cdpScreenshot() {
  const { sessionId } = await activeSession();
  const r = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
  return r?.data || null;
}

export async function cdpClose() {
  try { _ws?.close(); } catch { /* already gone */ }
  _ws = null; _sessions.clear(); _activeTargetId = null;
}

/**
 * Evaluate a function in the ACTIVE PAGE and return its value.
 *
 * Exported (2026-08-27) so callers that need page data this module does not
 * already model — publication dates, structured metadata — can read it
 * atomically in page context instead of regexing it back out of innerText.
 * Same contract as every other reader here: returns by value, throws on a page
 * exception, never pretends to have read a page it could not reach.
 */
export async function cdpEvaluate(fnSource) {
  const { sessionId } = await activeSession();
  return evaluate(fnSource, sessionId);
}

/**
 * Send one CDP command to the ACTIVE tab's session. For callers that need a
 * protocol method this module does not wrap (live frames, pointer and key
 * input for the in-app browser view) without re-implementing session attach.
 */
export async function cdpPage(method, params = {}) {
  const { sessionId } = await activeSession();
  return send(method, params, sessionId);
}

export { connectBrowser as connectCdp, send as cdpSend };
