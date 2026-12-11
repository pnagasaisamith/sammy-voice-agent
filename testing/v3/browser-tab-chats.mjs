// The sidebar is one conversation PER TAB, and tabs work in parallel. Driven through the real panel UI.
//   node testing/v3/browser-tab-chats.mjs   (Sammy Browser + Sammy server running)
import http from 'http';
import WebSocket from 'ws';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lst = async () => (await (await fetch('http://127.0.0.1:9222/json/list')).json());
const conn = async (u) => { const ws = new WebSocket(u); await new Promise((r) => ws.on('open', r)); let id = 0; const p = new Map(); ws.on('message', (m) => { const d = JSON.parse(m); if (p.has(d.id)) { p.get(d.id)(d); p.delete(d.id); } }); return { ev: (e) => new Promise((r) => { const i = ++id; p.set(i, r); ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: e, awaitPromise: true, returnByValue: true } })); }).then((d) => d.result?.result?.value) }; };
let ok = true; const check = (n, c, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); if (!c) ok = false; };
const WORDS = { a: 'HERON-3318', b: 'BADGER-9027' };
const srv = http.createServer((req, res) => { const k = req.url.replace(/\W/g, ''); res.setHeader('Content-Type', 'text/html'); res.end(`<!doctype html><title>${WORDS[k] || 'x'}</title><h1>Secret word: ${WORDS[k]}</h1>`); }).listen(8796);
const sh = await conn((await lst()).find((t) => t.url.includes('browser-shell')).webSocketDebuggerUrl);
await sh.ev('location.reload()'); await sleep(3500);
await sh.ev(`window.shell.panel(true)`);
const open = async (k) => { await sh.ev(`window.shell.newTab('http://127.0.0.1:8796/${k}')`); await sleep(2200); return await sh.ev(`window.shell.state().then((s) => s.tabs.find((t) => t.url.endsWith('/${k}')).id)`); };
const A = await open('a'), B = await open('b');
const ASK = 'Read the page in this tab and tell me the secret word shown on it, exactly. Do not open any other page.';
const type = (txt) => sh.ev(`(() => { const i = document.getElementById('input'); i.value = ${JSON.stringify(txt)}; document.getElementById('doit').click(); })()`);
await sh.ev(`window.shell.select(${A})`); await sleep(600); await type(ASK);
await sleep(500); await sh.ev(`window.shell.select(${B})`); await sleep(600);
check('tab B starts with its OWN empty conversation (A\'s thread is not shown)', (await sh.ev(`document.querySelectorAll('.conv:not([hidden]) .q').length`)) === 0);
check('B is not blocked while A is working (Ask/Do-it enabled)', (await sh.ev(`!document.getElementById('doit').disabled`)) === true);
await type(ASK); await sleep(1500);
const conv = JSON.parse(await sh.ev(`JSON.stringify(window.__sammyConvs())`));
check('both tabs are working at the same time', conv.filter((c) => c.busy).length === 2, JSON.stringify(conv));
check('the tab strip marks both tabs as working', Number(await sh.ev(`document.querySelectorAll('.tab.working, .tab.needs').length`)) === 2);
// wait for both to finish
for (let i = 0; i < 60; i++) { if (JSON.parse(await sh.ev(`JSON.stringify(window.__sammyConvs())`)).every((c) => !c.busy)) break; await sleep(1000); }
const textOf = (id) => sh.ev(`(async () => { await window.shell.select(${id}); await new Promise((r) => setTimeout(r, 500)); return document.querySelector('.conv:not([hidden])').innerText; })()`);
const tb = await textOf(B), ta = await textOf(A);
check('tab A\'s thread has A\'s answer only', ta.includes(WORDS.a) && !ta.includes(WORDS.b), ta.replace(/\s+/g, ' ').slice(-100));
check('tab B\'s thread has B\'s answer only', tb.includes(WORDS.b) && !tb.includes(WORDS.a), tb.replace(/\s+/g, ' ').slice(-100));
await sh.ev(`document.getElementById('tasksBtn').click()`); await sleep(1500);
const tl = await sh.ev(`document.getElementById('tasksList').innerText`);
check('the Tasks view lists both tabs\' work from shared memory', tl.includes(WORDS.a) && tl.includes(WORDS.b), tl.replace(/\s+/g, ' ').slice(0, 140));
await sh.ev(`document.getElementById('tasks').hidden = true`);
const before = JSON.parse(await sh.ev(`JSON.stringify(window.__sammyConvs().length)`));
await sh.ev(`window.shell.close(${A})`); await sh.ev(`window.shell.close(${B})`); await sleep(1200);
check('closing a tab discards its conversation', JSON.parse(await sh.ev(`JSON.stringify(window.__sammyConvs().length)`)) <= before - 2);
srv.close(); console.log(ok ? 'ALL PASS' : 'SOME FAILED'); process.exit(ok ? 0 : 1);
