// Brief panel (Phase 32): today's brief from /api/brief + the switches from /api/brief/settings. Real data only; a section whose source is off says so.
(() => {
  if (typeof Panels === 'undefined') return;
  const { el, panel, row, tag, btn, get, errBox } = Panels;
  const post = (url, body) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }).then((r) => r.json());

  function toggle(label, sub, on, onChange) {
    const cb = el('input'); cb.type = 'checkbox'; cb.checked = !!on; cb.setAttribute('aria-label', label);
    cb.onchange = () => onChange(cb.checked);
    return row(label, sub, [cb]);
  }

  async function brief(host) {
    host.textContent = '';
    let b, s;
    try { [b, s] = await Promise.all([get('/api/brief'), get('/api/brief/settings')]); } catch (e) { host.appendChild(errBox(e)); return; }
    const c = s.config;

    const top = panel('Your brief', new Date(b.generatedAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }));
    top.appendChild(el('div', 'brief-summary', b.summary));
    const act = el('div'); act.style.marginTop = '10px';
    act.append(btn('Refresh', () => brief(host)), ' ');
    const nb = btn('Send me a nudge now (test)', async () => {
      nb.disabled = true;
      const r = await post('/api/brief/nudge', { force: true }).catch((e) => ({ reason: String(e) }));
      nb.textContent = r.sent ? 'Nudge queued for the dashboard' : (r.reason || 'Nothing worth a nudge right now');
    });
    act.appendChild(nb); top.appendChild(act);
    host.appendChild(top);

    for (const sec of b.sections) {
      const p = panel(sec.title, sec.off ? 'source is off' : undefined);
      if (!sec.items.length) p.appendChild(el('div', 'empty', sec.empty));
      for (const it of sec.items) p.appendChild(row(it));
      if (sec.hint) p.appendChild(el('div', 'empty', sec.hint));
      if (sec.note) p.appendChild(el('div', 'empty', sec.note));
      host.appendChild(p);
    }

    const set = panel('Brief and nudges', 'both off until you switch them on');
    const save = (patch) => post('/api/brief/settings', patch).then(() => brief(host));
    set.appendChild(toggle('Morning brief', `Sammy builds it at ${c.time} and tells you it is ready`, c.enabled, (v) => save({ enabled: v })));
    const t = el('input'); t.type = 'time'; t.value = c.time; t.setAttribute('aria-label', 'Brief time'); t.onchange = () => save({ time: t.value });
    set.appendChild(row('Brief time', 'when the morning brief is prepared', [t]));
    const g = el('input'); g.type = 'number'; g.min = 10; g.max = 1440; g.value = c.screenGoalMin; g.style.width = '80px'; g.setAttribute('aria-label', 'Screen-time goal in minutes'); g.onchange = () => save({ screenGoalMin: Number(g.value) });
    set.appendChild(row('Daily screen-time goal (minutes)', 'used to compare yesterday and to decide a nudge', [g]));
    set.appendChild(toggle('Gentle nudges', `At most ${c.nudges.maxPerDay} a day, never ${c.nudges.quietFrom}–${c.nudges.quietTo}`, c.nudges.enabled, (v) => save({ nudges: { enabled: v } })));
    for (const [k, why] of Object.entries(s.kinds)) set.appendChild(toggle(`Nudge about ${why}`, 'untick to mute just this kind', !c.nudges.muted.includes(k), (v) => save({ nudges: { muted: Object.keys(s.kinds).filter((x) => (x === k ? !v : c.nudges.muted.includes(x))) } })));
    host.appendChild(set);
  }

  Panels.brief = brief;
})();
