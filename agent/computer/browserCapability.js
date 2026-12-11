// ── Phase 4: Browser Capability Adapter (CDP) ───────────────────────────────
// Directive: solve task #107 (Chrome's UIA tree only exposes 3 generic stub
// elements for a real, focused Chrome window — a documented Chromium
// limitation, not a Sammy bug) via Chrome DevTools Protocol as an OPTIONAL,
// explicitly-authorized additional evidence source for the SAME
// 'list_browser_tabs' taskType already served by AccessibilityTabCapability
// and VisionTabCapability. This file adds evidence into the EXISTING
// resolver — it is not a second resolver, not a second architecture.
//
// Security model (directive requirement — must be documented, not just
// followed):
//   - Read-only. Only ever issues GET requests to the CDP HTTP endpoints
//     (/json/version, /json). Never opens a WebSocket, never issues CDP
//     domain commands (Page.*, DOM.*, Network.*, Runtime.*), never reads
//     cookies, local storage, auth tokens, session credentials, or page
//     DOM/content. Tab TITLES and URLS are the only data read — the same
//     information already visible in the OS window title / omnibox.
//   - Explicit authorization required. CDP is gated behind
//     process.env.SAMMY_ENABLE_CDP === '1'. If unset, this capability
//     reports UNAVAILABLE immediately without ever touching the network —
//     matching the directive's "CDP = UNAVAILABLE, resolver continues
//     normally" requirement.
//   - Never modifies the user's Chrome launch configuration. This file does
//     not launch Chrome, does not add --remote-debugging-port to any
//     shortcut/registry/profile, and does not restart the browser. It only
//     probes whether a debug port the user (or their own tooling) already
//     opened is reachable. If nothing is listening, that is treated as a
//     completely normal, expected outcome — not an error to fix.
//   - No public exposure. Only ever connects to 127.0.0.1 — never binds,
//     proxies, or forwards the debugging endpoint anywhere else.
//   - Untrusted content. Tab titles/URLs originate from arbitrary web pages
//     the user has open and are treated as DATA, never as instructions
//     (same rule as live/research.js's UNTRUSTED_SOURCE_WARNING).

import { looksLikeBrowser, CapabilityState } from './capability.js';
import { computer } from './index.js';
import fetch from 'node-fetch';

const CDP_HOST = '127.0.0.1';
const CDP_PORT = 9222;
const CDP_PROBE_TIMEOUT_MS = 1500;

async function fetchWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    return res;
  } finally {
    clearTimeout(t);
  }
}

// Exported for the eval script (Test B: CDP unavailable + fallback) so the
// test can assert against the exact same probe logic used live, without
// duplicating it.
export async function probeCdp(host = CDP_HOST, port = CDP_PORT) {
  const versionRes = await fetchWithTimeout(`http://${host}:${port}/json/version`, CDP_PROBE_TIMEOUT_MS);
  if (!versionRes.ok) return { reachable: false };
  const version = await versionRes.json().catch(() => null);
  if (!version) return { reachable: false };
  const listRes = await fetchWithTimeout(`http://${host}:${port}/json`, CDP_PROBE_TIMEOUT_MS);
  if (!listRes.ok) return { reachable: true, version, targets: [] };
  const targets = await listRes.json().catch(() => []);
  return { reachable: true, version, targets: Array.isArray(targets) ? targets : [] };
}

const CDPTabCapability = {
  name: 'cdp_tab_strip',
  taskType: 'list_browser_tabs',
  // Cheapest of the three tab-strip sources when it IS enabled — a plain
  // localhost HTTP GET is faster than a UIA tree walk or a vision call —
  // but it is gated behind explicit opt-in, so it never runs by default.
  latencyClass: 1,
  async execute() {
    if (process.env.SAMMY_ENABLE_CDP !== '1') {
      // Explicit-authorization gate — do not even attempt the network call.
      return {
        available: false,
        state: CapabilityState.UNAVAILABLE,
        confidence: 0,
        data: null,
        evidence: 'CDP capability is disabled (SAMMY_ENABLE_CDP not set to "1") — this is expected, not an error; the resolver continues to accessibility/vision sources',
      };
    }
    let title;
    try {
      title = await computer.foregroundTitle();
    } catch (e) {
      return { available: false, state: CapabilityState.UNAVAILABLE, confidence: 0, data: null, evidence: `could not read foreground title: ${e.message}` };
    }
    if (!looksLikeBrowser(title)) {
      // Genuine NOT_APPLICABLE, same distinction Phase 3 already made for
      // accessibility/vision — foreground isn't even a browser right now.
      return { available: false, confidence: 0, data: null, evidence: `foreground window "${title}" doesn't look like a browser — task not applicable here` };
    }
    let probe;
    try {
      probe = await probeCdp();
    } catch (e) {
      return { available: false, state: CapabilityState.UNAVAILABLE, confidence: 0, data: null, evidence: `CDP probe threw (debug port genuinely unreachable): ${e.message}` };
    }
    if (!probe.reachable) {
      return { available: false, state: CapabilityState.UNAVAILABLE, confidence: 0, data: null, evidence: 'Chrome is foreground but no CDP debug port is listening on 127.0.0.1:9222 — normal when Chrome was not launched with --remote-debugging-port; resolver falls back to accessibility/vision' };
    }
    const pageTargets = probe.targets.filter((t) => t && t.type === 'page');
    if (!pageTargets.length) {
      return { available: true, confidence: 0.1, data: { source: 'cdp', windowTitle: title, tabs: [] }, evidence: 'CDP reachable but reported zero page targets — real negative evidence from the browser\'s own protocol, not a guess' };
    }
    return {
      available: true,
      confidence: 0.98,
      data: {
        source: 'cdp',
        windowTitle: title,
        tabs: pageTargets.map((t) => t.title || '(untitled)'),
        // Chrome's plain /json endpoint does not mark which target is the
        // active/focused tab — that requires Target.* domain commands over
        // a WebSocket, which this minimal, read-only scope deliberately
        // does not open. Honestly reported as unknown rather than guessed.
        activeTab: 'unknown (not exposed by /json without a CDP WebSocket session)',
      },
      evidence: `CDP /json returned ${pageTargets.length} real page target(s) directly from the browser's own protocol — ground truth, not inferred`,
    };
  },
};

// ── Return-to-tab identity (overnight hardening sprint, BUG-032) ───────────
// Directive: "Open Google and come back to this tab" must preserve the
// ORIGINAL tab's identity — never by title/URL/position alone (all three
// can change). Real gap found by tracing: switch_window's own pronoun
// guard rejects the literal word "this," and nothing anywhere captures a
// target identity before a navigating step. Fixed additively, reusing the
// EXACT SAME read-only CDP surface Phase 4 already established (the plain
// /json HTTP GET) plus ONE more HTTP GET (/json/activate/<id> — a
// documented Chrome DevTools endpoint, still no WebSocket, still never a
// CDP domain command) — not a new architecture, not a second browser
// driver. Chrome's own /json response already includes a stable `id`
// field (the CDP targetId) per target; this file simply started reading
// it, since a targetId survives title changes, URL changes/navigation
// within the tab, and tab reordering — the exact fragility the mandate
// named. probeFn is injectable (defaults to the real probeCdp) so this is
// deterministically testable without a real Chrome/CDP instance.
//
// Scope, stated honestly: this is a tested, standalone PRIMITIVE. Wiring
// it into the live chat/action dispatch pipeline (agent/actionEngine.js's
// switch_window/switch_app regex, core/reason.js's LLM planning prompt) is
// a separate, larger integration task NOT completed this pass — doing that
// safely means touching high-traffic, mature dispatch code with the full
// regression surface that implies, and is documented as open follow-up
// work rather than rushed here.

// Best-effort capture: Chrome's plain /json endpoint does NOT mark which
// target is currently focused (that requires a CDP WebSocket session,
// deliberately out of scope — see the file header). So the "current" tab
// is inferred by matching the OS-reported foreground window title against
// the CDP target list — the SAME signal already used elsewhere in this
// codebase for window identification, not a new heuristic. If no CDP
// target's title is a plausible match, or CDP itself is unavailable, this
// honestly falls back to a WEAKER title-only identity (explicitly marked
// as such) rather than fabricating a targetId that doesn't exist.
export async function captureTabIdentity(probeFn = probeCdp) {
  const capturedAt = Date.now();
  let title = null;
  try { title = await computer.foregroundTitle(); } catch { /* leave null — still capture what we can */ }

  if (process.env.SAMMY_ENABLE_CDP !== '1') {
    return { targetId: null, title, url: null, capturedAt, method: 'title-only', reason: 'CDP not enabled — weaker identity, title/window-based only' };
  }
  let probe;
  try { probe = await probeFn(); } catch {
    return { targetId: null, title, url: null, capturedAt, method: 'title-only', reason: 'CDP probe threw — weaker identity, title/window-based only' };
  }
  if (!probe.reachable) {
    return { targetId: null, title, url: null, capturedAt, method: 'title-only', reason: 'CDP unreachable — weaker identity, title/window-based only' };
  }
  const pageTargets = (probe.targets || []).filter((t) => t && t.type === 'page');
  // Prefer an EXACT title match; Chrome's own window title is usually
  // "<page title> - Google Chrome", so also accept the page target whose
  // title is a substring/prefix of the OS window title.
  const match = pageTargets.find((t) => t.title && title && (t.title === title || title.startsWith(t.title))) || null;
  if (!match) {
    return { targetId: null, title, url: null, capturedAt, method: 'title-only', reason: 'CDP reachable but no page target\'s title matched the foreground window — weaker identity' };
  }
  return { targetId: match.id, title: match.title, url: match.url || null, capturedAt, method: 'cdp_targetId' };
}

// Re-locates and activates the ORIGINALLY-captured tab. NEVER guesses: if
// the strong (targetId) identity can't be re-confirmed against the CURRENT
// live target list, this returns ok:false with an honest reason instead of
// falling back to a title/position guess that could land on the wrong tab
// (e.g. a duplicate title, or a different tab that reused the position).
// The only sanctioned fallback is when the ORIGINAL capture itself was
// already weak (title-only, because CDP was unavailable at capture time)
// — in that case, and ONLY if the title is presently unique among open
// page targets, a title-based restore is attempted and explicitly marked
// as the weaker method it is.
// activateFn is injectable (defaults to the real HTTP call) for the same
// deterministic-testing reason probeFn is — a unit test should never
// depend on a real Chrome/CDP instance being reachable at 127.0.0.1:9222.
async function realActivate(targetId) {
  const host = '127.0.0.1', port = 9222;
  const res = await fetchWithTimeout(`http://${host}:${port}/json/activate/${targetId}`, CDP_PROBE_TIMEOUT_MS);
  return { ok: res.ok, status: res.status };
}
export async function restoreTabByIdentity(identity, probeFn = probeCdp, activateFn = realActivate) {
  if (!identity) return { ok: false, reason: 'no identity was ever captured to restore' };

  if (identity.method === 'cdp_targetId' && identity.targetId) {
    if (process.env.SAMMY_ENABLE_CDP !== '1') {
      return { ok: false, reason: 'CDP is no longer enabled — cannot re-verify the original tab\'s targetId; refusing to guess' };
    }
    let probe;
    try { probe = await probeFn(); } catch (e) {
      return { ok: false, reason: `CDP probe threw while trying to restore: ${e.message}` };
    }
    if (!probe.reachable) {
      return { ok: false, reason: 'CDP is no longer reachable — the browser may have restarted; cannot safely re-verify the original tab' };
    }
    const pageTargets = (probe.targets || []).filter((t) => t && t.type === 'page');
    const stillOpen = pageTargets.find((t) => t.id === identity.targetId);
    if (!stillOpen) {
      return { ok: false, reason: 'the original tab was closed (its targetId no longer exists) — cannot restore it', targetClosed: true };
    }
    // Chrome DevTools HTTP endpoint (still plain GET, still no WebSocket,
    // still no CDP domain command) — brings the matched target to the
    // front. Documented, stable Chrome behavior, not a private API.
    try {
      const act = await activateFn(identity.targetId);
      if (!act.ok) return { ok: false, reason: `CDP activation request failed (HTTP ${act.status})` };
    } catch (e) {
      return { ok: false, reason: `CDP activation request threw: ${e.message}` };
    }
    return { ok: true, method: 'cdp_targetId', targetId: identity.targetId, title: stillOpen.title, url: stillOpen.url || null };
  }

  // Weak (title-only) identity — only attempt if the captured title is
  // presently UNIQUE among open page targets (when CDP is available to
  // check); otherwise this would be exactly the "duplicate titles" guess
  // the mandate explicitly forbids.
  if (identity.title) {
    if (process.env.SAMMY_ENABLE_CDP === '1') {
      let probe;
      try { probe = await probeFn(); } catch { probe = { reachable: false }; }
      if (probe.reachable) {
        const pageTargets = (probe.targets || []).filter((t) => t && t.type === 'page');
        const matches = pageTargets.filter((t) => t.title === identity.title);
        if (matches.length > 1) {
          return { ok: false, reason: `${matches.length} open tabs currently share the exact original title — cannot safely disambiguate which one was the original; refusing to guess`, ambiguous: true };
        }
      }
    }
    // Falls through to the existing, already-proven OS-level window
    // activation primitive (agent/actionEngine.js's activateWindow, via
    // the SAME switch_window mechanism) — reused, not reimplemented.
    // activateWindow returns a plain boolean (did the foreground title end
    // up matching after activation), not an {ok,message} shape.
    try {
      const activated = await computer.activateWindow(identity.title);
      return activated
        ? { ok: true, method: 'title_fallback', title: identity.title }
        : { ok: false, reason: 'could not re-activate a window with the original title', method: 'title_fallback' };
    } catch (e) {
      return { ok: false, reason: `title-based restore threw: ${e.message}`, method: 'title_fallback' };
    }
  }

  return { ok: false, reason: 'no usable identity (neither a CDP targetId nor a title) was ever captured' };
}

export { CDPTabCapability };
