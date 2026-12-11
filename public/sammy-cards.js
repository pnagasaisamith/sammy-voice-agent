// public/sammy-cards.js: draws a result card (agent/v3/cards.js shapes) as DOM, for the voice HUD (public/hud.js) and
// the app's chat (public/sammy.js). Styles: public/sammy-cards.css, all under .sc. Every outside string is set with
// textContent; only the fixed icon set below is markup. window.SammyCards = { render, has, icon, chat }.
(() => {
  const ICON = {
    check: '<path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>',
    close: '<path d="M7 7l10 10M17 7L7 17" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"/>',
    open: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V7a1 1 0 011-1h5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    globe: '<circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.9"/><path d="M3.5 12h17M12 3.5c2.6 2.6 2.6 14.4 0 17M12 3.5c-2.6 2.6-2.6 14.4 0 17" fill="none" stroke="currentColor" stroke-width="1.9"/>',
    search: '<circle cx="10.5" cy="10.5" r="6" fill="none" stroke="currentColor" stroke-width="2"/><path d="M15 15l5 5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>',
    media: '<path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/>',
    mic: '<rect x="9" y="3.5" width="6" height="11" rx="3" fill="currentColor"/><path d="M5.5 11a6.5 6.5 0 0013 0M12 17.5v3" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>',
    volume: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" fill="currentColor"/><path d="M15.5 9a4.2 4.2 0 010 6M18 6.5a7.8 7.8 0 010 11" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>',
    mute: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" fill="currentColor"/><path d="M16 9.5l5 5M21 9.5l-5 5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
    sun: '<circle cx="12" cy="12" r="4" fill="currentColor"/><path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M5.3 18.7l1.8-1.8M16.9 7.1l1.8-1.8" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>',
    battery: '<rect x="2.5" y="7" width="16.5" height="10" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.9"/><rect x="19.8" y="10" width="2" height="4" rx="1" fill="currentColor"/><rect x="5" y="9.5" width="11.5" height="5" rx="1.2" fill="currentColor"/>',
    bolt: '<path d="M13 3L5 13.5h5.5L10 21l8-10.5h-5.5z" fill="currentColor"/>',
    wifi: '<path d="M2.5 9a14 14 0 0119 0M5.5 12.3a9.5 9.5 0 0113 0M8.6 15.5a5 5 0 016.8 0" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="18.6" r="1.5" fill="currentColor"/>',
    bluetooth: '<path d="M7 7.5l10 9-5 4.5v-18l5 4.5-10 9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
    ask: '<path d="M9.2 9.3a2.9 2.9 0 115.1 1.9c-.9.9-2.3 1.5-2.3 3v.4" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"/><circle cx="12" cy="18" r="1.4" fill="currentColor"/>',
    error: '<path d="M12 7v6.5" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/><circle cx="12" cy="17.2" r="1.5" fill="currentColor"/>',
    up: '<path d="M5 1l4 6H1z" fill="currentColor"/>', down: '<path d="M5 9L1 3h8z" fill="currentColor"/>',
  };
  const WX = {
    sun: '<defs><radialGradient id="sg" cx=".4" cy=".35"><stop offset="0" stop-color="#FFE7A3"/><stop offset="1" stop-color="#FFB938"/></radialGradient></defs><circle cx="32" cy="32" r="12" fill="url(#sg)"/><g stroke="#FFC861" stroke-width="3.2" stroke-linecap="round"><path d="M32 8v6M32 50v6M8 32h6M50 32h6M15 15l4.2 4.2M44.8 44.8L49 49M15 49l4.2-4.2M44.8 19.2L49 15"/></g>',
    moon: '<path d="M41 11a21 21 0 1012 31A17.5 17.5 0 0141 11z" fill="#D2DAFF"/><circle cx="46" cy="18" r="1.6" fill="#D2DAFF"/><circle cx="53" cy="27" r="1.1" fill="#D2DAFF"/>',
    partly: '<circle cx="24" cy="23" r="9.5" fill="#FFC14A"/><g stroke="#FFC861" stroke-width="2.8" stroke-linecap="round"><path d="M24 6v4M7 23h4M12 11l2.8 2.8M36 11l-2.8 2.8"/></g><path d="M22 50a10.5 10.5 0 01.6-21 13.5 13.5 0 0125.6 3.7A8.7 8.7 0 0147 50z" fill="#E4E9F7"/>',
    cloud: '<path d="M17 49a11.5 11.5 0 01.7-23 14.5 14.5 0 0127.9 4.2A9.4 9.4 0 0145 49z" fill="#C9D0E2"/>',
    rain: '<path d="M17 39a11.5 11.5 0 01.7-23 14.5 14.5 0 0127.9 4.2A9.4 9.4 0 0145 39z" fill="#AFB8CF"/><g stroke="#67D4FF" stroke-width="3" stroke-linecap="round"><path d="M22 45l-3 7M32 45l-3 7M42 45l-3 7"/></g>',
    storm: '<path d="M17 37a11.5 11.5 0 01.7-23 14.5 14.5 0 0127.9 4.2A9.4 9.4 0 0145 37z" fill="#959FB8"/><path d="M33 37l-7 11h7l-4 10 11-14h-7l4-7z" fill="#FFC24D"/>',
    snow: '<path d="M17 39a11.5 11.5 0 01.7-23 14.5 14.5 0 0127.9 4.2A9.4 9.4 0 0145 39z" fill="#C9D0E2"/><g fill="#fff"><circle cx="22" cy="48" r="2.5"/><circle cx="32" cy="52" r="2.5"/><circle cx="42" cy="48" r="2.5"/></g>',
    fog: '<g stroke="#AFB8CF" stroke-width="3.6" stroke-linecap="round"><path d="M12 26h40M17 34h30M12 42h40M21 50h22"/></g>',
  };
  const svg = (inner, vb = '0 0 24 24') => `<svg viewBox="${vb}" aria-hidden="true">${inner}</svg>`;
  function h(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = String(text); return e; }
  const ic = (icon, color) => { const b = h('div', 'ic'); if (color) b.style.setProperty('--c', color); b.innerHTML = svg(ICON[icon] || ICON.check); return b; };
  const sep = () => h('div', 'sep');
  const later = (fn) => requestAnimationFrame(() => requestAnimationFrame(fn));
  const round = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
  const isNight = () => { const hr = new Date().getHours(); return hr < 6 || hr >= 19; };
  const wxKind = (d = '') => { const s = d.toLowerCase();
    return /thunder|storm/.test(s) ? 'storm' : /snow|sleet/.test(s) ? 'snow' : /rain|drizzle|shower/.test(s) ? 'rain' : /fog|mist|haze|smoke/.test(s) ? 'fog'
      : /overcast/.test(s) ? 'cloud' : /cloud|partly/.test(s) ? 'partly' : isNight() ? 'moon' : 'sun'; };
  const art = (desc, cls) => { const a = h('div', cls); a.innerHTML = svg(WX[wxKind(desc)], '0 0 64 64'); return a; };
  // US AQI breakpoints placed evenly on the scale bar (each band one sixth).
  const aqiAt = (v) => { const B = [0, 50, 100, 150, 200, 300, 500]; for (let i = 1; i < B.length; i++) if (v <= B[i]) return ((i - 1) + (v - B[i - 1]) / (B[i] - B[i - 1])) / 6; return 1; };
  const pill = (chg) => { const p = h('span', `pill ${chg >= 0 ? 'up' : 'dn'}`); p.innerHTML = svg(ICON[chg >= 0 ? 'up' : 'down'], '0 0 10 10'); p.append(`${Math.abs(chg).toFixed(2)}%`); return p; };
  const stat = (label, value, unit) => { const d = h('div'); d.appendChild(h('div', 'kicker', label)); const b = h('b', '', value); if (unit) b.appendChild(h('small', '', unit)); d.appendChild(b); return d; };

  const R = {
    weather(c) {
      const out = [];
      const top = h('div', 'wx-top');
      const deg = h('div', 'deg', round(c.temp) ?? '–'); deg.appendChild(h('sup', '', '°C'));
      const where = h('div', 'where'); where.append(h('b', '', c.place || 'Weather now'), h('span', '', c.desc || ''));
      if (c.high != null && c.low != null) where.appendChild(h('em', '', `H ${round(c.high)}°  ·  L ${round(c.low)}°`));
      top.append(art(c.desc, 'art'), deg, where); out.push(top);
      const st = h('div', 'stats'); let n = 0;
      if (c.feels != null) { st.appendChild(stat('Feels like', `${c.feels}°`)); n++; }
      if (c.humidity != null) { st.appendChild(stat('Humidity', `${c.humidity}`, '%')); n++; }
      if (c.rain != null) { st.appendChild(stat('Rain', `${c.rain}`, '%')); n++; }
      if (c.wind != null) { st.appendChild(stat('Wind', `${round(c.wind)}`, `km/h${c.windDir ? ` ${c.windDir}` : ''}`)); n++; }
      if (n) { st.style.setProperty('--n', n); out.push(sep(), st); }
      if (c.aqi && c.aqi.value != null) {
        const a = h('div', 'aqi'); const v = h('div', 'val'); v.append(h('span', '', 'AQI  ')); v.appendChild(h('b', '', c.aqi.value)); v.appendChild(h('span', '', c.aqi.band || ''));
        v.firstChild.style.cssText = 'color:var(--fg3);letter-spacing:.08em;font-size:11px;margin-right:6px';
        const sc = h('div', 'scale'); const dot = h('i'); sc.appendChild(dot); a.append(v, sc);
        later(() => { dot.style.left = `${(aqiAt(c.aqi.value) * 100).toFixed(1)}%`; });
        out.push(sep(), a);
      }
      if (c.tomorrow) {
        const t = h('div', 'tmr'); const ta = art(c.tomorrow.desc, ''); t.appendChild(ta.firstChild);
        const hi = round(c.tomorrow.max), lo = round(c.tomorrow.min);
        t.append('Tomorrow');
        if (hi != null || lo != null) t.appendChild(h('b', '', [hi, lo].filter((v) => v != null).map((v) => `${v}°`).join(' / ')));
        t.append(document.createTextNode(c.tomorrow.desc || ''));
        if (c.tomorrow.rain != null && c.tomorrow.rain >= 10) t.appendChild(h('b', '', `· ${c.tomorrow.rain}% rain`)).style.color = 'var(--cyan)';
        if (c.sunset) t.appendChild(h('span', 'r', `Sunset ${c.sunset}`));
        out.push(sep(), t);
      }
      return out;
    },
    quote(c) {
      const items = c.items || [];
      if (items.length === 1) {
        const it = items[0]; const q = h('div', 'q1');
        const k = h('div', 'kicker'); k.append(h('span', '', it.label), h('span', '', it.tag || ''));
        k.firstChild.style.cssText = 'color:var(--fg);font:600 16px/1.2 var(--font);letter-spacing:0;text-transform:none';
        const line = h('div', 'line'); line.appendChild(h('div', 'price', it.value)); if (it.change != null) line.appendChild(pill(it.change));
        q.append(k, line);
        if (it.sub) { const s = h('div', 'sub'); if (/^₹/.test(it.sub)) { s.append('≈ '); s.appendChild(h('b', '', it.sub)); s.append(' in rupees'); } else s.textContent = it.sub; q.appendChild(s); }
        const out = [q];
        if (it.range) {
          const r = h('div', 'range'); const bar = h('div', 'bar'); bar.appendChild(h('i'));
          r.append(h('span', '', it.range.low), bar, h('span', '', it.range.high));
          if (it.change != null) bar.style.setProperty('--tone', it.change >= 0 ? 'var(--good)' : 'var(--bad)');
          later(() => bar.style.setProperty('--at', `${(Math.max(0, Math.min(1, it.range.at)) * 100).toFixed(1)}%`));
          out.push(r, h('div', 'range-cap', 'Day range'));
        }
        return out;
      }
      const t = h('div', 'qt');
      for (const it of items) {
        const n = h('div', 'n'); n.append(h('b', '', it.label), h('span', '', it.tag || ''));
        const v = h('div', 'v', it.value); if (it.sub) v.appendChild(h('small', '', it.sub));
        const cc = h('div', 'c'); if (it.change != null) cc.appendChild(pill(it.change));
        t.append(n, v, cc);
      }
      return [t];
    },
    list(c) {
      const k = h('div', 'kicker', c.title || ''); const ol = h('ol', 'lst');
      for (const t of c.items || []) { const li = h('li'); li.appendChild(h('span', '', t)); ol.appendChild(li); }
      return [k, ol];
    },
    media(c) {
      const el = h('div', 'md');
      const a = h('div', 'art');
      const m = h('div'); m.style.minWidth = '0';
      const k = h('div', 'kicker k'); const eq = h('span', 'eq'); eq.innerHTML = '<i></i><i></i><i></i><i></i>'; k.append(eq, h('span', 'state'));
      const src = h('div', 'src'); src.append(h('i'), h('span', 'from'));
      m.append(k, h('div', 'ti'), h('div', 'sb'), src);
      el.append(a, m);
      const pg = h('div', 'pg'); const bar = h('div', 'bar'); bar.appendChild(h('i')); pg.append(h('span', 'at'), bar, h('span', 'of'));
      const hint = h('div', 'say hint'); hint.append('Say', h('b', '', '“pause”'), h('b', '', '“next”'), h('b', '', '“full screen”'));
      paintMedia([el, pg, hint], c);
      return [el, pg, hint];
    },
    level(c) {
      const icon = c.what === 'Brightness' ? 'sun' : c.what === 'Battery' ? (c.charging ? 'bolt' : 'battery') : c.muted ? 'mute' : 'volume';
      const color = c.what === 'Battery' ? (c.value != null && c.value <= 20 ? 'var(--bad)' : 'var(--good)') : c.what === 'Brightness' ? 'var(--warn)' : 'var(--accent)';
      const el = h('div', 'lv'); el.style.setProperty('--c', color);
      const m = h('div'); m.appendChild(h('div', 'n', c.what));
      const sub = c.what === 'Battery' ? (c.charging ? 'Charging' : c.charging === false ? 'On battery' : '') : c.muted ? 'Muted' : c.muted === false ? 'Sound on' : '';
      if (sub) m.appendChild(h('div', 'st', sub));
      const p = h('div', 'p');
      if (c.value != null) { p.textContent = c.value; p.appendChild(h('small', '', '%')); } else p.textContent = c.muted ? 'Off' : 'On';
      el.append(ic(icon, color), m, p);
      const out = [el];
      if (c.value != null || c.muted) {
        const mt = h('div', 'meter'); mt.style.setProperty('--c', color); const f = h('div', 'f'); mt.appendChild(f); out.push(mt);
        later(() => { f.style.width = `${c.muted ? 0 : Math.max(2, c.value)}%`; });
      }
      return out;
    },
    toggle(c) {
      const icon = c.what === 'Bluetooth' ? 'bluetooth' : 'wifi';
      const el = h('div', 'lv'); const m = h('div');
      m.append(h('div', 'n', c.what), h('div', 'st', c.on === true ? 'On' : c.on === false ? 'Off' : 'State unknown'));
      const sw = h('div', 'sw'); el.append(ic(icon, c.on ? 'var(--good)' : 'var(--fg3)'), m, sw);
      if (c.on) later(() => sw.classList.add('on'));
      return [el];
    },
    action(c) {
      const el = h('div', 'ac'); el.append(ic(c.icon, c.icon === 'close' ? 'var(--fg2)' : c.icon === 'globe' || c.icon === 'search' ? 'var(--cyan)' : 'var(--good)'), h('div', 'tx', c.text));
      return [el];
    },
    // Long answers are never cut: smaller type as they grow, and the HUD scrolls what still does not fit (hud.js).
    answer(c) { const n = String(c.text || '').length; return [h('p', `ans${n > 420 ? ' xl' : n > 220 ? ' long' : ''}`, c.text)]; },
    ask(c) {
      const el = h('div', 'ac'); el.append(ic('ask', 'var(--warn)'), h('div', 'tx', String(c.text || '').replace(/\s*Say (“|")?(hey sammy, )?yes(”|")?( to go ahead)?\.?\s*$/i, '')));
      const say = h('div', 'say'); say.append('Say', h('b', 'y', '“Hey Sammy, yes”'), 'or', h('b', '', '“no”'));
      return [el, say];
    },
    error(c) { const el = h('div', 'ac'); el.append(ic('error', 'var(--bad)'), h('div', 'tx', c.text)); return [el]; },
    steps(c) {
      const items = (c.items || []).slice(0, 4);
      const g = h('div', 'tiles'); g.style.setProperty('--n', items.length);
      for (const it of items) { const [icon, color, big, small] = tile(it); const d = h('div'); d.append(ic(icon, color), h('b', '', big), h('span', '', small)); g.appendChild(d); }
      return [g];
    },
  };
  const clock = (sec) => { const t = Math.max(0, Math.floor(sec)); const hh = Math.floor(t / 3600), mm = Math.floor(t / 60) % 60, ss = String(t % 60).padStart(2, '0'); return hh ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`; };
  /** Puts a media card's data into its elements, in place: a refresh must not replay the entrance or reload the picture.
   *  The position runs on by itself between refreshes while the state is "playing". */
  function paintMedia([el, pg, hint], c) {
    const q = (root, sel, text) => { const e = root.querySelector(sel); if (e.textContent !== text) e.textContent = text; return e; };
    const a = el.querySelector('.art');
    const img = c.thumb && /^https:\/\/i\.ytimg\.com\//.test(c.thumb) ? `url("${c.thumb}")` : '';
    if (a.dataset.img !== img) { a.dataset.img = img; a.style.backgroundImage = img; }
    a.classList.toggle('noimg', !img);
    const state = c.state || 'playing';
    el.dataset.state = state;
    q(el, '.state', state === 'paused' ? 'Paused' : state === 'held' ? 'Paused while we talk' : 'Now playing');
    q(el, '.ti', c.title || '');
    q(el, '.sb', c.sub || '').hidden = !c.sub;
    q(el, '.from', c.source || 'YouTube');
    el.querySelector('.src').dataset.app = c.source || 'YouTube';
    hint.querySelector('b').textContent = state === 'paused' ? '“resume”' : '“pause”';
    clearInterval(pg._tick);
    pg.hidden = !(c.duration > 0);
    if (pg.hidden) return;
    const t0 = performance.now();
    let seen = false;
    const draw = () => {
      const at = Math.min(c.duration, (c.position || 0) + (state === 'playing' ? (performance.now() - t0) / 1000 : 0));
      q(pg, '.at', clock(at)); q(pg, '.of', clock(c.duration));
      pg.querySelector('.bar i').style.width = `${((at / c.duration) * 100).toFixed(2)}%`;
      if (pg.isConnected) seen = true; else if (seen) clearInterval(pg._tick);
    };
    draw();
    if (state === 'playing') pg._tick = setInterval(draw, 250);
  }

  /** One result in a row of several: [icon, colour, the big word or number, what it is]. */
  function tile(it) {
    switch (it.type) {
      case 'level': return [it.what === 'Brightness' ? 'sun' : it.what === 'Battery' ? (it.charging ? 'bolt' : 'battery') : it.muted ? 'mute' : 'volume',
        it.what === 'Battery' ? (it.value != null && it.value <= 20 ? 'var(--bad)' : 'var(--good)') : it.what === 'Brightness' ? 'var(--warn)' : 'var(--accent)',
        it.value != null ? `${it.value}%` : it.muted ? 'Muted' : 'On', it.what + (it.charging ? ' · charging' : '')];
      case 'toggle': return [it.what === 'Bluetooth' ? 'bluetooth' : 'wifi', it.on ? 'var(--good)' : 'var(--fg3)', it.on === true ? 'On' : it.on === false ? 'Off' : '?', it.what];
      case 'media': return ['media', 'var(--good)', 'Playing', it.title];
      case 'ask': return ['ask', 'var(--warn)', 'Your OK?', it.text];
      case 'error': return ['error', 'var(--bad)', 'Failed', it.text];
      case 'quote': return ['check', 'var(--cyan)', it.items?.[0]?.value || '', it.items?.[0]?.label || ''];
      case 'weather': return ['sun', 'var(--warn)', `${it.temp}°`, it.place || 'Weather'];
      case 'answer': return ['check', 'var(--accent)', 'Answer', it.text];
      default: {
        const m = /^(\w+)\s+(.+?)\.?$/.exec(String(it.text || ''));
        return [it.icon || 'check', it.icon === 'close' ? 'var(--fg2)' : 'var(--good)', m ? m[1] : 'Done', m ? m[2] : it.text || ''];
      }
    }
  }


  /** The card as a ready panel for the app's chat; spoken is the reply sentence, shown under the card for answers. */
  /** Live data answers a question the card alone may not ("will it rain tomorrow?"): the spoken answer leads, the data follows.
   *  For a device or media result the card is the answer, so no lead line. */
  //  Shown only when it says something the card does not: "Bitcoin is at $46,932" over a $46,932 card is the same thing twice.
  const digits = (s) => String(s || '').replace(/[^\d.]/g, '');
  function restates(c, said) {
    const plain = said.replace(/,/g, '');
    if (c.type === 'weather') return new RegExp(`\\b${round(c.temp)}(?:\\.\\d)?\\s*(°|degree|deg)`, 'i').test(said);
    const nums = (plain.match(/\d+(?:\.\d+)?/g) || []).map(Number);   // ₹1,341.6 said over a ₹1,342 card is still the same number
    if (c.type === 'quote') return (c.items || []).some((it) => { const v = Number(digits(it.value)); return v > 0 && nums.some((n) => Math.abs(n - v) <= Math.max(1, v * 0.005)); });
    return true;                                         // a list's sentence only summarises the list
  }
  function render(c, spoken = '') {
    const out = R[c.type](c);
    const said = String(spoken || '').trim();
    return (c.type === 'weather' || c.type === 'quote') && said && !restates(c, said) ? [h('p', 'lead', said), ...out] : out;
  }
  /** The card as a ready panel for the app's chat. */
  function chat(c, spoken = '') { const box = h('div', 'sc sc-chat'); box.append(...render(c, spoken)); return box; }
  window.SammyCards = { render, paintMedia, has: (t) => Object.prototype.hasOwnProperty.call(R, t), icon: (name) => svg(ICON[name] || ICON.check), chat };
})();
