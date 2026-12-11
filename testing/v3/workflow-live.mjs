// Teach Sammy against a real site in the real Sammy Browser (CDP 9222). Your tests B and D.
//   node testing/v3/workflow-live.mjs
import http from 'http';
import WebSocket from 'ws';
import * as W from '../../agent/v3/workflow.js';
import { MAP_PAGE, realClick } from '../../agent/v3/pointAt.js';
import { cdpEvaluate, cdpPage, cdpFocusUrl } from '../../agent/computer/cdpAutomation.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const K = 'wf-selftest';
let layout = 1; const hits = { result: 0, reports: 0 };
const nav = (l) => l === 2 ? '<a href="/help">Help</a> <a href="/reports">Reports &amp; Analytics</a>' : '<a href="/reports">Reports</a> <a href="/help">Help</a>';
const generate = (l) => l === 3 ? '<button>Generate summary report</button> <button>Generate detailed report</button>' : l === 4 ? '<p>Reports are temporarily unavailable.</p>' : l === 2 ? '<button class="b">Generate Report</button>' : '<button>Generate report</button>';
const pages = {
  '/': () => `<h1>Portal</h1><nav>${nav(layout)}</nav>`,
  '/help': () => '<h1>Help</h1>',
  '/reports': () => { hits.reports++; return `<h1>Reports</h1><form action="/result" method="get">
    <label for="date">${layout === 2 ? 'Date of report' : 'Report date'}</label> <input id="date" name="date" type="text">
    <label for="fmt">Format</label> <select id="fmt" name="format"><option>PDF</option><option>CSV</option></select>
    ${layout === 2 ? '<div style="height:200px"></div>' : ''}${generate(layout)}</form>`; },
  '/result': (q) => { hits.result++; return `<h1>Report ready</h1><p id="r">date=${q.get('date')} format=${q.get('format')}</p><a href="/files/report.pdf">Download file</a>`; },
};
const srv = http.createServer((req, res) => { const u = new URL(req.url, 'http://x'); const p = pages[u.pathname]; res.writeHead(p ? 200 : 404, { 'content-type': 'text/html' }); res.end(`<!doctype html><title>Portal</title><body style="font:16px system-ui;padding:20px">${p ? p(u.searchParams) : 'not found'}`); }).listen(8798);
const BASE = 'http://127.0.0.1:8798';

let ok = true; const check = (n, c, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? '  â€” ' + d : ''}`); if (!c) ok = false; };
const lst = async () => (await (await fetch('http://127.0.0.1:9222/json/list')).json());
const conn = async (u) => { const ws = new WebSocket(u); await new Promise((r) => ws.on('open', r)); let id = 0; const p = new Map(); ws.on('message', (m) => { const d = JSON.parse(m); if (p.has(d.id)) { p.get(d.id)(d); p.delete(d.id); } }); return (e) => new Promise((r) => { const i = ++id; p.set(i, r); ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: e, awaitPromise: true, returnByValue: true } })); }).then((d) => d.result?.result?.value); };
const sh = await conn((await lst()).find((t) => t.url.includes('browser-shell.html')).webSocketDebuggerUrl);
const open = async (path) => { await sh(`window.shell.newTab('${BASE}${path}')`); await sleep(2500); await cdpFocusUrl(`${BASE}${path}`); };
const waitItem = async (name) => { for (let i = 0; i < 25; i++) { const m = await cdpEvaluate(MAP_PAGE).catch(() => null); const it = m?.items?.find((x) => x.name === name); if (it) return it; await sleep(200); } const dbg = await cdpEvaluate(`() => location.href + ' | ' + document.title + ' | ' + document.body.innerText.slice(0, 80)`).catch((e) => String(e)); throw new Error('no control ' + name + ' — active page: ' + dbg); };
const clickName = async (name) => { const it = await waitItem(name); await realClick(it); await sleep(900); };
const typeText = async (name, text) => { const it = await waitItem(name); await realClick(it); await cdpPage('Input.insertText', { text }); await cdpEvaluate(`() => { document.activeElement.blur(); return 1; }`); await sleep(300); };
const fresh = async (path = '/') => { await sh(`window.shell.go('${BASE}${path}')`); await sleep(2200); await cdpFocusUrl(`${BASE}${path}`); };

try {
  // â”€â”€â”€â”€â”€â”€â”€â”€â”€ Test B part 1: teach it â”€â”€â”€â”€â”€â”€â”€â”€â”€
  await open('/');
  await W.startRecording(K); await sleep(400);
  check('recording indicator state is on', W.recordingState().recording === true);
  await clickName('Reports');                                        // the user's actual workflow
  await typeText('Report date', '2026-11-12');
  await cdpEvaluate(`() => { const s = document.getElementById('fmt'); s.value = 'CSV'; s.dispatchEvent(new Event('change', { bubbles: true })); return 1; }`); await sleep(300);
  await clickName('Generate report');
  await sleep(800);
  const draft = await W.stopRecording();
  console.log('  recorded steps:\n    ' + draft.steps.map((s) => `${s.n}. ${s.text}${s.expect ? '   â†’ ' + s.expect.path : ''}`).join('\n    '));
  check('recorded 5 meaningful steps (open, click, type, choose, click)', draft.steps.length === 5, String(draft.steps.length));
  check('no coordinates stored as instructions', !JSON.stringify(draft.steps).includes('"x":') && draft.steps.every((s) => !s.target || Array.isArray(s.target.pos)));
  check('click remembers where it led', draft.steps[1].expect?.path === '/reports' && draft.steps[4].expect?.path === '/result');
  // make the date a variable, then save
  const steps = draft.steps.map((s) => (s.action === 'type' ? { ...s, variable: 'date' } : s));
  const saved = await W.saveRoutine(K, { name: 'Download daily report', steps });
  check('routine saved with variable {{date}}', saved.variables.some((v) => v.name === 'date'));

  // â”€â”€â”€â”€â”€â”€â”€â”€â”€ Test B part 2: "reopen Sammy" = load from storage in a fresh lookup, run it â”€â”€â”€â”€â”€â”€â”€â”€â”€
  const routine = await W.findRoutine(K, 'daily report');
  check('routine found again from storage by a loose name', routine?.id === saved.id);
  hits.result = 0; layout = 1; await fresh('/');
  let r = await W.runRoutine(routine, { date: '2026-12-01' });
  console.log('  replay v1:', r.status, r.steps.map((s) => `${s.n}:${s.status}${s.note ? '(' + s.note + ')' : ''}`).join(' '));
  const out = await cdpEvaluate(`() => (document.getElementById('r') || {}).textContent`);
  check('replay (same site) completes every step', r.status === 'done', r.reason || r.error || '');
  check('replay used the NEW variable value and the recorded format', out === 'date=2026-12-01 format=CSV', String(out));

  // â”€â”€â”€â”€â”€â”€â”€â”€â”€ Test D: the website changes â”€â”€â”€â”€â”€â”€â”€â”€â”€
  layout = 2; await fresh('/'); hits.result = 0;
  r = await W.runRoutine(routine, { date: '2026-12-02' });
  console.log('  replay v2 (restyled/renamed):', r.status, r.steps.map((s) => `${s.n}:${s.status}${s.note ? '(' + s.note + ')' : ''}`).join(' '));
  const out2 = await cdpEvaluate(`() => (document.getElementById('r') || {}).textContent`);
  check('restyled site: still finds the right controls by meaning', r.status === 'done' && out2 === 'date=2026-12-02 format=CSV', `${r.status} ${r.reason || r.error || out2}`);

  layout = 3; await fresh('/'); hits.result = 0;
  r = await W.runRoutine(routine, { date: '2026-12-03' });
  console.log('  replay v3 (two similar buttons):', r.status, '|', r.reason, '|', (r.candidates || []).map((c) => c.name).join(' / '));
  check('ambiguous: asks the user and does NOT click', r.status === 'needs-you' && hits.result === 0 && (r.candidates || []).length >= 2, `needs=${r.status} resultHits=${hits.result}`);

  layout = 4; await fresh('/'); hits.result = 0;
  r = await W.runRoutine(routine, { date: '2026-12-04' });
  console.log('  replay v4 (button removed):', r.status, '|', r.reason || r.error, '|', JSON.stringify(r.steps));
  check('control missing: asks instead of clicking something random', r.status === 'needs-you' && hits.result === 0);

  // secrets never recorded
  const sec = W.compile([{ k: 'page', host: 'a.test', path: '/login', url: 'https://a.test/login', t: 1 }, { k: 'type', host: 'a.test', path: '/login', t: 2, target: { role: 'textbox', name: 'Password', type: 'password', secret: true, tag: 'input', label: 'Password', ph: '', id: 'pw', href: '', nth: 0, of: 1, pos: [0, 0] }, value: null }]);
  check('password step keeps NO value and waits for the user', sec.steps[1].secret === true && sec.steps[1].value === null && !JSON.stringify(sec).includes('hunter2'));
} catch (e) { console.log('ERROR', e.stack || e); ok = false; }
finally {
  await W.discardRecording().catch(() => {});
  for (const x of await W.listRoutines(K)) await W.deleteRoutine(K, x.id);
  const st = await sh(`window.shell.state()`); for (const t of st.tabs.filter((t) => t.url.startsWith(BASE))) await sh(`window.shell.close(${t.id})`);
  srv.close(); console.log(ok ? 'ALL PASS' : 'SOME FAILED'); process.exit(ok ? 0 : 1);
}



