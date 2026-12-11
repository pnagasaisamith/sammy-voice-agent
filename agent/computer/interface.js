// ─────────────────────────────────────────────────────────────────────────────
// agent/computer/interface.js — THE COMPUTER INTERFACE CONTRACT.
//
// Founder directive (2026-08-14): build Windows-first, but keep the
// computer-control surface OS-agnostic. The Agent Core (planner, permissions/
// risk, orchestration, memory, UI) must never talk to Windows-specific
// primitives directly — it talks to THIS shape. A future macOS/Linux adapter
// implements the same shape; nothing above this file needs to change when
// that happens.
//
//                    SAMMY AGENT CORE
//                         │
//        ┌────────────────┼────────────────┐
//        │                │                │
//     Agent           Permissions       Computer
//    Planner             │               Interface  ← THIS FILE
//        │                │                │
//        └────────────────┼────────────────┘
//                         │
//                  Platform Adapter          ← agent/computer/index.js
//                         │
//                 ┌───────┴───────┐
//                 ↓               ↓
//          Windows Adapter     Future
//          (windowsAdapter.js) adapters (macOS/Linux)
//
// This file is documentation-only (JSDoc typedef), not runtime logic — it
// exists so any new adapter has a single, precise contract to implement
// rather than reverse-engineering one from windowsAdapter.js's Windows-
// specific internals. Every method name/shape here matches the REAL,
// already-working Windows implementation exactly (agent/actionEngine.js) —
// this is a boundary being drawn around proven code, not a redesign.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @typedef {Object} ScreenCapture
 * @property {string} b64 - base64-encoded PNG of the full virtual screen.
 * @property {number} width - real pixel width of the captured image.
 * @property {number} height - real pixel height of the captured image.
 */

/**
 * @typedef {Object} UIAElement
 * @property {string} [role] - control type (button, textbox, menu, ...).
 * @property {string} [name] - accessible name, e.g. "Save".
 * @property {boolean} [enabled]
 */

/**
 * @typedef {Object} ElementBounds
 * @property {number} x
 * @property {number} y
 * @property {number} width
 * @property {number} height
 */

/**
 * The Computer Interface — every adapter (Windows today; macOS/Linux later)
 * implements these methods with identical signatures and semantics. The
 * Agent Core imports the ACTIVE adapter from agent/computer/index.js and
 * never imports an OS-specific module directly.
 *
 * @typedef {Object} ComputerAdapter
 *
 * // ── Perception ──────────────────────────────────────────────────────────
 * @property {() => Promise<ScreenCapture|null>} captureScreenB64WithSize
 *   Full virtual-screen capture with real pixel dimensions (ground truth for
 *   mapping a vision model's percentage-based click target to exact pixels).
 * @property {(prompt: string, imgB64: string, mime?: string) => Promise<string>} visionAskRaw
 *   Send a screenshot + prompt to the vision-capable model, return its raw answer.
 * @property {(maxElements?: number, timeoutMs?: number, hwnd?: string|null) => Promise<UIAElement[]|null>} snapshotUIATree
 * @property {(timeoutMs?: number) => Promise<Array<{process:string,title:string,hwnd:string,minimized:boolean,foreground:boolean,uiaElements:number,perceivable:'UIA'|'VISION_ONLY'|'UNKNOWN'}>>} [listWindows]
 *   The foreground window's accessibility tree — real roles/names/state from
 *   the OS, not guessed from pixels. Primary perception path; OCR/vision is
 *   the fallback when this doesn't resolve a target.
 * @property {(nameContains: string, timeoutMs?: number) => Promise<ElementBounds|null>} findUIAElementBounds
 *   Exact click target for a named element, reported by the OS accessibility
 *   API — never a guessed coordinate.
 * @property {() => Promise<string>} foregroundTitle
 *   Title of the currently focused window.
 * @property {(title: string, elements: UIAElement[]) => void} recordScreenObservation
 *   Records the current perceived state for later before/after diffing
 *   (change detection, verification).
 *
 * // ── Input ───────────────────────────────────────────────────────────────
 * @property {(x: number, y: number, dbl?: boolean) => Promise<void>} mouseClick
 * @property {(text: string) => Promise<void>} typeText
 * @property {(keys: string) => Promise<void>} sendKeys
 * @property {(codes: number[]) => Promise<void>} vkTap
 *   Raw virtual-key taps (modifier combos, function keys) sendKeys can't express.
 *
 * // ── Element-level interaction (UIA, keyboard-first — no blind clicks) ────
 * @property {(text: string, timeoutMs?: number, expectedTitle?: string) => Promise<Object>} setElementValue
 * @property {(nameContains: string, timeoutMs?: number, expectedTitle?: string) => Promise<Object>} invokeElement
 * @property {(nameContains: string, timeoutMs?: number, expectedTitle?: string) => Promise<Object>} selectElement
 * @property {(nameContains: string, direction: string, timeoutMs?: number, expectedTitle?: string) => Promise<Object>} scrollElement
 *
 * // ── UX (the visible "Sammy is controlling your screen" indicator) ────────
 * @property {() => void} showControlBorder
 * @property {() => void} hideControlBorder
 */

// Nothing to export at runtime — this file is the contract, enforced by
// convention (every adapter's exported shape should satisfy ComputerAdapter)
// and by agent/computer/index.js only ever exposing ONE adapter object under
// the name `computer`, so a consumer can't accidentally reach into a
// platform-specific module directly.
export {};
