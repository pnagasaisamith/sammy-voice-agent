// Two missions run AT THE SAME TIME, each pinned to its own tab, while a third tab has focus. Then a later mission
// (a different "tab") must answer from the shared task memory.   Run with Sammy Browser + the Sammy server up.
//   node testing/v3/tab-missions.mjs
import http from 'http';
import WebSocket from 'ws';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lst = async () => (await (await fetch('http://127.0.0.1:9222/json/list')).json());
const conn = async (u) => { const ws = new WebSocket(u); await new Promise((r) => ws.on('open', r)); let id = 0; const p = new Map(); ws.on('message', (m) => { const d = JSON.parse(m); if (p.has(d.id)) { p.get(d.id)(d); p.delete(d.id); } }); return { ev: (e) => new Promise((r) => { const i = ++id; p.set(i, r); ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: e, awaitPromise: true, returnByValue: true } })); }).then((d) => d.result?.result?.value) }; };
let ok = true; const check = (n, c, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); if (!c) ok = false; };
const WORDS = { a: 'PELICAN-7421', b: 'WALRUS-1893', c: 'OSTRICH-5560' };
const srv = http.createServer((req, res) => { const k = req.url.replace(/\W/g, '') || 'c'; const w = WORDS[k] || WORDS.c; res.setHeader('Content-Type', 'text/html'); res.end(`<!doctype html><title>${w}</title><body style="font:20px system-ui;padding:30px"><h1>Secret word: ${w}</h1><p>Page ${k}</p>`); }).listen(8796);
const sh = await conn((await lst()).find((t) => t.url.includes('browser-shell')).webSocketDebuggerUrl);
for (const k of ['a', 'b', 'c']) { await sh.ev(`window.shell.newTab('http://127.0.0.1:8796/${k}')`); await sleep(1800); }   // c ends up focused
const stamp = (u) => ({ url: u, title: (u.endsWith('/a') ? WORDS.a : WORDS.b) });
const run = async (tabKey, url, goal) => {
  const t0 = Date.now(); let started = 0, done = null;
  const res = await fetch('http://127.0.0.1:8787/api/v3/mission', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ goal, tabKey, tabUrl: url, tabTitle: 'tab ' + tabKey, stream: true, interactive: false }) });
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
  for (;;) { const { done: end, value } = await reader.read(); if (end) break; buf += dec.decode(value, { stream: true }); const parts = buf.split('\n\n'); buf = parts.pop();
    for (const p of parts) { const d = p.split('\n').find((l) => l.startsWith('data: ')); if (!d) continue; const ev = JSON.parse(d.slice(6)); if (ev.type === 'mission_started' && !started) started = Date.now(); if (ev.type === 'done') done = ev; } }
  return { started, ended: Date.now(), done, t0 };
};
const ASK = 'Read the page in the tab I am looking at and tell me the "secret word" shown on it, exactly. Do not open any other page.';
const [A, B] = await Promise.all([run('11', 'http://127.0.0.1:8796/a', ASK), run('12', 'http://127.0.0.1:8796/b', ASK)]);
const sa = String(A.done?.report?.summary || ''), sb = String(B.done?.report?.summary || '');
console.log('  A said:', sa.slice(0, 120)); console.log('  B said:', sb.slice(0, 120));
check('mission pinned to tab A read A\'s word (not the focused tab\'s)', sa.includes(WORDS.a) && !sa.includes(WORDS.c) && !sa.includes(WORDS.b), sa.slice(0, 80));
check('mission pinned to tab B read B\'s word', sb.includes(WORDS.b) && !sb.includes(WORDS.c) && !sb.includes(WORDS.a), sb.slice(0, 80));
check('they ran at the same time (time ranges overlap)', A.started < B.ended && B.started < A.ended, `A ${A.started - A.t0}→${A.ended - A.t0} ms, B ${B.started - B.t0}→${B.ended - B.t0} ms`);
const tasks = (await (await fetch('http://127.0.0.1:8787/api/v3/tasks?limit=10')).json()).tasks;
const ta = tasks.find((t) => t.tabKey === '11'), tb = tasks.find((t) => t.tabKey === '12');
check('both tasks are in the shared log with their tab, status and summary', ta?.status === 'done' && tb?.status === 'done' && ta.summary.includes(WORDS.a) && tb.summary.includes(WORDS.b), JSON.stringify({ a: ta?.status, b: tb?.status }));
// a different conversation (a third tab / main Sammy) asks about the others — answered from memory, no browsing needed
const C = await run('13', 'http://127.0.0.1:8796/c', 'What secret words did you read for me earlier in my other tabs? Answer only from what you already did; do not browse.');
const sc = String(C.done?.report?.summary || ''); console.log('  C said:', sc.slice(0, 160));
check('a third tab can answer about the other tabs\' work from shared memory', sc.includes(WORDS.a) && sc.includes(WORDS.b), sc.slice(0, 100));
const mine = JSON.parse(await sh.ev(`window.shell.state().then((s) => JSON.stringify(s.tabs.filter((t) => t.url.includes('8796')).map((t) => t.id)))`));
for (const id of mine) await sh.ev(`window.shell.close(${id})`);
srv.close(); console.log(ok ? 'ALL PASS' : 'SOME FAILED'); process.exit(ok ? 0 : 1);
