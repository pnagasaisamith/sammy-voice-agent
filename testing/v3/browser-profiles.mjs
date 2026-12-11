// Profile isolation + persistence against the real Sammy Browser (CDP on 9222).
//   node testing/v3/browser-profiles.mjs setup     -> creates "College", sets a login-style cookie inside it, checks Personal cannot see it
//   node testing/v3/browser-profiles.mjs verify    -> run AFTER restarting Sammy Browser: College must still hold the cookie, Personal must not
//   node testing/v3/browser-profiles.mjs cleanup   -> switches back to Personal and deletes College
import WebSocket from 'ws';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lst = async () => (await (await fetch('http://127.0.0.1:9222/json/list')).json());
const conn = async (u) => { const ws = new WebSocket(u); await new Promise((r) => ws.on('open', r)); let id = 0; const p = new Map(); ws.on('message', (m) => { const d = JSON.parse(m); if (p.has(d.id)) { p.get(d.id)(d); p.delete(d.id); } }); return (e) => new Promise((r) => { const i = ++id; p.set(i, r); ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: e, awaitPromise: true, returnByValue: true } })); }).then((d) => d.result?.result?.value ?? d.result?.exceptionDetails?.text); };
const shell = async () => conn((await lst()).find((t) => t.url.includes('browser-shell.html')).webSocketDebuggerUrl);
const ORIGIN = 'http://127.0.0.1:8787/api/v3/mode';
const cookieHere = async () => {
  const sh = await shell(); await sh(`window.shell.go('${ORIGIN}')`); await sleep(2500);
  const tab = (await lst()).find((t) => t.type === 'page' && t.url.startsWith(ORIGIN)); const pg = await conn(tab.webSocketDebuggerUrl);
  return { read: async () => pg('document.cookie'), set: (v) => pg(`document.cookie = 'sammy_login=${v}; max-age=604800; path=/'; document.cookie`), ls: () => pg(`localStorage.getItem('sammy_ls')`), setLs: (v) => pg(`localStorage.setItem('sammy_ls','${v}')`) };
};
const state = async () => (await (await shell())(`window.shell.profiles()`));
const mode = process.argv[2];
let ok = true; const check = (name, cond, detail = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); if (!cond) ok = false; };

if (mode === 'setup') {
  const sh = await shell();
  const made = await sh(`window.shell.profileCreate('College')`); check('create College profile', made.ok, JSON.stringify(made.profile));
  const id = made.profile?.id;
  await sh(`window.shell.profileSwitch('${id}')`); await sleep(2500);
  check('College is now the active profile', (await state()).current === id);
  const c = await cookieHere(); const set = await c.set('student-123'); await c.setLs('college-data');
  check('login cookie set inside College', /sammy_login=student-123/.test(set), set);
  const sh2 = await shell(); await sh2(`window.shell.profileSwitch('default')`); await sleep(2500);
  const p = await cookieHere();
  check('Personal does NOT see College cookie', !/sammy_login/.test(await p.read()), `Personal cookies: "${await p.read()}"`);
  check('Personal does NOT see College localStorage', (await p.ls()) == null);
  const sh3 = await shell(); await sh3(`window.shell.profileSwitch('${id}')`); await sleep(2500);
  const back = await cookieHere();
  check('switching back to College: cookie still there', /sammy_login=student-123/.test(await back.read()));
} else if (mode === 'verify') {
  const st = await state(); const college = st.list.find((p) => p.name === 'College');
  check('College profile still registered after restart', !!college);
  check('Sammy reopened in the last-used profile (College)', st.current === college?.id, `current=${st.current}`);
  const c = await cookieHere();
  check('RESTART: College login cookie survived', /sammy_login=student-123/.test(await c.read()), await c.read());
  check('RESTART: College localStorage survived', (await c.ls()) === 'college-data');
  const sh = await shell(); await sh(`window.shell.profileSwitch('default')`); await sleep(2500);
  const p = await cookieHere();
  check('RESTART: Personal still cannot see College cookie', !/sammy_login/.test(await p.read()));
} else if (mode === 'cleanup') {
  const sh = await shell(); const st = await state(); const college = st.list.find((p) => p.name === 'College');
  await sh(`window.shell.profileSwitch('default')`); await sleep(2000);
  if (college) check('College deleted', await (await shell())(`window.shell.profileDelete('${college.id}')`));
  check('Personal remains', (await state()).list.some((p) => p.id === 'default'));
}
console.log(ok ? 'ALL PASS' : 'SOME FAILED'); process.exit(ok ? 0 : 1);
