// agent/v3/companionFallback.js — Phase 17 fallback: what Sammy can honestly say about the user's real Chrome/Edge
// when the Companion extension is NOT connected, and the feed of visited domains into brain/activity.js.
//
// Fallback = the foreground window's title + process name (Win32 only). It never reads page contents, never an address bar value,
// never cookies. Without the extension we know the title of the frontmost browser window and nothing else.
import { execFile } from 'node:child_process';
import { noteVisit } from '../../brain/activity.js';

export const INSTALL_STEPS = [
  'Open chrome://extensions (or edge://extensions) and switch Developer mode on.',
  'Press "Load unpacked" and pick the companion folder inside the Sammy folder.',
  'Click the Sammy Companion icon, paste the pairing code from Sammy (Settings, or /api/companion/pairing on this PC), press "Save and connect".',
  'Full steps: companion/README.md.',
];

export const notConnectedResult = (extra = {}) => ({
  ok: false, notConnected: true, extensionConnected: false,
  error: 'Sammy Companion (the browser extension) is not connected, so Sammy cannot see or control your real Chrome/Edge tabs.',
  howToInstall: INSTALL_STEPS,
  ...extra,
});

const PS = process.env.SystemRoot ? `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : 'powershell.exe';
const FG_SCRIPT = `Add-Type -Name FgX -Namespace SammyX -MemberDefinition '[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow(); [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(System.IntPtr h, System.Text.StringBuilder s, int n); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint p);' -ErrorAction SilentlyContinue; $h=[SammyX.FgX]::GetForegroundWindow(); $sb=New-Object System.Text.StringBuilder 512; [void][SammyX.FgX]::GetWindowText($h,$sb,512); $p=[uint32]0; [void][SammyX.FgX]::GetWindowThreadProcessId($h,[ref]$p); $n=''; try{$n=(Get-Process -Id $p -ErrorAction Stop).ProcessName}catch{}; [Console]::Out.WriteLine((@{app=$n;title=$sb.ToString()}|ConvertTo-Json -Compress))`;

/** Foreground window {app, title}, or null. `exec` is injectable for tests. */
export function foregroundWindow({ exec = execFile, platform = process.platform } = {}) {
  if (platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    exec(PS, ['-NoProfile', '-NonInteractive', '-Command', FG_SCRIPT], { windowsHide: true, timeout: 6000 }, (err, out) => {
      if (err) return resolve(null);
      try { const j = JSON.parse(String(out).trim()); resolve({ app: String(j.app || ''), title: String(j.title || '') }); } catch { resolve(null); }
    });
  });
}

const BROWSER_APPS = { chrome: 'Chrome', msedge: 'Edge' };
/** "Page title - Google Chrome" → { browser, pageTitle } or null when the foreground window is not Chrome/Edge. */
export function parseBrowserWindow(w) {
  if (!w) return null;
  const key = String(w.app).toLowerCase();
  if (!BROWSER_APPS[key]) return null;
  const pageTitle = String(w.title || '').replace(/\s+[-–—]\s+(Google Chrome|Microsoft\W*Edge|Chrome|Edge)(\s+[-–—]\s+.*)?$/i, '').trim();
  return { browser: BROWSER_APPS[key], pageTitle };
}

/** The honest "no extension" answer for tabs / read_page: only the foreground browser window title, clearly labelled limited. */
export async function fallbackView({ fg = foregroundWindow } = {}) {
  const w = parseBrowserWindow(await fg());
  const base = notConnectedResult();
  if (!w) return { ...base, fallback: { available: false, note: 'The window in front is not Chrome or Edge, so there is no page title to read either.' } };
  return {
    ...base,
    fallback: {
      available: true, limited: true, source: 'foreground window title',
      browser: w.browser, activePageTitle: w.pageTitle,
      note: 'Only the title of the frontmost browser window is visible. Other tabs, the address and page contents need the Companion extension.',
    },
  };
}

// ── visit feed → brain/activity.js (only does anything when the "history" source is on; noteVisit checks that itself) ──
const seen = new Map();   // url → last note time, so polling the same tab does not write a visit per call
const DEDUPE_MS = 5 * 60_000;
export function feedVisits(tabs, { now = Date.now(), note = noteVisit } = {}) {
  let n = 0;
  for (const t of tabs || []) {
    if (!t?.active || !/^https?:\/\//i.test(t.url || '')) continue;
    if (now - (seen.get(t.url) || 0) < DEDUPE_MS) continue;
    seen.set(t.url, now);
    if (seen.size > 500) seen.delete(seen.keys().next().value);
    if (note({ url: t.url, title: t.title || '', at: now })) n++;
  }
  return n;
}
export const __resetSeenForTests = () => seen.clear();
