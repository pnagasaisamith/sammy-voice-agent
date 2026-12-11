// ═════════════════════════════════════════════════════════════════════════════
// SAMMY — panel renderers.
//
// ── THE RULE THIS FILE OBEYS ────────────────────────────────────────────────
//
// Every panel is backed by a REAL endpoint on this server. Nothing renders
// invented data, and nothing renders a convincing-looking empty state to cover
// a missing backend: if a fetch fails, the panel says the fetch failed and
// names the endpoint. A dashboard that lies is worse than no dashboard, because
// you stop checking.
//
// Where a capability genuinely is not available yet (remote pairing needs a
// signed-in cloud account), the panel says exactly that instead of showing a
// disabled button that implies it is coming.
// ═════════════════════════════════════════════════════════════════════════════

const Panels = (() => {
  // ── Tiny DOM helpers ──────────────────────────────────────────────────────
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const frag = () => document.createDocumentFragment();

  async function get(path) {
    const r = await fetch(path);
    if (!r.ok) throw new Error(`${path} → HTTP ${r.status}`);
    return r.json();
  }

  /** A failure is shown with the endpoint that failed — debuggable, not vague. */
  function errBox(e) {
    return el('div', 'err', `Could not load this: ${String(e?.message || e)}`);
  }

  /** <svg class="ic"><use href="#i-NAME"/></svg> from the sprite in sammy.html. */
  function ic(name, cls) {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('class', cls ? `ic ${cls}` : 'ic');
    s.setAttribute('aria-hidden', 'true');
    const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    u.setAttribute('href', '#i-' + name);
    s.appendChild(u);
    return s;
  }

  // Panel heading icons, chosen by what the panel is about (first match wins).
  const PANEL_ICON = [
    [/news/i, 'browser'], [/right now|this machine|this device|this install/i, 'cpu'], [/live data/i, 'bolt'],
    [/mission|history|steps/i, 'history'], [/widget/i, 'dashboard'], [/guardian|reminder|upcoming|scheduled/i, 'reminders'],
    [/mode/i, 'modes'], [/did today|continue/i, 'summary'], [/verified|permission|audit|trust|security|history encryption|chat history/i, 'shield'],
    [/latency|token|usage/i, 'activity'], [/teach|know|goals|promises|memory/i, 'notes'],
    [/phone|pair|remote/i, 'remote'], [/voice/i, 'mic'], [/appearance/i, 'palette'], [/api key|model pool|model/i, 'sparkles'],
    [/browser|sources/i, 'browser'], [/you\b|your data/i, 'user'], [/show sammy|display|autonomy|how much/i, 'control'], [/world/i, 'cloud'],
  ];
  function panelIcon(title) {
    const t = String(title || '');
    for (const [re, name] of PANEL_ICON) if (re.test(t)) return name;
    return null;
  }

  function panel(title, right) {
    const p = el('div', 'panel');
    const h = el('h3');
    const pi = panelIcon(title);
    if (pi) h.appendChild(ic(pi, 'h3-ic'));
    h.appendChild(el('span', 'h3-t', title));
    if (right) { const r = el('span', 'right'); r.textContent = right; h.appendChild(r); }
    p.appendChild(h);
    return p;
  }

  /**
   * Stacked proportion bar from REAL counts: [{n, tone, label}] where tone is
   * ok | bad | mute | info | warn. Segment widths animate in via CSS (--w).
   */
  function stackBar(parts, { label = '' } = {}) {
    const total = Math.max(1, parts.reduce((a, p) => a + (p.n || 0), 0));
    const bar = el('div', 'stackbar');
    bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', label || parts.map((p) => `${p.n} ${p.label || p.tone}`).join(', '));
    for (const p of parts) {
      if (!p.n) continue;
      const seg = el('i', 'sb-' + (p.tone || 'mute'));
      seg.style.setProperty('--w', `${(p.n / total) * 100}%`);
      seg.title = `${p.n} ${p.label || ''}`.trim();
      bar.appendChild(seg);
    }
    return bar;
  }

  /** Mini column chart from real numbers (e.g. recent outcomes). cols: [{v, tone}] */
  function miniBars(cols, { label = '' } = {}) {
    const wrap = el('div', 'minibars');
    wrap.setAttribute('role', 'img');
    if (label) wrap.setAttribute('aria-label', label);
    const max = Math.max(1, ...cols.map((c) => c.v));
    cols.forEach((c, i) => {
      const b = el('i', 'mb-' + (c.tone || 'info'));
      b.style.setProperty('--h', `${Math.max(14, Math.round((c.v / max) * 100))}%`);
      b.style.setProperty('--d', `${i * 35}ms`);
      wrap.appendChild(b);
    });
    return wrap;
  }

  /** A calm empty state: small illustration (CSS) + the real explanation. */
  function emptyState(text) {
    const e = el('div', 'empty', text);
    e.setAttribute('role', 'status');
    return e;
  }

  // Small, self-contained icon set for stat cards — bento-style visual variety
  // without pulling in a second icon system. Every value these sit next to is
  // still the same real, measured number the flat version showed; this only
  // changes how it's framed.
  const STAT_ICON = {
    shield: '<path d="M12 3l7 3v6c0 5-3.5 8-7 9-3.5-1-7-4-7-9V6l7-3z"/><path d="m9 12 2 2 4-4"/>',
    bolt: '<path d="M13 2 4 14h6l-1 8 9-12h-6l1-8z"/>',
    check2: '<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
    cpu: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/>',
    cloud: '<path d="M17.5 19a4.5 4.5 0 0 0 0-9 6 6 0 0 0-11.4 1.5A4 4 0 0 0 6.5 19h11z"/>',
    wind: '<path d="M2 8h9a2.5 2.5 0 1 0-2-4M2 16h13a2.5 2.5 0 1 1-2 4M6 12h11a2.5 2.5 0 1 0-2-4"/>',
    drop: '<path d="M12 2s6 7 6 12a6 6 0 0 1-12 0c0-5 6-12 6-12z"/>',
    humid: '<path d="M12 2c2 3 6 8 6 12a6 6 0 0 1-12 0c0-4 4-9 6-12z" opacity=".6"/><path d="M9 15a3 3 0 0 0 3 3"/>',
  };
  function statIcon(name) {
    const wrap = el('div', 'stat-icon');
    wrap.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${STAT_ICON[name] || ''}</svg>`;
    return wrap;
  }

  /**
   * A real 3D flip card — perspective + rotateY on hover, two REAL faces
   * (never a fabricated front hiding an empty back). Front is the same
   * headline number the old flat stat card showed; back is the breakdown
   * that used to only live in the "note" line, now given real space.
   */
  function flipCard({ icon, label, front, tone, backTitle, backLines, visual }) {
    const outer = el('div', 'flip-card');
    outer.tabIndex = 0; // keyboard users can flip it too (see :focus-visible in CSS)
    outer.setAttribute('role', 'group');
    outer.setAttribute('aria-label', `${label}: ${front}. ${(backLines || []).filter(Boolean).join('. ')}`);
    const inner = el('div', 'flip-card-inner');

    const faceFront = el('div', 'flip-face flip-front' + (tone ? ' ' + tone : ''));
    faceFront.appendChild(statIcon(icon));
    faceFront.appendChild(el('div', 'k', label));
    faceFront.appendChild(el('div', 'v', front));
    if (visual) faceFront.appendChild(visual);
    faceFront.appendChild(el('div', 'flip-hint', 'Hover for detail'));

    const faceBack = el('div', 'flip-face flip-back');
    faceBack.appendChild(el('div', 'k', backTitle || label));
    for (const line of (backLines || [])) if (line) faceBack.appendChild(el('div', 'flip-line', line));

    inner.append(faceFront, faceBack);
    outer.appendChild(inner);
    return outer;
  }

  /** @param {object} [opts] {icon, featured} — bento variety, same real number. */
  function stat(k, v, note, tone, opts = {}) {
    const s = el('div', 'stat' + (tone ? ' ' + tone : '') + (opts.featured ? ' featured' : ''));
    if (opts.icon) s.appendChild(statIcon(opts.icon));
    s.append(el('div', 'k', k), el('div', 'v', String(v)));
    if (note) s.appendChild(el('div', 'n', note));
    if (opts.visual) s.appendChild(opts.visual);
    return s;
  }

  function row(title, sub, rightNodes = []) {
    const r = el('div', 'row');
    const box = el('div');
    box.style.minWidth = '0';
    box.append(el('div', 't', title));
    if (sub) box.append(el('div', 's', sub));
    r.appendChild(box);
    if (rightNodes.length) {
      const rt = el('div', 'right');
      rightNodes.forEach((n) => rt.appendChild(n));
      r.appendChild(rt);
    }
    return r;
  }

  const tag = (text, tone = 't-mute') => el('span', 'tag ' + tone, text);
  const fmtTime = (iso) => {
    try { return new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); }
    catch { return String(iso); }
  };
  const ago = (iso) => {
    const ms = Date.now() - new Date(iso).getTime();
    if (!Number.isFinite(ms)) return '';
    const m = Math.round(ms / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return `${m}m ago`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h}h ago`;
    return `${Math.round(h / 24)}d ago`;
  };

  function btn(label, onClick, cls = 'btn sm') {
    const b = el('button', cls, label);
    b.onclick = onClick;
    return b;
  }

  /**
   * A real sparkline from real numbers — no smoothing that invents values
   * between measured points, no fabricated trend. `values` is plotted
   * left-to-right at even spacing; a single dot marks the current hour.
   */
  function sparklineSvg(values, { width = 120, height = 34, nowIdx = null } = {}) {
    const nums = (values || []).map(Number).filter((n) => Number.isFinite(n));
    if (nums.length < 2) return '';
    const min = Math.min(...nums), max = Math.max(...nums);
    const span = max - min || 1;
    const stepX = width / (nums.length - 1);
    const pts = nums.map((v, i) => [i * stepX, height - ((v - min) / span) * (height - 6) - 3]);
    const path = pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
    const dotIdx = nowIdx != null && nowIdx < pts.length ? nowIdx : null;
    const dot = dotIdx != null
      ? `<circle cx="${pts[dotIdx][0].toFixed(1)}" cy="${pts[dotIdx][1].toFixed(1)}" r="2.6" fill="var(--accent)"/>` : '';
    return `<svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" class="spark">` +
      `<path d="${path}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>${dot}</svg>`;
  }

  /**
   * The weather hero card — real current conditions plus three real hourly
   * sparklines (wind/rain/humidity), all from the SAME getWeather() call
   * chat's live_data tool uses. No fabricated trend and no stock imagery —
   * everything drawn here is a real number from Open-Meteo's own forecast.
   */
  function weatherHero(b) {
    const w = b.weather;
    const card = el('div', 'weather-hero clickable');
    card.title = 'Ask Sammy about today\'s weather';
    card.onclick = () => Panels.runGoal?.("What's the weather like right now, and should I carry an umbrella or dress differently?");

    const top = el('div', 'wh-top');
    const info = el('div');
    info.appendChild(el('div', 'wh-loc', b.city ? `${b.city}` : 'Weather'));
    const tempRow = el('div', 'wh-temp-row');
    tempRow.appendChild(el('div', 'wh-temp', `${w.temp}°`));
    const range = el('div', 'wh-range');
    if (w.high != null && w.low != null) range.textContent = `H:${w.high}° L:${w.low}°`;
    tempRow.appendChild(range);
    info.append(tempRow, el('div', 'wh-desc', w.desc || ''));
    top.appendChild(info);
    const icon = el('div', 'wh-icon');
    icon.appendChild(statIcon('cloud'));
    top.appendChild(icon);
    card.appendChild(top);

    if (b.clothes) {
      const wear = el('div', 'weather-tip');
      wear.textContent = `What to wear: ${b.clothes}`;
      card.appendChild(wear);
    }

    const h = w.hourly;
    if (h?.time?.length) {
      const nowIdx = new Date().getHours(); // hourly[0] is local midnight (timezone=auto)
      const grid = el('div', 'wh-grid');
      const rows = [
        { icon: 'wind', label: 'Wind', value: `${w.wind} km/h`, data: h.wind },
        { icon: 'drop', label: 'Rain', value: `${w.rainChancePct ?? h.rainChance?.[nowIdx] ?? 0}%`, data: h.rainChance },
        { icon: 'humid', label: 'Humidity', value: `${w.humidity}%`, data: h.humidity },
      ];
      for (const r of rows) {
        const sub = el('div', 'wh-sub');
        const head = el('div', 'wh-sub-head');
        head.appendChild(statIcon(r.icon));
        head.appendChild(el('span', null, r.label));
        sub.appendChild(head);
        sub.appendChild(el('div', 'wh-sub-val', r.value));
        const sp = el('div', 'wh-sub-spark');
        sp.innerHTML = sparklineSvg(r.data, { nowIdx });
        sub.appendChild(sp);
        grid.appendChild(sub);
      }
      card.appendChild(grid);
    }
    return card;
  }

  /**
   * The corner square — compact glass card, top-right of the dashboard.
   * Same real fields as weatherHero() (temp, rain chance, a real hourly
   * sparkline), just reframed into a fixed square instead of a full-width
   * strip. Clicking it asks the same real follow-up question.
   */
  function weatherSquare(b) {
    const w = b.weather;
    const card = el('div', 'weather-square clickable');
    card.title = 'Ask Sammy about today\'s weather';
    card.onclick = () => Panels.runGoal?.("What's the weather like right now, and should I carry an umbrella or dress differently?");

    const top = el('div', 'wsq-top');
    top.appendChild(el('div', 'wsq-loc', b.city || 'Weather'));
    const icon = el('div', 'wsq-icon');
    icon.appendChild(statIcon('cloud'));
    top.appendChild(icon);
    card.appendChild(top);

    card.appendChild(el('div', 'wsq-temp', `${w.temp}°`));
    card.appendChild(el('div', 'wsq-desc', w.desc || ''));

    const nowIdx = new Date().getHours();
    if (w.hourly?.rainChance?.length) {
      const sp = el('div', 'wsq-spark');
      sp.innerHTML = sparklineSvg(w.hourly.rainChance, { width: 150, height: 30, nowIdx });
      card.appendChild(sp);
    }
    const foot = el('div', 'wsq-foot');
    foot.appendChild(el('span', null, `${w.rainChancePct ?? 0}% rain`));
    if (w.high != null && w.low != null) foot.appendChild(el('span', null, `${w.low}°–${w.high}°`));
    card.appendChild(foot);
    return card;
  }

  // Same real categories the dashboard-widget picker offers (agent/v3/widgets.js
  // CATALOG's news entry) — kept as one literal list here rather than fetched,
  // since /api/v3/widgets returns the CATALOG for ALL widget kinds and this
  // section only needs the news one; duplicating seven short strings costs far
  // less than a second round trip on every dashboard load.
  const NEWS_CATEGORIES = [
    { value: '', label: 'General' },
    { value: 'technology', label: 'AI & Tech' },
    { value: 'sports', label: 'Sports' },
    { value: 'business', label: 'Business' },
    { value: 'politics', label: 'Politics' },
    { value: 'science', label: 'Science' },
    { value: 'world', label: 'World' },
    { value: 'entertainment', label: 'Entertainment' },
  ];

  // A human label for the real category string the API returned, or null —
  // never a guess. Same vocabulary as NEWS_CATEGORIES below.
  function prettyCategory(cat) {
    if (!cat) return null;
    const known = { technology: 'Technology', sports: 'Sports', business: 'Business', politics: 'Politics',
      science: 'Science', world: 'World', entertainment: 'Entertainment' };
    return known[cat] || String(cat).replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }

  function deadImg(img) { img.onerror = () => img.closest('.news-hero, .news-row')?.classList.add('no-image'); }

  /** The lead story — large image, headline overlaid on a gradient scrim, editorial-style. */
  function newsHero(n) {
    const a = document.createElement('a');
    a.className = 'news-hero';
    a.href = n.url; a.target = '_blank'; a.rel = 'noopener noreferrer';
    if (n.image) {
      const img = document.createElement('img');
      img.src = n.image; img.alt = ''; img.loading = 'lazy';
      deadImg(img);
      a.appendChild(img);
    } else a.classList.add('no-image');
    const scrim = el('div', 'news-hero-scrim');
    const cat = prettyCategory(n.category);
    if (cat) scrim.appendChild(el('span', 'news-tag', cat));
    scrim.appendChild(el('div', 'news-hero-title', n.title));
    const meta = [n.author, n.published ? ago(n.published) : null].filter(Boolean);
    if (meta.length) scrim.appendChild(el('div', 'news-hero-meta', meta.join(' · ')));
    a.appendChild(scrim);
    return a;
  }

  /** A secondary story — compact horizontal row, thumbnail-left, real news-list pattern. */
  function newsRow(n) {
    const a = document.createElement('a');
    a.className = 'news-row';
    a.href = n.url; a.target = '_blank'; a.rel = 'noopener noreferrer';
    if (n.image) {
      const img = document.createElement('img');
      img.src = n.image; img.alt = ''; img.loading = 'lazy';
      deadImg(img);
      a.appendChild(img);
    } else a.classList.add('no-image');
    const body = el('div', 'news-row-body');
    const cat = prettyCategory(n.category);
    if (cat) body.appendChild(el('div', 'news-tag news-tag-inline', cat));
    body.appendChild(el('div', 'news-row-title', n.title));
    const meta = [n.author, n.published ? ago(n.published) : null].filter(Boolean);
    if (meta.length) body.appendChild(el('div', 'news-meta', meta.join(' · ')));
    a.appendChild(body);
    return a;
  }

  /**
   * Real category pills wired to the SAME live_data/news path chat and the
   * dashboard widget use — "ask him what he needs" (2026-08-28) means a
   * clickable picker of real Currents API categories, not a free-text box.
   * Layout: first story is a large editorial hero, the rest a compact list —
   * "not just a grid of identical boxes, a real news-app hierarchy."
   */
  async function renderNewsSection(host) {
    const wrap = panel('News');
    const pillRow = el('div', 'news-pills');
    const list = el('div', 'news-feed');
    wrap.append(pillRow, list);

    async function loadCategory(cat) {
      [...pillRow.children].forEach((p) => p.classList.toggle('active', p.dataset.value === cat));
      const sk = el('div', 'news-skel');
      sk.setAttribute('role', 'status');
      sk.setAttribute('aria-label', 'Loading headlines');
      sk.append(el('i', 'skel tall'), el('i', 'skel w90'), el('i', 'skel w70'), el('i', 'skel w80'));
      list.replaceChildren(sk);
      try {
        const qs = new URLSearchParams({ kind: 'news' });
        if (cat) qs.set('category', cat);
        const r = await get(`/api/v3/live?${qs}`);
        if (!r.ok || !r.headlines?.length) {
          list.replaceChildren(el('div', 'hint', r.error || r.note || 'No headlines available right now.'));
          return;
        }
        list.replaceChildren();
        const [first, ...rest] = r.headlines;
        list.appendChild(newsHero(first));
        const rows = el('div', 'news-rows');
        for (const n of rest) rows.appendChild(newsRow(n));
        list.appendChild(rows);
      } catch (e) {
        list.replaceChildren(errBox(e));
      }
    }

    for (const c of NEWS_CATEGORIES) {
      const pill = el('button', 'news-pill', c.label);
      pill.dataset.value = c.value;
      pill.onclick = () => loadCategory(c.value);
      pillRow.appendChild(pill);
    }
    host.appendChild(wrap);
    await loadCategory('');
  }

  // ══════════════════════════════════════════════════════════════════════════
  // DASHBOARD — /api/briefing, /api/v3/status, /api/vuor, /api/latency,
  //             /api/missions, /api/live-data/status
  // ══════════════════════════════════════════════════════════════════════════
  async function dashboard(host) {
    const [brief, status, vuor, lat, missions, live] = await Promise.allSettled([
      get('/api/briefing'), get('/api/v3/status'), get('/api/vuor'),
      get('/api/latency'), get('/api/missions'), get('/api/live-data/status'),
    ]);
    const val = (r) => (r.status === 'fulfilled' ? r.value : null);
    const b = val(brief), st = val(status), vu = val(vuor), la = val(lat), mi = val(missions), lv = val(live);

    // ── First run: Sammy needs the user's own AI key before it can plan anything ──
    // (an installed copy ships with NO keys; each person brings their own — see the "Your own API keys" panel in Settings)
    if (st && st.models && st.models.structuredAvailable === false) {
      const setup = el('div', 'panel');
      setup.style.cssText = 'border-color:color-mix(in srgb,var(--accent) 45%,var(--line));background:linear-gradient(135deg,color-mix(in srgb,var(--accent) 10%,transparent),transparent 70%),var(--glass);margin-bottom:12px';
      const h = el('div'); h.style.cssText = 'font:600 20px var(--font-d,inherit);letter-spacing:-.02em'; h.textContent = 'One step to start: add a free AI key';
      const p1 = el('div', 'hint'); p1.style.margin = '6px 0 12px'; p1.textContent = 'Sammy runs on your own computer and thinks with an AI key that belongs to you. Groq, Google Gemini and OpenRouter all give free keys in about two minutes.';
      const go = el('button', 'btn primary'); go.type = 'button'; go.textContent = 'Add my key';
      go.onclick = () => { const nav = document.querySelector('[data-id="settings"]'); if (nav) nav.click(); };
      setup.append(h, p1, go); host.appendChild(setup);
    }

    // ── Top row: greeting (flexible) + weather (fixed square, top-right) ─────
    // "weather should be in the right corner in a square kind with glass
    // morphism" (2026-08-28) — moved out of the full-width hero it had for
    // about ten minutes into a compact corner card, greeting alongside it.
    const topRow = el('div', 'dash-top-row');
    if (b) {
      const hero = el('div', 'panel dash-greeting');
      const g = el('div');
      g.style.cssText = 'font-size:24px;font-weight:650;letter-spacing:-.7px';
      g.textContent = b.greeting || `Hello ${b.name || ''}`;
      hero.appendChild(g);
      const bits = [];
      if (b.city) bits.push(b.city);
      // BUG (found 2026-08-28): read b.weather.tempC/summary, which this
      // response has never had (it's .temp/.desc) — the weather half of this
      // line has been silently blank since this panel shipped.
      if (b.weather?.temp != null) bits.push(`${Math.round(b.weather.temp)}°C${b.weather.desc ? ' · ' + b.weather.desc : ''}`);
      bits.push(new Date(b.time || Date.now()).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' }));
      hero.appendChild(el('div', 'hint', bits.join('  ·  ')));
      if (b.clothes) {
        const wear = el('div', 'hint');
        wear.style.marginTop = '6px';
        wear.textContent = `What to wear: ${b.clothes}`;
        hero.appendChild(wear);
      }
      topRow.appendChild(hero);
    }
    // Same real fields as before (rain chance, feels-like, hourly sparkline
    // for rain) — just reframed into a corner square instead of a full-width
    // hero. Nothing here is new data, only new layout.
    if (b?.weather) topRow.appendChild(weatherSquare(b));
    host.appendChild(topRow);

    // ── Flip cards ────────────────────────────────────────────────────────
    // Hover flips the card in real 3D (perspective + rotateY, not a fade) —
    // both faces are real data, never a front fabricated to look interesting
    // over an empty back. Glassmorphic, matching the weather square.
    const flipGrid = el('div', 'flip-grid');
    if (vu) {
      const pct = Math.round(vu.vuor);
      // Real proportions: proved it worked / proved it failed / could not check.
      const bd = vu.breakdown || {};
      const vis = stackBar([
        { n: bd.true || 0, tone: 'ok', label: 'proved' },
        { n: bd.false || 0, tone: 'bad', label: 'failed' },
        { n: bd.unverifiable || 0, tone: 'mute', label: 'unverifiable' },
      ], { label: `${bd.true || 0} proved, ${bd.false || 0} failed, ${bd.unverifiable || 0} unverifiable` });
      flipGrid.appendChild(flipCard({
        icon: 'shield', label: 'Verified outcomes', front: `${pct}%`,
        tone: pct >= 60 ? 'ok' : pct >= 35 ? 'warn' : 'bad',
        visual: vis,
        backTitle: 'How that breaks down',
        backLines: [
          `${vu.verified} of ${vu.total} runs proved`,
          `${vu.breakdown?.unverifiable ?? 0} unverifiable`,
          `${vu.breakdown?.false ?? 0} failed`,
        ],
      }));
    }
    if (mi) {
      const last = mi.missions?.[mi.missions.length - 1];
      // The last dozen missions, one real column each: tall green = completed,
      // short grey = ended otherwise. No made-up values.
      const recent = (mi.missions || []).slice(-12);
      const colsVis = recent.length
        ? miniBars(recent.map((m) => { const ok = m.succeeded ?? (m.outcome === 'success'); return { v: ok ? 100 : 38, tone: ok ? 'ok' : 'mute' }; }),
          { label: `Last ${recent.length} missions: ${recent.filter((m) => m.succeeded ?? (m.outcome === 'success')).length} completed` })
        : null;
      flipGrid.appendChild(flipCard({
        icon: 'check2', label: 'Missions run', front: String(mi.count ?? 0),
        visual: colsVis,
        backTitle: 'Most recent',
        backLines: last
          ? [last.goal || last.objective || '(no goal)', last.startedAt ? ago(last.startedAt) : '']
          : ['Nothing run yet'],
      }));
    }
    if (flipGrid.children.length) host.appendChild(flipGrid);

    await renderNewsSection(host);
    await renderWidgetStrip(host);

    // Capability strip
    const cap = panel('Right now');
    if (st) {
      cap.appendChild(row('Sammy Browser', st.browser?.executable || 'not found',
        [tag(st.browser?.open ? 'running' : 'closed', st.browser?.open ? 't-ok' : 't-mute')]));
      const models = st.models?.ladder ? Object.values(st.models.ladder).join(' · ') : '—';
      cap.appendChild(row('Reasoning models', models,
        [tag(st.models?.structuredAvailable ? 'ready' : 'unavailable', st.models?.structuredAvailable ? 't-ok' : 't-bad')]));
      const hr = st.headroom;
      cap.appendChild(row('Context compression', hr?.available
        ? `${hr.stats?.tokensSaved ?? 0} tokens saved (${hr.stats?.reductionPct ?? 0}%)`
        : 'proxy not running — Sammy works without it, just uses more tokens',
        [tag(hr?.available ? 'on' : 'off', hr?.available ? 't-ok' : 't-mute')]));
      cap.appendChild(row('Tools available', `${(st.tools || []).length} typed actions`, [tag('registry', 't-info')]));
    } else {
      cap.appendChild(errBox('/api/v3/status unreachable'));
    }
    host.appendChild(cap);

    // Live data freshness — this is a currentness product, so say when data was fetched.
    // BUG FOUND (2026-09-17): the endpoint returns status: 'ok'|'needs_key'|
    // 'unavailable' — there has never been an `ok` boolean field. Reading
    // s.ok === false is always false (s.ok is undefined), so every source
    // showed a green "ok" tag regardless of whether it actually has data,
    // needs an API key, or genuinely failed to fetch — exactly the kind of
    // dashboard-that-lies this product otherwise goes out of its way to
    // avoid. Now reads the real field and shows all three honest states.
    if (lv?.sources) {
      const p = panel('Live data', lv.fetchedAt ? `fetched ${ago(lv.fetchedAt)}` : '');
      const STATUS_TAG = { ok: ['ok', 't-ok'], needs_key: ['needs a key', 't-warn'], unavailable: ['unavailable', 't-bad'] };
      for (const [name, s] of Object.entries(lv.sources).slice(0, 8)) {
        const [label, tone] = STATUS_TAG[s.status] || ['unknown', 't-mute'];
        p.appendChild(row(name, s.source || (s.keyless ? 'keyless source' : ''), [tag(label, tone)]));
      }
      host.appendChild(p);
    }

    // Recent missions — clickable through to the full history + detail view
    // (Mission History panel already has this; the dashboard summary never
    // linked to it, so a mission you noticed here had no way to open it).
    if (mi?.missions?.length) {
      const p = panel('Recent missions', `${mi.count} total`);
      for (const m of mi.missions.slice(-6).reverse()) {
        const ok = m.succeeded ?? (m.outcome === 'success');
        const r = row(m.goal || m.objective || m.missionId,
          m.startedAt ? ago(m.startedAt) : '',
          [tag(ok ? 'completed' : (m.state || 'ended'), ok ? 't-ok' : 't-mute')]);
        r.classList.add('clickable');
        r.onclick = () => window.go?.('history');
        p.appendChild(r);
      }
      host.appendChild(p);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // USER-CHOSEN WIDGETS — /api/v3/widgets, /api/v3/live
  //
  // The user picks these in Settings; every card here calls the SAME real
  // live-data source the chat's live_data tool uses (agent/v3/liveData.js) —
  // never a second, decorative dashboard-only data path.
  // ══════════════════════════════════════════════════════════════════════════
  async function renderWidgetStrip(host) {
    let data;
    try { data = await get('/api/v3/widgets'); } catch { return; }
    const enabled = data.enabled || [];
    if (!enabled.length) return;

    const g = el('div', 'grid g3');
    g.style.marginBottom = '12px';
    await Promise.all(enabled.map(async (w) => {
      const meta = data.catalog.find((c) => c.id === w.id);
      const card = el('div', 'stat');
      card.appendChild(el('div', 'k', meta?.label || w.id));
      try {
        const qs = new URLSearchParams({ kind: w.id });
        if (w.config && meta?.configurable === 'place') qs.set('place', w.config);
        if (w.config && meta?.configurable === 'query') qs.set('query', w.config);
        if (w.config && meta?.configurable === 'select') qs.set('category', w.config);
        const r = await get(`/api/v3/live?${qs}`);
        card.appendChild(el('div', 'v', widgetHeadline(w.id, r)));
        card.appendChild(el('div', 'n', widgetDetail(w.id, r)));
      } catch (e) {
        card.appendChild(el('div', 'v', '—'));
        card.appendChild(el('div', 'n', 'could not load'));
      }
      g.appendChild(card);
    }));
    host.appendChild(g);
  }

  function widgetHeadline(kind, r) {
    if (!r?.ok) return '—';
    switch (kind) {
      case 'weather': return r.now ? `${Math.round(r.now.temp)}°C` : '—';
      case 'crypto': return r.prices?.[0] ? `$${r.prices[0].usd?.toLocaleString()}` : '—';
      case 'cricket': return r.live ? 'LIVE' : 'quiet';
      case 'news': return r.headlines?.length ? `${r.headlines.length}` : '0';
      case 'stock': return r.price != null ? `${r.price}` : (r.currentPrice ?? '—');
      case 'forex': return r.rate != null ? r.rate.toFixed(2) : '—';
      default: return '—';
    }
  }
  function widgetDetail(kind, r) {
    if (!r?.ok) return r?.error || 'no data';
    switch (kind) {
      case 'weather': return `${r.place}${r.now?.desc ? ' · ' + r.now.desc : ''}`;
      case 'crypto': return r.prices?.[0] ? `${r.prices[0].id} · ${r.prices[0].change24h > 0 ? '+' : ''}${r.prices[0].change24h}%` : '';
      case 'cricket': return r.note || '';
      case 'news': return r.headlines?.[0]?.title?.slice(0, 60) || 'no headlines';
      case 'stock': return r.symbol || '';
      case 'forex': return r.pair || '';
      default: return '';
    }
  }

  async function widgetsSettingsPanel(host) {
    let data;
    try { data = await get('/api/v3/widgets'); } catch (e) { host.appendChild(errBox(e)); return; }

    const p = panel('Dashboard widgets', `${data.enabled.length} shown`);
    p.appendChild(el('div', 'hint', 'These use the exact same live data Sammy uses in chat — real weather, real prices, real headlines.'));

    if (data.enabled.length) {
      for (const w of data.enabled) {
        const meta = data.catalog.find((c) => c.id === w.id);
        const optLabel = meta?.options?.find((o) => o.value === w.config)?.label;
        p.appendChild(row(meta?.label || w.id, optLabel || w.config || '', [
          btn('Remove', async () => {
            await fetch(`/api/v3/widgets/${encodeURIComponent(w.instanceId)}`, { method: 'DELETE' }).catch(() => {});
            Panels.reload();
          }, 'btn sm danger'),
        ]));
      }
    }

    const addRow = el('div', 'row');
    const box = el('div');
    box.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;width:100%';
    const sel = document.createElement('select');
    for (const c of data.catalog) { const o = document.createElement('option'); o.value = c.id; o.textContent = c.label; sel.appendChild(o); }
    const cfgInput = document.createElement('input');
    cfgInput.type = 'text';
    cfgInput.placeholder = data.catalog[0]?.hint || '';
    // A widget whose catalog entry ships fixed `options` (news topics: AI,
    // sports, business...) gets a real picker — "ask him what he needs"
    // means a dropdown of real choices, not a free-text box he has to guess
    // the right word for.
    const cfgSelect = document.createElement('select');
    const syncConfigurable = () => {
      const m = data.catalog.find((c) => c.id === sel.value);
      const isSelect = m?.configurable === 'select' && Array.isArray(m.options);
      cfgInput.placeholder = m?.hint || '';
      cfgInput.style.display = (m?.configurable && !isSelect) ? '' : 'none';
      cfgSelect.style.display = isSelect ? '' : 'none';
      if (isSelect) {
        cfgSelect.replaceChildren();
        for (const opt of m.options) {
          const o = document.createElement('option');
          o.value = opt.value; o.textContent = opt.label;
          cfgSelect.appendChild(o);
        }
      }
    };
    sel.onchange = syncConfigurable;
    syncConfigurable();
    const addBtn = btn('Add to dashboard', async () => {
      const m = data.catalog.find((c) => c.id === sel.value);
      const config = (m?.configurable === 'select' && Array.isArray(m.options)) ? (cfgSelect.value || undefined) : (cfgInput.value || undefined);
      await fetch('/api/v3/widgets', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: sel.value, config }),
      }).catch(() => {});
      Panels.reload();
    }, 'btn sm solid');
    box.append(sel, cfgInput, cfgSelect, addBtn);
    addRow.appendChild(box);
    p.appendChild(addRow);
    host.appendChild(p);
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SCHEDULE + REMINDERS — /api/alarms (+ snooze / dismiss)
  // ══════════════════════════════════════════════════════════════════════════
  async function alarmsPanel(host, { onlyPending }) {
    let data;
    try { data = await get('/api/alarms'); }
    catch (e) { host.appendChild(errBox(e)); return; }

    const all = (data.alarms || []).slice().sort((a, b) => new Date(a.at) - new Date(b.at));
    const pending = all.filter((a) => !a.dismissed);
    const done = all.filter((a) => a.dismissed);
    const list = onlyPending ? pending : all;

    const g = el('div', 'grid g3');
    g.style.marginBottom = '12px';
    g.append(
      stat('Pending', pending.length, 'not yet dismissed'),
      stat('Completed', done.length, 'dismissed'),
      stat('Next', pending[0] ? fmtTime(pending[0].at) : '—', pending[0]?.label || 'nothing scheduled'),
    );
    host.appendChild(g);

    const p = panel(onlyPending ? 'Upcoming reminders' : 'All scheduled items', `${list.length} shown`);
    if (!list.length) {
      p.appendChild(el('div', 'empty', 'Nothing scheduled. Ask Sammy in chat: “remind me to call Rahul at 6pm”.'));
    } else {
      for (const a of list) {
        const overdue = !a.dismissed && new Date(a.at) < new Date();
        const controls = [];
        if (!a.dismissed) {
          controls.push(btn('Snooze 10m', async (ev) => {
            ev.target.disabled = true;
            await fetch('/api/alarms/snooze', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: a.id, minutes: 10 }),
            }).catch(() => {});
            Panels.reload();
          }));
          controls.push(btn('Done', async (ev) => {
            ev.target.disabled = true;
            await fetch('/api/alarms/dismiss', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: a.id }),
            }).catch(() => {});
            Panels.reload();
          }, 'btn sm solid'));
        }
        controls.unshift(tag(a.dismissed ? 'done' : overdue ? 'overdue' : 'scheduled',
          a.dismissed ? 't-mute' : overdue ? 't-warn' : 't-ok'));
        p.appendChild(row(a.label || '(no label)', fmtTime(a.at), controls));
      }
    }
    host.appendChild(p);

    if (onlyPending) await guardianReminders(host);
  }

  /**
   * Guardian check-ins — user-created, named, recurring reminders ("remind
   * me to drink water every 1.5 hours"), distinct from the one-shot alarms
   * above. Real backend (guardianTickFor() in server.js checks these on
   * every tick and actually fires them); "send to mobile" is NOT wired here
   * — that needs real push infrastructure (VAPID/service worker or the
   * phone-bridge extended to receive pushes) that doesn't exist yet, so this
   * honestly only promises in-app delivery, never claims a phone push it
   * can't yet do.
   */
  async function guardianReminders(host) {
    let data;
    try { data = await get('/api/guardian/reminders'); }
    catch (e) { host.appendChild(errBox(e)); return; }

    const p = panel('Guardian check-ins', `${data.reminders.length} configured`);
    p.appendChild(el('div', 'hint',
      'A recurring nudge Sammy repeats on its own schedule — "remind me to drink water every 1.5 hours." Delivered in Sammy chat; not yet pushed to your phone (that needs real push infrastructure, not built yet).'));

    for (const r of data.reminders) {
      p.appendChild(row(r.name, `${r.message} · every ${r.intervalMinutes >= 60 ? (r.intervalMinutes / 60) + 'h' : r.intervalMinutes + 'm'}`, [
        btn('Delete', async () => {
          await fetch(`/api/guardian/reminders/${encodeURIComponent(r.id)}`, { method: 'DELETE' }).catch(() => {});
          Panels.reload();
        }, 'btn sm danger'),
      ]));
    }

    // Add one — name, then what to say, then how often.
    const addWrap = el('div', 'mode-add');
    const nameInput = document.createElement('input');
    nameInput.type = 'text'; nameInput.placeholder = 'Name it, e.g. "Hydrate"'; nameInput.className = 'mode-input';
    const msgInput = document.createElement('input');
    msgInput.type = 'text'; msgInput.placeholder = 'What should Sammy say, e.g. "Stay hydrated — drink water"'; msgInput.className = 'mode-input';
    const intervalInput = document.createElement('input');
    intervalInput.type = 'number'; intervalInput.min = '5'; intervalInput.step = '5'; intervalInput.value = '90';
    intervalInput.className = 'mode-input'; intervalInput.style.maxWidth = '110px';
    const row1 = el('div', 'mode-add-row'); row1.appendChild(nameInput);
    const row2 = el('div', 'mode-add-row'); row2.appendChild(msgInput);
    const row3 = el('div', 'mode-add-row');
    row3.append(intervalInput, el('span', 'hint', 'minutes between reminders'));
    addWrap.append(row1, row2, row3);

    const saveBtn = btn('Add check-in', async () => {
      const name = nameInput.value.trim(), message = msgInput.value.trim();
      const intervalMinutes = Number(intervalInput.value) || 90;
      if (!name || !message) return;
      saveBtn.disabled = true;
      try {
        const r = await fetch('/api/guardian/reminders', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, message, intervalMinutes }),
        }).then((x) => x.json());
        if (!r.ok) { alert(r.error || 'Could not save that.'); saveBtn.disabled = false; return; }
        Panels.reload();
      } catch (e) { alert(String(e?.message || e)); saveBtn.disabled = false; }
    }, 'btn sm solid');
    const row4 = el('div', 'mode-add-row'); row4.appendChild(saveBtn);
    addWrap.appendChild(row4);

    p.appendChild(el('div', 'mode-add-title', '+ New check-in'));
    p.appendChild(addWrap);
    host.appendChild(p);
  }

  // ══════════════════════════════════════════════════════════════════════════
  // MODES — /api/scenes  (scenes ARE modes: apps + volume + music)
  // ══════════════════════════════════════════════════════════════════════════
  async function modes(host) {
    let data;
    try { data = await get('/api/scenes'); }
    catch (e) { host.appendChild(errBox(e)); return; }

    const scenes = Object.entries(data.scenes || {});
    const p = panel('Your modes', `${scenes.length} configured`);
    p.appendChild(el('div', 'hint',
      'A mode is a named sequence of steps — apps to open, sites to visit, anything Sammy can already do. Running one asks Sammy to do all of it, in order.'));

    if (!scenes.length) {
      p.appendChild(el('div', 'empty', 'No modes yet — add one below, or ask Sammy: "make a study mode with VS Code and lofi at 30% volume".'));
    } else {
      for (const [name, s] of scenes) {
        const bits = [];
        if (s.apps?.length) bits.push(s.apps.join(', '));
        if (s.volume != null) bits.push(`volume ${s.volume}%`);
        if (s.music) bits.push(`♪ ${s.music}${s.musicService ? ' on ' + s.musicService : ''}`);
        if (s.steps?.length) bits.push(s.steps.join(' → '));
        p.appendChild(row(`${s.emoji || '●'}  ${name}`, bits.join('  ·  '), [
          btn('Run', () => Panels.runGoal(`Run my ${name} mode.`), 'btn sm solid'),
          btn('Delete', async () => {
            if (!confirm(`Delete the "${name}" mode?`)) return;
            await fetch(`/api/scenes/${encodeURIComponent(name)}`, { method: 'DELETE' }).catch(() => {});
            Panels.reload();
          }, 'btn sm danger'),
        ]));
      }
    }

    // ── Add a mode — name, then N free-text steps, exactly what the user
    // types is what Sammy is asked to do when the mode runs ("open google",
    // "open notepad", anything Sammy already knows how to do). Wired to the
    // SAME /api/scenes POST the NL chat flow already uses — one real backend,
    // two ways to author a mode.
    const addWrap = el('div', 'mode-add');
    const nameRow = el('div', 'mode-add-row');
    const nameInput = document.createElement('input');
    nameInput.type = 'text'; nameInput.placeholder = 'Mode name, e.g. "Morning Setup"'; nameInput.className = 'mode-input';
    nameRow.appendChild(nameInput);
    addWrap.appendChild(nameRow);

    const stepsWrap = el('div', 'mode-steps');
    function addStepInput(value = '') {
      const row2 = el('div', 'mode-add-row');
      const inp = document.createElement('input');
      inp.type = 'text'; inp.placeholder = 'A step, e.g. "open google" or "open notepad"'; inp.className = 'mode-input';
      inp.value = value;
      const rm = btn('', () => row2.remove(), 'btn sm icon-only');
      rm.appendChild(ic('x'));
      rm.setAttribute('aria-label', 'Remove this action');
      row2.append(inp, rm);
      stepsWrap.appendChild(row2);
      return inp;
    }
    addStepInput();
    addWrap.appendChild(stepsWrap);

    const actionsRow = el('div', 'mode-add-row');
    actionsRow.appendChild(btn('+ Add another step', () => addStepInput(), 'btn sm'));
    const saveBtn = btn('Save mode', async () => {
      const name = nameInput.value.trim();
      const steps = [...stepsWrap.querySelectorAll('input')].map((i) => i.value.trim()).filter(Boolean);
      if (!name) { nameInput.focus(); return; }
      if (!steps.length) return;
      saveBtn.disabled = true;
      try {
        const r = await fetch('/api/scenes', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, steps }),
        }).then((x) => x.json());
        if (!r.ok) { alert(r.error || 'Could not save that mode.'); saveBtn.disabled = false; return; }
        Panels.reload();
      } catch (e) { alert(String(e?.message || e)); saveBtn.disabled = false; }
    }, 'btn sm solid');
    actionsRow.appendChild(saveBtn);
    addWrap.appendChild(actionsRow);

    p.appendChild(el('div', 'mode-add-title', '+ New mode'));
    p.appendChild(addWrap);
    host.appendChild(p);
  }

  // ══════════════════════════════════════════════════════════════════════════
  // SUMMARY — /api/reflection, /api/session
  // ══════════════════════════════════════════════════════════════════════════
  async function summary(host) {
    const [refl, sess] = await Promise.allSettled([get('/api/reflection'), get('/api/session')]);
    const r = refl.status === 'fulfilled' ? refl.value : null;
    const s = sess.status === 'fulfilled' ? sess.value : null;

    if (r) {
      const g = el('div', 'grid g2');
      g.style.marginBottom = '12px';
      g.append(stat('Turns today', r.turns ?? 0, r.date || ''), stat('Things done', (r.wins || []).length, 'tasks Sammy completed'));
      host.appendChild(g);

      const p = panel('What you did today', r.date || '');
      if (!(r.wins || []).length) p.appendChild(el('div', 'empty', 'Nothing recorded yet today.'));
      else for (const w of r.wins.slice(0, 25)) p.appendChild(row(String(w), ''));
      host.appendChild(p);
    } else host.appendChild(errBox('/api/reflection unreachable'));

    if (s) {
      const p = panel('Continue where you left off');
      const cy = s.continueYesterday;
      p.appendChild(el('div', 'hint', cy?.summary || 'No earlier session recorded.'));
      if (cy?.hasData) p.appendChild(btn('Pick this back up', () => Panels.runGoal('Continue what we were doing yesterday.'), 'btn solid'));
      host.appendChild(p);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // AI TOOLS — /api/v3/tools  (the canonical registry)
  // ══════════════════════════════════════════════════════════════════════════
  async function tools(host) {
    let data;
    try { data = await get('/api/v3/tools'); }
    catch (e) { host.appendChild(errBox(e)); return; }

    const list = data.tools || [];
    const groups = {};
    for (const t of list) {
      const g = t.id.split('_')[0];
      (groups[g] = groups[g] || []).push(t);
    }

    const g = el('div', 'grid g3');
    g.style.marginBottom = '12px';
    g.append(
      stat('Tools', list.length, 'typed, schema-validated actions'),
      stat('Verifiable', list.filter((t) => t.verifiable).length, 'prove they worked'),
      stat('Need a yes', list.filter((t) => t.requiresConfirmation).length, 'always ask first'),
    );
    host.appendChild(g);

    for (const [name, items] of Object.entries(groups)) {
      const p = panel(name, `${items.length} tools`);
      for (const t of items) {
        const tags = [];
        if (t.requiresConfirmation) tags.push(tag('asks first', 't-warn'));
        tags.push(tag(t.verifiable ? 'verifiable' : 'unverifiable', t.verifiable ? 't-ok' : 't-mute'));
        p.appendChild(row(t.id, t.description, tags));
      }
      host.appendChild(p);
    }
    host.appendChild(el('div', 'hint',
      'Unverifiable tools are reported UNKNOWN when they run — never as success. That is deliberate.'));
  }

  // ══════════════════════════════════════════════════════════════════════════
  // DATA & INSIGHTS — /api/vuor, /api/latency, /api/usage, /api/audit
  // ══════════════════════════════════════════════════════════════════════════
  async function insights(host) {
    const [vuor, lat, usage, audit] = await Promise.allSettled([
      get('/api/vuor'), get('/api/latency'), get('/api/usage'), get('/api/audit'),
    ]);
    const v = vuor.status === 'fulfilled' ? vuor.value : null;
    const l = lat.status === 'fulfilled' ? lat.value : null;
    const u = usage.status === 'fulfilled' ? usage.value : null;
    const a = audit.status === 'fulfilled' ? audit.value : null;

    if (v) {
      const p = panel('Verified-outcome rate', `${v.verified}/${v.total} runs`);
      p.appendChild(el('div', 'hint',
        'How often Sammy could actually PROVE an action worked, rather than assume it. Unverifiable is counted separately from failed — they are different facts.'));
      const bd = v.breakdown || {};
      const bar = stackBar([
        { n: bd.true || 0, tone: 'ok', label: 'proved it worked' },
        { n: bd.false || 0, tone: 'bad', label: 'proved it failed' },
        { n: bd.unverifiable || 0, tone: 'mute', label: 'could not be checked' },
      ]);
      bar.classList.add('lg');
      p.appendChild(bar);
      p.appendChild(row('Proved it worked', '', [tag(String(bd.true || 0), 't-ok')]));
      p.appendChild(row('Proved it failed', '', [tag(String(bd.false || 0), 't-bad')]));
      p.appendChild(row('Could not be checked', '', [tag(String(bd.unverifiable || 0), 't-mute')]));
      host.appendChild(p);
    }

    if (l?.request) {
      const p = panel('Latency', `${l.request.count} requests`);
      const g = el('div', 'grid g4');
      // Each bar is that figure as a share of the slowest request (Max) — a
      // real comparison between three measured numbers.
      const lmax = Math.max(1, l.request.maxMs || 0);
      const meter = (v) => { const m = el('div', 'meter'); const i = el('i'); i.style.setProperty('--w', `${Math.max(3, Math.round((v / lmax) * 100))}%`); m.appendChild(i); return m; };
      g.append(
        stat('Median', `${Math.round(l.request.medianMs)}ms`, '', '', { visual: meter(l.request.medianMs) }),
        stat('p95', `${Math.round(l.request.p95Ms)}ms`, '', '', { visual: meter(l.request.p95Ms) }),
        stat('Max', `${Math.round(l.request.maxMs)}ms`, '', '', { visual: meter(l.request.maxMs) }),
        stat('In flight', l.inFlight ?? 0),
      );
      p.appendChild(g);
      host.appendChild(p);
    }

    if (u) {
      const p = panel('Token usage');
      p.appendChild(row('Conversation turns', '', [tag(String(u.turns ?? 0), 't-info')]));
      p.appendChild(row('Input tokens', '', [tag(String(u.inputTokens ?? 0), 't-mute')]));
      p.appendChild(row('Output tokens', '', [tag(String(u.outputTokens ?? 0), 't-mute')]));
      host.appendChild(p);
    }

    if (a?.events?.length) {
      const p = panel('Action audit', `${a.events.length} recorded`);
      p.appendChild(el('div', 'hint', 'Every consequential action Sammy took, with its outcome. Sensitive arguments are redacted at write time.'));
      for (const e of a.events.slice(0, 20)) {
        p.appendChild(row(e.action_label || e.action_id || 'action',
          [e.target, e.ts ? ago(e.ts) : ''].filter(Boolean).join(' · '),
          [tag(e.outcome || e.decision || '—', e.outcome === 'success' ? 't-ok' : 't-mute')]));
      }
      host.appendChild(p);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // CONTROL CENTRE — /api/permissions, /api/v3/grants, /api/capabilities,
  //                  /api/environment
  // ══════════════════════════════════════════════════════════════════════════
  async function control(host) {
    const [perms, grants, caps, envr] = await Promise.allSettled([
      get('/api/permissions'), get('/api/v3/grants'), get('/api/capabilities'), get('/api/environment'),
    ]);
    const gr = grants.status === 'fulfilled' ? grants.value : null;
    const cp = caps.status === 'fulfilled' ? caps.value : null;
    const en = envr.status === 'fulfilled' ? envr.value : null;
    const pm = perms.status === 'fulfilled' ? perms.value : null;

    const p0 = panel('Standing permissions', 'don\'t ask me again');
    p0.appendChild(el('div', 'hint',
      'Sammy asks before anything destructive or privacy-sensitive. A standing grant stops it asking every single time. '
      + 'Credential entry and financial transfers can NEVER be granted — there is no path through that, by design.'));
    const allGrants = [...(gr?.grants || []), ...(pm?.grants || [])];
    if (!allGrants.length) p0.appendChild(el('div', 'empty', 'No standing grants. Sammy asks every time.'));
    else for (const g of allGrants) {
      p0.appendChild(row(g.actionId || g.action_id || g.id || String(g),
        g.scope ? `scope: ${g.scope}` : '', [
          btn('Revoke', async () => {
            await fetch('/api/permissions/revoke', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ actionId: g.actionId || g.action_id || g.id }),
            }).catch(() => {});
            Panels.reload();
          }, 'btn sm danger'),
        ]));
    }
    host.appendChild(p0);

    if (en) {
      const p = panel('This machine', en.platform || '');
      p.appendChild(row('Ready', en.at ? `checked ${ago(en.at)}` : '',
        [tag(en.ready ? 'yes' : 'no', en.ready ? 't-ok' : 't-bad')]));
      if ((en.missingRequired || []).length) {
        p.appendChild(row('Missing requirements', en.missingRequired.join(', '), [tag('attention', 't-warn')]));
      }
      host.appendChild(p);
    }

    if (cp?.capabilities) {
      const entries = Object.entries(cp.capabilities);
      const p = panel(`What Sammy may do here`, `${cp.platform} · ${entries.length} capabilities`);
      for (const [id, c] of entries.slice(0, 40)) {
        p.appendChild(row(id, c.description || '', [
          tag(c.allowed ? 'allowed' : 'blocked', c.allowed ? 't-ok' : 't-mute'),
          c.permission ? tag(c.permission, 't-info') : el('span'),
        ]));
      }
      host.appendChild(p);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // FILES & ACCESS — /api/files-access
  // ══════════════════════════════════════════════════════════════════════════
  async function files(host) {
    let data;
    try { data = await get('/api/files-access'); }
    catch (e) { host.appendChild(errBox(e)); return; }

    const cats = data.categories || [];
    const g = el('div', 'grid g4');
    g.style.marginBottom = '12px';
    for (const c of cats) g.appendChild(stat(c.label || c.kind, c.total ?? 0, 'indexed'));
    if (g.children.length) host.appendChild(g);

    for (const c of cats) {
      const p = panel(c.label || c.kind, `${c.total ?? 0} indexed`);
      const recent = c.recent || [];
      if (!recent.length) p.appendChild(el('div', 'empty', 'Nothing indexed in this category yet.'));
      else for (const f of recent.slice(0, 12)) {
        p.appendChild(row(f.name || f.path, f.path || '', [
          btn('Open', () => Panels.runGoal(`Open the file at ${f.path}`)),
        ]));
      }
      host.appendChild(p);
    }
    host.appendChild(el('div', 'hint',
      'Sammy indexes names and locations so it can find things you refer to. Opening or reading a file is an action, and it is logged.'));
  }

  // ══════════════════════════════════════════════════════════════════════════
  // NOTES / MEMORY — /api/memory
  // ══════════════════════════════════════════════════════════════════════════
  async function notes(host) {
    let m;
    try { m = await get('/api/memory'); }
    catch (e) { host.appendChild(errBox(e)); return; }

    const facts = m.facts || [];
    const goals = m.goals || [];
    const people = m.people || {};
    const promises = m.promises || [];

    const g = el('div', 'grid g4');
    g.style.marginBottom = '12px';
    g.append(
      stat('Facts', facts.length, 'things Sammy knows'),
      stat('Goals', goals.length, 'what you are working toward'),
      stat('People', Object.keys(people).length, 'who matters to you'),
      stat('Promises', promises.length, 'open commitments'),
    );
    host.appendChild(g);

    const add = panel('Teach Sammy something');
    const wrap = el('div');
    wrap.style.cssText = 'display:flex;gap:8px';
    const inp = el('input');
    inp.type = 'text';
    inp.placeholder = 'e.g. my preferred code editor is Zed';
    inp.style.flex = '1';
    const go = btn('Remember it', () => {
      const v = inp.value.trim();
      if (v) { inp.value = ''; Panels.runGoal(`Remember that ${v}`); }
    }, 'btn solid');
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') go.click(); });
    wrap.append(inp, go);
    add.appendChild(wrap);
    add.appendChild(el('div', 'hint', 'Sammy saves it, then reads it back out of storage to prove it stuck.'));
    host.appendChild(add);

    const pf = panel('What Sammy knows about you', `${facts.length} facts`);
    if (!facts.length) pf.appendChild(el('div', 'empty', 'Nothing learned yet.'));
    else for (const f of facts.slice().reverse().slice(0, 60)) pf.appendChild(row(String(f?.text || f), ''));
    host.appendChild(pf);

    if (goals.length) {
      const p = panel('Goals');
      for (const gl of goals) p.appendChild(row(String(gl?.text || gl?.goal || gl), gl?.status || ''));
      host.appendChild(p);
    }
    if (promises.length) {
      const p = panel('Open promises');
      for (const pr of promises) p.appendChild(row(String(pr?.text || pr), pr?.due ? fmtTime(pr.due) : ''));
      host.appendChild(p);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // REMOTE — /api/device/profile, /api/installation/link, /api/remote/*
  // ══════════════════════════════════════════════════════════════════════════
  async function remote(host) {
    const [dev, link, rstat, acct, lau] = await Promise.allSettled([
      // The account-link lookup talks to a cloud service and can take ~7 s (or fail) when this PC can't reach it. It is
      // optional here, so it gets 2.5 s and the phone controls never wait on it.
      get('/api/device/profile'),
      Promise.race([get('/api/installation/link'), new Promise((_, rej) => setTimeout(() => rej(new Error('account service slow')), 2500))]),
      get('/api/remote/status'),
      get('/api/remote/account'), get('/api/remote/launcher'),
    ]);
    const ac = acct.status === 'fulfilled' ? acct.value : null;
    const la = lau.status === 'fulfilled' ? lau.value : null;
    const d = dev.status === 'fulfilled' ? dev.value : null;
    const l = link.status === 'fulfilled' ? link.value : null;
    const rs = rstat.status === 'fulfilled' ? rstat.value : null;

    const p0 = panel('This device');
    if (d) {
      p0.appendChild(row('Installation ID', d.installationId, [tag(d.isThisDevice ? 'this machine' : 'remote', 't-info')]));
      p0.appendChild(row('Platform', d.platform || '—'));
      p0.appendChild(row('Mode', d.hostedMode ? 'hosted' : 'local desktop', [tag(d.hostedMode ? 'hosted' : 'local', 't-mute')]));
    } else p0.appendChild(errBox('/api/device/profile unreachable'));
    host.appendChild(p0);

    // ── Phone access over your own network ──────────────────────────────────
    // OFF by default, and that is a deliberate security position rather than an
    // oversight: this server drives real PowerShell, keystrokes and the
    // filesystem, so it binds to loopback only. Turning this on opens a SECOND
    // listener on the LAN that requires a pairing token on every request.
    const p1 = panel('Use Sammy from your phone', rs?.enabled ? 'on' : 'off');
    p1.appendChild(el('div', 'hint',
      'Sammy normally listens only on this machine, because it can run commands and touch your files. '
      + 'Turning this on starts a second, separate listener on your local network that requires a pairing token '
      + 'on every request. Anyone on your Wi-Fi who has the token can drive Sammy — so turn it off when you are done.'));
    p1.appendChild(el('div', 'hint',
      'Scan the code with your phone to chat with Sammy and drive this laptop from anywhere on the same Wi-Fi. '
      + 'You can also send a photo or file straight to this machine — it lands in Downloads\\Sammy. '
      + 'To keep it on your home screen, use Share → "Add to Home Screen" (iPhone) or your browser\'s '
      + '"Add to Home screen" menu (Android); a phone cannot auto-install it over a plain-HTTP local address, '
      + 'so there is no one-tap install button to offer here.'));

    if (!rs) {
      p1.appendChild(el('div', 'err', 'The remote bridge endpoint is not responding on this server.'));
      host.appendChild(p1);
      return;
    }

    const ctl = el('div');
    ctl.style.cssText = 'display:flex;gap:9px;align-items:center;margin-top:13px;flex-wrap:wrap';
    if (!rs.enabled) {
      // Two separate, explicit choices. Both default OFF, and both switch themselves off with phone access.
      const opt = (text, sub) => {
        const lab = el('label'); lab.style.cssText = 'display:flex;gap:10px;align-items:flex-start;margin:10px 0;cursor:pointer';
        const cb = document.createElement('input'); cb.type = 'checkbox'; cb.style.cssText = 'margin-top:4px;flex:none';
        const t = el('div'); t.appendChild(el('div', '', text)); t.appendChild(el('div', 'hint', sub)); lab.append(cb, t);
        return { lab, cb };
      };
      const ts = rs.tailscale || {};
      const tn = rs.tunnel || {};
      const fi = rs.funnel || {};
      const oFun = opt('PUBLIC internet: permanent address (Tailscale Funnel) — off unless you tick it',
        'Your laptop gets one fixed https address (like https://samithp.tail….ts.net) that never changes, so the phone app and its pairing survive restarts. Nothing to install on the phone, no VPN. '
        + 'The encryption ends on your laptop, so Tailscale cannot read the traffic. One-time step: Tailscale makes you approve Funnel once (one click, as the account owner). '
        + (fi.tailscaleInstalled === false ? 'Tailscale is not installed on this PC.' : 'Tailscale is installed on this PC.'));
      const oKeep = opt('Keep it on when Sammy restarts (needs "until I turn it off")',
        'After a restart or reboot Sammy turns phone access back on by itself, so the laptop is reachable whenever Sammy is running. Leave this off if you would rather switch it on by hand each time.');
      const oTun = opt('PUBLIC internet: Cloudflare tunnel, no VPN — installs as the Sammy app on your phone (off unless you tick it)',
        'Sammy opens a free, secure tunnel to Cloudflare and gives you an https address; you pair each phone once with a short code, then it is a real app icon on your phone. Nothing is opened on your router. '
        + 'Honest trade-offs: Cloudflare\'s network carries (and can technically see) the traffic, including screen images; the address changes every time the tunnel restarts, so after a restart you pair again; '
        + (tn.programInstalled ? 'the tunnel program (cloudflared) is already installed.' : 'it needs the official tunnel program from Cloudflare (53 MB), which Sammy will ask before downloading and verify by checksum.'));
      const oAny = opt('Reach this laptop from anywhere (through Tailscale)',
        ts.available
          ? `Tailscale is running here (${ts.address}). Install Tailscale on your phone and sign in to the same account. Sammy then listens ONLY on your private Tailscale address, never on your Wi-Fi or the public internet.`
          : 'Tailscale is not running on this PC. Open Tailscale and sign in first (and install it on your phone, same account).');
      const oDesk = opt('Let me see and control this screen, and download files, from my phone',
        'Live view of your whole screen with touch, a keyboard, and your Downloads / Documents / Desktop / Pictures / Videos / Music folders. Anyone holding the link can do everything you can do at this keyboard — keep it private. It does not work while Windows is locked.');
      oAny.cb.disabled = !ts.available;
      // The two ways to reach the laptop from outside are alternatives.
      const exclusive = (me, others) => { me.cb.onchange = () => { if (me.cb.checked) others.forEach((o) => { o.cb.checked = false; }); }; };
      exclusive(oFun, [oTun, oAny]); exclusive(oTun, [oFun, oAny]); exclusive(oAny, [oFun, oTun]);
      // Nothing is pre-ticked: with no box ticked, access stays on your local network only. The two PUBLIC-internet options are opt-in.
      const hrs = document.createElement('select'); [['1', '1 hour'], ['4', '4 hours'], ['8', '8 hours'], ['24', '24 hours'], ['0', 'until I turn it off (tunnel only)']].forEach(([v, t]) => { const o = document.createElement('option'); o.value = v; o.textContent = t; if (v === '8') o.selected = true; hrs.appendChild(o); });
      const hl = el('div', 'hint', 'Switch itself off after: '); hl.appendChild(hrs);
      p1.append(oFun.lab, oTun.lab, oAny.lab, oDesk.lab, hl, oKeep.lab);
      ctl.appendChild(btn('Turn on phone access', async (ev) => {
        const b0 = ev.target; b0.disabled = true;
        try {
          if (oTun.cb.checked && !tn.programInstalled) {
            b0.textContent = 'Checking…';
            const info = await fetch('/api/remote/tunnel/program').then((x) => x.json()).catch((e) => ({ ok: false, error: String(e) }));
            if (!info.ok) { alert('Could not look up the tunnel program: ' + (info.error || 'unknown')); b0.disabled = false; b0.textContent = 'Turn on phone access'; return; }
            if (!info.installed) {
              const mb = Math.round((info.size || 0) / 1048576);
              if (!confirm(`Download Cloudflare's tunnel program?\n\n${info.name} ${info.tag} (${mb} MB)\nFrom: github.com/cloudflare/cloudflared (Cloudflare's official release)\nSaved to: your Sammy folder, only if its SHA-256 matches the published checksum.\n\nSammy does nothing else with it until you turn the tunnel on.`)) { b0.disabled = false; b0.textContent = 'Turn on phone access'; return; }
              b0.textContent = 'Downloading…';
              const d = await fetch('/api/remote/tunnel/program', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }) }).then((x) => x.json()).catch((e) => ({ ok: false, error: String(e) }));
              if (!d.ok) { alert('Download failed: ' + (d.error || 'unknown')); b0.disabled = false; b0.textContent = 'Turn on phone access'; return; }
            }
          }
          b0.textContent = oFun.cb.checked ? 'Opening your permanent address… (first time can take a minute)' : oTun.cb.checked ? 'Opening the tunnel…' : 'Starting…';
          const h = Number(hrs.value), viaTunnel = oFun.cb.checked || oTun.cb.checked;
          const body = { anywhere: oAny.cb.checked, tunnel: oFun.cb.checked ? 'funnel' : oTun.cb.checked ? 'cloudflare' : false, desktop: oDesk.cb.checked, hours: (h === 0 && !viaTunnel) ? 8 : h, keepOn: oKeep.cb.checked };
          const r = await fetch('/api/remote/enable', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((x) => x.json()).catch((e) => ({ ok: false, error: String(e) }));
          if (!r.ok && r.error === 'funnel_needs_approval' && r.enableLink) {
            if (confirm(r.explain + '\n\nOpen the Tailscale approval page now? After you approve it, come back here and press Turn on again.')) window.open(r.enableLink, '_blank', 'noopener');
          } else if (!r.ok) alert('Could not start: ' + (r.explain || r.error || 'unknown'));
        } finally { Panels.reload(); }
      }, 'btn solid'));
    } else {
      ctl.appendChild(btn('Turn off', async (ev) => {
        ev.target.disabled = true;
        await fetch('/api/remote/disable', { method: 'POST' }).catch(() => {});
        Panels.reload();
      }, 'btn danger'));
      if (!rs.tunnelMode) ctl.appendChild(btn('New token', async (ev) => {
        ev.target.disabled = true;
        await fetch('/api/remote/rotate', { method: 'POST' }).catch(() => {});
        Panels.reload();
      }));
    }
    p1.appendChild(ctl);
    if (window.SammyRemoteScreen) window.SammyRemoteScreen.extra(rs, p1, { el, row, tag, btn, qrSvg, reload: () => Panels.reload() });   // Phase 33: exposure banner, Stop sharing, LAN/Tailscale pairing

    // ── Tunnel mode: install link, pair a phone, manage paired phones ──
    if (rs.enabled && rs.tunnelMode) {
      const tb = el('div'); tb.style.cssText = 'margin-top:16px';
      tb.appendChild(el('div', 'hint', '1. On your phone, open this address, then install it as an app: Android Chrome → menu → "Install app" · iPhone Safari → Share → "Add to Home Screen".'));
      const au = el('div', 'mono', rs.appUrl || '(starting…)'); au.style.cssText = 'margin:8px 0 12px;user-select:all;word-break:break-all'; tb.appendChild(au);
      tb.appendChild(el('div', 'hint', '2. Press "Pair a phone", then type the code into the app (or scan the code\'s QR). The code works once and expires in 5 minutes.'));
      const pairBox = el('div'); pairBox.style.cssText = 'margin:12px 0';
      const pbtn = btn('Pair a phone', async (ev) => {
        ev.target.disabled = true;
        const r = await fetch('/api/remote/pair', { method: 'POST' }).then((x) => x.json()).catch((e) => ({ ok: false, error: String(e) }));
        ev.target.disabled = false; pairBox.textContent = '';
        if (!r.ok) { pairBox.appendChild(el('div', 'err', r.explain || r.error || 'Could not make a code')); return; }
        const code = el('div', 'mono', r.display); code.style.cssText = 'font-size:30px;letter-spacing:.2em;font-weight:700;margin:6px 0';
        const q = el('div', 'qr'); q.appendChild(qrSvg(r.link));
        const row1 = el('div'); row1.style.cssText = 'display:flex;gap:20px;align-items:center;flex-wrap:wrap'; const left = el('div');
        left.appendChild(el('div', 'hint', 'Pairing code (expires ' + new Date(r.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + '):')); left.appendChild(code);
        row1.append(left, q); pairBox.appendChild(row1);
        const poll = setInterval(async () => { const s = await fetch('/api/remote/status').then((x) => x.json()).catch(() => null); if (!s || !pairBox.isConnected) { clearInterval(poll); return; } if ((s.devices || []).length !== (rs.devices || []).length) { clearInterval(poll); Panels.reload(); } }, 2500);
      }, 'btn solid');
      pairBox.appendChild(pbtn); tb.appendChild(pairBox);
      tb.appendChild(el('div', 'hint', 'Paired phones' + ((rs.devices || []).length ? '' : ': none yet')));
      for (const d of rs.devices || []) {
        const r0 = row(d.name, 'paired ' + new Date(d.createdAt).toLocaleString() + (d.lastSeenAt ? ' · last seen ' + new Date(d.lastSeenAt).toLocaleTimeString() : ''), []);
        r0.appendChild(btn('Remove', async (ev) => { ev.target.disabled = true; await fetch('/api/remote/phones/revoke', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: d.id }) }).catch(() => {}); Panels.reload(); }, 'btn danger'));
        tb.appendChild(r0);
      }
      const tx = (rs.provider === 'funnel' ? rs.funnel : rs.tunnel) || {};
      tb.appendChild(row(rs.provider === 'funnel' ? 'Permanent address' : 'Tunnel', tx.running ? (tx.url || 'up') : tx.error || 'down', [tx.running ? tag('up', 't-ok') : tag('down', 't-warn')]));
      if (rs.keepOn) tb.appendChild(row('After a restart', 'Sammy turns this back on by itself', [tag('keep on', 't-ok')]));
      tb.appendChild(row('Screen + control + files', rs.desktop ? 'ON — a paired phone can do everything you can do at this keyboard' : 'off', [rs.desktop ? tag('on', 't-warn') : tag('off', 't-mute')]));
      tb.appendChild(row('Switches off at', rs.expiresAt ? new Date(rs.expiresAt).toLocaleString() : 'when you turn it off', []));
      if (rs.streaming) tb.appendChild(row('Right now', 'a phone is watching this screen', [tag('live', 't-warn')]));
      if (rs.recent && rs.recent.length) { const ev2 = el('div', 'hint'); ev2.style.marginTop = '10px'; ev2.textContent = 'Recent activity: ' + rs.recent.slice(-5).map((x) => `${new Date(x.at).toLocaleTimeString()} ${x.what}`).join(' · '); tb.appendChild(ev2); }
      tb.appendChild(el('div', 'hint', rs.provider === 'funnel'
        ? 'This address is permanent: after a restart your paired phones keep working once Sammy is running again (turn on "keep it on" to make that automatic). Windows must be unlocked for screen control.'
        : 'This tunnel\'s address changes whenever it restarts. After a restart the app shows "Can\'t reach your laptop": turn it on again here and pair again. Windows must be unlocked for screen control.'));
      p1.appendChild(tb);
    }

    if (rs.enabled && rs.url && !rs.tunnelMode) {
      const box = el('div');
      box.style.cssText = 'display:flex;gap:22px;align-items:flex-start;margin-top:16px;flex-wrap:wrap';
      const qrHost = el('div', 'qr');
      qrHost.appendChild(qrSvg(rs.url));
      box.appendChild(qrHost);

      const info = el('div');
      info.style.minWidth = '240px';
      info.appendChild(el('div', 'hint', rs.anywhere ? 'Scan this with your phone (Tailscale must be on, on the phone too):' : 'Scan this with your phone, on the same Wi-Fi:'));
      const u = el('div', 'mono', rs.url);
      u.style.margin = '8px 0 12px';
      info.appendChild(u);
      info.appendChild(row('Listening on', `${rs.host}:${rs.port}`, [rs.anywhere ? tag('Tailscale only', 't-ok') : tag('LAN', 't-warn')]));
      info.appendChild(row('Screen + control + files', rs.desktop ? 'ON — whoever holds the link can use this PC' : 'off', [rs.desktop ? tag('on', 't-warn') : tag('off', 't-mute')]));
      if (rs.expiresAt) info.appendChild(row('Switches off at', new Date(rs.expiresAt).toLocaleString()));
      info.appendChild(row('Token', '••••••••  (in the link above)', [tag('required', 't-ok')]));
      if (rs.connections != null) info.appendChild(row('Requests served', String(rs.connections)));
      if (rs.streaming) info.appendChild(row('Right now', 'a phone is watching this screen', [tag('live', 't-warn')]));
      if (rs.recent && rs.recent.length) {
        const ev = el('div', 'hint'); ev.style.marginTop = '10px'; ev.textContent = 'Recent activity: ' + rs.recent.slice(-5).map((x) => `${new Date(x.at).toLocaleTimeString()} ${x.ip} ${x.what}`).join(' · ');
        info.appendChild(ev);
      }
      box.appendChild(info);
      p1.appendChild(box);
    }
    host.appendChild(p1);

    // ── Phone login + start-Sammy-from-the-phone ──
    const pL = panel('Phone login and "start Sammy from my phone"', ac && ac.hasAccount ? 'login set' : 'not set up');
    pL.appendChild(el('div', 'hint',
      'Sign in to the Sammy app on your phone with your email and a password you choose here. It is stored only on this laptop, as a hash — it never goes to any cloud. '
      + 'Use a long password you do not use anywhere else: the sign-in page is reachable from the internet, and 5 wrong tries lock sign-in for 15 minutes.'));
    if (ac && ac.hasAccount) pL.appendChild(row('Phone login', ac.email, [tag('set', 't-ok')]));
    const fm = el('div'); fm.style.cssText = 'display:flex;gap:9px;flex-wrap:wrap;margin:12px 0;align-items:center';
    const inp = (type, ph, ac2) => { const i = document.createElement('input'); i.type = type; i.placeholder = ph; i.autocomplete = ac2; i.style.cssText = 'flex:1;min-width:190px;padding:9px 11px;border-radius:9px;border:1px solid var(--line,#2a2f3a);background:transparent;color:inherit;font:inherit'; return i; };
    const emI = inp('email', 'Your email', 'off'), pwI = inp('password', ac && ac.hasAccount ? 'New password (10+ characters)' : 'Password (10+ characters)', 'new-password');
    if (ac && ac.email) emI.value = ac.email;
    const msg = el('div', 'hint'); msg.style.cssText = 'width:100%;min-height:18px';
    fm.append(emI, pwI, btn(ac && ac.hasAccount ? 'Change login' : 'Save phone login', async (ev) => {
      ev.target.disabled = true; msg.textContent = '';
      const r = await fetch('/api/remote/account', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: emI.value, password: pwI.value }) }).then((x) => x.json()).catch((e) => ({ ok: false, error: String(e) }));
      pwI.value = ''; ev.target.disabled = false;
      if (!r.ok) { msg.style.color = 'var(--bad,#f0776a)'; msg.textContent = r.error || 'Could not save'; return; }
      Panels.reload();
    }, 'btn solid'), msg);
    pL.appendChild(fm);
    if (ac && ac.hasAccount) pL.appendChild(btn('Remove phone login', async (ev) => { ev.target.disabled = true; await fetch('/api/remote/account/clear', { method: 'POST' }).catch(() => {}); Panels.reload(); }, 'btn danger'));

    pL.appendChild(el('div', 'hint', ' '));
    pL.appendChild(row('Always-on launcher', la ? (la.running ? 'running now' : 'not running') : 'unavailable', [la && la.running ? tag('running', 't-ok') : tag('off', 't-warn')]));
    pL.appendChild(el('div', 'hint',
      'A tiny helper that starts when you sign in to Windows. It keeps your phone address alive even when Sammy is closed, and lets a signed-in phone press "Start Sammy". '
      + 'It can only start Sammy — it cannot see your screen or files. It is one small file in your Windows Startup folder; "Remove" deletes it. If the laptop is off, asleep or signed out, nothing can start it.'));
    const lc = el('div'); lc.style.cssText = 'display:flex;gap:9px;margin-top:10px;flex-wrap:wrap';
    if (la && la.installed) lc.appendChild(btn('Remove launcher', async (ev) => { ev.target.disabled = true; await fetch('/api/remote/launcher/remove', { method: 'POST' }).catch(() => {}); Panels.reload(); }, 'btn danger'));
    else lc.appendChild(btn('Start the launcher when I sign in to Windows', async (ev) => {
      ev.target.disabled = true; const r = await fetch('/api/remote/launcher/install', { method: 'POST' }).then((x) => x.json()).catch((e) => ({ ok: false, error: String(e) }));
      if (!r.ok) alert('Could not set it up: ' + (r.error || 'unknown')); Panels.reload();
    }, 'btn solid'));
    pL.appendChild(lc);
    host.appendChild(pL);

    // Cloud pairing — real backend, but it genuinely needs an account.
    const p2 = panel('Pair with a Sammy account', l?.link ? 'linked' : 'not linked');
    p2.appendChild(el('div', 'hint',
      'Claiming this installation with a signed-in account lets you send it commands from anywhere, not just your own network. '
      + 'It needs a verified session — this local install has none, so the button below will refuse until you sign in.'));
    if (l?.link) {
      p2.appendChild(row('Linked to account', l.link.accountUserId || '—', [tag(l.link.status || 'active', 't-ok')]));
    } else {
      p2.appendChild(row('Status', 'no account linked to this installation', [tag('local only', 't-mute')]));
    }
    host.appendChild(p2);
  }

  // ── QR: a real encoder, not an image service ────────────────────────────
  // Deliberately generated in-page. Sending a pairing URL that contains a live
  // access token to a third-party QR image API would hand that token to them.
  function qrSvg(text) {
    const m = qrMatrix(String(text));
    const n = m.length, q = 2, size = n + q * 2, px = 6;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', String(size * px));
    svg.setAttribute('height', String(size * px));
    svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
    const bg = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    bg.setAttribute('width', String(size)); bg.setAttribute('height', String(size)); bg.setAttribute('fill', '#fff');
    svg.appendChild(bg);
    let d = '';
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (m[y][x]) d += `M${x + q},${y + q}h1v1h-1z`;
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d); path.setAttribute('fill', '#000');
    svg.appendChild(path);
    return svg;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // MISSION HISTORY — /api/missions + /api/v3/missions/history + /api/v3/mission/:id
  // ══════════════════════════════════════════════════════════════════════════
  async function history(host) {
    // Fetch both legacy and V3 missions in parallel.
    const [legacy, v3] = await Promise.allSettled([
      get('/api/missions'),
      get('/api/v3/missions/history'),
    ]);
    const legacyMissions = legacy.status === 'fulfilled' ? (legacy.value?.missions || []) : [];
    const v3Stored = v3.status === 'fulfilled' ? (v3.value?.missions || []) : [];

    // Merge and sort by time, most recent first.
    const all = [
      ...legacyMissions.map(m => ({
        id: m.missionId || m.id,
        goal: m.goal || m.objective || m.missionId || '(no goal)',
        state: m.state || m.outcome || 'unknown',
        succeeded: m.succeeded ?? (m.outcome === 'success'),
        steps: m.steps ?? m.completedSteps ?? 0,
        startedAt: m.startedAt || m.createdAt,
        endedAt: m.endedAt,
        source: 'legacy',
      })),
      ...v3Stored.map(m => ({
        id: m.id,
        goal: m.goal || '(no goal)',
        state: m.state || 'unknown',
        succeeded: m.succeeded,
        steps: Array.isArray(m.steps) ? m.steps.length : (m.steps ?? 0),
        startedAt: m.startedAt || m.createdAt,
        endedAt: m.endedAt,
        source: 'v3',
        report: m.report,
      })),
    ].sort((a, b) => {
      const ta = new Date(a.startedAt || 0).getTime();
      const tb = new Date(b.startedAt || 0).getTime();
      return tb - ta;
    });

    // ── Summary stats ──
    const g = el('div', 'grid g4');
    g.style.marginBottom = '12px';
    g.appendChild(stat('Total', all.length, 'missions across both engines'));
    const completed = all.filter(m => m.state === 'completed' || m.succeeded === true).length;
    const failed = all.filter(m => m.state === 'failed').length;
    const cancelledN = all.filter(m => m.state === 'cancelled').length;
    // Outcome mix from the real counts (anything else = ended another way).
    const mix = stackBar([
      { n: completed, tone: 'ok', label: 'completed' }, { n: failed, tone: 'bad', label: 'failed' },
      { n: cancelledN, tone: 'warn', label: 'cancelled' },
      { n: Math.max(0, all.length - completed - failed - cancelledN), tone: 'mute', label: 'other' },
    ]);
    g.appendChild(stat('Completed', completed, `${all.length ? Math.round(completed / all.length * 100) : 0}% success rate`, '', { visual: mix }));
    g.appendChild(stat('Failed', failed, failed ? 'see details below' : 'none', failed ? 'warn' : 'ok'));
    const cancelled = all.filter(m => m.state === 'cancelled').length;
    if (cancelled) g.appendChild(stat('Cancelled', cancelled, 'user stopped', 'warn'));
    host.appendChild(g);

    if (!all.length) {
      const p = panel('No missions yet');
      p.appendChild(el('div', 'hint', 'Missions appear here after you give Sammy a goal in the chat.'));
      p.appendChild(btn('Try it now', () => Panels.runGoal('What can you do?'), 'btn solid'));
      host.appendChild(p);
      return;
    }

    // ── Mission list ──
    const p = panel('All missions', `${all.length} total`);
    p.style.cursor = 'default';

    // Search: matches the goal, the outcome word, and the written summary.
    const search = document.createElement('input');
    search.type = 'search'; search.setAttribute('aria-label', 'Search missions'); search.placeholder = 'Search missions — a word from the goal, or "failed", "completed"…';
    search.setAttribute('aria-label', 'Search missions');
    search.style.cssText = 'width:100%;height:36px;margin:0 0 10px;padding:0 12px;border-radius:10px;border:1px solid var(--line);background:var(--surface-2);color:var(--ink);font:inherit;font-size:13px;outline:none';
    const none = el('div', 'hint', 'No missions match that.');
    none.hidden = true;
    const rows = [];
    search.oninput = () => {
      const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
      let shown = 0;
      for (const r of rows) { const hit = words.every((w) => r.text.includes(w)); r.node.hidden = !hit; if (hit) shown++; }
      none.hidden = shown > 0;
    };
    p.append(search, none);

    for (const m of all) {
      const ok = m.state === 'completed' || m.succeeded === true;
      const isFailed = m.state === 'failed';
      const isCancelled = m.state === 'cancelled';
      const tone = ok ? 't-ok' : isFailed ? 't-bad' : isCancelled ? 't-warn' : 't-mute';
      const label = ok ? 'completed' : isFailed ? 'failed' : isCancelled ? 'cancelled' : m.state;

      const rowEl = row(m.goal, '', [
        tag(label, tone),
        tag(`${m.steps} steps`, 't-mute'),
        tag(m.source === 'v3' ? 'v3' : 'legacy', 't-info'),
      ]);
      rowEl.style.cursor = 'pointer';
      rowEl.style.transition = 'background 0.15s';
      rowEl.onmouseenter = () => rowEl.style.background = 'var(--surface-2)';
      rowEl.onmouseleave = () => rowEl.style.background = '';
      rowEl.onclick = () => showMissionDetail(host, m);
      rows.push({ node: rowEl, text: `${m.goal} ${label} ${m.report?.summary || ''}`.toLowerCase() });
      p.appendChild(rowEl);
    }
    host.appendChild(p);
  }

  /** Show the detail view for a single mission. */
  async function showMissionDetail(host, summary) {
    host.replaceChildren();

    // Back button
    const back = btn('← Back to history', () => history(host));
    back.style.marginBottom = '12px';
    host.appendChild(back);

    // If this is a V3 mission, fetch full details.
    let detail = null;
    if (summary.source === 'v3' && summary.id) {
      try { detail = await get(`/api/v3/mission/${summary.id}`); } catch { /* fallback to summary */ }
    }

    const m = detail || summary;
    const ok = m.state === 'completed' || m.succeeded === true;

    // Header
    const header = panel(m.goal || '(no goal)', m.state);
    if (m.report?.summary) {
      const ans = el('div', 'hint');
      ans.style.whiteSpace = 'pre-wrap';
      ans.style.lineHeight = '1.5';
      ans.textContent = m.report.summary;
      header.appendChild(ans);
    }
    host.appendChild(header);

    // Stats
    const g = el('div', 'grid g4');
    g.style.marginBottom = '12px';
    g.appendChild(stat('Steps', m.steps?.length ?? m.steps ?? 0, ''));
    g.appendChild(stat('Duration', m.durationMs ? `${(m.durationMs / 1000).toFixed(1)}s` : '', ''));
    g.appendChild(stat('Model calls', m.modelCalls ?? '', ''));
    const verified = (m.steps || []).filter(s => s.verification === 'verified').length;
    g.appendChild(stat('Verified', verified, `${m.steps?.length || 0} total`, ok ? 'ok' : 'warn'));
    host.appendChild(g);

    // Steps detail
    if (m.steps?.length) {
      const sp = panel('Steps', `${m.steps.length} actions`);
      for (const s of m.steps) {
        const v = s.verification || (s.status === 'failed' ? 'failed' : 'unknown');
        const vTone = v === 'verified' ? 't-ok' : v === 'failed' ? 't-bad' : 't-mute';
        const r = row(
          s.tool || 'unknown',
          s.error || s.evidence || '',
          [
            tag(v, vTone),
            s.durationMs ? tag(`${s.durationMs}ms`, 't-mute') : null,
            s.attempts > 1 ? tag(`${s.attempts} attempts`, 't-warn') : null,
          ].filter(Boolean),
        );
        sp.appendChild(r);
      }
      host.appendChild(sp);
    }

    // Sources (if research)
    const research = (m.steps || []).find(s => s.tool === 'research_topic' && s.result?.sources?.length);
    if (research) {
      const src = panel('Sources', `${research.result.sources.length} read`);
      for (const s of research.result.sources) {
        const a = el('a', 'src');
        a.href = s.url; a.target = '_blank'; a.rel = 'noopener noreferrer';
        a.append(
          el('span', 't', String(s.title || '').slice(0, 60)),
          el('span', 'h', s.host || ''),
          tag(s.publishedDate ? `${s.freshness} · ${s.publishedDate}` : (s.freshness || 'undated'), 't-' + (s.freshness || 'undated')),
        );
        src.appendChild(a);
      }
      host.appendChild(src);
    }

    // World state
    if (m.world) {
      const wp = panel('World state');
      if (m.world.currentUrl) wp.appendChild(row('Current URL', m.world.currentUrl));
      if (m.world.currentTitle) wp.appendChild(row('Page title', m.world.currentTitle));
      if (m.world.evidence?.length) {
        for (const e of m.world.evidence) {
          wp.appendChild(row(`Step ${e.step}: ${e.tool}`, e.evidence || '', [
            tag(e.verification || 'unknown', e.verification === 'verified' ? 't-ok' : 't-mute'),
          ]));
        }
      }
      if (m.world.failures?.length) {
        for (const f of m.world.failures) {
          wp.appendChild(row(`Failure at step ${f.step}`, f.error || f.kind || '', [tag('error', 't-bad')]));
        }
      }
      host.appendChild(wp);
    }

    // Re-run button
    if (summary.goal) {
      const re = btn('Re-run this mission', () => Panels.runGoal(summary.goal), 'btn solid');
      re.style.marginTop = '12px';
      host.appendChild(re);
    }
  }

  return {
    el, panel, stat, row, tag, btn, errBox, get, ago, fmtTime, qrSvg, ic, stackBar, miniBars, emptyState,
    dashboard, alarmsPanel, modes, summary, tools, insights, control, files, notes, remote,
    history, widgetsSettingsPanel,
    // Bound by sammy.js so panels can trigger a mission or refresh themselves.
    runGoal: () => {}, reload: () => {},
  };
})();
