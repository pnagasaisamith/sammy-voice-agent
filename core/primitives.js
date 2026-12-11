// ─────────────────────────────────────────────────────────────────────────────
// core/primitives.js — THE UNIVERSAL CAPABILITY PRIMITIVES.
//
// This is the layer that decides HOW to do something, given WHAT the user wants
// and WHAT the environment turns out to be. It is deliberately the opposite
// shape from everything above it in this codebase's history:
//
//   NOT  "if the word is 'search' and the app is 'whatsapp', do X"
//   NOT  "if YouTube fails, use Spotify"
//   NOT  "PLAY_YOUTUBE_SONG" / "OPEN_GOOGLE_SEARCH"
//
//   BUT  OBSERVE the environment → discover which modalities can act on it →
//        run the requested PRIMITIVE through the best available one → observe
//        again → verify.
//
// A primitive is a verb that means the same thing everywhere: READ means read,
// whether the thing being read is a web page, a native window, or a file.
// CLICK means activate the named control, whether that control is a DOM node or
// a UIA element. Nothing here knows the name of a single application or
// website, and adding support for a new one must require no edit to this file —
// that is the test of whether this layer is real.
//
// ── THE MODALITY LADDER ─────────────────────────────────────────────────────
//
// Every primitive resolves through the same ordered preference, highest
// confidence first, because the cost of acting on a guess is a wrong action on
// someone's real machine:
//
//   1. DOM      structured, addressable, exact          (browser via CDP)
//   2. UIA      structured, addressable, OS-provided    (any native window)
//   3. VISION   inferred from pixels, last resort       (anything else)
//
// The ladder is not a fallback chain bolted on afterwards; it IS the dispatch
// mechanism. A primitive that cannot be satisfied by any modality returns
// UNSUPPORTED with the reason, and the caller reports that honestly rather than
// substituting something that merely looks like success.
//
// ── WHY NOT AN ALLOWLIST ────────────────────────────────────────────────────
//
// agent/environmentRouter.js routes search using two hardcoded maps of known
// applications and sites. That works for what is on the list and fails
// silently for everything else — its own header documents the founder's example
// ("open Swiggy" then "search biryani") failing precisely because Swiggy was
// not listed. An allowlist is a workflow wearing a capability's name: it makes
// the developer, not the environment, the source of truth about what is
// possible. This module asks the environment instead.
// ─────────────────────────────────────────────────────────────────────────────

import { PHASE as LAT, measureHere as latMeasure } from './latency.js';

// ── A RUNG THAT HANGS IS A RUNG THAT FAILED ─────────────────────────────────
//
// The ladder below could only ever fall through on a RETURN or a THROW. A
// modality that simply stopped answering blocked the whole thing indefinitely,
// which defeats the point of having a ladder at all: the fallback exists
// precisely for a rung that cannot serve the verb, and "hung" is the most
// common way that happens in practice.
//
// Measured on this machine with the desktop locked — a state this codebase's
// own docs (docs/sammy-build/38) name as the UIA stall case — a single OBSERVE
// took 28,926ms and the user waited every millisecond of it.
//
// THE BUDGET IS EFFECT-AWARE, and that distinction is the whole design:
//
//   OBSERVATIONAL verbs (OBSERVE, READ) may be abandoned. Nothing in the world
//     changed, so trying the next modality costs only time.
//
//   ACTING verbs (CLICK, TYPE, NAVIGATE, …) may NOT be abandoned and retried
//     elsewhere. A timed-out click may still be in flight and may still land;
//     falling through to another modality is exactly how one "send" becomes
//     two. They get a longer budget, and on expiry the answer is UNKNOWN — the
//     honest state this codebase already refuses to collapse into success.
//
// This mirrors the effect-class rule the execution loop already applies to
// retries (server.js isRetryableEffect): what may be repeated is decided by
// what it does to the world, never by whether repeating is convenient.
const OBSERVE_VERBS = new Set(['OBSERVE', 'READ']);
const RUNG_BUDGET_OBSERVE_MS = Number(process.env.PRIMITIVE_OBSERVE_BUDGET_MS || 8000);
const RUNG_BUDGET_ACT_MS = Number(process.env.PRIMITIVE_ACT_BUDGET_MS || 25000);

async function attemptRung(verb, modality, handler, params, deps, env) {
  const abandonable = OBSERVE_VERBS.has(verb);
  const budgetMs = abandonable ? RUNG_BUDGET_OBSERVE_MS : RUNG_BUDGET_ACT_MS;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true, abandonable, budgetMs }), budgetMs);
  });
  try {
    // The handler is NOT cancelled when the budget expires — nothing here can
    // safely cancel a PowerShell round trip mid-flight. It is un-awaited, and
    // its eventual result is discarded. That is why only observational rungs
    // are allowed to lose the race.
    return await Promise.race([
      Promise.resolve()
        .then(() => handler(params, deps, env))
        .catch((e) => { throw e; }),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// ── The primitive vocabulary ────────────────────────────────────────────────
// Verbs only. No nouns from any product, site or workflow.
export const PRIMITIVE = Object.freeze({
  OBSERVE: 'OBSERVE',       // read the structure of the current environment
  READ: 'READ',             // read text/content, optionally of a named target
  OPEN: 'OPEN',             // bring something into existence/focus (app, url, file)
  NAVIGATE: 'NAVIGATE',     // move within an already-open environment
  CLICK: 'CLICK',           // activate a named control
  TYPE: 'TYPE',             // put text into a named field
  SELECT: 'SELECT',         // choose among presented options (incl. ordinals)
  SCROLL: 'SCROLL',         // move the viewport
  BACK: 'BACK',             // return to the previous state within an environment
  SWITCH: 'SWITCH',         // move between peer contexts (windows, tabs)
  CLOSE: 'CLOSE',           // dismiss a context
  WAIT: 'WAIT',             // wait for the environment to settle
});

export const MODALITY = Object.freeze({ DOM: 'dom', UIA: 'uia', VISION: 'vision', NONE: 'none' });

// ── Result contract ─────────────────────────────────────────────────────────
// Every primitive returns the same shape so the caller never has to know which
// modality served it. `verification` is the same three-state contract the rest
// of the system uses; UNSUPPORTED is a first-class outcome, not an error.
const result = (ok, over = {}) => ({
  ok,
  modality: MODALITY.NONE,
  verification: ok ? 'unknown' : 'failed',
  message: '',
  observed: null,
  ...over,
});
const unsupported = (reason, detail = '') =>
  result(false, { verification: 'failed', unsupported: true, reason, message: detail || reason });

// ── Environment discovery ───────────────────────────────────────────────────
// Asks the machine what is actually in front of the user, and which modalities
// can address it RIGHT NOW. Never assumes; every field carries how it was
// learned, so a caller can tell an observation from an inference.
export async function discoverEnvironment(deps) {
  const { browser, desktop, vision } = deps;
  const env = {
    kind: 'unknown',
    modalities: [],
    focusedTitle: null,
    browser: null,
    at: Date.now(),
    evidence: [],
  };

  // Does a structurally-addressable browser exist? This is a live check, not a
  // configuration flag — a browser the user launched normally does not expose
  // DOM control, and claiming otherwise would produce a capability that fails
  // on first use.
  if (browser && await browser.available().catch(() => false)) {
    const tabs = await browser.listTabs().catch(() => []);
    if (tabs.length) {
      env.modalities.push(MODALITY.DOM);
      env.browser = { tabs, active: tabs.find((t) => t.active) || tabs[0] };
      env.evidence.push(`dom: ${tabs.length} addressable tab(s)`);
    }
  }

  // What native window has focus? Present on any desktop, for any application,
  // including one nobody has ever seen before.
  if (desktop) {
    const title = await desktop.foregroundTitle().catch(() => null);
    if (title) {
      env.focusedTitle = title;
      env.evidence.push(`focus: ${String(title).slice(0, 80)}`);
    }
    const tree = await desktop.snapshotTree().catch(() => null);
    if (tree && tree.length) {
      env.modalities.push(MODALITY.UIA);
      env.uiaElementCount = tree.length;
      env.evidence.push(`uia: ${tree.length} addressable element(s)`);
    } else if (typeof desktop.listWindows === 'function') {
      // The foreground window having no tree does NOT mean this machine has no
      // accessibility layer. It very often means the focused thing is a lock
      // screen, a UWP app that virtualises its tree, or a canvas — while other
      // windows remain perfectly readable.
      //
      // Judging the whole modality by whatever happens to be in front is the
      // same foreground-centric mistake that limited perception, and it has a
      // worse consequence here: it makes discovery declare UIA UNAVAILABLE and
      // send the entire mission to vision, for every window, because one window
      // was unreadable.
      // null here means the look failed. Falling through without adding UIA is
      // the safe direction (it never CLAIMS a modality it has not evidenced),
      // but it must be recorded as not-known rather than as evidence that
      // nothing is readable — otherwise a timeout looks like a finding.
      const windows = await desktop.listWindows().catch(() => null);
      if (!Array.isArray(windows)) env.evidence.push('uia: could not enumerate windows — readability unknown, not ruled out');
      const readable = (windows || []).filter((w) => w.perceivable === 'UIA');
      if (readable.length) {
        env.modalities.push(MODALITY.UIA);
        env.uiaElementCount = 0;          // none HERE — the count is per window
        env.uiaReadableWindows = readable.length;
        env.evidence.push(`uia: foreground not readable, but ${readable.length} other window(s) are`);
      }
    }
    // Offered ONLY when an adapter actually exists to serve it. This used to be
    // gated on desktop.canSeeScreen while the handler reads deps.vision, so a
    // deployment with no vision adapter had VISION put on the ladder and then
    // crashed dereferencing null. The crash was caught and filed as a generic
    // failure, which is the worst of both: the rung was neither available nor
    // honestly reported as unavailable.
    if (vision && desktop.canSeeScreen) {
      env.modalities.push(MODALITY.VISION);
      env.evidence.push('vision: screen capture available');
    }
  }

  // Kind is DERIVED from what was found, never asserted. The browser must also
  // actually be the focused thing — an addressable background browser does not
  // make "the environment" a browser.
  const focusLooksBrowser = env.browser && env.focusedTitle
    && looksLikeSameContext(env.focusedTitle, env.browser.active);
  if (env.browser && (focusLooksBrowser || env.modalities.length === 1)) env.kind = 'browser';
  else if (env.modalities.includes(MODALITY.UIA)) env.kind = 'desktop';
  else if (env.modalities.includes(MODALITY.VISION)) env.kind = 'screen-only';

  return env;
}

// Do a window title and a browser tab plausibly describe the same thing?
// Title-based, because that is what every OS and every browser supply — no
// product names, no per-browser special cases.
function looksLikeSameContext(windowTitle, tab) {
  if (!windowTitle || !tab) return false;
  const t = String(windowTitle).toLowerCase();
  const tabTitle = String(tab.title || '').toLowerCase();
  if (tabTitle && tabTitle.length > 6 && t.includes(tabTitle.slice(0, 24))) return true;
  try {
    const host = new URL(tab.url).hostname.replace(/^www\./, '');
    if (host && t.includes(host.split('.')[0])) return true;
  } catch { /* not a URL — title comparison above was the real test */ }
  return false;
}

// ── The dispatcher ──────────────────────────────────────────────────────────
/**
 * Run a primitive against whatever environment is actually present.
 *
 * @param {string} primitive  one of PRIMITIVE.*
 * @param {object} params     verb-specific, all optional:
 *                            { target, text, index, direction, url, timeoutMs }
 * @param {object} deps       injected adapters — see makeDeps() in the caller.
 *                            Injected rather than imported so this layer stays
 *                            testable without a browser or a desktop, and so a
 *                            new modality is added by supplying an adapter, not
 *                            by editing this file.
 */
// ── MEASURED (2026-08-25) ───────────────────────────────────────────────────
// The primitive layer is a SECOND execution path: a request answered here
// never touches detectActions/callAction, so the tool-phase instrumentation on
// that path saw nothing. A live measurement showed "what is open right now"
// taking 33.9s and reporting `source: primitive` with ZERO measured phases —
// the slowest single thing in the product, entirely invisible.
//
// Two spans, not one: DISCOVERY covers working out what this environment even
// offers, TOOL covers the chosen modality actually doing the work. Separating
// them is the difference between "the desktop is slow" and "deciding how to
// talk to the desktop is slow", which are different fixes.
export async function runPrimitive(primitive, params = {}, deps = {}) {
  return latMeasure(LAT.TOOL, () => runPrimitiveInner(primitive, params, deps),
    String(primitive || '?').toLowerCase());
}

async function runPrimitiveInner(primitive, params = {}, deps = {}) {
  const verb = String(primitive || '').toUpperCase();
  if (!PRIMITIVE[verb]) return unsupported('unknown_primitive', `No primitive named "${primitive}".`);

  const env = deps.environment || await latMeasure(LAT.DISCOVERY, () => discoverEnvironment(deps), 'primitive-environment');
  const ladder = modalitiesFor(verb, env, params.missionId);
  if (!ladder.length) {
    return unsupported('no_modality',
      `Nothing here can ${verb.toLowerCase()} — no structured or visual access to this environment.`);
  }

  const ADAPTER_FOR = { [MODALITY.DOM]: 'browser', [MODALITY.UIA]: 'desktop', [MODALITY.VISION]: 'vision' };
  const tried = [];
  for (const modality of ladder) {
    const handler = HANDLERS[modality]?.[verb];
    if (!handler) { tried.push(`${modality}:no-handler`); continue; }
    // Never attempt a rung with no adapter behind it. Discovery is supposed to
    // prevent this, but discovery runs once against one deps object and callers
    // build their own; a missing adapter must degrade to "not available here",
    // never to a null dereference inside a handler.
    if (!deps[ADAPTER_FOR[modality]]) { tried.push(`${modality}:no-adapter`); continue; }
    try {
      const r = await attemptRung(verb, modality, handler, params, deps, env);
      if (r && r.timedOut) {
        tried.push(`${modality}:timeout_${r.budgetMs}ms`);
        if (r.abandonable) continue;   // observational: safe to try the next rung
        // An ACTING rung that ran out of time may still be in flight and may
        // still land. Falling through to another modality here is how a single
        // "click send" becomes two. Stop, and say we do not know.
        return result(false, {
          verification: 'unknown',
          reason: 'modality_timeout',
          message: `I started to ${verb.toLowerCase()} that, but the ${modality} route stopped responding, so I cannot tell you whether it went through.`,
          modality, tried,
        });
      }
      if (r && r.ok) {
        // Remember where this mission is actually working, so the next step
        // continues in the same context instead of following OS focus.
        setMissionContext(params.missionId, modality);
        return { ...r, modality, tried };
      }
      tried.push(`${modality}:${r?.reason || 'failed'}`);
      // A modality that ran and honestly could not do it is information, not a
      // reason to stop — the next rung may still succeed. That IS the ladder.
    } catch (e) {
      tried.push(`${modality}:${String(e.message || e).slice(0, 60)}`);
    }
  }
  return result(false, {
    verification: 'failed',
    reason: 'all_modalities_failed',
    message: `I could not ${verb.toLowerCase()} that here.`,
    tried,
  });
}

// ── Mission context ─────────────────────────────────────────────────────────
// THE PROBLEM THIS SOLVES, found by running the primitives for real. OS focus
// is not the same thing as "where this mission is working". A mission that has
// just navigated a browser tab is operating IN that tab, even though the
// focused window may be the terminal, an editor, or whatever the user alt-tabbed
// to. Routing purely on focus produced exactly that failure live: NAVIGATE
// correctly used the DOM, and the very next OBSERVE read the FOCUSED window
// instead — describing an unrelated application back to the user as if it were
// the page they had just asked about.
//
// So a mission carries its own active context: the modality a previous step
// actually acted through. It is a preference, never a lock — the ladder still
// falls through when that modality cannot serve the verb, and any step may move
// the context somewhere else. Per-mission and in-memory, so one user's context
// can never leak into another's.
const _missionContext = new Map(); // missionId -> { modality, at }
const CONTEXT_TTL_MS = 10 * 60_000;

export function setMissionContext(missionId, modality) {
  if (!missionId || !modality || modality === MODALITY.NONE) return;
  if (_missionContext.size > 500) _missionContext.clear();
  _missionContext.set(missionId, { modality, at: Date.now() });
}
export function getMissionContext(missionId) {
  const hit = missionId && _missionContext.get(missionId);
  if (!hit) return null;
  if (Date.now() - hit.at > CONTEXT_TTL_MS) { _missionContext.delete(missionId); return null; }
  return hit.modality;
}
export function clearMissionContext(missionId) {
  if (missionId) _missionContext.delete(missionId); else _missionContext.clear();
}

// Which modalities can plausibly serve this verb, in preference order.
// Structure beats pixels, always — a DOM/UIA target is addressable and exact,
// while a vision target is inferred and can be wrong in ways that look right.
function modalitiesFor(verb, env, missionId) {
  const have = new Set(env.modalities || []);
  const order = [];

  // Where this mission was last actually working outranks OS focus. Without
  // this, a multi-step mission silently changes what it is talking about the
  // moment the user clicks another window.
  const pinned = getMissionContext(missionId);
  if (pinned && have.has(pinned)) order.push(pinned);

  if (have.has(MODALITY.DOM) && env.kind === 'browser') order.push(MODALITY.DOM);
  if (have.has(MODALITY.UIA)) order.push(MODALITY.UIA);
  // A browser that is NOT focused is still addressable — useful for reading or
  // switching a background tab — but it must not outrank the focused window for
  // verbs that act on what the user is looking at.
  if (have.has(MODALITY.DOM) && env.kind !== 'browser') order.push(MODALITY.DOM);
  if (have.has(MODALITY.VISION)) order.push(MODALITY.VISION);

  return [...new Set(order)];
}

// ── Modality handlers ───────────────────────────────────────────────────────
// Each handler implements the SAME verb against a different substrate. They are
// intentionally thin: all real machinery lives in the adapters, so this file
// contains routing logic only and cannot accumulate app-specific behaviour.

const HANDLERS = {
  [MODALITY.DOM]: {
    async OBSERVE(_p, { browser }) {
      const page = await browser.readPage();
      return result(true, { observed: normalizePage(page), message: `Looking at "${page?.title || page?.url || 'a page'}".` });
    },
    async READ({ target }, { browser }) {
      const text = await browser.readText(target || 'body');
      if (!text) return result(false, { reason: 'empty' });
      return result(true, { observed: { text }, message: text.slice(0, 400) });
    },
    async NAVIGATE({ url, target }, { browser }) {
      const dest = url || target;
      if (!dest) return result(false, { reason: 'no_destination' });
      const r = await browser.navigate(dest);
      return result(true, { observed: { url: r.url }, verification: 'verified', message: `Opened ${r.url}` });
    },
    async OPEN({ url, target }, deps, env) { return HANDLERS[MODALITY.DOM].NAVIGATE({ url, target }, deps, env); },
    async CLICK({ target }, { browser }) {
      if (!target) return result(false, { reason: 'no_target' });
      const r = await browser.click(target);
      return result(true, { observed: r, message: `Clicked "${r.text || target}".` });
    },
    async TYPE({ target, text, submit }, { browser }) {
      const r = await browser.type(target, text, { submit: !!submit });
      return result(true, { observed: r, message: `Typed into ${r.into || 'the field'}.` });
    },
    async SELECT({ index, target }, { browser }) {
      // SELECT means "choose among what is presented". Ordinals are the general
      // case ("the second one"); a named target is the other. Neither knows
      // what kind of list it is choosing from.
      const options = await browser.readOptions();
      if (!options.length) return result(false, { reason: 'nothing_to_select' });
      let pick = null;
      if (Number.isFinite(index)) pick = options[index - 1];
      else if (target) {
        const want = String(target).toLowerCase();
        pick = options.find((o) => (o.title || '').toLowerCase().includes(want));
      }
      if (!pick) return result(false, { reason: 'no_match', message: `${options.length} option(s) available.` });
      await browser.navigate(pick.url);
      return result(true, {
        observed: { chosen: pick, of: options.length },
        verification: 'verified',
        message: `Opened "${pick.title}".`,
      });
    },
    async SCROLL({ direction }, { browser }) {
      const r = await browser.scroll(direction || 'down');
      return result(true, { observed: r, message: 'Scrolled.' });
    },
    async BACK(_p, { browser }) {
      const r = await browser.back();
      return r?.ok ? result(true, { observed: r, verification: 'verified', message: 'Went back.' })
                   : result(false, { reason: 'no_history' });
    },
    async SWITCH({ target, index }, { browser }) {
      const r = await browser.switchTab(Number.isFinite(index) ? index : target);
      return result(true, { observed: r, verification: 'verified', message: `Switched to "${r.title || r.url}".` });
    },
    async CLOSE(_p, { browser }) {
      await browser.closeTab();
      return result(true, { verification: 'verified', message: 'Closed it.' });
    },
    async WAIT({ timeoutMs }, { browser }) {
      const r = await browser.waitForSettle({ timeoutMs: timeoutMs || 8000 });
      return result(true, { observed: r, message: r.settled ? 'Settled.' : 'Still changing.' });
    },
  },

  [MODALITY.UIA]: {
    // OBSERVE reports the current window AND what else exists.
    //
    // It used to report only the foreground window, which quietly made every
    // cross-window question unanswerable: "is it done in the other window", or
    // simply "what have I got open", had no path that did not involve shoving a
    // window in front of the user to look at it. The window list costs about a
    // second and is read WITHOUT changing focus, so observation no longer has a
    // side effect on what the user is doing.
    //
    // No application names appear here or anywhere beneath it. The list is
    // whatever the OS reports, so an application nobody has heard of is
    // observed on exactly the same terms as a familiar one.
    async OBSERVE(_p, { desktop }) {
      const [title, tree, windows] = await Promise.all([
        desktop.foregroundTitle().catch(() => null),
        desktop.snapshotTree().catch(() => []),
        // null means the window manager could not be asked. Kept apart from []
        // deliberately — see below, where the difference decides whether this
        // reports a number to the user or admits it does not have one.
        typeof desktop.listWindows === 'function' ? desktop.listWindows().catch(() => null) : Promise.resolve(null),
      ]);
      const windowsKnown = Array.isArray(windows);
      const elements = (tree || []).map((e, i) => ({ index: i + 1, role: e.role, name: e.name, enabled: e.enabled }));

      // ── NOTHING AT ALL IS NOT A PARTIAL OBSERVATION ────────────────────────
      // Every read above is individually .catch()-ed, which is right: a title
      // without a tree is still worth having, and this handler should degrade
      // rather than throw. But the sum of those catches was that OBSERVE could
      // NEVER fail — so when the desktop gave up nothing whatsoever (locked
      // screen; a UWP/WinUI app whose tree is virtualised and exposes nothing),
      // it still returned ok:true with a null title and an empty list, and the
      // ladder stopped right there.
      //
      // The consequence is the opposite of what the ladder is for: VISION, the
      // rung that exists precisely for a surface structure cannot read, was
      // never reached — because the rung above it claimed success while
      // reporting `Looking at "the screen"` about a screen it had not seen.
      //
      // Zero title AND zero elements AND no window list is not degraded
      // information; it is the absence of any. Say so, and let the next rung try.
      if (!title && elements.length === 0 && !windowsKnown) {
        return result(false, {
          reason: 'nothing_perceivable',
          message: 'Structure gave me nothing about this screen.',
        });
      }

      return result(true, {
        observed: {
          title,
          elements,
          // Carried through as evidence, not decoration: `perceivable` tells a
          // plan which windows can be read structurally at all before it
          // commits to a modality. Measured on a real desktop, roughly half of
          // ordinary Windows applications report VISION_ONLY -- UWP/WinUI apps
          // virtualise their tree and expose nothing until it is realised -- so
          // this is the difference between choosing vision deliberately and
          // discovering blindness halfway through a mission.
          windows: windowsKnown ? windows.map((w) => ({
            process: w.process, title: w.title, hwnd: w.hwnd,
            minimized: w.minimized, foreground: w.foreground, perceivable: w.perceivable,
          })) : null,
          // Said out loud rather than inferred from an empty list, so a caller
          // cannot read "no windows" out of "did not look".
          windowsUnavailable: windowsKnown ? undefined : true,
        },
        // "(0 windows open)" and "I could not check" are different statements
        // and only one of them is true when the look failed. The old line said
        // the first by omission: an empty list produced a bare "Looking at the
        // screen." with no hint that the desktop had never been enumerated.
        message: `Looking at "${title || 'the screen'}"`
          + (windowsKnown
            ? (windows.length ? ` (${windows.length} windows open).` : '.')
            : ' — I could not check what else is open.'),
      });
    },
    async READ({ target }, { desktop }) {
      const text = await desktop.readText(target);
      if (!text) return result(false, { reason: 'no_readable_text' });
      return result(true, { observed: { text }, message: String(text).slice(0, 400) });
    },
    async CLICK({ target }, { desktop }) {
      if (!target) return result(false, { reason: 'no_target' });
      const r = await desktop.invoke(target);
      if (!r?.ok) return result(false, { reason: r?.reason || 'not_found' });
      return result(true, { observed: r, message: `Activated "${target}".` });
    },
    async TYPE({ target, text }, { desktop }) {
      const r = await desktop.setValue(target, text);
      if (!r?.ok) return result(false, { reason: r?.reason || 'no_field' });
      return result(true, { observed: r, message: 'Typed it in.' });
    },
    async SELECT({ target, index }, { desktop }) {
      const tree = await desktop.snapshotTree().catch(() => []);
      if (!tree.length) return result(false, { reason: 'nothing_to_select' });
      let pick = null;
      if (Number.isFinite(index)) pick = tree.filter((e) => e.name)[index - 1];
      else if (target) {
        const want = String(target).toLowerCase();
        pick = tree.find((e) => String(e.name || '').toLowerCase().includes(want));
      }
      if (!pick) return result(false, { reason: 'no_match' });
      const r = await desktop.select(pick.name);
      return r?.ok ? result(true, { observed: { chosen: pick.name }, message: `Chose "${pick.name}".` })
                   : result(false, { reason: r?.reason || 'select_failed' });
    },
    async SCROLL({ direction, target }, { desktop }) {
      const r = await desktop.scroll(target, direction || 'down');
      return r?.ok ? result(true, { observed: r, message: 'Scrolled.' }) : result(false, { reason: 'scroll_failed' });
    },
    async SWITCH({ target }, { desktop }) {
      const r = await desktop.activateWindow(target);
      return r?.ok ? result(true, { observed: r, verification: 'verified', message: `Switched to "${target}".` })
                   : result(false, { reason: 'window_not_found' });
    },
    async WAIT({ timeoutMs }, { desktop }) {
      const r = await desktop.waitForSettle({ timeoutMs: timeoutMs || 8000 });
      return result(true, { observed: r, message: r?.settled ? 'Settled.' : 'Still changing.' });
    },
  },

  [MODALITY.VISION]: {
    // Vision is the last rung on purpose. It is inference from pixels, so it
    // can be confidently wrong in a way structure cannot, and every target it
    // produces is a guess about where something is rather than a handle to it.
    async OBSERVE(_p, { vision }) {
      const r = await vision.describe();
      return r?.ok === false ? result(false, { reason: r.reason || 'vision_unavailable' })
                             : result(true, { observed: r, message: r?.message || 'Looked at the screen.' });
    },
    async READ({ target }, { vision }) {
      const r = await vision.describe(target ? `What does "${target}" say?` : undefined);
      return r?.ok === false ? result(false, { reason: 'vision_unavailable' })
                             : result(true, { observed: r, message: r?.message || '' });
    },
  },
};

// One page shape regardless of which browser produced it, so callers above this
// layer never branch on the browser.
function normalizePage(page) {
  if (!page) return null;
  return {
    url: page.url, title: page.title,
    headings: page.headings || [],
    links: (page.links || []).map((l, i) => ({ index: i + 1, text: l.text, href: l.href })),
    controls: (page.buttons || []).map((b, i) => ({ index: i + 1, name: b.text })),
    fields: (page.inputs || []).map((f, i) => ({ index: i + 1, name: f.name || f.label || f.placeholder, type: f.type, value: f.value })),
    text: page.text || '',
    scroll: page.scroll || null,
  };
}
