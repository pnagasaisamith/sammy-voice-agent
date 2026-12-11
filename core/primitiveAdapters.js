// ─────────────────────────────────────────────────────────────────────────────
// core/primitiveAdapters.js — binds the universal primitives to real substrates.
//
// core/primitives.js decides WHICH modality serves a verb. This file supplies
// those modalities, and is the ONLY place that touches a concrete mechanism.
// The split matters: the routing layer stays testable without a browser or a
// desktop, and a new substrate (a phone, a remote machine, a different browser
// engine) is added by writing an adapter here — never by editing the router.
//
// Each adapter is thin on purpose. All the real, live-tuned machinery already
// exists: agent/computer/cdpAutomation.js for DOM, the Windows UIA primitives
// in agent/actionEngine.js reached through the agent/computer adapter boundary,
// and agent/visionLoop.js's screen reading. Adapters translate, they do not
// reimplement.
//
// NOTHING HERE NAMES AN APPLICATION OR A WEBSITE. If any adapter ever needs to,
// that is the signal that a workflow is being smuggled in as a capability.
// ─────────────────────────────────────────────────────────────────────────────
import * as cdp from '../agent/computer/cdpAutomation.js';
import { computer } from '../agent/computer/index.js';

// Windows UIA readers return RICH OBJECTS of differing shapes, and a caller
// that stringifies one blindly shows the user "[object Object]" -- which is
// exactly what happened before this existed. Returns real text or null; a
// not-found result is null, never a stringified failure report.
function coerceText(v) {
  if (v == null) return null;
  if (typeof v === 'string') return v.trim() || null;
  if (typeof v === 'object') {
    if (v.found === false) return null;          // an honest miss is not content
    const t = v.value ?? v.text ?? v.content ?? null;
    return typeof t === 'string' && t.trim() ? t.trim() : null;
  }
  return null;
}

// ── DOM (browser) ───────────────────────────────────────────────────────────
// Structured, addressable, exact. Preferred whenever the thing in front of the
// user is a page, because a DOM handle is a real reference rather than a guess
// about where something is on screen.
export const browserAdapter = {
  available: () => cdp.cdpAvailable(),
  listTabs: () => cdp.cdpListTabs(),
  switchTab: (which) => cdp.cdpSwitchTab(which),
  closeTab: (id) => cdp.cdpCloseTab(id),
  navigate: (url) => cdp.cdpNavigate(url),
  back: () => cdp.cdpBack(),
  readPage: () => cdp.cdpReadPage(),
  readText: (sel) => cdp.cdpExtractText(sel),
  click: (t) => cdp.cdpClick(t),
  type: (t, text, opts) => cdp.cdpType(t, text, opts),
  scroll: (dir) => cdp.cdpScroll(dir),
  waitForSettle: (opts) => cdp.cdpWaitForSettle(opts),
  // "The options currently presented" — the general case behind an ordinal
  // like "the second one". It is NOT search-specific: cdpReadResults() prefers
  // heading-wrapped links (how any page marks up a list of things worth
  // choosing) and falls back to visible external links outside page chrome.
  // A page with no such structure returns [], and SELECT honestly fails.
  readOptions: () => cdp.cdpReadResults(),
};

// ── UIA (native windows) ────────────────────────────────────────────────────
// The OS's own accessibility tree. Works for ANY native application, including
// one nobody has ever seen before — which is exactly the unknown-application
// requirement. No per-app knowledge exists or is needed.
export const desktopAdapter = {
  canSeeScreen: true,
  foregroundTitle: () => computer.foregroundTitle(),
  // `hwnd` reads a SPECIFIC window rather than whatever is in front. Omitting
  // it keeps the original foreground behaviour, so nothing that already worked
  // changes; supplying it means a mission can look at a background application
  // without shoving it in the user's face to do so.
  snapshotTree: async (hwnd = null) => {
    const tree = await computer.snapshotUIATree(140, 6000, hwnd).catch(() => null);
    return Array.isArray(tree) ? tree : [];
  },
  // Desktop-scope OBSERVE. Returns what the OS reports, with no list of known
  // applications anywhere in it -- an app nobody has heard of is described on
  // exactly the same terms as a familiar one. `perceivable` says whether
  // reading that window structurally would return anything, so a plan can pick
  // its modality on evidence instead of trying UIA and discovering it is blind.
  //
  // Returns NULL when the window manager could not be asked, and [] only when
  // it answered and there was genuinely nothing. Collapsing both to [] is what
  // let a failed look be reported to the user as an empty desktop.
  listWindows: async () => {
    if (typeof computer.listWindows !== 'function') return null;
    return computer.listWindows().catch(() => null);
  },
  readText: async (target) => {
    // Prefer a named element's own value; fall back to the focused document.
    //
    // BOTH of these return RICH OBJECTS, not strings, and the first draft of
    // this adapter returned them straight through. The result reached the user
    // as the literal text "[object Object]" — a live bug caught by running the
    // alternate-method rung against this machine rather than against fakes.
    // readUIAElementValue reports { found, pattern, value, evidence }, and
    // `found:false` is a genuine miss that must NOT be treated as content.
    if (target) {
      const v = await computer.readUIAElementValue(target).catch(() => null);
      const text = coerceText(v);
      if (text) return text;
    }
    // readFocusedDocumentText is exported by agent/actionEngine.js but was not
    // re-exported through the computer adapter, so the optional call below
    // silently resolved to undefined and this whole fallback was dead. Reached
    // directly here rather than widening the adapter contract for one caller.
    try {
      const { readFocusedDocumentText } = await import('../agent/actionEngine.js');
      return coerceText(await readFocusedDocumentText(4000, 6000));
    } catch { return null; }
  },
  invoke: async (name) => {
    const r = await computer.invokeElement(name).catch((e) => ({ ok: false, reason: String(e.message).slice(0, 60) }));
    return r?.ok ? r : { ok: false, reason: r?.reason || 'not_found' };
  },
  setValue: async (name, text) => {
    const r = await computer.setElementValue(text, 6000, '').catch((e) => ({ ok: false, reason: String(e.message).slice(0, 60) }));
    return r?.ok ? r : { ok: false, reason: r?.reason || 'no_field' };
  },
  select: async (name) => {
    const r = await computer.selectElement(name).catch((e) => ({ ok: false, reason: String(e.message).slice(0, 60) }));
    return r?.ok ? r : { ok: false, reason: r?.reason || 'select_failed' };
  },
  scroll: async (name, direction) => {
    const r = await computer.scrollElement(name || '', direction).catch(() => null);
    return r?.ok ? r : { ok: false };
  },
  activateWindow: async (title) => {
    const r = await computer.activateWindow(title).catch(() => null);
    return r?.ok ? r : { ok: false };
  },
  // Settle detection by UIA SIGNATURE, not by sleeping. A fixed pause is either
  // too short — acting on a mid-transition screen, a real correctness bug — or
  // wasted time. This asks whether the visible state has stopped changing.
  waitForSettle: async ({ timeoutMs = 8000, quietMs = 400 } = {}) => {
    const sig = async () => {
      const [t, tree] = await Promise.all([
        computer.foregroundTitle().catch(() => ''),
        computer.snapshotUIATree(40, 3000).catch(() => []),
      ]);
      return `${t}|${(tree || []).slice(0, 40).map((e) => `${e.role}:${e.name}`).join(',')}`;
    };
    const deadline = Date.now() + timeoutMs;
    let last = null, stableSince = null;
    while (Date.now() < deadline) {
      const s = await sig();
      if (s && s === last) {
        if (stableSince && Date.now() - stableSince >= quietMs) return { settled: true };
        if (!stableSince) stableSince = Date.now();
      } else { last = s; stableSince = null; }
      await new Promise((r) => setTimeout(r, 150));
    }
    return { settled: false };
  },
};

// ── VISION (pixels) ─────────────────────────────────────────────────────────
// Last rung, always. Loaded lazily so a machine with no vision path still boots
// and simply reports one fewer modality.
export const visionAdapter = {
  describe: async (question) => {
    try {
      const { describeScreenFast } = await import('../agent/actionEngine.js');
      return await describeScreenFast(question || 'Describe what is currently on screen.');
    } catch (e) {
      return { ok: false, reason: String(e.message).slice(0, 80) };
    }
  },
};

/**
 * The dependency bundle core/primitives.js expects.
 *
 * Adapters can be individually disabled — a hosted deployment passes no
 * desktop or vision adapter at all, because the only screen it could observe is
 * the server's, and that is a cross-tenant leak rather than a capability.
 */
export function makeDeps({ dom = true, uia = true, vision = true } = {}) {
  return {
    browser: dom ? browserAdapter : null,
    desktop: uia ? desktopAdapter : null,
    vision: vision ? visionAdapter : null,
  };
}
