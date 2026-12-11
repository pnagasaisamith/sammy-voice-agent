// ─────────────────────────────────────────────────────────────────────────────
// agent/computer/windowsAdapter.js — the WINDOWS implementation of the
// ComputerAdapter contract (see ./interface.js).
//
// Deliberately a THIN WRAPPER, not a reimplementation: every primitive here
// already exists, already works, and has been live-tuned through dozens of
// real-bug fixes in agent/actionEngine.js (PowerShell-based screen capture,
// UI Automation tree walking, keyboard-first input). Re-exporting them under
// this adapter's name draws the architectural boundary the founder asked for
// (2026-08-14: "Windows-first, but keep the interface OS-agnostic") WITHOUT
// touching a single line of that 10,000+-line, heavily-proven file — zero
// behavior change, zero regression risk. The boundary is enforced by WHERE
// consumers import from (agent/computer/index.js), not by moving code.
// ─────────────────────────────────────────────────────────────────────────────
import {
  captureScreenB64WithSize, visionAskRaw, typeText, sendKeys, vkTap, foregroundTitle,
  findUIAElementBounds, mouseClick, snapshotUIATree, setElementValue, invokeElement,
  selectElement, scrollElement, recordScreenObservation, showControlBorder, hideControlBorder,
  elementAtPoint, foregroundWindowBounds, readUIAElementValue, logicalScreenSize, hostScreen,
  activateWindow, listWindows,
} from '../actionEngine.js';

/** @type {import('./interface.js').ComputerAdapter} */
export const WindowsComputerAdapter = {
  platform: 'windows',
  captureScreenB64WithSize,
  visionAskRaw,
  typeText,
  sendKeys,
  vkTap,
  foregroundTitle,
  findUIAElementBounds,
  mouseClick,
  snapshotUIATree,
  setElementValue,
  invokeElement,
  selectElement,
  scrollElement,
  recordScreenObservation,
  showControlBorder,
  hideControlBorder,
  // Phase 7.3 / Phase 8 additions — thin re-exports, same zero-behavior-
  // change pattern as every primitive above.
  readUIAElementValue,
  elementAtPoint,
  foregroundWindowBounds,
  logicalScreenSize,
  hostScreen,
  // Overnight hardening sprint (return-to-tab identity, BUG-032): needed by
  // agent/computer/browserCapability.js's restoreTabByIdentity() weak-
  // identity fallback path. Same zero-behavior-change re-export pattern.
  activateWindow,
  // Desktop-scope OBSERVE: what windows exist, and which of them can be read
  // structurally at all. Perception used to mean "the foreground window", which
  // made every cross-window question cost the user their focus.
  listWindows,
};
