// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/browser.js — THE SAMMY BROWSER.
//
// ── THE ARCHITECTURE DECISION (directive §5 / §20) ──────────────────────────
//
// Four options were on the table: (A) automate the user's existing browser,
// (B) build an Electron/Chromium shell, (C) a Sammy-controlled browser
// workspace, (D) a hybrid. We chose C, implemented as a DEDICATED CHROMIUM
// INSTANCE that Sammy launches and owns:
//
//   • its own window, visibly separate from the user's browsing
//   • its own user-data-dir, so Sammy never touches the user's cookies,
//     sessions, passwords or history — a security property, not a detail
//   • --remote-debugging-port, so every page exposes STRUCTURED state
//   • Sammy starts it, Sammy closes it, Sammy knows its tabs
//
// Why not (B), a real Electron shell? Because the repo already contains a
// correct, live-verified CDP client (agent/computer/cdpAutomation.js — flattened
// per-target sessions, atomic Runtime.evaluate reads, honest failure). Building
// a browser chrome around Electron would have spent the night rebuilding what a
// dedicated Chromium already gives us, and would have produced LESS capability,
// not more. Option C is not the lazy choice; it is the one that leaves us with
// a real DOM, real navigation, real downloads and real page semantics.
//
// The honest boundary: this is Chromium under Sammy's control, not a browser we
// wrote. We do not claim otherwise anywhere in the product.
//
// ── WHY EXTRACTION RETURNS JSON, NOT HTML ───────────────────────────────────
//
// Two independent reasons pointing the same way:
//   1. Directive §5 — do not make Sammy guess at pixels when the page can be
//      read as structure.
//   2. Measured: Headroom compresses a structured tool result (19% on a real
//      page read; 56% on highly repetitive JSON) and raw HTML by exactly 0%
//      (agent/v3/headroom.js). The representation that is easier for the model
//      to reason over is also the only one that compresses at all.
//
// ── "THE FIRST USEFUL RESULT" ───────────────────────────────────────────────
//
// Live probe, 2026-08-27, Bing "NPTEL course on AI agents": ranks 1–4 were ADS
// (bing.com/aclk redirects). A literal "open the first result" would have opened
// an advert and then truthfully reported success — the worst possible outcome,
// because it is a real failure wearing a green tick. usefulResults() drops
// sponsored links, engine-internal redirects and the engine's own domain, which
// is what a person means by "the first useful result".
// ─────────────────────────────────────────────────────────────────────────────

import { fileURLToPath } from 'url';
import { spawn, execFile } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import {
  cdpAvailable, cdpNavigate, cdpReadPage, cdpReadResults, cdpOpenResult,
  cdpListTabs, cdpNewTab, cdpCloseTab, cdpSwitchTab, cdpBack, cdpClick,
  cdpType, cdpScroll, cdpScreenshot, cdpWaitForSettle, cdpExtractText, cdpEvaluate,
} from '../computer/cdpAutomation.js';
import { trackEffect } from './effect.js';
import { isNumberedTarget, clickNumbered, tagNumberedField, untagNumberedField, takeSnapshot } from './snapshot.js';
import { detectInstalled, pickBrowserExecutable } from './browserDetect.js';
import { ps, inBackgroundLane } from '../actionEngine.js';
import { getDisplayWorking } from './computer.js';

const CDP_PORT = Number(process.env.SAMMY_CDP_PORT || 9222);
const PROFILE_DIR = process.env.SAMMY_BROWSER_PROFILE
  // A real everyday browser keeps its profile (logins, history) — not in temp, which gets cleaned.
  || path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'Sammy', 'Browser', 'profile');
// Sammy Browser: Sammy's own desktop browser (Electron/Chromium). Launched by
// default when no browser was named; Chrome/Edge/... only on an explicit ask.
const SHELL_MAIN = fileURLToPath(new URL('../../electron/sammy-browser.mjs', import.meta.url));
const ELECTRON_EXE = fileURLToPath(new URL('../../node_modules/electron/dist/electron.exe', import.meta.url));
// Written by electron/sammy-browser.mjs (its pid) once startup is over.
const READY_FILE = path.join(process.env.SAMMY_BROWSER_DATA || path.join(process.env.LOCALAPPDATA || '', 'Sammy', 'SammyBrowser'), 'sammy-ready');
const shellAvailable = () => process.env.SAMMY_BROWSER_SHELL !== '0' && fs.existsSync(SHELL_MAIN) && fs.existsSync(ELECTRON_EXE);

let _launchedPid = null;
let _launchedBrowserId = null;

/**
 * The browser Sammy would launch right now — universal, not hardcoded.
 *
 * WAS four fixed Chrome/Edge paths. Live process inspection on the founder's
 * own machine showed 19 JioSphere processes and 20 Comet processes running —
 * his actual daily browsers — and zero of either could ever be found by that
 * list. Detection now checks every real install (agent/v3/browserDetect.js)
 * and honours a per-user priority order when one is asked for.
 */
export async function browserExecutable(storageKey) {
  return pickBrowserExecutable(storageKey);
}

/**
 * The executable for a ONE-OFF request naming a specific browser (e.g. "open
 * google in edge") — an explicit ask overrides the saved priority for this
 * call only; it does not change the saved order. Falls back to the saved
 * priority when no id is given, or the named browser isn't actually
 * installed/controllable (never silently substitutes a different browser
 * than the one asked for without saying so).
 */
async function browserExecutableFor(storageKey, preferId) {
  if (preferId) {
    const want = detectInstalled().find((b) => b.id === preferId && b.controllable);
    if (want) return want.exe;
  }
  return pickBrowserExecutable(storageKey);
}

/** Every browser Sammy can see on this machine, controllable or not. */
export function listBrowsers() {
  return detectInstalled();
}

/** Is the Sammy Browser reachable right now? */
export async function isOpen() {
  return cdpAvailable();
}

/**
 * Which installed browser (by catalog id) actually owns the CDP port right
 * now, found by asking Windows — not assumed from in-memory state, which is
 * lost across a server restart while the browser process itself survives.
 */
async function inspectCdpProcess() {
  try {
    const out = await ps(
      `$c = Get-NetTCPConnection -LocalPort ${CDP_PORT} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; ` +
      `if ($c) { $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue; if ($p) { "$($c.OwningProcess)|$($p.Path)" } }`,
      6000,
    );
    const [pidStr, exePath] = String(out || '').trim().split('|');
    const pid = Number(pidStr);
    if (!pid || !exePath) return null;
    const id = detectInstalled().find((b) => b.exe.toLowerCase() === exePath.toLowerCase())?.id || null;
    return { pid, exePath, id };
  } catch { return null; }
}

/**
 * Bring the Sammy browser window to the front — the SAME "Display working"
 * preference computer_open_app already respects (agent/v3/computer.js).
 *
 * THE BUG THIS FIXES (reported live, 2026-08-27): "it was working in the
 * background only, not showing or forcing on screen" — true, and a separate
 * gap from the priority bug above. computer_open_app force-fronts a window it
 * launches; browser_open never did, at all. A freshly spawned Chromium window
 * is also not guaranteed to land in the foreground on its own — Windows'
 * foreground-lock can leave a background process's new window sitting behind
 * whatever the user is already looking at — so "Sammy opened the browser" was
 * true while nothing visibly changed on screen. Matched by PROCESS (the exe
 * just launched), not by title, because a browser's title changes on every
 * page and a title match would go stale on the very next navigation.
 */
// ── THE BUG THIS ALSO FIXES (reported live, 2026-09-17) ─────────────────────
// "it was opening in background, not on screen". Two causes:
//   1. The window was matched by PROCESS NAME ("chrome"). The Sammy dashboard
//      usually lives in the user's own Chrome — same process name, and it is
//      the TOP window (the user just typed there). So the "match" was the
//      dashboard: activated, verified as foreground, reported as success —
//      while Sammy's real browser stayed behind it.
//   2. A 20s "brought forward recently" shortcut returned true WITHOUT doing
//      anything, so a second request moments later never surfaced the window.
// Now: matched by WINDOW TITLE (fastest activation via WScript.Shell.AppActivate),
// which tries JioSphere, Brave, Chrome, and Edge in order, matching any window
// with those names visible on screen.

// The pid listening on a TCP port, from netstat (~0.1 s) instead of Get-NetTCPConnection (~2 s). Null when unknown.
function portOwnerPid(port) {
  return new Promise((resolve) => {
    execFile('netstat', ['-ano', '-p', 'TCP'], { windowsHide: true, timeout: 3000 }, (err, out) => {
      if (err) return resolve(null);
      const m = String(out).match(new RegExp(`TCP\\s+\\S+:${port}\\s+\\S+\\s+LISTENING\\s+(\\d+)`, 'i'));
      resolve(m ? Number(m[1]) : null);
    });
  });
}

async function bringBrowserForward(storageKey) {
  if (!(await getDisplayWorking(storageKey).catch(() => true))) return false;
  try {
    // Raise the window of the process that owns the debugging port — that IS the browser Sammy is driving.
    // Found live: the old version guessed titles ("YouTube", "Google", … then Brave/Chrome) and so brought the user's own Brave
    // YouTube app forward while the page Sammy opened stayed hidden behind it in Sammy Browser. Windows refuses
    // SetForegroundWindow from a background process; a synthetic Alt tap first is the documented way past that lock.
    // The port lookup costs ~2 s, so the owner's pid is remembered and only looked up again when that process is gone.
    // Background lane: raising the window must never hold up the user's NEXT command (it took 2-3 s on the shared queue, 2026-12-03).
    if (!_raisePid) _raisePid = await portOwnerPid(CDP_PORT);
    const out = String(await inBackgroundLane(() => ps(raiseScript(CDP_PORT, _raisePid), 10_000)).catch((e) => `ERR ${e?.message || e}`));
    const pid = out.match(/PID=(\d+)/); _raisePid = pid ? Number(pid[1]) : null;   // a closed browser's pid is never reused
    if (!/RAISED/.test(out)) console.log('[browser] could not bring Sammy Browser forward:', out.trim().slice(0, 160));
    return /RAISED/.test(out);
  } catch { return false; }
}
let _raisePid = null;
// Compiling the window helper costs ~3 s on its first use in Sammy's PowerShell host; do it once shortly after start-up so the
// first "open youtube" comes on screen at once (warm raise: ~0.1 s).
if (process.platform === 'win32' && !process.env.NODE_TEST_CONTEXT) {
  setTimeout(() => {
    const typeOnly = raiseScript(0).match(/if \(-not \('SammyRaise\.Win'[\s\S]*?'@ \}; /)?.[0];
    if (typeOnly) ps(typeOnly, 15_000).catch(() => {});
  }, 5000).unref?.();
}

export function raiseScript(port, knownPid = null) {
  return `$p = $null; ${knownPid ? `$p = Get-Process -Id ${Number(knownPid)} -ErrorAction SilentlyContinue; ` : ''}`
    + `if (-not $p) { $c = Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; `
    + `if (-not $c) { 'NOPORT'; return }; $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue }; 'PID=' + $p.Id; `
    // MainWindowHandle comes back 0 inside Sammy's long-lived PowerShell host (seen live), so the window is found by
    // enumerating visible, unowned top-level windows of that process instead.
    + `if (-not ('SammyRaise.Win' -as [type])) { Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
namespace SammyRaise { public static class Win {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint c);
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
  // A visible main window first; else the HIDDEN one (seen live: Sammy Browser's window hidden, so the page Sammy opened
  // loaded where nobody could see it). Unowned + titled skips the IME helper windows.
  public static IntPtr Find(uint pid) { IntPtr vis = IntPtr.Zero, any = IntPtr.Zero;
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p);
      if (p == pid && GetWindow(h, 4) == IntPtr.Zero && GetWindowTextLength(h) > 0) { if (IsWindowVisible(h)) { vis = h; return false; } if (any == IntPtr.Zero) any = h; } return true; }, IntPtr.Zero);
    return vis != IntPtr.Zero ? vis : any; }
} }
'@ }; `
    + `$h = [SammyRaise.Win]::Find([uint32]$p.Id); `
    + `if ($h -eq [IntPtr]::Zero) { 'NOWINDOW'; return }; `
    + `if ([SammyRaise.Win]::IsIconic($h)) { [void][SammyRaise.Win]::ShowWindow($h, 9) } else { [void][SammyRaise.Win]::ShowWindow($h, 5) }; `
    + `[SammyRaise.Win]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero); [SammyRaise.Win]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero); `
    + `if ([SammyRaise.Win]::SetForegroundWindow($h)) { 'RAISED' } else { 'REFUSED' }`;
}

/** Put Sammy's browser on screen (respects Display Working). Used once a page has loaded. */
export async function showBrowser(storageKey) {
  return bringBrowserForward(storageKey);
}

/** Stop Sammy's own dedicated browser process so a new preference can take over. */
async function closeSammyBrowser(pid) {
  try { await ps(`Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`, 6000); } catch { /* best effort */ }
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline && await cdpAvailable()) {
    await new Promise((r) => setTimeout(r, 200));
  }
}

/**
 * Open the Sammy Browser, or attach to it if it is already running.
 *
 * Detached on purpose. A browser spawned as a child of the request that asked
 * for it dies when that request's shell is reaped — which is exactly what
 * happened the first time this was probed, and it looks identical to "CDP is
 * broken". Sammy's browser must outlive the turn that opened it.
 *
 * ── THE BUG THIS ALSO FIXES (reported live, 2026-08-27) ──────────────────────
 * "even i set jio sphere or brave on top it was still using chrome only" — true,
 * and NOT a priority-storage bug: the priority order was saved correctly, but
 * this function used to short-circuit on `cdpAvailable()` alone, so if Sammy's
 * OWN previously-launched Chrome from earlier in the session was still sitting
 * on the CDP port, every later call just reattached to it — the new preference
 * was never even consulted. Now it checks what is ACTUALLY holding the port
 * against what the user prefers RIGHT NOW, and switches if they differ.
 */
// One start at a time. Two callers (the command and the "bring it forward" step) used to start the browser together; the
// second saw the first one's half-started browser holding the port and closed it as "hung" (seen live 2026-12-03).
let _opening = null;
export function openBrowser(opts = {}) {
  if (_opening) return _opening;
  _opening = openBrowserOnce(opts).finally(() => { _opening = null; });
  return _opening;
}
async function openBrowserOnce({ timeoutMs = 20_000, storageKey, preferId, front = true } = {}) {
  if (preferId && !detectInstalled().find((b) => b.id === preferId && b.controllable)) {
    const found = detectInstalled().find((b) => b.id === preferId);
    return { ok: false, error: 'requested_browser_not_controllable',
      explain: found
        ? `${found.label} is installed, but I cannot control it yet (different automation protocol) — try Chrome, Edge, or another Chromium-based browser.`
        : `I could not find that browser on this machine.` };
  }
  const exe = await browserExecutableFor(storageKey, preferId);
  const wantId = preferId || (exe ? (detectInstalled().find((b) => b.exe === exe)?.id || null) : null);

  if (await cdpAvailable()) {
    const info = (_launchedBrowserId && _launchedPid)
      ? { id: _launchedBrowserId, pid: _launchedPid }
      : await inspectCdpProcess();
    // Unknown owner (inspection failed) is treated as "leave it alone" — safer
    // than force-closing a process we can't positively identify as our own.
    // Only an explicit ask ("open it in edge") replaces the open browser; the
    // saved preference alone must never close a running Sammy Browser.
    if (!preferId || !wantId || !info?.id || info.id === wantId) {
      // Remember who owns the port so the next call skips the PowerShell
      // inspection (~0.5-1s); re-checked for real whenever CDP goes away.
      if (info?.id && info?.pid) { _launchedBrowserId = info.id; _launchedPid = info.pid; }
      const exeForFront = exe || (info?.exePath || null);
      const broughtForward = (front && exeForFront) ? await bringBrowserForward(storageKey) : false;
      return { ok: true, alreadyOpen: true, port: CDP_PORT, browser: info?.id || undefined, broughtForward };
    }
    if (info.pid) await closeSammyBrowser(info.pid);
    _launchedPid = null;
    _launchedBrowserId = null;
  }

  // Something still holds the control port but did not answer: a hung Sammy Browser. Starting another browser on the same
  // port gave two browsers fighting over it and every browser command hung (seen live 2026-12-03). Close OUR hung one
  // (identified by its command line), never anything else, then start fresh.
  const holder = await portOwnerPid(CDP_PORT);
  // Still starting up is not hung: a holder younger than 30 s gets time to answer instead of being closed.
  const age = holder ? Number(String(await ps(`[int]((Get-Date) - (Get-Process -Id ${Number(holder)}).StartTime).TotalSeconds`, 5000).catch(() => '999')).trim()) : 999;
  if (holder && age < 30) {
    for (let i = 0; i < 60; i++) { await new Promise((r) => setTimeout(r, 250)); if (fs.existsSync(READY_FILE) && await cdpAvailable()) return { ok: true, alreadyOpen: true, port: CDP_PORT, browser: 'sammy' }; }
  }
  if (holder && !(await cdpAvailable())) {
    const cmd = String(await ps(`(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(holder)}").CommandLine`, 8000).catch(() => ''));
    if (!/sammy-browser\.mjs|SammyBrowser|Sammy\\Browser\\profile/i.test(cmd)) {
      return { ok: false, error: 'cdp_port_taken', explain: `Another program is using port ${CDP_PORT}, so I can't start my browser.` };
    }
    // taskkill /T takes the whole tree (renderers too); orphaned renderers kept the profile locked last time.
    const pids = String(await ps(`Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'sammy-browser\\.mjs|SammyBrowser|Sammy\\\\Browser\\\\profile' } | ForEach-Object { $_.ProcessId }`, 10000).catch(() => '')).match(/\d+/g) || [];
    await Promise.all(pids.map((p) => new Promise((r) => execFile('taskkill', ['/PID', p, '/T', '/F'], { windowsHide: true }, () => r()))));
    _launchedPid = null; _launchedBrowserId = null; _raisePid = null;
    await new Promise((r) => setTimeout(r, 800));
  }

  if (!preferId && shellAvailable()) {
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; // set, Electron runs as plain Node
    try {
      try { fs.rmSync(READY_FILE, { force: true }); } catch { /* */ }
      // Its output goes to data/sammy-browser.log: when it died silently there was nothing to read.
      let logFd = 'ignore';
      try { const dir = fileURLToPath(new URL('../../data/', import.meta.url)); fs.mkdirSync(dir, { recursive: true }); logFd = fs.openSync(path.join(dir, 'sammy-browser.log'), 'w'); } catch { /* no log, still start */ }
      const child = spawn(ELECTRON_EXE, [SHELL_MAIN], { detached: true, stdio: ['ignore', logFd, logFd], env });
      if (typeof logFd === 'number') try { fs.closeSync(logFd); } catch { /* */ }
      child.on('exit', (code, sig) => { if (_launchedPid === child.pid) console.warn(`[browser] Sammy Browser exited (code ${code}${sig ? ', ' + sig : ''}) — see data/sammy-browser.log`); });
      child.unref();
      _launchedPid = child.pid; _launchedBrowserId = 'sammy';
    } catch (e) { return { ok: false, error: 'spawn_failed:' + String(e?.message || e) }; }
    // Its control port answers at once, but a page loaded during its first seconds crashed Electron (0xC0000005, seen live
    // 2026-12-03), so wait for the browser's own "startup done" mark, not just the port.
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150)); // condition poll, tight: each wasted tick is added straight onto cold start
      let ready = false;
      try { ready = fs.readFileSync(READY_FILE, 'utf8').trim() === String(_launchedPid); } catch { /* not yet */ }
      if (ready && await cdpAvailable()) return { ok: true, alreadyOpen: false, pid: _launchedPid, port: CDP_PORT, browser: 'sammy' };
    }
    return { ok: false, error: 'browser_did_not_expose_cdp', explain: 'Sammy Browser started but never exposed its control port.' };
  }

  if (!exe) {
    const installed = detectInstalled();
    const uncontrollable = installed.filter((b) => !b.controllable).map((b) => b.label);
    return { ok: false, error: 'no_controllable_browser_found',
      explain: uncontrollable.length
        ? `I found ${uncontrollable.join(', ')} on this machine, but I cannot control ${uncontrollable.length > 1 ? 'them' : 'it'} yet — I need Chrome, Edge, or another Chromium-based browser.`
        : 'I could not find any browser on this machine that I can control.' };
  }

  // Scoped BY BROWSER, not one shared directory. Chromium forks (JioSphere,
  // Comet) each stamp their own profile lock/version files on first run;
  // pointing a different fork at a profile a previous fork already claimed is
  // how you get a silent refusal to start rather than a useful error.
  const browserId = detectInstalled().find((b) => b.exe === exe)?.id || 'unknown';
  const profileDir = path.join(path.dirname(PROFILE_DIR), `${path.basename(PROFILE_DIR)}-${browserId}`);
  try { fs.mkdirSync(profileDir, { recursive: true }); } catch { /* best effort */ }

  const args = [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,OptimizationGuideModelDownloading,CalculateNativeWinOcclusion',
    // Keep painting when the window is covered or in the background: the
    // in-app browser view shows this tab live, and a covered window that
    // stops rendering shows a frozen picture.
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    '--new-window',
    'about:blank',
  ];

  let child;
  try {
    child = spawn(exe, args, { detached: true, stdio: 'ignore' });
    child.unref();
    _launchedPid = child.pid;
    _launchedBrowserId = browserId;
  } catch (e) {
    return { ok: false, error: 'spawn_failed:' + String(e?.message || e) };
  }

  // Poll for readiness rather than sleeping a fixed amount — cold starts vary
  // enormously and a fixed sleep is either a stall or a flake.
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
    if (await cdpAvailable()) {
      const broughtForward = front ? await bringBrowserForward(storageKey) : false;
      return { ok: true, alreadyOpen: false, pid: _launchedPid, port: CDP_PORT, profile: profileDir, browser: browserId, broughtForward };
    }
  }
  return { ok: false, error: 'browser_did_not_expose_cdp',
    explain: 'I started a browser window but it never exposed its debugging port, so I cannot control it.' };
}

/**
 * Make sure the Sammy Browser exists and is on the right (priority-ordered)
 * browser, WITHOUT forcing it to the foreground — for tools like research_topic
 * that read many pages as an informational step, not something the user asked
 * to watch happen. THE BUG THIS FIXES (reported live, 2026-08-27): "while it
 * was research don't show it — if he needs to see he will ask" — research_topic
 * used to require the model to call the user-facing browser_open tool first
 * (which forces the window forward when Display Working is on), so every
 * research question popped a browser onto the screen regardless of the user's
 * actual intent. Research now ensures its own browser silently.
 */
export async function ensureBrowserSilently(storageKey) {
  return openBrowser({ storageKey, front: false });
}

// ── Navigation that PROVES it landed (the stale-DOM class) ──────────────────
//
// THE BUG THIS EXISTS FOR, reproduced live 2026-08-27:
//
//   search('best laptops under 1 lakh')  →  ten NPTEL AI-course results
//
// Not a bad search. The PREVIOUS page's DOM. cdpNavigate() can resolve before
// the new document has replaced the old one, and cdpWaitForSettle() waits for
// network quiet — which a page that has not started swapping yet already is.
// So the reader read the page Sammy was leaving, not the one it asked for.
//
// This is the single most dangerous failure mode in the whole product, because
// nothing about it looks like a failure: Sammy searches for laptops, reads a
// course page, and reports confidently on whatever it found. It is very likely
// the mechanism behind the "2024 article presented as current" report — Sammy
// was reading a document it never navigated to.
//
// The fix is observe-then-verify applied to navigation itself: poll the LIVE
// document until it identifies as the one we requested, and fail honestly if it
// never does, rather than reading whatever happens to be in the tab.
/**
 * One canonical form for comparing a query against what an engine echoed back.
 * `+` is a space in form encoding; percent-escapes decode; case and runs of
 * whitespace carry no meaning here.
 */
export function normQuery(s) {
  let t = String(s || '').replace(/\+/g, ' ');
  try { t = decodeURIComponent(t); } catch { /* keep the raw form */ }
  return t.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * @param {object} [o]
 * @param {boolean} [o.strict]  when true, landing anywhere else is a FAILURE.
 *        Searches are strict: a results page carrying a different query is the
 *        stale-DOM bug and must never be read. Plain navigation is NOT strict:
 *        a tracking redirect (bing.com/ck/a? -> the real article) legitimately
 *        lands elsewhere, and demanding an exact match there made every such
 *        link burn the full timeout twice — 44s to open one search result,
 *        observed live — before failing on a page that had loaded correctly.
 */
async function navigateConfirmed(url, { timeoutMs = 12_000, expectQuery = null, strict = false } = {}) {
  await cdpNavigate(url);

  let want;
  try { want = new URL(url); } catch { return { ok: false, error: 'bad_url:' + url }; }
  const wantHost = want.hostname.replace(/^www\./, '');
  const wantPath = want.pathname.replace(/\/+$/, '');

  const deadline = Date.now() + timeoutMs;
  let last = null;
  let stableFor = 0;
  // Tracks a URL that is holding still but is NOT the one we asked for — a
  // redirect that has finished resolving.
  let settledElsewhere = null;
  let elsewhereFor = 0;

  while (Date.now() < deadline) {
    // Poll the URL ONLY. The first version called cdpReadPage() every 250ms,
    // which walks the whole DOM (headings, links, buttons, inputs, 20k of
    // text) just to read location.href — measured at ~15s per navigation and
    // ~49s for a three-source research run. Reading one string is ~1ms.
    const got = await cdpEvaluate('() => location.href').catch(() => '');
    let ok = false;
    try {
      const g = new URL(got);
      const sameHost = g.hostname.replace(/^www\./, '') === wantHost;
      const samePath = g.pathname.replace(/\/+$/, '') === wantPath;
      // For a search, the QUERY is the page's identity — an engine appending
      // its own params (&ia=web) must not read as a different destination,
      // but a different query absolutely must.
      //
      // Compare NORMALISED forms. Engines rewrite the encoding on arrival:
      // we request "best%20laptops", DuckDuckGo answers "best+laptops". A
      // naive compare called that a different page and refused every search.
      const queryOk = !expectQuery
        || normQuery(g.search).includes(normQuery(expectQuery));
      ok = sameHost && samePath && queryOk;
    } catch { ok = false; }

    if (ok) {
      // Require the document to hold still briefly. A page can satisfy the URL
      // check while still swapping its body in.
      stableFor += 1;
      if (stableFor >= 2) {
        return { ok: true, confirmed: true, page: await cdpReadPage().catch(() => null) };
      }
    } else {
      stableFor = 0;
      // A REDIRECT THAT HAS FINISHED. Not what we asked for, but the browser is
      // demonstrably somewhere and no longer moving. In non-strict mode that is
      // a successful navigation whose destination we report honestly, and the
      // caller's verifier decides whether it is the RIGHT place. Waiting out the
      // full timeout here is what cost 44s on a single Bing result link.
      if (got && got === settledElsewhere) {
        elsewhereFor += 1;
        if (!strict && elsewhereFor >= 3) {
          return {
            ok: true, confirmed: false, redirected: true, landedAt: got,
            page: await cdpReadPage().catch(() => null),
          };
        }
      } else {
        settledElsewhere = got || null;
        elsewhereFor = 0;
      }
    }
    last = got;
    await new Promise((r) => setTimeout(r, 120));
  }
  return { ok: false, error: 'navigation_not_confirmed', requested: url, observed: last };
}

// ── Structured observation ──────────────────────────────────────────────────

/**
 * The page as STRUCTURE. This is the observation half of observe→act→verify,
 * and the payload Headroom compresses.
 *
 * `limits` exists because a page can be enormous and an unbounded observation
 * is how a context window dies. We cap and we SAY we capped (`truncated`),
 * rather than silently returning a partial page as if it were whole.
 */
export async function readPage({ maxLinks = 40, maxText = 4000 } = {}) {
  const p = await cdpReadPage();
  if (!p) return { ok: false, error: 'no_page' };
  const links = Array.isArray(p.links) ? p.links : [];
  const text = String(p.text || '');
  const snap = await takeSnapshot().catch(() => null);               // Phase 6: numbered controls, clickable as "#n"
  return {
    ok: true,
    controls: snap?.ok ? snap.text : undefined,
    url: p.url,
    title: p.title,
    // PAGE IDENTITY WITHOUT A TITLE (found live on nptel.ac.in, 2026-08-27):
    // some real pages ship an EMPTY document.title and no <h1> at all — stable
    // across 0/1.5s/3s, so it is the site, not a load race. A model handed
    // title:"" cannot tell which page it is on and starts re-navigating to
    // find out, which is exactly the 118s wander this fixed. pageName always
    // resolves to something a human (and a model) can identify.
    pageName: pageNameFrom(p),
    titleAvailable: Boolean(String(p.title || '').trim()),
    headings: (p.headings || []).slice(0, 15),
    links: links.slice(0, maxLinks),
    buttons: (p.buttons || []).slice(0, 20),
    inputs: (p.inputs || []).slice(0, 15),
    text: text.slice(0, maxText),
    truncated: {
      links: links.length > maxLinks ? links.length - maxLinks : 0,
      textChars: text.length > maxText ? text.length - maxText : 0,
    },
    scroll: p.scroll,
  };
}

/**
 * A human-meaningful name for the current page, in descending order of trust:
 * the real <title>, then the first heading that is not site navigation, then
 * the URL path. Never returns empty.
 */
function pageNameFrom(p) {
  const title = String(p?.title || '').trim();
  if (title) return title;

  // Nav headings ("Courses", "Log in", "More") identify the SITE, not the page.
  const NAV = /^(home|courses?|initiatives?|exams?|more|log ?in|sign ?in|menu|search|about|contact|inspired learners)$/i;
  const h = (p?.headings || []).find((x) => x?.text && !NAV.test(String(x.text).trim()) && String(x.text).trim().length > 3);
  if (h) return String(h.text).trim().slice(0, 120);

  try {
    const u = new URL(p.url);
    const path = u.pathname.replace(/\/+$/, '');
    return path && path !== '/' ? `${u.hostname}${path}` : u.hostname;
  } catch { return 'an untitled page'; }
}

// ── Advert vs. real result ──────────────────────────────────────────────────
//
// Every engine routes BOTH ads and real results through its own domain, so
// "is this link on the engine's host" cannot be the test — that was the first
// implementation and it dropped 10 genuine results out of 10 (live, Bing).
// The distinction is the REDIRECT SHAPE, probed on real result pages:
//
//   Bing        ads  → bing.com/aclk?...      real → bing.com/ck/a?...
//   DuckDuckGo  ads  → duckduckgo.com/y.js?ad_domain=...&ad_provider=...
//                      real → the destination host, DIRECT (nptel.ac.in/...)
//
// DuckDuckGo is therefore the default engine: its real results carry the true
// URL with no decoding, and its ads self-identify. Bing stays supported as a
// fallback, where a /ck/a? link is a real destination and is kept.
const AD_PATTERNS = [
  /\/aclk\?/i,                       // Bing / Google ad click redirect
  /\/aclick\?/i,
  /\/y\.js\?.*ad_(domain|provider)=/i, // DuckDuckGo sponsored
  /googleadservices\.com/i,
  /doubleclick\.net/i,
  /\/pagead\//i,
  /[?&]ad(url|_id|group)=/i,
];
// Engine URLs that ARE real destinations wrapped in a tracking redirect.
const ENGINE_RESULT_REDIRECT = /\/ck\/a\?|\/url\?q=/i;
const ENGINE_HOSTS = /^(www\.)?(google|bing|duckduckgo|search\.yahoo|ecosia|brave)\./i;

function isAd(r) {
  const u = String(r?.url || '');
  return AD_PATTERNS.some((re) => re.test(u));
}

/**
 * Results a person would actually want, in reading order, re-ranked so that
 * `rank: 1` means "the first USEFUL one".
 *
 * Every dropped result is reported in `dropped` — filtering the user cannot see
 * is indistinguishable from a bug, and §24 wants the evidence recorded.
 */
// A search-results page, identified by the engine's own URL shape. Deliberately
// URL-based rather than DOM-shaped: every engine rewrites its markup constantly,
// but "duckduckgo.com with a ?q=" is stable and unambiguous.
const RESULTS_URL = /^https?:\/\/(www\.)?(duckduckgo\.com\/?\?.*\bq=|bing\.com\/search\?|google\.[a-z.]+\/search\?|search\.yahoo\.|ecosia\.org\/search\?|search\.brave\.com\/search\?)/i;

/** Pure: a site's own search/results page (any site), judged from the URL shape only. Exported for tests. */
export function isSiteSearchUrl(url) {
  const u = String(url || '');
  if (!/^https?:\/\//i.test(u) || RESULTS_URL.test(u)) return false;
  return /[?&](q|query|search_query|searchterm|search|k|keyword|keywords|term|s)=[^&]+/i.test(u) || /\/(search|results)(\/|\?|$)/i.test(u);
}
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };

export async function isSearchResultsPage() {
  try {
    const href = await cdpEvaluate('() => location.href');
    return RESULTS_URL.test(String(href || ''));
  } catch { return false; }
}

export async function usefulResults() {
  const raw = await cdpReadResults();
  const all = Array.isArray(raw) ? raw : [];
  const dropped = [];
  const kept = [];
  for (const r of all) {
    let host = '';
    try { host = new URL(r.url).hostname; } catch { dropped.push({ ...r, why: 'bad_url' }); continue; }
    if (isAd(r)) { dropped.push({ ...r, why: 'sponsored' }); continue; }
    // Only engine-internal when it is NOT one of the engine's result redirects.
    if (ENGINE_HOSTS.test(host) && !ENGINE_RESULT_REDIRECT.test(r.url)) {
      dropped.push({ ...r, why: 'engine_internal' }); continue;
    }
    kept.push(r);
  }
  kept.forEach((r, i) => { r.rank = i + 1; });
  return { ok: true, results: kept, dropped, totalSeen: all.length };
}

/**
 * Search inside the Sammy Browser.
 *
 * DuckDuckGo is the default on evidence, not preference: probed live on the
 * same query, DDG returned real results as DIRECT destination URLs
 * (nptel.ac.in/courses/...), Bing returned all ten wrapped in /ck/a? tracking
 * redirects, and Google returned ZERO extractable results (its result markup
 * defeats the heading-link heuristic / bot-detects an automated profile).
 */
// Results found over plain HTTP (no page loaded): the NEXT 'open result N' refers to these, not to whatever page the browser shows.
let _httpResults = null;
export function noteHttpResults(results) { _httpResults = Array.isArray(results) && results.length ? results : null; }

export async function search(query, { engine = 'duckduckgo' } = {}) {
  _httpResults = null;
  const q = encodeURIComponent(String(query || '').trim());
  if (!q) return { ok: false, error: 'empty_query' };
  const urls = {
    bing: `https://www.bing.com/search?q=${q}`,
    google: `https://www.google.com/search?q=${q}`,
    duckduckgo: `https://duckduckgo.com/?q=${q}`,
  };
  // The query is passed as the identity check: a results page whose URL does
  // not carry THIS query is not this search, however settled it looks.
  //
  // Pass the RAW query, not the encoded one. navigateConfirmed compares against
  // a DECODED URL, so handing it "best%20laptops" made every navigation fail to
  // confirm — a false negative that would have blocked every search.
  // Google returns zero extractable results to the automated profile (see above) and cost 13 s per attempt live; use Bing instead.
  if (engine === 'google') engine = 'bing';
  const nav = await navigateConfirmed(urls[engine] || urls.bing, {
    expectQuery: String(query).trim().slice(0, 40),
    strict: true, // a results page carrying a different query is the stale-DOM bug
  });
  if (!nav.ok) {
    return { ok: false, error: nav.error, requested: query,
      explain: 'I could not confirm the search page actually loaded, so I will not report results that may be from a different page.' };
  }
  await cdpWaitForSettle({ timeoutMs: 3500, quietMs: 350 }).catch(() => {});
  const { results, dropped, totalSeen } = await usefulResults();
  const page = await cdpReadPage();
  return {
    ok: true,
    query: String(query),
    engine,
    url: page?.url,
    resultCount: results.length,
    sponsoredFiltered: dropped.filter((d) => d.why === 'sponsored').length,
    totalSeen,
    results: results.slice(0, 20).map((r) => ({ rank: r.rank, title: r.title, url: r.url, host: r.host })),
  };
}

/**
 * Open the Nth USEFUL result and report what was actually opened.
 *
 * REFERENTS SURVIVE NAVIGATION (§8). "Open the second one" is a request about
 * the LAST SEARCH, not about whatever page happens to be in front of Sammy now.
 * Reading results off the live DOM alone meant that as soon as Sammy opened
 * result #1, results #2 and #3 ceased to exist — observed live as
 * "no_results_on_page" and "asked for #3, page has 1". `remembered` is the
 * mission's world state, and it is what makes a reference resolvable.
 */
export async function openResult(n = 1, remembered = null) {
  // "The Nth result" only means something on a SEARCH RESULTS PAGE, or against
  // results Sammy actually remembers searching for.
  //
  // Without this check, calling it on an ordinary article ranked that page's own
  // links and opened #1 — observed live as Sammy opening an Amazon affiliate
  // advert (aax-eu-zaz.amazon.in/x/c/...) it had never searched for, and then
  // spending 47s failing to load it. An ordinary page's links are not results,
  // and treating them as results is how an agent ends up somewhere nobody asked
  // for while believing it followed an instruction.
  const onResultsPage = await isSearchResultsPage();
  let results = [];
  if (_httpResults) { results = _httpResults; _httpResults = null; }
  else if (onResultsPage) ({ results } = await usefulResults());
  // A SITE's own search page (YouTube, Amazon, a shop, a wiki…) is not a web-engine page, and results remembered from an EARLIER
  // web search do not refer to it. Live: on youtube.com/results?search_query=lofi, "#1" reopened a Google help page from a
  // previous search, twice. Say so, and point at the right tool, instead of opening the wrong thing.
  if (!onResultsPage && !results.length) {
    const here = await cdpEvaluate('() => location.href').catch(() => '');
    if (isSiteSearchUrl(here)) {
      return { ok: false, error: 'site_search_page',
        explain: `This is ${hostOf(here) || 'the site'}'s own search page, not a web search. Look at it (browser_see) and click the result you want by its number with browser_click.` };
    }
  }
  if (!results.length && Array.isArray(remembered) && remembered.length) {
    results = remembered;
  }
  if (!results.length) {
    return { ok: false,
      error: onResultsPage ? 'no_results_on_page' : 'not_on_a_search_results_page',
      explain: onResultsPage
        ? 'This search returned nothing I can open.'
        : 'I am not on a search results page and I have no remembered results, so "the Nth result" has nothing to refer to. Search first.' };
  }
  const pick = results[n - 1];
  if (!pick) return { ok: false, error: `result_out_of_range: asked for #${n}, I have ${results.length} result(s)` };
  const nav = await navigateConfirmed(pick.url);
  await cdpWaitForSettle({ timeoutMs: 3500, quietMs: 350 }).catch(() => {});
  // A confirmed landing is preferred, but a site that redirects elsewhere is a
  // real observation too — we report where we ACTUALLY are and let verification
  // judge it, rather than asserting the intended URL.
  const page = nav.page || await cdpReadPage();
  return {
    ok: true,
    intended: { rank: n, title: pick.title, url: pick.url },
    // The search result's own title is the most reliable name this page has —
    // better than document.title, which some real pages leave empty.
    landed: { url: page?.url, title: page?.title || pick.title, pageName: pageNameFrom(page) || pick.title },
  };
}

export async function navigate(url, { settleMs = 1200 } = {}) {
  const u = String(url || '').trim();
  if (!/^https?:\/\//i.test(u)) return { ok: false, error: 'bad_url:' + u };
  const nav = await navigateConfirmed(u);
  // settleMs is tunable because the right answer differs by caller. Profiled
  // live: navigation costs 7.5-13.5s per real news page while reading it costs
  // 10-150ms, so a fixed 3.5s network-quiet wait AFTER the URL is already
  // confirmed stable is ~3.5s of pure overhead per source. Research passes a
  // shorter wait; interactive navigation keeps the generous default because a
  // human is about to look at the page.
  if (settleMs > 0) await cdpWaitForSettle({ timeoutMs: settleMs, quietMs: 300 }).catch(() => {});
  const page = nav.page || await cdpReadPage();
  return { ok: true, requested: u, url: page?.url, title: page?.title,
           pageName: pageNameFrom(page), confirmed: nav.ok };
}

export async function extract(selector = 'body', maxChars = 4000) {
  let used = selector;
  let s = String(await cdpExtractText(selector).catch(() => '') || '');
  // A guessed selector that matches nothing (seen on a shop's results page: 3 characters) must not end the read: fall back to
  // the page's main text and say so, instead of leaving the model with an empty answer.
  let fellBack = false;
  if (s.trim().length < 40 && selector !== 'body') {
    for (const alt of ['main', '[role=main]', 'body']) {
      const t = String(await cdpExtractText(alt).catch(() => '') || '');
      if (t.trim().length >= 40) { s = t; used = alt; fellBack = true; break; }
    }
  }
  return { ok: true, selector: used, ...(fellBack ? { asked: selector, note: `"${selector}" matched almost nothing; this is the text of "${used}" instead.` } : {}), chars: s.length, truncated: Math.max(0, s.length - maxChars), text: s.slice(0, maxChars) };
}

export async function click(target) {
  if (isNumberedTarget(target)) {                                    // Phase 6: "#n" from the numbered snapshot
    const r = await clickNumbered(target, { settle: () => cdpWaitForSettle({ timeoutMs: 4000 }) });
    if (!r.ok) return r;
    await cdpWaitForSettle({ timeoutMs: 4000 }).catch(() => {});
    const page = await cdpReadPage();
    return { ok: true, clicked: r.clicked, url: page?.url, title: page?.title, changed: r.changed, effect: r.effect };
  }
  // Phase 4: read the page before and after, so the result says WHAT the click did (or that nothing visibly changed).
  const t = await trackEffect(() => cdpClick(target), { settle: () => cdpWaitForSettle({ timeoutMs: 4000 }) });
  await cdpWaitForSettle({ timeoutMs: 4000 }).catch(() => {});
  const page = await cdpReadPage();
  return { ok: true, clicked: target, url: page?.url, title: page?.title, changed: t.changed, effect: t.effect };
}

export async function type(target, text, submit = false) {
  if (isNumberedTarget(target)) {                                    // Phase 6: "#n" must be a text field of the current snapshot
    const f = await tagNumberedField(target);
    if (!f.ok) return f;
    try { const r = await type(f.selector, text, submit); return { ...r, target, into: r.into || f.label }; }
    finally { await untagNumberedField(); }
  }
  // Typing itself moves focus into the field, so focus is not evidence that the SUBMIT did anything.
  const t = submit ? await trackEffect(() => cdpType(target, text, { submit }), { ignoreFocus: true }) : null;
  const r = t ? t.result : await cdpType(target, text, { submit });
  await cdpWaitForSettle({ timeoutMs: 4000 }).catch(() => {});
  const page = await cdpReadPage();
  const navigated = submit ? Boolean(r?.navigated) : null;
  // Typing without submitting changes the field (the value was set and the page was told); submitting is judged by the page.
  const changed = submit ? Boolean(navigated || t.changed) : true;
  const effect = submit ? (navigated ? `URL changed to ${String(page?.url || r?.urlAfter || '').replace(/^https?:\/\//, '').slice(0, 90)}` : t.effect) : `text entered in the "${r?.into || target}" field`;
  return { ok: true, target, into: r?.into, submitted: submit, navigated, url: page?.url, title: page?.title, changed, effect };
}

export async function scroll(direction = 'down') {
  await cdpScroll(direction);
  const page = await cdpReadPage();
  return { ok: true, direction, scroll: page?.scroll };
}

export async function back() {
  await cdpBack();
  await cdpWaitForSettle({ timeoutMs: 5000 }).catch(() => {});
  const page = await cdpReadPage();
  return { ok: true, url: page?.url, title: page?.title };
}

export async function tabs() {
  const list = await cdpListTabs();
  return { ok: true, count: list.length, tabs: list.map((t, i) => ({ index: i + 1, title: t.title, url: t.url })) };
}

export async function newTab(url = 'about:blank') {
  await cdpNewTab(url);
  return { ok: true, opened: url };
}

export async function screenshot() {
  const b64 = await cdpScreenshot();
  return { ok: true, bytes: b64 ? b64.length : 0, b64 };
}

export { cdpSwitchTab as switchTab, cdpCloseTab as closeTab };
