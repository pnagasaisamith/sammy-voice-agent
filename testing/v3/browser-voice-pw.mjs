// Sidebar behaviour, "Hey Sammy" (real synthesized speech through the same path as the mic), and password save + autofill.
// Run with Sammy Browser started with SAMMY_TEST_AUTOFILL=1.   node testing/v3/browser-voice-pw.mjs <dir-with-wake.wav,nowake.wav,wakeonly.wav>
import http from 'http';
import fs from 'fs';
import path from 'path';
import os from 'os';
import WebSocket from 'ws';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lst = async () => (await (await fetch('http://127.0.0.1:9222/json/list')).json());
const conn = async (u) => { const ws = new WebSocket(u); await new Promise((r) => ws.on('open', r)); let id = 0; const p = new Map(); ws.on('message', (m) => { const d = JSON.parse(m); if (p.has(d.id)) { p.get(d.id)(d); p.delete(d.id); } }); const send = (method, params = {}) => new Promise((r) => { const i = ++id; p.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); }); return { send, ev: async (e) => (await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value }; };
let ok = true; const check = (n, c, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? '  — ' + d : ''}`); if (!c) ok = false; };
const sh = (await conn((await lst()).find((t) => t.url.includes('browser-shell')).webSocketDebuggerUrl)).ev;
const panel = async () => (await sh(`window.shell.state()`)).panelOpen;
const WAV = process.argv[2];

// ── 1. the sidebar ──
check('sidebar is CLOSED when the browser starts', (await panel()) === false);
await sh(`document.getElementById('sammyBtn').click()`); await sleep(500);
check('tapping Sammy opens it', (await panel()) === true);
await sh(`window.shell.openPage('settings')`); await sleep(1500);         // the user opens a new tab
check('opening a new tab closes it', (await panel()) === false);
await sh(`document.getElementById('sammyBtn').click()`); await sleep(400);
check('tapping again opens it, and it stays open while browsing', (await panel()) === true);
await sh(`window.shell.go('http://localhost:8787/newtab.html')`); await sleep(1500);
check('navigating inside the tab does NOT close it', (await panel()) === true);
await sh(`document.getElementById('sammyBtn').click()`); await sleep(400);
check('tapping closes it', (await panel()) === false);

// ── 2. Hey Sammy (speech → STT → wake phrase → command), mic skipped, panel CLOSED ──
const v = (js) => sh(`(async () => { const v = window.__sammyVoice; ${js} })()`);
check('voice module is loaded', (await sh(`typeof window.__sammyVoice`)) === 'object');
const parse = JSON.parse(await sh(`JSON.stringify(['Hey Sammy open YouTube', 'hey sami, play kesariya', 'Sammy pause the video', 'Hey Sammy.', 'good morning everyone', 'the sammy sandwich was great'].map((t) => window.__sammyVoice.parseWake(t)))`));
check('wake parser: hey Sammy + command', parse[0].wake && parse[0].command === 'open youtube');
check('wake parser: ASR spelling variants', parse[1].wake && /play kesariya/.test(parse[1].command));
check('wake parser: bare "Sammy …"', parse[2].wake && parse[2].command === 'pause the video');
check('wake parser: wake word alone', parse[3].wake && parse[3].command === '');
check('wake parser: ignores speech without the wake word', !parse[4].wake && !parse[5].wake);
const feed = async (file) => sh(`(async () => { const b = Uint8Array.from(atob('${fs.readFileSync(path.join(WAV, file)).toString('base64')}'), (c) => c.charCodeAt(0)); return JSON.stringify(await window.__sammyVoice.handleAudio(b, true)); })()`);   // (data: fetch is blocked by the page CSP)
let t0 = Date.now(); const r1 = JSON.parse(await feed('nowake.wav')); const ms1 = Date.now() - t0;
check('speech WITHOUT "Hey Sammy" is transcribed then ignored', !!r1.ignored && !r1.ran, JSON.stringify(r1).slice(0, 100));
t0 = Date.now(); const r2 = JSON.parse(await feed('wakeonly.wav'));
check('"Hey Sammy" alone → Sammy answers and listens for the follow-up', r2.wake === true && r2.command === '', JSON.stringify(r2));
const hudShown = await sh(`document.getElementById('hud') && !document.getElementById('hud').hidden`);
check('response bubble shows even though the sidebar is closed', hudShown === true && (await panel()) === false);
await sh(`document.getElementById('hud').hidden = true`);
t0 = Date.now(); const r3 = JSON.parse(await feed('wake.wav')); const ms3 = Date.now() - t0;
console.log(`  heard→done: "${r3.ran}" → "${String(r3.answer).slice(0, 80)}" in ${(ms3 / 1000).toFixed(1)}s`);
check('"Hey Sammy, open wikipedia" → command heard and executed', /wikipedia/.test(r3.ran || '') && !!r3.answer, JSON.stringify(r3).slice(0, 140));
await sleep(1500);
check('the page actually went to Wikipedia', (await lst()).some((t) => /wikipedia\.org/.test(t.url)));
check('sidebar stayed closed throughout the voice command', (await panel()) === false);

// ── 3. passwords: save offer → encrypted vault → autofill ──
let loginHits = 0;
const srv = http.createServer((req, res) => { const u = new URL(req.url, 'http://x'); if (u.pathname === '/welcome') { loginHits++; res.end('<h1>Welcome</h1>'); return; } res.end('<!doctype html><title>Login</title><body style="font:16px system-ui;padding:20px"><form action="/welcome" method="post"><label>Email <input id="u" name="email" type="text" autocomplete="username"></label><br><label>Password <input id="p" name="password" type="password" autocomplete="current-password"></label><br><button id="go" type="submit">Sign in</button></form>'); }).listen(8796);
const BASE = 'http://127.0.0.1:8796/';
const vaultFile = path.join(process.env.LOCALAPPDATA, 'Sammy', 'SammyBrowser', 'passwords.json');
const before = fs.existsSync(vaultFile) ? fs.readFileSync(vaultFile, 'utf8') : '[]';
await sh(`window.__pw = null; window.shell.onPwPrompt((p) => { window.__pw = p; })`);
await sh(`window.shell.newTab('${BASE}')`); await sleep(2500);
const page = await conn((await lst()).filter((t) => t.type === 'page' && t.url === BASE).pop().webSocketDebuggerUrl);
const fill = async (sel, text) => { await page.ev(`document.querySelector('${sel}').focus()`); await page.send('Input.insertText', { text }); };
await fill('#u', 'student@college.test'); await fill('#p', 'S3cret-Pass-9');
await page.ev(`document.getElementById('go').click()`); await sleep(2000);
const offer = await sh(`JSON.stringify(window.__pw)`);
check('after signing in, Sammy OFFERS to save the password', !!offer && offer !== 'null' && /student@college\.test/.test(offer), offer);
check('the offer never contains the password', !/S3cret/.test(offer));
const id = JSON.parse(offer).id; await sh(`window.shell.pwDecide('${id}', 'save')`); await sleep(2000);
const disk = fs.readFileSync(vaultFile, 'utf8');
check('saved to the per-profile vault', /student@college\.test/.test(disk));
check('stored ENCRYPTED (no plaintext password on disk)', !/S3cret-Pass-9/.test(disk) && /"pw":"[A-Za-z0-9+/=]{20,}/.test(disk));
// autofill: a fresh visit, click into the login field
await sh(`window.shell.newTab('${BASE}')`); await sleep(2500);
const page2 = await conn((await lst()).filter((t) => t.type === 'page' && t.url === BASE).pop().webSocketDebuggerUrl);
await page2.send('Emulation.setFocusEmulationEnabled', { enabled: true });                     // CDP-driven focus needs a focused page; a user's click has it
const rect = JSON.parse(await page2.ev(`JSON.stringify(document.getElementById('u').getBoundingClientRect())`));
for (const type of ['mousePressed', 'mouseReleased']) await page2.send('Input.dispatchMouseEvent', { type, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, button: 'left', clickCount: 1 });
await sleep(2000);
const vals = JSON.parse(await page2.ev(`JSON.stringify({ u: document.getElementById('u').value, p: document.getElementById('p').value })`));
check('focusing the login field AUTOFILLS the saved username and password', vals.u === 'student@college.test' && vals.p === 'S3cret-Pass-9', JSON.stringify(vals).replace(/S3cret-Pass-9/, '***'));
// manager list via the trusted bridge (must never include the password)
await sh(`window.shell.openPage('settings')`); await sleep(3500);
const sp = await conn((await lst()).filter((t) => t.type === 'page' && t.url.endsWith('/settings.html')).pop().webSocketDebuggerUrl);
const list = await sp.ev(`window.sammyBrowser.passwords().then((l) => JSON.stringify(l))`);
check('Settings bridge lists the saved login without its password', /student@college\.test/.test(list) && !/S3cret|"pw"|password/i.test(list), list.slice(0, 120));
const entry = JSON.parse(list).find((x) => x.username === 'student@college.test');
await sp.ev(`window.sammyBrowser.passwordRemove('${entry.id}')`); await sleep(2000);
check('Remove deletes it from the vault', !/student@college\.test/.test(fs.readFileSync(vaultFile, 'utf8')));
fs.writeFileSync(vaultFile, before);                                                                // leave the vault as it was
const st = await sh(`window.shell.state()`); for (const t of st.tabs.filter((x) => /127\.0\.0\.1:8796|wikipedia|settings\.html/.test(x.url))) await sh(`window.shell.close(${t.id})`);
srv.close(); console.log(ok ? 'ALL PASS' : 'SOME FAILED'); process.exit(ok ? 0 : 1);
