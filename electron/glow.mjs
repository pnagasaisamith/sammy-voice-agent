// electron/glow.mjs — "Sammy is working": a blue light that blooms around the screen edges and corners while a task runs.
//
// One transparent, click-through, always-on-top window per display. It never takes focus, never appears in the taskbar, and is
// excluded from screen capture (setContentProtection), so Sammy's own screenshots and the user's recordings never show it.
// It polls the local server (GET /api/v3/glow) a few times a second and fades in/out; if the server goes away it hides and exits.
// Started by agent/v3/glow.js. Run by hand:  electron electron/glow.mjs
import { app, BrowserWindow, screen } from 'electron';

const BASE = (process.env.SAMMY_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
const POLL_MS = 120;     // a local GET of a few hundred bytes; fast enough that "Listening" appears as you finish "Hey Sammy"
const GIVE_UP_MS = 15_000;

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
@property --a { syntax: '<angle>'; inherits: false; initial-value: 0deg; }
html, body { margin: 0; height: 100%; background: transparent; overflow: hidden; }
#glow { position: fixed; inset: 0; opacity: 0; transition: opacity .45s ease; pointer-events: none; }
#glow.on { opacity: 1; }
/* the moving ring: a rotating conic gradient, masked to a thin band at the edges, blurred into light */
.ring { position: absolute; inset: 0; padding: 7px; box-sizing: border-box;
  background: conic-gradient(from var(--a), #1a5cff, #36c6ff, #6f5bff, #1aa3ff, #1a5cff);
  -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0); -webkit-mask-composite: xor; mask-composite: exclude;
  filter: blur(6px); animation: spin 4s linear infinite; }
.ring.soft { padding: 26px; filter: blur(30px); opacity: .75; animation-duration: 6s; animation-direction: reverse; }
@keyframes spin { to { --a: 360deg; } }
/* corner blooms: breathing radial light */
.c { position: absolute; width: 46vmin; height: 46vmin; border-radius: 50%;
  background: radial-gradient(circle, rgba(60,160,255,.55) 0%, rgba(40,110,255,.22) 38%, rgba(30,80,255,0) 70%);
  animation: bloom 2.6s ease-in-out infinite; }
.tl { left: -23vmin; top: -23vmin; } .tr { right: -23vmin; top: -23vmin; animation-delay: .65s; }
.br { right: -23vmin; bottom: -23vmin; animation-delay: 1.3s; } .bl { left: -23vmin; bottom: -23vmin; animation-delay: 1.95s; }
@keyframes bloom { 0%,100% { transform: scale(.82); opacity: .55; } 50% { transform: scale(1.12); opacity: 1; } }
/* edge breath: soft inner glow along all four sides */
.edge { position: absolute; inset: 0; box-shadow: inset 0 0 70px 14px rgba(40,140,255,.55); animation: breathe 2.6s ease-in-out infinite; }
@keyframes breathe { 0%,100% { box-shadow: inset 0 0 50px 8px rgba(40,140,255,.40); } 50% { box-shadow: inset 0 0 95px 22px rgba(60,170,255,.70); } }
@media (prefers-reduced-motion: reduce) { .ring, .c, .edge { animation: none; } }
/* Sammy's pointer: light blue, medium, glides to where Sammy acts; a ripple on click, a label for typing and keys */
#cur { position: fixed; left: 0; top: 0; width: 30px; height: 30px; pointer-events: none; opacity: 0; transform: translate(-100px, -100px);
  transition: transform .26s cubic-bezier(.2,.8,.2,1), opacity .25s ease; filter: drop-shadow(0 0 6px rgba(56,189,248,.85)) drop-shadow(0 2px 3px rgba(0,0,0,.45)); z-index: 5; }
#cur.on { opacity: 1; }
#cur svg { width: 30px; height: 30px; display: block; }
#cur .tag { position: absolute; left: 24px; top: 26px; white-space: nowrap; font: 600 12px/1 'Segoe UI Variable Text','Segoe UI',system-ui,sans-serif;
  color: #04121f; background: linear-gradient(135deg,#a5e8ff,#5cc8ff); padding: 5px 9px; border-radius: 999px; box-shadow: 0 2px 10px rgba(56,189,248,.5); }
#cur .tag:empty { display: none; }
#cur .rip { position: absolute; left: -14px; top: -14px; width: 28px; height: 28px; border-radius: 50%; border: 2.5px solid #5cc8ff; opacity: 0; }
#cur.click .rip { animation: rip .55s ease-out; }
@keyframes rip { from { transform: scale(.3); opacity: 1; } to { transform: scale(2.2); opacity: 0; } }
</style></head><body><div id="glow"><div class="edge"></div><div class="ring soft"></div><div class="ring"></div>
<div class="c tl"></div><div class="c tr"></div><div class="c br"></div><div class="c bl"></div></div>
<div id="cur"><div class="rip"></div><svg viewBox="0 0 24 24"><defs><linearGradient id="cg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#b3ecff"/><stop offset="1" stop-color="#38bdf8"/></linearGradient></defs><path d="M3 2.2 L3 19.6 L7.6 15.4 L10.6 22 L13.7 20.6 L10.8 14.1 L17 14.1 Z" fill="url(#cg)" stroke="#ffffff" stroke-width="1.4" stroke-linejoin="round"/></svg><div class="tag"></div></div>
<script>window.setGlow = (on) => document.getElementById('glow').classList.toggle('on', !!on);
let curT = 0;
window.setCursor = (x, y, kind, label) => { const c = document.getElementById('cur');
  if (x == null) { c.classList.remove('on'); return; }
  c.style.transform = 'translate(' + (x - 3) + 'px,' + (y - 2) + 'px)'; c.classList.add('on');
  c.querySelector('.tag').textContent = label || (kind === 'type' ? 'Typing' : kind === 'double' ? 'Double-click' : '');
  c.classList.remove('click'); if (kind === 'click' || kind === 'double') setTimeout(() => { void c.offsetWidth; c.classList.add('click'); }, 240);
  clearTimeout(curT); curT = setTimeout(() => c.classList.remove('on'), kind === 'type' ? 4000 : 2600); };</script></body></html>`;

const wins = new Map();   // display id -> BrowserWindow

function makeWindow(d) {
  const { x, y, width, height } = d.bounds;
  const w = new BrowserWindow({
    x, y, width, height, show: false, frame: false, transparent: true, resizable: false, movable: false, focusable: false,
    skipTaskbar: true, hasShadow: false, alwaysOnTop: true, fullscreenable: false, backgroundColor: '#00000000',
    webPreferences: { backgroundThrottling: false, contextIsolation: true, nodeIntegration: false },
  });
  w.setIgnoreMouseEvents(true, { forward: false });   // clicks go straight through to the apps underneath
  w.setAlwaysOnTop(true, 'screen-saver');
  w.setVisibleOnAllWorkspaces?.(true);
  // SAMMY_GLOW_CAPTURE=1 leaves it visible to screenshots (for checking how it looks); normally it is hidden from captures.
  if (process.env.SAMMY_GLOW_CAPTURE !== '1') { try { w.setContentProtection(true); } catch { /* older Windows: visible in captures */ } }
  w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(PAGE));
  w.once('ready-to-show', () => { w.setBounds({ x, y, width, height }); });
  return w;
}

function syncDisplays() {
  const ids = new Set();
  for (const d of screen.getAllDisplays()) {
    ids.add(d.id);
    if (!wins.has(d.id)) wins.set(d.id, makeWindow(d));
    else wins.get(d.id).setBounds(d.bounds);
  }
  for (const [id, w] of wins) if (!ids.has(id)) { w.destroy(); wins.delete(id); }
}

let shown = false; let hideTimer = null;
function setGlow(on) {
  if (on === shown) return;
  shown = on;
  clearTimeout(hideTimer);
  for (const w of wins.values()) {
    if (w.isDestroyed()) continue;
    if (on) { w.showInactive(); w.setAlwaysOnTop(true, 'screen-saver'); }
    w.webContents.executeJavaScript(`window.setGlow(${on})`).catch(() => {});
  }
  // Hide the windows only after the fade-out, so nothing is left composited on screen while idle.
  if (!on) hideTimer = setTimeout(() => { for (const w of wins.values()) if (!w.isDestroyed()) w.hide(); }, 600);
}

// --- The voice HUD: public/hud.html in a small window at the bottom centre of the main screen. Same rules as the glow: never
// takes focus (typing and window switching must land where the user is), clicks pass through, hidden from screen capture.
const HUD_W = 600; const HUD_H = 480;   // the tallest card (weather with a lead line) needs ~430
let hud = null; let hudShown = false; let hudHideTimer = null; let hudSeq = -1;
function placeHud() {
  if (!hud || hud.isDestroyed()) return;
  const wa = screen.getPrimaryDisplay().workArea;
  hud.setBounds({ x: Math.round(wa.x + (wa.width - HUD_W) / 2), y: wa.y + wa.height - HUD_H - 8, width: HUD_W, height: HUD_H });
}
function makeHud() {
  hud = new BrowserWindow({
    width: HUD_W, height: HUD_H, show: false, frame: false, transparent: true, resizable: false, movable: false, focusable: false,
    skipTaskbar: true, hasShadow: false, alwaysOnTop: true, fullscreenable: false, backgroundColor: '#00000000',
    webPreferences: { backgroundThrottling: false, contextIsolation: true, nodeIntegration: false },
  });
  hud.setIgnoreMouseEvents(true, { forward: false });
  hud.setAlwaysOnTop(true, 'screen-saver');
  if (process.env.SAMMY_GLOW_CAPTURE !== '1') { try { hud.setContentProtection(true); } catch { /* older Windows */ } }
  placeHud();
  // The page polls nothing itself here: this process pushes each new state in (window.__sammyShell tells it so).
  hud.webContents.on('dom-ready', () => { hud.webContents.executeJavaScript('window.__sammyShell = true').catch(() => {}); hudSeq = -1; });
  hud.loadURL(`${BASE}/hud.html?shell=1`).catch(() => {});
}

// SAMMY_HUD_SHOTS=<folder>: save a PNG of the HUD after each change (it is hidden from screenshots, so this is how it is checked).
const SHOTS = process.env.SAMMY_HUD_SHOTS || '';
async function shoot(s) {
  if (!SHOTS || !hud || hud.isDestroyed()) return;
  await new Promise((r) => setTimeout(r, 900));
  try {
    const img = await hud.webContents.capturePage();
    const fs = await import('node:fs'); const path = await import('node:path');
    fs.mkdirSync(SHOTS, { recursive: true });
    fs.writeFileSync(path.join(SHOTS, `hud-${String(s.seq).padStart(4, '0')}-${s.phase}${s.card?.type ? '-' + s.card.type : ''}.png`), img.toPNG());
  } catch { /* diagnostics only */ }
}

function setHud(s) {
  if (!hud || hud.isDestroyed() || !s || s.seq === hudSeq) return;
  hudSeq = s.seq;
  const on = s.phase && s.phase !== 'idle';
  hud.webContents.executeJavaScript(`window.hud && window.hud(${JSON.stringify(s)})`).catch(() => {});
  clearTimeout(hudHideTimer);
  if (on && !hudShown) { placeHud(); hud.showInactive(); hud.setAlwaysOnTop(true, 'screen-saver'); hudShown = true; }
  if (!on && hudShown) hudHideTimer = setTimeout(() => { if (hud && !hud.isDestroyed()) hud.hide(); hudShown = false; }, 450);
  if (on) shoot(s);
}

// Sammy's pointer: shown on the display where Sammy acts, on top of everything, never taking clicks.
let curSeq = 0; let curLast = null; let curHide = null; let curWin = null;
function setPointer(c) {
  if (!c || c.seq === curSeq) return;
  curSeq = c.seq;
  let p = null;
  if (c.x != null && c.y != null) { try { p = screen.screenToDipPoint({ x: c.x, y: c.y }); } catch { p = { x: c.x, y: c.y }; } }
  else p = curLast && Date.now() - curLast.at < 60_000 ? curLast : screen.getCursorScreenPoint();   // typing: where Sammy last clicked, else the mouse
  curLast = { x: p.x, y: p.y, at: Date.now() };
  const d = screen.getDisplayNearestPoint(p); const w = wins.get(d.id);
  if (!w || w.isDestroyed()) return;
  if (curWin && curWin !== w && !curWin.isDestroyed()) curWin.webContents.executeJavaScript('window.setCursor(null)').catch(() => {});
  curWin = w;
  w.showInactive(); w.setAlwaysOnTop(true, 'screen-saver');
  w.webContents.executeJavaScript('window.setCursor(' + [p.x - d.bounds.x, p.y - d.bounds.y].map(Math.round).join(',') + ',' + JSON.stringify(c.kind) + ',' + JSON.stringify(c.label || '') + ')').catch(() => {});
  clearTimeout(curHide);
  curHide = setTimeout(() => { if (!shown && w && !w.isDestroyed()) w.hide(); }, c.kind === 'type' ? 4600 : 3200);
}

let lastOk = Date.now();
let busyPoll = false;
async function poll() {
  if (busyPoll) return; busyPoll = true;
  try {
    const r = await fetch(`${BASE}/api/v3/hud`, { signal: AbortSignal.timeout(2000) });
    const j = await r.json();
    lastOk = Date.now();
    setGlow(Boolean(j.glow));
    setHud(j);
    setPointer(j.cursor);
  } catch {
    setGlow(false);
    if (Date.now() - lastOk > GIVE_UP_MS) app.quit();
  } finally { busyPoll = false; }
}

app.whenReady().then(() => {
  syncDisplays(); makeHud();
  const resync = () => { syncDisplays(); placeHud(); };
  screen.on('display-added', resync); screen.on('display-removed', resync); screen.on('display-metrics-changed', resync);
  setInterval(poll, POLL_MS); poll();
});
app.on('window-all-closed', (e) => e.preventDefault?.());
// A second copy would double the light: the server only ever starts one, but guard anyway.
if (!app.requestSingleInstanceLock()) app.quit();
