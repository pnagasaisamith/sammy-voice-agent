// Teach Sammy through the HTTP API + the real panel UI.   node testing/v3/teach-api.mjs
import http from 'http';
import WebSocket from 'ws';
import { MAP_PAGE, realClick } from '../../agent/v3/pointAt.js';
import { cdpEvaluate, cdpPage, cdpFocusUrl } from '../../agent/computer/cdpAutomation.js';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const S = 'http://localhost:8787/api/v3';
const J = (p, body, method) => fetch(S + p, { method: method || (body ? 'POST' : 'GET'), headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());
let ok = true; const check = (n, c, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); if (!c) ok = false; };
const srv = http.createServer((req, res) => { const u = new URL(req.url, 'http://x'); const body = u.pathname === '/' ? '<h1>Shop</h1><a href="/orders">Orders</a>' : u.pathname === '/orders' ? '<h1>Orders</h1><label for="q">Order id</label><input id="q" type="text"><button id="go" onclick="document.getElementById(\'out\').textContent=\'found \'+document.getElementById(\'q\').value">Look up</button><p id="out"></p>' : 'x'; res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<!doctype html><title>Shop</title><body style="font:16px system-ui;padding:20px">${body}`); }).listen(8797);
const BASE = 'http://127.0.0.1:8797';
const lst = async () => (await (await fetch('http://127.0.0.1:9222/json/list')).json());
const conn = async (u) => { const ws = new WebSocket(u); await new Promise((r) => ws.on('open', r)); let id = 0; const p = new Map(); ws.on('message', (m) => { const d = JSON.parse(m); if (p.has(d.id)) { p.get(d.id)(d); p.delete(d.id); } }); return (e) => new Promise((r) => { const i = ++id; p.set(i, r); ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: e, awaitPromise: true, returnByValue: true } })); }).then((d) => d.result?.result?.value); };
const sh = await conn((await lst()).find((t) => t.url.includes('browser-shell.html')).webSocketDebuggerUrl);
const waitItem = async (name) => { for (let i = 0; i < 25; i++) { const m = await cdpEvaluate(MAP_PAGE).catch(() => null); const it = m?.items?.find((x) => x.name === name); if (it) return it; await sleep(200); } throw new Error('no control ' + name); };
try {
  await sh(`window.shell.newTab('${BASE}/')`); await sleep(2500); await cdpFocusUrl(BASE + '/');
  // ── through the real panel: open Teach Sammy, press Start ──
  await sh(`document.getElementById('teachBtn').click()`); await sleep(1200);
  check('Teach panel opens with a Start button', await sh(`!!([...document.querySelectorAll('#teachBody button')].find(b => /Start recording/.test(b.textContent)))`));
  await sh(`[...document.querySelectorAll('#teachBody button')].find(b => /Start recording/.test(b.textContent)).click()`); await sleep(1500);
  const st = await J('/teach'); check('recording is ON (API)', st.recording === true);
  check('visible recording indicator shown in the toolbar', (await sh(`!document.getElementById('recDot').hidden`)) === true);
  check('panel shows the recording bar', await sh(`!!document.querySelector('#teachBody .recbar')`));
  // do the task
  await (await waitItem('Orders')).x; await realClick(await waitItem('Orders')); await sleep(900);
  await realClick(await waitItem('Order id')); await cdpPage('Input.insertText', { text: 'A-1001' }); await cdpEvaluate(`() => { document.activeElement.blur(); return 1; }`); await sleep(300);
  await realClick(await waitItem('Look up')); await sleep(600);
  const stop = await J('/teach/stop', {}); check('stop returns a reviewable draft', stop.ok && stop.draft.steps.length === 4, JSON.stringify(stop.draft?.steps.map((s) => s.text)));
  check('draft states what is kept / never kept', stop.draft.retained.neverKeeps.includes('passwords'));
  const steps = stop.draft.steps.map((s) => (s.action === 'type' ? { ...s, variable: 'order' } : s));
  const saved = await J('/routines', { name: 'Look up an order', steps });
  check('saved via API', saved.ok && saved.routine.variables[0].name === 'order');
  // ── run it from the API with a different value ──
  await sh(`window.shell.go('${BASE}/')`); await sleep(2200); await cdpFocusUrl(BASE + '/');
  const run = await J(`/routines/${saved.routine.id}/run`, { vars: { order: 'B-2002' }, tabUrl: BASE + '/' });
  check('run completes every step', run.status === 'done', run.reason || run.error || '');
  check('page shows the NEW value', (await cdpEvaluate(`() => document.getElementById('out').textContent`)) === 'found B-2002');
  check('routine records its last run', (await J('/routines')).routines.find((r) => r.id === saved.routine.id)?.lastRun?.status === 'done');
  // ── the panel lists it with Run ──
  await sh(`document.getElementById('teach').hidden = true; document.getElementById('teachBtn').click()`); await sleep(1500);
  check('panel lists the routine with a Run button', await sh(`!![...document.querySelectorAll('#teachBody .dlItem')].find(c => /Look up an order/.test(c.textContent) && c.querySelector('button'))`));
  await J('/routines/' + saved.routine.id, undefined, 'DELETE');
} catch (e) { console.log('ERROR', e.stack || e); ok = false; }
finally { await J('/teach/discard', {}).catch(() => {}); const st = await sh(`window.shell.state()`); for (const t of st.tabs.filter((t) => t.url.startsWith(BASE))) await sh(`window.shell.close(${t.id})`); await sh(`document.getElementById('teach').hidden = true`); srv.close(); console.log(ok ? 'ALL PASS' : 'SOME FAILED'); process.exit(ok ? 0 : 1); }
