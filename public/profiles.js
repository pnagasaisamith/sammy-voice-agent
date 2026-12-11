/* Sammy Browser - "Who's using Sammy?" profile picker.
   Uses window.sammyBrowser (only present inside Sammy Browser). ?mock=1 = in-memory preview only. */
(() => {
  'use strict';

  const MOCK = new URLSearchParams(location.search).get('mock') === '1';
  const THEMES = ['carbon', 'midnight', 'pure-black', 'deep-navy', 'contrast', 'minimal', 'light', 'graphite', 'aurora', 'ember'];   // built in; the rest come from sammy-themes.json
  let JSON_THEMES = [];
  const jsonTheme = id => JSON_THEMES.find(t => t.id === id);
  const BG3 = { carbon: '#17171C', ember: '#2B2623', graphite: '#383A3E', aurora: '#282438', midnight: '#172235', 'pure-black': '#16161A', 'deep-navy': '#1B2C5C', contrast: '#18223A', minimal: '#2A2A30', light: '#ECE7E1' };
  const COLORS = [['#5EC8FF', 'Light blue'], ['#7CCBFF', 'Sky'], ['#FF2E4D', 'Signal red'], ['#3CE0A0', 'Mint'], ['#FFB547', 'Amber'], ['#A78BFA', 'Violet'], ['#FF9DB1', 'Rose'], ['#9AA6B8', 'Slate']];
  const TOKEN_MAP = { '--bg': '--carbon-0', '--bg2': '--carbon-1', '--bg3': '--carbon-2', '--fg': '--fg', '--fg2': '--fg-2', '--line': '--line', '--ctl': '--ctl', '--red-t': '--red-hi', '--red': '--red' };
  const TOKEN_NAMES = ['--carbon-0', '--carbon-1', '--carbon-2', '--carbon-3', '--carbon-4', '--line', '--line-hi', '--ctl', '--fg', '--fg-2', '--mut', '--red', '--red-hi'];
  const ICON = {
    rename: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
    colour: '<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5v17M3.5 12h17" opacity=".0"/><circle cx="8.5" cy="10" r="1.1"/><circle cx="12" cy="7.5" r="1.1"/><circle cx="15.6" cy="10" r="1.1"/>',
    trash: '<path d="M5 7h14M10 7V4.5h4V7M7 7l1 12.5h8L17 7"/>'
  };

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const root = document.documentElement;
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const clean = v => String(v == null ? '' : v);

  /* ---------------- in-memory mock (preview only) ---------------- */
  function installMock() {
    const st = { searchEngine: 'google', startup: 'picker', theme: 'carbon', accent: '#5EC8FF', density: 'comfortable', fontScale: 1, motion: 'full', adblockEnabled: true, downloadDir: '', sleepTabs: true, closeOnLastTab: false };
    const profs = { current: 'default', list: [{ id: 'default', name: 'Personal', color: '#5EC8FF' }, { id: 'work', name: 'Work', color: '#3CE0A0' }, { id: 'research', name: 'Research', color: '#A78BFA' }, { id: 'travel', name: 'Travel planning', color: '#FFB547' }] };
    const ok = async v => { await wait(80); return v; };
    window.sammyBrowser = {
      getSettings: () => ok({ ...st }),
      setSetting: async (k, v) => { await wait(90); st[k] = v; return { ok: true, settings: { ...st } }; },
      profiles: () => ok(JSON.parse(JSON.stringify(profs))),
      profileCreate: async (n, c) => { await wait(100); const p = { id: 'p' + Date.now(), name: n, color: c || '#5EC8FF' }; profs.list.push(p); return { ok: true, profile: p }; },
      profileSwitch: () => ok(true),
      profileRename: async (id, n) => { const p = profs.list.find(x => x.id === id); if (p) p.name = n; return ok(!!p); },
      profileColor: async (id, c) => { const p = profs.list.find(x => x.id === id); if (p) p.color = c; return ok(!!p); },
      profileDelete: async id => { if (id === 'default' || id === profs.current) return ok(false); const i = profs.list.findIndex(x => x.id === id); if (i >= 0) profs.list.splice(i, 1); return ok(i >= 0); }
    };
  }
  if (MOCK && !window.sammyBrowser) installMock();
  const bridge = window.sammyBrowser;
  const live = !!bridge;

  /* ---------------- theme ---------------- */
  const hexRgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  const lumOf = rgb => { const c = rgb.map(v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }); return .2126 * c[0] + .7152 * c[1] + .0722 * c[2]; };
  const isHex = v => /^#[0-9a-f]{6}$/i.test(clean(v));
  const ratio = (a, b) => (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
  const onColor = hex => { const L = lumOf(hexRgb(hex)); return ratio(L, lumOf([27, 10, 4])) >= ratio(L, 1) ? '#1B0A04' : '#FFFFFF'; };
  const toHex = rgb => '#' + rgb.map(v => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('');
  function applyTheme(s) {
    const jt = jsonTheme(s.theme), eff = jt || THEMES.includes(s.theme) ? s.theme : 'carbon';
    root.dataset.theme = eff;
    [...TOKEN_NAMES, ...Object.keys(TOKEN_MAP), '--action', 'color-scheme'].forEach(n => root.style.removeProperty(n));
    if (jt) {                                              // tokens from sammy-themes.json -> this page's variables
      TOKEN_NAMES.forEach(n => root.style.setProperty(n, jt.tokens[n]));
      Object.entries(TOKEN_MAP).forEach(([page, tok]) => root.style.setProperty(page, jt.tokens[tok]));
      root.style.setProperty('--action', jt.primaryAction === 'red' ? jt.tokens['--red'] : 'var(--accent)');
      if (jt.dark === false) root.style.colorScheme = 'light';
    }
    root.dataset.motion = s.motion === 'reduced' ? 'reduced' : 'full';
    root.style.setProperty('--fs', String(Math.min(1.4, Math.max(.85, Number(s.fontScale) || 1))));
    const hex = isHex(s.accent) ? s.accent : '#5EC8FF', rgb = hexRgb(hex);
    const light = eff === 'light' || (jt && jt.dark === false), bgL = lumOf(hexRgb(jt ? jt.tokens['--carbon-2'] : BG3[eff])), tgt = light ? 0 : 255;
    let tx = rgb;
    for (let t = 0; t <= 1.001; t += .04) { tx = rgb.map(v => v + (tgt - v) * t); if (ratio(lumOf(tx), bgL) >= 4.6) break; }
    root.style.setProperty('--ac-text', toHex(tx));
    root.style.setProperty('--accent', hex);
    root.style.setProperty('--on-accent', onColor(hex));
    const actionHex = jt ? (jt.primaryAction === 'red' ? jt.tokens['--red'] : hex) : (eff === 'carbon' ? '#FF2E4D' : hex);
    root.style.setProperty('--on-action', onColor(actionHex));
  }
  async function loadThemes() {                            // same single source of truth as Settings
    try {
      const j = await (await fetch('sammy-themes.json', { cache: 'no-cache' })).json();
      const hexish = v => /^#[0-9a-f]{6}$/i.test(clean(v));
      JSON_THEMES = (j.themes || []).filter(t => /^[a-z0-9-]{2,30}$/.test(clean(t.id)) && t.tokens && TOKEN_NAMES.every(n => hexish(t.tokens[n])) && !THEMES.includes(t.id));
      applyTheme(S);
    } catch (e) { /* built-in themes still apply */ }
  }

  /* ---------------- helpers ---------------- */
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    kids.flat().forEach(c => { if (c != null) el.append(c.nodeType ? c : document.createTextNode(c)); });
    return el;
  }
  const svg = (inner, extra) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true'); s.innerHTML = inner; if (extra) s.setAttribute('class', extra); return s; };
  let toastT;
  function toast(msg, err) { const t = $('#toast'); t.textContent = msg; t.className = 'toast' + (err ? ' err' : ''); t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, err ? 6000 : 3200); }

  /* ---------------- state ---------------- */
  let list = [], current = null, S = { startup: 'restore' };
  let menuFor = null, menuMode = 'main', renameFor = null, adding = false, busyId = null, loadError = false, loading = true;

  function avatar(p) {
    const color = isHex(p.color) ? p.color : '#FF8A6B';
    const a = h('span', { class: 'av', 'aria-hidden': 'true', text: (clean(p.name).trim().charAt(0) || '?').toUpperCase() });
    a.style.setProperty('--pc', color); a.style.setProperty('--pon', onColor(color));
    return a;
  }

  function swatches(name, selected, onPick, label) {
    const g = h('div', { class: 'swrow', role: 'radiogroup', 'aria-label': label });
    COLORS.forEach(([hex, nm]) => {
      const input = h('input', { type: 'radio', name, value: hex });
      input.checked = clean(selected).toLowerCase() === hex.toLowerCase();
      input.addEventListener('change', () => onPick(hex));
      const c = h('span', { class: 'sw-c' }); c.style.setProperty('--c', hex); c.style.setProperty('--on', onColor(hex));
      c.append(svg('<path d="M5 12.5l4.5 4.5L19 7"/>'));
      g.append(h('label', { class: 'sw' }, input, c, h('span', { class: 'sr', text: nm })));
    });
    return g;
  }

  /* ---------------- actions ---------------- */
  async function doSwitch(id, name) {
    if (!live || busyId) return;
    busyId = id; render();
    try {
      const r = await bridge.profileSwitch(id);
      if (MOCK) { toast('Preview: Sammy Browser would open ' + (name || 'that profile') + ' now.'); busyId = null; render(); return; }
      if (r === false) throw new Error('The browser could not open that profile.');
      /* on success the browser closes this tab and opens the profile's tabs */
    } catch (e) { busyId = null; render(); toast(e.message || 'Could not switch profile.', true); }
  }
  async function doRename(id, value) {
    const name = clean(value).trim().slice(0, 30), p = list.find(x => x.id === id);
    renameFor = null;
    if (!name || !p || name === p.name) { render(focusCard(id)); return; }
    const old = p.name; p.name = name; render(focusCard(id));
    try { if (!(await bridge.profileRename(id, name))) throw new Error('The browser could not rename that profile.'); }
    catch (e) { p.name = old; render(); toast(e.message, true); }
  }
  async function doColor(id, hex) {
    const p = list.find(x => x.id === id); if (!p) return;
    const old = p.color; p.color = hex; render(focusMenuButton(id));
    try { if (!(await bridge.profileColor(id, hex))) throw new Error('The browser could not change the colour.'); }
    catch (e) { p.color = old; render(); toast(e.message, true); }
  }
  async function doDelete(id) {
    const before = list, p = list.find(x => x.id === id);
    menuFor = null; list = list.filter(x => x.id !== id); render();
    try { if (!(await bridge.profileDelete(id))) throw new Error('The browser refused to delete that profile.'); toast('Deleted ' + (p ? p.name : 'profile') + '.'); }
    catch (e) { list = before; render(); toast(e.message, true); }
  }
  async function doCreate(name, color, errEl, input, btn) {
    name = clean(name).trim().slice(0, 30);
    if (!name) { input.setAttribute('aria-invalid', 'true'); errEl.textContent = 'Give the profile a name.'; input.focus(); return; }
    btn.disabled = true; btn.textContent = 'Creating...';
    try {
      const r = await bridge.profileCreate(name, color);
      if (!r || !r.ok) throw new Error((r && r.error) || 'Could not create the profile.');
      list = list.concat(r.profile); adding = false; render(); toast('Created ' + name + '.');
    } catch (e) { btn.disabled = false; btn.textContent = 'Create'; errEl.textContent = e.message; }
  }

  /* focus targets applied after the next render */
  let afterRender = null;
  const focusCard = id => () => { const b = $(`[data-card="${CSS.escape(id)}"] .pcard-main`); b && b.focus(); };
  const focusMenuButton = id => () => { const b = $(`[data-card="${CSS.escape(id)}"] .pcard-menu`); b && b.focus(); };

  /* ---------------- render ---------------- */
  function menuEl(p) {
    const close = () => { menuFor = null; menuMode = 'main'; render(focusMenuButton(p.id)); };
    const m = h('div', { class: 'menu', role: menuMode === 'main' ? 'menu' : 'group', 'aria-label': p.name + ' options', id: 'menu-' + p.id });
    if (menuMode === 'main') {
      m.append(
        h('button', { class: 'menu-it', type: 'button', role: 'menuitem', onclick: () => { menuFor = null; renameFor = p.id; render(() => { const i = $('.rename'); i && (i.focus(), i.select()); }); } }, svg(ICON.rename), 'Rename'),
        h('button', { class: 'menu-it', type: 'button', role: 'menuitem', onclick: () => { menuMode = 'colour'; render(() => { const r = $('.menu input:checked') || $('.menu input'); r && r.focus(); }); } }, svg(ICON.colour), 'Colour')
      );
      if (p.id !== 'default') {
        m.append(h('div', { class: 'menu-sep', role: 'separator' }));
        const inUse = p.id === current;
        m.append(h('button', { class: 'menu-it danger', type: 'button', role: 'menuitem', disabled: inUse, onclick: () => { menuMode = 'delete'; render(() => { const b = $('.menu [data-no]'); b && b.focus(); }); } }, svg(ICON.trash), 'Delete'));
        if (inUse) m.append(h('p', { class: 'menu-note', text: 'Switch to another profile first.' }));
      }
    } else if (menuMode === 'colour') {
      m.append(h('div', { class: 'menu-sw' }, h('p', { class: 'menu-sw-t', text: 'Profile colour' }), swatches('c-' + p.id, p.color, hex => doColor(p.id, hex), 'Profile colour')));
    } else {
      m.append(
        h('p', { class: 'confirm-t', text: 'Delete ' + p.name + '?' }),
        h('p', { class: 'confirm-d', text: 'Its tabs, logins, history and settings are removed. This cannot be undone.' }),
        h('div', { class: 'confirm-b' },
          h('button', { class: 'btn danger', type: 'button', onclick: () => doDelete(p.id) }, 'Delete'),
          h('button', { class: 'btn', type: 'button', 'data-no': '', onclick: close }, 'Cancel'))
      );
    }
    m.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
      if (menuMode === 'main' && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        const its = $$('.menu-it:not(:disabled)', m), i = its.indexOf(document.activeElement);
        its[(i + (e.key === 'ArrowDown' ? 1 : -1) + its.length) % its.length].focus();
      }
    });
    return m;
  }

  function cardEl(p, i) {
    const isCur = p.id === current, li = h('li', { class: 'pcard' + (isCur ? ' current' : '') + (busyId === p.id ? ' busy' : '') + (p.guest ? ' guest-card' : ''), 'data-card': p.id });
    li.style.setProperty('--i', String(i));
    if (renameFor === p.id) {
      const inp = h('input', { class: 'rename', type: 'text', maxlength: '120', value: p.name, 'aria-label': 'Profile name' });
      let done = false;
      const finish = commit => { if (done) return; done = true; if (commit) doRename(p.id, inp.value); else { renameFor = null; render(focusCard(p.id)); } };
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); finish(true); } else if (e.key === 'Escape') { e.preventDefault(); finish(false); } });
      inp.addEventListener('blur', () => finish(true));
      li.append(h('div', { class: 'rename-card' }, avatar(p), inp, h('p', { class: 'rename-hint', text: 'Enter to save, Esc to cancel' })));
      return li;
    }
    li.append(h('button', { class: 'pcard-main', type: 'button', 'aria-label': 'Open ' + p.name + (isCur ? ' (in use)' : ''), onclick: () => doSwitch(p.id, p.name) },
      avatar(p), h('span', { class: 'pname', text: p.name }), h('span', { class: 'ptag' + (isCur ? '' : ' none'), text: 'In use', 'aria-hidden': isCur ? null : 'true' })));
    if (!p.guest) {
      const open = menuFor === p.id;
      li.append(h('button', { class: 'pcard-menu', type: 'button', 'aria-label': 'Options for ' + p.name, 'aria-haspopup': 'menu', 'aria-expanded': open ? 'true' : 'false', 'aria-controls': open ? 'menu-' + p.id : null,
        onclick: e => { e.stopPropagation(); if (menuFor === p.id) { menuFor = null; render(focusMenuButton(p.id)); } else { menuFor = p.id; menuMode = 'main'; render(() => { const f = $('.menu .menu-it'); f && f.focus(); }); } } },
        (() => { const s = svg('<circle cx="12" cy="5" r="1.9"/><circle cx="12" cy="12" r="1.9"/><circle cx="12" cy="19" r="1.9"/>'); return s; })()));
      if (open) li.append(menuEl(p));
    }
    return li;
  }

  function addEl(i) {
    const li = h('li', { class: 'addcard' }); li.style.setProperty('--i', String(i));
    if (!adding) {
      li.append(h('button', { class: 'add-open', type: 'button', onclick: () => { adding = true; render(() => { const n = $('#newName'); n && n.focus(); }); } },
        h('span', { class: 'add-ic' }, svg('<path d="M12 5v14M5 12h14"/>')), 'Add profile'));
      return li;
    }
    let color = COLORS[(list.length) % COLORS.length][0];
    const err = h('p', { class: 'add-err', role: 'alert' });
    const inp = h('input', { id: 'newName', type: 'text', maxlength: '120', autocomplete: 'off', spellcheck: 'false', placeholder: 'Name or email, e.g. School', 'aria-describedby': 'newErr' });
    err.id = 'newErr';
    inp.addEventListener('input', () => { inp.removeAttribute('aria-invalid'); err.textContent = ''; });
    const create = h('button', { class: 'btn primary', type: 'submit' }, 'Create');
    const form = h('form', { class: 'add-form', 'aria-label': 'Add a profile', novalidate: '' },
      h('div', {}, h('label', { class: 'fl', for: 'newName', text: 'Profile name' }), inp),
      err,
      swatches('new-color', color, hex => { color = hex; }, 'Profile colour'),
      h('div', { class: 'add-b' }, create, h('button', { class: 'btn', type: 'button', onclick: () => { adding = false; render(() => { const b = $('.add-open'); b && b.focus(); }); } }, 'Cancel')));
    form.addEventListener('submit', e => { e.preventDefault(); doCreate(inp.value, color, err, inp, create); });
    form.addEventListener('keydown', e => { if (e.key === 'Escape') { adding = false; render(() => { const b = $('.add-open'); b && b.focus(); }); } });
    $$('input[name="new-color"]', form).forEach(r => { if (r.value.toLowerCase() === color.toLowerCase()) r.checked = true; });
    li.append(form);
    return li;
  }

  function render(after) {
    if (after) afterRender = after;
    const grid = $('#grid');
    grid.replaceChildren();
    if (loading) { for (let i = 0; i < 3; i++) grid.append(h('li', { class: 'skel', 'aria-hidden': 'true' })); grid.setAttribute('aria-busy', 'true'); }
    else {
      grid.removeAttribute('aria-busy');
      if (!live) grid.append(h('li', { class: 'state' }, 'Profiles are only available inside Sammy Browser.'));
      else if (loadError) grid.append(h('li', { class: 'state err' }, h('p', { text: 'Could not load your profiles.' }), h('button', { class: 'btn', type: 'button', onclick: load }, 'Try again')));
      else { list.forEach((p, i) => grid.append(cardEl(p, i))); grid.append(addEl(list.length)); }
    }
    $('#guestBtn').disabled = !live; $('#startupSwitch').disabled = !live;
    $('#startupSwitch').checked = S.startup === 'picker';
    if (afterRender) { const f = afterRender; afterRender = null; f(); }
  }

  /* ---------------- events ---------------- */
  document.addEventListener('click', e => { if (menuFor && !e.target.closest('.menu, .pcard-menu')) { menuFor = null; menuMode = 'main'; render(); } });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && menuFor) { const id = menuFor; menuFor = null; menuMode = 'main'; render(focusMenuButton(id)); } });

  /* arrow keys move between cards like a grid */
  $('#grid').addEventListener('keydown', e => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    const t = e.target; if (!t.matches('.pcard-main, .add-open')) return;
    const items = $$('.pcard-main, .add-open'), i = items.indexOf(t); if (i < 0) return;
    e.preventDefault();
    if (e.key === 'ArrowLeft') return (items[i - 1] || t).focus();
    if (e.key === 'ArrowRight') return (items[i + 1] || t).focus();
    const r = t.getBoundingClientRect(), dir = e.key === 'ArrowDown' ? 1 : -1;
    const cand = items.filter(x => { const b = x.getBoundingClientRect(); return dir > 0 ? b.top > r.bottom - 4 : b.bottom < r.top + 4; });
    if (!cand.length) return;
    const rowY = dir > 0 ? Math.min(...cand.map(x => x.getBoundingClientRect().top)) : Math.max(...cand.map(x => x.getBoundingClientRect().top));
    const row = cand.filter(x => Math.abs(x.getBoundingClientRect().top - rowY) < 8);
    row.sort((a, b) => Math.abs(a.getBoundingClientRect().left - r.left) - Math.abs(b.getBoundingClientRect().left - r.left));
    row[0].focus();
  });

  /* keyboard shortcuts for the picker: 1-9 open that profile, N adds one, G is a Guest window, Esc leaves */
  document.addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
    const t = e.target; if (t && t.matches && t.matches('input, textarea, select, [contenteditable="true"]')) return;
    if (menuFor || adding) return;                                   // those have their own Esc handling
    const k = e.key.toLowerCase();
    if (k === 'escape') { e.preventDefault(); location.href = '/newtab.html'; return; }
    if (k === 'n') { const b = $('.add-open'); if (b) { e.preventDefault(); b.click(); } return; }
    if (k === 'g') { const b = $('#guestBtn'); if (b && !b.disabled) { e.preventDefault(); b.click(); } return; }
    if (/^[1-9]$/.test(k)) { const c = $$('.pcard-main')[Number(k) - 1]; if (c) { e.preventDefault(); c.click(); } }
  });

  $('#guestBtn').addEventListener('click', () => doSwitch('guest', 'a Guest window'));
  $('#startupSwitch').addEventListener('change', async e => {
    const box = e.target, want = box.checked ? 'picker' : 'restore', prev = S.startup;
    S.startup = want;
    try { const r = await bridge.setSetting('startup', want); if (!r || !r.ok) throw new Error((r && r.error) || 'The browser refused that change.'); }
    catch (err) { S.startup = prev; box.checked = prev === 'picker'; toast(err.message, true); }
  });

  /* ---------------- ripple + spotlight (skipped when motion is reduced) ---------------- */
  const reduced = () => root.dataset.motion === 'reduced' || matchMedia('(prefers-reduced-motion: reduce)').matches;
  document.addEventListener('pointerdown', e => {
    if (reduced() || e.button > 0) return;
    const t = e.target.closest('.pcard-main, .add-open, .guest, .btn, .menu-it, .sw-c');
    if (!t || t.disabled) return;
    const r = t.getBoundingClientRect(), s = document.createElement('span');
    s.className = 'ripple';
    s.style.setProperty('--rx', (e.clientX - r.left) + 'px'); s.style.setProperty('--ry', (e.clientY - r.top) + 'px');
    s.style.setProperty('--rs', Math.max(r.width, r.height) * 2.4 + 'px');
    t.appendChild(s); s.addEventListener('animationend', () => s.remove());
  });
  let spotEl = null, sx = 0, sy = 0, raf = 0;
  document.addEventListener('pointermove', e => {
    if (reduced() || e.pointerType === 'touch') return;
    const c = e.target.closest('.pcard-main'); if (!c) return;
    spotEl = c; sx = e.clientX; sy = e.clientY;
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; const r = spotEl.getBoundingClientRect(); spotEl.style.setProperty('--mx', (sx - r.left) + 'px'); spotEl.style.setProperty('--my', (sy - r.top) + 'px'); });
  }, { passive: true });

  /* ---------------- load ---------------- */
  async function load() {
    loading = true; loadError = false; render();
    if (!live) { loading = false; render(); return; }
    try {
      const [p, s] = await Promise.all([bridge.profiles(), bridge.getSettings()]);
      list = (p && p.list) || []; current = p && p.current; S = s || S; applyTheme(S); loadThemes();
      loading = false; render();
      setTimeout(() => document.body.classList.add('ready'), 1100); // entrance animation plays once, never on later updates
    } catch (e) { loading = false; loadError = true; render(); }
  }

  if (MOCK) { $('#previewBadge').hidden = false; $('#settingsLink').href = 'settings.html?mock=1'; }
  if (!live) $('#offlineBanner').hidden = false;
  load();
})();
