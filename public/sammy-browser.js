// ─────────────────────────────────────────────────────────────────────────────
// public/sammy-browser.js — THE SAMMY BROWSER PANEL.
//
// A live view of Sammy's own browser (a separate Chromium with its own
// profile), with real browser controls: tabs, address bar, back / forward /
// reload, search-engine choice. The picture is the real page; clicking,
// scrolling and typing on it are delivered to that page.
//
// Everything here goes through three endpoints — /api/v3/browser/state,
// /frame and /action. Nothing is simulated: if the browser is closed the panel
// says so and offers to open it.
// ─────────────────────────────────────────────────────────────────────────────
(() => {
  const el = Panels.el;
  let stop = null; // cleanup for the currently mounted panel

  const post = (body) => fetch('/api/v3/browser/action', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).then((r) => r.json()).catch((e) => ({ ok: false, error: String(e?.message || e) }));

  const svg = (d) => {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor');
    s.setAttribute('stroke-width', '2'); s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path'); p.setAttribute('d', d); s.appendChild(p);
    return s;
  };
  const tool = (d, title, onClick) => {
    const b = el('button', 'sb-tool'); b.title = title; b.setAttribute('aria-label', title);
    b.appendChild(svg(d)); b.onclick = onClick; return b;
  };

  Panels.unmountBrowser = () => { if (stop) { try { stop(); } catch { /* already gone */ } stop = null; } };

  Panels.browser = (host) => {
    Panels.unmountBrowser();
    let alive = true;
    let st = null;            // last /state
    let editing = false;      // user is typing in the address bar
    let frameTimer = null; let stateTimer = null;

    const root = el('div', 'sb');
    const tabs = el('div', 'sb-tabs');
    const bar = el('div', 'sb-bar');
    const stage = el('div', 'sb-stage');
    const foot = el('div', 'sb-foot');
    root.append(tabs, bar, stage, foot);
    host.appendChild(root);

    // ── Toolbar ──
    const back = tool('M15 18l-6-6 6-6', 'Back', () => act({ type: 'back' }));
    const fwd = tool('M9 18l6-6-6-6', 'Forward', () => act({ type: 'forward' }));
    const reload = tool('M21 12a9 9 0 1 1-3-6.7M21 4v5h-5', 'Reload', () => act({ type: st?.loading ? 'stop' : 'reload' }));
    const lock = el('span', 'sb-lock');
    const addr = document.createElement('input');
    addr.className = 'sb-addr'; addr.type = 'text'; addr.spellcheck = false; addr.autocomplete = 'off';
    addr.placeholder = 'Search or enter an address'; addr.setAttribute('aria-label', 'Address');
    addr.onfocus = () => { editing = true; addr.select(); };
    addr.onblur = () => { editing = false; };
    addr.onkeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); const v = addr.value.trim(); addr.blur(); if (v) act({ type: 'go', input: v }); }
      if (e.key === 'Escape') { addr.value = st?.active?.url || ''; addr.blur(); }
    };
    const addrWrap = el('div', 'sb-addrwrap'); addrWrap.append(lock, addr);
    const engine = document.createElement('select');
    engine.className = 'sb-engine'; engine.title = 'Search engine'; engine.setAttribute('aria-label', 'Search engine');
    engine.onchange = async () => { await post({ type: 'engine', engine: engine.value }); refresh(); };
    const show = el('button', 'btn sm', 'Show window'); show.title = 'Bring the real browser window to the front';
    show.onclick = () => post({ type: 'show' });
    bar.append(back, fwd, reload, addrWrap, engine, show);

    // ── Stage: the live page ──
    const img = document.createElement('img');
    img.className = 'sb-frame'; img.alt = 'Live view of the page in Sammy\'s browser'; img.draggable = false;
    const view = el('div', 'sb-view'); view.tabIndex = 0; view.setAttribute('role', 'application');
    view.setAttribute('aria-label', 'Page. Click to interact; type to send keys.');
    view.appendChild(img);
    const empty = el('div', 'sb-empty');
    stage.append(view, empty);

    const scale = () => (st?.viewport && img.clientWidth ? st.viewport.width / img.clientWidth : 1);
    const point = (e) => { const r = img.getBoundingClientRect(); const k = scale(); return { x: Math.round((e.clientX - r.left) * k), y: Math.round((e.clientY - r.top) * k) }; };

    img.addEventListener('click', (e) => { view.focus(); act({ type: 'click', ...point(e) }, 250); });
    img.addEventListener('dblclick', (e) => { act({ type: 'click', double: true, ...point(e) }, 250); });
    let wheelAcc = 0; let wheelT = null; let wheelAt = { x: 100, y: 100 };
    view.addEventListener('wheel', (e) => {
      e.preventDefault(); wheelAcc += e.deltaY; wheelAt = point(e);
      if (wheelT) return;
      wheelT = setTimeout(() => { const dy = wheelAcc; wheelAcc = 0; wheelT = null; act({ type: 'scroll', dy, ...wheelAt }, 120); }, 60);
    }, { passive: false });
    const SPECIAL = new Set(['Enter', 'Backspace', 'Tab', 'Escape', 'Delete', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);
    let typeBuf = ''; let typeT = null;
    const flushText = () => { if (!typeBuf) return; const t = typeBuf; typeBuf = ''; typeT = null; return act({ type: 'text', text: t }, 150); };
    view.addEventListener('keydown', async (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return; // leave app shortcuts alone
      if (SPECIAL.has(e.key)) { e.preventDefault(); await flushText(); act({ type: 'key', key: e.key }, 200); return; }
      if (e.key.length === 1) { e.preventDefault(); typeBuf += e.key; clearTimeout(typeT); typeT = setTimeout(flushText, 120); }
    });
    view.addEventListener('paste', (e) => { const t = e.clipboardData?.getData('text'); if (t) { e.preventDefault(); act({ type: 'text', text: t }, 150); } });

    // ── Actions ──
    async function act(body, frameDelay = 500) {
      const r = await post(body);
      if (!r.ok && r.error && !['nothing_forward'].includes(r.error)) note(r.explain || r.message || r.error);
      setTimeout(() => { if (alive) { pullFrame(true); refresh(); } }, frameDelay);
      return r;
    }
    let noteT = null;
    function note(text) {
      foot.dataset.note = text; drawFoot();
      clearTimeout(noteT); noteT = setTimeout(() => { delete foot.dataset.note; drawFoot(); }, 4500);
    }

    // ── Drawing ──
    function drawTabs() {
      tabs.replaceChildren();
      for (const t of st?.tabs || []) {
        const b = el('div', 'sb-tab' + (t.active ? ' on' : ''));
        b.title = t.url || '';
        const label = el('span', 'sb-tab-t', t.title || 'New tab');
        label.onclick = () => { if (!t.active) act({ type: 'switchTab', id: t.id }); };
        const x = el('button', 'sb-tab-x'); x.appendChild(Panels.ic('x')); x.title = 'Close tab'; x.setAttribute('aria-label', 'Close tab ' + (t.title || ''));
        x.onclick = (e) => { e.stopPropagation(); act({ type: 'closeTab', id: t.id }); };
        b.append(label, x); tabs.appendChild(b);
      }
      if (st?.open) {
        const plus = el('button', 'sb-tab-new'); plus.appendChild(Panels.ic('plus')); plus.title = 'New tab'; plus.setAttribute('aria-label', 'New tab');
        plus.onclick = async () => { await act({ type: 'newTab' }); addr.focus(); };
        tabs.appendChild(plus);
      }
    }
    function drawFoot() {
      foot.replaceChildren();
      if (foot.dataset.note) { foot.appendChild(el('span', 'sb-note', foot.dataset.note)); return; }
      const busy = document.body.classList.contains('busy');
      foot.append(
        el('span', 'sb-dot' + (st?.open ? ' on' : '')),
        el('span', null, st?.open ? 'Sammy\'s own browser — its own profile, separate from yours' : 'Sammy\'s browser is closed'),
        el('span', 'sb-sp'),
        el('span', busy ? 'sb-busy' : null, busy ? 'A mission is using this browser — you can watch, or take over' : (st?.open ? 'Click the page to use it yourself' : '')),
      );
    }
    function draw() {
      const open = Boolean(st?.open);
      back.disabled = !open || !st.canBack; fwd.disabled = !open || !st.canForward; reload.disabled = !open;
      addr.disabled = !open; show.disabled = !open;
      reload.classList.toggle('spin', Boolean(st?.loading));
      lock.replaceChildren(...(open ? [Panels.ic(st.secure ? 'lock' : 'alert')] : []));
      lock.classList.toggle('insecure', open && !st.secure);
      lock.title = open ? (st.secure ? 'Connection is secure (https)' : 'Not a secure (https) page') : '';
      if (!editing) addr.value = open ? (st.active?.url === 'about:blank' ? '' : (st.active?.url || '')) : '';
      if (engine.options.length !== (st?.engines?.length || 0)) {
        engine.replaceChildren(...(st?.engines || []).map((e) => { const o = document.createElement('option'); o.value = e.id; o.textContent = e.label; return o; }));
      }
      if (st?.engine) engine.value = st.engine;
      view.hidden = !open; empty.hidden = open;
      if (!open) {
        const emptyIc = el('div', 'sb-empty-ic'); emptyIc.appendChild(Panels.ic('browser'));
        empty.replaceChildren(
          emptyIc,
          el('div', 'sb-empty-t','Sammy\'s browser is not open'),
          el('div', 'sb-empty-s', st?.anyBrowserFound === false ? 'No Chromium-based browser was found on this computer.' : 'It opens on its own when a mission needs it, or you can open it now.'),
          Panels.btn('Open Sammy\'s browser', async (ev) => { ev.target.disabled = true; ev.target.textContent = 'Opening…'; const r = await post({ type: 'open' }); if (!r.ok) note(r.explain || r.error || 'Could not open it'); refresh(); }, 'btn solid'),
        );
      }
      drawTabs(); drawFoot();
    }

    // ── Polling ──
    async function refresh() {
      if (!alive) return;
      try { st = await Panels.get('/api/v3/browser/state'); } catch (e) { st = { open: false, tabs: [], error: String(e) }; }
      if (alive) draw();
    }
    let pulling = false;
    function pullFrame(force = false) {
      if (!alive || pulling || !st?.open || (document.hidden && !force)) return;
      pulling = true;
      const next = new Image();
      next.onload = () => { img.src = next.src; pulling = false; };
      next.onerror = () => { pulling = false; };
      next.src = '/api/v3/browser/frame?q=55&t=' + Date.now();
    }
    const loop = () => {
      if (!alive) return;
      pullFrame();
      // Faster while a mission is driving the page, slower when idle.
      frameTimer = setTimeout(loop, document.body.classList.contains('busy') ? 450 : 900);
    };
    stateTimer = setInterval(refresh, 1800);
    refresh().then(loop);

    stop = () => { alive = false; clearTimeout(frameTimer); clearInterval(stateTimer); clearTimeout(noteT); };
  };
})();
