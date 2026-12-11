import WebSocket from 'ws';
const list = await (await fetch('http://127.0.0.1:9222/json/list')).json();
const shell = list.find(t => t.url.includes('browser-shell.html'));
const conn = async (u) => { const ws = new WebSocket(u); await new Promise(r => ws.on('open', r)); let id = 0; const p = new Map(); ws.on('message', m => { const d = JSON.parse(m); if (p.has(d.id)) { p.get(d.id)(d); p.delete(d.id); } }); return (e) => new Promise(r => { const i = ++id; p.set(i, r); ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: e, awaitPromise: true, returnByValue: true, userGesture: true } })); }).then(d => d.result?.result?.value ?? d.result?.exceptionDetails?.exception?.description); };
const sh = await conn(shell.webSocketDebuggerUrl);
await sh(`window.shell.newTab('http://127.0.0.1:8787/api/v3/mode')`); await new Promise(r => setTimeout(r, 2500));
const l2 = await (await fetch('http://127.0.0.1:9222/json/list')).json();
const tab = l2.find(t => t.url.startsWith('http://127.0.0.1:8787/api/v3/mode'));
const pg = await conn(tab.webSocketDebuggerUrl);
const ask = () => pg(`navigator.mediaDevices.getUserMedia({ audio: true }).then(s => { s.getTracks().forEach(t => t.stop()); return 'GRANTED'; }).catch(e => 'DENIED ' + e.name)`);
const t0 = Date.now();
const first = ask();                       // shows the one prompt
await new Promise(r => setTimeout(r, 1500));
const second = ask();                      // same site+permission while the first is pending: must share it, not stack
console.log('FIRST_PENDING');
console.log('first :', await first, Date.now() - t0, 'ms');
console.log('second:', await second);
const t1 = Date.now(); console.log('third (remembered, must be instant):', await ask(), Date.now() - t1, 'ms');
await sh(`window.shell.state().then(s => { const t = s.tabs.find(x => /api.v3.mode/.test(x.url)); return t && window.shell.close(t.id); })`);
process.exit(0);
