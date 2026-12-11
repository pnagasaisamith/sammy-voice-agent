/* Sammy Browser - Settings page logic.
   Talks to window.sammyBrowser (only present inside Sammy Browser), /api/v3/mode and /api/proactive/*.
   ?mock=1 installs an in-memory stand-in for previews only. */
(() => {
  'use strict';

  const MOCK = new URLSearchParams(location.search).get('mock') === '1';
  const DEFAULTS = { searchEngine: 'google', startup: 'restore', theme: 'carbon', accent: '#5EC8FF', density: 'comfortable', fontScale: 1, motion: 'full', adblockEnabled: true, downloadDir: '', sleepTabs: true, closeOnLastTab: false, offerToSavePasswords: true };
  /* Carbon is built in. Themes from 21st.dev come from sammy-themes.json at runtime (JSON_THEMES). Then the older built-ins. */
  const OLD_THEMES = [['midnight', 'Midnight'], ['pure-black', 'Pure black'], ['deep-navy', 'Deep navy'], ['contrast', 'High contrast'], ['minimal', 'Minimal'], ['light', 'Light'], ['graphite', 'Graphite'], ['aurora', 'Aurora'], ['ember', 'Ember']];
  let JSON_THEMES = [];                                   // [{id,name,source,primaryAction,accent,dark,tokens}]
  const themeList = () => [['carbon', 'Carbon'], ...JSON_THEMES.map(t => [t.id, t.name]), ...OLD_THEMES];
  const jsonTheme = id => JSON_THEMES.find(t => t.id === id);
  const THEME_ACCENT = { carbon: '#5EC8FF', ember: '#FF8A6B', graphite: '#A8C7FA', aurora: '#C7B3FF', midnight: '#48A6FF', 'pure-black': '#8CC6FF', 'deep-navy': '#7FB0FF', contrast: '#FF4A63', minimal: '#9AA6B8', light: '#C2410C' };
  const BG3 = { carbon: '#17171C', ember: '#2B2623', graphite: '#383A3E', aurora: '#282438', midnight: '#172235', 'pure-black': '#16161A', 'deep-navy': '#1B2C5C', contrast: '#18223A', minimal: '#2A2A30', light: '#ECE7E1' };
  const ACCENTS = [['#5EC8FF', 'Light blue'], ['#7CCBFF', 'Sky'], ['#FF2E4D', 'Signal red'], ['#3CE0A0', 'Mint'], ['#FFB547', 'Amber'], ['#A78BFA', 'Violet']];
  const RED_ACTION = new Set(['carbon']);                 // built-in themes whose primary buttons are red
  const MODE_TEXT = {
    observe: 'Observe: Sammy only watches and answers.',
    assist: 'Assist: Sammy asks before it acts.',
    autonomous: 'Autonomous: Sammy acts on its own and still asks for risky things.'
  };
  const PRO_TEXT = { quiet: 'Quiet: only urgent alerts.', balanced: 'Balanced: urgent alerts and occasional nudges.', active: 'Active: more suggestions, more often.' };
  const PERM_LABEL = { camera: 'Camera', microphone: 'Microphone', media: 'Camera and microphone', geolocation: 'Location', notifications: 'Notifications', midi: 'MIDI devices', midiSysex: 'MIDI devices', clipboardRead: 'Clipboard', 'clipboard-read': 'Clipboard', fullscreen: 'Full screen', pointerLock: 'Pointer lock', openExternal: 'Open external apps', 'display-capture': 'Screen sharing', 'idle-detection': 'Idle detection' };
  const ICONS = {
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1-4 4-6 8-6s7 2 8 6"/>',
    key: '<circle cx="8" cy="15" r="3.6"/><path d="M10.6 12.6L19 4.2M16 7.2l2.6 2.6M13.6 9.6l1.8 1.8"/>',
    shield: '<path d="M12 2.8l7.5 3v5.6c0 4.6-3.1 8.2-7.5 9.8-4.4-1.6-7.5-5.2-7.5-9.8V5.8z"/>',
    bolt: '<path d="M13 3L5 13.5h6L10 21l8-10.5h-6z"/>',
    spark: '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z"/>',
    palette: '<path d="M12 3a9 9 0 1 0 0 18c1.2 0 1.8-.9 1.4-1.9-.4-1 .2-2.1 1.4-2.1H17a4 4 0 0 0 4-4c0-5-4-10-9-10z"/><circle cx="7.5" cy="11" r="1"/><circle cx="10.5" cy="7" r="1"/><circle cx="15.5" cy="7.5" r="1"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/>',
    power: '<path d="M12 3v8M6.5 6.5a8 8 0 1 0 11 0"/>',
    lang: '<path d="M4 6h9M8.5 4v2M6 6c.6 3 2.6 5.2 5.5 6.5M11 6c-.6 3-2.8 5.2-6 6.8M13 20l3.5-8.5L20 20M14.2 17.2h4.6"/>',
    download: '<path d="M12 4v11M7 11l5 5 5-5M5 20h14"/>',
    access: '<circle cx="12" cy="4.5" r="1.6"/><path d="M5 8.5l7 1.5 7-1.5M12 10v5M9 21l3-6 3 6"/>',
    reset: '<path d="M4 12a8 8 0 1 0 2.5-5.8M4 4v4.5h4.5"/>',
    puzzle: '<path d="M5 8h4a2 2 0 1 1 4 0h4v4a2 2 0 1 1 0 4v4H5z"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.5v.1"/>'
  };

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const root = document.documentElement;
  root.classList.add('js');
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const clean = v => String(v == null ? '' : v);
  const esc = s => clean(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const reduced = () => root.dataset.motion === 'reduced' || matchMedia('(prefers-reduced-motion: reduce)').matches;
  const behavior = () => (reduced() ? 'instant' : 'smooth');

  /* ---------------- in-memory mock (preview only, ?mock=1) ---------------- */
  function installMock() {
    const st = { ...DEFAULTS };
    let profs = { current: 'default', list: [{ id: 'default', name: 'Personal', color: '#5EC8FF' }, { id: 'work', name: 'Work', color: '#7FD8B4' }, { id: 'research', name: 'Research', color: '#C7B3FF' }] };
    let perms = [
      { key: 'p1', origin: 'https://meet.example.com', permission: 'camera', allowed: true },
      { key: 'p2', origin: 'https://meet.example.com', permission: 'microphone', allowed: true },
      { key: 'p3', origin: 'https://maps.example.org', permission: 'geolocation', allowed: false },
      { key: 'p4', origin: 'https://news.example.net', permission: 'notifications', allowed: false }
    ];
    let allow = ['docs.example.org', 'shop.example.com'];
    let pws = [{ id: 'pw1', origin: 'https://github.com', username: 'sam@example.com', createdAt: '2026-09-02T10:00:00Z' }, { id: 'pw2', origin: 'https://news.example.net', username: 'reader42', createdAt: '2026-10-11T08:30:00Z' }, { id: 'pw3', origin: 'https://shop.example.com', username: 'sam.k', createdAt: '2026-11-01T17:45:00Z' }];
    let never = ['https://bank.example.com', 'https://mail.example.org'];
    const ok = async v => { await wait(70); return v; };
    window.sammyBrowser = {
      getSettings: () => ok({ ...st }),
      setSetting: async (k, v) => {
        await wait(90);
        if (!(k in DEFAULTS)) return { ok: false, error: 'Unknown setting ' + k };
        if (k === 'fontScale' && !(v >= 0.85 && v <= 1.4)) return { ok: false, error: 'Font size must be between 0.85 and 1.4' };
        if (k === 'accent' && !/^#[0-9a-f]{6}$/i.test(v)) return { ok: false, error: 'Accent must look like #5EC8FF' };
        st[k] = v; return { ok: true, settings: { ...st } };
      },
      profiles: () => ok(JSON.parse(JSON.stringify(profs))),
      profileCreate: async (n, c) => { await wait(90); const p = { id: 'p' + Date.now(), name: n, color: c || '#5EC8FF' }; profs.list.push(p); return { ok: true, profile: p }; },
      profileSwitch: () => ok(true), profileRename: () => ok(true), profileColor: () => ok(true), profileDelete: () => ok(true),
      permissions: () => ok(perms.map(p => ({ ...p }))),
      permissionRemove: async k => { perms = perms.filter(p => p.key !== k); return ok(true); },
      permissionsReset: async () => { perms = []; return ok(true); },
      allowlist: () => ok(allow.slice()),
      allowlistRemove: async h => { allow = allow.filter(x => x !== h); return ok(true); },
      passwords: () => ok(pws.map(p => ({ ...p }))),
      passwordRemove: async id => { const n = pws.length; pws = pws.filter(p => p.id !== id); return ok(pws.length < n); },
      passwordsNever: () => ok(never.slice()),
      passwordNeverRemove: async o => { const n = never.length; never = never.filter(x => x !== o); return ok(never.length < n); },
      extensions: () => ok([{ id: 'ext1', name: 'Page Notes', version: '2.4.1', path: 'C:\\extensions\\page-notes' }, { name: 'Tab Tamer', version: '1.0.0', path: 'C:\\extensions\\tab-tamer', error: 'Manifest version 2 is not supported' }]),
      extensionsFolder: () => ok(true),
      pickDownloadDir: () => ok('D:\\Downloads\\Sammy'),
      clearData: async o => { const m = { cookies: 'cookies and site data', cache: 'cached files', history: 'browsing history', downloads: 'download list' }; return ok({ ok: true, cleared: Object.keys(m).filter(k => o && o[k]).map(k => m[k]) }); },
      defaultBrowser: () => ok(true),
      about: () => ok({ app: 'Sammy Browser 0.0.0 (preview data)', electron: 'preview', chromium: 'preview', profile: profs.list.find(p => p.id === profs.current).name, dataDir: 'C:\\Users\\you\\AppData\\Roaming\\Sammy Browser (preview data)' })
    };
  }
  if (MOCK && !window.sammyBrowser) installMock();
  const bridge = window.sammyBrowser;
  const live = !!bridge;
  let mockMode = 'assist', mockPro = 'quiet';

  /* ---------------- colour maths + theme application ---------------- */
  const hexRgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  const lumOf = rgb => { const c = rgb.map(v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }); return .2126 * c[0] + .7152 * c[1] + .0722 * c[2]; };
  const ratio = (a, b) => (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
  const toHex = rgb => '#' + rgb.map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
  const isHex = v => /^#[0-9a-f]{6}$/i.test(clean(v));
  const onColorFor = hex => { const L = lumOf(hexRgb(hex)); return ratio(L, lumOf([27, 10, 4])) >= ratio(L, 1) ? '#1B0A04' : '#FFFFFF'; };

  /* accent used as TEXT: pushed toward white (dark themes) or black (light) until it reaches 4.6:1 on the raised surface */
  function accentText(hex, theme) {
    const jt = jsonTheme(theme), light = theme === 'light' || (jt && jt.dark === false);
    const bgL = lumOf(hexRgb(jt ? jt.tokens['--carbon-2'] : (BG3[theme] || BG3.carbon))), base = hexRgb(hex), tgt = light ? 0 : 255;
    let out = base;
    for (let t = 0; t <= 1.001; t += .04) {
      out = base.map(v => v + (tgt - v) * t);
      if (ratio(lumOf(out), bgL) >= 4.6) break;
    }
    return toHex(out);
  }

  let S = { ...DEFAULTS };      // what the page is showing right now
  let saved = { ...DEFAULTS };  // last value the browser confirmed

  /* tokens from sammy-themes.json -> this page's own variables */
  const TOKEN_MAP = { '--bg': '--carbon-0', '--bg2': '--carbon-1', '--bg3': '--carbon-2', '--fg': '--fg', '--fg2': '--fg-2', '--line': '--line', '--ctl': '--ctl', '--red-t': '--red-hi', '--red': '--red' };
  const TOKEN_NAMES = ['--carbon-0', '--carbon-1', '--carbon-2', '--carbon-3', '--carbon-4', '--line', '--line-hi', '--ctl', '--fg', '--fg-2', '--mut', '--red', '--red-hi'];
  function setTokens(el, t, isRoot) {
    TOKEN_NAMES.forEach(n => el.style.setProperty(n, t.tokens[n]));
    Object.entries(TOKEN_MAP).forEach(([page, tok]) => el.style.setProperty(page, t.tokens[tok]));
    el.style.setProperty('--action', t.primaryAction === 'red' ? t.tokens['--red'] : (isRoot ? 'var(--accent)' : t.accent));
  }
  function clearTokens(el) {
    [...TOKEN_NAMES, ...Object.keys(TOKEN_MAP), '--action', 'color-scheme'].forEach(n => el.style.removeProperty(n));
  }

  function applyTheme(s) {
    const jt = jsonTheme(s.theme), known = jt || s.theme === 'carbon' || OLD_THEMES.some(t => t[0] === s.theme);
    const eff = known ? s.theme : 'carbon';
    root.dataset.theme = eff;
    clearTokens(root);
    if (jt) { setTokens(root, jt, true); if (jt.dark === false) root.style.colorScheme = 'light'; }
    const actionHex = jt ? (jt.primaryAction === 'red' ? jt.tokens['--red'] : (isHex(s.accent) ? s.accent : DEFAULTS.accent)) : (RED_ACTION.has(eff) ? '#FF2E4D' : (isHex(s.accent) ? s.accent : DEFAULTS.accent));
    root.style.setProperty('--on-action', onColorFor(actionHex));
    root.dataset.density = s.density === 'compact' ? 'compact' : 'comfortable';
    root.dataset.motion = s.motion === 'reduced' ? 'reduced' : 'full';
    const fs = Math.min(1.4, Math.max(.85, Number(s.fontScale) || 1));
    root.style.setProperty('--fs', String(fs));
    const hex = isHex(s.accent) ? s.accent : DEFAULTS.accent;
    root.style.setProperty('--accent', hex);
    root.style.setProperty('--on-accent', onColorFor(hex));
    root.style.setProperty('--ac-text', accentText(hex, root.dataset.theme));
    measureTop();
  }
  /* smooth cross-fade between looks when the browser supports View Transitions */
  let lastPt = { x: 0, y: 0, t: 0 };
  document.addEventListener('pointerdown', e => { lastPt = { x: e.clientX, y: e.clientY, t: Date.now() }; }, true);
  function fade(fn, reveal) {
    if (document.startViewTransition && !reduced()) {
      try {
        const circle = reveal && Date.now() - lastPt.t < 2500;   // theme/accent: circular reveal from the click point
        if (circle) { root.style.setProperty('--vx', lastPt.x + 'px'); root.style.setProperty('--vy', lastPt.y + 'px'); root.classList.add('vt-reveal'); }
        const vt = document.startViewTransition(fn);
        const done = () => root.classList.remove('vt-reveal');
        [vt.ready, vt.updateCallbackDone].forEach(p => p && p.catch(() => {}));
        vt.finished.then(done, done);                              // a newer change skipping this one is fine
        return;
      } catch (e) { /* fall through */ }
    }
    fn();
  }

  /* ---------------- toast (with optional Undo) + saved tick ---------------- */
  let toastT, savedT;
  function hideToast() { const t = $('#toast'); t.classList.add('out'); setTimeout(() => { t.hidden = true; t.classList.remove('out'); }, 200); }
  function toast(msg, err, undo) {
    const t = $('#toast'), u = $('#toastUndo');
    $('#toastT').textContent = msg; t.className = 'toast' + (err ? ' err' : ''); t.hidden = false;
    u.hidden = !undo; u.onclick = undo ? () => { clearTimeout(toastT); hideToast(); undo(); } : null;
    clearTimeout(toastT); toastT = setTimeout(hideToast, undo ? 9000 : err ? 6000 : 3200);
  }
  /* promise-style toast: spinner while working, then the same toast morphs into a drawn check (or an error) */
  function task(msg, card) {
    const t = $('#toast'), u = $('#toastUndo');
    $('#toastT').textContent = msg; t.className = 'toast pending'; t.hidden = false; u.hidden = true;
    clearTimeout(toastT);
    if (card) card.classList.add('beam');
    const end = () => { if (card) card.classList.remove('beam'); };
    return {
      ok(m, undo) { end(); t.className = 'toast done'; $('#toastT').textContent = m; u.hidden = !undo; u.onclick = undo ? () => { clearTimeout(toastT); hideToast(); undo(); } : null; clearTimeout(toastT); toastT = setTimeout(hideToast, undo ? 9000 : 2800); },
      fail(m) { end(); toast(m, true); }
    };
  }
  function tick(text) {
    const s = $('#saved'); $('#savedT').textContent = text || (MOCK ? 'Applied (preview)' : 'Saved');
    s.hidden = true; void s.offsetWidth; s.hidden = false;
    clearTimeout(savedT); savedT = setTimeout(() => { s.hidden = true; }, 1900);
  }

  function lock(scope) {
    if (live) return;
    $$('button, input, select', scope || $('main')).forEach(el => { if (!el.classList.contains('tile')) el.disabled = true; });
  }

  /* ---------------- generated controls ---------------- */
  function buildThemes() {
    $('#themeGroup').innerHTML = themeList().map(([id, name]) =>
      `<label class="theme"><input type="radio" name="theme" value="${id}" data-setting="theme"><span class="theme-b"><span class="mini" data-theme="${id}" aria-hidden="true"><i class="m-bar"></i><i class="m-tab"></i><i class="m-addr"></i><i class="m-h"></i><i class="m-p"></i><i class="m-p2"></i><i class="m-btn"></i><i class="m-dot"></i></span><span class="theme-n">${esc(name)}</span></span></label>`).join('');
    $$('.mini', $('#themeGroup')).forEach(m => { const jt = jsonTheme(m.dataset.theme); if (jt) setTokens(m, jt, false); });   // live mini windows in each theme's own colours
  }
  /* sammy-themes.json: single source of truth, fetched at runtime */
  async function loadThemes() {
    try {
      const r = await fetch('sammy-themes.json', { cache: 'no-cache' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      const hexish = v => /^#[0-9a-f]{6}$/i.test(clean(v));
      JSON_THEMES = (j.themes || []).filter(t => /^[a-z0-9-]{2,30}$/.test(clean(t.id)) && t.tokens && TOKEN_NAMES.every(n => hexish(t.tokens[n])) && hexish(t.accent)
        && ![...OLD_THEMES.map(o => o[0]), 'carbon'].includes(t.id));
      JSON_THEMES.forEach(t => { THEME_ACCENT[t.id] = t.accent; });
      buildThemes(); applyTheme(S); sync();
    } catch (e) { toast('Could not load the extra themes (sammy-themes.json). Built-in themes still work.', true); }
  }
  function buildAccents() {
    const g = $('#accentGroup');
    g.innerHTML = ACCENTS.map(([hex, name]) =>
      `<label class="sw"><input type="radio" name="accent" value="${hex}" data-setting="accent"><span class="sw-c" data-c="${hex}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7"/></svg></span><span class="sr">${name} ${hex}</span></label>`).join('');
    $$('.sw-c', g).forEach(el => { el.style.setProperty('--c', el.dataset.c); el.style.setProperty('--on', onColorFor(el.dataset.c)); });
  }
  const secs = () => $$('.sec');
  function buildNav() {
    $('#navList').innerHTML = secs().map(s => `<li><a href="#${s.id}" data-id="${s.id}" title="${s.dataset.title}"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[s.dataset.icon] || ''}</svg><span>${s.dataset.title}</span></a></li>`).join('');
    $('#navSelect').innerHTML = secs().map(s => `<option value="${s.id}">${s.dataset.title}</option>`).join('');
  }

  /* ---------------- shared morphing indicator for segmented controls ---------------- */
  function layoutSegs() {
    $$('.seg').forEach(seg => {
      let ind = $('.seg-ind', seg);
      if (!ind) { ind = document.createElement('i'); ind.className = 'seg-ind'; ind.setAttribute('aria-hidden', 'true'); seg.insertBefore(ind, seg.firstChild); }
      const chk = $('input:checked', seg); if (!chk) return;
      const lab = chk.parentElement;
      if (!lab.offsetWidth) return;
      const first = !seg.classList.contains('ready');
      if (first) ind.style.transition = 'none';
      ind.style.setProperty('--ix', lab.offsetLeft + 'px'); ind.style.setProperty('--iw', lab.offsetWidth + 'px');
      if (first) { void ind.offsetWidth; ind.style.transition = ''; seg.classList.add('ready'); }
    });
  }
  const setPct = r => { const p = (Number(r.value) - Number(r.min)) / (Number(r.max) - Number(r.min)) * 100; r.style.setProperty('--pct', p + '%'); };

  /* ---------------- sync controls from S ---------------- */
  function sync() {
    $$('[data-setting]').forEach(el => {
      const k = el.dataset.setting;
      if (el.type === 'radio') el.checked = clean(S[k]).toLowerCase() === el.value.toLowerCase();
      else if (el.type === 'checkbox') el.checked = !!S[k];
      else if (el.type === 'range') { el.value = String(S[k]); setPct(el); }
    });
    $$('[data-fs-out]').forEach(o => { o.textContent = Math.round(S.fontScale * 100) + '%'; });
    $('#rmSwitch').checked = S.motion === 'reduced';
    const custom = $('#hexIn');
    if (document.activeElement !== custom) { custom.value = S.accent.toUpperCase(); custom.removeAttribute('aria-invalid'); $('#hexErr').textContent = ''; }
    $('#dlPath').textContent = S.downloadDir || 'Windows Downloads folder';
    $('#dlDefault').disabled = !live || !S.downloadDir;
    layoutSegs(); syncTiles();
  }
  /* bento "at a glance" tiles: real values only, each jumps to its section */
  function syncTiles() {
    const onOff = (id, v) => { const e = $('#' + id); e.textContent = live ? (v ? 'On' : 'Off') : '-'; e.className = 'tile-v' + (live ? (v ? ' on' : ' off') : ''); };
    onOff('tAd', S.adblockEnabled); onOff('tSleep', S.sleepTabs);
    $('#tMode').textContent = mode ? mode.charAt(0).toUpperCase() + mode.slice(1) : '-';
    $('#tTheme').textContent = (themeList().find(t => t[0] === S.theme) || [])[1] || '-';
  }
  $('#bento').addEventListener('click', e => { const t = e.target.closest('.tile'); if (t) goSection(t.dataset.go); });

  /* collapsible sidebar rail */
  function setRail(on) {
    $('.app').classList.toggle('rail', on);
    const b = $('#collapse'); b.setAttribute('aria-pressed', String(on)); b.setAttribute('aria-label', on ? 'Expand sidebar' : 'Collapse sidebar');
    try { localStorage.setItem('sammy.settings.rail', on ? '1' : '0'); } catch (e) { /* storage may be blocked */ }
    setTimeout(() => { layoutSegs(); measureTop(); }, 360);
  }
  $('#collapse').addEventListener('click', () => setRail(!$('.app').classList.contains('rail')));

  /* ---------------- settings writes: optimistic, roll back on error ---------------- */
  async function setSetting(key, value) {
    if (!live) return false;
    S[key] = value;
    if (['theme', 'accent', 'density', 'motion'].includes(key)) fade(() => { applyTheme(S); sync(); }, key === 'theme' || key === 'accent'); else { applyTheme(S); sync(); }
    let res;
    try { res = await bridge.setSetting(key, value); } catch (e) { res = { ok: false, error: e && e.message }; }
    if (res && res.ok) {
      saved = { ...saved, ...(res.settings || {}), [key]: res.settings && key in res.settings ? res.settings[key] : value };
      S[key] = saved[key]; applyTheme(S); sync(); tick();
      return true;
    }
    S[key] = saved[key]; applyTheme(S); sync();
    toast('Could not save: ' + ((res && res.error) || 'the browser refused that change.'), true);
    return false;
  }
  async function pickTheme(id) {
    const follows = clean(S.accent).toLowerCase() === clean(THEME_ACCENT[S.theme]).toLowerCase(); // accent still at its theme default: let it follow
    if (await setSetting('theme', id) && follows) await setSetting('accent', THEME_ACCENT[id]);
  }

  document.addEventListener('input', e => {
    const t = e.target;
    if (t.type === 'range' && t.dataset.setting === 'fontScale') {          // live preview while dragging
      S.fontScale = Math.round(Number(t.value) * 100) / 100; applyTheme(S);
      $$('[data-fs-out]').forEach(o => { o.textContent = Math.round(S.fontScale * 100) + '%'; });
      $$('input[type=range][data-setting=fontScale]').forEach(r => { if (r !== t) r.value = t.value; setPct(r); });
      layoutSegs();
    }
  });
  document.addEventListener('change', e => {
    const t = e.target, k = t.dataset && t.dataset.setting;
    if (!k) return;
    if (t.type === 'radio') return k === 'theme' ? pickTheme(t.value) : setSetting(k, t.value);
    if (t.type === 'checkbox') return setSetting(k, t.checked);
    if (t.type === 'range') return setSetting(k, Math.round(Number(t.value) * 100) / 100);
  });
  $('#rmSwitch').addEventListener('change', e => setSetting('motion', e.target.checked ? 'reduced' : 'full'));

  /* custom accent hex */
  const hexIn = $('#hexIn');
  const normHex = v => { v = clean(v).trim(); if (v && v[0] !== '#') v = '#' + v; return v; };
  hexIn.addEventListener('input', () => {
    const v = normHex(hexIn.value);
    if (isHex(v)) { hexIn.removeAttribute('aria-invalid'); $('#hexErr').textContent = ''; S.accent = v.toUpperCase(); applyTheme(S); }
  });
  hexIn.addEventListener('change', async () => {
    const v = normHex(hexIn.value);
    if (!isHex(v)) { hexIn.setAttribute('aria-invalid', 'true'); $('#hexErr').textContent = 'Enter a colour like #5EC8FF'; S.accent = saved.accent; applyTheme(S); return; }
    hexIn.value = v.toUpperCase();
    await setSetting('accent', v.toUpperCase());
  });
  hexIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); hexIn.dispatchEvent(new Event('change')); } });

  /* ---------------- inline two-step confirm ---------------- */
  function confirmInline(wrap, label, yesText, onYes) {
    const orig = wrap.innerHTML;
    wrap.innerHTML = `<span class="ask" id="${wrap.id}Ask">${label}</span><button class="btn sm danger solid" type="button" data-yes>${yesText}</button><button class="btn sm" type="button" data-no>Cancel</button>`;
    const yes = $('[data-yes]', wrap), no = $('[data-no]', wrap);
    const restore = () => { wrap.innerHTML = orig; };
    no.focus();
    no.addEventListener('click', () => { restore(); const b = $('button', wrap); b && b.focus(); wire(wrap); });
    yes.addEventListener('click', async () => { yes.disabled = no.disabled = true; await onYes(); restore(); wire(wrap); });
    wrap.onkeydown = e => { if (e.key === 'Escape' && $('[data-no]', wrap)) no.click(); };
  }
  const wirers = {};
  function wire(wrap) { const f = wirers[wrap.id]; if (f) f(); lock(wrap); }

  /* ---------------- you and sammy ---------------- */
  async function loadProfile() {
    const n = $('#meName');
    if (!live) { n.textContent = 'Not available outside Sammy Browser'; return; }
    try {
      const p = await bridge.profiles();
      const me = (p.list || []).find(x => x.id === p.current) || { name: 'Personal' };
      n.textContent = me.name;
      const av = $('#meAvatar'); av.textContent = (me.name || '?').trim().charAt(0).toUpperCase();
      if (isHex(me.color)) { av.style.setProperty('background', me.color); av.style.setProperty('color', onColorFor(me.color)); }
    } catch (e) { n.textContent = 'Could not read your profile'; }
  }

  /* ---------------- clear browsing data ---------------- */
  $('#clearBtn').addEventListener('click', async () => {
    const opts = {}; $$('[data-clear]').forEach(c => { opts[c.dataset.clear] = c.checked; });
    const out = $('#clearResult');
    if (!Object.values(opts).some(Boolean)) { out.textContent = 'Pick at least one thing to clear.'; return; }
    const btn = $('#clearBtn'); btn.disabled = true; btn.textContent = 'Clearing...';
    const job = task('Clearing browsing data', btn.closest('.card'));
    try {
      const r = await bridge.clearData(opts);
      if (!r || !r.ok) throw new Error((r && r.error) || 'Clearing failed');
      out.textContent = 'Cleared: ' + ((r.cleared || []).join(', ') || 'nothing') + '.'; job.ok('Browsing data cleared');
    } catch (e) { out.textContent = 'Could not clear data.'; job.fail(e.message || 'Clearing failed'); }
    btn.textContent = 'Clear data'; btn.disabled = false;
  });

  /* ---------------- site permissions ---------------- */
  let perms = [];
  const skeleton = el => { el.innerHTML = '<div class="skel"></div><div class="skel"></div>'; };
  function errBox(el, msg, retry) {
    el.innerHTML = `<div class="err-box"><span>${msg}</span><button class="btn sm" type="button">Try again</button></div>`;
    $('button', el).addEventListener('click', retry);
  }
  function renderPerms() {
    const el = $('#permList'), reset = $('#permReset');
    if (!live) { el.innerHTML = '<p class="empty">Site permissions are only available inside Sammy Browser.</p>'; if (reset) reset.disabled = true; return; }
    if (reset) reset.disabled = !perms.length;
    if (!perms.length) { el.innerHTML = '<p class="empty">No site has been given or denied a permission yet. Sites will appear here after you answer a permission prompt.</p>'; return; }
    const groups = new Map();
    perms.forEach(p => { if (!groups.has(p.origin)) groups.set(p.origin, []); groups.get(p.origin).push(p); });
    el.innerHTML = Array.from(groups, ([origin, list]) =>
      `<div class="pgroup"><p class="pgroup-h">${esc(origin)}</p>${list.map(p => {
        const name = PERM_LABEL[p.permission] || esc(p.permission);
        return `<div class="prow"><span class="prow-n">${name}</span><span class="pill ${p.allowed ? 'pill-ok' : 'pill-bad'}">${p.allowed ? 'Allowed' : 'Blocked'}</span><button class="btn sm" type="button" data-perm="${esc(p.key)}" aria-label="Remove ${name} setting for ${esc(origin)}">Remove</button></div>`;
      }).join('')}</div>`).join('');
    $$('[data-perm]', el).forEach(b => b.addEventListener('click', async () => {
      const key = b.dataset.perm, before = perms;
      perms = perms.filter(p => p.key !== key); renderPerms();
      try { if (!(await bridge.permissionRemove(key))) throw new Error('The browser did not remove it.'); }
      catch (e) { perms = before; renderPerms(); toast(e.message, true); }
    }));
  }
  async function loadPerms() {
    const el = $('#permList');
    if (!live) return renderPerms();
    skeleton(el);
    try { perms = await bridge.permissions() || []; renderPerms(); }
    catch (e) { errBox(el, 'Could not load site permissions.', loadPerms); }
  }
  wirers.permResetWrap = () => {
    const b = $('#permReset'); if (!b) return;
    b.disabled = !live || !perms.length;
    b.addEventListener('click', () => confirmInline($('#permResetWrap'), 'Reset every site permission?', 'Yes, reset all', async () => {
      const before = perms; perms = []; renderPerms();
      try { if (!(await bridge.permissionsReset())) throw new Error('The browser did not reset permissions.'); toast('Site permissions reset.'); }
      catch (e) { perms = before; renderPerms(); toast(e.message, true); }
    }));
  };

  /* ---------------- ad shield exceptions ---------------- */
  let allow = [];
  function renderAllow() {
    const el = $('#allowList');
    if (!live) { el.innerHTML = '<p class="empty">Not available outside Sammy Browser.</p>'; return; }
    if (!allow.length) { el.innerHTML = '<p class="empty">No exceptions. Ad shield is on for every site.</p>'; return; }
    el.innerHTML = allow.map(h => `<div class="item"><span class="item-n">${esc(h)}</span><button class="btn sm" type="button" data-host="${esc(h)}" aria-label="Remove exception for ${esc(h)}">Remove</button></div>`).join('');
    $$('[data-host]', el).forEach(b => b.addEventListener('click', async () => {
      const h = b.dataset.host, before = allow;
      allow = allow.filter(x => x !== h); renderAllow();
      try { if ((await bridge.allowlistRemove(h)) === false) throw new Error('The browser did not remove that exception.'); } catch (e) { allow = before; renderAllow(); toast(e.message || 'Could not remove it.', true); }
    }));
  }
  async function loadAllow() {
    const el = $('#allowList');
    if (!live) return renderAllow();
    skeleton(el);
    try { allow = await bridge.allowlist() || []; renderAllow(); }
    catch (e) { errBox(el, 'Could not load the exceptions list.', loadAllow); }
  }

  /* ---------------- saved passwords (never shows a password) ---------------- */
  let pws = [], neverSites = [];
  const FAV = ['#5EC8FF', '#FF6B80', '#3CE0A0', '#FFB547', '#A78BFA', '#7CCBFF'];
  const hostOf = o => { try { return new URL(o).host; } catch (e) { return clean(o); } };
  const fmtDate = v => { const d = new Date(v); return isNaN(d) ? '' : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }); };
  function fav(origin) {
    const host = hostOf(origin).replace(/^www\./, ''); let h = 0; for (const ch of host) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    const c = FAV[h % FAV.length];
    return `<span class="fav" data-c="${c}" aria-hidden="true">${esc((host.charAt(0) || '?').toUpperCase())}</span>`;
  }
  const paintFavs = el => $$('.fav[data-c]', el).forEach(f => { f.style.setProperty('--c', f.dataset.c); f.style.setProperty('--on', onColorFor(f.dataset.c)); });
  function renderPw() {
    const el = $('#pwList'), q = $('#pwSearch').value.trim().toLowerCase();
    if (!live) { el.innerHTML = '<p class="empty">Saved passwords are only available inside Sammy Browser.</p>'; return; }
    const rows = pws.filter(p => !q || (p.origin + ' ' + p.username).toLowerCase().includes(q));
    if (!pws.length) { el.innerHTML = '<p class="empty">No saved passwords yet. When you sign in to a site, Sammy Browser will offer to save it.</p>'; return; }
    if (!rows.length) { el.innerHTML = `<p class="empty">No saved passwords match "${esc($('#pwSearch').value.trim())}".</p>`; return; }
    el.innerHTML = rows.map(p => `<div class="item pw" data-id="${esc(p.id)}">${fav(p.origin)}<span class="item-n">${esc(hostOf(p.origin))}<small>${esc(p.username || 'No username')}${p.createdAt ? ' &middot; Saved ' + esc(fmtDate(p.createdAt)) : ''}</small></span><span class="inline-confirm"><button class="btn sm" type="button" data-pwrm="${esc(p.id)}" aria-label="Remove saved password for ${esc(hostOf(p.origin))}, ${esc(p.username)}">Remove</button></span></div>`).join('');
    paintFavs(el);
    $$('[data-pwrm]', el).forEach(b => b.addEventListener('click', () => {
      const id = b.dataset.pwrm, wrap = b.parentElement;
      wrap.innerHTML = '<span class="ask">Remove it?</span><button class="btn sm danger solid" type="button" data-yes>Remove</button><button class="btn sm" type="button" data-no>Cancel</button>';
      const no = $('[data-no]', wrap); no.focus();
      no.addEventListener('click', () => { renderPw(); });
      wrap.addEventListener('keydown', e => { if (e.key === 'Escape') renderPw(); });
      $('[data-yes]', wrap).addEventListener('click', async () => {
        const before = pws; pws = pws.filter(p => p.id !== id); renderPw();
        try { if (!(await bridge.passwordRemove(id))) throw new Error('The browser did not remove that password.'); toast('Saved password removed.'); }
        catch (e) { pws = before; renderPw(); toast(e.message, true); }
      });
    }));
  }
  function renderNever() {
    const el = $('#neverList');
    if (!live) { el.innerHTML = '<p class="empty">Not available outside Sammy Browser.</p>'; return; }
    if (!neverSites.length) { el.innerHTML = '<p class="empty">No sites. Sammy Browser will offer to save passwords everywhere.</p>'; return; }
    el.innerHTML = neverSites.map(o => `<div class="item">${fav(o)}<span class="item-n">${esc(hostOf(o))}</span><button class="btn sm" type="button" data-nv="${esc(o)}" aria-label="Remove ${esc(hostOf(o))} from never saved">Remove</button></div>`).join('');
    paintFavs(el);
    $$('[data-nv]', el).forEach(b => b.addEventListener('click', async () => {
      const o = b.dataset.nv, before = neverSites;
      neverSites = neverSites.filter(x => x !== o); renderNever();
      try { if (!(await bridge.passwordNeverRemove(o))) throw new Error('The browser did not remove that site.'); }
      catch (e) { neverSites = before; renderNever(); toast(e.message, true); }
    }));
  }
  async function loadPw() {
    const a = $('#pwList'), b = $('#neverList');
    if (!live) { renderPw(); renderNever(); return; }
    skeleton(a); skeleton(b);
    try { pws = await bridge.passwords() || []; renderPw(); } catch (e) { errBox(a, 'Could not load saved passwords.', loadPw); }
    try { neverSites = await bridge.passwordsNever() || []; renderNever(); } catch (e) { errBox(b, 'Could not load the never-saved list.', loadPw); }
  }
  $('#pwSearch').addEventListener('input', renderPw);

  /* ---------------- AI mode + proactive ---------------- */
  let mode = null, pro = null;
  async function api(path, opts) {
    const r = await fetch(path, opts), j = await r.json();
    if (!r.ok || j.ok === false) throw new Error(j.error || 'Server refused');
    return j;
  }
  const syncMode = () => $$('input[name=mode]').forEach(r => { r.checked = r.value === mode; });
  async function loadMode() {
    const st = $('#modeStatus'); st.classList.remove('err');
    try {
      mode = MOCK ? mockMode : (await api('/api/v3/mode', { cache: 'no-store' })).mode;
      syncMode(); syncTiles(); st.textContent = (MODE_TEXT[mode] || '') + (MOCK ? ' (preview, not saved)' : '');
    } catch (e) { st.classList.add('err'); st.textContent = 'Could not reach the Sammy server to read the mode.'; }
    $$('input[name=mode]').forEach(r => { r.disabled = !live || mode == null; });
  }
  $('#modeGroup').addEventListener('change', async e => {
    const r = e.target; if (r.name !== 'mode' || !live) return;
    const prev = mode, st = $('#modeStatus'), card = r.closest('.card'); mode = r.value; st.classList.remove('err'); st.textContent = 'Saving...';
    card.classList.add('beam');
    try {
      if (MOCK) { await wait(90); mockMode = mode; }
      else await api('/api/v3/mode', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }) });
      st.textContent = (MODE_TEXT[mode] || '') + (MOCK ? ' (preview, not saved)' : ''); tick(); syncTiles();
    } catch (err) { mode = prev; syncMode(); st.classList.add('err'); st.textContent = 'Mode was not changed.'; toast('Could not save: ' + (err.message || 'server error'), true); }
    card.classList.remove('beam'); syncTiles();
  });

  const syncPro = () => $$('input[name=proactive]').forEach(r => { r.checked = r.value === pro; });
  async function loadNudge() {
    const el = $('#nudgeText');
    try {
      let n;
      if (MOCK) n = pro === 'quiet' ? null : 'Sample suggestion for the preview only.';
      else n = (await api('/api/proactive/nudge', { cache: 'no-store' })).nudge;
      if (n && typeof n === 'object') n = n.text || n.message || n.title || n.body || JSON.stringify(n);
      el.textContent = n ? clean(n) : 'Nothing to suggest right now.';
      el.classList.toggle('none', !n);
    } catch (e) { el.textContent = 'Could not check for suggestions.'; el.classList.add('none'); }
  }
  async function loadPro() {
    const st = $('#proStatus'); st.classList.remove('err');
    try {
      pro = MOCK ? mockPro : (await api('/api/proactive/mode', { cache: 'no-store' })).mode;
      syncPro(); st.textContent = (PRO_TEXT[pro] || '') + (MOCK ? ' (preview, not saved)' : '');
    } catch (e) { st.classList.add('err'); st.textContent = 'Could not reach the Sammy server to read this setting.'; }
    $$('input[name=proactive]').forEach(r => { r.disabled = !live || pro == null; });
    loadNudge();
  }
  $('#proGroup').addEventListener('change', async e => {
    const r = e.target; if (r.name !== 'proactive' || !live) return;
    const prev = pro, st = $('#proStatus'), card = r.closest('.card'); pro = r.value; st.classList.remove('err'); st.textContent = 'Saving...';
    card.classList.add('beam');
    try {
      if (MOCK) { await wait(90); mockPro = pro; }
      else await api('/api/proactive/mode', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: pro }) });
      st.textContent = (PRO_TEXT[pro] || '') + (MOCK ? ' (preview, not saved)' : ''); tick();
      loadNudge();
    } catch (err) { pro = prev; syncPro(); st.classList.add('err'); st.textContent = 'Setting was not changed.'; toast('Could not save: ' + (err.message || 'server error'), true); }
    card.classList.remove('beam');
  });

  /* ---------------- default browser, downloads ---------------- */
  $('#defaultBtn').addEventListener('click', async () => {
    const m = $('#defaultMsg');
    try { await bridge.defaultBrowser(); m.textContent = 'Windows Default apps is open. Choose Sammy Browser, then click Set default.'; }
    catch (e) { m.textContent = ''; toast('Could not open Windows Default apps.', true); }
  });
  $('#dlChange').addEventListener('click', async () => {
    try { const p = await bridge.pickDownloadDir(); if (p) await setSetting('downloadDir', p); }
    catch (e) { toast('Could not open the folder picker.', true); }
  });
  $('#dlDefault').addEventListener('click', () => setSetting('downloadDir', ''));

  /* ---------------- reset (with Undo) ---------------- */
  wirers.resetWrap = () => {
    const b = $('#resetBtn'); if (!b) return;
    b.addEventListener('click', () => confirmInline($('#resetWrap'), 'Restore all settings to defaults?', 'Yes, restore', async () => {
      const m = $('#resetMsg'); m.textContent = '';
      const snapshot = { ...saved };
      const job = task('Restoring defaults', $('#resetWrap').closest('.card'));
      let failed = 0;
      fade(() => { S = { ...DEFAULTS }; applyTheme(S); sync(); });
      for (const k of Object.keys(DEFAULTS)) {
        if (clean(saved[k]).toLowerCase() === clean(DEFAULTS[k]).toLowerCase()) continue;
        try { const r = await bridge.setSetting(k, DEFAULTS[k]); if (r && r.ok) saved[k] = DEFAULTS[k]; else failed++; } catch (e) { failed++; }
      }
      try { saved = { ...saved, ...(await bridge.getSettings()) }; } catch (e) { /* keep local copy */ }
      S = { ...saved }; applyTheme(S); sync();
      if (failed) { m.textContent = failed + ' setting(s) could not be reset.'; job.fail('Some settings could not be reset.'); return; }
      m.textContent = 'Settings restored to defaults.';
      job.ok('Settings restored to defaults', async () => {
        for (const k of Object.keys(snapshot)) if (clean(saved[k]).toLowerCase() !== clean(snapshot[k]).toLowerCase()) await setSetting(k, snapshot[k]);
        m.textContent = 'Your previous settings are back.';
      });
    }));
  };

  /* ---------------- extensions + about ---------------- */
  async function loadExt() {
    const el = $('#extList');
    if (!live) { el.innerHTML = '<p class="empty">Not available outside Sammy Browser.</p>'; return; }
    skeleton(el);
    try {
      const list = await bridge.extensions() || [];
      el.innerHTML = list.length ? list.map(x => `<div class="item"><span class="item-n">${esc(x.name)}${x.version ? ' <small>Version ' + esc(x.version) + '</small>' : ''}${x.error ? '<small class="item-err">Problem: ' + esc(x.error) + '</small>' : ''}<small>${esc(x.path)}</small></span><span class="pill ${x.error ? 'pill-bad' : 'pill-ok'}">${x.error ? 'Not loaded' : 'Loaded'}</span></div>`).join('')
        : '<p class="empty">No extensions installed.</p>';
    } catch (e) { errBox(el, 'Could not load extensions.', loadExt); }
  }
  $('#extFolder').addEventListener('click', () => { Promise.resolve(bridge.extensionsFolder()).catch(() => toast('Could not open the folder.', true)); });
  async function loadAbout() {
    if (!live) return;
    try { const a = await bridge.about() || {}; $$('[data-about]').forEach(d => { d.textContent = clean(a[d.dataset.about]) || '-'; }); }
    catch (e) { $$('[data-about]').forEach(d => { d.textContent = 'Could not read'; }); }
  }

  /* ================= interaction systems ================= */

  /* 1. ripple on every pressable */
  const RIP = '.btn, .nav a, .opt, .chk, .mode-b, .theme-b, .sw-c, .seg label, .menu-it, .clear, .tile, .collapse';
  document.addEventListener('pointerdown', e => {
    if (reduced() || e.button > 0) return;
    const t = e.target.closest(RIP);
    if (!t || t.disabled || t.getAttribute('aria-disabled') === 'true' || t.querySelector(':scope > input:disabled')) return;
    const r = t.getBoundingClientRect(), s = document.createElement('span');
    s.className = 'ripple';
    s.style.setProperty('--rx', (e.clientX - r.left) + 'px'); s.style.setProperty('--ry', (e.clientY - r.top) + 'px');
    s.style.setProperty('--rs', Math.max(r.width, r.height) * 2.4 + 'px');
    t.appendChild(s); s.addEventListener('animationend', () => s.remove());
  });

  /* 2. spotlight on cards + 5. tilt on theme cards (one rAF-throttled pointer handler) */
  let spotEl = null, spotX = 0, spotY = 0, raf = 0, tiltEl = null;
  const resetTilt = () => { if (tiltEl) { tiltEl.style.removeProperty('--rx'); tiltEl.style.removeProperty('--ry'); tiltEl = null; } };
  document.addEventListener('pointermove', e => {
    if (reduced() || e.pointerType === 'touch') return;
    const card = e.target.closest('.card, .tile'), tb = e.target.closest('.theme-b');
    if (tiltEl && tiltEl !== tb) resetTilt();
    if (tb) {
      tiltEl = tb; const r = tb.getBoundingClientRect();
      tb.style.setProperty('--ry', (((e.clientX - r.left) / r.width - .5) * 12).toFixed(2) + 'deg');
      tb.style.setProperty('--rx', ((-((e.clientY - r.top) / r.height - .5)) * 9).toFixed(2) + 'deg');
    }
    if (!card) return;
    spotEl = card; spotX = e.clientX; spotY = e.clientY;
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; const r = spotEl.getBoundingClientRect(); spotEl.style.setProperty('--mx', (spotX - r.left) + 'px'); spotEl.style.setProperty('--my', (spotY - r.top) + 'px'); });
  }, { passive: true });
  document.addEventListener('pointerout', e => { if (tiltEl && !e.relatedTarget) resetTilt(); });

  /* 6. staggered card reveal */
  function setupReveal() {
    if (!('IntersectionObserver' in window)) { $$('.card').forEach(c => c.classList.add('in')); return; }
    let batch = 0, clear;
    const io = new IntersectionObserver(es => {
      es.forEach(en => { if (!en.isIntersecting) return; en.target.style.setProperty('--d', Math.min(batch++, 5) * 70 + 'ms'); en.target.classList.add('in'); io.unobserve(en.target); });
      clearTimeout(clear); clear = setTimeout(() => { batch = 0; }, 120);
    }, { threshold: .06 });
    $$('.card').forEach(c => io.observe(c));
  }

  /* 6. scroll-spy, condensing sticky titles, smooth anchors */
  let topH = 0;
  function measureTop() {
    const tb = $('.topbar');
    topH = getComputedStyle(tb).position === 'sticky' ? tb.offsetHeight : 0;
    root.style.setProperty('--top', topH + 'px');
  }
  function setCurrent(id) {
    $$('.nav a').forEach(a => { if (a.dataset.id === id) a.setAttribute('aria-current', 'true'); else a.removeAttribute('aria-current'); });
    if ($('#navSelect').value !== id) $('#navSelect').value = id;
  }
  let spyRaf = 0;
  function spy() {
    spyRaf = 0;
    const list = secs(), line = topH + 90;
    let cur = list[0];
    list.forEach(s => { if (s.getBoundingClientRect().top <= line) cur = s; });
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) cur = list[list.length - 1];
    setCurrent(cur.id);
    list.forEach(s => {
      const h = s.querySelector('h2'), hr = h.getBoundingClientRect();
      const sr = s.getBoundingClientRect();
      h.classList.toggle('stuck', sr.top < topH - 2 && sr.bottom > topH + hr.height + 8);
    });
  }
  window.addEventListener('scroll', () => { if (!spyRaf) spyRaf = requestAnimationFrame(spy); }, { passive: true });
  window.addEventListener('resize', () => { measureTop(); layoutSegs(); spy(); });

  function goSection(id, instant) {
    const s = document.getElementById(id); if (!s) return;
    s.scrollIntoView({ behavior: instant ? 'instant' : behavior(), block: 'start' });
    history.replaceState(null, '', (MOCK ? '?mock=1' : location.pathname) + '#' + id);
  }
  $('#navList').addEventListener('click', e => { const a = e.target.closest('a'); if (!a) return; e.preventDefault(); goSection(a.dataset.id); });
  $('#navList').addEventListener('keydown', e => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const links = $$('.nav a'), i = links.indexOf(document.activeElement); if (i < 0) return;
    e.preventDefault(); links[(i + (e.key === 'ArrowDown' ? 1 : -1) + links.length) % links.length].focus();
  });
  $('#navSelect').addEventListener('change', e => goSection(e.target.value));

  /* 4. command-palette search */
  const q = $('#q'), pal = $('#palette');
  let results = [], active = 0;
  function buildIndex() {
    const out = [], seen = new Set();
    secs().forEach(s => {
      const secT = s.dataset.title, kw = s.dataset.kw || '', icon = s.dataset.icon;
      out.push({ label: secT, desc: '', el: s.querySelector('h2'), sec: s, secT, kw, icon, isSec: true });
      $$('.card-h h3, .row-t, .sub-t, .opt-t, .chk-t, .mode b, .keylist dt, .pgroup-h, .item-n', s).forEach(n => {
        let label = n.firstChild && n.firstChild.nodeType === 3 ? n.firstChild.textContent : n.textContent;
        label = label.trim();
        if (!label || label.length > 70) return;
        const host = n.closest('.row, .opt, .chk, .mode, .keylist > div, .item, .pgroup') || n.closest('.card');
        const key = s.id + '|' + label.toLowerCase(); if (seen.has(key)) return; seen.add(key);
        const d = host.querySelector('.row-d, small');
        out.push({ label, desc: d && d !== n ? d.textContent.trim() : '', el: host, sec: s, secT, kw, icon });
      });
    });
    if (live) {                                                    // Raycast-style: run a setting straight from the palette
      themeList().forEach(([id, name]) => out.push({ label: 'Theme: ' + name, desc: 'Switch the look right now', secT: 'Appearance', kw: 'theme appearance colour switch change dark light', icon: 'palette', isAction: true, run: () => pickTheme(id) }));
      out.push({ label: 'Turn reduced motion ' + (S.motion === 'reduced' ? 'off' : 'on'), desc: 'Switch animation level', secT: 'Accessibility', kw: 'animation motion reduce accessibility', icon: 'access', isAction: true, run: () => setSetting('motion', S.motion === 'reduced' ? 'full' : 'reduced') });
    }
    return out;
  }
  function search(text) {
    const all = buildIndex(), toks = text.toLowerCase().split(/\s+/).filter(Boolean);
    if (!toks.length) return all.filter(x => x.isSec);
    const wordAt = (hay, t) => new RegExp('(^|[^a-z0-9])' + t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(hay);
    return all.map(x => {
      const lab = x.label.toLowerCase(), hay = lab + ' ' + x.desc.toLowerCase() + ' ' + x.secT.toLowerCase() + ' ' + x.kw;
      if (!toks.every(t => wordAt(hay, t))) return null;
      let score = toks.every(t => wordAt(lab, t)) ? 3 : 1;
      if (lab.startsWith(toks[0])) score += 1;
      if (x.isSec) score += .5;
      if (x.isAction) score -= .2;
      return { ...x, score };
    }).filter(Boolean).sort((a, b) => b.score - a.score).slice(0, 8);
  }
  function hl(label, text) {
    const toks = text.toLowerCase().split(/\s+/).filter(Boolean).map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const s = esc(label); if (!toks.length) return s;
    return s.replace(new RegExp('(^|[^a-z0-9])(' + toks.join('|') + ')', 'ig'), '$1<mark>$2</mark>');
  }
  function openPal() {
    results = search(q.value); active = 0;
    if (pal.hidden) { pal.classList.add('fresh'); setTimeout(() => pal.classList.remove('fresh'), 600); }  // stagger only when it opens
    renderPal();
    pal.hidden = false; q.setAttribute('aria-expanded', 'true');
  }
  function closePal() { pal.hidden = true; q.setAttribute('aria-expanded', 'false'); q.removeAttribute('aria-activedescendant'); }
  function renderPal() {
    if (!results.length) { pal.innerHTML = `<p class="pal-empty">No settings match "${esc(q.value.trim())}". Try "ads", "theme" or "download".</p>`; return; }
    pal.innerHTML = results.map((r, i) => `<div class="pal-it" role="option" id="pal-${i}" data-i="${i}" aria-selected="${i === active}"><svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[r.icon] || ''}</svg><span class="pal-t"><b>${hl(r.label, q.value)}</b>${r.desc ? `<small>${esc(r.desc)}</small>` : ''}</span><span class="pal-c${r.isAction ? ' act' : ''}">${r.isAction ? 'Action' : r.isSec ? 'Section' : esc(r.secT)}</span></div>`).join('')
      + '<div class="pal-foot"><span>Up / Down to move</span><span>Enter to open</span><span>Esc to close</span></div>';
    $$('.pal-it', pal).forEach((el, i) => el.style.setProperty('--i', i));
    q.setAttribute('aria-activedescendant', 'pal-' + active);
  }
  function setActive(i) {
    if (!results.length) return;
    active = (i + results.length) % results.length;
    $$('.pal-it', pal).forEach((el, k) => el.setAttribute('aria-selected', String(k === active)));
    q.setAttribute('aria-activedescendant', 'pal-' + active);
    const el = $('#pal-' + active); el && el.scrollIntoView({ block: 'nearest' });
  }
  function choose(i) {
    const r = results[i]; if (!r) return;
    closePal(); q.value = ''; $('#qClear').hidden = true; q.blur();
    if (r.isAction) { r.run(); return; }
    r.el.scrollIntoView({ behavior: behavior(), block: r.isSec ? 'start' : 'center' });
    if (!r.isSec) { r.el.classList.remove('flash'); void r.el.offsetWidth; r.el.classList.add('flash'); setTimeout(() => r.el.classList.remove('flash'), 1500); }
  }
  q.addEventListener('focus', openPal);
  q.addEventListener('input', () => { $('#qClear').hidden = !q.value; openPal(); });
  q.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); if (pal.hidden) openPal(); else setActive(active + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(active - 1); }
    else if (e.key === 'Enter') { e.preventDefault(); choose(active); }
    else if (e.key === 'Escape') { e.preventDefault(); if (!pal.hidden) closePal(); else { q.value = ''; $('#qClear').hidden = true; q.blur(); } }
  });
  pal.addEventListener('pointerdown', e => e.preventDefault());           // keep focus in the input
  pal.addEventListener('click', e => { const it = e.target.closest('.pal-it'); if (it) choose(Number(it.dataset.i)); });
  pal.addEventListener('pointermove', e => { const it = e.target.closest('.pal-it'); if (it && Number(it.dataset.i) !== active) setActive(Number(it.dataset.i)); });
  document.addEventListener('pointerdown', e => { if (!pal.hidden && !e.target.closest('.search')) closePal(); });
  $('#qClear').addEventListener('click', () => { q.value = ''; $('#qClear').hidden = true; q.focus(); openPal(); });
  document.addEventListener('keydown', e => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); q.focus(); q.select(); }
    else if (e.key === '/' && !typing) { e.preventDefault(); q.focus(); }
  });

  /* ---------------- boot ---------------- */
  async function boot() {
    buildThemes(); buildAccents(); buildNav();
    try { if (localStorage.getItem('sammy.settings.rail') === '1') setRail(true); } catch (e) { /* ignore */ }
    if (MOCK) { $('#previewBadge').hidden = false; $('#manageProfiles').href = 'profiles.html?mock=1'; }
    if (!live) { $('#offlineBanner').hidden = false; document.body.classList.add('offline'); }
    applyTheme(S); sync();
    wire($('#permResetWrap')); wire($('#resetWrap'));
    lock();
    setupReveal();
    requestAnimationFrame(() => { measureTop(); layoutSegs(); if (location.hash) goSection(location.hash.slice(1), true); spy(); });
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(layoutSegs);
    if (live) {
      try { saved = { ...DEFAULTS, ...(await bridge.getSettings()) }; S = { ...saved }; applyTheme(S); sync(); }
      catch (e) { toast('Could not read your settings.', true); }
    }
    loadThemes(); loadPw();
    loadProfile(); loadPerms(); loadAllow(); loadMode(); loadPro(); loadExt(); loadAbout();
  }
  boot();
})();
