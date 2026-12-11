// Two tabs at the SAME URL showing DIFFERENT content: each task must still act on its own tab (target id, not URL).
//   node testing/v3/tab-identity.mjs
import http from 'http';
import WebSocket from 'ws';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lst = async () => (await (await fetch('http://127.0.0.1:9222/json/list')).json());
const conn = async (u) => { const ws = new WebSocket(u); await new Promise((r) => ws.on('open', r)); let id = 0; const p = new Map(); ws.on('message', (m) => { const d = JSON.parse(m); if (p.has(d.id)) { p.get(d.id)(d); p.delete(d.id); } }); return { ev: (e) => new Promise((r) => { const i = ++id; p.set(i, r); ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: e, awaitPromise: true, returnByValue: true } })); }).then((d) => d.result?.result?.value) }; };
let ok = true; const check = (n, c, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); if (!c) ok = false; };
const WORDS = ['LYNX-4410', 'OTTER-7752']; let hits = 0;
const srv = http.createServer((req, res) => { const w = WORDS[hits++ % 2]; res.setHeader('Content-Type', 'text/html'); res.end(`<!doctype html><title>Same page</title><h1>Secret word: ${w}</h1>`); }).listen(8796);
const sh = await conn((await lst()).find((t) => t.url.includes('browser-shell')).webSocketDebuggerUrl);
const ids = [];
for (let i = 0; i < 2; i++) { await sh.ev(`window.shell.newTab('http://127.0.0.1:8796/same')`); await sleep(2200); }
const tabs = JSON.parse(await sh.ev(`window.shell.state().then((s) => JSON.stringify(s.tabs.filter((t) => t.url === 'http://127.0.0.1:8796/same').map((t) => t.id)))`));
check('two tabs are open at the identical URL', tabs.length === 2, JSON.stringify(tabs));
const targets = []; for (const id of tabs) targets.push(await sh.ev(`window.shell.targetId(${id})`));
const list = await lst();
check('the browser reports each tab\'s real DevTools target id', targets.every((t) => t && list.some((x) => x.id === t)) && targets[0] !== targets[1], JSON.stringify(targets));
const run = async (tabKey, tabTarget) => {
  const res = await fetch('http://127.0.0.1:8787/api/v3/mission', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ goal: 'Read the page in this tab and tell me the secret word shown on it, exactly. Do not open any other page.', tabKey, tabUrl: 'http://127.0.0.1:8796/same', tabTitle: 'Same page', tabTarget, tabNth: 0, stream: true, interactive: false }) });
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '', done = null;
  for (;;) { const { done: end, value } = await reader.read(); if (end) break; buf += dec.decode(value, { stream: true }); const parts = buf.split('\n\n'); buf = parts.pop(); for (const p of parts) { const d = p.split('\n').find((l) => l.startsWith('data: ')); if (d) { const ev = JSON.parse(d.slice(6)); if (ev.type === 'done') done = ev; } } }
  return String(done?.report?.summary || '');
};
// which word does each tab actually show?
const shown = [];
for (const t of targets) { const tab = list.find((x) => x.id === t); const c = await conn(tab.webSocketDebuggerUrl); shown.push((await c.ev(`document.body.innerText`)).match(/[A-Z]+-\d+/)?.[0]); }
console.log('  tab shows:', JSON.stringify(shown));
// NOTE: both tasks pass tabNth 0 — only the target id can tell them apart
const [r1, r2] = await Promise.all([run('21', targets[0]), run('22', targets[1])]);
console.log('  task 1 said:', r1.slice(0, 90)); console.log('  task 2 said:', r2.slice(0, 90));
check('task pinned to the 1st tab read the 1st tab\'s word', r1.includes(shown[0]) && !r1.includes(shown[1]), r1.slice(0, 70));
check('task pinned to the 2nd tab read the 2nd tab\'s word', r2.includes(shown[1]) && !r2.includes(shown[0]), r2.slice(0, 70));
for (const id of tabs) await sh.ev(`window.shell.close(${id})`);
srv.close(); console.log(ok ? 'ALL PASS' : 'SOME FAILED'); process.exit(ok ? 0 : 1);
