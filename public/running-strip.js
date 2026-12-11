// public/running-strip.js — Phase 21 "Running" strip: every task's goal, state (running / waiting), current plan item, and a Stop button.
// Reads GET /api/v3/queue; Stop uses the existing POST /api/v3/mission/:id/cancel. Hidden when nothing is running.
(function () {
  if (window.__runningStrip) return; window.__runningStrip = true;
  const bar = document.createElement('div');
  bar.id = 'running-strip'; bar.hidden = true; bar.setAttribute('role', 'status'); bar.setAttribute('aria-live', 'polite');
  bar.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:9000;max-width:min(520px,calc(100vw - 24px));display:flex;flex-direction:column;gap:6px;font:13px system-ui,sans-serif';
  document.body.appendChild(bar);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let last = '';
  function render(list, slots) {
    const sig = JSON.stringify(list);
    if (sig === last) return; last = sig;
    bar.hidden = !list.length;
    bar.innerHTML = list.map((t) => {
      const wait = t.state === 'waiting' || t.state === 'paused', need = t.state === 'paused';
      return '<div style="display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:10px;background:rgba(20,20,28,.92);color:#eee;border:1px solid rgba(255,255,255,.12)">'
        + '<span style="flex:0 0 auto;font-weight:600;color:' + (wait ? '#e0b34a' : '#6fd08c') + '">' + (need ? 'Needs you' : wait ? 'Waiting' : 'Running') + '</span>'
        + '<span style="flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + esc(t.goal) + '">' + esc(t.goal || 'Task')
        + (t.item ? ' <span style="opacity:.65">· ' + esc(t.item) + '</span>' : '') + '</span>'
        + (t.missionId ? '<button data-stop="' + esc(t.missionId) + '" style="flex:0 0 auto;cursor:pointer;border:0;border-radius:8px;padding:4px 10px;background:#c0392b;color:#fff">Stop</button>' : '')
        + '</div>';
    }).join('');
  }
  bar.addEventListener('click', async (e) => {
    const id = e.target && e.target.getAttribute && e.target.getAttribute('data-stop');
    if (!id) return; e.target.disabled = true; e.target.textContent = 'Stopping…';
    try { await fetch('/api/v3/mission/' + encodeURIComponent(id) + '/cancel', { method: 'POST', credentials: 'same-origin' }); } catch (_) { /* the next poll shows the truth */ }
  });
  // Phase 22: a task that needs you, or finishes, while you are elsewhere gets a desktop notification (only if the user already allowed
  // notifications for this page; Sammy never asks on its own) plus a title marker. Compares each poll with the last.
  const seen = new Map();   // entry id -> { state, goal }
  function notify(title, body) {
    try { if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && document.hidden) new Notification(title, { body, tag: 'sammy-' + title }); } catch (_) { /* optional */ }
  }
  function notifyChanges(run) {
    const now = new Map(run.map((t) => [t.id, t]));
    for (const t of run) { const was = seen.get(t.id); if (t.state === 'paused' && (!was || was.state !== 'paused')) notify('Sammy needs you', t.goal || 'A task is waiting for you'); }
    for (const [id, was] of seen) if (!now.has(id)) notify('Sammy finished', was.goal || 'A task finished');
    seen.clear(); for (const t of run) seen.set(t.id, { state: t.state, goal: t.goal });
  }  async function poll() {
    try { const r = await fetch('/api/v3/queue', { credentials: 'same-origin' }); if (r.ok) { const j = await r.json(); const run = Array.isArray(j.running) ? j.running : []; notifyChanges(run); render(run, j.slots); } } catch (_) { /* server restarting */ }
  }
  setInterval(() => { if (!document.hidden) poll(); }, 2500); poll();
})();
