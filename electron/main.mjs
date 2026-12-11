// ── Sammy Desktop — Electron shell ──────────────────────────────────────────
// This does NOT reimplement Sammy. It starts the real, existing Express
// server (../server.js — the same file `npm run server` runs) in-process,
// waits for it to actually be listening, then opens a native window pointed
// at it. Everything Sammy does — chat, system control, vision, the whole
// app — is exactly the same code whether reached via a browser tab or this
// window; this file only adds the "real installed app" experience around it:
// a taskbar icon, a tray icon, and "closing the window doesn't kill Sammy"
// (background service), per the founder's own explicit shape for Desktop
// Sammy — chat/voice/screen intelligence/computer control/notifications/
// system status/background service.
import { app, BrowserWindow, Tray, Menu, nativeImage, shell, dialog, ipcMain } from 'electron';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { trayModel, dotBitmap, STATE_COLOR } from './trayState.mjs';
import { getListenState } from '../voice/listenState.js';

// Test/isolation knob: a separate profile (and single-instance lock) so a second copy can run beside the user's real Sammy.
if (process.env.SAMMY_USER_DATA) app.setPath('userData', process.env.SAMMY_USER_DATA);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

let mainWindow = null;
let tray = null;
let quitting = false;
let serverPort = null;

// Bring the window to the foreground AGGRESSIVELY. Windows actively blocks
// background apps from stealing focus, so show()+focus() alone often leaves
// the window behind other apps. The reliable trick: restore if minimized,
// then flash alwaysOnTop for a split second so the window is guaranteed to
// land in front, then drop the flag so it doesn't stay pinned.
function showWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.setAlwaysOnTop(true, 'screen-saver');
  mainWindow.focus();
  mainWindow.moveTop();
  setTimeout(() => { try { mainWindow?.setAlwaysOnTop(false); } catch { /* window gone */ } }, 500);
}

// Poll the real server's own health endpoint rather than guessing a fixed
// delay — the exact same "don't fake readiness" discipline the rest of this
// codebase already follows (Rule Zero). Resolves the moment the server is
// genuinely answering requests, not a moment before.
async function waitForServer(port, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://localhost:${port}/api/health`);
      if (res.ok) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 720,
    minHeight: 560,
    title: 'Sammy',
    icon: path.join(ROOT, 'build', 'icon.ico'),
    backgroundColor: '#07060b', // matches app.css's real --bg token, not a guess
    autoHideMenuBar: true,      // no File/Edit/View chrome — this is an app, not a browser
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // 2026-09-17: browser engines throttle timers + SpeechRecognition in
      // background tabs/windows — the wake word would go DEAF the moment the
      // window lost focus. Disabling throttling keeps the mic pipeline alive
      // even when the window is hidden to tray.
      backgroundThrottling: false,
    },
  });

  mainWindow.loadURL(`http://localhost:${serverPort}`);

  // External links (e.g. a connector's OAuth consent screen, a research
  // result) open in the user's real browser, never inside this app window —
  // this window is Sammy's own UI only.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // Background service: closing the window hides it, it does not quit
  // Sammy — proactive nudges/guardian/schedule alerts keep running. Real
  // quit only via the tray menu (or the OS quitting the app outright).
  mainWindow.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
}

// ── Tray: honest mic light + pause / mic-off / quiet hours + running tasks (Phases 18.4, 22.2) ──
// The state comes from voice/listenState.js, shared in-process with the server routes. "Listening" (green) is shown only when a
// page has reported that its microphone is really open.
let listenState = null;
let lastTrayKey = '';
let queueMod = null;
async function localJson(pathname, init) {
  try { return await (await fetch(`http://localhost:${serverPort}${pathname}`, { ...init, headers: { 'content-type': 'application/json' } })).json(); } catch { return null; }
}
async function refreshTray() {
  if (!tray || !listenState) return;
  // In-process (same module instance the server uses): polling the HTTP queue every 2 s would eat the server's per-IP rate budget.
  queueMod ||= await import(pathToFileURL(path.join(ROOT, 'agent', 'v3', 'queue.js')).href).catch(() => null);
  const tasks = (queueMod?.runningSnapshot('') || []).filter((t) => t.state === 'running' || t.state === 'waiting' || t.state === 'paused');
  listenState.setWorking(tasks.some((t) => t.state === 'running'));
  const snap = listenState.snapshot();
  const model = trayModel(snap, tasks);
  const key = JSON.stringify([model.color, model.tooltip, model.items]);
  if (key === lastTrayKey) return;
  lastTrayKey = key;
  console.log(`[tray] state=${snap.state} mic_really_open=${snap.micReallyOpen} tasks=${tasks.length} tooltip="${model.tooltip}"`);
  tray.setImage(nativeImage.createFromBitmap(dotBitmap(model.color), { width: 16, height: 16 }));
  tray.setToolTip(model.tooltip);
  const act = (id) => () => onTrayAction(id, tasks);
  tray.setContextMenu(Menu.buildFromTemplate(model.items.map((i) => i.type === 'separator' ? i : { label: i.label, type: i.type, checked: i.checked, enabled: i.enabled !== false, click: i.id ? act(i.id) : undefined })));
}
function onTrayAction(id, tasks) {
  if (id === 'pause1h') listenState.pause(3_600_000);
  else if (id === 'resume') listenState.resume();
  else if (id === 'micoff') listenState.micOff(true);
  else if (id === 'quiet') listenState.setQuiet({ enabled: !listenState.snapshot().quiet.enabled });
  else if (id === 'privacy') globalThis.__sammyOpenConsent?.();
  else if (id === 'show' || id.startsWith('show:')) showWindow();
  else if (id.startsWith('stop:')) localJson(`/api/v3/mission/${encodeURIComponent(id.slice(5))}/cancel`, { method: 'POST', body: '{}' });
  else if (id === 'quit') { quitting = true; app.quit(); }
  refreshTray();
}

function createTray() {
  tray = new Tray(nativeImage.createFromBitmap(dotBitmap(STATE_COLOR.off), { width: 16, height: 16 }));
  tray.setToolTip('Sammy');
  tray.on('click', () => { mainWindow?.isVisible() ? mainWindow.hide() : showWindow(); });
  listenState.onChange(refreshTray);
  refreshTray();
  setInterval(refreshTray, 2000).unref?.();
}

// 18.5 — first run asks; both stay OFF until the user says yes. "Start with Windows" follows the answer (it used to be forced on).
// Now a proper screen (electron/consent.html, own window) instead of two dialogs: what Sammy can see/do, the four personal-source
// switches, mic/wake word, start with Windows. Shown once; reopenable from the tray ("Privacy and first-run choices…").
const applyLoginItem = () => { if (app.isPackaged && !process.env.SAMMY_NO_LOGIN_ITEM) app.setLoginItemSettings({ openAtLogin: listenState.snapshot().consent.startWithWindows, openAsHidden: true }); };
async function openConsent() {
  const { showConsent } = await import('./consent.mjs');
  const personal = await import(pathToFileURL(path.join(ROOT, 'brain', 'personal.js')).href);
  return showConsent({ BrowserWindow, ipcMain, dataDir: process.env.SAMMY_DATA_DIR, personal, listenState, onApplied: applyLoginItem });
}
async function firstRunConsent() {
  const { needsConsent } = await import('./consent.mjs');
  if (needsConsent({ dataDir: process.env.SAMMY_DATA_DIR, listenState })) await openConsent();
  applyLoginItem();
}
globalThis.__sammyOpenConsent = () => { openConsent().catch(() => {}); };   // lets a Settings button (via /api/first-run/reopen) reopen it

// ── Single-instance lock ────────────────────────────────────────────────
// If another Sammy process is already running, bring its window to the
// foreground and quit this duplicate. Without this, double-clicking the
// shortcut or installer would spin up a second server + window fighting
// over the same port.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    // The user launched Sammy while it was already running (e.g. from
    // Start Menu or taskbar). Bring the hidden window to the front.
    showWindow();
  });
}

app.whenReady().then(async () => {
  // ── USER DATA OUT OF THE INSTALL TREE (2026-08-25, founder-purge / P4) ────
  // Runtime state (profile.json, memory/, ui_store/, installation identity,
  // RAG snapshots) must live in the OS per-user application-data directory —
  // NOT beside the executable. Three reasons, each independently sufficient:
  //   1. PRIVACY/SECURITY: a directory inside the install tree was how a
  //      previous build shipped developer memory files to strangers; the OS
  //      data dir makes that class structurally impossible (it is outside
  //      anything electron-builder packages).
  //   2. WINDOWS CORRECTNESS: Program Files installs are read-only without
  //      elevation; a per-user agent writing next to its own .exe breaks on
  //      standard installs.
  //   3. MULTI-USER WINDOWS: %APPDATA% is per-Windows-user, so two Windows
  //      accounts get independent Sammy data for free.
  // core/dataDir.js already honors SAMMY_DATA_DIR; this only sets it, before
  // server.js (and therefore any memory module) is first imported.
  if (!process.env.SAMMY_DATA_DIR) {
    process.env.SAMMY_DATA_DIR = path.join(app.getPath('userData'), 'data');
  }
  // The real server — same file, same behavior as `npm run server`. Runs
  // in-process (not spawned) so it shares this app's lifecycle cleanly; its
  // own dotenv/env handling picks PORT the same way it always has.
  await import(pathToFileURL(path.join(ROOT, 'server.js')).href);
  serverPort = Number(process.env.PORT) || 8787;

  const up = await waitForServer(serverPort);
  if (!up) {
    // Honest failure, not a blank window pretending to load — mirrors this
    // codebase's own "never fake it" rule, just at the app-shell layer.
    const { dialog } = await import('electron');
    dialog.showErrorBox('Sammy couldn\'t start', `The Sammy server didn't come up on port ${serverPort}. Check the logs and try again.`);
    app.quit();
    return;
  }

  listenState = getListenState();
  await firstRunConsent();
  createWindow();
  createTray();
  // Force the window to the FRONT on first launch too — not just on
  // tray/activate. A demo must never start with Sammy buried.
  // (Launched by Windows at login: stay in the tray, do not pop a window in the user's face.)
  if (!app.getLoginItemSettings().wasOpenedAtLogin && !process.argv.includes('--hidden')) showWindow();
});

// Export mainWindow for integration with sammy-browser.mjs
export { mainWindow };

app.on('window-all-closed', () => { /* background service — never quit here, only via tray */ });
app.on('before-quit', () => { quitting = true; });
app.on('activate', () => { mainWindow ? showWindow() : createWindow(); });
