// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/browserDetect.js — WHICH BROWSERS ACTUALLY EXIST ON THIS MACHINE.
//
// ── THE BUG THIS FIXES ───────────────────────────────────────────────────────
//
// browser.js's original CHROME_CANDIDATES hardcoded four Chrome/Edge paths.
// On the founder's own machine that meant Sammy could NEVER find JioSphere or
// Comet — even though live process inspection showed 19 JioSphere and 20 Comet
// processes running, i.e. those are his ACTUAL daily-driver browsers, not
// Chrome. "It only works in Chrome for me" was not a fluke; the detection list
// was simply missing the two browsers he uses.
//
// ── WHAT WAS VERIFIED LIVE, NOT ASSUMED (2026-08-27) ─────────────────────────
//
// Launched each with a fresh, isolated profile and --remote-debugging-port,
// then asked its /json/version endpoint directly:
//
//   JioSphere  CDP OK — Chrome/125.0.6422.141  (Chromium-based; chrome_proxy.exe
//                                                present confirms it)
//   Comet      CDP OK — Chrome/151.0.7922.249  (Chromium-based; same tell)
//   Chrome     CDP OK — the baseline
//   Edge       CDP OK — Chromium-based, ships with Windows
//   Firefox    CDP FAILED — HTTP 404 on /json/version. Firefox 154's
//              --remote-debugging-port does not expose the same protocol
//              surface. It is DETECTED (so a user sees it listed) and marked
//              NOT CONTROLLABLE — never silently dropped, never claimed to
//              work. A different automation protocol (WebDriver BiDi) would be
//              a separate, real implementation effort, not a flag change.
//
// ── UNIVERSAL, NOT HARDCODED ─────────────────────────────────────────────────
//
// Every entry below is a REAL install-path probe, and the list is intentionally
// easy to extend — a new Chromium-based browser is one entry with its known
// install locations, because "Chromium-based" is what actually determines CDP
// support, not the brand name. Per-user priority (which one Sammy reaches for
// first) is a separate, saved preference — see setBrowserPriority() — because
// directive: "what if user 1 has Chrome+JioSphere and user 2 doesn't have
// Chrome" is exactly right, and the fix is detection + a preference order, not
// a single hardcoded winner.
// ─────────────────────────────────────────────────────────────────────────────

import fs from 'fs';
import path from 'path';
import os from 'os';
import { getUserStore, setUserStore } from '../../memory/uiStore.js';

const HOME = os.homedir();
const PF = process.env['ProgramFiles'] || 'C:\\Program Files';
const PF86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
const LOCALAPPDATA = process.env['LOCALAPPDATA'] || path.join(HOME, 'AppData\\Local');

// id -> { label, chromium (CDP-controllable), paths[] }
// Order here is the DEFAULT priority before any user preference is saved —
// chosen for reliability (Chrome/Edge are the most CDP-tested), not speed,
// since we have no live latency measurement across a user's specific installs.
export const BROWSER_CATALOG = [
  { id: 'chrome', label: 'Google Chrome', chromium: true, paths: [
    path.join(PF, 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(PF86, 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe'),
  ] },
  { id: 'edge', label: 'Microsoft Edge', chromium: true, paths: [
    path.join(PF86, 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(PF, 'Microsoft\\Edge\\Application\\msedge.exe'),
  ] },
  { id: 'jiosphere', label: 'JioSphere', chromium: true, paths: [
    path.join(LOCALAPPDATA, 'JIO\\JioSphere\\Application\\JioSphere.exe'),
  ] },
  { id: 'comet', label: 'Comet', chromium: true, paths: [
    path.join(PF, 'Perplexity\\Comet\\Application\\comet.exe'),
    path.join(LOCALAPPDATA, 'Perplexity\\Comet\\Application\\comet.exe'),
  ] },
  { id: 'brave', label: 'Brave', chromium: true, paths: [
    path.join(PF, 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'),
    path.join(LOCALAPPDATA, 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'),
  ] },
  { id: 'vivaldi', label: 'Vivaldi', chromium: true, paths: [
    path.join(PF, 'Vivaldi\\Application\\vivaldi.exe'),
    path.join(LOCALAPPDATA, 'Vivaldi\\Application\\vivaldi.exe'),
  ] },
  { id: 'opera', label: 'Opera', chromium: true, paths: [
    path.join(LOCALAPPDATA, 'Programs\\Opera\\opera.exe'),
    path.join(LOCALAPPDATA, 'Programs\\Opera\\launcher.exe'),
  ] },
  { id: 'firefox', label: 'Firefox', chromium: false, paths: [
    path.join(PF, 'Mozilla Firefox\\firefox.exe'),
    path.join(PF86, 'Mozilla Firefox\\firefox.exe'),
  ] },
];

/** Every installed browser on THIS machine, right now — a real fs check, not a guess. */
export function detectInstalled() {
  const found = [];
  for (const b of BROWSER_CATALOG) {
    const exe = b.paths.find((p) => { try { return fs.existsSync(p); } catch { return false; } });
    if (exe) {
      found.push({
        id: b.id, label: b.label, exe, chromium: b.chromium,
        // Honest, up front: a non-Chromium browser is listed so the user can
        // SEE Sammy noticed it, but it is not offered as a control target —
        // directive §0 forbids claiming a capability that was not verified.
        controllable: b.chromium,
        note: b.chromium ? null : 'installed, but Sammy cannot yet control this browser (different automation protocol)',
      });
    }
  }
  return found;
}

const STORE_KEY = 'v3-browser-priority';

/** The user's saved order, filtered to browsers actually installed right now. */
export async function getBrowserPriority(storageKey) {
  const installed = detectInstalled().filter((b) => b.controllable);
  const saved = storageKey ? await getUserStore(storageKey, STORE_KEY).catch(() => null) : null;
  const order = Array.isArray(saved?.order) ? saved.order : [];

  const byId = new Map(installed.map((b) => [b.id, b]));
  const ordered = order.map((id) => byId.get(id)).filter(Boolean);
  for (const b of installed) if (!order.includes(b.id)) ordered.push(b);
  return ordered;
}

export async function setBrowserPriority(storageKey, orderedIds) {
  const ids = (Array.isArray(orderedIds) ? orderedIds : []).filter((id) => BROWSER_CATALOG.some((b) => b.id === id));
  await setUserStore(storageKey, STORE_KEY, { order: ids, updatedAt: new Date().toISOString() });
  return { ok: true, order: ids };
}

/** The single executable Sammy should launch right now, honouring preference. */
export async function pickBrowserExecutable(storageKey) {
  const ordered = await getBrowserPriority(storageKey);
  return ordered[0]?.exe || null;
}
