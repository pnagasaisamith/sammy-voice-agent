// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// electron/assist.mjs â€” THE SAMMY SIDE PANEL.
//
// A small always-on-top panel docked on the right edge of the screen. It loads
// public/assist.html from the running Sammy server, which does the real work:
// "Explain this" reads the screen; "Do it" runs a mission that operates the
// screen like a person.
//
//   Ctrl+Shift+Space / Win+Alt+S   start an assist session: look, say what is seen, listen, act until 	hat's all/Esc/60s silence
//   Esc (in the panel)  hide it
//
// The panel is excluded from screen capture (setContentProtection), so Sammy
// never reads or clicks its own panel â€” and, as a side effect, it will not
// appear in the user's own screenshots or screen recordings either.
//
// While a "Do it" mission runs, the panel shrinks to a small pill in the corner
// so it does not cover what Sammy is clicking.
// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
import { app, BrowserWindow, globalShortcut, screen, ipcMain } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';
import { createAssistSession } from './assistSession.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const portArg = process.argv.find((a) => a.startsWith('--sammy-port='));
const PORT = Number(portArg?.split('=')[1]) || Number(process.env.SAMMY_PORT) || 8787;
const BASE = `http://localhost:${PORT}`;
const WIDTH = 400;

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

let win = null;
let mode = 'full';

function bounds(m) {
  const wa = screen.getPrimaryDisplay().workArea;
  if (m === 'compact') return { x: wa.x + wa.width - 372, y: wa.y + wa.height - 84, width: 360, height: 72 };
  return { x: wa.x + wa.width - WIDTH - 10, y: wa.y + 10, width: WIDTH, height: wa.height - 20 };
}

function create() {
  win = new BrowserWindow({
    ...bounds('full'),
    show: false, frame: false, transparent: true, resizable: false, movable: true,
    alwaysOnTop: true, skipTaskbar: true, fullscreenable: false, maximizable: false, minimizable: false,
    title: 'Sammy Assist', backgroundColor: '#00000000',
    webPreferences: {
      contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false,
      preload: path.join(__dirname, 'assist-preload.cjs'),
    },
  });
  win.setAlwaysOnTop(true, 'floating');
  win.setContentProtection(true);
  win.loadURL(`${BASE}/assist.html`);
  // Started alongside the server, so the first load can beat it: keep trying.
  win.webContents.on('did-fail-load', () => setTimeout(() => win?.loadURL(`${BASE}/assist.html`), 2000));
  win.on('close', (e) => { if (!app.isQuitting) { e.preventDefault(); win.hide(); } });
}

// Show WITHOUT taking focus: the screen being explained must still be the one
// in front, and the user's cursor stays where it was.
function reveal() {
  if (!win) return;
  win.setBounds(bounds(mode));
  if (!win.isVisible()) win.showInactive();
  win.moveTop();
}

function send(req) {
  if (!win) return;
  reveal();
  const run = () => win.webContents.executeJavaScript(`window.sammyAssist && window.sammyAssist(${JSON.stringify(req)})`).catch(() => {});
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', run); else run();
}

ipcMain.on('assist:mode', (_e, m) => {
  if (!win) return;
  if (m === 'hide') { win.hide(); return; }
  if (m === 'compact' || m === 'full') { mode = m; win.setBounds(bounds(m)); }
});
ipcMain.on('assist:focus', () => { if (win) { win.show(); win.focus(); } });

// ── Assist session (Phase 16): hotkey → see → listen → act → … → end ─────────
const session = createAssistSession();
const hotkeys = { registered: [], failed: [] };
const panelBusy = () => win.webContents.executeJavaScript(`!!document.getElementById('doit')?.disabled`).catch(() => false);

async function runEffects(effects) {
  for (const e of effects) {
    console.log('[assist] effect:', e.type, e.text || e.reason || '');
    if (e.type === 'see') {
      reveal();
      let line = '';
      try {
        const r = await fetch(`${BASE}/api/v3/assist/explain`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: 'In ONE short sentence: what is on the screen right now?' }), signal: AbortSignal.timeout(60_000) }).then((x) => x.json());
        line = r.ok ? String(r.answer || '') : '';
        if (!r.ok) send({ kind: 'show', text: r.error || 'I could not read the screen.' });
      } catch { send({ kind: 'show', text: 'I could not reach Sammy — is it running?' }); }
      if (line) send({ kind: 'show', text: `**I see:** ${line.split('\n')[0]}` });
      await runEffects(session.seen(line));
    } else if (e.type === 'listen') {
      armEsc(true);
      if (win?.isVisible()) win.webContents.executeJavaScript(`document.getElementById('input')?.focus()`).catch(() => {});
    } else if (e.type === 'do') {
      send({ kind: 'do', text: e.text });
    } else if (e.type === 'end') {
      armEsc(false);
      if (win?.isVisible() && !(await panelBusy())) win.hide();
      console.log(`[assist] session ended: ${e.reason}`);
    }
  }
}

let escArmed = false;
function armEsc(on) {
  if (on === escArmed) return;
  escArmed = on;
  if (on) globalShortcut.register('Escape', () => runEffects(session.esc())); else globalShortcut.unregister('Escape');
}

const startSession = () => runEffects(session.start());

// Poll the panel: a task typed straight into the panel counts as "acting"; when it finishes we go back to listening.
setInterval(async () => {
  if (!win || (session.state !== 'listening' && session.state !== 'acting')) return;
  const busy = await panelBusy();
  if (busy && session.state === 'listening') session.hear('(typed in the panel)');
  else if (!busy && session.state === 'acting') await runEffects(session.taskDone());
  await runEffects(session.tick());
}, 1000).unref();

async function pollInbox() {
  try {
    const r = await fetch(`${BASE}/api/v3/assist/inbox`, { signal: AbortSignal.timeout(3000) });
    const j = await r.json();
    const q = j?.request;
    if (q) {
      // While a session is live, spoken/typed sentences go through it ("that's all" ends it; extra ones queue).
      if (q.kind === 'do' && (session.state === 'listening' || session.state === 'acting')) await runEffects(session.hear(q.text));
      else if (q.kind === 'explain' && session.state === 'idle') await startSession();
      else send(q);
    }
  } catch { /* server not up yet, or restarting */ }
  setTimeout(pollInbox, 1200);
}

function registerHotkey(accel) {
  let ok = false;
  try { ok = globalShortcut.register(accel, startSession); } catch { ok = false; }
  (ok ? hotkeys.registered : hotkeys.failed).push(accel);
  return ok;
}

app.whenReady().then(() => {
  create();
  registerHotkey('Control+Shift+Space');
  registerHotkey('Super+Alt+S');   // Windows reserves some Win+Alt keys: if refused, it is listed in `failed` below
  console.log(`[assist] hotkeys registered: ${hotkeys.registered.join(', ') || 'none'}; refused by Windows: ${hotkeys.failed.join(', ') || 'none'}`);
  screen.on('display-metrics-changed', () => { if (win?.isVisible()) win.setBounds(bounds(mode)); });
  pollInbox();
});

app.on('before-quit', () => { app.isQuitting = true; });
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', (e) => e.preventDefault()); // stays resident for the hotkey


