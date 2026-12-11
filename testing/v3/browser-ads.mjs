import http from 'http'; import WebSocket from 'ws';
const page = `<!doctype html><title>ad test</title><body style="font:16px system-ui">
<h1>Article</h1><p>Real content stays visible.</p>
<ins class="adsbygoogle" style="display:block;width:300px;height:250px;background:#fc0">AD1</ins>
<div id="div-gpt-ad-123456-0" style="width:728px;height:90px;background:#f90">AD2</div>
<div class="ad-banner" style="width:300px;height:100px;background:#fa0">AD3</div>
<div id="real" style="width:300px;height:60px;background:#9cf">REAL BOX</div>
<img id="adimg" src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js" width="10" height="10" alt="">
</body>`;
const srv = http.createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/html' }); r.end(page); }).listen(8799);
const conn = async (u) => { const ws = new WebSocket(u); await new Promise(r => ws.on('open', r)); let id = 0; const p = new Map(); ws.on('message', m => { const d = JSON.parse(m); if (p.has(d.id)) { p.get(d.id)(d); p.delete(d.id); } }); return (e) => new Promise(r => { const i = ++id; p.set(i, r); ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: e, awaitPromise: true, returnByValue: true } })); }).then(d => d.result?.result?.value ?? d.result?.exceptionDetails?.text); };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const lst = async () => (await (await fetch('http://127.0.0.1:9222/json/list')).json());
const sh = await conn((await lst()).find(t => t.url.includes('browser-shell')).webSocketDebuggerUrl);
const probe = `(() => { const vis = (s) => { const e = document.querySelector(s); return !!e && e.offsetWidth > 20 && e.offsetHeight > 20 && getComputedStyle(e).display !== 'none'; }; return { adsbygoogle: vis('.adsbygoogle'), gptSlot: vis('#div-gpt-ad-123456-0'), adBanner: vis('.ad-banner'), realBoxVisible: vis('#real'), adImgLoaded: document.getElementById('adimg').complete && document.getElementById('adimg').naturalWidth > 0 }; })()`;
const run = async (label) => { await sh(`window.shell.go('http://adtest.example.com:8799/')`); await sleep(5000); const tab = (await lst()).find(t => t.url === 'http://adtest.example.com:8799/'); const pg = await conn(tab.webSocketDebuggerUrl); console.log(label.padEnd(11), JSON.stringify(await pg(probe)), 'requests blocked:', (await sh(`window.shell.adblock()`)).blocked); };
await run('SHIELD ON'); await sh(`window.shell.adblockToggle()`); await sleep(1500); await run('SHIELD OFF'); await sh(`window.shell.adblockToggle()`); await sleep(500);
await sh(`window.shell.go('http://localhost:8787/newtab.html')`); srv.close(); process.exit(0);

