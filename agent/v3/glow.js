// agent/v3/glow.js — tracks whether Sammy is working, and keeps the screen-edge glow overlay (electron/glow.mjs) running.
// The overlay polls GET /api/v3/glow. Off with SAMMY_GLOW=0. Nothing here can block or fail a mission.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

let active = 0;
let child = null;
let lastStart = 0;
const enabled = () => process.env.SAMMY_GLOW !== '0' && !process.env.NODE_TEST_CONTEXT;   // tests never open windows

export function glowState() { return { on: enabled() && active > 0, active }; }

// Sammy's own pointer: a light-blue cursor the overlay glides to wherever Sammy clicks, types or presses keys, so the user
// can see what it is doing on screen. x/y are physical screen pixels (what SetCursorPos uses); null = where it last was.
let cursor = null;
export function sammyPointer({ x = null, y = null, kind = 'click', label = '' } = {}) {
  if (!enabled() || process.env.SAMMY_CURSOR === '0') return;
  cursor = { x, y, kind, label: String(label || '').slice(0, 40), seq: (cursor?.seq || 0) + 1, at: Date.now() };
  ensureGlowOverlay();
}
export const pointerState = () => (cursor && Date.now() - cursor.at < 8000 ? cursor : null);

function electronPath() {
  const p = path.join(process.cwd(), 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  return fs.existsSync(p) ? p : null;
}

/** Start the overlay process once (and again if it died). Best effort, never throws. */
export function ensureGlowOverlay(port = Number(process.env.PORT) || 8787) {
  if (!enabled() || (child && child.exitCode === null) || Date.now() - lastStart < 10_000) return;
  const exe = electronPath(); if (!exe) return;
  lastStart = Date.now();
  try {
    const env = { ...process.env, SAMMY_URL: `http://127.0.0.1:${port}` };
    delete env.ELECTRON_RUN_AS_NODE;   // set by some launchers; it would make electron.exe behave as plain Node
    child = spawn(exe, [path.join(process.cwd(), 'electron', 'glow.mjs')], { env, stdio: 'ignore', windowsHide: true, detached: false });
    child.on('error', () => { child = null; });
    child.unref?.();
  } catch { child = null; }
}

/** Wrap a unit of work: the glow is on while at least one task runs. */
export async function withGlow(fn) {
  active += 1; ensureGlowOverlay();
  try { return await fn(); } finally { active = Math.max(0, active - 1); }
}

export function stopGlowOverlay() { try { child?.kill(); } catch { /* gone */ } child = null; }
