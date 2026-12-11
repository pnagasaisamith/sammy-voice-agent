// agent/v3/launcherTask.js — make the Sammy Launcher start by itself when you sign in to Windows.
//
// Uses the per-user Startup folder (…\Start Menu\Programs\Startup) with a tiny hidden-window script. That needs NO administrator
// rights, changes nothing system-wide, is visible to you in that folder (and in Task Manager → Startup apps), and is removed by
// deleting one file — which Sammy's "Remove" button does. It is only ever created when you press the button in Settings.
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { LAUNCHER_PORT } from './remote.js';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'launcher', 'sammy-launcher.mjs');
export const startupFile = () => path.join(process.env.SAMMY_STARTUP_DIR || path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup'), 'Sammy Launcher.vbs');

/** The VBScript that starts the launcher with no visible window. Pure (tested). */
export function vbsContent(node = process.execPath, script = SCRIPT) {
  if (/["\r\n]/.test(node + script)) throw new Error('Unsupported characters in the install path.');
  return `' Starts Sammy's always-on launcher (installed from Sammy -> Settings -> Use Sammy from your phone). Delete this file to remove it.\r\n`
    + `CreateObject("WScript.Shell").Run """${node}"" ""${script}""", 0, False\r\n`;
}
export const launcherInstalled = () => { try { return fs.statSync(startupFile()).isFile(); } catch { return false; } };
export function installLauncher() {
  if (process.platform !== 'win32' && !process.env.SAMMY_STARTUP_DIR) throw new Error('Start-at-sign-in is only set up for Windows.');
  const f = startupFile(); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, vbsContent());
  return { ok: true, file: f };
}
export function removeLauncher() { try { fs.rmSync(startupFile(), { force: true }); } catch { /* already gone */ } return { ok: true }; }
export async function launcherRunning() { try { return (await fetch(`http://127.0.0.1:${LAUNCHER_PORT}/launcher/ping`, { signal: AbortSignal.timeout(1200) })).ok; } catch { return false; } }
/** Start it now (this session) so the user does not have to sign out and in. Harmless if it is already running (it exits). */
export function startLauncherNow() {
  const c = spawn(process.execPath, [SCRIPT], { detached: true, stdio: 'ignore', windowsHide: true }); c.on('error', () => {}); c.unref();
  return { ok: true };
}
