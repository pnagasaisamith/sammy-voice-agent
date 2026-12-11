// electron/sammy-browser.mjs — SAMMY BROWSER.
//
// Sammy's own desktop browser: Chromium (via Electron) with tabs, an address
// bar and Sammy built in on the right. Every tab is a real page that Sammy
// controls through the DevTools protocol on SAMMY_CDP_PORT (9222) — the same
// channel all of Sammy's browser tools use — so "do it" works on whatever you
// have open, across many steps.
//
//   electron electron/sammy-browser.mjs [url]
//
// Shortcuts: Ctrl+T new tab, Ctrl+W close, Ctrl+L address bar, Ctrl+Tab next,
// F5 reload, Alt+Left/Right back/forward, Ctrl+Shift+S toggle Sammy, Ctrl+Shift+Space talk.

import { registerManualFix } from './manualFix.mjs';
import { app, BrowserWindow, BrowserView, ipcMain, Menu, dialog, shell, session,clipboard, safeStorage } from 'electron';
import { autofillChoice, isEmail, profileFields } from './profile-login.mjs';
import { randomUUID } from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import os from 'os';
import { spawn } from 'child_process';
import {
  createVisitTracker, readDownloadRecords, restoreSession, serializeSession, writeDownloadRecordsAtomic,
} from './browser-persistence.mjs';
// Integrated mode (reuse the desktop app's window) is opt-in: importing main.mjs boots the whole Sammy server + its own window,
// which crashed standalone launches (exit 0xC0000005). Set SAMMY_INTEGRATED=1 to enable it.
let mainWindow = null;
if (process.env.SAMMY_INTEGRATED === '1') ({ mainWindow } = await import('./main.mjs'));

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMMY = process.env.SAMMY_URL || 'http://localhost:8787';
const HOME = `${SAMMY}/newtab.html`;

// YouTube serves video ads from the same hosts as the video, so network
// blocking cannot remove them: skip/fast-forward them in the page instead.
const YT_ADS = `(() => { if (window.__sammyAds) return; window.__sammyAds = 1;
  // Ad slots in the page (feed, sidebar, banner, image overlays) are hidden outright.
  const st = document.createElement('style');
  st.textContent = '#player-ads,ytd-ad-slot-renderer,ytd-in-feed-ad-layout-renderer,ytd-banner-promo-renderer,ytd-promoted-sparkles-web-renderer,ytd-companion-slot-renderer,ytd-display-ad-renderer,ytd-statement-banner-renderer,.ytp-ad-overlay-container,.ytp-ad-image-overlay,ytd-merch-shelf-renderer{display:none!important}';
  (document.head || document.documentElement).appendChild(st);
  const isSkip = (el) => /\\bskip\\b/i.test((el.innerText || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.className && el.className.baseVal === undefined ? el.className : ''));
  setInterval(() => {
    const p = document.querySelector('.html5-video-player'); if (!p) return;
    const v = p.querySelector('video');
    // Any Skip control inside the player's ad UI, whatever YouTube calls it this month.
    p.querySelectorAll('.video-ads button, .video-ads [role=button], .ytp-ad-module button, [class*="skip"] button, button[class*="skip"], [id^="skip-button"]').forEach((b) => { if (isSkip(b) && b.offsetParent) b.click(); });
    const inAd = p.classList.contains('ad-showing') || p.classList.contains('ad-interrupting');
    if (v && inAd) { if (!v.dataset.sammyAd) { v.dataset.sammyAd = '1'; v.dataset.sammyMuted = v.muted ? '1' : ''; } v.muted = true; v.playbackRate = 16; if (isFinite(v.duration) && v.duration > 0) v.currentTime = v.duration; }
    else if (v && v.dataset.sammyAd) { delete v.dataset.sammyAd; v.muted = v.dataset.sammyMuted === '1'; v.playbackRate = 1; if (v.paused) v.play().catch(() => {}); }
  }, 250); })();`;
let TOP = 82;            // tab strip + toolbar (+ bookmarks bar) height (px); the shell reports it through shell:layout
let PANEL = 380;         // Sammy panel width (resizable, 300-640)
let RAIL = 0;            // optional sidebar width
let overlayHidden = false;  // true while a shell popover is open over a still picture of the page

app.commandLine.appendSwitch('remote-debugging-port', String(process.env.SAMMY_CDP_PORT || 9222));
if (process.env.SAMMY_HOST_RULES) app.commandLine.appendSwitch('host-resolver-rules', process.env.SAMMY_HOST_RULES);   // test hook only
// A covered or background window must keep rendering and accepting automation (Sammy works while you use other apps).
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
// "Play X" is the user asking out loud. Without this the player sat paused waiting for a click, the command was reported
// as failed and re-planned for ~55 s (seen 2026-12-03).
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.setName('Sammy Browser');
app.setPath('userData', process.env.SAMMY_BROWSER_DATA || path.join(process.env.LOCALAPPDATA || app.getPath('appData'), 'Sammy', 'SammyBrowser'));   // SAMMY_BROWSER_DATA: test isolation only
if (!app.requestSingleInstanceLock()) app.quit();
// Sites see a normal Chrome. With "SammyBrowser/.." and "Electron/.." in the user agent, Google refuses sign-in ("this browser
// may not be secure") and other logins misbehave (2026-12-07: "I can't login with my profile").
const CHROME_UA = () => app.userAgentFallback.replace(/\s(?:SammyBrowser|Sammy Browser|Electron)\/\S+/g, '');
app.userAgentFallback = CHROME_UA();

let win = null;
let panelOpen = false;
let nextId = 1;
const tabs = [];
let active = null;
let blocker = null;                      // ad/tracker engine (set once it loads)
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const blockingOn = (u) => !allow.get().includes(hostOf(u));
const closed = [];
// Extensions: unpacked Chrome extensions in <profile>\extensions\<name>\ are loaded at start.
// Electron supports a SUBSET of the Chrome extension APIs (content scripts, storage, tabs basics,
// popups); network-blocking and some MV3 APIs are not available. Failures are listed, not hidden.
const EXT_DIR = () => path.join(app.getPath('userData'), 'extensions');
const extensionsLoaded = [];
async function loadExtensions(ses) {
  const dir = EXT_DIR(); fs.mkdirSync(dir, { recursive: true });
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!d.isDirectory()) continue; const p = path.join(dir, d.name);
    if (!fs.existsSync(path.join(p, 'manifest.json'))) { extensionsLoaded.push({ name: d.name, path: p, error: 'no manifest.json in this folder' }); continue; }
    try { const e = await ses.loadExtension(p, { allowFileAccess: false }); extensionsLoaded.push({ id: e.id, name: e.name, version: e.version, path: p }); }
    catch (err) { extensionsLoaded.push({ name: d.name, path: p, error: String(err?.message || err).slice(0, 160) }); }
  }
}          // recently closed tab URLs (Ctrl+Shift+T)
const downloads = [];       // { id, name, url, path, received, total, state, item? }
const byWcId = (id) => tabs.find((t) => t.view.webContents.id === id);

const looksLikeUrl = (s) => /^[a-z]+:\/\//i.test(s) || /^localhost(:\d+)?(\/|$)/i.test(s) || /^[^\s]+\.[a-z]{2,}(\/|:|$)/i.test(s);
const toUrl = (s) => {
  const t = String(s || '').trim();
  if (!t) return HOME;
  if (/^[a-z]+:\/\//i.test(t) || /^(about|data|blob):/i.test(t)) return t;
  if (/^[a-z]:[\\/]/i.test(t) || /^\\\\/.test(t)) return 'file:///' + t.replace(/\\/g, '/'); // a file opened from Explorer
  if (looksLikeUrl(t)) return 'https://' + t;
  return (SEARCH_URL[settings.searchEngine] || SEARCH_URL.google) + encodeURIComponent(t);
};

function contentBounds() {
  const [w, h] = win.getContentSize();
  return { x: RAIL, y: TOP, width: Math.max(200, w - RAIL - (panelOpen ? PANEL : 0)), height: Math.max(100, h - TOP) };
}
// A video in HTML full screen gets the whole window; Esc (page exits) restores.
let pageFullscreen = false;
const layout = () => {
  if (!active || !win) return;
  if (pageFullscreen) { const [w, h] = win.getContentSize(); active.view.setBounds({ x: 0, y: 0, width: w, height: h }); }
  else if (overlayHidden) active.view.setBounds({ x: RAIL, y: TOP, width: 0, height: 0 });
  else active.view.setBounds(contentBounds());
};

const tabGroups = new Map();   // id -> { id, name, color }; tabs carry groupId. Not saved across restarts.
const GROUP_COLORS = ['#5EC8FF', '#FF5A6E', '#3CE0A0', '#F2B24C', '#B48CFF', '#9AA3B5'];
const pruneGroups = () => { for (const id of [...tabGroups.keys()]) if (!tabs.some((t) => t.groupId === id)) tabGroups.delete(id); };
const pinFirst = () => tabs.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));   // stable: pinned tabs stay at the left
function joinGroup(t, gid) {
  t.groupId = gid || null; if (gid) { const i = tabs.indexOf(t); tabs.splice(i, 1); let last = -1; tabs.forEach((x, k) => { if (x.groupId === gid) last = k; }); tabs.splice(last >= 0 ? last + 1 : i, 0, t); }
  pinFirst(); pruneGroups(); push();
}
function snapshot() {
  return {
    panelOpen,
    profile: { id: profile.id, name: profile.name },
    active: active?.id ?? null,
    tabs: tabs.map((t) => {
      const wc = t.view.webContents;
      return { id: t.id, group: t.groupId ? (tabGroups.get(t.groupId) || null) : null, pinned: !!t.pinned, muted: !!wc.audioMuted, asleep: !!t.asleep, title: (t.asleep ? t.sleepTitle : wc.getTitle()) || 'New tab', url: wc.getURL(), starred: bookmarks.get().some((b) => b.url === wc.getURL()), loading: wc.isLoading(), favicon: t.favicon || '', blocked: t.blocked || 0, audible: wc.isCurrentlyAudible(),
        canBack: wc.canGoBack(), canForward: wc.canGoForward() };
    }),
  };
}
let pushT = null;
// SETTINGS (global). Every key here has a real effect in this file; the Settings page edits them
// through the bridge below. Unknown keys are rejected, values are validated.
const SETTINGS_DEFAULTS = {
  searchEngine: 'google',            // google | duckduckgo | bing | brave
  startup: 'restore',                // restore | newtab | picker
  theme: 'carbon',                   // carbon (default) | ember | graphite | aurora | midnight | pure-black | deep-navy | contrast | minimal | light | any id in public/sammy-themes.json
  accent: '#5EC8FF', density: 'comfortable', fontScale: 1, motion: 'full',   // motion: full | reduced
  adblockEnabled: true, downloadDir: '', sleepTabs: true, closeOnLastTab: false,
  heySammy: true, speakReplies: true, offerToSavePasswords: true,
};
const SETTING_RULES = {
  searchEngine: (v) => ['google', 'duckduckgo', 'bing', 'brave'].includes(v),
  startup: (v) => ['restore', 'newtab', 'picker'].includes(v),
  theme: (v) => typeof v === 'string' && (['carbon', 'ember', 'graphite', 'aurora', 'midnight', 'pure-black', 'deep-navy', 'contrast', 'minimal', 'light'].includes(v) || extraThemeIds().includes(v)),
  accent: (v) => /^#[0-9a-f]{6}$/i.test(v), density: (v) => ['comfortable', 'compact'].includes(v),
  fontScale: (v) => typeof v === 'number' && v >= 0.85 && v <= 1.4, motion: (v) => ['full', 'reduced'].includes(v),
  heySammy: (v) => typeof v === 'boolean', speakReplies: (v) => typeof v === 'boolean', offerToSavePasswords: (v) => typeof v === 'boolean',
  adblockEnabled: (v) => typeof v === 'boolean', sleepTabs: (v) => typeof v === 'boolean', closeOnLastTab: (v) => typeof v === 'boolean',
  downloadDir: (v) => typeof v === 'string' && (v === '' || (path.isAbsolute(v) && fs.existsSync(v))),
};
const SEARCH_URL = { google: 'https://www.google.com/search?q=', duckduckgo: 'https://duckduckgo.com/?q=', bing: 'https://www.bing.com/search?q=', brave: 'https://search.brave.com/search?q=' };
// Extra themes (e.g. picked from 21st.dev) live in public/sammy-themes.json — one source of truth for every page.
const extraThemeIds = () => { try { return JSON.parse(fs.readFileSync(path.join(here, '..', 'public', 'sammy-themes.json'), 'utf8')).themes.map((t) => String(t.id)).filter((id) => /^[a-z0-9-]{2,30}$/.test(id)); } catch { return []; } };
let settings = { ...SETTINGS_DEFAULTS };
const SETTINGS_FILE = () => path.join(app.getPath('userData'), 'settings.json');
function loadSettings() { try { const s = JSON.parse(fs.readFileSync(SETTINGS_FILE(), 'utf8')); for (const k of Object.keys(SETTINGS_DEFAULTS)) if (k in s && SETTING_RULES[k](s[k])) settings[k] = s[k]; } catch { /* defaults */ } }
const saveSettings = () => fs.promises.writeFile(SETTINGS_FILE(), JSON.stringify(settings)).catch(() => {});
// Sammy's own home page cannot read settings itself (it has no bridge), so the browser tells it the look.
const themeJS = () => `(() => { const r = document.documentElement; r.dataset.theme = ${JSON.stringify(settings.theme)}; r.dataset.motion = ${JSON.stringify(settings.motion)}; r.style.setProperty('--sammy-accent', ${JSON.stringify(settings.accent)}); window.dispatchEvent(new Event('sammy-theme')); })()`;
const isNewtab = (u) => /\/newtab\.html$/.test(String(u || '').split('?')[0]);
function themeNewtabs() { for (const t of tabs) { const wc = t.view.webContents; if (isNewtab(wc.getURL())) wc.executeJavaScript(themeJS()).catch(() => {}); } }
function setSetting(key, value) {
  if (!Object.hasOwn(SETTINGS_DEFAULTS, key) || typeof SETTING_RULES[key] !== 'function' || !SETTING_RULES[key](value)) return { ok: false, error: 'invalid setting' };
  settings[key] = value; saveSettings(); win?.webContents.send('settings', settings); themeNewtabs(); return { ok: true, settings };
}

// PROFILES. Each profile is a genuine Chromium session (own cookies, logins, storage, cache) plus its own
// history, bookmarks, permissions, ad-block exceptions and open tabs. 'default' ("Personal") keeps the
// original data location and session so nothing already saved is lost; others live under profiles/<id>/
// with partition "persist:p-<id>". Switching saves this profile's tabs, closes them and opens the other's.
const REGISTRY = () => path.join(app.getPath('userData'), 'profiles.json');
const profile = { id: 'default', name: 'Personal' };
let profileList = [{ id: 'default', name: 'Personal' }];
const profileDir = () => {
  if (profile.id === 'default') return app.getPath('userData');
  if (profile.id === 'guest') return guest.dir;
  const d = path.join(app.getPath('userData'), 'profiles', profile.id); fs.mkdirSync(d, { recursive: true }); return d;
};
// Guest mode: a throwaway profile — in-memory session, temp folder, gone when you leave it or quit.
const guest = { token: '', dir: '' };
const partitionFor = (id) => (id === 'default' ? undefined : id === 'guest' ? 'guest-' + guest.token : 'persist:p-' + id);
const sessionFor = (id) => (id === 'default' ? session.defaultSession : id === 'guest' ? session.fromPartition('guest-' + guest.token) : session.fromPartition('persist:p-' + id));
function endGuest() { if (guest.dir) { try { fs.rmSync(guest.dir, { recursive: true, force: true }); } catch { /* ok */ } } guest.token = ''; guest.dir = ''; }
let hookDownloads = null;   // set once the download list is ready (see app.whenReady)

// History and bookmarks: local JSON in the browser profile, matched locally for suggestions.
const store = (name, fallback) => { const p = () => path.join(profileDir(), name);
  let v = fallback; let t = null;
  return { load() { try { v = JSON.parse(fs.readFileSync(p(), 'utf8')); } catch { v = fallback; } return v; },
    get: () => v, set(n) { v = n; clearTimeout(t); t = setTimeout(() => fs.promises.writeFile(p(), JSON.stringify(v)).catch(() => {}), 500); } }; };
const allow = store('adblock-allow.json', []);   // hosts where blocking is OFF (site exceptions)
const history = store('history.json', []);       // [{ url, title, at, n }]
const bookmarks = store('bookmarks.json', []);   // [{ url, title, at }]
function remember(url, title) {
  if (!/^https?:/.test(url) || /\/newtab\.html$/.test(url)) return;
  const h = history.get().filter((x) => x.url !== url);
  const old = history.get().find((x) => x.url === url);
  h.unshift({ url, title: title || old?.title || url, at: Date.now(), n: (old?.n || 0) + 1 });
  history.set(h.slice(0, 3000));
}
function updateHistoryTitle(url, title) {
  if (!title || !/^https?:/.test(url) || /\/newtab\.html$/.test(url)) return;
  const h = history.get();
  const entry = h.find((x) => x.url === url);
  if (!entry || entry.title === title) return;
  history.set(h.map((x) => x === entry ? { ...x, title } : x));
}
const visitTracker = createVisitTracker(remember, updateHistoryTitle);

// Session restore: open tabs are saved as they change and reopened on the next start.
const SESSION = () => path.join(profileDir(), 'session.json');
let saveT = null;
const saveSession = () => { clearTimeout(saveT); saveT = setTimeout(() => {
  const sessionState = serializeSession(tabs.map((t) => ({ url: t.view.webContents.getURL() })), tabs.indexOf(active));
  fs.promises.writeFile(SESSION(), JSON.stringify(sessionState)).catch((error) => {
    console.error('[sammy-browser] failed to persist browser session:', error?.message || error);
  });
}, 800); };
const push = () => { clearTimeout(pushT); pushT = setTimeout(() => { if (win && !win.isDestroyed()) win.webContents.send('tabs', snapshot()); }, 30); saveSession(); };

let startingUp = true;   // while true, restored (sleeping) tabs are not woken by selection
function newTab(url = HOME, activate = true, byUser = false, sleep = false) {
  if (byUser && panelOpen) togglePanel(false);        // a tab the user opened: the panel gets out of the way until tapped again
  const view = new BrowserView({ webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false, partition: partitionFor(profile.id), preload: path.join(here, 'sammy-page-preload.cjs') } });
  const t = { id: nextId++, view, blocked: 0, favicon: '' };
  tabs.push(t);
  const wc = view.webContents;
  // Links that open a new window (and Sammy's own new-tab requests) become tabs.
  // Phase 22: window.open(url, '_blank', 'sammy-background') = a task's tab: opened behind, the user's current tab and focus stay put.
  wc.setWindowOpenHandler(({ url: u, features }) => { newTab(u, !/\bsammy-background\b/.test(features || '')); return { action: 'deny' }; });
  for (const ev of ['did-navigate-in-page', 'did-start-loading', 'did-stop-loading', 'audio-state-changed']) wc.on(ev, push);
  wc.on('did-navigate', (_event, url) => {
    t.blocked = 0; t.favicon = '';
    visitTracker.didNavigate(t, url, '');
    push();
  });
  wc.on('did-navigate-in-page', (_event, url) => visitTracker.didNavigateInPage(t, url, ''));
  wc.on('page-title-updated', (_event, title) => {
    visitTracker.titleUpdated(t, wc.getURL(), title);
    push();
  });
  wc.on('page-favicon-updated', (_, icons) => { t.favicon = icons.find((u) => /^https?:/.test(u)) || ''; push(); });
  wc.on('found-in-page', (_, r) => { if (active === t) win.webContents.send('find-result', { n: r.activeMatchOrdinal, of: r.matches }); });
  wc.on('focus', () => { if (active !== t) select(t.id); });
  // Right-click menu: what a browser user expects, plus Sammy.
  wc.on('context-menu', (_e, p) => {
    const sel = (p.selectionText || '').trim(); const items = [];
    if (p.linkURL) items.push({ label: 'Open link in new tab', click: () => newTab(p.linkURL, false) }, { label: 'Copy link address', click: () => clipboard.writeText(p.linkURL) }, { type: 'separator' });
    if (p.mediaType === 'image' && p.srcURL) items.push({ label: 'Open image in new tab', click: () => newTab(p.srcURL, false) }, { label: 'Save image as…', click: () => wc.downloadURL(p.srcURL) }, { label: 'Copy image address', click: () => clipboard.writeText(p.srcURL) }, { type: 'separator' });
    if (sel) items.push({ label: 'Copy', role: 'copy' }, { label: `Search “${sel.slice(0, 28)}${sel.length > 28 ? '…' : ''}”`, click: () => newTab((SEARCH_URL[settings.searchEngine] || SEARCH_URL.google) + encodeURIComponent(sel), true) }, { label: 'Ask Sammy about this', click: () => { togglePanel(true); win.webContents.send('ask-sammy', sel.slice(0, 1500)); } }, { type: 'separator' });
    if (p.isEditable) items.push({ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }, { type: 'separator' });
    items.push({ label: 'Back', enabled: wc.canGoBack(), click: () => wc.goBack() }, { label: 'Forward', enabled: wc.canGoForward(), click: () => wc.goForward() }, { label: 'Reload', click: () => wc.reload() }, { type: 'separator' },
      { label: 'Ask Sammy about this page', click: () => { togglePanel(true); win.webContents.send('ask-sammy', '', true); } },
      { label: 'Bookmark this page', click: () => win.webContents.send('bookmark') },
      { label: 'Inspect', click: () => wc.inspectElement(p.x, p.y) });
    Menu.buildFromTemplate(items).popup({ window: win });
  });
  wc.on('enter-html-full-screen', () => { pageFullscreen = true; win.setFullScreen(true); layout(); });
  wc.on('leave-html-full-screen', () => { pageFullscreen = false; win.setFullScreen(false); layout(); });
  // Cosmetic filtering: hide the ad boxes / banners / cookie nags that the network blocker cannot
  // remove. Pure CSS injection (no preload scripts), re-run once after the page settles for lazy ads.
  const cosmetic = async (second) => {
    if (!blocker || wc.isDestroyed()) return;
    const url = wc.getURL(); if (!/^https?:/.test(url) || !blockingOn(url)) return;
    // YouTube: its ads are handled by the dedicated skipper; running cosmetic filtering on it crashed Electron (0xC0000005) when its page loaded at startup.
    if (/(^|\.)youtube(-nocookie)?\.com$/.test(hostOf(url))) return;
    try {
      const { parse } = await import('tldts-experimental'); const p = parse(url);
      const base = { url, hostname: p.hostname || '', domain: p.domain || p.hostname || '', classes: [], ids: [], hrefs: [], getInjectionRules: false, getExtendedRules: false };
      let dom = { classes: [], ids: [], hrefs: [] };
      if (second !== 'base') dom = await wc.executeJavaScript(`(() => { const cl = new Set(), id = new Set(), hr = new Set();
        for (const e of document.querySelectorAll('[class],[id],a[href]')) { e.classList && e.classList.forEach((x) => cl.size < 4000 && cl.add(x)); if (e.id && id.size < 4000) id.add(e.id); const h = e.getAttribute && e.getAttribute('href'); if (h && hr.size < 3000) hr.add(h); }
        return { classes: [...cl], ids: [...id], hrefs: [...hr] }; })()`);
      const r = blocker.getCosmeticsFilters({ ...base, ...dom, getBaseRules: second === 'base', getRulesFromDOM: second !== 'base', getRulesFromHostname: second === 'base' });
      if (r?.styles) {
        // One selector the engine can't parse would void its whole rule block in CSS, so each
        // selector goes in on its own (constructable stylesheet: not blocked by a page's CSP).
        const blocks = r.styles.split('}').map((s) => s.trim()).filter(Boolean).map((s) => { const i = s.lastIndexOf('{'); return i > 0 ? [s.slice(0, i).split(/,\s*\n/).map((x) => x.trim()).filter(Boolean), s.slice(i + 1).trim()] : null; }).filter(Boolean);
        wc.executeJavaScript(`(() => { try { const sh = new CSSStyleSheet(); let ok = 0;
          for (const [sels, decl] of ${JSON.stringify(blocks)}) for (const s of sels) { try { sh.insertRule(s + '{' + decl + '}'); ok++; } catch (e) {} }
          document.adoptedStyleSheets = [...document.adoptedStyleSheets, sh]; return ok; } catch (e) { return 0; } })()`).catch(() => {});
      }
    } catch { /* a page we cannot inspect is left alone */ }
  };
  wc.on('dom-ready', () => { if (isNewtab(wc.getURL())) wc.executeJavaScript(themeJS()).catch(() => {}); });
  wc.on('dom-ready', () => { cosmetic('base'); setTimeout(() => cosmetic('dom'), 400); setTimeout(() => cosmetic('dom'), 2500); });
  wc.on('dom-ready', () => { if (/^https:\/\/(www\.|m\.)?youtube\.com\//.test(wc.getURL())) wc.executeJavaScript(YT_ADS).catch(() => {}); });
  if (sleep && /^https?:/.test(url)) {                      // a restored tab: shown by title, loaded when woken
    t.asleep = toUrl(url); t.sleepTitle = (history.get().find((h) => h.url === url) || {}).title || url; wc.loadURL('about:blank').catch(() => {});
  } else wc.loadURL(toUrl(url)).catch(() => {});
  if (activate || !active) select(t.id); else push();
  return t;
}

// Memory Saver: a tab nobody has looked at for 10 minutes (not playing sound, not loading)
// is unloaded; its title stays in the strip and it reloads when selected.
const SLEEP_AFTER_MS = 10 * 60_000;
function sleepIdleTabs() {
  if (!settings.sleepTabs) return;
  for (const t of tabs) {
    if (t === active || t.asleep) continue;
    const wc = t.view.webContents; const u = wc.getURL();
    if (!/^https?:/.test(u) || /\/newtab\.html$/.test(u) || wc.isCurrentlyAudible() || wc.isLoading() || Date.now() - (t.lastActive || 0) < (Number(process.env.SAMMY_SLEEP_MS) || SLEEP_AFTER_MS)) continue;
    t.asleep = u; t.sleepTitle = wc.getTitle(); wc.loadURL('about:blank').catch(() => {}); push();
  }
}
setInterval(sleepIdleTabs, 60_000).unref?.();
function select(id) {
  const t = tabs.find((x) => x.id === id);
  if (!t || !win) return;
  if (active && active !== t) win.removeBrowserView(active.view);
  active = t; t.lastActive = Date.now();
  if (t.asleep && !startingUp) { const u = t.asleep; t.asleep = null; t.view.webContents.loadURL(u).catch(() => {}); }
  win.addBrowserView(t.view);
  layout();
  push();
}

function closeTab(id) {
  const i = tabs.findIndex((x) => x.id === id);
  if (i < 0) return;
  const [t] = tabs.splice(i, 1);
  const u = t.view.webContents.getURL(); if (u && !/\/newtab\.html$/.test(u)) { closed.push(u); if (closed.length > 25) closed.shift(); }
  if (active === t) { win.removeBrowserView(t.view); active = null; }
  const wc = t.view.webContents;
  (wc.close || wc.destroy).call(wc);
  if (!tabs.length) newTab(HOME);
  else if (!active) select(tabs[Math.min(i, tabs.length - 1)].id);
  else push();
}

function togglePanel(open = !panelOpen) { panelOpen = open; layout(); push(); }

// Site permissions, remembered like every real browser: ask ONCE per site and
// permission, keep the answer (Allow or Block) in the profile, never ask again
// until the user resets it from the menu. Concurrent requests for the same thing
// share one prompt instead of stacking dialogs.
const permStore = store('permissions.json', {});     // { "origin|permission": true|false }
const pendingAsk = new Map();                        // key -> Promise<boolean>
const AUTO_OK = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock', 'window-management', 'sensors']);
const permKey = (origin, permission, details) => {
  const media = Array.isArray(details?.mediaTypes) && details.mediaTypes.length ? ':' + [...details.mediaTypes].sort().join('+') : '';
  return `${origin}|${permission}${media}`;
};
const originOf = (u) => { try { return new URL(u).origin; } catch { return String(u || ''); } };
const WHAT = { media: 'your camera or microphone', geolocation: 'your location', notifications: 'to show notifications', 'clipboard-read': 'to read your clipboard', midi: 'MIDI devices', 'display-capture': 'to share your screen', 'idle-detection': 'to see when you are idle' };

function ask(origin, permission, details) {
  const key = permKey(origin, permission, details);
  const saved = permStore.get()[key];
  if (saved !== undefined) return Promise.resolve(saved);
  if (pendingAsk.has(key)) return pendingAsk.get(key);
  const what = permission === 'media' && details?.mediaTypes?.length
    ? details.mediaTypes.map((m) => (m === 'video' ? 'your camera' : 'your microphone')).join(' and ')
    : WHAT[permission] || permission;
  const p = dialog.showMessageBox(win, {
    type: 'question', buttons: ['Allow', 'Block'], defaultId: 0, cancelId: 1, noLink: true,
    title: 'Sammy Browser', message: `${origin} wants to use ${what}`,
    detail: 'Your choice is remembered for this site. You can reset it from the menu (Reset site permissions).',
  }).then((r) => { const ok = r.response === 0; permStore.set({ ...permStore.get(), [key]: ok }); return ok; })
    .catch(() => false).finally(() => pendingAsk.delete(key));
  pendingAsk.set(key, p);
  return p;
}

function permissions(ses) {
  permStore.load();
  // "Has this been allowed?" checks (navigator.permissions, enumerateDevices): answer from memory, never prompt.
  ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
    if (win && wc === win.webContents) return permission === 'media';
    if (AUTO_OK.has(permission)) return true;
    return permStore.get()[permKey(originOf(requestingOrigin || details?.requestingUrl), permission, details)] === true;
  });
  ses.setPermissionRequestHandler((wc, permission, cb, details) => {
    if (win && wc === win.webContents) return cb(permission === 'media');   // Sammy's own panel: voice
    if (AUTO_OK.has(permission)) return cb(true);
    ask(originOf(details?.requestingUrl || wc.getURL()), permission, details).then(cb);
  });
}

function menu() {
  const tab = (fn) => () => { if (active) fn(active.view.webContents); };
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: 'Sammy Browser', submenu: [
    { label: 'New tab', accelerator: 'CmdOrCtrl+T', click: () => { newTab(HOME, true, true); win.webContents.send('focus-address'); } },
    { label: 'New guest window (private)', accelerator: 'CmdOrCtrl+Shift+N', click: () => switchProfile('guest') },
    { label: 'Who is using Sammy? (profiles)', accelerator: 'CmdOrCtrl+Shift+M', click: () => newTab(SAMMY + '/profiles.html', true, true) },
    { label: 'Print…', accelerator: 'CmdOrCtrl+P', click: () => active?.view.webContents.print() },
    { label: 'History', accelerator: 'CmdOrCtrl+H', click: () => newTab(SAMMY + '/history.html', true, true) },
    { label: 'Bookmarks', accelerator: 'CmdOrCtrl+Shift+O', click: () => newTab(SAMMY + '/bookmarks.html', true, true) },
    { label: 'Close tab', accelerator: 'CmdOrCtrl+W', click: () => active && closeTab(active.id) },
    { label: 'Address bar', accelerator: 'CmdOrCtrl+L', click: () => { win.webContents.focus(); win.webContents.send('focus-address'); } },
    { label: 'Next tab', accelerator: 'CmdOrCtrl+Tab', click: () => { if (tabs.length > 1) select(tabs[(tabs.indexOf(active) + 1) % tabs.length].id); } },
    { label: 'Reload', accelerator: 'F5', click: tab((wc) => wc.reload()) },
    { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: tab((wc) => wc.reload()), visible: false },
    { label: 'Back', accelerator: 'Alt+Left', click: tab((wc) => wc.canGoBack() && wc.goBack()) },
    { label: 'Forward', accelerator: 'Alt+Right', click: tab((wc) => wc.canGoForward() && wc.goForward()) },
    { label: 'Settings', accelerator: 'CmdOrCtrl+,', click: () => newTab(SAMMY + '/settings.html') },
    { label: 'Open extensions folder', click: () => shell.openPath(EXT_DIR()) },
    { label: 'Reset site permissions', click: () => { permStore.set({}); win.webContents.send('toast', 'Site permissions reset — sites will ask again.'); } },
    { label: 'Reopen closed tab', accelerator: 'CmdOrCtrl+Shift+T', click: () => { const u = closed.pop(); if (u) newTab(u); } },
    { label: 'Previous tab', accelerator: 'CmdOrCtrl+Shift+Tab', click: () => { if (tabs.length > 1) select(tabs[(tabs.indexOf(active) - 1 + tabs.length) % tabs.length].id); } },
    { label: 'Bookmark this page', accelerator: 'CmdOrCtrl+D', click: () => win.webContents.send('bookmark') },
    { label: 'Find in page', accelerator: 'CmdOrCtrl+F', click: () => { win.webContents.focus(); win.webContents.send('find-open'); } },
    { label: 'Downloads', accelerator: 'CmdOrCtrl+J', click: () => { togglePanel(true); win.webContents.send('show-downloads'); } },
    { label: 'Toggle Sammy', accelerator: 'CmdOrCtrl+Shift+S', click: () => togglePanel() },
    { label: 'Search tabs', accelerator: 'CmdOrCtrl+Shift+A', click: () => uiCommand('tab-search') },
    { label: 'Toggle sidebar', accelerator: 'CmdOrCtrl+Shift+E', click: () => uiCommand('sidebar') },
    { label: 'Toggle bookmarks bar', accelerator: 'CmdOrCtrl+Shift+B', click: () => uiCommand('bookmarks-bar') },
    { label: 'Extensions page', click: () => newTab(SAMMY + '/extensions.html', true, true) },
    { label: 'Downloads page', accelerator: 'CmdOrCtrl+Shift+J', click: () => newTab(SAMMY + '/downloads.html', true, true) },
    { label: 'Talk to Sammy', accelerator: 'CmdOrCtrl+Shift+Space', click: () => { togglePanel(true); win.webContents.focus(); win.webContents.send('talk'); } },
    { label: 'Developer tools (page)', accelerator: 'F12', click: tab((wc) => wc.openDevTools({ mode: 'detach' })) },
    { label: 'Zoom in', accelerator: 'CmdOrCtrl+=', click: tab((wc) => wc.setZoomLevel(wc.getZoomLevel() + 0.5)) },
    { label: 'Zoom out', accelerator: 'CmdOrCtrl+-', click: tab((wc) => wc.setZoomLevel(wc.getZoomLevel() - 0.5)) },
    { label: 'Reset zoom', accelerator: 'CmdOrCtrl+0', click: tab((wc) => wc.setZoomLevel(0)) },
    { type: 'separator' },
    { role: 'quit' },
  ] }, { role: 'editMenu' }]));
}

registerManualFix(ipcMain, SAMMY);   // Phase 26: user clicks → /api/brain/manual-click (server decides)
ipcMain.handle('shell:state', () => snapshot());
ipcMain.handle('shell:new', (_, url) => { newTab(url || HOME, true, true); });
ipcMain.handle('shell:close', (_, id) => closeTab(id));
ipcMain.handle('shell:select', (_, id) => select(id));
ipcMain.handle('shell:go', (_, text) => { if (!active) newTab(text); else active.view.webContents.loadURL(toUrl(text)).catch(() => {}); });
ipcMain.handle('shell:nav', (_, what) => {
  const wc = active?.view.webContents; if (!wc) return;
  if (what === 'back' && wc.canGoBack()) wc.goBack();
  else if (what === 'forward' && wc.canGoForward()) wc.goForward();
  else if (what === 'reload') wc.reload();
  else if (what === 'stop') wc.stop();
  else if (what === 'home') wc.loadURL(HOME);
});
ipcMain.handle('shell:panel', (_, open) => togglePanel(open));
ipcMain.handle('shell:find', (_, text, back) => { const wc = active?.view.webContents; if (!wc) return; if (!text) { wc.stopFindInPage('clearSelection'); return; } wc.findInPage(text, { forward: !back, findNext: true }); });
ipcMain.handle('shell:suggest', (_, q) => {
  const s = String(q || '').toLowerCase().trim(); if (!s) return [];
  const score = (x) => (x.url.toLowerCase().replace(/^https?:\/\/(www\.)?/, '').startsWith(s) ? 3 : 0) + ((x.title || '').toLowerCase().includes(s) ? 1 : 0) + (x.url.toLowerCase().includes(s) ? 1 : 0);
  const seen = new Set(), out = [];
  for (const [list, kind] of [[bookmarks.get(), 'bookmark'], [history.get(), 'history']]) {
    for (const x of list.map((x) => ({ x, sc: score(x) + (x.n ? Math.min(2, Math.log10(x.n + 1)) : 1) })).filter((e) => score(e.x) > 0).sort((a, b) => b.sc - a.sc)) {
      if (seen.has(x.x.url)) continue; seen.add(x.x.url); out.push({ url: x.x.url, title: x.x.title, kind });
      if (out.length >= 8) return out;
    }
  }
  return out;
});
ipcMain.handle('shell:bookmark', () => {
  const wc = active?.view.webContents; if (!wc) return false; const url = wc.getURL(); if (!/^https?:/.test(url)) return false;
  const b = bookmarks.get(); const has = b.some((x) => x.url === url);
  bookmarks.set(has ? b.filter((x) => x.url !== url) : [{ url, title: wc.getTitle(), at: Date.now() }, ...b]);
  push(); return !has;
});
ipcMain.handle('shell:bookmarks', () => bookmarks.get());
ipcMain.handle('shell:history', () => history.get().slice(0, 200));
// The DevTools target id of a tab (what Sammy's automation addresses it by), asked of Chromium itself. This lets a task stay
// pinned to ITS tab even when two tabs show the same URL. Null when it cannot be read — callers then fall back to the URL.
ipcMain.handle('shell:target-id', async (e, id) => {
  if (e.sender !== win?.webContents) return null;
  const t = tabs.find((x) => x.id === id); if (!t || t.view.webContents.isDestroyed()) return null;
  if (t.targetId) return t.targetId;
  const dbg = t.view.webContents.debugger; let attachedHere = false;
  try {
    if (!dbg.isAttached()) { dbg.attach('1.3'); attachedHere = true; }
    const r = await Promise.race([dbg.sendCommand('Target.getTargetInfo'), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 2500))]);
    t.targetId = r?.targetInfo?.targetId || null;
  } catch { t.targetId = null; }
  finally { if (attachedHere) try { dbg.detach(); } catch { /* already gone */ } }
  return t.targetId;
});
ipcMain.handle('shell:adblock', () => { const u = active?.view.webContents.getURL() || ''; return { host: hostOf(u), on: blockingOn(u), blocked: active?.blocked || 0 }; });
ipcMain.handle('shell:adblock-toggle', () => {
  const h = hostOf(active?.view.webContents.getURL() || ''); if (!h) return null;
  const l = allow.get(); const on = l.includes(h); allow.set(on ? l.filter((x) => x !== h) : [...l, h]);
  active.view.webContents.reload(); push(); return { host: h, on };
});
ipcMain.handle('shell:extensions', () => extensionsLoaded.map(({ id, name, version, path: p, error }) => ({ id, name, version, path: p, error })));
ipcMain.handle('shell:extensions-folder', () => shell.openPath(EXT_DIR()));
ipcMain.handle('shell:tab-menu', (e, id) => {
  if (e.sender !== win?.webContents) return; const t = tabs.find((x) => x.id === id); if (!t) return; const wc = t.view.webContents;
  Menu.buildFromTemplate([
    { label: t.pinned ? 'Unpin tab' : 'Pin tab', click: () => { t.pinned = !t.pinned; pinFirst(); push(); } },
    { label: 'Duplicate tab', click: () => newTab(wc.getURL(), true) },
    { label: t.groupId ? 'Remove from group' : 'Add to new group', click: () => { if (t.groupId) joinGroup(t, null); else { const id = 'g' + Date.now().toString(36); tabGroups.set(id, { id, name: '', color: GROUP_COLORS[tabGroups.size % GROUP_COLORS.length] }); joinGroup(t, id); } } },
    ...[...tabGroups.values()].filter((g) => g.id !== t.groupId).map((g) => ({ label: 'Move to group: ' + (g.name || 'Unnamed'), click: () => joinGroup(t, g.id) })),
    { label: wc.audioMuted ? 'Unmute site' : 'Mute site', click: () => { wc.audioMuted = !wc.audioMuted; wc.setAudioMuted(wc.audioMuted); push(); } },
    { type: 'separator' },
    { label: 'Close other tabs', click: () => { for (const o of [...tabs]) if (o !== t && !o.pinned) closeTab(o.id); } },
    { label: 'Close tab', click: () => closeTab(t.id) },
  ]).popup({ window: win });
});
ipcMain.handle('shell:reopen', () => { const u = closed.pop(); if (u) newTab(u); });
const MAX_DOWNLOADS = 30;
const DOWNLOADS = () => path.join(app.getPath('userData'), 'downloads.json');
let downloadSaveT = null;
let downloadsLoaded = false;
function writeDownloadsAtomic() {
  if (!downloadsLoaded) return;
  try {
    writeDownloadRecordsAtomic(DOWNLOADS(), downloads);
  } catch (error) {
    console.error('[sammy-browser] failed to persist download history:', error?.message || error);
  }
}
function persistDownloads() {
  clearTimeout(downloadSaveT);
  downloadSaveT = setTimeout(writeDownloadsAtomic, 300);
}
function flushDownloads() {
  clearTimeout(downloadSaveT);
  writeDownloadsAtomic();
}
const dlView = () => downloads.slice(-MAX_DOWNLOADS).reverse().map(({ item: _i, ...x }) => x);
ipcMain.handle('shell:downloads', () => dlView());
ipcMain.handle('shell:download-open', (_, id, reveal) => { const d = downloads.find((x) => x.id === id); if (!d || d.state !== 'completed') return; if (reveal) shell.showItemInFolder(d.path); else shell.openPath(d.path); });
ipcMain.handle('shell:download-cancel', (_, id) => { downloads.find((x) => x.id === id)?.item?.cancel(); });
ipcMain.handle('shell:external', (_, url) => { if (/^https?:/i.test(url)) shell.openExternal(url); });

// ── Redesigned shell: layout, overlay, tab order/groups, selection, download controls ──
const fromShell = (e) => e.sender === win?.webContents;
const clampN = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Math.round(Number(v)))) : d);
ipcMain.handle('shell:layout', (e, l) => { if (!fromShell(e)) return; TOP = clampN(l?.top, 60, 140, TOP); RAIL = clampN(l?.rail, 0, 320, RAIL); PANEL = clampN(l?.panel, 300, 640, PANEL); layout(); });
// A menu or suggestion list must sit above the page, but a BrowserView always paints above the shell. So the shell asks for a still picture
// of the page, shows it, and then the live view is collapsed until the menu closes.
ipcMain.handle('shell:overlay', async (e, on) => {
  if (!fromShell(e)) return null;
  if (on) { try { const img = await active?.view.webContents.capturePage(); return img && !img.isEmpty() ? 'data:image/jpeg;base64,' + img.toJPEG(82).toString('base64') : null; } catch { return null; } }
  overlayHidden = false; layout(); return null;
});
ipcMain.handle('shell:overlay-hide', (e) => { if (!fromShell(e)) return; overlayHidden = true; layout(); });
ipcMain.handle('shell:tab-move', (e, id, to) => {
  if (!fromShell(e)) return; const i = tabs.findIndex((x) => x.id === id); if (i < 0) return;
  const [t] = tabs.splice(i, 1); tabs.splice(clampN(to, 0, tabs.length, i), 0, t); pinFirst(); push();
});
ipcMain.handle('shell:tab-group-edit', (e, gid, patchObj) => {
  if (!fromShell(e)) return; const g = tabGroups.get(gid); if (!g) return;
  if (patchObj === null) { for (const t of tabs) if (t.groupId === gid) t.groupId = null; pruneGroups(); push(); return; }
  if (typeof patchObj?.name === 'string') g.name = patchObj.name.slice(0, 24);
  if (/^#[0-9a-f]{6}$/i.test(patchObj?.color || '')) g.color = patchObj.color;
  push();
});
ipcMain.handle('shell:selection', async (e) => {
  if (!fromShell(e)) return ''; const wc = active?.view.webContents; if (!wc || wc.isDestroyed() || !/^https?:/.test(wc.getURL())) return '';
  try { return String(await wc.executeJavaScript('String(window.getSelection ? window.getSelection() : "")')).slice(0, 4000); } catch { return ''; }
});
function dlAction(id, action, extra) {
  const d = downloads.find((x) => x.id === id); if (!d) return { ok: false, error: 'That download is no longer in the list.' };
  const live = d.state === 'progressing' && d.item;
  if (action === 'pause') { if (!live) return { ok: false, error: 'It is not downloading.' }; d.item.pause(); d.paused = true; }
  else if (action === 'resume') { if (!live) return { ok: false, error: 'This download cannot be resumed. Use Retry.' }; if (d.item.canResume()) d.item.resume(); d.paused = false; }
  else if (action === 'cancel') { if (live) d.item.cancel(); }
  else if (action === 'retry') { if (!/^https?:/.test(d.url)) return { ok: false, error: 'The original address is no longer available.' }; (active?.view.webContents || win.webContents).downloadURL(d.url); downloads.splice(downloads.indexOf(d), 1); }
  else if (action === 'remove') { if (live) return { ok: false, error: 'Cancel it first.' }; downloads.splice(downloads.indexOf(d), 1); }
  else if (action === 'rename') {
    const name = String(extra || '').trim(); if (d.state !== 'completed') return { ok: false, error: 'Only finished downloads can be renamed.' };
    if (!name || /[\\/:*?"<>|]/.test(name) || name.length > 150) return { ok: false, error: 'That name has characters a file cannot use.' };
    const to = path.join(path.dirname(d.path), name); if (fs.existsSync(to)) return { ok: false, error: 'A file with that name already exists.' };
    try { fs.renameSync(d.path, to); d.path = to; d.name = name; } catch { return { ok: false, error: 'The file could not be renamed. It may be open or moved.' }; }
  } else return { ok: false, error: 'Unknown action.' };
  persistDownloads(); win.webContents.send('downloads', dlView()); return { ok: true };
}
ipcMain.handle('shell:dl-action', (e, id, action, extra) => (fromShell(e) ? dlAction(id, action, extra) : { ok: false }));
const dlClear = () => { for (let i = downloads.length - 1; i >= 0; i--) if (downloads[i].state !== 'progressing') downloads.splice(i, 1); persistDownloads(); win.webContents.send('downloads', dlView()); return true; };
const uiCommand = (c) => { if (win && !win.isDestroyed()) { win.webContents.focus(); win.webContents.send('ui-command', c); } };

async function loadShell() {
  // The toolbar and Sammy panel are served by Sammy itself, so the panel can
  // talk to it same-origin. Sammy not up yet: wait and retry.
  for (;;) {
    try { await win.loadURL(`${SAMMY}/browser-shell.html`); return; } catch {
      await win.loadURL('data:text/html,' + encodeURIComponent('<body style="font:15px system-ui;background:#0f1115;color:#ddd;padding:40px">Starting Sammy… (Sammy Browser needs Sammy running — launch-sammy.bat)</body>')).catch(() => {});
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

function hookAdblock(ses) {
  // Counted per tab so the toolbar shield shows what this page tried to load.
  ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (d, cb) => {
    const owner = byWcId(d.webContentsId);
    if (!settings.adblockEnabled) return cb({});
    if (owner && !blockingOn(owner.view.webContents.getURL())) return cb({});      // site exception
    // YouTube's own traffic is not filtered at the network layer (the filter's redirect rewrites crashed Electron natively
    // when a watch page loaded); its ads are handled in-page by the YT_ADS skipper instead.
    try { if (/(^|\.)(youtube(-nocookie)?\.com|googlevideo\.com|ytimg\.com)$/.test(new URL(d.url).hostname)) return cb({}); } catch {}
    blocker.onBeforeRequest(d, (res) => {
      if (res && (res.cancel || res.redirectURL)) { const t = byWcId(d.webContentsId); if (t) { t.blocked++; if (t === active) push(); } }
      // A filter "redirect" swaps a tracker script for an inline stub (data: URL). Electron 28's network layer crashed natively
      // (0xC0000005) on those while a heavy page like YouTube was loading, so every redirect becomes a plain block.
      if (res && res.redirectURL) return cb({ cancel: true });
      cb(res);
    });
  });
}

// Every session a profile uses gets the same protections, once.
const prepared = new Set();
// Chromium writes cookies to disk lazily; a logged-in session must survive a crash or a hard stop,
// so each session is flushed shortly after its cookies change and again on every quit.
// Session-only cookies (no expiry) die whenever the browser restarts, and many sites keep the login in one: the user was
// logged out of Swiggy, BookMyShow and others after every restart (2026-12-07). Like Chrome's "continue where you left off",
// they are kept for 30 days instead. Not for the private (guest) profile.
function keepCookiesSafe(ses, { keepSessionCookies = true } = {}) {
  let t = null;
  ses.cookies.on('changed', (_e, c, _cause, removed) => {
    if (keepSessionCookies && !removed && c.session) {
      const host = String(c.domain || '').replace(/^\./, '');
      if (host) ses.cookies.set({ url: `http${c.secure ? 's' : ''}://${host}${c.path || '/'}`, name: c.name, value: c.value, domain: c.hostOnly ? undefined : c.domain,
        path: c.path, secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite, expirationDate: Math.floor(Date.now() / 1000) + 30 * 86400 }).catch(() => {});
    }
    clearTimeout(t); t = setTimeout(() => ses.cookies.flushStore().catch(() => {}), 1500);
  });
}
function prepareSession(ses) {
  if (prepared.has(ses)) return; prepared.add(ses); ses.setUserAgent(CHROME_UA()); keepCookiesSafe(ses, { keepSessionCookies: !ses.storagePath || !/guest/i.test(ses.storagePath) });
  permissions(ses); if (blocker) hookAdblock(ses); hookDownloads?.(ses); loadExtensions(ses).catch(() => {});
}
function flushSession() {
  clearTimeout(saveT);
  try { fs.writeFileSync(SESSION(), JSON.stringify(serializeSession(tabs.map((t) => ({ url: t.view.webContents.getURL() })), tabs.indexOf(active)))); } catch { /* best effort */ }
}
const saveRegistry = () => fs.promises.writeFile(REGISTRY(), JSON.stringify({ current: profile.id === 'guest' ? 'default' : profile.id, list: profileList.filter((x) => !x.guest) })).catch(() => {});
function openProfileTabs() {
  let restored = { urls: [], activeTabIndex: 0 };
  try { restored = restoreSession(JSON.parse(fs.readFileSync(SESSION(), 'utf8'))); } catch { /* none yet */ }
  if (restored.urls.length) restored.urls.forEach((u, i) => newTab(u, i === restored.activeTabIndex)); else newTab(HOME);
}
function switchProfile(id) {
  if (id === 'guest' && profile.id !== 'guest') { endGuest(); guest.token = Math.random().toString(36).slice(2, 10); guest.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-guest-')); profileList = profileList.filter((x) => x.id !== 'guest'); profileList.push({ id: 'guest', name: 'Guest', guest: true }); }
  const p = profileList.find((x) => x.id === id); if (!p || p.id === profile.id) return false;
  const leavingGuest = profile.id === 'guest';
  flushSession();                                              // this profile's tabs are saved before they close
  for (const t of [...tabs]) { try { win.removeBrowserView(t.view); const wc = t.view.webContents; (wc.close || wc.destroy).call(wc); } catch { /* already gone */ } }
  tabs.length = 0; active = null; closed.length = 0;
  const wasGuestSession = leavingGuest ? sessionFor('guest') : null;
  profile.id = p.id; profile.name = p.name; if (!p.guest) saveRegistry();
  if (leavingGuest) { wasGuestSession?.clearStorageData().catch(() => {}); profileList = profileList.filter((x) => x.id !== 'guest'); endGuest(); }
  history.load(); bookmarks.load(); allow.load(); permStore.load(); vault.load(); neverSave.load();
  prepareSession(sessionFor(p.id));
  openProfileTabs(); push();
  return true;
}
function createProfile(typed, color) {
  const { name: clean, email } = profileFields(typed); if (!clean) return null;
  if (profileList.some((x) => x.name.toLowerCase() === clean.toLowerCase())) return null;
  const p = { id: clean.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) + '-' + Math.random().toString(36).slice(2, 6), name: clean, color: /^#[0-9a-f]{6}$/i.test(color || '') ? color : '#287BFF', ...(email ? { email } : {}) };
  profileList.push(p); saveRegistry(); return p;
}
async function deleteProfile(id) {
  if (id === 'default' || id === profile.id) return false;       // never the original, never the one in use
  const i = profileList.findIndex((x) => x.id === id); if (i < 0) return false;
  profileList.splice(i, 1); saveRegistry();
  try { await sessionFor(id).clearStorageData(); } catch { /* nothing stored */ }
  try { fs.rmSync(path.join(app.getPath('userData'), 'profiles', id), { recursive: true, force: true }); } catch { /* ok */ }
  return true;
}
// PASSWORD MANAGER. Credentials are captured in the page by the preload (isolated world — the site's own scripts
// cannot reach it), encrypted with the OS (safeStorage = Windows DPAPI) and stored per profile. The password only
// ever travels main → page on a fill the user picks; it never goes to the panel, the AI, logs or the bridge.
const vault = store('passwords.json', []);            // [{ id, origin, username, pw(base64 ciphertext), at }]
const neverSave = store('passwords-never.json', []);   // origins the user refused
const pendingPw = new Map();
const senderOrigin = (e) => { try { return new URL(e.senderFrame.url).origin; } catch { return ''; } };
const canVault = () => profile.id !== 'guest' && safeStorage.isEncryptionAvailable();
const decryptPw = (x) => { try { return safeStorage.decryptString(Buffer.from(x.pw, 'base64')); } catch { return null; } };
ipcMain.on('pw:captured', (e, d) => {
  const origin = senderOrigin(e); if (!/^https?:/.test(origin) || !canVault() || !settings.offerToSavePasswords || neverSave.get().includes(origin)) return;
  const username = String(d?.username || '').slice(0, 200), password = String(d?.password || '').slice(0, 500); if (!password) return;
  const old = vault.get().find((x) => x.origin === origin && x.username === username);
  if (old && decryptPw(old) === password) return;                                // already saved, unchanged
  const id = randomUUID(); pendingPw.set(id, { origin, username, password }); setTimeout(() => pendingPw.delete(id), 120_000);
  win?.webContents.send('pw-prompt', { id, origin, username, update: !!old });
});
ipcMain.handle('shell:pw-decide', (e, id, decision) => {
  if (e.sender !== win?.webContents) return false; const p = pendingPw.get(id); pendingPw.delete(id); if (!p) return false;
  if (decision === 'never') { neverSave.set([...new Set([...neverSave.get(), p.origin])]); return true; }
  if (decision !== 'save') return true;
  const enc = safeStorage.encryptString(p.password).toString('base64');
  const rest = vault.get().filter((x) => !(x.origin === p.origin && x.username === p.username));
  vault.set([{ id: randomUUID(), origin: p.origin, username: p.username, pw: enc, at: Date.now() }, ...rest].slice(0, 2000)); return true;
});
// A login form is on screen: type in the one saved login for this site, or just the profile's email. Never submits.
ipcMain.on('pw:auto', (e, d) => {
  if (!canVault() || e.senderFrame !== e.sender.mainFrame) return;
  const email = profileList.find((x) => x.id === profile.id)?.email || '';
  const c = autofillChoice({ origin: senderOrigin(e), saved: vault.get(), email });
  if (c?.kind === 'saved') { const password = decryptPw(c.entry); if (password != null) e.sender.send('pw:fill', { username: c.entry.username, password, onlyEmpty: true }); }
  else if (c && d?.clicked) e.sender.send('pw:fill', { username: c.email, password: '', onlyEmpty: true });
});
ipcMain.on('pw:suggest', (e, d) => {
  const origin = senderOrigin(e); if (!/^https?:/.test(origin) || !canVault()) return;
  const mine = vault.get().filter((x) => x.origin === origin); if (!mine.length) return;
  const fill = (x) => { const password = decryptPw(x); if (password != null) e.sender.send('pw:fill', { username: x.username, password }); };
  if (process.env.SAMMY_TEST_AUTOFILL === '1') return fill(mine[0]);               // test hook only: no native menu to click
  const z = e.sender.getZoomFactor();
  Menu.buildFromTemplate([{ label: 'Saved passwords', enabled: false }, ...mine.map((x) => ({ label: 'Fill ' + (x.username || '(no username)'), click: () => fill(x) }))])
    .popup({ window: win, x: Math.round((Number(d?.x) || 0) * z), y: Math.round((Number(d?.y) || 0) * z) + TOP });
});

// BRIDGE for Sammy's own pages (settings.html, profiles.html). The preload only exposes it on those
// pages of the Sammy server, and every handler re-checks the caller's URL — a website cannot use it.
const TRUSTED_PAGES = new Set(['/settings.html', '/profiles.html', '/history.html', '/bookmarks.html', '/downloads.html', '/extensions.html', '/newtab.html']);
const trustedSender = (e) => { try { const u = new URL(e.senderFrame.url); return /^(localhost|127\.0\.0\.1)$/.test(u.hostname) && u.port === '8787' && TRUSTED_PAGES.has(u.pathname); } catch { return false; } };
const bridge = (name, fn) => ipcMain.handle('bridge:' + name, (e, ...a) => { if (!trustedSender(e)) throw new Error('not allowed'); return fn(...a); });
bridge('get-settings', () => settings);
bridge('passwords', () => vault.get().map(({ id, origin, username, at }) => ({ id, origin, username, createdAt: at })));
bridge('password-remove', (id) => { vault.set(vault.get().filter((x) => x.id !== id)); return true; });
bridge('passwords-never', () => neverSave.get());
bridge('password-never-remove', (o) => { neverSave.set(neverSave.get().filter((x) => x !== o)); return true; });
bridge('history', () => history.get().slice(0, 1000));
bridge('history-remove', (u) => { history.set(history.get().filter((x) => x.url !== u)); return true; });
bridge('history-clear', () => { history.set([]); return true; });
bridge('bookmarks', () => bookmarks.get());
bridge('bookmark-add', (b) => { const url = String(b?.url || ''); if (!/^https?:\/\//.test(url)) return { ok: false, error: 'Use a web address that starts with http or https.' }; const list = bookmarks.get(); if (list.some((x) => x.url === url)) return { ok: false, error: 'That page is already bookmarked.' };
  bookmarks.set([{ url, title: String(b.title || url).slice(0, 200), folder: String(b.folder || '').slice(0, 40) || undefined, at: Date.now() }, ...list]); push(); return { ok: true }; });
bridge('bookmark-update', (url, p) => { const list = bookmarks.get(); const i = list.findIndex((x) => x.url === url); if (i < 0) return { ok: false, error: 'That bookmark no longer exists.' };
  const next = { ...list[i] }; if (typeof p?.title === 'string') next.title = p.title.slice(0, 200); if (p && 'folder' in p) next.folder = String(p.folder || '').slice(0, 40) || undefined;
  if (typeof p?.url === 'string' && p.url !== url) { if (!/^https?:\/\//.test(p.url)) return { ok: false, error: 'Use a web address that starts with http or https.' }; if (list.some((x, k) => k !== i && x.url === p.url)) return { ok: false, error: 'Another bookmark already uses that address.' }; next.url = p.url; }
  list[i] = next; bookmarks.set(list); push(); return { ok: true }; });
bridge('bookmark-reorder', (urls) => { if (!Array.isArray(urls)) return false; const list = bookmarks.get(); const pos = new Map(urls.map((u, i) => [u, i])); bookmarks.set([...list].sort((a, b) => (pos.has(a.url) ? pos.get(a.url) : 1e9) - (pos.has(b.url) ? pos.get(b.url) : 1e9))); return true; });
bridge('downloads', () => dlView());
bridge('download-action', (id, action, extra) => dlAction(id, action, extra));
bridge('downloads-clear', () => dlClear());
bridge('download-open', (id, reveal) => { const d = downloads.find((x) => x.id === id); if (!d || d.state !== 'completed') return false; if (reveal) shell.showItemInFolder(d.path); else shell.openPath(d.path); return true; });
bridge('extension-reveal', (id) => { const x = extensionsLoaded.find((y) => y.id === id || y.path === id); if (x?.path) shell.showItemInFolder(x.path); return !!x; });
bridge('ask-sammy', (text) => { togglePanel(true); win.webContents.send('ask-sammy', String(text || '').slice(0, 2000), false); return true; });
bridge('bookmark-remove', (u) => { bookmarks.set(bookmarks.get().filter((x) => x.url !== u)); return true; });
bridge('open-url', (u) => { if (/^https?:\/\//.test(String(u))) newTab(String(u), true, true); return true; });
bridge('set-setting', (k, v) => setSetting(k, v));
bridge('profiles', () => ({ current: profile.id, list: profileList }));
bridge('profile-create', (name, color) => { const p = createProfile(name, color); return p ? { ok: true, profile: p } : { ok: false, error: 'Pick a name that is not already used.' }; });
bridge('profile-switch', (id) => switchProfile(id));
bridge('profile-rename', (id, name) => { const p = profileList.find((x) => x.id === id && !x.guest); if (p && isEmail(name)) { p.email = String(name).trim(); saveRegistry(); push(); return true; } const n = String(name || '').trim().slice(0, 30); if (!p || !n || profileList.some((x) => x.id !== id && x.name.toLowerCase() === n.toLowerCase())) return false; p.name = n; if (id === profile.id) profile.name = n; saveRegistry(); push(); return true; });
bridge('profile-color', (id, color) => { const p = profileList.find((x) => x.id === id && !x.guest); if (!p || !/^#[0-9a-f]{6}$/i.test(color)) return false; p.color = color; saveRegistry(); return true; });
bridge('profile-delete', (id) => deleteProfile(id));
bridge('permissions', () => Object.entries(permStore.get()).map(([key, allowed]) => { const [origin, permission] = key.split('|'); return { key, origin, permission, allowed }; }));
bridge('permission-remove', (key) => { const m = { ...permStore.get() }; delete m[key]; permStore.set(m); return true; });
bridge('permissions-reset', () => { permStore.set({}); return true; });
bridge('allowlist', () => allow.get());
bridge('allowlist-remove', (host) => { allow.set(allow.get().filter((h) => h !== host)); return true; });
bridge('extensions', () => extensionsLoaded.map(({ id, name, version, path: p, error }) => { let mf = {}; try { mf = JSON.parse(fs.readFileSync(path.join(p, 'manifest.json'), 'utf8')); } catch { /* unreadable */ } return { id, name, version, path: p, error, description: typeof mf.description === 'string' && !mf.description.startsWith('__MSG_') ? mf.description : '', permissions: Array.isArray(mf.permissions) ? mf.permissions.filter((x) => typeof x === 'string').slice(0, 30) : [], hostPermissions: Array.isArray(mf.host_permissions) ? mf.host_permissions.filter((x) => typeof x === 'string').slice(0, 20) : [] }; }));
bridge('extensions-folder', () => shell.openPath(EXT_DIR()));
bridge('pick-download-dir', async () => { const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: 'Choose where downloads are saved' }); return r.canceled ? null : r.filePaths[0]; });
bridge('clear-data', async (what = {}) => {
  const ses = sessionFor(profile.id); const done = [];
  if (what.cookies) { await ses.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage'] }); done.push('cookies and site data'); }
  if (what.cache) { await ses.clearCache(); done.push('cached files'); }
  if (what.history) { history.set([]); done.push('browsing history'); }
  if (what.downloads) { downloads.length = 0; persistDownloads(); win?.webContents.send('downloads', dlView()); done.push('download list'); }
  return { ok: true, cleared: done };
});
bridge('default-browser', () => { spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, '..', 'scripts', 'register-default-browser.ps1')], { detached: true, stdio: 'ignore' }).unref(); return true; });
bridge('about', () => ({ app: app.getVersion(), electron: process.versions.electron, chromium: process.versions.chrome, profile: profile.name, dataDir: profileDir() }));
ipcMain.handle('shell:settings', () => settings);
// The browser chrome itself may flip only these two switches (the Settings page uses the scoped bridge for the rest).
ipcMain.handle('shell:set-setting', (e, k, v) => (e.sender === win?.webContents && ['heySammy', 'speakReplies', 'theme', 'searchEngine', 'adblockEnabled'].includes(k)) ? setSetting(k, v) : { ok: false });
ipcMain.handle('shell:open-page', (_, which) => { const p = { settings: '/settings.html', profiles: '/profiles.html', history: '/history.html', bookmarks: '/bookmarks.html', downloads: '/downloads.html', extensions: '/extensions.html' }[which]; if (p) newTab(SAMMY + p, true, true); return !!p; });
ipcMain.handle('shell:profiles', () => ({ current: profile.id, list: profileList }));
ipcMain.handle('shell:profile-create', (_, name) => { const p = createProfile(name); return p ? { ok: true, profile: p } : { ok: false, error: 'Pick a name that is not already used.' }; });
ipcMain.handle('shell:profile-switch', (_, id) => switchProfile(id));
ipcMain.handle('shell:profile-delete', (_, id) => deleteProfile(id));

app.whenReady().then(async () => {
  // Reuse main.mjs's BrowserWindow if it exists (integrated mode).
  // Otherwise create a standalone window for development/testing.
  if (typeof mainWindow !== 'undefined' && mainWindow !== null) {
    win = mainWindow;
    // Ensure the window geometry accommodates the browser layout.
    win.setMinimumSize(700, 450);
    win.setSize(1400, 900);
  } else {
    win = new BrowserWindow({
      width: 1400, height: 900, minWidth: 700, minHeight: 450,
      title: 'Sammy Browser', backgroundColor: '#0f1115', autoHideMenuBar: true,
      icon: path.join(here, '..', 'build', 'icon.ico'),
      webPreferences: { preload: path.join(here, 'sammy-browser-preload.cjs'), contextIsolation: true, sandbox: false },
    });
  }
  try {                                                   // which profile was last in use
    const r = JSON.parse(fs.readFileSync(REGISTRY(), 'utf8'));
    if (Array.isArray(r.list) && r.list.length) { profileList = r.list; if (!profileList.some((x) => x.id === 'default')) profileList.unshift({ id: 'default', name: 'Personal' }); }
    const cur = profileList.find((x) => x.id === r.current) || profileList[0]; profile.id = cur.id; profile.name = cur.name;
  } catch { /* first run: Personal */ }
  loadSettings();
  vault.load(); neverSave.load();
  history.load(); bookmarks.load(); allow.load();
  try {
    downloads.push(...readDownloadRecords(DOWNLOADS()));
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.error('[sammy-browser] failed to load download history:', error?.message || error);
    }
  }
  downloadsLoaded = true;
  permissions(win.webContents.session);
  // Ads and trackers blocked for every tab (EasyList-class filters + cosmetic rules).
  if (process.env.SAMMY_ADBLOCK !== '0') try {
    const { ElectronBlocker } = await import('@cliqz/adblocker-electron');
    blocker = await ElectronBlocker.fromPrebuiltFull(fetch, { // ads + trackers + annoyances + cookie notices, Brave-class lists
      path: path.join(app.getPath('userData'), 'adblock-full.bin'),
      read: (await import('fs/promises')).readFile, write: (await import('fs/promises')).writeFile,
    });
    // Network blocking here; cosmetic hiding is injected as plain CSS per page (see cosmetic()).
    // The library's own preload-script injection left YouTube blank in this Electron.
    // Counted per tab so the toolbar shield shows what this page tried to load.
    // Warm the engine on a throwaway lookup BEFORE any tab loads: its lazily built tables being first touched by a heavy page's burst of
    // requests at startup crashed Electron (a YouTube tab restored at launch). Done here, the first real request finds it ready.
    try { blocker.getCosmeticsFilters({ url: 'https://www.youtube.com/', hostname: 'www.youtube.com', domain: 'youtube.com', classes: [], ids: [], hrefs: [], getBaseRules: true, getInjectionRules: false, getExtendedRules: false, getRulesFromDOM: false, getRulesFromHostname: true }); } catch { /* warm-up only */ }
    await new Promise((r) => setTimeout(r, 800));
    hookAdblock(win.webContents.session);
  } catch (e) { console.error('[sammy-browser] ad blocker unavailable:', e?.message || e); }
  menu();
  loadExtensions(session.defaultSession).catch(() => {});
  // Downloads: real progress, saved to the user's Downloads folder, listed in the panel.
  hookDownloads = (ses) => ses.on('will-download', (_, item) => {
    const d = { id: Date.now() + Math.random(), name: item.getFilename(), url: item.getURL(), path: '', received: 0, total: item.getTotalBytes(), state: 'progressing', item };
    item.setSavePath(path.join(settings.downloadDir || app.getPath('downloads'), item.getFilename()));
    d.path = item.getSavePath(); downloads.push(d);
    if (downloads.length > MAX_DOWNLOADS) downloads.splice(0, downloads.length - MAX_DOWNLOADS);
    persistDownloads();
    const send = () => win.webContents.send('downloads', dlView());
    item.on('updated', (_e, st) => { d.received = item.getReceivedBytes(); d.total = item.getTotalBytes(); d.state = st === 'interrupted' ? 'interrupted' : 'progressing'; d.paused = item.isPaused(); persistDownloads(); send(); });
    item.once('done', (_e, st) => { d.paused = false; d.state = st; d.received = item.getReceivedBytes(); d.total = item.getTotalBytes(); persistDownloads(); send(); });
    send();
  });
  hookDownloads(win.webContents.session); prepared.add(win.webContents.session); keepCookiesSafe(win.webContents.session);
  prepareSession(sessionFor(profile.id));              // a non-default profile's own session
  win.on('resize', layout);
  win.on('enter-full-screen', layout);
  win.on('leave-full-screen', () => { if (pageFullscreen) { pageFullscreen = false; active?.view.webContents.executeJavaScript('document.fullscreenElement && document.exitFullscreen()').catch(() => {}); } layout(); });
  win.on('page-title-updated', (e) => e.preventDefault());
  await loadShell();
  const first = process.argv.slice(1).find((a) => !a.startsWith('-') && !a.endsWith('.mjs') && a !== '.');
  let restored = { urls: [], activeTabIndex: 0 };
  try {
    restored = restoreSession(JSON.parse(fs.readFileSync(SESSION(), 'utf8')));
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.error('[sammy-browser] failed to restore browser session:', error?.message || error);
    }
  }
  // Show the window BEFORE restored tabs start loading: a video tab starting inside a still-hidden window crashed Electron (0xC0000005).
  win.show(); win.focus(); await new Promise((r) => setTimeout(r, 1500));
  if (first) newTab(first);
  else if (settings.startup === 'picker') newTab(SAMMY + '/profiles.html');
  else if (settings.startup === 'restore' && restored.urls.length) restored.urls.forEach((u, i) => newTab(u, i === restored.activeTabIndex, false, true));
  else newTab(HOME);
  // Startup is over a few seconds after the window is up: only then does the active restored tab load (a video tab created during startup crashed Electron).
  // A restored YouTube video page stays asleep until clicked: loading one moments after launch crashed Electron.
  // Sammy waits for this file before sending commands: a page Sammy loaded during startup crashed Electron the same way (seen 2026-12-03).
  setTimeout(() => { try { fs.writeFileSync(path.join(app.getPath('userData'), 'sammy-ready'), String(process.pid)); } catch { /* Sammy falls back to waiting */ } }, 6000);
  setTimeout(() => { startingUp = false; if (active && active.asleep && !/^(https?:\/\/)?((www|m)\.)?youtube(-nocookie)?\.com\/(watch|shorts|live)/.test(String(active.asleep))) { const u = active.asleep; active.asleep = null; active.view.webContents.loadURL(u).catch(() => {}); push(); } }, 6000);
  win.show(); win.focus();
});

app.on('second-instance', (_, argv) => {
  if (!win) return;
  const url = argv.slice(1).find((a) => !a.startsWith('-') && !a.endsWith('.mjs') && a !== '.');
  if (url) newTab(url, true, true);
  if (win.isMinimized()) win.restore();
  win.focus();
});
app.on('before-quit', () => { endGuest(); flushDownloads(); flushSession(); for (const s of prepared) s.cookies.flushStore().catch(() => {}); });
app.on('window-all-closed', () => app.quit());
