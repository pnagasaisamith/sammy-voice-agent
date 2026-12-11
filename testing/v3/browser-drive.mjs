import WebSocket from 'ws';
import fs from 'fs';
const list = await (await fetch('http://127.0.0.1:9222/json/list')).json();
const shellT = list.find(t => t.url.includes('browser-shell.html'));
const ws = new WebSocket(shellT.webSocketDebuggerUrl); await new Promise(r => ws.on('open', r));
let id = 0; const pend = new Map();
ws.on('message', (m) => { const d = JSON.parse(m); if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); } });
const send = (method, params = {}) => new Promise(r => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (e) => (await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value;
const task = process.argv[2];
await ev(`document.getElementById('input').value = ${JSON.stringify(task)}; document.getElementById('${process.argv[3] || 'doit'}').click(); true`);
const t0 = Date.now();
while (Date.now() - t0 < 240000) { await new Promise(r => setTimeout(r, 1500)); if (await ev(`document.getElementById('stop').hidden`)) break; }
console.log('secs', ((Date.now() - t0) / 1000).toFixed(1));
console.log(await ev(`[...document.querySelectorAll('#log > div')].slice(-12).map(d => d.className + ': ' + d.textContent).join('\\n')`));
console.log('TABS', JSON.stringify(await ev(`window.shell.state()`)));
const shot = await send('Page.captureScreenshot', { format: 'png' });
fs.writeFileSync(process.env.TEMP + '/sb-shell.png', Buffer.from(shot.result.data, 'base64'));
process.exit(0);
