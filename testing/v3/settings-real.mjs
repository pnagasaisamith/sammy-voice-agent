import WebSocket from 'ws';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lst = async () => (await (await fetch('http://127.0.0.1:9222/json/list')).json());
const open = async (u) => { const ws = new WebSocket(u); await new Promise((r) => ws.on('open', r)); let id = 0; const p = new Map(); const errors = []; ws.on('message', (m) => { const d = JSON.parse(m); if (p.has(d.id)) { p.get(d.id)(d); p.delete(d.id); } else if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description?.split('\n')[0] || d.params.exceptionDetails.text); else if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') errors.push('console.error: ' + (d.params.args[0]?.value || '').toString().slice(0, 120)); }); const send = (method, params = {}) => new Promise((r) => { const i = ++id; p.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); }); await send('Runtime.enable'); await send('Page.enable'); return { send, ev: async (e) => (await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value, errors }; };
const sh = (await open((await lst()).find((t) => t.url.includes('browser-shell')).webSocketDebuggerUrl)).ev;
await sh(`window.shell.openPage('settings')`); await sleep(3500);
const c = await open((await lst()).filter((t) => t.type === 'page' && t.url.endsWith('/settings.html')).pop().webSocketDebuggerUrl);
await c.send('Page.reload', { ignoreCache: true }); await sleep(3500);
await c.ev(`location.hash = '#ai'`); await sleep(700);
console.log('page:', await c.ev(`JSON.stringify({ bridge: typeof window.sammyBrowser, nav: document.querySelectorAll('nav a').length, proactiveCard: /Proactive/i.test(document.body.innerText), hash: location.hash })`));
console.log('AI section text:', (await c.ev(`document.body.innerText`)).replace(/\s+/g, ' ').match(/Proactive[^]{0,260}/)?.[0]);
// every section renders without throwing
const hashes = await c.ev(`JSON.stringify([...document.querySelectorAll('nav a')].map(a => a.getAttribute('href')))`);
for (const h of JSON.parse(hashes)) { await c.ev(`location.hash = '${h}'`); await sleep(250); }
console.log('console/page errors while loading + visiting all sections:', c.errors.length ? JSON.stringify(c.errors.slice(0, 5)) : 'none');
// a real bridge round-trip from the UI: change search engine via the page's own control, check the browser setting changed, restore
const before = await c.ev(`window.sammyBrowser.getSettings().then(s => s.searchEngine)`);
await c.ev(`location.hash = '#search'`); await sleep(400);
await c.ev(`(() => { const r = [...document.querySelectorAll('input[type=radio]')].find(i => i.value === 'duckduckgo'); r && r.click(); return !!r; })()`); await sleep(800);
const after = await c.ev(`window.sammyBrowser.getSettings().then(s => s.searchEngine)`);
console.log(`UI radio -> browser setting: ${before} -> ${after}`);
await c.ev(`window.sammyBrowser.setSetting('searchEngine', ${JSON.stringify(before)})`);
const st = await sh(`window.shell.state()`); for (const x of st.tabs.filter((x) => /settings\.html/.test(x.url))) await sh(`window.shell.close(${x.id})`);
process.exit(0);
