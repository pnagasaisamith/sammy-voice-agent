import WebSocket from 'ws';
const list = await (await fetch('http://127.0.0.1:9222/json/list')).json();
const s = list.find(t => t.url.includes('browser-shell.html'));
const tab = list.find(t => t.type === 'page' && !t.url.includes('browser-shell'));
const conn = async (u) => { const ws = new WebSocket(u); await new Promise(r => ws.on('open', r)); let id = 0; const p = new Map(); ws.on('message', m => { const d = JSON.parse(m); if (p.has(d.id)) { p.get(d.id)(d); p.delete(d.id); } }); return (e) => new Promise(r => { const i = ++id; p.set(i, r); ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: e, awaitPromise: true, returnByValue: true, userGesture: true } })); }).then(d => d.result?.result?.value ?? d.result?.exceptionDetails?.text); };
const shellEv = await conn(s.webSocketDebuggerUrl), tabEv = await conn(tab.webSocketDebuggerUrl);
console.log('ui:', await shellEv(`['findBox','shield','dlBtn','dl'].map(id => id + '=' + !!document.getElementById(id)).join(' ')`));
// find in page on the new-tab page
await shellEv(`window.shell.find('Sammy')`); await new Promise(r => setTimeout(r, 600));
console.log('find result shown:', await shellEv(`document.getElementById('findCount').textContent || '(none — find bar closed, result still arrives)'`));
await shellEv(`window.shell.find('')`);
// download: a tiny generated file
await tabEv(`(() => { const a = document.createElement('a'); a.href = 'data:text/plain,sammy download test'; a.download = 'sammy-download-test.txt'; document.body.append(a); a.click(); return 1; })()`);
await new Promise(r => setTimeout(r, 1500));
console.log('downloads:', JSON.stringify(await shellEv(`window.shell.downloads().then(l => l.map(d => d.name + ':' + d.state + ':' + d.path))`)));
// closed-tab reopen
await shellEv(`window.shell.newTab('https://example.com')`); await new Promise(r => setTimeout(r, 2500));
const st = await shellEv(`window.shell.state()`); const ex = st.tabs.find(t => /example/.test(t.url));
await shellEv(`window.shell.close(${ex.id})`); await new Promise(r => setTimeout(r, 500));
await shellEv(`window.shell.reopen()`); await new Promise(r => setTimeout(r, 2500));
console.log('reopened:', (await shellEv(`window.shell.state()`)).tabs.map(t => t.url.replace(/^https?:\/\//, '').slice(0, 40)).join(' | '));
process.exit(0);
