/* Shared helpers for Sammy's browser pages (History, Bookmarks, Downloads, Extensions).
   Data comes from window.sammyBrowser, the scoped bridge the browser exposes on these pages only. */
(() => {
  const B = window.sammyBrowser;
  const root = document.documentElement;
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const icon = (name, cls = 'i sm') => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('class', cls); s.setAttribute('aria-hidden', 'true'); const u = document.createElementNS('http://www.w3.org/2000/svg', 'use'); u.setAttribute('href', '#i-' + name); s.append(u); return s; };
  const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
  const fmtBytes = (b) => (b > 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : b > 1e3 ? Math.round(b / 1e3) + ' KB' : (b || 0) + ' B');
  const time = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const dayLabel = (ms) => { const d = new Date(ms), n = new Date(); const sd = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime(); const diff = Math.round((sd(n) - sd(d)) / 864e5);
    if (diff === 0) return 'Today'; if (diff === 1) return 'Yesterday'; if (diff < 7) return d.toLocaleDateString([], { weekday: 'long' }); return d.toLocaleDateString([], { day: 'numeric', month: 'long', year: d.getFullYear() === n.getFullYear() ? undefined : 'numeric' }); };
  const favPh = (url) => el('span', 'fav-ph', (hostOf(url) || '·')[0]);

  // theme + accent + motion from the browser's settings, the same rules the shell uses
  const mixWhite = (hex, k) => { const n = parseInt(hex.slice(1), 16); const c = [16, 8, 0].map((s) => Math.round(((n >> s) & 255) * (1 - k) + 255 * k)); return '#' + c.map((v) => v.toString(16).padStart(2, '0')).join(''); };
  let jsonThemes = null; const keys = new Set();
  async function applySettings(s) {
    if (!s) return; root.dataset.theme = s.theme || 'carbon'; root.dataset.motion = s.motion || 'full'; root.style.setProperty('--fs', String(s.fontScale || 1));
    for (const k of keys) root.style.removeProperty(k); keys.clear();
    if (jsonThemes === null) jsonThemes = await fetch('/sammy-themes.json').then((x) => x.json()).then((j) => j.themes || []).catch(() => []);
    const t = jsonThemes.find((x) => x.id === s.theme); if (t) for (const [k, v] of Object.entries(t.tokens || {})) if (/^--[a-z0-9-]+$/.test(k) && /^[#a-z0-9(),.% -]+$/i.test(String(v))) { root.style.setProperty(k, String(v)); keys.add(k); }
    for (const k of ['--blue-deep', '--blue', '--blue-hi', '--on-accent']) root.style.removeProperty(k);
    if (s.accent && /^#[0-9a-f]{6}$/i.test(s.accent) && !['#5EC8FF', '#4D88F5'].includes(s.accent.toUpperCase())) { root.style.setProperty('--blue-deep', s.accent); root.style.setProperty('--blue', s.theme === 'light' ? s.accent : mixWhite(s.accent, .25)); root.style.setProperty('--blue-hi', s.theme === 'light' ? s.accent : mixWhite(s.accent, .45));
      const n = parseInt(s.accent.slice(1), 16), lin = [16, 8, 0].map((q) => { const v = ((n >> q) & 255) / 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }); root.style.setProperty('--on-accent', 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2] > .3 ? '#0B0D12' : '#FFFFFF'); }
  }
  async function boot() { if (!B) return; try { await applySettings(await B.getSettings()); } catch { /* keep default theme */ } document.addEventListener('visibilitychange', async () => { if (!document.hidden) try { await applySettings(await B.getSettings()); } catch { /* ignore */ } }); }

  const PAGES = [['history', 'History', 'history'], ['bookmarks', 'Bookmarks', 'bookmark'], ['downloads', 'Downloads', 'download'], ['extensions', 'Extensions', 'puzzle'], ['profiles', 'Profiles', 'users'], ['settings', 'Settings', 'settings']];
  function side(active) {
    const s = document.getElementById('side'); if (!s) return; const b = el('div', 'brandrow'); const m = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); m.setAttribute('class', 'mark'); const u = document.createElementNS('http://www.w3.org/2000/svg', 'use'); u.setAttribute('href', '#sammy-mark'); m.append(u); b.append(m, el('span', null, 'Sammy')); s.append(b);
    for (const [id, name, ic] of PAGES) { const a = el('a', 'nav'); a.href = '/' + id + '.html'; a.append(icon(ic), el('span', null, name)); a.title = name; if (id === active) a.setAttribute('aria-current', 'page'); s.append(a); }
  }
  function toast(msg, kind = '', undo) {
    let host = document.getElementById('toasts'); if (!host) { host = el('div', 'toasts'); host.id = 'toasts'; host.setAttribute('role', 'status'); host.setAttribute('aria-live', 'polite'); document.body.append(host); }
    const t = el('div', 'toast ' + kind); t.append(icon(kind === 'ok' ? 'circle-check' : kind === 'bad' ? 'circle-alert' : 'info'), el('span', null, msg));
    const close = () => { t.classList.add('out'); setTimeout(() => t.remove(), 160); };
    if (undo) { const b = el('button', 'btn ghost sm', 'Undo'); b.type = 'button'; b.onclick = () => { close(); undo(); }; t.append(b); }
    host.append(t); setTimeout(close, undo ? 6000 : 3000);
  }
  function confirm(title, text, yes = 'Delete') {
    return new Promise((res) => { const prev = document.activeElement; const sc = el('div', 'scrim'); const m = el('div', 'modal'); m.setAttribute('role', 'alertdialog'); m.setAttribute('aria-modal', 'true'); m.setAttribute('aria-label', title);
      const a = el('div', 'actions'); const no = el('button', 'btn ghost', 'Cancel'); no.type = 'button'; const ok = el('button', 'btn danger solid', yes); ok.type = 'button';
      const done = (v) => { sc.classList.add('out'); setTimeout(() => { sc.remove(); prev?.focus?.(); }, 150); res(v); }; no.onclick = () => done(false); ok.onclick = () => done(true); sc.onclick = (e) => { if (e.target === sc) done(false); };
      sc.onkeydown = (e) => { if (e.key === 'Escape') done(false); if (e.key === 'Tab') { const f = [no, ok]; const i = f.indexOf(document.activeElement); e.preventDefault(); f[(i + (e.shiftKey ? -1 : 1) + 2) % 2].focus(); } };
      a.append(no, ok); m.append(el('h2', null, title), el('p', null, text), a); sc.append(m); document.body.append(sc); no.focus(); });
  }
  const offline = (host) => { const b = el('div', 'banner err'); b.setAttribute('role', 'alert'); b.append(icon('circle-alert', 'i'), el('span', null, 'Open this page in Sammy Browser to see your real data. It is not connected to a browser right now.')); host.prepend(b); };
  const empty = (ic, title, text) => { const e = el('div', 'empty'); e.append(icon(ic, 'i'), el('b', null, title), el('p', null, text)); return e; };
  const debounce = (fn, ms = 120) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const searchBox = (placeholder, onInput) => { const w = el('div', 'search'); w.setAttribute('role', 'search'); w.append(icon('search', 'i sm')); const i = el('input', 'input'); i.type = 'search'; i.placeholder = placeholder; i.setAttribute('aria-label', placeholder); i.autocomplete = 'off'; i.spellcheck = false; const c = el('button', 'ico sm clr'); c.type = 'button'; c.hidden = true; c.setAttribute('aria-label', 'Clear search'); c.append(icon('x', 'i xs'));
    i.oninput = () => { c.hidden = !i.value; onInput(i.value.trim()); }; c.onclick = () => { i.value = ''; c.hidden = true; onInput(''); i.focus(); }; w.append(i, c); return { box: w, input: i }; };
  window.SP = { B, el, icon, hostOf, fmtBytes, time, dayLabel, favPh, boot, side, toast, confirm, offline, empty, debounce, searchBox };
  document.addEventListener('keydown', (e) => { if (e.key === '/' && !/input|textarea|select/i.test(document.activeElement?.tagName || '')) { const i = document.querySelector('.search input'); if (i) { e.preventDefault(); i.focus(); } } });
})();
