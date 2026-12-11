// agent/v3/screenShareBanner.js — the "your screen is being shared" bar on THIS PC, with a one-click Stop (Phase 33).
// remote.js shows it only while a phone is actually watching and hides it when streaming ends. A native always-on-top window is
// used (not a page) so it is visible even when the Sammy dashboard is closed or minimised. Its only output is the line "STOP".
// The spawner is injectable so tests never open a window.
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'screen-share-banner.ps1');
const PS_EXE = process.env.SystemRoot ? `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : 'powershell.exe';

let child = null, onStopCb = null;
const realSpawner = (who) => spawn(PS_EXE, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-ParentPid', String(process.pid), '-Who', who], { windowsHide: false, stdio: ['ignore', 'pipe', 'ignore'] });
let spawner = realSpawner;

/** Tests only: replace the process launcher. Pass null to restore the real one. */
export function setSpawner(fn) { spawner = fn || realSpawner; }
export const isShown = () => Boolean(child);

/** Show the bar (no-op if already shown). onStop runs when the user clicks "Stop sharing". */
export function show({ who = 'your phone', onStop } = {}) {
  if (child) return true;
  if (process.platform !== 'win32' && spawner === realSpawner) return false;
  onStopCb = onStop || null;
  let c; try { c = spawner(String(who)); } catch { return false; }
  if (!c) return false;
  child = c; let buf = '';
  c.stdout?.on('data', (d) => { buf += d.toString('utf8'); if (/^STOP\s*$/m.test(buf)) { buf = ''; try { onStopCb?.(); } catch { /* the caller's stop must not crash the server */ } } });
  const gone = () => { if (child === c) child = null; };
  c.on('exit', gone); c.on('error', gone);
  return true;
}

/** Remove the bar. */
export function hide() {
  const c = child; child = null; onStopCb = null;
  if (c) { try { c.kill(); } catch { /* already gone */ } }
}
