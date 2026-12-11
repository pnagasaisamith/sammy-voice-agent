// ═════════════════════════════════════════════════════════════════════════════
// SAMMY — interaction + motion layer.
//
// Loaded BEFORE sammy-panels.js / sammy.js. Everything here is additive:
// it decorates DOM the other files build (via MutationObservers and delegated
// listeners) and exposes a small window.SammyFx API they may call. Nothing in
// this file fetches, invents or simulates data: the only network calls are the
// nav badges (the same /api/alarms and /api/missions the panels already read)
// and the optional shared palette file /sammy-themes.json.
//
// Ideas ported (original code, plain JS/CSS — no React/Tailwind) from 21st.dev
// patterns: spotlight/border-glow cards, Raycast-style command palette,
// shared-layout sliding indicators, ripple buttons, circular theme reveal,
// count-up stat numbers, skeleton loaders. See the report for the list.
// ═════════════════════════════════════════════════════════════════════════════
(() => {
  'use strict';

  const NS = 'http://www.w3.org/2000/svg';
  const root = document.documentElement;
  const $ = (id) => document.getElementById(id);
  const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* private mode */ } },
  };

  const Fx = (window.SammyFx = {});

  /** <svg class="ic"><use href="#i-NAME"/></svg> — the one icon family. */
  Fx.icon = (name, cls = '') => {
    const s = document.createElementNS(NS, 'svg');
    s.setAttribute('class', ('ic ' + cls).trim());
    s.setAttribute('aria-hidden', 'true');
    const u = document.createElementNS(NS, 'use');
    u.setAttribute('href', '#i-' + name);
    s.appendChild(u);
    return s;
  };

  // ── Palettes (shared theme file) ──────────────────────────────────────────
  // /sammy-themes.json is written by another agent. When present, its tokens
  // (--carbon-0..4, --line, --line-hi, --ctl, --fg, --fg-2, --mut, --red,
  // --red-hi, accent, primaryAction) override the Carbon defaults in CSS.
  // Absent or malformed: Carbon stays, nothing breaks.
  let palettes = [];
  let activePalette = null;
  let appliedKeys = [];

  function normalisePalettes(data) {
    if (!data || typeof data !== 'object') return [];
    const src = data.themes ?? data.palettes ?? data;
    let list = [];
    if (Array.isArray(src)) list = src.map((t, i) => ({ id: String(t?.id ?? t?.name ?? i), ...t }));
    else list = Object.entries(src).filter(([, v]) => v && typeof v === 'object' && !Array.isArray(v)).map(([id, v]) => ({ id, ...v }));
    return list.filter((t) => t.tokens || t.vars || t.accent || t.primaryAction || Object.keys(t).some((k) => k.startsWith('--')));
  }

  function clearPalette() {
    for (const k of appliedKeys) root.style.removeProperty(k);
    appliedKeys = [];
  }

  function applyPalette(p) {
    clearPalette();
    if (!p) return;
    const set = (k, v) => { if (typeof v === 'string' && v) { root.style.setProperty(k, v); appliedKeys.push(k); } };
    const tokens = p.tokens || p.vars || {};
    // --ctl in the shared file is a control colour of its own; Sammy's control
    // FILL is --ctl-bg (kept neutral so inputs/buttons stay legible), so skip it.
    for (const [k, v] of Object.entries(tokens)) { if (k === '--ctl' || k === 'ctl') continue; set(k.startsWith('--') ? k : '--' + k, v); }
    for (const [k, v] of Object.entries(p)) if (k.startsWith('--') && k !== '--ctl') set(k, v);
    if (p.accent) { set('--accent', p.accent); set('--accent-hi', p.accent); }
    if (p.primaryAction) {
      // "red" / "red-hi" mean the palette's own token; anything else is a colour.
      const isColour = /^(#|rgb|hsl|oklch|color\()/i.test(p.primaryAction);
      const base = isColour ? p.primaryAction : `var(--${/^red/.test(p.primaryAction) ? 'red' : p.primaryAction.replace(/^--/, '')})`;
      set('--primary-a', base);
      set('--primary-b', `color-mix(in srgb, ${base} 62%, #000)`);
    }
  }

  /** Light mode is Sammy's own token set; shared dark palettes only apply in dark. */
  function syncPalette() {
    if (root.getAttribute('data-theme') === 'light') applyPalette(null);
    else applyPalette(activePalette);
  }

  Fx.palettes = () => palettes.slice();
  Fx.activePalette = () => activePalette?.id ?? null;
  Fx.setPalette = (id) => {
    activePalette = palettes.find((p) => p.id === id) || null;
    if (activePalette) store.set('sammy-palette', activePalette.id); else store.del('sammy-palette');
    syncPalette();
  };

  async function loadPalettes() {
    let data = null;
    try {
      const r = await fetch('/sammy-themes.json', { cache: 'no-cache' });
      if (r.ok && /json/i.test(r.headers.get('content-type') || '')) data = await r.json();
    } catch { /* no shared theme file — Carbon defaults */ }
    palettes = normalisePalettes(data);
    if (!palettes.length) return;
    const want = store.get('sammy-palette') || data?.default || data?.active || null;
    activePalette = palettes.find((p) => p.id === want) || null;
    syncPalette();
  }

  new MutationObserver(syncPalette).observe(root, { attributes: true, attributeFilter: ['data-theme'] });

  // ── Theme toggle with a circular reveal ───────────────────────────────────
  Fx.toggleTheme = (ev, force) => {
    const cur = root.getAttribute('data-theme');
    const sysDark = matchMedia('(prefers-color-scheme: dark)').matches;
    const next = force || (cur ? (cur === 'dark' ? 'light' : 'dark') : (sysDark ? 'light' : 'dark'));
    const apply = () => { root.setAttribute('data-theme', next); store.set('sammy-theme', next); };
    if (!document.startViewTransition || reduced() || document.hidden) { apply(); return; }
    const x = ev?.clientX ?? innerWidth - 40;
    const y = ev?.clientY ?? 28;
    const r = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    root.classList.add('vt-theme');
    let t;
    try { t = document.startViewTransition(apply); } catch { root.classList.remove('vt-theme'); apply(); return; }
    t.ready.then(() => {
      root.animate(
        { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${r}px at ${x}px ${y}px)`] },
        { duration: 560, easing: 'cubic-bezier(.22,1,.36,1)', pseudoElement: '::view-transition-new(root)' },
      );
    }).catch(() => {});
    t.updateCallbackDone.catch(() => {});
    t.finished.catch(() => {}).then(() => root.classList.remove('vt-theme'));
  };

  // ── Panel transitions (View Transition API, instant fallback) ─────────────
  let firstRoute = true;
  Fx.transition = (fn) => {
    if (firstRoute || !document.startViewTransition || reduced() || document.hidden) { firstRoute = false; return fn(); }
    root.classList.add('vt-panel');
    try {
      const t = document.startViewTransition(() => { fn(); });
      // A newer navigation skips this transition (AbortError) — expected, not an error.
      t.ready.catch(() => {});
      t.updateCallbackDone.catch(() => {});
      t.finished.catch(() => {}).then(() => root.classList.remove('vt-panel'));
    } catch { root.classList.remove('vt-panel'); fn(); }
    return undefined;
  };

  // ── Skeleton loader — shown until the panel appends its first real child ──
  Fx.skeleton = (host) => {
    const s = document.createElement('div');
    s.className = 'skeleton-stack';
    s.setAttribute('aria-hidden', 'true');
    const card = (lines) => `<div class="sk-card">${lines.map((c) => `<i class="skel ${c}"></i>`).join('')}</div>`;
    s.innerHTML =
      card(['w30', 'h26 w55', 'w70']) +
      `<div class="sk-row">${card(['w40', 'h26 w35', 'w60'])}${card(['w40', 'h26 w35', 'w60'])}</div>` +
      card(['w25', 'w90', 'w80', 'w65']);
    host.appendChild(s);
    let done = false;
    let obs = null;
    const stop = () => { if (done) return; done = true; obs?.disconnect(); s.remove(); };
    obs = new MutationObserver(() => { for (const c of host.children) if (c !== s) { stop(); break; } });
    obs.observe(host, { childList: true });
    setTimeout(stop, 20000);
    return stop;
  };

  // ── Sidebar: sliding active pill, titles, aria-current, badges, pin ───────
  const nav = $('nav');
  let pill = null;

  let pillPlaced = false;
  function placePill() {
    if (!nav || !pill) return;
    const a = nav.querySelector('.nav-item.active');
    if (!a) { pill.style.opacity = '0'; return; }
    pill.style.opacity = '1';
    pill.style.height = a.offsetHeight + 'px';
    pill.style.transform = `translateY(${a.offsetTop}px)`;
    if (!pillPlaced) {
      // First placement snaps into position; transitions switch on afterwards.
      pillPlaced = true;
      requestAnimationFrame(() => requestAnimationFrame(() => pill.classList.add('ready')));
    }
  }

  function decorateNav() {
    if (!nav) return;
    if (!pill) {
      pill = document.createElement('span');
      pill.className = 'nav-pill';
      pill.setAttribute('aria-hidden', 'true');
      nav.prepend(pill);
    }
    for (const b of nav.querySelectorAll('.nav-item')) {
      const label = b.querySelector('span')?.textContent;
      if (label && !b.title) b.title = label;
      const on = b.classList.contains('active');
      if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    }
    for (const s of nav.querySelectorAll('.nav-sep')) s.setAttribute('role', 'presentation');
    placePill();
  }
  if (nav) {
    // Ignore mutations caused by the pill itself (its class/style change) —
    // reacting to those would loop forever.
    new MutationObserver((recs) => {
      if (recs.every((r) => r.target === pill || pill?.contains(r.target))) return;
      decorateNav();
    }).observe(nav, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    window.addEventListener('resize', placePill);
    // The rail widens on hover; item offsets do not change, but fonts can.
    document.fonts?.ready?.then(placePill);
  }

  function setBadge(id, n, quiet) {
    const b = nav?.querySelector(`.nav-item[data-id="${id}"]`);
    if (!b) return;
    let el = b.querySelector('.badge');
    if (!n) { el?.remove(); return; }
    if (!el) { el = document.createElement('span'); el.className = 'badge'; b.appendChild(el); }
    el.textContent = n > 99 ? '99+' : String(n);
    el.classList.toggle('quiet', !!quiet);
    el.setAttribute('aria-label', `${n} ${id === 'reminders' ? 'pending' : 'total'}`);
  }

  // Real counts only: pending alarms and the number of recorded missions.
  async function refreshBadges() {
    if (document.hidden) return;
    try {
      const j = await (await fetch('/api/alarms')).json();
      setBadge('reminders', (j.alarms || []).filter((a) => !a.dismissed).length);
    } catch { /* leave the badge as it was */ }
    try {
      const j = await (await fetch('/api/missions')).json();
      // A number on the rail means "this needs you", not how many missions have ever run.
      const waiting = (j.missions || []).filter((m) => m.status === 'WAITING_FOR_USER' && Date.now() - new Date(m.updatedAt || m.createdAt).getTime() < 30 * 60 * 1000);
      setBadge('history', waiting.length, true);
    } catch { /* leave the badge as it was */ }
  }
  Fx.refreshBadges = refreshBadges;
  setTimeout(refreshBadges, 1200);
  setInterval(refreshBadges, 60000);

  // Pin: keep the rail open (the auto-collapse stays the default).
  const app = document.querySelector('.app');
  const pinBtn = $('pinSide');
  function setPinned(on, persist = true) {
    app?.classList.toggle('pinned', on);
    if (on) app?.classList.add('side-expanded');
    pinBtn?.setAttribute('aria-pressed', on ? 'true' : 'false');
    if (pinBtn) { pinBtn.title = on ? 'Unpin sidebar' : 'Pin sidebar open'; pinBtn.setAttribute('aria-label', pinBtn.title); }
    if (persist) store.set('sammy-side-pin', on ? '1' : '0');
    setTimeout(() => placePill(false), 320);
  }
  Fx.isPinned = () => !!app?.classList.contains('pinned');
  Fx.togglePin = () => setPinned(!Fx.isPinned());
  pinBtn?.addEventListener('click', () => Fx.togglePin());
  // Wide screens open pinned by default (labels visible); the pin button
  // collapses to the icon rail and that choice is remembered.
  if (store.get('sammy-side-pin') === '1' || (store.get('sammy-side-pin') == null && window.innerWidth >= 1100)) setPinned(true, false);

  // The "who" block acts as a button — make it keyboard-reachable too.
  $('who')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click(); }
  });

  // ── Pointer effects: spotlight-follow + ripple ────────────────────────────
  let moveRaf = 0;
  let lastMove = null;
  document.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'touch') return;
    lastMove = e;
    if (moveRaf) return;
    moveRaf = requestAnimationFrame(() => {
      moveRaf = 0;
      let n = lastMove.target?.closest?.('.spot');
      while (n) {
        const r = n.getBoundingClientRect();
        n.style.setProperty('--mx', `${lastMove.clientX - r.left}px`);
        n.style.setProperty('--my', `${lastMove.clientY - r.top}px`);
        n = n.parentElement?.closest('.spot') || null;
      }
    });
  }, { passive: true });

  const RIPPLE_SEL = '.btn,.send,.tbtn,.iconbtn,.news-pill,.stopb,.nav-item,.cmdk-trigger,.wake-btn,.settings-gear,.pin-btn';
  document.addEventListener('pointerdown', (e) => {
    if (reduced() || e.button) return;
    const b = e.target?.closest?.(RIPPLE_SEL);
    if (!b || b.disabled) return;
    const r = b.getBoundingClientRect();
    const d = Math.max(r.width, r.height) * 2;
    const s = document.createElement('span');
    s.className = 'ripple';
    s.style.cssText = `width:${d}px;height:${d}px;left:${e.clientX - r.left - d / 2}px;top:${e.clientY - r.top - d / 2}px`;
    b.appendChild(s);
    s.addEventListener('animationend', () => s.remove(), { once: true });
    setTimeout(() => s.remove(), 900);
  }, { passive: true });

  // ── Count-up for stat numbers ─────────────────────────────────────────────
  const COUNT_RE = /^(\$|₹)?(\d[\d,]*(?:\.\d+)?)(%|ms|°C|°|s|k|M)?$/;
  function countUp(el) {
    if (el.dataset.counted || reduced()) return;
    const text = (el.textContent || '').trim();
    const m = COUNT_RE.exec(text);
    if (!m) return;
    const target = parseFloat(m[2].replace(/,/g, ''));
    if (!Number.isFinite(target) || target === 0 || target > 1e9) return;
    el.dataset.counted = '1';
    const decimals = (m[2].split('.')[1] || '').length;
    const fmt = (v) => {
      const n = decimals ? v.toFixed(decimals) : String(Math.round(v));
      return (m[1] || '') + (m[2].includes(',') ? Number(n).toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals }) : n) + (m[3] || '');
    };
    const t0 = performance.now();
    const dur = 750;
    const tick = (now) => {
      const k = Math.min(1, (now - t0) / dur);
      const eased = 1 - Math.pow(1 - k, 3);
      el.textContent = k < 1 ? fmt(target * eased) : text;
      if (k < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  // ── Sliding indicator for segmented controls (shared-layout tabs) ─────────
  function segmented(container, itemSel) {
    if (container.dataset.seg) return;
    container.dataset.seg = '1';
    container.classList.add('seg');
    const ind = document.createElement('span');
    ind.className = 'seg-ind';
    ind.setAttribute('aria-hidden', 'true');
    container.prepend(ind);
    let first = true;
    const place = () => {
      const a = container.querySelector(itemSel + '.active');
      if (!a) { ind.style.opacity = '0'; return; }
      ind.style.opacity = '1';
      ind.style.width = a.offsetWidth + 'px';
      ind.style.height = a.offsetHeight + 'px';
      ind.style.transform = `translate(${a.offsetLeft}px,${a.offsetTop}px)`;
      if (first) { first = false; requestAnimationFrame(() => requestAnimationFrame(() => ind.classList.add('ready'))); }
    };
    new MutationObserver(() => requestAnimationFrame(place)).observe(container, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
    requestAnimationFrame(place);
    new ResizeObserver(place).observe(container);
  }

  // ── Decorate whatever the router / panels render ──────────────────────────
  const SPOT_SEL = '.panel,.stat,.src,.wh-sub,.answer,.weather-square,.news-hero';
  function enhance(n) {
    if (n.matches?.(SPOT_SEL)) n.classList.add('spot');
    n.querySelectorAll?.(SPOT_SEL).forEach((x) => x.classList.add('spot'));

    const counters = [];
    if (n.matches?.('.stat .v,.flip-front .v,.wsq-temp')) counters.push(n);
    n.querySelectorAll?.('.stat .v,.flip-front .v,.wsq-temp').forEach((x) => counters.push(x));
    counters.forEach(countUp);

    if (n.parentElement?.classList.contains('pad') && n.nodeType === 1) {
      const idx = [...n.parentElement.children].indexOf(n);
      n.style.setProperty('--i', String(Math.min(Math.max(idx, 0), 8)));
    }

    const segHosts = [];
    if (n.matches?.('.news-pills')) segHosts.push([n, '.news-pill']);
    if (n.matches?.('.phase-strip')) segHosts.push([n, '.phase']);
    n.querySelectorAll?.('.news-pills').forEach((x) => segHosts.push([x, '.news-pill']));
    n.querySelectorAll?.('.phase-strip').forEach((x) => segHosts.push([x, '.phase']));
    segHosts.forEach(([c, sel]) => segmented(c, sel));

    // Honest empty states: only decorate, never replace their text.
    if (n.matches?.('.empty')) n.setAttribute('role', 'status');
  }
  const viewEl = $('view');
  if (viewEl) {
    new MutationObserver((muts) => {
      for (const m of muts) for (const n of m.addedNodes) if (n.nodeType === 1) enhance(n);
    }).observe(viewEl, { childList: true, subtree: true });
  }

  // Keep aria-pressed honest on the toggle-style controls the JS flips via class.
  const PRESSED = ['btn-deep', 'btn-mic', 'wakeBtn'];
  function syncPressed() {
    for (const id of PRESSED) { const b = $(id); if (b) b.setAttribute('aria-pressed', b.classList.contains('on') ? 'true' : 'false'); }
  }
  for (const id of PRESSED) {
    const b = $(id);
    if (b) new MutationObserver(syncPressed).observe(b, { attributes: true, attributeFilter: ['class'] });
  }

  // ── "Sammy is working" bar — tied to the real body.busy flag ──────────────
  const workbar = $('workbar');
  let wbTimer = null;
  let wbStart = 0;
  function readActivity() {
    const t = document.querySelector('#thread .turn:last-child .act-text');
    const txt = t?.textContent?.trim();
    const out = $('wbText');
    if (out && txt && out.textContent !== txt) out.textContent = txt;
  }
  function wbTick() {
    const s = Math.floor((Date.now() - wbStart) / 1000);
    const out = $('wbTime');
    if (out) out.textContent = s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
    readActivity();
  }
  function syncBusy() {
    const busy = document.body.classList.contains('busy');
    if (!workbar) return;
    if (busy && workbar.hidden) {
      wbStart = Date.now();
      workbar.hidden = false;
      const out = $('wbText'); if (out) out.textContent = 'Sammy is working';
      wbTick();
      wbTimer = setInterval(wbTick, 500);
    } else if (!busy && !workbar.hidden) {
      clearInterval(wbTimer); wbTimer = null;
      workbar.hidden = true;
    }
  }
  new MutationObserver(syncBusy).observe(document.body, { attributes: true, attributeFilter: ['class'] });

  // ── Command palette (Ctrl/Cmd+K) ──────────────────────────────────────────
  const cmdk = $('cmdk');
  const cmdInput = $('cmdkInput');
  const cmdList = $('cmdkList');
  let cmdItems = [];
  let cmdIdx = 0;
  let cmdReturnFocus = null;

  function buildItems() {
    const out = [];
    let sections = [];
    try { sections = typeof SECTIONS !== 'undefined' ? SECTIONS : []; } catch { sections = []; }
    for (const s of sections) {
      if (!s.id) continue;
      out.push({ group: 'Go to', label: s.title, hint: s.sub || '', icon: s.id === 'history' ? 'history' : s.icon, kw: s.label, run: () => window.go(s.id) });
    }
    out.push({ group: 'Actions', label: 'Toggle light / dark theme', hint: 'Appearance', icon: 'sun', kw: 'theme dark light appearance', run: () => Fx.toggleTheme() });
    out.push({ group: 'Actions', label: Fx.isPinned() ? 'Unpin sidebar' : 'Pin sidebar open', hint: 'Navigation', icon: 'pin', kw: 'sidebar rail collapse', run: () => Fx.togglePin() });
    out.push({ group: 'Actions', label: 'Start a new chat message', hint: 'Focuses the composer', icon: 'chat', kw: 'ask message compose', run: () => { window.go('chat'); setTimeout(() => $('input')?.focus(), 80); } });
    out.push({ group: 'Actions', label: 'Reload this panel', hint: 'Re-fetch from the backend', icon: 'reload', kw: 'refresh', run: () => window.Panels?.reload?.() });
    if (palettes.length) {
      out.push({ group: 'Palette', label: 'Palette: Carbon (default)', hint: !activePalette ? 'Active' : '', icon: 'palette', kw: 'theme colors carbon', run: () => Fx.setPalette(null) });
      for (const p of palettes) out.push({ group: 'Palette', label: `Palette: ${p.name || p.label || p.id}`, hint: activePalette?.id === p.id ? 'Active' : '', icon: 'palette', kw: 'theme colors ' + p.id, run: () => Fx.setPalette(p.id) });
    }
    return out;
  }

  function score(item, q) {
    const hay = `${item.label} ${item.kw || ''} ${item.hint || ''}`.toLowerCase();
    const label = item.label.toLowerCase();
    if (label.startsWith(q)) return 100 - label.length * 0.1;
    if (label.includes(q)) return 70;
    if (hay.includes(q)) return 50;
    let i = 0;
    for (const ch of hay) { if (ch === q[i]) i++; if (i === q.length) return 20; }
    return 0;
  }

  function renderPalette() {
    const q = cmdInput.value.trim().toLowerCase();
    const raw = cmdInput.value.trim();
    let list = buildItems();
    if (q) list = list.map((it) => ({ it, s: score(it, q) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).map((x) => x.it);
    // Free text can always be handed to Sammy as a real mission request.
    if (raw.length >= 2) list = [...list, { group: 'Ask Sammy', label: `Ask Sammy: “${raw.length > 70 ? raw.slice(0, 69) + '…' : raw}”`, hint: 'Opens chat and sends it', icon: 'sparkles', run: () => window.Panels?.runGoal?.(raw) }];
    cmdItems = list;
    cmdIdx = Math.min(cmdIdx, Math.max(0, list.length - 1));
    cmdList.replaceChildren();
    if (!list.length) {
      const e = document.createElement('div');
      e.className = 'cmdk-empty';
      e.textContent = 'Nothing matches. Keep typing to ask Sammy instead.';
      cmdList.appendChild(e);
      cmdInput.removeAttribute('aria-activedescendant');
      return;
    }
    let lastGroup = null;
    list.forEach((it, i) => {
      if (it.group !== lastGroup) {
        lastGroup = it.group;
        const g = document.createElement('div');
        g.className = 'cmdk-group';
        g.setAttribute('role', 'presentation');
        g.textContent = it.group;
        cmdList.appendChild(g);
      }
      const row = document.createElement('div');
      row.className = 'cmdk-item' + (i === cmdIdx ? ' on' : '');
      row.id = 'cmdk-opt-' + i;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', i === cmdIdx ? 'true' : 'false');
      row.append(Fx.icon(it.icon || 'chevron-right'));
      const t = document.createElement('span'); t.className = 'cmdk-t'; t.textContent = it.label;
      row.appendChild(t);
      if (it.hint) { const h = document.createElement('span'); h.className = 'cmdk-h'; h.textContent = it.hint; row.appendChild(h); }
      row.addEventListener('pointermove', () => { if (cmdIdx !== i) { cmdIdx = i; paintActive(); } });
      row.addEventListener('click', () => runItem(i));
      cmdList.appendChild(row);
    });
    cmdInput.setAttribute('aria-activedescendant', 'cmdk-opt-' + cmdIdx);
  }

  function paintActive() {
    cmdList.querySelectorAll('.cmdk-item').forEach((n, i) => {
      const on = i === cmdIdx;
      n.classList.toggle('on', on);
      n.setAttribute('aria-selected', on ? 'true' : 'false');
      if (on) n.scrollIntoView({ block: 'nearest' });
    });
    cmdInput.setAttribute('aria-activedescendant', 'cmdk-opt-' + cmdIdx);
  }

  function runItem(i) {
    const it = cmdItems[i];
    if (!it) return;
    closePalette(false);
    try { it.run(); } catch (e) { console.error('Command failed:', e); }
  }

  function openPalette() {
    if (!cmdk || !cmdk.hidden) return;
    cmdReturnFocus = document.activeElement;
    cmdInput.value = '';
    cmdIdx = 0;
    cmdk.hidden = false;
    document.body.classList.add('cmdk-open');
    renderPalette();
    requestAnimationFrame(() => cmdInput.focus());
  }
  function closePalette(restore = true) {
    if (!cmdk || cmdk.hidden) return;
    cmdk.hidden = true;
    document.body.classList.remove('cmdk-open');
    if (restore && cmdReturnFocus?.focus) cmdReturnFocus.focus();
  }
  Fx.openPalette = openPalette;
  Fx.closePalette = closePalette;

  cmdInput?.addEventListener('input', () => { cmdIdx = 0; renderPalette(); });
  cmdk?.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closePalette(); });
  $('cmdkTrigger')?.addEventListener('click', openPalette);

  // Capture phase: runs before sammy.js's own document key handlers, so Esc
  // closes the palette instead of stopping a running mission underneath it.
  document.addEventListener('keydown', (e) => {
    const isK = (e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k';
    if (isK) {
      e.preventDefault(); e.stopImmediatePropagation();
      if (cmdk.hidden) openPalette(); else closePalette();
      return;
    }
    if (cmdk.hidden) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); closePalette(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); e.stopImmediatePropagation();
      if (!cmdItems.length) return;
      cmdIdx = (cmdIdx + (e.key === 'ArrowDown' ? 1 : -1) + cmdItems.length) % cmdItems.length;
      paintActive();
    } else if (e.key === 'Home' || e.key === 'End') {
      if (!cmdItems.length) return;
      e.preventDefault(); e.stopImmediatePropagation();
      cmdIdx = e.key === 'Home' ? 0 : cmdItems.length - 1; paintActive();
    } else if (e.key === 'Enter') {
      e.preventDefault(); e.stopImmediatePropagation();
      runItem(cmdIdx);
    } else if (e.key === 'Tab') {
      e.preventDefault(); e.stopImmediatePropagation(); cmdInput.focus(); // focus trap: the input is the only stop
    }
  }, true);

  loadPalettes();
})();
