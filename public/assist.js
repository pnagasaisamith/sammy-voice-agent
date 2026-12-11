// public/assist.js — the side panel's page. "Explain this" reads the real
// screen (/api/v3/assist/explain); "Do it" runs a real mission that operates
// the screen (/api/v3/mission, streamed), with approvals answered in place.
(() => {
  const $ = (id) => document.getElementById(id);
  const panel = window.sammyPanel || { setMode() {}, focus() {} }; // absent in a plain browser tab
  const body = $('body');
  let busy = false;
  let missionId = null;

  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const scroll = () => { body.scrollTop = body.scrollHeight; };
  const setState = (t) => { $('state').textContent = t || ''; };
  const setBusy = (b) => { busy = b; $('explain').disabled = b; $('doit').disabled = b; };

  // Small, safe Markdown → DOM (text nodes only; no HTML from the model).
  function md(text, host) {
    const inline = (s, parent) => {
      const re = /(\*\*[^*]+\*\*|`[^`]+`)/g; let last = 0; let m;
      while ((m = re.exec(s))) {
        if (m.index > last) parent.appendChild(document.createTextNode(s.slice(last, m.index)));
        const t = m[0];
        parent.appendChild(t.startsWith('**') ? el('b', null, t.slice(2, -2)) : el('code', null, t.slice(1, -1)));
        last = m.index + t.length;
      }
      if (last < s.length) parent.appendChild(document.createTextNode(s.slice(last)));
    };
    let list = null;
    for (const raw of String(text || '').split('\n')) {
      const line = raw.trim();
      const b = line.match(/^(?:[-*•]|\d+[.)])\s+(.*)$/);
      if (b) { if (!list) { list = el('ul'); host.appendChild(list); } const li = el('li'); inline(b[1], li); list.appendChild(li); continue; }
      list = null;
      if (!line) continue;
      const p = el('p'); inline(line.replace(/^#{1,6}\s+/, ''), p); host.appendChild(p);
    }
  }

  function clearIntro() { $('intro')?.remove(); }

  // The panel is for the moment it is needed. After an answer it hides itself
  // unless the user is reading or typing: hovering or focusing the input holds
  // it open; moving away lets it go.
  let hideT = null;
  const holdOpen = () => { clearTimeout(hideT); hideT = null; };
  const hideLater = (ms) => { holdOpen(); hideT = setTimeout(() => { if (!busy && document.activeElement !== $('input')) panel.setMode('hide'); }, ms); };
  $('card').addEventListener('mouseenter', holdOpen);
  $('card').addEventListener('mouseleave', () => { if (!busy) hideLater(20_000); });

  function show(text) {
    clearIntro();
    const a = el('div', 'a'); md(text, a); body.appendChild(a); scroll();
    hideLater(90_000);
  }

  async function explain(question) {
    if (busy) return;
    clearIntro(); setBusy(true); setState('Looking at your screen…');
    if (question) body.appendChild(el('div', 'q', question));
    const wait = el('div', 'thinking', 'Looking at your screen…'); body.appendChild(wait); scroll();
    const t0 = Date.now();
    let r;
    try {
      r = await fetch('/api/v3/assist/explain', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question }) }).then((x) => x.json());
    } catch (e) { r = { ok: false, error: 'I could not reach Sammy — is it running?' }; }
    wait.remove();
    const a = el('div', 'a');
    if (r.ok) md(r.answer, a); else a.appendChild(el('p', 'err', r.error || 'Something went wrong.'));
    body.appendChild(a);
    if (r.ok) body.appendChild(el('div', 'meta', `${r.window ? 'Looking at: ' + r.window + ' · ' : ''}${((Date.now() - t0) / 1000).toFixed(1)}s`));
    setState(''); setBusy(false); scroll();
    hideLater(60_000);
  }

  // Plain-language progress for the tools a screen mission uses.
  const say = (tool, a = {}) => ({
    computer_open_app: `Opening ${a.name || 'the app'}`, computer_focus_window: `Switching to ${a.title || 'the window'}`,
    computer_do: 'Working on your screen', computer_click: `Clicking “${a.element || ''}”`, computer_type: 'Typing',
    computer_press_keys: `Pressing ${a.keys || 'keys'}`, computer_read_window: 'Reading the window', computer_look_at_screen: 'Looking at the screen',
    browser_navigate: 'Opening the page', browser_search: 'Searching', research_topic: 'Researching', finish: 'Wrapping up',
  })[tool] || String(tool || '').replace(/_/g, ' ');

  async function doIt(goal) {
    if (busy || !goal) return;
    clearIntro(); setBusy(true); missionId = null;
    body.appendChild(el('div', 'q', goal));
    const live = el('div', 'live'); body.appendChild(live); scroll();
    const line = (t, cls = '') => { const n = el('div', 'ln ' + cls, t); live.appendChild(n); $('pillText').textContent = t; scroll(); return n; };
    // Shrink out of the way so the panel never covers what Sammy clicks.
    $('card').hidden = true; $('pill').hidden = false; panel.setMode('compact');
    const restore = () => { $('pill').hidden = true; $('card').hidden = false; panel.setMode('full'); };
    let done = null;
    try {
      const res = await fetch('/api/v3/mission', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ goal, stream: true }) });
      const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { done: end, value } = await reader.read(); if (end) break;
        buf += dec.decode(value, { stream: true });
        const parts = buf.split('\n\n'); buf = parts.pop();
        for (const p of parts) {
          const d = p.split('\n').find((l) => l.startsWith('data: ')); if (!d) continue;
          let ev; try { ev = JSON.parse(d.slice(6)); } catch { continue; }
          if (ev.missionId) missionId = ev.missionId;
          if (ev.type === 'step_started' && ev.tool !== 'finish') line(say(ev.tool, ev.args) + '…');
          else if (ev.type === 'step_progress') line(String(ev.line || '').replace(/^\S+\s/, ''));
          else if (ev.type === 'step_finished' && (ev.status === 'failed' || ev.status === 'denied')) line(`${say(ev.tool)} didn't work`, 'bad');
          else if (ev.type === 'confirmation_required' && ev.interactive) { restore(); approval(ev); }
          else if (ev.type === 'confirmation_resolved') { if (ev.approved) { $('card').hidden = true; $('pill').hidden = false; panel.setMode('compact'); } }
          else if (ev.type === 'done') done = ev;
        }
      }
    } catch (e) { line('Lost the connection to Sammy: ' + e.message, 'bad'); }
    restore();
    const a = el('div', 'a');
    if (done) { md(done.report?.summary || (done.succeeded ? 'Done.' : 'I could not finish that.'), a); if (!done.succeeded && done.state !== 'awaiting_confirmation') a.classList.add('err'); }
    body.appendChild(a);
    setState(''); setBusy(false); missionId = null; scroll();
    hideLater(60_000);
  }

  function approval(ev) {
    const box = el('div', 'ask');
    box.append(el('h4', null, 'OK to do this?'), el('p', null, ev.explain || 'This step needs your approval.'));
    const row = el('div', 'row');
    const go = async (approve) => {
      yes.disabled = no.disabled = true;
      const r = await fetch(`/api/v3/mission/${ev.missionId}/decision`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ approve }) }).then((x) => x.json()).catch(() => ({ ok: false }));
      box.replaceChildren(el('p', null, r.ok ? (approve ? '✓ Approved.' : 'Skipped — not done.') : 'Could not pass that on.'));
    };
    const yes = el('button', 'btn solid', 'Yes, do it'); yes.onclick = () => go(true);
    const no = el('button', 'btn', 'No, skip'); no.onclick = () => go(false);
    row.append(yes, no); box.appendChild(row); body.appendChild(box); scroll();
    panel.focus();
  }

  $('explain').onclick = () => { const q = $('input').value.trim(); $('input').value = ''; explain(q); };
  $('doit').onclick = () => { const g = $('input').value.trim(); if (!g) { $('input').focus(); $('input').placeholder = 'Tell me what to do first…'; return; } $('input').value = ''; doIt(g); };
  $('input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('doit').click(); } });
  $('input').addEventListener('focus', () => { holdOpen(); panel.focus(); });
  $('close').onclick = () => panel.setMode('hide');
  $('pillStop').onclick = () => { if (missionId) fetch(`/api/v3/mission/${missionId}/cancel`, { method: 'POST' }).catch(() => {}); };
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !busy) panel.setMode('hide'); });

  // Requests from the hotkey, the dashboard's wake word, or the server.
  window.sammyAssist = (req) => {
    const r = typeof req === 'string' ? { kind: req } : (req || {});
    if (r.kind === 'explain') explain(r.text || '');
    else if (r.kind === 'show' && r.text) show(r.text);
    else if (r.kind === 'do' && r.text) doIt(r.text);
  };
})();
