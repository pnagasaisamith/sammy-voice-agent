// Phase 18: first-run consent screen (own window, own files). Shown once; reopenable from the tray menu.
// Everything is OFF until the user flips it. Answers go to: brain/personal.js (the four personal sources),
// voice/listenState.js (mic / wake word + start with Windows) and <data dir>/first-run.json (that it was shown, and when).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const CONSENT_VERSION = 1;
const stateFile = (dataDir) => path.join(dataDir, 'first-run.json');

export function readFirstRun(dataDir) { try { return JSON.parse(fs.readFileSync(stateFile(dataDir), 'utf8')); } catch { return null; } }
function writeFirstRun(dataDir, v) { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(stateFile(dataDir), JSON.stringify(v, null, 2)); }

/** Show the screen at first launch? Not if it was shown, or the user already answered the older two-question dialog. */
export function needsConsent({ dataDir, listenState }) {
  if (readFirstRun(dataDir)?.shownAt) return false;
  return !listenState.snapshot().consent.asked;
}

/** What the screen displays: each personal source with its plain description and CURRENT switch (all false on a fresh install). */
export function consentModel({ personal, listenState }) {
  const cur = personal.personalSources();
  const c = listenState.snapshot().consent;
  return {
    sources: Object.entries(personal.PERSONAL_SOURCES).map(([id, text]) => ({ id, text, on: cur[id]?.enabled === true })),
    listen: c.listen === true, startWithWindows: c.startWithWindows === true,
  };
}

/** Apply the user's answers. Only an explicit `true` turns anything on; unknown source names are ignored. */
export function applyConsent(answers, { dataDir, personal, listenState, now = Date.now() }) {
  const a = answers && typeof answers === 'object' ? answers : {};
  const src = a.sources && typeof a.sources === 'object' ? a.sources : {};
  const applied = {};
  for (const id of Object.keys(personal.PERSONAL_SOURCES)) {
    const want = src[id] === true;
    if (want !== (personal.personalSources()[id]?.enabled === true)) personal.setPersonalSource(id, want);
    applied[id] = want;
  }
  const snap = listenState.answerConsent({ startWithWindows: a.startWithWindows === true, listen: a.listen === true });
  writeFirstRun(dataDir, { shownAt: readFirstRun(dataDir)?.shownAt || now, lastAnsweredAt: now, version: CONSENT_VERSION });
  return { ok: true, sources: applied, listen: snap.consent.listen, startWithWindows: snap.consent.startWithWindows };
}

let open = null;
/** Open the screen; resolves with the applied answers when the window closes (closing without saving = everything off). */
export function showConsent({ BrowserWindow, ipcMain, dataDir, personal, listenState, parent = null, onApplied = () => {} }) {
  if (open) { try { open.win.focus(); } catch { /* gone */ } return open.done; }
  const win = new BrowserWindow({
    width: 640, height: 780, minWidth: 520, minHeight: 560, title: 'Welcome to Sammy', parent: parent || undefined, show: false,
    autoHideMenuBar: true, backgroundColor: '#07060b',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: path.join(here, 'consent-preload.cjs') },
  });
  win.removeMenu?.();
  let result = null;
  const done = new Promise((resolve) => {
    const onGet = () => consentModel({ personal, listenState });
    const onSave = (e, answers) => { if (e.sender !== win.webContents) return { ok: false }; result = applyConsent(answers, { dataDir, personal, listenState }); onApplied(result); setImmediate(() => { try { win.close(); } catch { /* gone */ } }); return result; };
    const onGetH = (e) => (e.sender === win.webContents ? onGet() : null);
    ipcMain.handle('consent:get', onGetH); ipcMain.handle('consent:save', onSave);
    win.on('closed', () => {
      ipcMain.removeHandler('consent:get'); ipcMain.removeHandler('consent:save');
      // Closed without choosing: on the FIRST run everything stays off (recorded as answered); when reopened later, leave the user's settings untouched.
      if (!result) {
        if (readFirstRun(dataDir)?.shownAt) result = { ok: true, unchanged: true };
        else { result = applyConsent({}, { dataDir, personal, listenState }); onApplied(result); }
      }
      open = null; resolve(result);
    });
  });
  open = { win, done };
  win.loadFile(path.join(here, 'consent.html')).then(() => win.show()).catch(() => { try { win.close(); } catch { /* gone */ } });
  return done;
}
