// Mission Console behaviour.
// EXTERNAL, not inline: Sammy serves a strict CSP (script-src 'self'), so an
// inline <script> is blocked outright — the page rendered but nothing ran.
// Keeping this in its own file is the fix AND the right shape.

const $ = (id) => document.getElementById(id);
let missionId = null, es = null, t0 = 0;

const EXAMPLES = [
  'Search for the NPTEL course on multi-agent systems and open it.',
  'Find the best NPTEL course for learning AI agents and open the best one.',
  'Remember that my preferred code editor is Zed.',
  'Search NPTEL AI courses, open the first result, then open the second one instead.',
];
EXAMPLES.forEach((t) => {
  const b = document.createElement('button');
  b.textContent = t.length > 52 ? t.slice(0, 52) + '…' : t;
  b.title = t;
  b.onclick = () => { $('goal').value = t; };
  $('examples').appendChild(b);
});

async function refreshStatus() {
  try {
    const r = await fetch('/api/v3/status');
    const j = await r.json();
    setPill('p-browser', j.browser?.open, j.browser?.open ? 'browser open' : 'browser closed');
    setPill('p-model', j.models?.structuredAvailable, j.models?.structuredAvailable ? 'model ready' : 'no model');
    setPill('p-headroom', j.headroom?.available,
      j.headroom?.available ? ('headroom ' + (j.headroom.stats?.reductionPct ?? 0) + '% saved') : 'headroom off');
  } catch { setPill('p-model', false, 'server unreachable'); }
}
function setPill(id, on, text) {
  const el = $(id); el.textContent = text;
  el.className = 'pill ' + (on ? 'on' : 'off');
}
refreshStatus(); setInterval(refreshStatus, 5000);

const STATE_TEXT = {
  understanding: 'Understanding your request', planning: 'Planning',
  acting: 'Acting', observing: 'Observing the result', verifying: 'Verifying it worked',
  recovering: 'Recovering from a failure', awaiting_confirmation: 'Waiting for your confirmation',
  completed: 'Completed', failed: 'Failed', cancelled: 'Stopped',
};

function badgeFor(status, verification) {
  if (status === 'failed') return ['b-bad', 'FAILED'];
  if (status === 'denied') return ['b-bad', 'REFUSED'];
  if (status === 'awaiting_confirmation') return ['b-warn', 'NEEDS YES'];
  if (verification === 'verified') return ['b-ok', 'VERIFIED'];
  if (verification === 'unverified') return ['b-warn', 'UNVERIFIED'];
  return ['b-unk', 'UNKNOWN'];
}

function addStep(ev) {
  const el = document.createElement('div');
  el.className = 'step'; el.id = 'step-' + ev.step;
  el.innerHTML = '<span class="badge b-unk">RUNNING</span>' +
    '<div class="body"><div class="tool"></div><div class="ev"></div></div><span class="ms"></span>';
  el.querySelector('.tool').textContent = ev.tool + '(' + JSON.stringify(ev.args || {}) + ')';
  $('steps').appendChild(el);
}
function finishStep(ev) {
  const el = $('step-' + ev.step); if (!el) return;
  const [cls, label] = badgeFor(ev.status, ev.verification);
  const b = el.querySelector('.badge'); b.className = 'badge ' + cls; b.textContent = label;
  el.querySelector('.ev').textContent = ev.evidence || ev.error || '';
  el.querySelector('.ms').textContent = (ev.durationMs ?? 0) + 'ms';
}

function run() {
  $('steps').innerHTML = ''; $('report').innerHTML = '';
  $('empty').hidden = true; $('steps-wrap').hidden = false; $('state').hidden = false;
  $('run').disabled = true; $('stop').disabled = false;
  $('dot').classList.add('live');
  t0 = Date.now();

  // SSE over POST needs fetch + a reader; EventSource cannot POST a body.
  fetch('/api/v3/mission', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ goal: $('goal').value, stream: true }),
  }).then(async (res) => {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const parts = buf.split('\n\n'); buf = parts.pop();
      for (const p of parts) {
        const line = p.split('\n').find((l) => l.startsWith('data: '));
        if (!line) continue;
        try { handle(JSON.parse(line.slice(6))); } catch {}
      }
    }
    end();
  }).catch((e) => { $('state-text').textContent = 'Connection failed: ' + e.message; end(); });
}

function handle(ev) {
  if (ev.missionId) missionId = ev.missionId;
  switch (ev.type) {
    case 'state': $('state-text').textContent = STATE_TEXT[ev.state] || ev.state; break;
    case 'step_started': addStep(ev); break;
    case 'step_finished': finishStep(ev); break;
    case 'recovering':
      $('state-text').textContent = 'Recovering: ' + ev.tool + ' failed (' + ev.after + '), trying another way';
      break;
    case 'injection_detected':
      $('state-text').textContent = 'A page tried to give me instructions — ignoring it';
      break;
    case 'model_failed': $('state-text').textContent = 'Model unavailable: ' + ev.error; break;
    case 'done': showReport(ev); break;
    case 'error': $('state-text').textContent = 'Error: ' + ev.error; break;
  }
}

function showReport(ev) {
  const good = ev.succeeded;
  const verified = (ev.steps || []).filter((s) => s.verification === 'verified').length;
  const d = document.createElement('div');
  d.className = 'report ' + (good ? 'good' : 'bad');
  d.innerHTML = '<h3>' + (good ? 'Completed' : (ev.state === 'cancelled' ? 'Stopped' : 'Did not succeed')) + '</h3>' +
    '<div id="rp-sum"></div><div class="meta" id="rp-meta"></div>';
  $('report').innerHTML = ''; $('report').appendChild(d);
  d.querySelector('#rp-sum').textContent = ev.report?.summary || '(no summary)';
  d.querySelector('#rp-meta').textContent =
    (ev.steps?.length || 0) + ' steps · ' + verified + ' verified · ' +
    (ev.modelCalls || 0) + ' model calls · ' + Math.round((Date.now() - t0) / 100) / 10 + 's';
  $('state-text').textContent = STATE_TEXT[ev.state] || ev.state;
}

function end() {
  $('run').disabled = false; $('stop').disabled = true;
  $('dot').classList.remove('live');
  refreshStatus();
}

$('run').onclick = run;
$('goal').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !$('run').disabled) run(); });
$('stop').onclick = async () => {
  if (!missionId) return;
  $('state-text').textContent = 'Stopping…';
  await fetch('/api/v3/mission/' + missionId + '/cancel', { method: 'POST' }).catch(() => {});
};
