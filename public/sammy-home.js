// Home — the Sammy command centre. Real data only: nothing on this screen is invented to fill space.
//   greeting  <- the machine's clock + the name from /api/briefing
//   command   -> Panels.runGoal(text)  (opens Ask Sammy and runs it)
//   sections  <- /api/v3/tasks, /api/missions, /api/v3/schedule + /api/alarms, /api/v3/routines
// A section with no real data shows a short empty state, or is left out. Sections can be hidden and reordered (kept on this device).
(() => {
  const P = typeof Panels !== 'undefined' ? Panels : null; if (!P) return;      // Panels is a top-level const (not a window property)
  const { el, ago } = P;
  const ORDER_KEY = 'sammyHomeOrder', HIDE_KEY = 'sammyHomeHidden';
  const SECTIONS = [
    { id: 'working', title: 'Working now' },
    { id: 'upcoming', title: 'Upcoming' },
    { id: 'recent', title: 'Recent missions' },
    { id: 'workflows', title: 'Saved workflows' },
    { id: 'today', title: 'Today' },
  ];
  const load = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } };
  const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } };
  const cap = (s) => String(s || '').toLowerCase().replace(/(^|\s)\S/g, (m) => m.toUpperCase());
  const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const timeOf = (x) => { const t = typeof x === 'number' ? x : Date.parse(x); return Number.isFinite(t) ? t : 0; };
  const when = (t) => new Date(t).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const go = (id) => { location.hash = id; };

  // What will Sammy do with this? A plain guess shown while typing, never a mode the user has to pick.
  function intentOf(text) {
    const t = text.trim().toLowerCase();
    if (!t) return null;
    if (/^https?:\/\/\S+$/.test(t)) return { icon: 'browser', label: 'Open the link' };
    if (/\b(remind me|every (day|week|weekday|morning|evening|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|tomorrow at|at \d{1,2}(:\d\d)?\s?(am|pm)|schedule|alarm|wake me)\b/.test(t)) return { icon: 'schedule', label: 'Schedule it' };
    if (/^(research|compare|find|look up|search|investigate)\b|\bbest\b.*\b(under|for|vs)\b/.test(t)) return { icon: 'insights', label: 'Research and report back' };
    if (/\b(write|draft|create|make|generate)\b.*\b(document|doc|report|essay|letter|summary|presentation|ppt|slides|spreadsheet|pdf|notes?)\b/.test(t)) return { icon: 'files', label: 'Create a document' };
    if (/\b(like|heart|save|bookmark|share|comment|follow|subscribe|next reel|swipe)\b/.test(t)) return { icon: 'browser', label: 'Do it on the page' };
    if (/\b(play|pause|mute|unmute|volume|louder|quieter|speed|fullscreen|next video|previous)\b/.test(t)) return { icon: 'control', label: 'Control media' };
    if (/^(open|launch|start|close|click|type|scroll|go to|take a screenshot|lock)\b/.test(t)) return { icon: 'control', label: 'Do it on your computer' };
    if (/\b(remember|recall|what do you know|my name|about me)\b/.test(t)) return { icon: 'notes', label: 'Check memory' };
    if (/^(what|why|how|who|when|where|is|are|can|could|do|does|explain)\b|\?$/.test(t)) return { icon: 'chat', label: 'Answer' };
    return { icon: 'history', label: 'Run as a mission' };
  }

  const QUICK = [
    { icon: 'insights', label: 'Research something', fill: 'Research ' },
    { icon: 'files', label: 'Create a document', fill: 'Write a document about ' },
    { icon: 'browser', label: 'Browse the web', fill: 'Go to ' },
    { icon: 'control', label: 'Control my computer', fill: 'Open ' },
    { icon: 'files', label: 'Organise files', fill: 'Organise the files in ' },
    { icon: 'modes', label: 'Run a workflow', go: 'modes' },
    { icon: 'schedule', label: 'Schedule something', go: 'schedule' },
    { icon: 'notes', label: 'What do you remember?', fill: 'What do you remember about ' },
  ];

  function iconBtn(name) { return P.ic ? P.ic(name) : el('span'); }

  function header(b) {
    const h = new Date().getHours();
    const part = h < 5 ? 'Still up' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : h < 21 ? 'Good evening' : 'Hey';
    const name = cap(b?.name);
    const subs = [
      'What would you like to work on?',
      'Tell me what you need.',
      'Ready when you are.',
      'What can I do for you?',
    ];
    const sub = subs[Math.floor(Math.random() * subs.length)];
    const wrap = el('header', 'home-head');
    wrap.append(el('h1', 'home-title', name ? `${part}, ${name}.` : `${part}.`), el('p', 'home-sub', sub));
    return wrap;
  }

  function command() {
    const box = el('section', 'home-cmd');
    const ta = el('textarea'); ta.rows = 1; ta.placeholder = 'Tell Sammy what you need done…'; ta.setAttribute('aria-label', 'Tell Sammy what you need done');
    const foot = el('div', 'home-cmd-foot');
    const hint = el('span', 'home-intent'); hint.setAttribute('aria-live', 'polite');
    const keys = el('span', 'home-keys'); keys.innerHTML = '<kbd>Enter</kbd> to run · <kbd>Shift</kbd>+<kbd>Enter</kbd> new line';
    const run = el('button', 'btn primary home-run', 'Run'); run.type = 'button'; run.disabled = true;
    const grow = () => { ta.style.height = 'auto'; ta.style.height = Math.min(180, ta.scrollHeight) + 'px'; };
    const refresh = () => {
      const t = ta.value.trim(); run.disabled = !t; grow();
      const i = intentOf(ta.value); hint.replaceChildren(); if (i) { hint.append(iconBtn(i.icon), document.createTextNode(i.label)); hint.classList.add('on'); } else hint.classList.remove('on');
    };
    const submit = () => { const t = ta.value.trim(); if (!t) return; P.runGoal(t); };
    ta.addEventListener('input', refresh);
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); } });
    run.onclick = submit;
    foot.append(hint, keys, run); box.append(ta, foot);
    box.fill = (text) => { ta.value = text; ta.focus(); ta.setSelectionRange(text.length, text.length); refresh(); };
    return box;
  }

  function quick(box) {
    const row = el('div', 'home-quick'); row.setAttribute('role', 'group'); row.setAttribute('aria-label', 'Quick actions');
    for (const q of QUICK) {
      const b = el('button', 'qa'); b.type = 'button'; b.append(iconBtn(q.icon), el('span', null, q.label));
      b.onclick = () => (q.go ? go(q.go) : box.fill(q.fill));
      row.appendChild(b);
    }
    return row;
  }

  const item = (title, meta, tag, onclick) => {
    const r = el(onclick ? 'button' : 'div', 'hrow'); if (onclick) { r.type = 'button'; r.onclick = onclick; }
    const t = el('div', 'hrow-main'); t.append(el('div', 'hrow-t', clip(title, 110)), el('div', 'hrow-m', meta));
    r.appendChild(t); if (tag) r.appendChild(tag); return r;
  };
  const pill = (label, tone) => el('span', 'pill ' + (tone || ''), label);
  const empty = (text, action) => { const d = el('div', 'hempty'); d.appendChild(el('p', null, text)); if (action) { const b = el('button', 'btn ghost sm', action.label); b.type = 'button'; b.onclick = action.run; d.appendChild(b); } return d; };

  // ── Working now (Phases 20/22): live queue + task history, reconciled so a finished task never lingers ──
  const W = () => globalThis.SammyWork;
  async function fetchWork() {
    const [q, t] = await Promise.all([P.get('/api/v3/queue').catch(() => null), P.get('/api/v3/tasks?limit=30').catch(() => null)]);
    if (!q && !t) return [];
    return W().workingRows(q?.running || [], t?.tasks || []);
  }
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }).then((r) => r.json()).catch(() => ({ ok: false }));
  function workBox(rows) {
    const box = el('div', 'hlist');
    for (const r of rows.slice(0, 6)) {
      const where = r.source === 'browser' ? `in tab “${clip(r.tabTitle, 28)}”` : r.source === 'schedule' ? 'scheduled' : 'in Sammy';
      const meta = r.state === 'needs_you' ? `${where} · waiting for you${r.item ? ' · ' + r.item : ''}` : `${where} · started ${ago(timeOf(r.startedAt))}${r.item ? ' · ' + r.item : ''}`;
      const row = item(r.goal.split('\n')[0], meta, pill(r.state === 'needs_you' ? 'Needs your OK' : r.state === 'waiting' ? 'Waiting' : 'Working', r.state === 'needs_you' ? 'warn' : r.state === 'waiting' ? '' : 'blue'));
      row.dataset.state = r.state; if (r.state === 'needs_you') row.classList.add('needs');
      const b = el('div', 'hbtns');
      if (r.state === 'needs_you' && r.live && r.missionId) {
        const go = el('button', 'btn solid sm', 'Continue'); go.type = 'button';
        go.onclick = async () => { go.disabled = true; const o = await post(`/api/v3/mission/${encodeURIComponent(r.missionId)}/continue`); if (!o.ok || !o.resumed) { go.disabled = false; go.title = o.error || 'Could not continue'; } else go.textContent = 'Continuing…'; refreshWork(); };
        b.appendChild(go);
      }
      if (r.tabUrl && r.live) { const sh = el('button', 'btn ghost sm', 'Show me'); sh.type = 'button'; sh.onclick = () => post('/api/v3/focus-tab', { tabUrl: r.tabUrl }); b.appendChild(sh); }
      if (r.live && r.missionId) { const st = el('button', 'btn ghost sm', 'Stop'); st.type = 'button'; st.onclick = async () => { st.disabled = true; st.textContent = 'Stopping…'; await post(`/api/v3/mission/${encodeURIComponent(r.missionId)}/cancel`); refreshWork(); }; b.appendChild(st); }
      row.appendChild(b); box.appendChild(row);
    }
    return box;
  }
  // Re-render only the "Working now" slot (no flicker elsewhere); hide the whole section when nothing is live.
  let workSlot = null, workSig = '';
  async function refreshWork() {
    if (!workSlot || !workSlot.isConnected) return;
    const rows = await fetchWork(); const sec = workSlot.closest('.hsec');
    const sig = JSON.stringify(rows.map((r) => [r.key, r.state, r.item]));
    if (sig === workSig) return; workSig = sig;
    workSlot.replaceChildren(); if (rows.length) workSlot.appendChild(workBox(rows));
    if (sec) sec.hidden = !rows.length;
  }

  const BUILD = {
    async working() { const rows = await fetchWork(); return rows.length ? workBox(rows) : null; },
    async upcoming() {
      const [s, a] = await Promise.all([P.get('/api/v3/schedule').catch(() => null), P.get('/api/alarms').catch(() => null)]);
      const rows = [];
      for (const j of s?.jobs || []) if (j.status === 'scheduled' && j.next) rows.push({ t: timeOf(j.next), title: j.goal, meta: `Scheduled · ${when(timeOf(j.next))}` });
      for (const x of a?.alarms || []) { const t = timeOf(x.at || x.time || x.due); if (t && t > Date.now() - 60000 && !x.dismissed) rows.push({ t, title: x.label || x.text || x.title || 'Reminder', meta: `Reminder · ${when(t)}` }); }
      rows.sort((x, y) => x.t - y.t);
      const box = el('div', 'hlist');
      if (!rows.length) { box.appendChild(empty('Nothing is scheduled. Tell Sammy “every weekday at 8, open my college portal” and it will run on time.', { label: 'Open Scheduler', run: () => go('schedule') })); return box; }
      for (const r of rows.slice(0, 5)) box.appendChild(item(r.title, r.meta, null, () => go('schedule')));
      return box;
    },
    async recent() {
      const m = await P.get('/api/missions').catch(() => null);
      // "Recent" means this week: older ones (and approvals nobody gave) stay on the Missions page.
      const age = (x) => Date.now() - timeOf(x.updatedAt || x.createdAt);
      const stale = (x) => age(x) > 7 * 86400000 || (String(x.status || '').toUpperCase() === 'WAITING_FOR_USER' && age(x) > 30 * 60 * 1000);
      const list = (m?.missions || []).filter((x) => !stale(x)).slice(-6).reverse();
      const box = el('div', 'hlist');
      if (!list.length) { box.appendChild(empty('No missions this week. Older ones are on the Missions page.')); return box; }
      // Real mission records carry `status` (EXECUTING, WAITING_FOR_USER, COMPLETED, FAILED…) and `createdAt` / `updatedAt`.
      const state = (x) => {
        const s = String(x.status || '').toUpperCase(), idle = Date.now() - timeOf(x.updatedAt || x.createdAt) > 30 * 60 * 1000;
        if (/^(COMPLETED|DONE|SUCCEEDED|SUCCESS|VERIFIED)$/.test(s)) return ['Completed', 'ok'];
        if (/FAIL|ERROR|CANCEL|ABORT/.test(s)) return [/CANCEL|ABORT/.test(s) ? 'Stopped' : 'Did not finish', 'bad'];
        if (s === 'WAITING_FOR_USER') return idle ? ['Never approved', 'warn'] : ['Needs your OK', 'warn'];
        if (/EXECUT|PLANN|RUNNING|UNDERSTAND|VERIF/.test(s)) return idle ? ['Stopped before finishing', 'bad'] : ['In progress', 'blue'];
        return [s ? s.toLowerCase().replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) : 'Ended', ''];
      };
      for (const x of list.slice(0, 5)) {
        const [label, tone] = state(x);
        box.appendChild(item(x.goal || x.objective || 'Mission', x.createdAt ? `Started ${ago(timeOf(x.createdAt))}` : '', pill(label, tone), () => go('history')));
      }
      return box;
    },
    async workflows() {
      const r = await P.get('/api/v3/routines').catch(() => null);
      const box = el('div', 'hlist');
      const rs = r?.routines || [];
      if (!rs.length) { box.appendChild(empty('You have not taught Sammy a routine yet. In Sammy Browser, press Teach, do the task once, and Sammy can repeat it.')); return box; }
      for (const x of rs.slice(0, 5)) box.appendChild(item(x.name || 'Routine', `${(x.steps || []).length} steps`, null, () => go('modes')));
      return box;
    },
    async today() {
      const b = await P.get('/api/briefing').catch(() => null); const w = b?.weather;
      const box = el('div', 'hlist');
      if (!w) { box.appendChild(empty('Weather is not available right now.')); return box; }
      box.appendChild(item(`${Math.round(w.temp)}° and ${String(w.desc || '').toLowerCase()} in ${b.city || 'your city'}`, `High ${Math.round(w.high)}° · Low ${Math.round(w.low)}° · ${w.rainChancePct ?? 0}% chance of rain`));
      return box;
    },
  };

  async function home(host) {
    const root = el('div', 'home'); host.appendChild(root);            // render at once; the name arrives when the briefing does
    const head = header(null); root.appendChild(head);
    P.get('/api/briefing').then((b) => { if (b?.name) head.replaceWith(header(b)); }).catch(() => {});
    const cmd = command(); root.append(cmd, quick(cmd));

    let order = load(ORDER_KEY, SECTIONS.map((s) => s.id)); order = [...order.filter((id) => SECTIONS.some((s) => s.id === id)), ...SECTIONS.map((s) => s.id).filter((id) => !order.includes(id))];
    let hidden = new Set(load(HIDE_KEY, ['today']));
    let editing = false;
    const body = el('div', 'home-sections'); root.appendChild(body);
    const tools = el('div', 'home-tools'); const custom = el('button', 'btn ghost sm', 'Customise'); custom.type = 'button'; custom.setAttribute('aria-pressed', 'false'); tools.appendChild(custom); root.insertBefore(tools, body);

    async function draw() {
      body.replaceChildren();
      for (const id of order) {
        const def = SECTIONS.find((s) => s.id === id); const isHidden = hidden.has(id);
        if (isHidden && !editing) continue;
        const sec = el('section', 'hsec' + (isHidden ? ' off' : '')); sec.dataset.id = id;
        const head = el('div', 'hsec-h'); head.appendChild(el('h2', null, def.title));
        if (editing) {
          const ctl = el('div', 'hsec-ctl');
          const up = el('button', 'iconbtn sm', '↑'); up.type = 'button'; up.setAttribute('aria-label', `Move ${def.title} up`); up.disabled = order.indexOf(id) === 0;
          const dn = el('button', 'iconbtn sm', '↓'); dn.type = 'button'; dn.setAttribute('aria-label', `Move ${def.title} down`); dn.disabled = order.indexOf(id) === order.length - 1;
          const sh = el('button', 'btn ghost sm', isHidden ? 'Show' : 'Hide'); sh.type = 'button';
          up.onclick = () => { const i = order.indexOf(id); [order[i - 1], order[i]] = [order[i], order[i - 1]]; save(ORDER_KEY, order); draw(); };
          dn.onclick = () => { const i = order.indexOf(id); [order[i + 1], order[i]] = [order[i], order[i + 1]]; save(ORDER_KEY, order); draw(); };
          sh.onclick = () => { isHidden ? hidden.delete(id) : hidden.add(id); save(HIDE_KEY, [...hidden]); draw(); };
          ctl.append(up, dn, sh); head.appendChild(ctl);
        }
        sec.appendChild(head);
        if (!isHidden) {
          const slot = el('div', 'hsec-b'); sec.appendChild(slot);
          if (id === 'working') { workSlot = slot; workSig = ''; sec.hidden = true; }
          BUILD[id]().then((node) => { if (id === 'working') { if (node) { slot.appendChild(node); sec.hidden = false; } return; } if (node) slot.appendChild(node); else sec.remove(); }).catch(() => { slot.appendChild(empty('Could not load this section.')); });
        }
        body.appendChild(sec);
      }
    }
    custom.onclick = () => { editing = !editing; custom.textContent = editing ? 'Done' : 'Customise'; custom.setAttribute('aria-pressed', String(editing)); draw(); };
    draw();
    const wt = setInterval(() => { if (!root.isConnected) { clearInterval(wt); return; } if (!document.hidden) refreshWork(); }, 2500);
    // focus once the loading skeleton has gone (it takes focus with it), so you can start typing straight away
    const focusCmd = () => { const t = root.querySelector('.home-cmd textarea'); if (t && root.isConnected && !document.activeElement?.closest?.('input,textarea,select')) t.focus({ preventScroll: true }); };
    requestAnimationFrame(focusCmd); setTimeout(focusCmd, 250); setTimeout(focusCmd, 900);
  }

  P.home = home;
})();
