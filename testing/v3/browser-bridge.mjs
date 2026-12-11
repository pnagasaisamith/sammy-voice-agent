// The settings bridge against the real Sammy Browser: works on Sammy's own pages, invisible to websites,
// settings validate and take effect, guest mode leaves no trace.   node testing/v3/browser-bridge.mjs
import WebSocket from 'ws';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lst = async () => (await (await fetch('http://127.0.0.1:9222/json/list')).json());
const conn = async (u) => { const ws = new WebSocket(u); await new Promise((r) => ws.on('open', r)); let id = 0; const p = new Map(); ws.on('message', (m) => { const d = JSON.parse(m); if (p.has(d.id)) { p.get(d.id)(d); p.delete(d.id); } }); return (e) => new Promise((r) => { const i = ++id; p.set(i, r); ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: e, awaitPromise: true, returnByValue: true } })); }).then((d) => d.result?.result?.value ?? d.result?.exceptionDetails?.exception?.description ?? d.result?.exceptionDetails?.text); };
let ok = true; const check = (n, c, d = '') => { console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${d ? '  â€” ' + d : ''}`); if (!c) ok = false; };
const shellEv = async () => conn((await lst()).find((t) => t.url.includes('browser-shell.html')).webSocketDebuggerUrl);
const sh = await shellEv();
const openTab = async (url, match) => { await sh(`window.shell.newTab('${url}')`); await sleep(3500); const t = (await lst()).filter((x) => x.type === 'page' && x.url.startsWith(match || url)).pop(); return conn(t.webSocketDebuggerUrl); };

// 1. a normal website must not see the bridge
const site = await openTab('https://example.com/', 'https://example.com');
check('website: window.sammyBrowser is NOT exposed', (await site(`typeof window.sammyBrowser`)) === 'undefined');
// 2. Sammy's own page does
const page = await openTab('http://localhost:8787/settings.html', 'http://localhost:8787/settings.html');
check('settings page: bridge exposed', (await page(`typeof window.sammyBrowser`)) === 'object');
const start = await page(`window.sammyBrowser.getSettings()`);
check('getSettings returns defaults/values', start && start.searchEngine && typeof start.adblockEnabled === 'boolean', JSON.stringify(start).slice(0, 90));
// 3. validation
check('invalid value rejected', (await page(`window.sammyBrowser.setSetting('theme', 'hacker')`)).ok === false);
check('unknown key rejected', (await page(`window.sammyBrowser.setSetting('__proto__', 1)`)).ok === false);
check('bad accent rejected', (await page(`window.sammyBrowser.setSetting('accent', 'red')`)).ok === false);
// 4. effects
await page(`window.sammyBrowser.setSetting('theme', 'light')`); await page(`window.sammyBrowser.setSetting('accent', '#FF354F')`); await sleep(500);
const dom = JSON.parse(await sh(`JSON.stringify({ theme: document.documentElement.dataset.theme, deep: document.documentElement.style.getPropertyValue('--blue-deep') })`));
check('theme + accent applied live to the browser chrome', dom.theme === 'light' && dom.deep.toLowerCase() === '#ff354f', JSON.stringify(dom));
await page(`window.sammyBrowser.setSetting('searchEngine', 'duckduckgo')`);
await sh(`window.shell.go('sammy bridge test query')`); await sleep(3500);
const urls = (await lst()).filter((t) => t.type === 'page').map((t) => t.url);
check('search engine setting used by the address bar', urls.some((u) => /^https:\/\/duckduckgo\.com\/\?q=sammy(\+|%20)bridge(\+|%20)test(\+|%20)query/.test(u)), urls.find((u) => /duckduckgo/.test(u)) || 'no duckduckgo tab');
// 5. site data + clear
await site(`document.cookie = 'bridge_test=1; max-age=600; path=/'; document.cookie`);
await page(`window.sammyBrowser.clearData({ cookies: true })`);
check('clearData(cookies) removes site cookies', (await site(`document.cookie`)) === '' );
check('permissions list is readable', Array.isArray(await page(`window.sammyBrowser.permissions()`)));
check('about() reports versions', /\d/.test((await page(`window.sammyBrowser.about()`)).chromium));
// 6. guest mode
await sh(`window.shell.profileSwitch('guest')`); await sleep(3500);   // from the chrome: the page that asked is closed by the switch
const st = await (await shellEv())(`window.shell.profiles()`);
check('guest mode is active and listed', st.current === 'guest' && st.list.some((p) => p.guest));
const sh2 = await shellEv(); await sh2(`window.shell.profileSwitch('default')`); await sleep(3500);
const st2 = await (await shellEv())(`window.shell.profiles()`);
check('leaving guest returns to Personal and removes the guest profile', st2.current === 'default' && !st2.list.some((p) => p.guest));
// restore the settings I changed
const sh3 = await shellEv(); const pg2 = await openTab('http://localhost:8787/settings.html', 'http://localhost:8787/settings.html');
for (const [k, v] of Object.entries({ theme: start.theme, accent: start.accent, searchEngine: start.searchEngine })) await pg2(`window.sammyBrowser.setSetting('${k}', ${JSON.stringify(v)})`);
console.log('settings restored'); console.log(ok ? 'ALL PASS' : 'SOME FAILED'); process.exit(ok ? 0 : 1);



