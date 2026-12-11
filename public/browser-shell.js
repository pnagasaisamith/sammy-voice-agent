// Sammy Browser toolbar + Sammy panel. Tabs live in the Electron main process
// (window.shell); every request runs a real Sammy mission on the tab you are
// looking at, streamed step by step, with approvals answered here.
(() => {
  const $ = (id) => document.getElementById(id);
  const sh = window.shell;
  if (!sh) { document.body.textContent = 'Open this page inside Sammy Browser.'; return; }
  let state = { tabs: [], active: null, panelOpen: true };
  let editingAddr = false;
  let refocusTab = false;   // keep keyboard focus on the strip across the re-render that selection triggers

  const cur = () => state.tabs.find((t) => t.id === state.active) || null;

  // ── tabs + toolbar ─────────────────────────────────────────────────────
  function render() {
    const host = $('tabs');
    host.replaceChildren(...[...state.tabs].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)).map((t) => {
      const d = document.createElement('div');
      d.className = 'tab' + (t.id === state.active ? ' on' : '') + (t.loading ? ' loading' : '') + (t.pinned ? ' pinned' : '') + (convs.get(t.id)?.needs ? ' needs' : convs.get(t.id)?.busy ? ' working' : '');
      d.setAttribute('role', 'tab'); d.setAttribute('aria-selected', String(t.id === state.active)); d.title = t.title; d.tabIndex = t.id === state.active ? 0 : -1; d.dataset.id = t.id;
      d.setAttribute('aria-label', t.title + (t.audible ? ', playing audio' : '') + (t.loading ? ', loading' : '') + (convs.get(t.id)?.needs ? ', Sammy needs your OK' : convs.get(t.id)?.busy ? ', Sammy is working here' : '')); if (t.loading) d.setAttribute('aria-busy', 'true');
      const s = document.createElement('span'); s.className = 't'; s.textContent = t.title;
      const x = document.createElement('button'); x.className = 'x'; x.innerHTML = '<svg><use href="#i-stop"/></svg>'; x.setAttribute('aria-label', 'Close tab');
      x.tabIndex = -1; x.onclick = (e) => { e.stopPropagation(); sh.close(t.id); };
      d.onclick = () => sh.select(t.id);
      d.oncontextmenu = (e) => { e.preventDefault(); sh.tabMenu(t.id); };
      d.onkeydown = (e) => {
        const ids = state.tabs.map((x) => x.id), i = ids.indexOf(t.id);
        const go = (j) => { e.preventDefault(); refocusTab = true; sh.select(ids[(j + ids.length) % ids.length]); };
        if (e.key === 'ArrowRight') go(i + 1); else if (e.key === 'ArrowLeft') go(i - 1);
        else if (e.key === 'Home') go(0); else if (e.key === 'End') go(ids.length - 1);
        else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); sh.select(t.id); }
        else if (e.key === 'Delete' || (e.ctrlKey && e.key === 'w')) { e.preventDefault(); sh.close(t.id); }
      };
      d.onauxclick = (e) => { if (e.button === 1) sh.close(t.id); };
      if (t.favicon) { const img = document.createElement('img'); img.className = 'fav'; img.alt = ''; img.src = t.favicon; img.onerror = () => img.remove(); d.append(img); }
      d.append(s);
      if (t.audible) { const a = document.createElement('span'); a.innerHTML = '<svg class="snd" role="img" aria-label="Playing audio"><use href="#i-sound"/></svg>'; d.append(a.firstChild); }
      d.append(x);
      return d;
    }));
    const t = cur();
    $('back').disabled = !t?.canBack; $('fwd').disabled = !t?.canForward;
    $('reload').innerHTML = `<svg><use href="#i-${t?.loading ? 'stop' : 'reload'}"/></svg>`;
    const secure = /^https:/.test(t?.url || '') && !editingAddr;
    $('addrIcon').classList.toggle('secure', secure); $('addrIcon').innerHTML = `<use href="#i-${secure ? 'lock' : 'search'}"/>`;
    if (!editingAddr) $('addr').value = t?.url && !/^about:blank|\/newtab\.html$/.test(t.url) ? t.url : '';
    $('where').textContent = t?.title || '';
    $('panel').hidden = !state.panelOpen;
    $('star').setAttribute('aria-pressed', String(!!t?.starred)); $('star').hidden = !/^https?:/.test(t?.url || '') || /\/newtab\.html$/.test(t?.url || '');
    const b = t?.blocked || 0;
    $('shield').classList.toggle('on', b > 0);
    $('shieldN').hidden = !b; $('shieldN').textContent = b > 99 ? '99+' : String(b);
    $('shield').title = b ? `Sammy blocked ${b} ad and tracker request${b === 1 ? '' : 's'} on this page` : 'No ads or trackers blocked on this page yet';
    $('sammyBtn').setAttribute('aria-pressed', String(state.panelOpen));
    document.title = (t?.title ? t.title + ' — ' : '') + 'Sammy Browser';
    if (refocusTab) { refocusTab = false; document.querySelector('.tab[aria-selected="true"]')?.focus(); }
  }
  sh.onTabs((s) => { state = s; prune(); syncUI(); });
  sh.state().then((s) => { state = s; syncUI(); });

  $('newtab').onclick = () => { sh.newTab(); setTimeout(() => $('addr').focus(), 50); };
  $('back').onclick = () => sh.nav('back');
  $('fwd').onclick = () => sh.nav('forward');
  $('reload').onclick = () => sh.nav(cur()?.loading ? 'stop' : 'reload');
  $('home').onclick = () => sh.nav('home');
  $('sammyBtn').onclick = () => sh.panel(!state.panelOpen);
  $('addr').addEventListener('focus', () => { editingAddr = true; $('addr').select(); });
  $('addr').addEventListener('blur', () => { editingAddr = false; render(); });
  $('addrForm').onsubmit = (e) => { e.preventDefault(); const v = $('addr').value.trim(); if (v) sh.go(v); $('addr').blur(); };
  sh.onFocusAddress(() => { $('addr').focus(); });

  // ── suggestions (history + bookmarks, matched locally) and bookmarks ──
  let sugT = null;
  $('addr').addEventListener('input', () => {
    clearTimeout(sugT);
    sugT = setTimeout(async () => {
      const list = await sh.suggest($('addr').value);
      $('sugg').replaceChildren(...list.map((x) => { const o = document.createElement('option'); o.value = x.url; o.label = (x.kind === 'bookmark' ? '★ ' : '') + (x.title || ''); return o; }));
    }, 60);
  });
  const star = async () => { const on = await sh.bookmark(); add('ln', on ? '★ Bookmarked this page.' : 'Removed the bookmark.'); };
  $('star').onclick = star;
  sh.onBookmark(star);

  // ── find in page (Ctrl+F) ──────────────────────────────────────────────
  const openFind = () => { $('addrForm').hidden = true; $('findBox').hidden = false; $('findText').focus(); $('findText').select(); };
  const closeFind = () => { sh.find(''); $('findBox').hidden = true; $('addrForm').hidden = false; $('findCount').textContent = ''; };
  sh.onFindOpen(openFind);
  sh.onFindResult((r) => { $('findCount').textContent = r.of ? `${r.n} of ${r.of}` : 'No matches'; });
  $('findText').addEventListener('input', () => { const v = $('findText').value; if (v) sh.find(v); else { sh.find(''); $('findCount').textContent = ''; } });
  $('findText').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); if ($('findText').value) sh.find($('findText').value, e.shiftKey); }
    else if (e.key === 'Escape') closeFind();
  });
  $('findNext').onclick = () => $('findText').value && sh.find($('findText').value, false);
  $('findPrev').onclick = () => $('findText').value && sh.find($('findText').value, true);
  $('findClose').onclick = closeFind;

  // ── downloads (Ctrl+J) ─────────────────────────────────────────────────
  const fmt = (b) => (b > 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : b > 1e3 ? Math.round(b / 1e3) + ' KB' : b + ' B');
  function renderDl(list) {
    const active = list.filter((d) => d.state === 'progressing').length;
    $('dlN').hidden = !active; $('dlN').textContent = String(active);
    const host = $('dlList');
    if (!list.length) { host.innerHTML = '<p class="empty">Nothing downloaded yet.</p>'; return; }
    host.replaceChildren(...list.map((d) => {
      const el = document.createElement('div'); el.className = 'dlItem' + (/cancel|interrupt/.test(d.state) ? ' bad' : '');
      const pct = d.total ? Math.round((d.received / d.total) * 100) : (d.state === 'completed' ? 100 : 0);
      const nm = document.createElement('div'); nm.className = 'nm'; nm.textContent = d.name; nm.title = d.path;
      const meta = document.createElement('div'); meta.className = 'meta';
      const st = document.createElement('span');
      st.textContent = d.state === 'completed' ? `Done · ${fmt(d.received)}` : d.state === 'progressing' ? `${pct}% · ${fmt(d.received)}${d.total ? ' of ' + fmt(d.total) : ''}` : d.state === 'cancelled' ? 'Cancelled' : 'Failed';
      const sp = document.createElement('span'); sp.className = 'sp';
      meta.append(st, sp);
      const btn = (label, fn) => { const b = document.createElement('button'); b.textContent = label; b.onclick = fn; meta.append(b); };
      if (d.state === 'completed') { btn('Open', () => sh.downloadOpen(d.id, false)); btn('Show in folder', () => sh.downloadOpen(d.id, true)); }
      if (d.state === 'progressing') btn('Cancel', () => sh.downloadCancel(d.id));
      el.append(nm, meta);
      if (d.state === 'progressing') { const bar = document.createElement('div'); bar.className = 'bar'; bar.setAttribute('role', 'progressbar'); bar.setAttribute('aria-label', 'Download progress for ' + d.name); bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', '100'); bar.setAttribute('aria-valuenow', String(pct)); const i = document.createElement('i'); i.style.width = pct + '%'; bar.append(i); el.append(bar); }
      return el;
    }));
  }
  const showDl = async () => { sh.panel(true); $('dl').hidden = false; renderDl(await sh.downloads()); };
  sh.onDownloads((list) => { renderDl(list); if (list.some((d) => d.state === 'progressing')) { $('dl').hidden = false; } });
  sh.onShowDownloads(showDl);
  $('dlBtn').onclick = () => ($('dl').hidden ? showDl() : ($('dl').hidden = true));
  $('dlClose').onclick = () => { $('dl').hidden = true; };

  // ── user settings (Settings page → Appearance) applied live ──
  const mixWhite = (hex, k) => { const n = parseInt(hex.slice(1), 16); const c = [16, 8, 0].map((s) => Math.round(((n >> s) & 255) * (1 - k) + 255 * k)); return '#' + c.map((v) => v.toString(16).padStart(2, '0')).join(''); };
  // Themes from public/sammy-themes.json (picked from 21st.dev): tokens are applied directly, so adding a theme needs no CSS here.
  let jsonThemes = null; const jsonKeys = new Set();
  fetch('/sammy-themes.json').then((x) => x.json()).then((j) => { jsonThemes = j.themes || []; applyJsonTheme(document.documentElement.dataset.theme); }).catch(() => { jsonThemes = []; });
  function applyJsonTheme(id) {
    const r = document.documentElement;
    for (const k of jsonKeys) r.style.removeProperty(k); jsonKeys.clear(); delete r.dataset.action;
    const t = jsonThemes && jsonThemes.find((x) => x.id === id); if (!t) return;
    for (const [k, v] of Object.entries(t.tokens || {})) if (/^--[a-z0-9-]+$/.test(k) && /^[#a-z0-9(),.% -]+$/i.test(String(v))) { r.style.setProperty(k, String(v)); jsonKeys.add(k); }
    if (t.primaryAction === 'red') r.dataset.action = 'red';
  }
  function applySettings(s) {
    if (!s) return; const r = document.documentElement;
    r.dataset.theme = s.theme || 'carbon';
    applyJsonTheme(s.theme); r.dataset.density = s.density || 'comfortable'; r.dataset.motion = s.motion || 'full';
    r.style.setProperty('--fs', String(s.fontScale || 1));
    if (s.accent && /^#[0-9a-f]{6}$/i.test(s.accent)) { r.style.setProperty('--blue-deep', s.accent); r.style.setProperty('--blue', mixWhite(s.accent, 0.3)); r.style.setProperty('--blue-hi', s.theme === 'light' ? s.accent : mixWhite(s.accent, 0.5)); r.style.setProperty('--blue-glow', s.accent + '52');
      const n = parseInt(s.accent.slice(1), 16), lin = [16, 8, 0].map((sh) => { const v = ((n >> sh) & 255) / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }), L = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
      r.style.setProperty('--on-accent', L > 0.3 ? '#1B0C06' : '#FFFFFF'); }   // readable text on whatever accent the user picked
  }
  sh.settings().then(applySettings); sh.onSettings(applySettings);
  // Save-password offer (the browser tells us a login was submitted; the password itself never reaches this page)
  sh.onPwPrompt((p) => {
    const host = p.origin.replace(/^https?:\/\//, ''); const who = p.username ? ' for ' + p.username : '';
    window.sammyHud((p.update ? 'Update password' : 'Save password') + who + ' on ' + host + '?', 'pw', 45000, [
      ['Save', () => { sh.pwDecide(p.id, 'save'); window.sammyHud('Saved. Autofill appears when you click the login field.', 'done', 3500); }, 'go'],
      ['Never', () => { sh.pwDecide(p.id, 'never'); window.sammyHud('I will not offer on ' + host + ' again.', 'done', 3500); }],
      ['Not now', () => { sh.pwDecide(p.id, 'no'); document.getElementById('hud').hidden = true; }],
    ]);
  });
  $('settingsBtn').onclick = () => sh.openPage('settings');
  $('profManage').onclick = () => sh.openPage('profiles');
  $('profGuest').onclick = async () => { await sh.profileSwitch('guest'); renderProfiles(); };

  // ── Teach Sammy (record a task once → reusable routine) ──
  const api = (path, opts = {}) => fetch('/api/v3' + path, { method: opts.body ? 'POST' : (opts.method || 'GET'), headers: { 'Content-Type': 'application/json' }, body: opts.body ? JSON.stringify(opts.body) : undefined }).then((r) => r.json()).catch(() => ({ ok: false, error: 'Could not reach Sammy.' }));
  const tabUrl = () => cur()?.url || null;
  let draft = null, pollT = null, runInfo = null;
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const button = (label, cls, fn) => { const b = el('button', cls, label); b.type = 'button'; b.onclick = fn; return b; };
  async function renderTeach() {
    const body = $('teachBody'); const st = await api('/teach');
    $('recDot').hidden = !st.recording; $('teachBtn').classList.toggle('rec', !!st.recording); $('teachBtn').setAttribute('aria-pressed', String(!!st.recording));
    clearTimeout(pollT); if (st.recording) pollT = setTimeout(renderTeach, 1000);
    const parts = [];
    if (st.recording) {
      const bar = el('div', 'recbar' + (st.paused ? ' paused' : '')); bar.setAttribute('role', 'status');
      bar.append(el('span', 'dotbig'), el('div', null, st.paused ? `Paused — ${st.events} step${st.events === 1 ? '' : 's'} so far` : `Recording — ${st.events} step${st.events === 1 ? '' : 's'} so far. Do the task as you normally would.`));
      const row = el('div', 'row');
      row.append(button(st.paused ? 'Resume' : 'Pause', 'btn ghost', async () => { await api(st.paused ? '/teach/resume' : '/teach/pause', { body: {} }); renderTeach(); }),
        button('Stop and review', 'btn primary', async () => { const r = await api('/teach/stop', { body: {} }); if (!r.ok) { add('a bad', r.error); } else { draft = r.draft; } renderTeach(); }),
        button('Discard', 'btn ghost', async () => { await api('/teach/discard', { body: {} }); renderTeach(); }));
      parts.push(bar, row, el('p', 'empty', 'Passwords, one-time codes and card numbers are never recorded.'));
    } else if (draft) {
      parts.push(el('p', 'keeps', 'Review what I learned. Delete anything you do not want, and turn typed text into a variable so the routine works with different values.'));
      draft.steps.forEach((s, i) => {
        const row = el('div', 'stepRow'); row.append(el('span', 'tx', `${i + 1}. ${s.text}`));
        if ((s.action === 'type' || s.action === 'select') && !s.secret) { const v = el('input', 'var'); v.placeholder = 'variable'; v.value = s.variable || ''; v.setAttribute('aria-label', 'Variable name for step ' + (i + 1)); v.oninput = () => { s.variable = v.value.trim().replace(/\W+/g, '_') || undefined; }; row.append(v); }
        row.append(button('✕', '', () => { draft.steps.splice(i, 1); renderTeach(); })); row.lastChild.setAttribute('aria-label', 'Delete step ' + (i + 1));
        parts.push(row);
      });
      const k = draft.retained; const keeps = el('div', 'keeps'); keeps.innerHTML = '';
      keeps.append(el('b', null, 'I will keep: '), document.createTextNode(k.keeps.join('; ') + '. '), el('b', null, 'I will never keep: '), document.createTextNode(k.neverKeeps.join(', ') + '.' + (k.hiddenFields ? ` (${k.hiddenFields} hidden field${k.hiddenFields === 1 ? '' : 's'} — you will type those yourself each run.)` : '')));
      const name = el('input', 'var'); name.id = 'routineName'; name.placeholder = 'Name this routine (e.g. Download daily report)'; name.setAttribute('aria-label', 'Routine name'); name.style.width = '100%';
      const row = el('div', 'row'); row.append(
        button('Save routine', 'btn primary', async () => { const r = await api('/routines', { body: { name: name.value, steps: draft.steps } }); if (!r.ok) { add('a bad', r.error); return; } add('a', `Saved “${r.routine.name}” with ${r.routine.steps.length} steps${r.routine.variables.length ? ' and variables: ' + r.routine.variables.map((v) => v.name).join(', ') : ''}. Run it from this panel or say “run my ${r.routine.name} routine”.`); draft = null; renderTeach(); }),
        button('Discard', 'btn ghost', () => { draft = null; renderTeach(); }));
      parts.push(keeps, name, row);
    } else {
      parts.push(el('p', 'empty', 'Show Sammy a task once — it records what you do (the meaning of each click, not coordinates) and can repeat it later, even on a schedule.'));
      const rec = button('● Start recording this tab', 'btn primary', async () => { const r = await api('/teach/start', { body: { tabUrl: tabUrl() } }); if (!r.ok) add('a bad', r.error); renderTeach(); });
      rec.disabled = !/^https?:/.test(cur()?.url || ''); if (rec.disabled) rec.title = 'Open the website you want to teach first';
      parts.push(rec);
    }
    // saved routines
    const rr = await api('/routines');
    if (rr.ok && rr.routines.length && !st.recording && !draft) {
      parts.push(el('div', 'dlHead', null)); parts[parts.length - 1].append(el('b', null, 'Your routines'));
      for (const r of rr.routines) {
        const card = el('div', 'dlItem'); card.append(el('div', 'nm', r.name));
        const meta = el('div', 'meta'); meta.append(document.createTextNode(`${r.steps.length} steps${r.lastRun ? ' · last run: ' + r.lastRun.status : ''}`), el('span', 'sp'));
        const inputs = {}; const vars = el('div');
        for (const v of r.variables) { const i = el('input', 'var'); i.placeholder = v.name; i.value = v.name === 'date' ? new Date().toISOString().slice(0, 10) : (v.default || ''); i.setAttribute('aria-label', v.name); i.style.margin = '4px 6px 0 0'; inputs[v.name] = i; vars.append(i); }
        const run = async (startAt = 0) => { const log = card.querySelector('.runlog') || card.appendChild(el('div', 'runlog')); log.replaceChildren(el('div', 'ln live', 'Running…'));
          const out = await api(`/routines/${r.id}/run`, { body: { vars: Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, i.value])), tabUrl: tabUrl(), startAt } });
          log.replaceChildren(...(out.steps || []).map((s) => el('div', 'ln ' + (s.status === 'ok' ? 'ok' : s.status === 'needs-you' ? 'ask' : 'bad'), `${s.status === 'ok' ? '✓' : s.status === 'needs-you' ? '?' : '✕'} ${s.text}${s.note ? ' (' + s.note + ')' : ''}`)));
          if (out.status === 'done') log.append(el('div', 'ln ok', 'Done — every step verified.'));
          else if (out.status === 'needs-you') { log.append(el('div', 'ln ask', out.reason)); (out.candidates || []).forEach((c) => log.append(el('div', 'ln', `could be: ${c.role} “${c.name}”`))); log.append(button('Continue from here', 'btn ghost', () => run(out.resumeFrom))); }
          else log.append(el('div', 'ln bad', out.error || 'Did not finish.')); renderTeachLater(); };
        meta.append(button('Run', '', () => run(0)), button('Delete', '', async () => { if (confirm(`Delete routine "${r.name}"?`)) { await api('/routines/' + r.id, { method: 'DELETE' }); renderTeach(); } }));
        card.append(meta, vars); parts.push(card);
      }
    }
    body.replaceChildren(...parts);
  }
  const renderTeachLater = () => setTimeout(() => { /* keep the run log on screen; list refreshes next open */ }, 0);
  $('teachBtn').onclick = () => { if ($('teach').hidden) { sh.panel(true); $('teach').hidden = false; renderTeach(); } else $('teach').hidden = true; };
  $('teachClose').onclick = () => { $('teach').hidden = true; };
  api('/teach').then((s) => { $('recDot').hidden = !s.recording; $('teachBtn').classList.toggle('rec', !!s.recording); });

  // ── profiles (real separate Chromium sessions) ──
  async function renderProfiles() {
    const { current, list } = await sh.profiles();
    $('profInit').textContent = (list.find((p) => p.id === current)?.name || 'P').slice(0, 1).toUpperCase();
    $('profBtn').title = 'Profile: ' + (list.find((p) => p.id === current)?.name || '');
    $('profList').replaceChildren(...list.map((p) => {
      const el = document.createElement('div'); el.className = 'dlItem';
      const nm = document.createElement('div'); nm.className = 'nm'; nm.textContent = p.name;
      const meta = document.createElement('div'); meta.className = 'meta';
      const isCur = p.id === current;
      const pill = document.createElement('span'); pill.className = 'pill ' + (isCur ? 'cur' : ''); pill.textContent = isCur ? 'In use' : 'Signed-in sites stay saved';
      const sp = document.createElement('span'); sp.className = 'sp'; meta.append(pill, sp);
      const btn = (label, fn) => { const b = document.createElement('button'); b.textContent = label; b.onclick = fn; meta.append(b); };
      if (!isCur) btn('Switch', async () => { $('profMsg').textContent = 'Switching…'; await sh.profileSwitch(p.id); $('profMsg').textContent = ''; renderProfiles(); });
      if (!isCur && p.id !== 'default') btn('Delete', async () => { if (confirm(`Delete profile "${p.name}"? Its logins, history, bookmarks and tabs are removed and cannot be recovered.`)) { await sh.profileDelete(p.id); renderProfiles(); } });
      el.append(nm, meta); return el;
    }));
  }
  $('profBtn').onclick = () => { if ($('profs').hidden) { sh.panel(true); $('profs').hidden = false; renderProfiles(); } else $('profs').hidden = true; };
  $('profClose').onclick = () => { $('profs').hidden = true; };
  $('profForm').onsubmit = async (e) => { e.preventDefault(); const r = await sh.profileCreate($('profName').value); $('profMsg').textContent = r.ok ? `Created "${r.profile.name}". Press Switch to use it.` : r.error; if (r.ok) { $('profName').value = ''; renderProfiles(); } };
  renderProfiles();

  // ── scheduled tasks (backend scheduler: agent/v3/scheduler.js) ──
  const when = (iso) => { if (!iso) return '—'; const d = new Date(iso); return d.toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); };
  const freq = (j) => j.kind === 'once' ? 'Once' : j.kind === 'daily' ? `Every day at ${j.time}` : j.kind === 'weekly' ? `${(j.days || []).join(', ')} at ${j.time}` : `Every ${j.everyMinutes} min`;
  const STATUS = { scheduled: ['Scheduled', 'blue'], done: ['Completed', 'ok'], failed: ['Failed', 'bad'], missed: ['Missed', 'warn'], cancelled: ['Cancelled', ''], 'needs-you': ['Needs you', 'warn'] };
  async function renderSched() {
    const r = await fetch('/api/v3/schedule').then((x) => x.json()).catch(() => null);
    const host = $('schedList');
    if (!r?.ok) { host.textContent = 'Could not reach Sammy.'; return; }
    if (!r.jobs.length) { host.replaceChildren(); return; }
    host.replaceChildren(...r.jobs.map((j) => {
      const el = document.createElement('div'); el.className = 'dlItem';
      const last = j.history?.[0]; const st = (last && j.kind !== 'once' && j.status === 'scheduled') ? STATUS[last.result] || STATUS.scheduled : STATUS[j.status] || STATUS.scheduled;
      const nm = document.createElement('div'); nm.className = 'nm'; nm.textContent = j.goal; nm.title = j.goal;
      const pill = document.createElement('span'); pill.className = 'pill ' + st[1]; pill.textContent = st[0];
      const meta = document.createElement('div'); meta.className = 'meta';
      meta.append(pill, document.createTextNode(`${freq(j)} · next ${when(j.next)}`));
      const sp = document.createElement('span'); sp.className = 'sp'; meta.append(sp);
      const btn = (label, fn) => { const b = document.createElement('button'); b.textContent = label; b.onclick = async () => { await fn(); setTimeout(renderSched, 400); }; meta.append(b); };
      if (j.status !== 'cancelled') btn('Run now', () => fetch(`/api/v3/schedule/${j.id}/run`, { method: 'POST' }));
      if (j.status === 'scheduled') btn('Cancel', () => fetch(`/api/v3/schedule/${j.id}/cancel`, { method: 'POST' }));
      btn('Delete', () => fetch(`/api/v3/schedule/${j.id}`, { method: 'DELETE' }));
      el.append(nm, meta);
      if (last) { const l = document.createElement('div'); l.className = 'meta'; l.textContent = `Last: ${last.result}${last.late ? ' (late)' : ''} — ${(last.summary || '').slice(0, 110)}`; el.append(l); }
      return el;
    }));
  }
  $('schedBtn').onclick = () => { if ($('sched').hidden) { sh.panel(true); $('sched').hidden = false; renderSched(); } else $('sched').hidden = true; };
  $('schedClose').onclick = () => { $('sched').hidden = true; };
  setInterval(() => { if (!$('sched').hidden && !document.hidden) renderSched(); }, 15000);
  $('shield').onclick = async () => {
    const s = await sh.adblock(); sh.panel(true);
    const box = add('a', s.host ? `Ad shield on ${s.host}: ${s.on ? 'ON' : 'OFF (you turned it off for this site)'} · blocked ${s.blocked} request${s.blocked === 1 ? '' : 's'} this page. Ads and banners the network filter cannot stop are hidden on the page; YouTube video ads are skipped.` : 'Open a website to see what the ad shield is doing there.');
    if (s.host) { const row = document.createElement('div'); row.className = 'row'; row.style.marginTop = '8px';
      const b = Object.assign(document.createElement('button'), { className: 'btn ghost', textContent: s.on ? `Turn off for ${s.host}` : `Turn on for ${s.host}`, onclick: async () => { await sh.adblockToggle(); row.replaceWith(Object.assign(document.createElement('div'), { className: 'ln', textContent: 'Done — reloading the page.' })); } });
      const x = Object.assign(document.createElement('button'), { className: 'btn ghost', textContent: 'Extensions…', onclick: async () => { const l = await sh.extensions(); add('a', l.length ? 'Loaded extensions:\n' + l.map((e) => `• ${e.name}${e.version ? ' ' + e.version : ''}${e.error ? ' — failed: ' + e.error : ''}`).join('\n') : 'No extensions loaded. Put an unpacked Chrome extension folder in the extensions folder and restart Sammy Browser. Sammy Browser supports a subset of Chrome extension features.'); sh.extensionsFolder(); } });
      row.append(b, x); box.appendChild(row); }
  };

  // ── Sammy panel: ONE CONVERSATION PER TAB ───────────────────────────────
  // Each tab has its own thread, its own running task and its own approvals. Tasks in different tabs run at the same
  // time (the server pins each to its tab). All of them write to Sammy's shared task memory, so any tab can be asked
  // about work done in another, and main Sammy sees it too.
  const logHost = $('log');
  const helloTpl = logHost.querySelector('.hello'); helloTpl?.remove();
  const convs = new Map();                              // tab id -> { id, el, busy, missionId, needs }
  const conv = (id) => {
    const key = id == null ? 'none' : id; let c = convs.get(key); if (c) return c;
    c = { id: key, el: document.createElement('div'), busy: false, missionId: null, needs: false }; c.el.className = 'conv'; c.el.hidden = true;
    if (helloTpl) { const h = helloTpl.cloneNode(true); h.querySelectorAll('.chip').forEach((b) => { b.onclick = () => run(b.textContent, { askOnly: Boolean(b.dataset.ask) }); }); c.el.append(h); }
    logHost.append(c.el); convs.set(key, c); return c;
  };
  const curConv = () => conv(state.active);
  const add = (cls, text, c = curConv()) => { const n = document.createElement('div'); n.className = cls; n.textContent = text; c.el.appendChild(n); if (c.id === (state.active ?? 'none')) logHost.scrollTop = logHost.scrollHeight; return n; };
  const others = () => [...convs.values()].filter((c) => c.id !== (state.active ?? 'none') && c.busy).length;
  function syncUI() {
    const c = curConv();
    for (const x of convs.values()) x.el.hidden = x !== c;
    $('ask').disabled = $('doit').disabled = c.busy; $('stop').hidden = !c.busy; $('doit').hidden = c.busy;
    document.body.classList.toggle('working', [...convs.values()].some((x) => x.busy));
    const o = others();
    $('status').textContent = (c.needs ? 'Needs your OK' : c.busy ? 'Working on it…' : 'Ready') + (o ? ` · ${o} more task${o === 1 ? '' : 's'} running in other tabs` : '');
    render();
  }
  const setBusy = (b, c = curConv()) => { c.busy = b; if (!b) c.needs = false; syncUI(); };
  // tabs that disappeared take their conversation with them (and stop any task still running there)
  const prune = () => { const live = new Set(state.tabs.map((t) => t.id)); for (const [k, c] of convs) if (k !== 'none' && !live.has(k)) { if (c.missionId) fetch(`/api/v3/mission/${c.missionId}/cancel`, { method: 'POST' }).catch(() => {}); c.el.remove(); convs.delete(k); } };

  const say = (tool, a = {}) => ({
    browser_read_page: 'Reading the page', browser_click: `Clicking ${a.target ? '“' + String(a.target).slice(0, 40) + '”' : ''}`,
    browser_type: 'Typing', browser_navigate: `Opening ${a.url ? String(a.url).replace(/^https?:\/\//, '').slice(0, 40) : 'the page'}`,
    browser_scroll: 'Scrolling', browser_search: 'Searching', browser_open_result: 'Opening a result',
    browser_new_tab: 'Opening a new tab', browser_switch_tab: 'Switching tab', research_topic: 'Researching',
    computer_do: 'Working on the screen', create_document: 'Writing the document',
  })[tool] || String(tool || '').replace(/_/g, ' ');

  async function run(text, { askOnly }) {
    if (!text) return 'Nothing to run.';
    const tab = cur(); const c = curConv();                     // the conversation (and tab) this request belongs to, fixed now
    if (c.busy) return 'This tab is still working on its last task — switch to another tab to start a parallel one.';
    setBusy(true, c); c.missionId = null;
    add('q', text, c);
    c.el.querySelector('.hello')?.remove();
    const live = add('ln live', 'Thinking…', c);
    const nth = tab ? state.tabs.filter((t) => t.url === tab.url).findIndex((t) => t.id === tab.id) : 0;
    const tabTarget = tab ? await sh.targetId(tab.id).catch(() => null) : null;       // Chromium's own id for this tab: exact even if another tab shows the same URL
    const bind = { tabKey: tab ? String(tab.id) : undefined, tabTitle: tab?.title || '', tabUrl: tab?.url || null, tabNth: Math.max(0, nth), tabTarget };
    const goal = askOnly
      ? `About the page I am looking at right now (stay on it, read it, do not navigate away): ${text}`
      : `${text}\n(I am in Sammy Browser; this tab is "${tab?.title || 'a new tab'}" — ${tab?.url || 'blank'}. Work in this tab and this browser.)`;
    // Local lane first: the browser is ours, so open/search/tab/back/reload etc. run right here in milliseconds (browser-intents.js).
    if (!askOnly && window.sammyIntents) {
      const t0 = performance.now(); const li = await window.sammyIntents.run(text, { state }).catch(() => null);
      if (li) { live.remove(); add('a' + (li.ok ? '' : ' bad'), li.message + `  · ${Math.max(1, Math.round(performance.now() - t0))} ms`, c); setBusy(false, c); return li.message; }
    }
    // Instant lane next: everyday commands run directly in ~1s, no planner.
    if (!askOnly) {
      const q = await fetch('/api/v3/quick', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, tabUrl: tab?.url || null }) }).then((x) => x.json()).catch(() => ({ handled: false }));
      if (q.handled) {
        live.remove();
        add('a' + (q.ok || q.ask ? '' : ' bad'), q.message + (q.ms ? `  · ${(q.ms / 1000).toFixed(1)}s` : ''), c);
        setBusy(false, c);
        return q.message;
      }
    }
    let done = null;
    try {
      const res = await fetch('/api/v3/mission', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ goal, ...bind, stream: true }) });
      const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { done: end, value } = await reader.read(); if (end) break;
        buf += dec.decode(value, { stream: true });
        const parts = buf.split('\n\n'); buf = parts.pop();
        for (const p of parts) {
          const d = p.split('\n').find((l) => l.startsWith('data: ')); if (!d) continue;
          let ev; try { ev = JSON.parse(d.slice(6)); } catch { continue; }
          if (ev.missionId) c.missionId = ev.missionId;
          if (ev.type === 'step_started' && ev.tool !== 'finish') live.textContent = say(ev.tool, ev.args) + '…';
          else if (ev.type === 'step_progress') live.textContent = String(ev.line || '').replace(/^\S+\s/, '');
          else if (ev.type === 'step_finished' && (ev.status === 'failed' || ev.status === 'denied')) add('ln bad', `${say(ev.tool)} didn't work`, c);
          else if (ev.type === 'step_finished' && ev.status === 'ok' && ev.tool !== 'finish') add('ln', '✓ ' + say(ev.tool, ev.args), c);
          else if (ev.type === 'confirmation_required' && ev.interactive) approval(ev, c);
          else if (ev.type === 'done') done = ev;
        }
      }
    } catch (e) {
      add('a bad', 'I could not reach Sammy — is it running? (' + e.message + ')', c);
    }
    live.remove();
    const summary = done ? (done.report?.summary || (done.succeeded ? 'Done.' : 'I could not finish that.')) : 'I could not reach Sammy.';
    if (done) add('a' + (done.succeeded || done.state === 'awaiting_confirmation' ? '' : ' bad'), summary, c);
    setBusy(false, c); c.missionId = null;
    // finished in a tab the user is not looking at: say so, with a way back to it
    if (c.id !== (state.active ?? 'none') && state.tabs.some((t) => t.id === c.id)) window.sammyHud?.(`Finished in "${(state.tabs.find((t) => t.id === c.id)?.title || 'another tab').slice(0, 40)}": ${summary.slice(0, 90)}`, done?.succeeded ? 'done' : 'warn', 9000, [['Open tab', () => sh.select(c.id), 'go']]);
    return summary;
  }
  window.sammyRunCommand = (text) => run(text, { askOnly: false });   // used by the voice module (works with the panel closed)
  window.__sammyState = () => state;
  window.__sammyConvs = () => [...convs.values()].map((c) => ({ id: c.id, busy: c.busy, needs: c.needs, lines: c.el.children.length }));

  function approval(ev, c) {
    const here = c.id === (state.active ?? 'none');
    if (here) sh.panel(true);        // a question that needs a yes must be seen, even when the panel was closed
    const box = add('a ask', ev.explain || 'This step needs your approval.', c); c.needs = true; syncUI();
    if (!here) window.sammyHud?.(`A task in "${(state.tabs.find((t) => t.id === c.id)?.title || 'another tab').slice(0, 40)}" needs your OK`, 'warn', 12000, [['Review', () => { sh.select(c.id); sh.panel(true); }, 'go']]);
    const row = document.createElement('div'); row.className = 'row'; row.style.marginTop = '8px';
    const go = async (approve) => {
      yes.disabled = no.disabled = true;
      const r = await fetch(`/api/v3/mission/${ev.missionId}/decision`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ approve }) }).then((x) => x.json()).catch(() => ({ ok: false }));
      c.needs = false; syncUI();
      row.replaceWith(Object.assign(document.createElement('div'), { className: 'ln', textContent: r.ok ? (approve ? '✓ Approved' : 'Skipped — not done') : 'Could not pass that on' }));
    };
    const yes = Object.assign(document.createElement('button'), { className: 'btn primary', textContent: 'Yes, do it', onclick: () => go(true) });
    const no = Object.assign(document.createElement('button'), { className: 'btn ghost', textContent: 'No', onclick: () => go(false) });
    row.append(yes, no); box.appendChild(row);
    if (here) yes.focus();
  }

  // ── Tasks: Sammy's shared memory of everything it has done or is doing (all tabs, main Sammy, schedules) ──
  const TSTAT = { running: ['Working', 'blue'], done: ['Done', 'ok'], failed: ['Failed', 'bad'], needs_you: ['Needs you', 'warn'], cancelled: ['Stopped', ''], interrupted: ['Interrupted', 'warn'] };
  const ago = (ms) => { const m = Math.round((Date.now() - ms) / 60000); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m / 60) + ' h ago' : Math.round(m / 1440) + ' d ago'; };
  async function renderTasks() {
    const r = await fetch('/api/v3/tasks?limit=40').then((x) => x.json()).catch(() => null); const host = $('tasksList');
    if (!r?.ok) { host.textContent = 'Could not reach Sammy.'; return; }
    if (!r.tasks.length) { host.replaceChildren(Object.assign(document.createElement('p'), { className: 'empty', textContent: 'Nothing yet. Every task you give Sammy — in any tab — is remembered here, and any tab can be asked about it.' })); return; }
    host.replaceChildren(...r.tasks.map((t) => {
      const el = document.createElement('div'); el.className = 'dlItem';
      const nm = document.createElement('div'); nm.className = 'nm'; nm.textContent = t.goal; nm.title = t.goal;
      const st = TSTAT[t.status] || ['', '']; const pill = document.createElement('span'); pill.className = 'pill ' + st[1]; pill.textContent = st[0];
      const tabId = t.tabKey != null && state.tabs.find((x) => String(x.id) === t.tabKey);
      const where = t.source === 'browser' ? (tabId ? 'tab “' + tabId.title.slice(0, 28) + '”' : 'a closed tab') : t.source === 'schedule' ? 'scheduled' : 'main Sammy';
      const meta = document.createElement('div'); meta.className = 'meta'; meta.append(pill, document.createTextNode(`${where} · ${ago(t.startedAt)}`));
      if (tabId) { const sp = document.createElement('span'); sp.className = 'sp'; const b = document.createElement('button'); b.textContent = 'Go to tab'; b.onclick = () => sh.select(tabId.id); meta.append(sp, b); }
      el.append(nm, meta);
      if (t.summary) { const l = document.createElement('div'); l.className = 'meta'; l.textContent = t.summary.slice(0, 160); el.append(l); }
      return el;
    }));
  }
  $('tasksBtn').onclick = () => { if ($('tasks').hidden) { sh.panel(true); $('tasks').hidden = false; renderTasks(); } else $('tasks').hidden = true; };
  $('tasksClose').onclick = () => { $('tasks').hidden = true; };
  setInterval(() => { if (!$('tasks').hidden && !document.hidden) renderTasks(); }, 4000);

  const take = () => { const v = $('input').value.trim(); $('input').value = ''; return v; };
  $('ask').onclick = () => run(take(), { askOnly: true });
  $('doit').onclick = () => run(take(), { askOnly: false });
  $('stop').onclick = () => { const c = curConv(); if (c.missionId) fetch(`/api/v3/mission/${c.missionId}/cancel`, { method: 'POST' }).catch(() => {}); };
  $('input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('doit').click(); } });

  // ── voice: hold a short recording, transcribe with Sammy, run it ────────
  let rec = null;
  async function talk() {
    if (rec) { rec.stop(); return; }
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch { add('a bad', 'I could not use the microphone.'); return; }
    const chunks = [];
    rec = new MediaRecorder(stream);
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    const auto = setTimeout(() => rec?.state === 'recording' && rec.stop(), 12_000);
    rec.onstop = async () => {
      clearTimeout(auto); stream.getTracks().forEach((t) => t.stop()); rec = null; $('mic').classList.remove('rec'); $('mic').setAttribute('aria-pressed', 'false'); $('mic').setAttribute('aria-label', 'Talk to Sammy');
      const blob = new Blob(chunks, { type: chunks[0]?.type || 'audio/webm' });
      const b64 = await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(String(fr.result).split(',')[1]); fr.readAsDataURL(blob); });
      const live = add('ln', 'Listening back…');
      const r = await fetch('/api/stt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ audio: b64, mimeType: blob.type }) }).then((x) => x.json()).catch(() => ({}));
      live.remove();
      const text = String(r.text || '').trim();
      if (!text) { add('ln bad', r.error ? 'Voice failed: ' + r.error : "I didn't catch that."); return; }
      const askOnly = /^(what|who|why|how|explain|summari[sz]e|tell me about|is this|does this)\b/i.test(text);
      run(text, { askOnly });
    };
    rec.start(); $('mic').classList.add('rec'); $('mic').setAttribute('aria-pressed', 'true'); $('mic').setAttribute('aria-label', 'Stop listening'); add('ln', 'Listening… (tap the mic again when you are done)');
  }
  $('mic').onclick = talk;
  $('input').addEventListener('input', () => { $('input').style.height = 'auto'; $('input').style.height = Math.min(180, $('input').scrollHeight) + 'px'; });
  sh.onTalk(talk);
  // right-click → Ask Sammy about the selected text / this page
  sh.onAskSammy((text, page) => { const box = $('input'); box.value = page ? 'Summarise this page' : `About this text: “${text}” — `; box.focus(); box.setSelectionRange(box.value.length, box.value.length); if (page) $('ask').click(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && document.activeElement === $('input')) $('input').blur(); });
})();


// ── Resizable Sammy panel: drag the glowing edge (or use ← / →); double-click resets. Width is remembered. ──
(() => {
  const sh = window.shell, panel = document.getElementById('panel'); if (!sh || !panel) return;
  const MIN = 300, MAX = 640, DEF = 380; const clamp = (v) => Math.max(MIN, Math.min(MAX, Math.round(v)));
  let W = DEF; try { W = clamp(Number(localStorage.getItem('sammyPanelW')) || DEF); } catch { /* storage unavailable */ }
  const grip = document.createElement('div'); grip.id = 'panelGrip'; grip.tabIndex = 0; grip.setAttribute('role', 'separator'); grip.setAttribute('aria-orientation', 'vertical'); grip.setAttribute('aria-label', 'Resize Sammy panel (drag, or use left and right arrow keys)'); grip.title = 'Drag to resize · double-click to reset';
  document.body.appendChild(grip);
  const apply = (w, save = true) => { W = clamp(w); document.documentElement.style.setProperty('--pw', W + 'px'); grip.setAttribute('aria-valuenow', String(W)); grip.setAttribute('aria-valuemin', String(MIN)); grip.setAttribute('aria-valuemax', String(MAX)); sh.layout({ panel: W }); if (save) { try { localStorage.setItem('sammyPanelW', String(W)); } catch { /* ok */ } } };
  let raf = 0, want = W;
  grip.addEventListener('pointerdown', (e) => { grip.setPointerCapture(e.pointerId); grip.classList.add('on'); document.body.classList.add('resizing'); });
  grip.addEventListener('pointermove', (e) => { if (!grip.classList.contains('on')) return; want = innerWidth - e.clientX; if (!raf) raf = requestAnimationFrame(() => { raf = 0; apply(want, false); }); });
  const end = () => { if (!grip.classList.contains('on')) return; grip.classList.remove('on'); document.body.classList.remove('resizing'); apply(W); };
  grip.addEventListener('pointerup', end); grip.addEventListener('pointercancel', end);
  grip.addEventListener('dblclick', () => apply(DEF));
  grip.addEventListener('keydown', (e) => { if (e.key === 'ArrowLeft') { e.preventDefault(); apply(W + 24); } else if (e.key === 'ArrowRight') { e.preventDefault(); apply(W - 24); } else if (e.key === 'Home') { e.preventDefault(); apply(DEF); } });
  const sync = () => { grip.hidden = panel.hidden; }; new MutationObserver(sync).observe(panel, { attributes: true, attributeFilter: ['hidden'] }); sync();
  apply(W, false);
})();


// The toolbar streak runs while the active tab is loading (Sammy "working" is already set by the panel).
(() => {
  const sh = window.shell; if (!sh) return;
  const set = (s) => { const t = s && s.tabs && s.tabs.find((x) => x.id === s.active); document.body.classList.toggle('loading', !!(t && t.loading)); };
  sh.state().then(set).catch(() => {}); sh.onTabs(set);
})();
