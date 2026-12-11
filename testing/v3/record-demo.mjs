// Records a REAL Sammy Browser demo without touching the desktop: frames come from the app's own pages over CDP
// (the shell = toolbar/tabs/sidebar, and the active tab), so nothing else on screen can end up in the video.
// Runs a real scenario in a GUEST profile: Hey Sammy voice -> open a site, then two tasks in two tabs at the same time.
//   node testing/v3/record-demo.mjs <outDir> <wake.wav>
import WebSocket from 'ws';
import fs from 'fs';
import path from 'path';
const OUT = path.resolve(process.argv[2]); const WAV = process.argv[3];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (const d of ['shell', 'tab']) { fs.rmSync(path.join(OUT, d), { recursive: true, force: true }); fs.mkdirSync(path.join(OUT, d), { recursive: true }); }
const list = async () => (await (await fetch('http://127.0.0.1:9222/json/list')).json());

class Cdp {
  constructor(t) { this.t = t; this.id = 0; this.p = new Map(); this.ev = new Map(); this.latest = null; this.ws = new WebSocket(t.webSocketDebuggerUrl);
    this.ws.on('message', (m) => { const d = JSON.parse(m); if (d.id && this.p.has(d.id)) { this.p.get(d.id)(d); this.p.delete(d.id); } else if (d.method) this.ev.get(d.method)?.(d.params); }); }
  open() { return new Promise((r) => this.ws.on('open', r)); }
  send(method, params = {}) { return new Promise((r) => { const i = ++this.id; this.p.set(i, r); this.ws.send(JSON.stringify({ id: i, method, params })); }); }
  async eval(e) { const d = await this.send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); return d.result?.result?.value; }
  async screencast() { this.ev.set('Page.screencastFrame', (p) => { this.latest = Buffer.from(p.data, 'base64'); this.send('Page.screencastFrameAck', { sessionId: p.sessionId }); });
    await this.send('Page.enable'); await this.send('Page.startScreencast', { format: 'jpeg', quality: 82, maxWidth: 1920, maxHeight: 1200, everyNthFrame: 1 }); }
}

const shellT = (await list()).find((t) => t.url.includes('browser-shell')); const shell = new Cdp(shellT); await shell.open(); await shell.screencast();
const tabs = new Map();                                      // targetId -> Cdp
const attachNew = async () => { for (const t of await list()) if (t.type === 'page' && !t.url.includes('browser-shell') && !tabs.has(t.id)) { const c = new Cdp(t); await c.open(); await c.screencast().catch(() => {}); tabs.set(t.id, c); } };
await attachNew();

// layout of the shell (where the tab content sits), read from the page itself
const lay = JSON.parse(await shell.eval(`JSON.stringify({ w: innerWidth, h: innerHeight, top: Math.round(document.getElementById('bar').getBoundingClientRect().bottom), panelLeft: Math.round(document.getElementById('panel').getBoundingClientRect().left) })`));
fs.writeFileSync(path.join(OUT, 'layout.json'), JSON.stringify(lay)); console.log('layout', JSON.stringify(lay));

let n = 0, recording = true;
const activeTarget = async () => { const id = await shell.eval(`window.shell.state().then((s) => s.active)`); return id == null ? null : await shell.eval(`window.shell.targetId(${id})`); };
let activeId = null; setInterval(async () => { try { await attachNew(); activeId = await activeTarget(); } catch { /* between tab changes */ } }, 400);
const FPS = 12; const timer = setInterval(() => {
  if (!recording || !shell.latest) return; const tc = tabs.get(activeId) || [...tabs.values()].pop(); if (!tc || !tc.latest) return;
  const k = String(n++).padStart(5, '0'); fs.writeFileSync(path.join(OUT, 'shell', k + '.jpg'), shell.latest); fs.writeFileSync(path.join(OUT, 'tab', k + '.jpg'), tc.latest);
}, 1000 / FPS);

const typeInto = async (text) => { for (const ch of text) { await shell.eval(`(() => { const i = document.getElementById('input'); i.value += ${JSON.stringify(ch)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`); await sleep(38); } };
const submit = () => shell.eval(`document.getElementById('doit').click()`);
const tabIds = async () => JSON.parse(await shell.eval(`window.shell.state().then((s) => JSON.stringify(s.tabs.map((t) => ({ id: t.id, url: t.url, title: t.title }))))`));
const busy = async () => JSON.parse(await shell.eval(`JSON.stringify(window.__sammyConvs())`)).filter((c) => c.busy).length;

// ── scenario ──
await shell.eval(`window.shell.panel(true)`); await sleep(1800);
// 1) Hey Sammy, by voice (the real speech-to-text + wake phrase + command path)
const b64 = fs.readFileSync(WAV).toString('base64');
console.log('voice ->', await shell.eval(`(async () => { const b = Uint8Array.from(atob('${b64}'), (c) => c.charCodeAt(0)); const t0 = Date.now(); const r = await window.__sammyVoice.handleAudio(b, true, t0); return JSON.stringify({ ran: r.ran, answer: r.answer }); })()`));
await sleep(3500);
// 2) task A in the Wikipedia tab
const A = (await tabIds()).find((t) => /wikipedia/i.test(t.url)); if (!A) throw new Error('voice command did not open Wikipedia');
await shell.eval(`window.shell.select(${A.id})`); await sleep(800);
await typeInto('Find Mount Everest on Wikipedia and tell me how tall it is.'); await sleep(300); await submit(); await sleep(2500);
// 3) task B in a second tab, running at the same time
await shell.eval(`window.shell.newTab('https://en.wikipedia.org/wiki/Python_(programming_language)')`); await sleep(4500);
const Bt = (await tabIds()).find((t) => /Python/i.test(t.url + t.title)); await shell.eval(`window.shell.select(${Bt.id})`); await sleep(700);
await typeInto('Summarise this page in two sentences.'); await sleep(300); await submit(); await sleep(3000);
// show both tabs working, then wait for both answers
await shell.eval(`window.shell.select(${A.id})`); await sleep(3500); await shell.eval(`window.shell.select(${Bt.id})`);
for (let i = 0; i < 100 && (await busy()) > 0; i++) await sleep(1000);
await sleep(2500); await shell.eval(`window.shell.select(${A.id})`); await sleep(3500);
recording = false; clearInterval(timer);
console.log('frames', n, '≈', (n / FPS).toFixed(1) + 's'); fs.writeFileSync(path.join(OUT, 'frames.json'), JSON.stringify({ n, fps: FPS }));
process.exit(0);
