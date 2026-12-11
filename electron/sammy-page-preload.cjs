// Preload for web tabs. Exposes the settings/profile bridge ONLY on Sammy's own pages
// (localhost:8787/settings.html and /profiles.html); on every other site this does nothing.
const { contextBridge, ipcRenderer } = require('electron');
const ok = /^(localhost|127\.0\.0\.1)$/.test(location.hostname) && location.port === '8787' && ['/settings.html', '/profiles.html', '/history.html', '/bookmarks.html', '/downloads.html', '/extensions.html', '/newtab.html'].includes(location.pathname);
if (ok) {
  const call = (name) => (...a) => ipcRenderer.invoke('bridge:' + name, ...a);
  contextBridge.exposeInMainWorld('sammyBrowser', {
    getSettings: call('get-settings'), setSetting: call('set-setting'),
    profiles: call('profiles'), profileCreate: call('profile-create'), profileSwitch: call('profile-switch'),
    profileRename: call('profile-rename'), profileColor: call('profile-color'), profileDelete: call('profile-delete'),
    permissions: call('permissions'), permissionRemove: call('permission-remove'), permissionsReset: call('permissions-reset'),
    allowlist: call('allowlist'), allowlistRemove: call('allowlist-remove'),
    extensions: call('extensions'), extensionsFolder: call('extensions-folder'),
    pickDownloadDir: call('pick-download-dir'), passwords: call('passwords'), passwordRemove: call('password-remove'), passwordsNever: call('passwords-never'), passwordNeverRemove: call('password-never-remove'),
    history: call('history'), bookmarkAdd: call('bookmark-add'), bookmarkUpdate: call('bookmark-update'), bookmarkReorder: call('bookmark-reorder'), downloads: call('downloads'), downloadAction: call('download-action'), downloadsClear: call('downloads-clear'), downloadOpen: call('download-open'), extensionReveal: call('extension-reveal'), askSammy: call('ask-sammy'), historyRemove: call('history-remove'), historyClear: call('history-clear'), bookmarks: call('bookmarks'), bookmarkRemove: call('bookmark-remove'), openUrl: call('open-url'), clearData: call('clear-data'), defaultBrowser: call('default-browser'), about: call('about'),
  });
}


// Phase 26: report a real user click (control label + site only, never typed text) so Sammy can learn from manual fixes.
// (Inlined: a sandboxed preload cannot require sibling files.) electron/manualFix.mjs forwards it; the server decides if it matters.
if (/^https?:$/.test(location.protocol)) {
  let lastClick = 0;
  document.addEventListener('click', (e) => {
    if (!e.isTrusted || Date.now() - lastClick < 1500) return;
    const el = e.target && e.target.closest ? e.target.closest('a,button,[role=button],[role=link],[role=tab],[role=menuitem],input[type=submit],input[type=button],summary,label') : null;
    if (!el) return;
    const what = (el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('alt') || el.title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!what) return;
    lastClick = Date.now();
    ipcRenderer.send('manual:click', { what, url: location.origin + location.pathname });
  }, true);
}

// ── Passwords: runs in the preload's ISOLATED world — the page's own scripts cannot see ipcRenderer or call it. ──
if (/^https?:$/.test(location.protocol)) {
  const { ipcRenderer: ipc } = require('electron');
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 4 && r.height > 4 && getComputedStyle(el).visibility !== 'hidden'; };
  const userField = (pw) => {
    const scope = pw.form || document; const all = [...scope.querySelectorAll('input')].filter((i) => /^(text|email|tel|url|search)?$/i.test(i.type) && visible(i));
    const before = all.filter((i) => i.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING);
    return before.find((i) => /user|email|login|phone|account|id/i.test(i.autocomplete + ' ' + i.name + ' ' + i.id)) || before[before.length - 1] || null;
  };
  const capture = (root) => {
    const pws = [...(root || document).querySelectorAll('input[type=password]')].filter((i) => i.value && visible(i));
    if (pws.length !== 1) return;                                           // sign-up/change-password forms (2+ fields) are not guessed at
    const u = userField(pws[0]); ipc.send('pw:captured', { username: u ? u.value : '', password: pws[0].value });
  };
  document.addEventListener('submit', (e) => capture(e.target), true);
  document.addEventListener('click', (e) => { const b = e.target.closest && e.target.closest('button,input[type=submit],[role=button]'); if (b) capture(b.form || document); }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target && e.target.type === 'password') capture(e.target.form || document); }, true);
  // The user's own click in a login box (a page cannot fake it): now the profile email may be typed in.
  document.addEventListener('click', (e) => {
    const el = e.target; if (!e.isTrusted || !el || el.tagName !== 'INPUT') return;
    const pw = document.querySelector('input[type=password]'); if (pw && (el === pw || userField(pw) === el)) ipc.send('pw:auto', { clicked: true });
  }, true);
  let lastSuggest = 0;
  document.addEventListener('focusin', (e) => {
    const el = e.target; if (!el || el.tagName !== 'INPUT') return;
    const isPw = el.type === 'password'; const login = isPw || (document.querySelector('input[type=password]') && userField(document.querySelector('input[type=password]')) === el);
    if (!login || Date.now() - lastSuggest < 800) return; lastSuggest = Date.now();
    const r = el.getBoundingClientRect(); ipc.send('pw:suggest', { x: r.left, y: r.bottom });
  }, true);
  const setVal = (el, v) => { const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value'); d.set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
  ipc.on('pw:fill', (_, { username, password, onlyEmpty }) => {
    const pw = [...document.querySelectorAll('input[type=password]')].find(visible); if (!pw) return;
    const u = userField(pw);
    if (onlyEmpty && (pw.value || (u && u.value && u.value !== username))) return;   // never overwrite what is already there
    if (u && username) setVal(u, username); if (password) setVal(pw, password);
  });
  // Ask once for each password box that appears, including login pop-ups added after the page loaded.
  const asked = new WeakSet(); let timer = null;
  const look = () => { const pw = [...document.querySelectorAll('input[type=password]')].find((i) => visible(i) && !asked.has(i)); if (pw && document.querySelectorAll('input[type=password]').length === 1) { asked.add(pw); ipc.send('pw:auto'); } };
  const later = () => { if (!timer) timer = setTimeout(() => { timer = null; look(); }, 400); };
  window.addEventListener('DOMContentLoaded', () => { later(); new MutationObserver(later).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['type', 'style', 'class'] }); });
}


// ── YouTube: remove the ads BEFORE the player sees them (runs at document start, in the page's own world) ──
// Same idea as uBlock Origin's json-prune scriptlets: YouTube ships ad slots inside its player response JSON. Strip those keys from
// every JSON.parse / fetch().json() / ytInitialPlayerResponse, and the player has nothing to play as an ad. The in-page skipper
// (YT_ADS in sammy-browser.mjs) stays as a backup for anything that still gets through.
if (/^https:$/.test(location.protocol) && /(^|\.)youtube(-nocookie)?\.com$/.test(location.hostname)) {
  try {
    require('electron').webFrame.executeJavaScript(`(() => {
      if (window.__sammyCut) return; window.__sammyCut = 1;
      const KEYS = ['adPlacements', 'playerAds', 'adSlots', 'adBreakHeartbeatParams'];
      const prune = (o, d = 0) => { if (!o || typeof o !== 'object' || d > 3) return o; for (const k of KEYS) if (k in o) { try { delete o[k]; } catch (e) { o[k] = undefined; } }
        if (o.playerResponse) prune(o.playerResponse, d + 1); if (o.response) prune(o.response, d + 1); return o; };
      const has = (v) => v && typeof v === 'object' && (KEYS.some((k) => k in v) || (v.playerResponse && KEYS.some((k) => k in v.playerResponse)));
      const jp = JSON.parse; JSON.parse = function (t, r) { const v = jp.call(this, t, r); try { if (has(v)) prune(v); } catch (e) {} return v; };
      const rj = Response.prototype.json; Response.prototype.json = function () { return rj.call(this).then((v) => { try { if (has(v)) prune(v); } catch (e) {} return v; }); };
      let ipr; try { Object.defineProperty(window, 'ytInitialPlayerResponse', { configurable: true, get: () => ipr, set: (v) => { try { ipr = prune(v); } catch (e) { ipr = v; } } }); } catch (e) {}
      // the "ad blockers are not allowed" wall: remove it and let the video carry on
      const wall = () => { const d = document.querySelector('ytd-enforcement-message-view-model, tp-yt-paper-dialog:has(ytd-enforcement-message-view-model)'); if (d) { try { d.remove(); } catch (e) {} const bg = document.querySelector('tp-yt-iron-overlay-backdrop'); if (bg) bg.remove(); const v = document.querySelector('video'); if (v && v.paused) v.play().catch(() => {}); } };
      setInterval(wall, 1000);
    })()`).catch(() => {});
  } catch { /* never break the page over an ad filter */ }
}
