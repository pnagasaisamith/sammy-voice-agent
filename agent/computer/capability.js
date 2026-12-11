// 🚫 DEAD CODE (ledger 2026-08-25): resolver/fusion pipeline unwired from production. NOTE: TerminalCommandCapability executes arbitrary shell strings — if this module is ever wired, that capability MUST be gated through policyEngine first. See SAMMY_DEAD_CODE_LEDGER.md.
// ─────────────────────────────────────────────────────────────────────────────
// agent/computer/capability.js — CAPABILITY RESOLVER.
// Phase 1: proved the mechanism (task #107, browser tab enumeration) with two
// competing perception capabilities and confidence-based fallback.
// Phase 2: wrapped the remaining existing primitives (system info, keyboard,
// mouse, window mgmt, app launch, filesystem, clipboard, screen capture, UI
// automation, vision, terminal) as thin, zero-duplication Capabilities.
// Phase 3 (2026-08-14): "make the existing capabilities capable of producing
// and combining evidence intelligently" — evidence normalization, honest
// applicability vs confidence, perception fusion (not naive averaging),
// reliability-weighted scoring, real ambiguity detection, and a real
// separation between ACTION success and independent VERIFICATION. No new
// perception/action mechanism added — this phase is entirely about how
// EXISTING capability results get classified, compared, and combined.
//
// "We are NOT rebuilding Sammy's computer-control architecture... The
// existing actionEngine.js and visionLoop.js are assets, not technical debt
// to be deleted."
// ─────────────────────────────────────────────────────────────────────────────
import { computer } from './index.js';
import { getActionById, runAction, readClipboard } from '../actionEngine.js';
import { readTextFile, editTextFile, createTextFile } from '../textEditingEngine.js';
import { runShellCommand } from '../../core/codingEngine.js';
import { CDPTabCapability } from './browserCapability.js';

// ── Phase 7.1: capability health cache — negative-result TTL. ──────────────
// Real Phase 4 finding: probing an unavailable CDP debug port takes ~1.3s.
// Without this, Sammy pays that cost on EVERY resolveCapability('list_browser_tabs')
// call even when CDP was already proven unavailable seconds ago. Deliberately
// small/simple (directive: "do not over-engineer this") — an in-memory Map,
// TTL-bounded, only ever caches UNAVAILABLE (never NOT_APPLICABLE/INSUFFICIENT_EVIDENCE/
// a real result — those aren't "this provider is broken," they're legitimate
// per-call outcomes that must be re-evaluated every time). A cache HIT skips
// the real execute() call entirely; a cache MISS (or expiry) probes for real
// and re-caches. Any non-UNAVAILABLE result immediately clears a stale entry.
const HEALTH_CACHE_TTL_MS = 30_000;
// Only worth caching an UNAVAILABLE that took real time to determine (e.g.
// CDP's ~1.3s port probe). An instant gate-check UNAVAILABLE (0-few ms)
// costs nothing to redo and MUST be re-evaluated every call — see the
// caching guard at its call site for the concrete staleness bug this avoids.
const HEALTH_CACHE_MIN_LATENCY_MS = 200;
const _healthCache = new Map(); // capabilityName -> { cachedAt }
function getCachedUnavailable(name) {
  const entry = _healthCache.get(name);
  if (!entry) return false;
  if (Date.now() - entry.cachedAt > HEALTH_CACHE_TTL_MS) { _healthCache.delete(name); return false; }
  return true;
}
function recordHealth(name, state) {
  if (state === 'UNAVAILABLE') _healthCache.set(name, { cachedAt: Date.now() });
  else _healthCache.delete(name);
}
// Explicit invalidation hook (directive's "explicit user request to retry",
// and the cheapest honest answer to "environment changed" without building
// real environment-change detection, which would be over-engineering this).
export function invalidateCapabilityHealth(name) {
  if (name) _healthCache.delete(name);
  else _healthCache.clear();
}

/**
 * @typedef {Object} CapabilityResult
 * @property {boolean} available - could this capability even attempt the task right now?
 * @property {boolean} [success] - for ACTION capabilities: did the operation complete without error? undefined for PERCEPTION capabilities (those are classified by confidence instead — see classifyResult).
 * @property {number} confidence - 0..1, a real measured signal, never invented precision.
 * @property {boolean} [ambiguous] - true when MULTIPLE plausible targets were found and picking one would be a guess (see ElementLocateCapability).
 * @property {*} data
 * @property {string} evidence
 */

/**
 * @typedef {Object} Capability
 * @property {string} name
 * @property {string} taskType
 * @property {number} latencyClass - 0=pure local read, 1=local OS action, 2=local UIA tree walk, 3=local shell command, 4=LLM/vision round-trip.
 * @property {(params?: Object, storageKey?: string) => Promise<CapabilityResult>} execute
 */

const MIN_CONFIDENCE_TO_TRUST = 0.5;

// ── Applicability/outcome state (directive §2) — DISTINCT from confidence.
// "The current foreground application is Claude. A tab-strip capability
// should return: not applicable — not: tabs=[], confidence=1.0." ───────────
const CapabilityState = Object.freeze({
  NOT_APPLICABLE: 'NOT_APPLICABLE',                       // the task genuinely doesn't apply here (wrong app/context) — carries no evidence
  UNAVAILABLE: 'UNAVAILABLE',                              // Phase 4: the task WOULD apply, but this specific provider can't be reached/authorized right now (distinct from NOT_APPLICABLE — e.g. Chrome IS foreground, but CDP isn't reachable/opted-in)
  UNSUPPORTED: 'UNSUPPORTED',                              // Phase 4: the provider is reachable, but the specific requested operation isn't implemented by it yet
  // Phase 5: "UIA returned no useful elements" is NOT "the app has no UI" (NOT_APPLICABLE)
  // and NOT "I have a weak guess" (AVAILABLE_BUT_UNCERTAIN) — it's a THIRD thing: this
  // source ran, found genuinely nothing usable, and offers no evidence at all either way.
  // Distinct so the resolver can correctly escalate to a different capability (e.g. vision)
  // rather than either giving up (NOT_APPLICABLE) or trusting a hollow low-confidence read.
  INSUFFICIENT_EVIDENCE: 'INSUFFICIENT_EVIDENCE',
  AVAILABLE_BUT_UNCERTAIN: 'AVAILABLE_BUT_UNCERTAIN',     // applies, but this capability can't confirm it well
  AVAILABLE_WITH_HIGH_CONFIDENCE: 'AVAILABLE_WITH_HIGH_CONFIDENCE',
  AMBIGUOUS: 'AMBIGUOUS',                                  // multiple plausible targets — never silently pick one
  EXECUTION_SUCCEEDED: 'EXECUTION_SUCCEEDED',              // ACTION capabilities: the operation completed
  EXECUTION_FAILED: 'EXECUTION_FAILED',
});

// ── Reliability weights (directive §5) — "a 0.90 confidence vision result
// may be less desirable than a deterministic API result." A capability's
// OWN confidence answers "how sure is this source," reliability answers
// "how much should Sammy trust this KIND of source in general" — deliberate
// design values (documented reasoning, not tuned from real usage data yet,
// per directive §5's own "should eventually be calibrated from testing").
// Deterministic OS/API reads are maximally reliable (no interpretation
// involved); accessibility trees are reliable when populated but known to
// sometimes be stub/incomplete (task #107); vision is capped lowest because
// it's inherently probabilistic even at high self-reported confidence.
const RELIABILITY = {
  system_state: 1.0, filesystem_read: 1.0, filesystem_write: 1.0, clipboard_read: 1.0,
  keyboard_input: 1.0, mouse_input: 1.0, window_management: 1.0, application_launch: 1.0, terminal_command: 1.0,
  accessibility_tab_strip: 0.95, ui_automation: 0.95, element_locate: 0.95, screen_capture: 0.95,
  vision_tab_strip: 0.75, vision_perception: 0.75, vision_element_locate: 0.75,
  // CDP is the browser's own ground-truth protocol data, not an OS-level inference —
  // weighted at parity with deterministic OS reads, the highest tier available.
  cdp_tab_strip: 1.0,
};

// Real, measured heuristic (not a guess): Chromium browsers append their own
// name to the window title ("Home - NetMirror - Google Chrome", proven live
// against the founder's real desktop this session). Used ONLY to decide
// applicability (is this even a browser?), never to decide confidence.
function looksLikeBrowser(title) {
  return /\b(google chrome|microsoft edge|mozilla firefox|brave|opera)\b/i.test(String(title || ''));
}
export { looksLikeBrowser };

// ── Phase 1 capabilities — REVISED for Phase 3: now honestly distinguish
// NOT_APPLICABLE (genuinely not a browser, e.g. the founder's real "Claude"
// foreground window from the Phase 1 live test) from AVAILABLE_BUT_UNCERTAIN
// (IS a browser, accessibility just can't see the tabs — task #107's real
// Chrome-stub-tree finding). Before this fix both cases returned the same
// low-confidence "tabs: []" shape, exactly the false equivalence directive
// §2 calls out as unacceptable. ─────────────────────────────────────────────
const AccessibilityTabCapability = {
  name: 'accessibility_tab_strip',
  taskType: 'list_browser_tabs',
  latencyClass: 2,
  async execute() {
    try {
      const title = await computer.foregroundTitle();
      if (!looksLikeBrowser(title)) {
        return { available: false, confidence: 0, data: null, evidence: `foreground window "${title}" doesn't look like a browser — task not applicable here, not a failed read` };
      }
      const tree = await computer.snapshotUIATree(250, 8000);
      if (!tree) return { available: false, confidence: 0, data: null, evidence: 'browser is foreground but UIA tree unavailable' };
      const tabLike = tree.filter((e) => /\btab\b/i.test(e.role || ''));
      if (tabLike.length > 0) {
        return { available: true, confidence: 0.9, data: { source: 'accessibility', windowTitle: title, tabs: tabLike.map((e) => e.name) }, evidence: `found ${tabLike.length} real tab-role UIA elements` };
      }
      return { available: true, confidence: 0.1, data: { source: 'accessibility', windowTitle: title, tabs: [] }, evidence: `browser confirmed by title, but tree has ${tree.length} elements with none carrying a tab role — likely a stub accessibility tree (known Chromium behavior), not a real absence of tabs` };
    } catch (e) {
      return { available: false, confidence: 0, data: null, evidence: `accessibility read threw: ${e.message}` };
    }
  },
};
const VisionTabCapability = {
  name: 'vision_tab_strip',
  taskType: 'list_browser_tabs',
  latencyClass: 4,
  async execute() {
    try {
      const title = await computer.foregroundTitle();
      const shot = await computer.captureScreenB64WithSize();
      if (!shot?.b64) return { available: false, confidence: 0, data: null, evidence: 'screen capture failed' };
      const prompt = 'Look at the top of this window. Is there a browser tab strip visible (multiple tabs, just below an address bar)? If yes, list every tab title left to right as a JSON array of strings. If this is not a browser or no tab strip is visible, reply with exactly: []';
      const raw = await computer.visionAskRaw(prompt, shot.b64);
      let tabs = [];
      try { const parsed = JSON.parse(String(raw).match(/\[[\s\S]*\]/)?.[0] || '[]'); if (Array.isArray(parsed)) tabs = parsed.filter((t) => typeof t === 'string' && t.trim()); } catch { /* malformed — treated as zero tabs below, never fabricated */ }
      if (!tabs.length) {
        // Vision saw the ACTUAL pixels and still found nothing — unlike
        // accessibility's title-based heuristic, this is real, direct
        // evidence the task doesn't apply (or genuinely has no tabs),
        // not just low confidence.
        return { available: false, confidence: 0, data: { source: 'vision', windowTitle: title, tabs: [] }, evidence: 'vision model examined the actual screenshot and found no visible tab strip — real negative evidence, not a guess' };
      }
      return { available: true, confidence: 0.75, data: { source: 'vision', windowTitle: title, tabs }, evidence: `vision model read ${tabs.length} tab titles directly from the screenshot` };
    } catch (e) {
      return { available: false, confidence: 0, data: null, evidence: `vision call threw: ${e.message}` };
    }
  },
};

// ── Ambiguity capability (Phase 3 §7) — wraps computer.findUIAElementBounds,
// which ALREADY tracks matchCount internally (proven: agent/visionLoop.js's
// own `ambiguous = target.matchCount > 1` check has used this exact signal
// for weeks). This is the real, non-manufactured basis for genuine ambiguity
// detection — not a new mechanism, just finally exposing an existing signal
// through the resolver's formal AMBIGUOUS state instead of leaving it to
// each caller to notice matchCount on its own. ─────────────────────────────
const ElementLocateCapability = {
  name: 'element_locate',
  taskType: 'locate_element',
  latencyClass: 2,
  async execute(params) {
    if (!params?.nameContains) return { available: false, confidence: 0, data: null, evidence: 'an element name is required' };
    try {
      // Phase 8 §2/§19: try the cheap default-depth (6) search first — the
      // common case, unchanged cost. Only if THAT finds nothing do we retry
      // ONCE with a deeper but still-bounded search (Phase 7.2's maxDepth
      // param) BEFORE ever considering vision. This is what "quick UIA ->
      // insufficient -> bounded deeper UIA -> if still insufficient ->
      // vision" means concretely: some real controls (Windows 11 Paint's
      // WinUI ribbon, proven live in Phase 5/6) are simply nested past depth
      // 6, not invisible to UIA at all — a deeper walk finds them with
      // REAL, EXACT bounds, which is strictly better evidence than a vision
      // percentage estimate ever can be. "The cheapest reliable source wins."
      let bounds = await computer.findUIAElementBounds(params.nameContains, params.timeoutMs || 8000);
      let deepAttempted = false;
      if (!bounds) {
        deepAttempted = true;
        bounds = await computer.findUIAElementBounds(params.nameContains, params.timeoutMs || 8000, 16, 8000);
      }
      if (!bounds) {
        // Phase 5 (directive's own explicit distinction): UIA running and
        // finding ZERO matching elements is NOT the same claim as "this
        // element/UI doesn't exist" (NOT_APPLICABLE would silently prevent
        // the resolver from ever trying a vision-based fallback below).
        // It only proves this evidence source came up empty — very common
        // for custom-rendered controls a UIA tree walk simply can't see.
        return { available: false, state: CapabilityState.INSUFFICIENT_EVIDENCE, confidence: 0, data: null, evidence: `UIA tree walk found no element matching "${params.nameContains}" — checked default depth${deepAttempted ? ' AND a bounded deeper retry (depth 16)' : ''} — this means UIA evidence is insufficient, not that the element/UI doesn't exist (e.g. custom-rendered controls are invisible to UIA)` };
      }
      if (bounds.matchCount > 1) {
        return { available: true, confidence: 0.5, ambiguous: true, data: { candidateCount: bounds.matchCount, pickedX: bounds.x, pickedY: bounds.y }, evidence: `${bounds.matchCount} elements match "${params.nameContains}" — genuinely ambiguous, never silently executing on a guess (this is the SAME matchCount signal visionLoop.js has used for weeks, now surfaced through the resolver)` };
      }
      return { available: true, confidence: 0.95, data: { candidateCount: 1, x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, groundingMethod: deepAttempted ? 'uia_deep' : 'uia_shallow' }, evidence: `exactly one element matches "${params.nameContains}" via real UIA BoundingRectangle — unambiguous${deepAttempted ? ' (found via the bounded-deeper retry, depth 16)' : ''}` };
    } catch (e) {
      // A thrown error means the UIA SUBSYSTEM itself failed (not "found
      // nothing") — genuinely UNAVAILABLE, distinct from INSUFFICIENT_EVIDENCE.
      return { available: false, state: CapabilityState.UNAVAILABLE, confidence: 0, data: null, evidence: `UIA subsystem threw: ${e.message}` };
    }
  },
};

// ── Phase 5: Vision-based element location — the SECOND candidate for
// 'locate_element', tried only when ElementLocateCapability (UIA) came back
// NOT_APPLICABLE/UNAVAILABLE/INSUFFICIENT_EVIDENCE/AVAILABLE_BUT_UNCERTAIN
// (the resolver's own latencyClass-ordered escalation, unchanged mechanism —
// this just adds a candidate). Reuses the EXACT same computer.captureScreenB64WithSize
// + computer.visionAskRaw primitives VisionTabCapability already uses — no new
// vision engine, no new model call mechanism. This is what lets Sammy locate
// content UIA structurally cannot see at all (e.g. a raster drawing canvas,
// or any other custom-rendered surface with zero accessibility tree exposure).
const VisionElementLocateCapability = {
  name: 'vision_element_locate',
  taskType: 'locate_element',
  latencyClass: 4,
  async execute(params) {
    if (!params?.nameContains) return { available: false, confidence: 0, data: null, evidence: 'an element/text description is required' };
    try {
      const shot = await computer.captureScreenB64WithSize();
      if (!shot?.b64) return { available: false, state: CapabilityState.UNAVAILABLE, confidence: 0, data: null, evidence: 'screen capture failed' };
      // Phase 6 fix (real live finding against Paint): the target's accessible
      // NAME is often not rendered as literal on-screen text at all — e.g.
      // Paint's "Text" tool is a bold "A" glyph with no visible word "Text"
      // anywhere near it. A prompt that only asks "does this say X" makes
      // vision correctly, honestly report not-found for every icon-only
      // control — not a provider failure, a prompt gap. Ask for the CONTROL
      // whose function/label/tooltip is X, explicitly covering icon-only
      // toolbar buttons using common app conventions, not just literal text.
      // Phase 8 fix (directive §3): a single model-generated coordinate is
      // never guaranteed truth — ask for a REGION (a bounding box) plus a
      // semantic description, not one point. This is what makes local
      // refinement (below) possible: a region has a center to hit-test.
      const prompt = `Look at this screenshot. Find the UI control (button, tool, or label) whose name, tooltip, or function is "${params.nameContains}". It may be rendered as literal visible text, OR as an ICON-ONLY toolbar/ribbon button with no visible text at all (for example, a "Text" tool in a drawing app is commonly shown as just a bold letter "A" icon, not the word "Text"). Use common application/toolbar icon conventions to identify it even without a text label. This may also be inside a custom-rendered area (like a drawing canvas) that has no accessibility information at all — only what is visibly rendered as pixels counts here. Reply with EXACTLY one JSON object and nothing else: {"found": true or false, "xMinPercent": number 0-100, "xMaxPercent": number 0-100, "yMinPercent": number 0-100, "yMaxPercent": number 0-100, "semanticDescription": "short description of what you see there", "confidence": number 0-1}. The four percent fields describe a BOUNDING REGION around the control as a percentage of the full screenshot width/height (0=left/top edge, 100=right/bottom edge) — not a single point; give the region some margin, it will be refined locally afterward. If not found, reply {"found": false, "confidence": 0}.`;
      const raw = await computer.visionAskRaw(prompt, shot.b64);
      let parsed = null;
      try { parsed = JSON.parse(String(raw).match(/\{[\s\S]*\}/)?.[0] || 'null'); } catch { /* malformed reply — treated as not-found below, never fabricated */ }
      if (!parsed || !parsed.found) {
        // Phase 5 (directive's own explicit distinction): vision finding
        // nothing is NOT proof the target doesn't exist — it may mean
        // perception failed or confidence was too low. INSUFFICIENT_EVIDENCE,
        // not a confident negative.
        return { available: false, state: CapabilityState.INSUFFICIENT_EVIDENCE, confidence: 0, data: null, evidence: `vision model examined the actual screenshot and did not confidently locate "${params.nameContains}"` };
      }
      const W = shot.width || 0, H = shot.height || 0;
      const xMin = (Number(parsed.xMinPercent) || 0) / 100 * W;
      const xMax = (Number(parsed.xMaxPercent) || 0) / 100 * W;
      const yMin = (Number(parsed.yMinPercent) || 0) / 100 * H;
      const yMax = (Number(parsed.yMaxPercent) || 0) / 100 * H;
      // Phase 8 consolidation-audit fix (CONFIRMED live, real bug — not
      // theoretical): computer.captureScreenB64WithSize() captures in
      // WinForms/physical pixels, while computer.elementAtPoint and
      // computer.mouseClick operate in the WPF/UIA logical (DPI-scaled)
      // coordinate space. Measured live on this exact machine: screenshot
      // 1920x1200 vs. logical 1536x960 — an exact 1.25x (125% DPI) mismatch,
      // ACTIVE at measurement time. Every vision-grounded coordinate before
      // this fix was computed in screenshot-pixel space and hit-tested/
      // clicked as if it were logical-space — systematically off by
      // whatever the live DPI scale factor is. Measure it fresh every call
      // (scale can differ across monitors and can change if a window moves
      // between them) and convert BEFORE producing any coordinate that will
      // reach elementAtPoint or mouseClick.
      // Second, related fix found by the SAME audit: captureScreenB64WithSize
      // captures starting at System.Windows.Forms.SystemInformation
      // .VirtualScreen's own (X,Y) — which is (0,0) only when no monitor
      // extends left of/above the primary display. In a real multi-monitor
      // arrangement with a display positioned left/above the primary, that
      // origin is NEGATIVE, and a screenshot pixel at (0,0) does NOT
      // correspond to absolute desktop coordinate (0,0). Every mouseClick/
      // elementAtPoint call needs the ABSOLUTE coordinate, not one relative
      // to wherever the screenshot happened to start. logicalScreenSize()
      // already reports this same virtual-screen origin (in the SAME
      // logical/UIA space mouseClick and elementAtPoint use), so it is
      // reused here rather than querying it twice.
      let scaleX = 1, scaleY = 1, originX = 0, originY = 0;
      try {
        // hostScreen, not logicalScreenSize: the latter is in WPF pixels, and calling it switches the host to real pixels,
        // so its scale was 25% off for every click after it (measured 2026-12-07 on a 125% screen).
        const logical = await computer.hostScreen();
        if (logical && logical.width > 0 && logical.height > 0 && W > 0 && H > 0) {
          scaleX = W / logical.width;
          scaleY = H / logical.height;
          originX = logical.x || 0;
          originY = logical.y || 0;
        }
      } catch { /* measurement is best-effort — scale 1:1 / origin 0,0 is the safe fallback, not a crash */ }
      const approxBounds = {
        x: Math.round(Math.min(xMin, xMax) / scaleX + originX),
        y: Math.round(Math.min(yMin, yMax) / scaleY + originY),
        width: Math.max(4, Math.round(Math.abs(xMax - xMin) / scaleX)),
        height: Math.max(4, Math.round(Math.abs(yMax - yMin) / scaleY)),
      };
      const centerX = Math.round(approxBounds.x + approxBounds.width / 2);
      const centerY = Math.round(approxBounds.y + approxBounds.height / 2);
      const confidence = Math.max(0, Math.min(1, Number(parsed.confidence) || 0.6));

      // Phase 8 §4: LOCAL REFINEMENT — given vision's approximate region,
      // ask the REAL OS what control actually sits at its center via UIA
      // hit-testing (computer.elementAtPoint -> AutomationElement.FromPoint).
      // This is existing UIA infrastructure used a new, minimal way — not a
      // new image-processing engine. If the OS reports a small, specific
      // element there, its EXACT BoundingRectangle replaces the percentage
      // estimate; if not (nothing there, or only a huge generic container),
      // the approximate region is kept, honestly marked as unrefined.
      let refinedBounds = null;
      let groundingMethod = 'vision_region';
      try {
        const hit = await computer.elementAtPoint(centerX, centerY);
        if (hit && hit.width > 0 && hit.height > 0 && hit.width <= Math.max(200, approxBounds.width * 3) && hit.height <= Math.max(200, approxBounds.height * 3)) {
          refinedBounds = { x: hit.x, y: hit.y, width: hit.width, height: hit.height };
          groundingMethod = 'vision_region+uia_refine';
        }
      } catch { /* refinement is best-effort — approxBounds alone is still real evidence */ }

      const finalBounds = refinedBounds || approxBounds;
      const finalX = Math.round(finalBounds.x + finalBounds.width / 2);
      const finalY = Math.round(finalBounds.y + finalBounds.height / 2);
      return {
        available: true,
        confidence: refinedBounds ? Math.min(1, confidence + 0.1) : confidence, // a real OS-confirmed refinement is stronger evidence than the raw vision estimate alone
        data: {
          x: finalX, y: finalY,
          approximateBounds: approxBounds, refinedBounds,
          width: finalBounds.width, height: finalBounds.height,
          source: 'vision', matchedText: params.nameContains, semanticDescription: parsed.semanticDescription || '',
          groundingMethod, screenWidth: W, screenHeight: H, dpiScaleX: scaleX, dpiScaleY: scaleY,
        },
        evidence: `vision model located an approximate region for "${params.nameContains}" (this is exactly the case UIA's default/deep name search structurally cannot see) at ~(${parsed.xMinPercent}-${parsed.xMaxPercent}%, ${parsed.yMinPercent}-${parsed.yMaxPercent}%)${refinedBounds ? `, then local UIA hit-testing refined it to exact bounds (${refinedBounds.width}x${refinedBounds.height}) — real OS confirmation, not just a percentage guess` : ', local UIA hit-testing found nothing more specific there — using the vision region as-is'}`,
      };
    } catch (e) {
      return { available: false, state: CapabilityState.UNAVAILABLE, confidence: 0, data: null, evidence: `vision call threw: ${e.message}` };
    }
  },
};

// ── Phase 2's action-wrapper helper — unchanged from Phase 2. ───────────────
async function runExistingAction(actionId, params, storageKey) {
  const action = getActionById(actionId);
  if (!action) return { available: false, success: false, confidence: 0, data: null, evidence: `no registered action with id "${actionId}"` };
  try {
    const result = await runAction(action, params || {}, storageKey || null);
    return {
      available: true,
      success: !!result?.ok,
      confidence: result?.ok ? 1 : 0,
      data: result,
      evidence: result?.ok ? `existing action "${actionId}" completed: ${String(result.message || '').slice(0, 120)}` : `existing action "${actionId}" reported failure: ${String(result?.message || '').slice(0, 120)}`,
    };
  } catch (e) {
    return { available: false, success: false, confidence: 0, data: null, evidence: `existing action "${actionId}" threw: ${e.message}` };
  }
}

const SYSTEM_METRIC_ACTION_IDS = { battery: 'battery', ram: 'ram', cpu: 'cpu', disk: 'disk', network: 'network', gpu: 'gpu', all: 'sysinfo', running_apps: 'running' };
const SystemStateCapability = {
  name: 'system_state', taskType: 'get_system_state', latencyClass: 0,
  async execute(params, storageKey) {
    const metric = params?.metric || 'all';
    const actionId = SYSTEM_METRIC_ACTION_IDS[metric];
    if (!actionId) return { available: false, success: false, confidence: 0, data: null, evidence: `unknown metric "${metric}"` };
    return runExistingAction(actionId, {}, storageKey);
  },
};
const KeyboardCapability = {
  name: 'keyboard_input', taskType: 'keyboard_input', latencyClass: 1,
  async execute(params) {
    try {
      if (params?.text != null) { await computer.typeText(String(params.text)); return { available: true, success: true, confidence: 1, data: { typed: params.text }, evidence: 'existing computer.typeText (Windows SendInput), deterministic' }; }
      if (params?.keys != null) { await computer.sendKeys(String(params.keys)); return { available: true, success: true, confidence: 1, data: { sentKeys: params.keys }, evidence: 'existing computer.sendKeys, deterministic' }; }
      return { available: false, success: false, confidence: 0, data: null, evidence: 'no text or keys param given' };
    } catch (e) { return { available: true, success: false, confidence: 0, data: null, evidence: `keyboard input threw: ${e.message}` }; }
  },
};
const MouseCapability = {
  name: 'mouse_input', taskType: 'mouse_input', latencyClass: 1,
  async execute(params) {
    if (typeof params?.x !== 'number' || typeof params?.y !== 'number') return { available: false, success: false, confidence: 0, data: null, evidence: 'x/y coordinates required' };
    try { await computer.mouseClick(params.x, params.y, !!params.double); return { available: true, success: true, confidence: 1, data: { clicked: { x: params.x, y: params.y } }, evidence: 'existing computer.mouseClick, deterministic' }; }
    catch (e) { return { available: true, success: false, confidence: 0, data: null, evidence: `mouse click threw: ${e.message}` }; }
  },
};
const WINDOW_ACTION_IDS = { minimize: 'win_minimize', maximize: 'win_maximize', close: 'close_window' };
const WindowManagementCapability = {
  name: 'window_management', taskType: 'window_management', latencyClass: 1,
  async execute(params, storageKey) {
    const actionId = WINDOW_ACTION_IDS[params?.op];
    if (!actionId) return { available: false, success: false, confidence: 0, data: null, evidence: `unknown window op "${params?.op}"` };
    return runExistingAction(actionId, {}, storageKey);
  },
};
const ApplicationLaunchCapability = {
  name: 'application_launch', taskType: 'application_launch', latencyClass: 1,
  async execute(params, storageKey) {
    if (!params?.name) return { available: false, success: false, confidence: 0, data: null, evidence: 'app/site name required' };
    return runExistingAction('open_app', { name: params.name }, storageKey);
  },
};
const FilesystemReadCapability = {
  name: 'filesystem_read', taskType: 'filesystem_read', latencyClass: 0,
  async execute(params) {
    if (!params?.path) return { available: false, success: false, confidence: 0, data: null, evidence: 'file path required' };
    const result = readTextFile(params.path);
    return { available: true, success: result.ok, confidence: result.ok ? 1 : 0, data: result, evidence: result.ok ? `existing readTextFile succeeded (${result.content.length} chars)` : `existing readTextFile failed: ${result.message}` };
  },
};
const FilesystemWriteCapability = {
  name: 'filesystem_write', taskType: 'filesystem_write', latencyClass: 0,
  async execute(params) {
    if (!params?.path) return { available: false, success: false, confidence: 0, data: null, evidence: 'file path required' };
    const result = params.create ? createTextFile(params.path, params.content ?? '') : editTextFile(params.path, params.edit || {});
    return { available: true, success: result.ok, confidence: result.ok ? 1 : 0, data: result, evidence: result.ok ? `existing ${params.create ? 'createTextFile' : 'editTextFile'} succeeded` : `existing write failed: ${result.message}` };
  },
};
const ClipboardReadCapability = {
  name: 'clipboard_read', taskType: 'clipboard_read', latencyClass: 0,
  async execute() {
    try { const text = await readClipboard(); return { available: true, success: true, confidence: 1, data: { text }, evidence: text ? `existing readClipboard returned ${text.length} chars` : 'existing readClipboard returned empty' }; }
    catch (e) { return { available: true, success: false, confidence: 0, data: null, evidence: `readClipboard threw: ${e.message}` }; }
  },
};
const ScreenCaptureCapability = {
  name: 'screen_capture', taskType: 'screen_capture', latencyClass: 2,
  async execute() {
    const shot = await computer.captureScreenB64WithSize();
    if (!shot?.b64) return { available: false, success: false, confidence: 0, data: null, evidence: 'existing computer.captureScreenB64WithSize returned null' };
    return { available: true, success: true, confidence: 1, data: shot, evidence: `existing computer.captureScreenB64WithSize returned a real ${shot.width}x${shot.height} capture` };
  },
};

// ── UI automation / vision (generic) — Phase 3 fix: these are PERCEPTION
// capabilities, not ACTION capabilities. Phase 2 mistakenly gave them a
// `success` field, which would have short-circuited classification straight
// to EXECUTION_SUCCEEDED/FAILED and skipped the confidence-based states
// entirely — the exact "false precision" directive §1 warns against. `success`
// is now correctly omitted; classifyResult() below routes these through
// confidence/applicability instead. ─────────────────────────────────────────
const UIAutomationCapability = {
  name: 'ui_automation', taskType: 'ui_automation', latencyClass: 2,
  async execute(params) {
    const tree = await computer.snapshotUIATree(params?.maxElements || 120, params?.timeoutMs || 6000);
    if (!tree) return { available: false, confidence: 0, data: null, evidence: 'existing computer.snapshotUIATree returned null (no foreground window or empty tree)' };
    const confidence = tree.length >= 10 ? 0.9 : tree.length >= 3 ? 0.5 : 0.2;
    return { available: true, confidence, data: { elements: tree }, evidence: `existing computer.snapshotUIATree returned ${tree.length} named elements` };
  },
};
const VisionCapability = {
  name: 'vision_perception', taskType: 'vision_perception', latencyClass: 4,
  async execute(params) {
    if (!params?.prompt) return { available: false, confidence: 0, data: null, evidence: 'a prompt is required' };
    const shot = await computer.captureScreenB64WithSize();
    if (!shot?.b64) return { available: false, confidence: 0, data: null, evidence: 'screen capture failed' };
    try {
      const answer = await computer.visionAskRaw(params.prompt, shot.b64);
      return { available: !!answer, confidence: answer ? 0.7 : 0, data: { answer }, evidence: answer ? 'existing computer.visionAskRaw returned a real answer' : 'existing computer.visionAskRaw returned nothing (model/provider unavailable right now — see known limitations)' };
    } catch (e) { return { available: false, confidence: 0, data: null, evidence: `vision call threw: ${e.message}` }; }
  },
};
const TerminalCommandCapability = {
  name: 'terminal_command', taskType: 'terminal_command', latencyClass: 3,
  async execute(params) {
    if (!params?.command) return { available: false, success: false, confidence: 0, data: null, evidence: 'a command is required' };
    try { const result = await runShellCommand(params.command, params.cwd || process.cwd(), params.timeoutMs); return { available: true, success: result.ok, confidence: result.ok ? 1 : 0, data: result, evidence: `existing runShellCommand exited ${result.exitCode}` }; }
    catch (e) { return { available: true, success: false, confidence: 0, data: null, evidence: `runShellCommand threw: ${e.message}` }; }
  },
};

const REGISTRY = [
  CDPTabCapability, AccessibilityTabCapability, VisionTabCapability, ElementLocateCapability, VisionElementLocateCapability,
  SystemStateCapability, KeyboardCapability, MouseCapability, WindowManagementCapability,
  ApplicationLaunchCapability, FilesystemReadCapability, FilesystemWriteCapability,
  ClipboardReadCapability, ScreenCaptureCapability, UIAutomationCapability,
  VisionCapability, TerminalCommandCapability,
];

// ── Classification (directive §2/§6) — the single place raw CapabilityResult
// shapes become a formal state. ACTION capabilities set `success` explicitly
// (boolean) — that IS the meaningful signal for them, confidence is a mirror.
// PERCEPTION capabilities leave `success` undefined — confidence/available/
// ambiguous are the meaningful signals for them. ────────────────────────────
const EXPLICIT_STATES = new Set([
  CapabilityState.UNAVAILABLE,
  CapabilityState.UNSUPPORTED,
  CapabilityState.INSUFFICIENT_EVIDENCE,
]);
function classifyResult(raw) {
  // Phase 4/5: a capability may declare its own state directly (UNAVAILABLE,
  // UNSUPPORTED, INSUFFICIENT_EVIDENCE) — that is real information the generic
  // available/confidence inference below cannot derive on its own (e.g. it
  // cannot tell "zero UIA elements found" apart from "not a browser").
  if (EXPLICIT_STATES.has(raw.state)) {
    return { ...raw, failureReason: raw.failureReason ?? raw.evidence ?? null };
  }
  if (raw.ambiguous) return { ...raw, state: CapabilityState.AMBIGUOUS, failureReason: null };
  if (typeof raw.success === 'boolean') {
    return raw.success
      ? { ...raw, state: CapabilityState.EXECUTION_SUCCEEDED, failureReason: null }
      : { ...raw, state: CapabilityState.EXECUTION_FAILED, failureReason: raw.evidence };
  }
  if (!raw.available) return { ...raw, state: CapabilityState.NOT_APPLICABLE, failureReason: raw.evidence };
  if (raw.confidence >= MIN_CONFIDENCE_TO_TRUST) return { ...raw, state: CapabilityState.AVAILABLE_WITH_HIGH_CONFIDENCE, failureReason: null };
  return { ...raw, state: CapabilityState.AVAILABLE_BUT_UNCERTAIN, failureReason: null };
}

// ── Scoring (directive §5) — confidence × reliability, never raw confidence
// alone. This is what lets a deterministic 0.85 beat a vision 0.90. ─────────
function scoreResult(capabilityName, result) {
  const reliability = RELIABILITY[capabilityName] ?? 0.7;
  return (result.confidence ?? 0) * reliability;
}

// Task-specific-enough equality for the one real multi-source case this
// phase has (tab lists): same SET of tab titles, order-independent. Falls
// back to JSON equality for anything else fused in the future.
function sameEvidence(a, b) {
  if (Array.isArray(a?.tabs) && Array.isArray(b?.tabs)) {
    const sa = [...a.tabs].sort().join(''), sb = [...b.tabs].sort().join('');
    return sa === sb;
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

// ── Perception fusion (directive §3/§6) — combines evidence from multiple
// APPLICABLE attempts. NEVER a naive average (explicitly forbidden). ────────
//   - Single applicable source: that source's result, unchanged.
//   - Multiple AGREEING sources: independent-evidence combination —
//     confidence_combined = 1 - Π(1 - confidence_i × reliability_i). Each
//     additional agreeing, reliability-weighted source multiplicatively
//     shrinks the residual "this is wrong" probability — two honestly
//     0.8-confident independent sources that agree is genuinely stronger
//     evidence than either alone (0.8×0.8 → 1-0.2² = 0.96), which a flat
//     average (0.8) would never reflect.
//   - DISAGREEING sources: never averaged, never coin-flipped. The higher
//     (confidence × reliability) source wins, but its confidence is CAPPED
//     (disagreement is itself real negative evidence) and the disagreement
//     is disclosed in the evidence string, never hidden.
export function fuseEvidence(attempts) {
  const applicable = attempts.filter((a) =>
    a.state !== CapabilityState.NOT_APPLICABLE &&
    a.state !== CapabilityState.AMBIGUOUS &&
    a.state !== CapabilityState.UNAVAILABLE &&
    a.state !== CapabilityState.UNSUPPORTED &&
    a.state !== CapabilityState.INSUFFICIENT_EVIDENCE
  );
  if (!applicable.length) return { fused: false, state: CapabilityState.NOT_APPLICABLE, confidence: 0, data: null, sources: [], agreement: null, evidence: 'no capability found this task applicable' };
  if (applicable.length === 1) {
    const a = applicable[0];
    return { fused: true, state: a.state, confidence: a.confidence, data: a.data, sources: [a.capability], agreement: null, evidence: a.evidence };
  }
  const agree = applicable.every((a, i) => i === 0 || sameEvidence(applicable[0].data, a.data));
  if (agree) {
    const residual = applicable.reduce((r, a) => r * (1 - (a.confidence ?? 0) * (RELIABILITY[a.capability] ?? 0.7)), 1);
    const combined = Math.min(0.99, 1 - residual);
    return { fused: true, state: CapabilityState.AVAILABLE_WITH_HIGH_CONFIDENCE, confidence: combined, data: applicable[0].data, sources: applicable.map((a) => a.capability), agreement: true, evidence: `${applicable.length} independent sources agree (${applicable.map((a) => a.capability).join(', ')}) — combined via independent-evidence fusion, not averaged` };
  }
  const ranked = [...applicable].sort((a, b) => scoreResult(b.capability, b) - scoreResult(a.capability, a));
  const winner = ranked[0];
  return { fused: true, state: CapabilityState.AVAILABLE_BUT_UNCERTAIN, confidence: Math.min(winner.confidence, 0.6), data: winner.data, sources: applicable.map((a) => a.capability), agreement: false, evidence: `sources DISAGREE (${applicable.map((a) => `${a.capability}: ${a.evidence.slice(0, 60)}`).join(' | ')}) — preferred "${winner.capability}" by reliability-weighted score (${scoreResult(winner.capability, winner).toFixed(2)}), confidence capped because of the disagreement itself` };
}

// The resolver — ordered by latencyClass (cheapest first). Stops the instant
// a HIGH-CONFIDENCE result lands (latency discipline unchanged from Phase
// 1/2 — never pays for vision when accessibility was already confident).
// AMBIGUOUS short-circuits immediately regardless of what else might be
// tried — never silently proceeds past a genuine multi-candidate situation.
// When a capability is UNCERTAIN (not not-applicable), the resolver tries
// the next one AND fuses their combined evidence, rather than either
// stopping too early or blindly trusting whichever ran last.
export async function resolveCapability(taskType, params = {}, storageKey = null) {
  const candidates = REGISTRY.filter((c) => c.taskType === taskType).sort((a, b) => a.latencyClass - b.latencyClass);
  if (!candidates.length) return { ok: false, reason: 'no_capability_registered', taskType, attempts: [], totalLatencyMs: 0 };
  const attempts = [];
  const resolverStart = Date.now();
  for (const capability of candidates) {
    if (getCachedUnavailable(capability.name)) {
      // Phase 7.1 cache HIT — skip the real (possibly slow) probe entirely.
      attempts.push({ capability: capability.name, latencyMs: 0, available: false, state: CapabilityState.UNAVAILABLE, confidence: 0, data: null, cacheHit: true, evidence: `skipped — cached UNAVAILABLE within the last ${HEALTH_CACHE_TTL_MS}ms`, failureReason: `skipped — cached UNAVAILABLE within the last ${HEALTH_CACHE_TTL_MS}ms` });
      continue;
    }
    const t0 = Date.now();
    const raw = await capability.execute(params, storageKey);
    const latencyMs = Date.now() - t0;
    const classified = classifyResult(raw);
    // Only cache UNAVAILABLE when it was actually expensive to determine
    // (a real network/IO probe, e.g. CDP's ~1.3s port check). An INSTANT
    // UNAVAILABLE (e.g. an explicit-authorization gate like SAMMY_ENABLE_CDP
    // being unset) costs nothing to re-check every time, and caching it
    // risks exactly the staleness bug this cache exists to avoid — the gate
    // can flip (env/config change) with no signal to invalidate on, so an
    // instant check should just always run fresh.
    if (latencyMs >= HEALTH_CACHE_MIN_LATENCY_MS) recordHealth(capability.name, classified.state);
    attempts.push({ capability: capability.name, latencyMs, ...classified });

    if (classified.state === CapabilityState.AMBIGUOUS) {
      return { ok: false, state: CapabilityState.AMBIGUOUS, reason: 'ambiguous_target', taskType, attempts, totalLatencyMs: Date.now() - resolverStart };
    }
    if (classified.state === CapabilityState.EXECUTION_SUCCEEDED || classified.state === CapabilityState.AVAILABLE_WITH_HIGH_CONFIDENCE) {
      const fused = fuseEvidence([{ ...classified, capability: capability.name }]);
      return { ok: true, winner: capability.name, state: fused.state, confidence: fused.confidence, data: fused.data, sources: fused.sources, agreement: fused.agreement, evidence: fused.evidence, attempts, totalLatencyMs: Date.now() - resolverStart };
    }
    if (classified.state === CapabilityState.EXECUTION_FAILED) {
      // A deterministic action FAILED outright — no perception ladder to
      // fall through (there's only one real implementation of "type text"),
      // but keep trying any OTHER registered candidate for this taskType in
      // case one exists, same loop, no special-casing needed.
      continue;
    }
    // AVAILABLE_BUT_UNCERTAIN, NOT_APPLICABLE, UNAVAILABLE, UNSUPPORTED, or
    // INSUFFICIENT_EVIDENCE — keep going (Phase 5: this is exactly how a
    // UIA-insufficient result escalates to the next, e.g. vision, candidate);
    // all five are excluded from fusion below (they carry no real evidence).
  }
  const applicableAttempts = attempts.filter((a) =>
    a.state !== CapabilityState.NOT_APPLICABLE &&
    a.state !== CapabilityState.EXECUTION_FAILED &&
    a.state !== CapabilityState.UNAVAILABLE &&
    a.state !== CapabilityState.UNSUPPORTED &&
    a.state !== CapabilityState.INSUFFICIENT_EVIDENCE
  );
  if (!applicableAttempts.length) {
    return { ok: false, reason: 'not_applicable_or_failed', taskType, attempts, totalLatencyMs: Date.now() - resolverStart };
  }
  const fused = fuseEvidence(applicableAttempts.map((a) => ({ ...a, capability: a.capability })));
  return { ok: false, reason: 'no_confident_result', taskType, fused, attempts, totalLatencyMs: Date.now() - resolverStart };
}

// ── Verification (directive §8/§9) — PERCEPTION ("what is the target"),
// ACTION ("perform it"), and VERIFICATION ("did the intended state change
// actually happen") are three genuinely separate questions. An action that
// completed without throwing is EXECUTION_SUCCEEDED — that is NOT the same
// claim as VERIFICATION_PROVEN. This function makes that gap explicit
// instead of silently treating "didn't throw" as "definitely worked."
// Vocabulary matches directive §11 exactly: PROVEN / NOT_PROVEN /
// UNAVAILABLE / FAILED / UNRESOLVED — an unavailable/rate-limited
// verification method is UNRESOLVED, never silently reported as either a
// pass or a fail (directive §9's own explicit instruction re: today's real
// Notepad/vision-rate-limit finding from Phase 2).
export const VerificationOutcome = Object.freeze({
  PROVEN: 'PROVEN', NOT_PROVEN: 'NOT_PROVEN', UNAVAILABLE: 'UNAVAILABLE', FAILED: 'FAILED', UNRESOLVED: 'UNRESOLVED',
});
export function verifyAction(actionResult, verificationAttempt) {
  if (!actionResult || actionResult.state !== CapabilityState.EXECUTION_SUCCEEDED) {
    return { outcome: VerificationOutcome.FAILED, reason: 'the action itself did not succeed — nothing to verify' };
  }
  if (!verificationAttempt) {
    return { outcome: VerificationOutcome.UNAVAILABLE, reason: 'no verification capability was attempted for this action' };
  }
  // The verification PERCEPTION call itself failed/was rate-limited/threw —
  // this is UNRESOLVED, never FAILED. The action may well have worked; the
  // TOOL used to check it just couldn't answer right now (real, documented
  // case: Phase 2's Notepad test — typeText succeeded, both the UIA-Name
  // read and a rate-limited vision model could not confirm it either way).
  if (verificationAttempt.state === CapabilityState.NOT_APPLICABLE || !verificationAttempt.available) {
    return { outcome: VerificationOutcome.UNRESOLVED, reason: `verification method unavailable: ${verificationAttempt.evidence}` };
  }
  if (verificationAttempt.matchesExpectation === true) return { outcome: VerificationOutcome.PROVEN, reason: verificationAttempt.evidence };
  if (verificationAttempt.matchesExpectation === false) return { outcome: VerificationOutcome.NOT_PROVEN, reason: verificationAttempt.evidence };
  // Verification ran and returned SOMETHING, but nothing compared it against
  // an explicit expectation (matchesExpectation was never set by the
  // caller) — that is a genuinely unresolved question, not a pass.
  return { outcome: VerificationOutcome.UNRESOLVED, reason: 'verification capability ran but no expectation was checked against its result' };
}

// ── Execution policy (directive §5 example: "0.95+ → execute low-risk;
// 0.70-0.95 → gather another signal / verify strongly; <0.70 → don't
// blindly execute" — explicitly a STARTING policy, "exact thresholds should
// eventually be calibrated from testing rather than hard-coded forever,"
// not something this phase claims to have tuned against real usage data).
// Risk-aware: the same score clears a lower bar for a read-only/low-risk
// action than for a high-risk one — a fixed score alone was never the right
// gate on its own (directive §5's whole point).
export function decideExecution(score, riskLevel = 'low') {
  const bar = riskLevel === 'high' ? 0.95 : riskLevel === 'medium' ? 0.85 : 0.7;
  if (score >= bar) return { decision: 'execute', reason: `score ${score.toFixed(2)} clears the ${riskLevel}-risk bar (${bar})` };
  if (score >= bar - 0.2) return { decision: 'gather_more_evidence', reason: `score ${score.toFixed(2)} is below the ${riskLevel}-risk bar (${bar}) but not hopeless — worth a second signal before deciding` };
  return { decision: 'refuse', reason: `score ${score.toFixed(2)} is too low to act on for a ${riskLevel}-risk action` };
}

// ═══════════════════════════════════════════════════════════════════════════
// Phase 8: PERCEIVE -> GROUND -> VALIDATE -> ACT -> OBSERVE -> VERIFY.
// Orchestration glue over what Phases 1-7 already proved (the resolver, the
// risk policy, verifyAction/VerificationOutcome) plus the stale-target/race-
// condition protection a real Phase 6 finding showed was missing: a vision
// round trip can take 5-50s, and on an ACTIVELY-USED desktop the foreground
// can genuinely change in that window — a target grounded before the round
// trip is not safe to click after it without re-checking. No new engine: the
// click itself is still computer.mouseClick (agent/actionEngine.js).
// ═══════════════════════════════════════════════════════════════════════════

// Freshness is task-dependent (directive §8) — a static ribbon/menu stays
// valid far longer than, say, a live video frame or a drag operation would.
// One conservative default, override via opts.freshnessTtlMs per call site;
// deliberately not a universal hardcoded constant used blindly everywhere.
const DEFAULT_FRESHNESS_TTL_MS = 8000;

// PERCEIVE + GROUND: resolves a target through the EXISTING resolver (which
// already does quick-UIA -> bounded-deeper-UIA -> vision-region+local-
// refinement, per Phases 5-8) and packages it as a TargetIdentity carrying
// enough information to judge later whether it's still the same target —
// never just bare {x, y}.
export async function groundTarget(nameContains, storageKey = null) {
  const result = await resolveCapability('locate_element', { nameContains }, storageKey);
  if (!result.ok || typeof result.data?.x !== 'number') {
    return { ok: false, reason: result.reason || result.state || 'grounding_failed', resolverResult: result };
  }
  const windowTitle = await computer.foregroundTitle().catch(() => '');
  // Consolidation-audit addition: capture the foreground WINDOW's own
  // bounds at grounding time too — this is what lets validateTarget detect
  // "the window moved/resized" directly (directive §9), rather than only
  // inferring it indirectly through a coordinate re-check that happens to
  // notice something changed. Best-effort: a null here just means window-
  // movement detection is skipped for this target, never a crash.
  const windowBounds = await computer.foregroundWindowBounds().catch(() => null);
  const width = result.data.width || result.data.refinedBounds?.width || 0;
  const height = result.data.height || result.data.refinedBounds?.height || 0;
  return {
    ok: true,
    targetIdentity: {
      application: windowTitle,
      windowTitle,
      windowBounds,
      semanticName: nameContains,
      approximateBounds: result.data.approximateBounds || null,
      refinedBounds: { x: Math.round(result.data.x - width / 2), y: Math.round(result.data.y - height / 2), width, height },
      centerX: result.data.x,
      centerY: result.data.y,
      groundingMethod: result.data.groundingMethod || result.winner,
      confidence: result.confidence,
      evidence: result.evidence,
      observedAt: Date.now(),
    },
    resolverResult: result,
  };
}

// VALIDATE: foreground + freshness + a race-condition re-check performed as
// close to the actual action as technically possible (directive §7). The
// re-check METHOD depends on how the target was grounded — a UIA-sourced
// target re-runs the SAME cheap name search (proven live to be the
// consistent, reliable signal; UIA hit-testing at a point can legitimately
// disagree with a name-based search for a perfectly stable target — a real
// WinUI quirk found and documented this phase, not a staleness signal) — a
// vision-sourced target re-hit-tests at its own center instead (no second
// vision call, existing UIA infra, real OS confirmation).
export async function validateTarget(targetIdentity, opts = {}) {
  const ttlMs = opts.freshnessTtlMs ?? DEFAULT_FRESHNESS_TTL_MS;
  const checks = {};
  const fgNow = await computer.foregroundTitle().catch(() => '');
  const hint = String(targetIdentity.windowTitle || '').toLowerCase();
  checks.foregroundNow = fgNow;
  checks.foregroundValidated = !!hint && (fgNow.toLowerCase() === hint || fgNow.toLowerCase().includes(hint.split(' - ')[0]) || hint.includes(fgNow.toLowerCase()));

  // Consolidation-audit addition (directive §9, "target movement"): compare
  // the foreground window's bounds NOW against what groundTarget captured.
  // A moved OR resized window invalidates coordinates grounded against its
  // old position/size, even if the window title (foregroundValidated above)
  // and the target's own re-check both otherwise look fine — this is a
  // direct, explicit signal rather than relying only on inference from a
  // coordinate mismatch. Best-effort: if either bounds reading is
  // unavailable, this check is skipped (does not itself invalidate the
  // target) rather than blocking on a primitive that simply couldn't run.
  checks.windowBoundsNow = null;
  checks.windowMoved = false;
  checks.windowResized = false;
  if (checks.foregroundValidated && targetIdentity.windowBounds) {
    const wbNow = await computer.foregroundWindowBounds().catch(() => null);
    checks.windowBoundsNow = wbNow;
    if (wbNow) {
      const wbThen = targetIdentity.windowBounds;
      const MOVE_TOLERANCE_PX = 3; // sub-pixel jitter from repeated GetWindowRect calls, not a real move
      checks.windowMoved = Math.abs(wbNow.x - wbThen.x) > MOVE_TOLERANCE_PX || Math.abs(wbNow.y - wbThen.y) > MOVE_TOLERANCE_PX;
      checks.windowResized = Math.abs(wbNow.width - wbThen.width) > MOVE_TOLERANCE_PX || Math.abs(wbNow.height - wbThen.height) > MOVE_TOLERANCE_PX;
    }
  }
  checks.windowStable = !checks.windowMoved && !checks.windowResized;

  const age = Date.now() - targetIdentity.observedAt;
  checks.targetAge = age;
  checks.targetFreshnessValidated = age <= ttlMs;

  let raceValid = false;
  let raceRecheck = null;
  if (checks.foregroundValidated && checks.targetFreshnessValidated) {
    if (String(targetIdentity.groundingMethod || '').startsWith('uia')) {
      const maxDepth = targetIdentity.groundingMethod === 'uia_deep' ? 16 : 6;
      raceRecheck = await computer.findUIAElementBounds(targetIdentity.semanticName, 4000, maxDepth, 8000).catch(() => null);
      // BUG FIX (Phase 8 audit): findUIAElementBounds returns CENTER
      // coordinates (agent/actionEngine.js rounds to x+w/2, y+h/2), but
      // targetIdentity.refinedBounds stores the TOP-LEFT corner (see
      // groundTarget above). Comparing raceRecheck.x/y against
      // refinedBounds.x/y was comparing center vs. corner — a systematic
      // ~half-width/half-height offset (e.g. 20px for a 40x40 button) that
      // would fail this check almost every time even when the target never
      // moved. Compare against the ALSO-center-based centerX/centerY instead.
      raceValid = !!raceRecheck && raceRecheck.matchCount === 1 &&
        Math.abs(raceRecheck.x - targetIdentity.centerX) < 10 &&
        Math.abs(raceRecheck.y - targetIdentity.centerY) < 10;
    } else {
      raceRecheck = await computer.elementAtPoint(targetIdentity.centerX, targetIdentity.centerY).catch(() => null);
      // No precise refined size to compare against (approximate-vision-only
      // grounding) — accept on foreground+freshness alone rather than
      // reject on an unrelated hit-test mismatch; otherwise require the
      // hit-tested element's size to be in the same ballpark as refinement.
      raceValid = !targetIdentity.refinedBounds?.width
        ? true
        : (!!raceRecheck && raceRecheck.width > 0 && Math.abs(raceRecheck.width - targetIdentity.refinedBounds.width) < Math.max(20, targetIdentity.refinedBounds.width));
    }
  }
  checks.raceRecheck = raceRecheck;
  checks.raceRevalidated = raceValid;
  checks.valid = checks.foregroundValidated && checks.targetFreshnessValidated && checks.windowStable && raceValid;
  return checks;
}

// The full pipeline. `verify` is an OPTIONAL caller-supplied async function
// returning a raw verification attempt (same shape verifyAction already
// expects — {available, state, matchesExpectation, evidence}); deliberately
// NOT hardcoded to any one application's status text here, since that
// belongs to the caller who knows what "success" looks like for their task —
// capability.js stays generic, matching "reuse existing verification
// infrastructure" rather than inventing an app-specific one.
// Systematic defect audit (BUG-003): this orchestration function had no
// in-flight dedup lock keyed by target+action — two concurrent calls
// (a duplicate user message, or a retry firing while the first attempt is
// still mid-flight) could BOTH ground, BOTH validate (nothing has visibly
// changed yet at that point), and BOTH click, violating "ONE ACTION
// ATTEMPT → ONE EXECUTION unless an explicit safe retry." A second call
// with the SAME (storageKey, nameContains, riskLevel) while the first is
// still running now joins the SAME in-flight promise instead of starting a
// second real execution — both callers get the identical result, and only
// one click is ever issued. A call with a DIFFERENT key (different target,
// different risk level, or once the prior call has actually finished) is
// never wrongly deduped.
const _inFlightGroundedActions = new Map(); // key -> Promise<result>
function _groundedActionKey(nameContains, { riskLevel = 'low', storageKey = null } = {}) {
  return `${storageKey || 'local'}|${String(nameContains)}|${riskLevel}`;
}
export function executeGroundedAction(nameContains, opts = {}) {
  const key = _groundedActionKey(nameContains, opts);
  const inFlight = _inFlightGroundedActions.get(key);
  if (inFlight) return inFlight;
  const p = executeGroundedActionInner(nameContains, opts).finally(() => {
    _inFlightGroundedActions.delete(key);
  });
  _inFlightGroundedActions.set(key, p);
  return p;
}
// Overnight hardening sprint, Workstream 4 (cancellation) — BUG-031: unlike
// runGoalGraph (BUG-001, fixed earlier), this Phase 8 orchestration function
// had NO cancellation support at all. A goal-graph mission only checks
// isCancelled BETWEEN goals — if a single goal's own capability call routes
// through this function (which can legitimately run for many seconds: a
// vision escalation ladder alone is budgeted up to 35s), a cancellation
// arriving mid-call had no effect until that whole call finally returned.
// isCancelled is checked at each natural phase boundary (the same
// check-between-steps pattern BUG-001 used, not a mid-call preemption —
// preempting an in-flight groundTarget/vision/UIA call itself would mean
// threading cancellation deep into agent/visionLoop.js and agent/
// actionEngine.js's ps() chain, a much larger, riskier change to mature
// files left as a documented, deeper remaining gap rather than rushed here).
// Defaults to () => false — byte-identical for every existing caller that
// doesn't pass it.
async function executeGroundedActionInner(nameContains, { riskLevel = 'low', storageKey = null, verify, freshnessTtlMs, isCancelled = () => false } = {}) {
  const telemetry = {};
  const t0 = Date.now();

  if (isCancelled()) {
    return { state: 'ABORTED', result: 'CANCELLED', reason: 'cancelled before any work began', telemetry };
  }

  const tGround0 = Date.now();
  const ground = await groundTarget(nameContains, storageKey);
  telemetry.groundingLatencyMs = Date.now() - tGround0;
  if (!ground.ok) {
    return { state: CapabilityState.INSUFFICIENT_EVIDENCE, result: 'FAILED_TO_GROUND', reason: ground.reason, telemetry };
  }
  const { targetIdentity } = ground;
  telemetry.targetObservedAt = targetIdentity.observedAt;
  telemetry.groundingMethod = targetIdentity.groundingMethod;
  telemetry.groundingConfidence = targetIdentity.confidence;

  if (isCancelled()) {
    telemetry.totalLatencyMs = Date.now() - t0;
    return { state: 'ABORTED', result: 'CANCELLED', reason: 'cancelled after grounding, before validation', targetIdentity, telemetry };
  }

  const tValidate0 = Date.now();
  const validation = await validateTarget(targetIdentity, { freshnessTtlMs });
  telemetry.validationLatencyMs = Date.now() - tValidate0;
  telemetry.targetAge = validation.targetAge;
  telemetry.foregroundValidated = validation.foregroundValidated;
  telemetry.targetFreshnessValidated = validation.targetFreshnessValidated;
  telemetry.windowStable = validation.windowStable;
  telemetry.raceRevalidated = validation.raceRevalidated;

  if (!validation.valid) {
    telemetry.totalLatencyMs = Date.now() - t0;
    const reason = !validation.foregroundValidated ? 'foreground changed since grounding'
      : !validation.targetFreshnessValidated ? `target observation too old (${validation.targetAge}ms)`
      : validation.windowMoved ? 'target window moved since grounding'
      : validation.windowResized ? 'target window resized since grounding'
      : 'race re-check found the target inconsistent with its grounded state';
    return { state: 'ABORTED', result: 'STALE_TARGET', reason, targetIdentity, validation, telemetry };
  }

  // Risk-aware policy (Phase 3, unchanged) — vision/UIA confidence never
  // overrides this; a high-risk action still needs a much stronger score.
  const sourceCapability = String(targetIdentity.groundingMethod || '').startsWith('uia') ? 'element_locate' : 'vision_element_locate';
  const score = scoreResult(sourceCapability, { confidence: targetIdentity.confidence });
  const policy = decideExecution(score, riskLevel);
  telemetry.riskDecision = policy.decision;
  if (policy.decision !== 'execute') {
    telemetry.totalLatencyMs = Date.now() - t0;
    return { state: policy.decision === 'refuse' ? 'FAILED' : 'UNRESOLVED', result: policy.decision.toUpperCase(), reason: policy.reason, targetIdentity, telemetry };
  }

  // Last, most critical checkpoint: a target has been grounded, validated,
  // and cleared risk policy — but the physical click has NOT happened yet.
  // This is exactly the "cancel after action but before verification" /
  // "cancel during UIA/vision" scenario's most important half: the target
  // is NEVER clicked once cancellation has arrived, no matter how far
  // through the pipeline the call already got.
  if (isCancelled()) {
    telemetry.totalLatencyMs = Date.now() - t0;
    return { state: 'ABORTED', result: 'CANCELLED', reason: 'cancelled after validation, before acting — target was never clicked', targetIdentity, validation, telemetry };
  }

  // ACT — the existing mouse primitive, nothing new.
  const tAction0 = Date.now();
  await computer.mouseClick(targetIdentity.centerX, targetIdentity.centerY, false);
  telemetry.actionLatencyMs = Date.now() - tAction0;
  await new Promise((r) => setTimeout(r, 400));

  // The action already happened — cancellation can't undo a real mouse
  // click. But it CAN stop here rather than doing MORE work than needed:
  // skip the verify() call itself (which may drive further UIA/vision
  // reads) and report an honest, distinct state so this is never confused
  // with a normal, fully-verified completion.
  if (isCancelled()) {
    telemetry.totalLatencyMs = Date.now() - t0;
    return { state: 'ABORTED', result: 'CANCELLED_AFTER_ACTION', reason: 'the click already executed before cancellation arrived — verification was skipped; real-world state may have changed', targetIdentity, telemetry };
  }

  // OBSERVE + VERIFY.
  let verificationResult = { outcome: VerificationOutcome.UNAVAILABLE, reason: 'no verify function provided' };
  if (typeof verify === 'function') {
    const tVerify0 = Date.now();
    try {
      const verifyAttempt = await verify();
      verificationResult = verifyAction({ state: CapabilityState.EXECUTION_SUCCEEDED, evidence: 'mouse click completed without error' }, verifyAttempt);
    } catch (e) {
      verificationResult = { outcome: VerificationOutcome.UNRESOLVED, reason: `verify function threw: ${e.message}` };
    }
    telemetry.verificationLatencyMs = Date.now() - tVerify0;
  }
  telemetry.verificationResult = verificationResult.outcome;
  telemetry.totalLatencyMs = Date.now() - t0;

  return { state: verificationResult.outcome, result: verificationResult.outcome, targetIdentity, verificationResult, telemetry };
}

export { MIN_CONFIDENCE_TO_TRUST, CapabilityState, RELIABILITY, scoreResult, classifyResult };
