// ─────────────────────────────────────────────────────────────────────────────
// agent/computer/index.js — THE PLATFORM ADAPTER (see interface.js's diagram).
//
// The ONE place in the codebase that knows which OS-specific adapter is
// active. Every consumer (agent/visionLoop.js today; any future Agent Core
// module) imports `computer` from HERE, never from a platform-specific
// module directly — that's what makes adding a macOS/Linux adapter later a
// change to this one file, not a hunt through the planner/permissions/
// memory/orchestration/UI layers.
//
// Windows-only today (founder directive, 2026-08-14) — the branch below is
// intentionally a single case, not a speculative multi-OS switch, per "don't
// redesign the architecture for macOS/Linux now." When a real macOS/Linux
// adapter exists, it plugs in here:
//   if (process.platform === 'darwin') computer = MacComputerAdapter;
//   else if (process.platform === 'linux') computer = LinuxComputerAdapter;
// ─────────────────────────────────────────────────────────────────────────────
import { WindowsComputerAdapter } from './windowsAdapter.js';

if (process.platform !== 'win32') {
  // Honest failure, not a silent wrong-platform guess (Rule Zero) — there is
  // no macOS/Linux adapter yet; this codebase's actual automation (PowerShell
  // shell-outs, Windows UI Automation) only runs on Windows.
  console.warn(`[computer] No ComputerAdapter exists for platform "${process.platform}" yet — Windows-only today. Screen/input control will not function.`);
}

/** @type {import('./interface.js').ComputerAdapter} */
export const computer = WindowsComputerAdapter;
