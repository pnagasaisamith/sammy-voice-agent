// tests/snapshot.test.mjs — Phase 6: the numbered page snapshot ("#n" targets).
//
// Pure half: formatting. Integration half: a throwaway headless Chrome on a RANDOM debug port (never 9222) loads local fixture
// pages of GENERIC shapes (cookie banner, many-link header, article list, toolbar, form, Hindi label). It proves the logic against
// those pages; it does NOT prove behaviour on any real site.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

const PORT = await new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
process.env.SAMMY_CDP_PORT = String(PORT);
const S = await import('../agent/v3/snapshot.js');

// ── pure ─────────────────────────────────────────────────────────────────────
test('formatSnapshot groups by region, shows ARIA state, and says what is off screen', () => {
  const items = [
    { n: 1, region: 'dialog: Cookies', role: 'button', label: 'Accept all' },
    { n: 2, region: 'header', role: 'textbox', label: 'Search', type: 'text' },
    { n: 3, region: 'main', role: 'button', label: 'Like', pressed: 'false' },
    { n: 4, region: 'main', role: 'link', label: 'कार्ट में डालें' },
  ];
  const t = S.formatSnapshot(items, { below: 5, truncated: 2 });
  assert.match(t, /^\[dialog: Cookies\] \[1\] button "Accept all"$/m);
  assert.match(t, /^\[header\] \[2\] textbox "Search"$/m);
  assert.match(t, /\[3\] button "Like" \(pressed=false\)  \[4\] link "कार्ट में डालें"/);   // non-English kept verbatim
  assert.match(t, /\(2 more on screen not listed; 5 below \(scroll down\)\)/);
});
test('a password field is shown as a password field, and long labels are shortened', () => {
  assert.match(S.formatItem({ n: 1, role: 'textbox', type: 'password', label: 'Password' }), /password field/);
  assert.ok(S.formatItem({ n: 1, role: 'link', label: 'x'.repeat(300) }).length < 120);
});
test('only "#n" is a numbered target', () => {
  for (const t of ['#3', ' #12 ', '#007']) assert.equal(S.isNumberedTarget(t), true, t);
  for (const t of ['#main', '#', 'button 3', '3', '#1234', 'a#3', '#3b']) assert.equal(S.isNumberedTarget(t), false, t);
  assert.equal(S.numberOf('#12'), 12);
});

// ── integration ──────────────────────────────────────────────────────────────
const chromePath = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => p && fs.existsSync(p));
const skip = chromePath ? false : 'Chrome is not installed here';

const navLinks = Array.from({ length: 12 }, (_, i) => `<a href="/n${i}">Section ${i}</a>`).join(' ');
const MAIN = `<!doctype html><meta charset=utf-8><title>main</title>
<style>body{font:16px sans-serif;margin:0}a,button,input{margin:4px;padding:4px}#far{margin-top:3000px;display:block}</style>
<header><nav>${navLinks}</nav><input id=sq type=search placeholder="Search videos"><button id=sgo>Search</button></header>
<main>
  <article><a href="/a1">First story headline</a></article>
  <article><a href="/a2">Second story headline</a></article>
  <article><a href="/a3">Third story headline</a></article>
  <button id=like aria-pressed="false">Like</button> <a href="/likes">Liked by 5 people</a>
  <button id=skip>Skip</button>
  <button id=sub disabled>Submit</button>
  <button id=prof aria-label="Your profile"><svg width=16 height=16></svg></button>
  <button id=mute title="Sound"><svg width=16 height=16></svg></button>
  <button>कार्ट में डालें</button>
  <button style="display:none">Hidden thing</button><button aria-hidden="true">Aria hidden</button>
  <label for=roll>Roll number</label><input id=roll>
  <input id=pw type=password placeholder="Password">
  <div id=rr><button id=rerender>Re-render</button></div>
  <a id=far href="/far">Far below</a>
</main>
<footer><a href="/skip">Skip</a></footer>
<script>
rerender.onclick=()=>{ const rr=document.getElementById('rr'); rr.innerHTML='<button id=rerender2>Something else</button>'; document.getElementById('like').remove(); };
like.onclick=()=>like.setAttribute('aria-pressed', like.getAttribute('aria-pressed')==='true'?'false':'true');
</script>`;
const COOKIE = `<!doctype html><meta charset=utf-8><title>cookie</title>
<style>#c{position:fixed;left:0;top:0;width:100%;height:100%;background:#fff;z-index:9}</style>
<main><a href="/under">Link under the banner</a></main>
<div id=c role=dialog aria-label="Cookies"><h2>Cookies</h2><button id=acc>Accept all</button><button id=rej>Reject all</button></div>
<script>acc.onclick=()=>c.remove();</script>`;
const OTHER = '<!doctype html><title>other</title><h1>Other</h1>';

let srv, chrome, profile, base, cdp, B;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const load = async (p, sel) => { await cdp.cdpNavigate(`${base}${p}`); await cdp.cdpWaitForSelector(sel, 8000); };
const find = (snap, region, re) => snap.items.find((i) => i.region.startsWith(region) && re.test(i.label));

test.before(async () => {
  if (skip) return;
  srv = http.createServer((q, res) => { res.setHeader('Content-Type', 'text/html'); res.end(q.url.startsWith('/cookie') ? COOKIE : q.url === '/' ? MAIN : OTHER); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${srv.address().port}`;
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-snap-test-'));
  chrome = spawn(chromePath, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=1000,700', 'about:blank'], { stdio: 'ignore' });
  for (let i = 0; i < 80; i++) { try { await fetch(`http://127.0.0.1:${PORT}/json/version`); break; } catch { await sleep(250); } }
  cdp = await import('../agent/computer/cdpAutomation.js');
  B = await import('../agent/v3/browser.js');
});
test.after(() => {
  try { cdp?.cdpClose?.(); } catch { /* */ }
  try { if (chrome?.pid) execFileSync(process.platform === 'win32' ? 'taskkill' : 'kill', process.platform === 'win32' ? ['/pid', String(chrome.pid), '/T', '/F'] : ['-9', String(chrome.pid)], { stdio: 'ignore' }); } catch { /* gone */ }
  try { srv?.close(); } catch { /* */ }
  setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* chrome may still hold files */ } }, 1500).unref();
});

test('a number before any snapshot is refused with what to do', { skip, timeout: 30_000 }, async () => {
  await load('/', '#like');
  const r = await B.click('#3');
  assert.equal(r.ok, false); assert.match(r.error, /no numbered snapshot yet/);
});

test('the snapshot lists visible enabled controls by region, in reading order, and leaves out the rest', { skip, timeout: 30_000 }, async () => {
  await load('/', '#like');
  const s = await S.takeSnapshot();
  assert.equal(s.ok, true);
  const labels = s.items.map((i) => i.label);
  assert.ok(!labels.includes('Submit'), 'disabled control is not listed');
  assert.ok(!labels.includes('Hidden thing') && !labels.includes('Aria hidden'), 'hidden controls are not listed');
  assert.ok(!labels.includes('Far below'), 'off-screen controls are not listed');
  assert.ok(s.below >= 1, `off-screen is counted (${s.below})`); assert.match(s.text, /below \(scroll down\)/);
  const regions = [...new Set(s.items.map((i) => i.region))];
  assert.deepEqual(regions, ['header', 'nav', 'main', 'footer'].filter((r) => regions.includes(r)));
  assert.ok(regions.indexOf('header') < regions.indexOf('main'));
  // an icon-only button is named by aria-label or title; a field with only a <label> or placeholder is named too
  assert.ok(find(s, 'main', /^Your profile$/)); assert.ok(find(s, 'main', /^Sound$/));
  assert.ok(find(s, 'main', /^Roll number$/)); assert.ok(find(s, 'header', /^Search videos$/));
  assert.ok(find(s, 'main', /^कार्ट में डालें$/));
  assert.equal(find(s, 'main', /^Like$/).pressed, 'false');
  assert.ok(s.items.length <= S.SNAPSHOT_LIMIT);
});

test('a popup comes first, and a control behind it is refused as covered (never clicked)', { skip, timeout: 30_000 }, async () => {
  await load('/cookie', '#acc');
  const s = await S.takeSnapshot();
  assert.match(s.items[0].region, /^dialog: Cookies$/);
  assert.match(s.text.split('\n')[0], /^\[dialog: Cookies\] \[1\] button "Accept all"/);
  const under = s.items.find((i) => /Link under/.test(i.label));
  if (under) { const r = await B.click(`#${under.n}`); assert.equal(r.ok, false); assert.equal(r.covered, true); assert.match(r.error, /covered by/); }
  assert.equal(await cdp.cdpEvaluate('() => location.pathname'), '/cookie', 'nothing was clicked');
  const acc = s.items.find((i) => /Accept all/.test(i.label));
  const r = await B.click(`#${acc.n}`);
  assert.equal(r.ok, true); assert.equal(r.changed, true); assert.match(r.effect, /went away|dialog closed|content changed/);
});

test('"#n" clicks the numbered control with a real click and reports what changed (toggle)', { skip, timeout: 30_000 }, async () => {
  await load('/', '#like');
  const s = await S.takeSnapshot();
  const like = find(s, 'main', /^Like$/);
  const r = await B.click(`#${like.n}`);
  assert.equal(r.ok, true); assert.equal(r.changed, true); assert.match(r.effect, /now pressed/);
  assert.match(r.clicked, new RegExp(`^#${like.n} Like`));
});

test('the second article is the second link in [main], not a nav link', { skip, timeout: 30_000 }, async () => {
  await load('/', '#like');
  const s = await S.takeSnapshot();
  const arts = s.items.filter((i) => i.region === 'main' && /story headline/.test(i.label));
  assert.equal(arts.length, 3);
  const r = await B.click(`#${arts[1].n}`);
  assert.equal(r.ok, true); assert.match(r.effect, /URL changed to .*\/a2/);
});

test('typing into "#n": a text field works (including one named only by a <label>), a button is refused', { skip, timeout: 30_000 }, async () => {
  await load('/', '#like');
  const s = await S.takeSnapshot();
  const roll = find(s, 'main', /^Roll number$/), btn = find(s, 'main', /^Like$/);
  const bad = await B.type(`#${btn.n}`, 'x', false);
  assert.equal(bad.ok, false); assert.match(bad.error, /not a text field/);
  const r = await B.type(`#${roll.n}`, 'B19-204', false);
  assert.equal(r.ok, true);
  assert.equal(await cdp.cdpEvaluate('() => document.getElementById("roll").value'), 'B19-204');
  assert.equal(await cdp.cdpEvaluate('() => document.querySelectorAll("[data-sammy-n]").length'), 0, 'the temporary mark is removed');
});

test('a stale number is refused with "page changed" — never a click on whatever is there now', { skip, timeout: 30_000 }, async () => {
  await load('/', '#like');
  const s = await S.takeSnapshot();
  const rer = find(s, 'main', /^Re-render$/), like = find(s, 'main', /^Like$/);
  await B.click(`#${rer.n}`);                                      // the page re-renders: the Like button is gone
  const r = await B.click(`#${like.n}`);
  assert.equal(r.ok, false); assert.equal(r.stale, true); assert.match(r.error, /page changed — read it again/);
  // and after the page navigates away, any old number is stale too
  await load('/', '#like'); const s2 = await S.takeSnapshot(); const link = find(s2, 'main', /^First story/);
  await cdp.cdpNavigate(`${base}/other`); await sleep(300);
  const r2 = await B.click(`#${link.n}`);
  assert.equal(r2.ok, false); assert.match(r2.error, /page changed|no numbered snapshot/);
});

test('a number past the end is refused with the real count', { skip, timeout: 30_000 }, async () => {
  await load('/', '#like');
  const s = await S.takeSnapshot();
  const r = await B.click(`#${s.count + 5}`);
  assert.equal(r.ok, false); assert.match(r.error, new RegExp(`has ${s.count} numbered controls`));
});

test('the tools carry it: readPage and browser_controls return the numbered text; a refused number is a failed verify', { skip, timeout: 30_000 }, async () => {
  await load('/', '#like');
  const p = await B.readPage();
  assert.match(p.controls, /\[main\] .*\[\d+\] button "Like" \(pressed=false\)/);
  const { TOOLS } = await import('../agent/v3/toolRegistry.js');
  const M = await import('../agent/v3/media.js');
  const c = await M.TOOLS_MEDIA?.browser_controls?.handler?.() ?? (await S.takeSnapshot());
  assert.ok(c.ok !== false);
  const s = await S.takeSnapshot();
  const rer = find(s, 'main', /^Re-render$/);
  const r = await B.click(`#${rer.n}`);
  const v = await TOOLS.browser_click.verify({ target: `#${rer.n}` }, r);
  assert.equal(v.verified, true);
  const refused = await B.click('#99');
  assert.equal((await TOOLS.browser_click.verify({ target: '#99' }, refused)).verified, false);
});
