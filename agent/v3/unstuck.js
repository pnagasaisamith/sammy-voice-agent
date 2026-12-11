// Blueprint V3 Part C, the unstuck ladder: what a sensible person does when a web step fails or the page does not change.
//
// The mission loop calls runUnstuck() after a browser step that failed or changed nothing. Rungs, in order, each with a
// budget, each tried at most once for the same page + target (the caller keeps `tried` on the mission):
//   1. dismiss      close a cookie / consent / modal pop-up, choosing the most private option (reject non-essential).
//                   "Accept" is never pressed: if accepting is the only way out, the rung is skipped.
//   2. settle       wait for the page to settle, then read it again (most "failures" are a page that was still loading).
//   3. scroll       scroll down to find the target.
//   4. site_search  type the query into the site's OWN search box (never a password or payment field).
//   5. alt_match    find another control with the same meaning ("Add to bag" for "Add to cart") and SUGGEST it to the model,
//                   which clicks it through the normal tool path (policy, money gate, step log). The ladder never clicks it.
//   6. back_retry   go back one page and retry from there.
//   7. alt_site     tell the model to try another well-known site for the same goal (no site list is hard-coded here).
//   8. handover     tell the user exactly what is needed.
// Before rung 1 and after every action: a login wall, an OTP / verification-code step or a captcha goes STRAIGHT to hand-over
// (Sammy never types passwords and never solves captchas), and a payment step stops at the money gate (moneyGate.js).
//
// The page is an adapter ({ facts, click, wait, scroll, type, back }), so the ladder runs against a fake page model in tests and
// against Sammy Browser over CDP in the app (cdpPage below). Every decision is a pure function over PAGE_FACTS_JS output.

import { LOGIN_FACTS_JS, classifyLoginWall, siteName } from './loginWall.js';
import { moneyPageCheck, isMoneyAction, isPaymentField, paymentCard } from './moneyGate.js';

export const RUNGS = ['dismiss', 'settle', 'scroll', 'site_search', 'alt_match', 'back_retry', 'alt_site', 'handover'];

/** Per-rung budgets (actions) and a wall-clock cap for one ladder run. */
export const DEFAULT_BUDGET = { dismiss: 2, settle: 1, scroll: 6, site_search: 1, alt_match: 1, back_retry: 1, alt_site: 1, settleMs: 2500, maxMs: 30_000 };

/** How many ladder runs one mission may make before the loop stops calling it. */
export const MAX_LADDER_RUNS = 4;

/** Browser tools after which a failed / no-change step triggers the ladder. */
export const UNSTUCK_AFTER = new Set(['browser_click', 'browser_click_control', 'browser_act', 'browser_point_click', 'browser_type', 'browser_navigate', 'browser_open_result', 'browser_scroll', 'browser_extract']);

/** Pure: did this mission step fail or change nothing? (Same "no visible change" signal thinker.shouldRethink uses.) */
export function isStuckStep(step) {
  if (!step) return false;
  if (step.status === 'failed' || step.status === 'unverified') return true;
  return step.verification === 'unknown' && /no visible change|nothing visible changed/i.test(String(step.evidence || ''));
}

// ── Page facts (runs IN the page) ────────────────────────────────────────────────────────────────────────────────────────
function pageFactsInPage() {
  const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 2 && r.height > 2 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity || 1) > 0.05 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth; };
  const txt = (el) => (el && (el.getAttribute('aria-label') || el.innerText || el.value || el.textContent || '') || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const label = (i) => { const l = i.id && document.querySelector('label[for="' + CSS.escape(i.id) + '"]'); return ((l && l.innerText) || i.getAttribute('aria-label') || i.placeholder || '').replace(/\s+/g, ' ').trim().slice(0, 60); };
  const CTRL = 'a[href], button, [role=button], input[type=submit], input[type=button], [onclick]';
  const OVERLAY_SEL = '[role=dialog], dialog[open], [aria-modal=true], [id*=cookie i], [class*=cookie i], [id*=consent i], [class*=consent i], [id*=gdpr i], [class*=gdpr i], [class*=modal i], [class*=popup i], [class*=overlay i], [id*=onetrust i]';
  const overlays = [...document.querySelectorAll(OVERLAY_SEL)].filter(vis).filter((d) => d.querySelector(CTRL))
    .filter((d, i, all) => !all.some((o) => o !== d && o.contains(d))).slice(0, 6);
  const inOverlay = (el) => overlays.some((o) => o.contains(el));
  const buttons = [...document.querySelectorAll(CTRL)].filter(vis).map((b) => ({ text: txt(b), overlay: inOverlay(b) })).filter((b) => b.text).slice(0, 120);
  const shown = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 2 && r.height > 2 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const buttonsAll = [...document.querySelectorAll('button, [role=button], input[type=submit], input[type=button]')].filter(shown).map((b) => ({ text: txt(b) })).filter((b) => b.text && b.text.length <= 60).slice(0, 200);
  const dialogs = overlays.map((d) => ({ text: (d.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300), buttons: [...d.querySelectorAll(CTRL)].filter(vis).map(txt).filter(Boolean).slice(0, 10) }));
  const inputs = [...document.querySelectorAll('input, textarea, [role=searchbox]')].filter(vis)
    .filter((i) => !['hidden', 'checkbox', 'radio', 'submit', 'button'].includes((i.type || 'text').toLowerCase()))
    .map((i) => ({ type: (i.type || 'text').toLowerCase(), name: (i.name || i.id || '').slice(0, 40), auto: i.autocomplete || '', label: label(i), placeholder: (i.placeholder || '').slice(0, 60), role: i.getAttribute('role') || '' })).slice(0, 30);
  const frames = [...document.querySelectorAll('iframe')].filter(vis).map((f) => f.src || '').filter(Boolean).slice(0, 12);
  const heads = [...document.querySelectorAll('h1,h2,h3,legend,[role=heading]')].filter(vis).map(txt).filter(Boolean).slice(0, 12);
  const lines = (sel) => [...document.querySelectorAll(sel)].filter(vis).map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 160)).filter(Boolean);
  const cart = lines('[class*=cart-item i], [class*=cartitem i], [class*=line-item i], [class*=lineitem i], [class*=order-item i], [class*=basket-item i], [data-testid*=cart-item i], [data-testid*=line-item i]').slice(0, 15);
  const body = (document.body && document.body.innerText) || '';
  const totals = body.split(/\n+/).map((l) => l.replace(/\s+/g, ' ').trim()).filter((l) => l.length < 120 && /total|payable|to pay|you pay/i.test(l) && /\d/.test(l)).slice(0, 8);
  return { url: location.href, title: document.title || '', heads, buttons, buttonsAll, dialogs, inputs, frames, cart, totals,
    text: body.replace(/\s+/g, ' ').trim().slice(0, 1500), scrollY: Math.round(scrollY), scrollMax: Math.max(0, document.documentElement.scrollHeight - innerHeight) };
}

/** In-page reader for cdpEvaluate: the page facts plus the login-wall facts (loginWall.js), in one round trip. */
export const PAGE_FACTS_JS = `() => { const f = (${pageFactsInPage.toString()})(); f.login = (${LOGIN_FACTS_JS})(); return f; }`;

// ── Pure decisions ───────────────────────────────────────────────────────────────────────────────────────────────────────
/** Data: choices that close an overlay, most private first. Never an "accept". */
export const DISMISS_CHOICES = [
  /^(?:reject|decline|deny|refuse)(?: all| all cookies| cookies| non-essential(?: cookies)?| optional(?: cookies)?)?$/i,
  /^(?:(?:use |allow |accept )?(?:only )?(?:strictly )?(?:necessary|essential|required)(?: cookies)?(?: only)?)$/i,
  /^continue without (?:accepting|agreeing|cookies)$/i,
  /^(?:i )?disagree$/i,
  /^(?:no,? thanks|no thank you|not now|maybe later|skip|not interested)$/i,
  /^(?:close|dismiss|close dialog|close modal|close banner|×|✕|✖|x)$/i,
];
// The choices above are anchored, so none of them can match "Accept all" / "Allow all" / "I agree" / "Got it". ACCEPTISH is only
// used to report WHY nothing was pressed.
const ACCEPTISH = /\b(?:accept|agree|allow|consent|got it|ok(?:ay)?|i understand)\b/i;

/** Pure: which overlay control to press, or why none. @returns {{text?:string, onlyAccept?:boolean, none?:boolean}} */
export function findDismissChoice(facts) {
  const overlayButtons = [...new Set([
    ...(facts?.dialogs || []).flatMap((d) => d.buttons || []),
    ...(facts?.buttons || []).filter((b) => b.overlay).map((b) => b.text),
  ].map((t) => String(t || '').replace(/\s+/g, ' ').trim()).filter(Boolean))];
  if (!overlayButtons.length) return { none: true };
  for (const choice of DISMISS_CHOICES) {
    const hit = overlayButtons.find((t) => choice.test(t) && !isMoneyAction(t));
    if (hit) return { text: hit };
  }
  return { onlyAccept: overlayButtons.some((t) => ACCEPTISH.test(t)), none: !overlayButtons.some((t) => ACCEPTISH.test(t)) };
}

const CAPTCHA_FRAME = /recaptcha|hcaptcha|challenges\.cloudflare\.com|turnstile|arkoselabs|funcaptcha|captcha/i;
const CAPTCHA_WORDS = /\b(?:i'?m not a robot|verify (?:that )?you(?:'re| are) (?:a )?human|are you a robot|captcha|security check|press (?:and|&) hold)\b/i;
const OTP_FIELD = /\b(?:one-time-code|otp|one ?time (?:password|code)|verification ?code|security ?code sent|2fa|mfa|passcode|auth(?:entication)? code)\b/i;
const OTP_HEAD = /\b(?:enter (?:the )?(?:otp|code|verification code|6.digit code)|verify (?:your )?(?:phone|mobile|email|number)|we(?:'ve| have)? sent (?:a |an |the )?(?:code|otp))\b/i;

/** Pure: does this page need the user? login wall / OTP / captcha. @returns {null | {kind, why, site}} */
export function classifyHandover(facts) {
  if (!facts || typeof facts !== 'object') return null;
  const site = siteName(facts.url) || 'this site';
  const heads = [...(facts.heads || []), ...(facts.dialogs || []).map((d) => d.text)].join(' | ');
  if ((facts.frames || []).some((s) => CAPTCHA_FRAME.test(String(s))) || CAPTCHA_WORDS.test(heads)
    || (facts.inputs || []).some((i) => /captcha/i.test(`${i.name} ${i.label} ${i.placeholder}`))) {
    return { kind: 'captcha', why: 'a captcha / "are you human" check is showing', site };
  }
  const otpField = (facts.inputs || []).find((i) => !isPaymentField(i) && (i.auto === 'one-time-code' || OTP_FIELD.test(`${i.name} ${i.label} ${i.placeholder}`)));
  if (otpField || OTP_HEAD.test(heads)) return { kind: 'otp', why: 'it is asking for a one-time code (OTP)', site };
  const lw = classifyLoginWall(facts.login || { url: facts.url, passwords: (facts.inputs || []).filter((i) => i.type === 'password').length, boxes: [] });
  if (lw.wall) return { kind: 'login', why: lw.why, site };
  return null;
}

/** Pure: a user-facing hand-over line for each kind. */
export function handoverMessage(kind, site, extra = '') {
  const s = site || 'This site';
  switch (kind) {
    case 'login': return `${s} needs you to log in. I never type passwords: please log in yourself in Sammy Browser, then press Continue and I'll carry on.`;
    case 'otp': return `${s} is asking for a one-time code (OTP). Please type the code yourself in Sammy Browser, then press Continue.`;
    case 'captcha': return `${s} is showing a captcha / "are you human" check. I don't solve those: please complete it yourself in Sammy Browser, then press Continue.`;
    default: return `I'm stuck on ${s}${extra ? `: ${extra}` : ''}. Please take a look in Sammy Browser and do that step yourself (or tell me what to press), then press Continue.`;
  }
}

const normText = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();

/** Pure: is the target visible as a control or field on the page? Exact or contained match on normalised text. */
export function targetVisible(facts, target) {
  const t = normText(target);
  if (!t || /^#\d+$/.test(String(target).trim())) return false;
  const texts = [...(facts?.buttons || []).map((b) => b.text), ...(facts?.inputs || []).flatMap((i) => [i.label, i.placeholder, i.name])];
  return texts.some((x) => { const n = normText(x); return n && (n === t || n.includes(t)); });
}

/** Data: groups of words that mean the same control. Used only to SUGGEST an alternative to the model. */
export const SYNONYMS = [
  ['add to cart', 'add to bag', 'add to basket', 'add to trolley', 'add item'],
  ['checkout', 'check out', 'proceed to checkout', 'go to checkout', 'view cart', 'go to cart', 'view bag', 'view basket'],
  ['continue', 'next', 'proceed', 'go on', 'save and continue', 'save & continue'],
  ['search', 'find', 'go', 'look up'],
  ['submit', 'send', 'save', 'done', 'apply'],
  ['book', 'book now', 'reserve', 'select', 'choose'],
  ['sign up', 'register', 'create account'],
  ['close', 'dismiss', 'cancel', 'not now'],
];

/** Pure: the best OTHER visible control that means the same as `target`. Never a money action, never the same text. */
export function findAlternative(facts, target) {
  const t = normText(target);
  if (!t) return null;
  const buttons = (facts?.buttons || []).map((b) => b.text).filter((x) => x && !isMoneyAction(x) && normText(x) !== t);
  const group = SYNONYMS.find((g) => g.some((w) => t === w || t.includes(w)));
  if (group) {
    const hit = buttons.find((x) => { const n = normText(x); return group.some((w) => n === w || n.startsWith(w + ' ') || n.endsWith(' ' + w)); });
    if (hit) return hit;
  }
  // Word overlap: most shared words (≥ half of the target's), shortest text wins a tie.
  const tw = new Set(t.split(' ').filter((w) => w.length > 2));
  if (!tw.size) return null;
  let best = null; let bestScore = 0;
  for (const x of buttons) {
    const xw = normText(x).split(' ');
    const score = xw.filter((w) => tw.has(w)).length / tw.size;
    if (score >= 0.5 && (score > bestScore || (score === bestScore && best && x.length < best.length))) { best = x; bestScore = score; }
  }
  return best;
}

/** Pure: the site's own search box, never a password / payment / OTP field. */
export function findSearchField(facts) {
  return (facts?.inputs || []).find((i) => i.type !== 'password' && !isPaymentField(i) && (i.type === 'search' || i.role === 'searchbox' || /^(?:q|query|search|s|k|keyword|keywords|search_query)$/i.test(i.name)
    || /\bsearch\b/i.test(`${i.label} ${i.placeholder} ${i.name}`))) || null;
}

/** Pure: a short signature to tell whether the page changed. */
export function pageSignature(facts) {
  if (!facts) return '';
  return [facts.url, facts.title, (facts.heads || []).slice(0, 3).join('|'), (facts.buttons || []).length, (facts.dialogs || []).length, String(facts.text || '').slice(0, 300)].join('§');
}

/** Pure: a single-control target worth searching for? Generic control words ("next", "add to cart") are not a search query. */
const GENERIC = /^(?:next|continue|proceed|submit|ok|okay|go|search|close|back|done|save|apply|login|log in|sign in|sign up|add to (?:cart|bag|basket)|checkout|check out|buy|book|select|choose|more|menu|#\d+)$/i;
export function searchQueryFor(target, query) {
  const q = String(query || '').trim();
  if (q) return q.slice(0, 120);
  const t = String(target || '').trim();
  return t && !GENERIC.test(t) && !isMoneyAction(t) && !/[#.[\]>=]/.test(t) ? t.slice(0, 120) : '';
}

// ── The ladder ───────────────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * Run the ladder once. Stops at the first rung that gets somewhere.
 * @param {object} o
 * @param {object} o.page    adapter: facts() → page facts; click(text); wait(ms); scroll(dir) → {y}; type(hint, text, submit); back()
 * @param {string} [o.goal]  the user's goal, for the alt-site and hand-over messages
 * @param {string} [o.target] what the failed step was trying to reach / press
 * @param {string} [o.query] what to type into the site's own search (defaults to a non-generic target)
 * @param {object} [o.tried] { "<rung>|<url>|<target>": true } kept by the caller across runs: a rung is never repeated with the same inputs
 * @param {function} [o.onRung] (entry) => void, one call per rung tried (for events / the step log)
 * @returns {Promise<{outcome:'resolved'|'suggest'|'alt_site'|'handover'|'payment', rung:string, note:string, message?:string, kind?:string, card?:object, log:object[]}>}
 */
export async function runUnstuck(o = {}) {
  const page = o.page;
  const budget = { ...DEFAULT_BUDGET, ...(o.budget || {}) };
  const tried = o.tried || {};
  const target = String(o.target || '').trim();
  const goal = String(o.goal || '').trim();
  const started = Date.now();
  const log = [];
  const note = (entry) => { log.push(entry); try { o.onRung?.(entry); } catch { /* a listener never breaks the ladder */ } };
  const timeLeft = () => budget.maxMs - (Date.now() - started);
  const read = async () => { try { return (await page.facts()) || {}; } catch { return {}; } };

  let facts = await read();
  const site = () => siteName(facts.url) || 'this site';
  /** Hand-over / payment check, run before rung 1 and after every action. */
  const gate = (rung) => {
    const pay = moneyPageCheck(facts);
    if (pay.money) {
      const card = paymentCard(facts, pay.why);
      note({ rung, action: 'money_gate', result: pay.why });
      return { outcome: 'payment', rung, kind: 'payment', card, message: card.message, note: `[Sammy] This is the payment step (${pay.why}). STOP: do not press pay or place the order; the user completes payment.`, log };
    }
    const h = classifyHandover(facts);
    if (h) {
      note({ rung, action: 'handover', result: h.why });
      const message = handoverMessage(h.kind, h.site);
      return { outcome: 'handover', rung: 'handover', kind: h.kind, why: h.why, site: h.site, message, note: `[Sammy] ${h.site} needs the user (${h.why}). Never type passwords or codes and never solve captchas.`, log };
    }
    return null;
  };

  const first = gate('check');
  if (first) return first;

  const key = (rung) => `${rung}|${facts.url || ''}|${target}`;
  const fresh = (rung) => !tried[key(rung)];
  const mark = (rung) => { tried[key(rung)] = true; };

  for (const rung of RUNGS) {
    if (rung === 'handover') break;
    if (!fresh(rung)) continue;
    if (timeLeft() <= 0) { note({ rung, action: 'skipped', result: 'time budget used up' }); break; }
    const before = pageSignature(facts);
    const url0 = facts.url;

    if (rung === 'dismiss') {
      mark(rung);
      let pressed = 0;
      for (let i = 0; i < budget.dismiss; i++) {
        const c = findDismissChoice(facts);
        if (!c.text) { if (!pressed) note({ rung, action: 'none', result: c.onlyAccept ? 'the pop-up only offers "accept", so I left it' : 'no pop-up to close' }); break; }
        try { await page.click(c.text); } catch (e) { note({ rung, action: `press "${c.text}"`, result: `failed: ${String(e?.message || e).slice(0, 80)}` }); break; }
        pressed += 1;
        facts = await read();
        note({ rung, action: `press "${c.text}"`, result: 'pressed' });
        const g = gate(rung); if (g) return g;
      }
      if (pressed && pageSignature(facts) !== before) {
        return { outcome: 'resolved', rung, note: `[Sammy] A pop-up was in the way; I closed it (most private choice). Read the page again and retry the step${target ? ` ("${target}")` : ''}.`, log };
      }
      continue;
    }

    if (rung === 'settle') {
      mark(rung);
      await page.wait(Math.min(budget.settleMs, Math.max(0, timeLeft())));
      facts = await read();
      const g = gate(rung); if (g) return g;
      const changed = pageSignature(facts) !== before;
      const found = target && targetVisible(facts, target);
      note({ rung, action: `wait ${budget.settleMs}ms and re-read`, result: changed ? 'the page changed' : 'no change' });
      if (found || (changed && !target)) return { outcome: 'resolved', rung, note: `[Sammy] The page was still settling; it has now ${found ? `"${target}" on screen` : 'changed'}. Read the page again and retry.`, log };
      continue;
    }

    if (rung === 'scroll') {
      if (!target || /^#\d+$/.test(target)) continue;
      mark(rung);
      if (targetVisible(facts, target)) { note({ rung, action: 'none', result: 'target already on screen' }); continue; }
      let lastY = facts.scrollY;
      for (let i = 0; i < budget.scroll && timeLeft() > 0; i++) {
        let r = null;
        try { r = await page.scroll('down'); } catch { break; }
        facts = await read();
        const g = gate(rung); if (g) return g;
        const y = r?.y ?? facts.scrollY;
        if (targetVisible(facts, target)) {
          note({ rung, action: `scroll down x${i + 1}`, result: `"${target}" is now on screen` });
          return { outcome: 'resolved', rung, note: `[Sammy] I scrolled down and "${target}" is now on screen. Try it again.`, log };
        }
        if (y !== undefined && y === lastY) { note({ rung, action: `scroll down x${i + 1}`, result: 'reached the bottom' }); break; }
        lastY = y;
      }
      if (!log.some((l) => l.rung === 'scroll')) note({ rung, action: 'scroll down', result: 'not found' });
      continue;
    }

    if (rung === 'site_search') {
      const q = searchQueryFor(target, o.query);
      const field = q && findSearchField(facts);
      if (!field) continue;
      mark(rung);
      const hint = field.name || field.label || field.placeholder || 'search';
      try { await page.type(hint, q, true); } catch (e) { note({ rung, action: `search "${q}"`, result: `failed: ${String(e?.message || e).slice(0, 80)}` }); continue; }
      facts = await read();
      const g = gate(rung); if (g) return g;
      const moved = facts.url !== url0 || pageSignature(facts) !== before;
      note({ rung, action: `search the site for "${q}"`, result: moved ? 'results showing' : 'nothing happened' });
      if (moved) return { outcome: 'resolved', rung, note: `[Sammy] I used ${site()}'s own search for "${q}"; the results page is showing. Read it and pick the right result.`, log };
      continue;
    }

    if (rung === 'alt_match') {
      if (!target) continue;
      mark(rung);
      const alt = findAlternative(facts, target);
      note({ rung, action: `look for a control like "${target}"`, result: alt ? `found "${alt}"` : 'none' });
      if (alt) return { outcome: 'suggest', rung, suggestion: alt, note: `[Sammy] "${target}" did not work, but "${alt}" on this page looks like the same control. Try clicking "${alt}".`, log };
      continue;
    }

    if (rung === 'back_retry') {
      mark(rung);
      try { await page.back(); } catch (e) { note({ rung, action: 'go back', result: `failed: ${String(e?.message || e).slice(0, 80)}` }); continue; }
      facts = await read();
      const g = gate(rung); if (g) return g;
      const moved = facts.url !== url0 || pageSignature(facts) !== before;
      note({ rung, action: 'go back', result: moved ? `back on ${facts.title || facts.url}` : 'did not move' });
      if (moved) return { outcome: 'resolved', rung, note: `[Sammy] I went back to "${facts.title || facts.url}". Retry the step from here${target && targetVisible(facts, target) ? ` ("${target}" is on screen)` : ''}.`, log };
      continue;
    }

    if (rung === 'alt_site') {
      if (!goal) continue;
      mark(rung);
      note({ rung, action: 'suggest another site', result: `leaving ${site()}` });
      return { outcome: 'alt_site', rung, note: `[Sammy] ${site()} is not cooperating. Try another well-known site that does the same thing for this goal ("${goal.slice(0, 120)}"): search for one with browser_search and carry on there.`, log };
    }
  }

  const tried1 = log.map((l) => `${l.rung}: ${l.action} (${l.result})`).join('; ');
  const what = target ? `I couldn't get "${target}" to work` : 'the page is not responding to what I try';
  const message = handoverMessage('stuck', site(), what);
  note({ rung: 'handover', action: 'ask the user', result: what });
  return { outcome: 'handover', rung: 'handover', kind: 'stuck', site: site(), message, note: `[Sammy] Unstuck ladder used up on ${site()} (${tried1 || 'nothing left to try'}). The user was asked to help.`, log };
}

// ── The real page (Sammy Browser over CDP) ───────────────────────────────────────────────────────────────────────────────
/** Adapter over cdpAutomation.js. Imported lazily so tests that never touch a browser never load it. */
export async function cdpPage() {
  const c = await import('../computer/cdpAutomation.js');
  return {
    facts: () => c.cdpEvaluate(PAGE_FACTS_JS),
    click: (text) => c.cdpClick(text),
    wait: (ms) => c.cdpWaitForSettle({ timeoutMs: Math.max(500, ms), quietMs: 400 }).catch(() => new Promise((r) => setTimeout(r, Math.min(ms, 3000)))),
    scroll: (dir) => c.cdpScroll(dir),
    type: (hint, text, submit) => c.cdpType(hint, text, { submit }),
    back: async () => { await c.cdpBack(); await c.cdpWaitForSettle({ timeoutMs: 5000 }).catch(() => {}); },
  };
}
