// tests/effect.test.mjs — Phase 4: every browser action reports what changed.
//
// Pure half: describeEffect / observeEffect / verifyFromEffect with synthetic page signatures and a fake clock.
// Integration half: a throwaway headless Chrome on a RANDOM debug port (never 9222, never the user's Sammy Browser) loads a local
// fixture page of generic controls (a toggle, a link, a dialog, a dead and a disabled button, a menu, a checkbox, a banner).
// It proves the logic against that page; it does NOT prove behaviour on Instagram, YouTube or any real site.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

// A free port, chosen BEFORE the automation module reads SAMMY_CDP_PORT.
const PORT = await new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
process.env.SAMMY_CDP_PORT = String(PORT);
const E = await import('../agent/v3/effect.js');

// ── pure ─────────────────────────────────────────────────────────────────────
const sig = (o = {}) => ({ url: 'https://example.test/a', title: 'T', textLen: 500, elCount: 100, focus: null, dialogs: [], clicked: null, ...o });
const ctl = (o = {}) => ({ tag: 'button', role: 'button', label: 'Star', pressed: null, expanded: null, checked: null, selected: null, value: null, disabled: false, connected: true, visible: true, ...o });

test('a different URL says where it went', () => {
  const d = E.describeEffect(sig(), sig({ url: 'https://example.test/b?x=1' }));
  assert.equal(d.changed, true); assert.equal(d.kind, 'url'); assert.match(d.effect, /^URL changed to example\.test\/b\?x=1$/);
});
test('a dialog opening or closing is named', () => {
  assert.match(E.describeEffect(sig(), sig({ dialogs: ['Sign in'] })).effect, /^dialog opened: Sign in$/);
  assert.match(E.describeEffect(sig({ dialogs: ['Cookies'] }), sig()).effect, /^dialog closed: Cookies$/);
});
test('a pressed / checked / expanded / selected flip is reported from the control itself', () => {
  assert.match(E.describeEffect(sig(), sig({ clicked: ctl({ pressed: 'true' }) }), ctl({ pressed: 'false' })).effect, /^button now pressed \(Star\)$/);
  assert.match(E.describeEffect(sig(), sig({ clicked: ctl({ pressed: 'false' }) }), ctl({ pressed: 'true' })).effect, /^button now unpressed/);
  assert.match(E.describeEffect(sig(), sig({ clicked: ctl({ role: 'checkbox', checked: 'true' }) }), ctl({ role: 'checkbox', checked: 'false' })).effect, /^checkbox now checked/);
  assert.match(E.describeEffect(sig(), sig({ clicked: ctl({ expanded: 'true', label: 'Menu' }) }), ctl({ expanded: 'false', label: 'Menu' })).effect, /^menu opened \(Menu\)$/);
  assert.match(E.describeEffect(sig(), sig({ clicked: ctl({ role: 'tab', selected: 'true' }) }), ctl({ role: 'tab', selected: 'false' })).effect, /^tab now selected/);
});
test('a label that flips shows both labels (an icon whose name changes)', () => {
  const d = E.describeEffect(sig(), sig({ clicked: ctl({ label: 'Unlike' }) }), ctl({ label: 'Like' }));
  assert.equal(d.kind, 'label'); assert.match(d.effect, /now reads "Unlike" \(was "Like"\)/);
  const p = E.describeEffect(sig(), sig({ clicked: ctl({ label: 'Unlike', pressed: 'true' }) }), ctl({ label: 'Like', pressed: 'false' }));
  assert.match(p.effect, /now pressed \(Like → Unlike\)/);
});
test('a clicked control that disappears is reported', () => {
  const d = E.describeEffect(sig(), sig({ clicked: ctl({ label: 'Skip', connected: false, visible: false }) }), ctl({ label: 'Skip' }));
  assert.equal(d.changed, true); assert.match(d.effect, /went away/);
});
test('focus moving into a field is reported; focus on a button is not enough', () => {
  assert.match(E.describeEffect(sig(), sig({ focus: { role: 'textbox', label: 'Search', editable: true } })).effect, /^focus moved to textbox "Search"$/);
  assert.equal(E.describeEffect(sig(), sig({ focus: { role: 'button', label: 'Go', editable: false } })).changed, false);
});
test('content changes count (new elements, or a few words of text); a digit ticking over does not', () => {
  assert.equal(E.describeEffect(sig(), sig({ elCount: 112, textLen: 900 })).kind, 'content');
  assert.equal(E.describeEffect(sig(), sig({ textLen: 508 })).kind, 'content');                  // e.g. a short "shared 1" message appearing
  assert.equal(E.describeEffect(sig(), sig({ textLen: 502 })).changed, false);                   // a counter going 9 -> 10 is noise
});
test('no change says so, and says when the control is disabled', () => {
  const d = E.describeEffect(sig(), sig());
  assert.equal(d.changed, false); assert.equal(d.effect, 'nothing visible changed');
  assert.match(E.describeEffect(sig(), sig({ clicked: ctl({ disabled: true }) }), ctl({ disabled: true })).effect, /control is disabled/);
});
test('an unreadable page never reads as success', () => {
  const d = E.describeEffect(sig(), null); assert.equal(d.changed, false); assert.match(d.effect, /could not be read/);
});

test('verifyFromEffect: a change is verified; no change is UNKNOWN (never verified, never a blind failure)', () => {
  assert.deepEqual(E.verifyFromEffect({ ok: true, changed: true, effect: 'dialog opened: Sign in' }), { verified: true, evidence: 'dialog opened: Sign in' });
  const u = E.verifyFromEffect({ ok: true, changed: false, effect: 'nothing visible changed' });
  assert.equal(u.verified, 'unknown'); assert.match(u.evidence, /no visible change/);
  assert.equal(E.verifyFromEffect({ ok: false, error: 'boom' }).verified, false);
});

test('observeEffect: stops early on a change, never polls past the budget, and waits for a slow navigation once', async () => {
  let t = 0; const now = () => t; const sleep = async (ms) => { t += ms; };
  // changes on the 3rd poll
  let n = 0; const ev1 = async () => (++n < 3 ? sig() : sig({ dialogs: ['Hi'] }));
  const a = await E.observeEffect(sig(), { evaluate: ev1, sleep, now });
  assert.equal(a.changed, true); assert.ok(a.polls <= 5, `polls ${a.polls}`);
  // never changes: bounded by 1.5 s of fake time
  t = 0; const ev2 = async () => sig();
  const b = await E.observeEffect(sig(), { evaluate: ev2, sleep, now });
  assert.equal(b.changed, false); assert.ok(t <= 1500 + 150, `waited ${t} ms`);
  // page unreadable during navigation, then readable at a new URL after settle()
  t = 0; let settled = false; const ev3 = async () => { if (!settled) throw new Error('context destroyed'); return sig({ url: 'https://example.test/next' }); };
  const c = await E.observeEffect(sig(), { evaluate: ev3, sleep, now, settle: async () => { settled = true; } });
  assert.equal(c.changed, true); assert.match(c.effect, /URL changed to example\.test\/next/);
});

// ── integration (real Chrome, random port) ──────────────────────────────────
const chromePath = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => p && fs.existsSync(p));
const skip = chromePath ? false : 'Chrome is not installed here';

const PAGE = `<!doctype html><meta charset=utf-8><title>effects</title>
<style>body{font:16px sans-serif;padding:20px}button,a,div[role=button]{margin:6px;padding:8px}#dlg{position:fixed;left:30px;top:30px;background:#fff;border:2px solid #000;padding:20px}</style>
<button id=star aria-pressed="false">Star</button>
<div id=like role=button tabindex=0><svg aria-label="Like" width=20 height=20><path d="M1 1h18v18z"/></svg></div>
<a id=hash href="#section2">Jump</a> <a id=nav href="/page2">Next page</a>
<button id=signin>Open sign in</button>
<button id=dead>Does nothing</button>
<button id=off disabled>Submit</button>
<button id=menu aria-expanded="false">Menu</button><ul id=items hidden><li>One</li><li>Two</li></ul>
<label><input type=checkbox id=cb> Remember me</label>
<div id=banner><span>Ad</span> <button id=skip>Skip ad</button></div>
<button id=more>Load more</button><ul id=list></ul>
<button id=focusbtn>Go to search</button> <input id=q placeholder="Search here">
<form id=f1 action="/results" method=get><input name=q id=fq><input type=submit hidden></form>
<form id=f2 onsubmit="return false"><input name=note id=note></form>
<script>
star.onclick=()=>star.setAttribute('aria-pressed', star.getAttribute('aria-pressed')==='true'?'false':'true');
like.onclick=()=>{const s=like.querySelector('svg'); s.setAttribute('aria-label', s.getAttribute('aria-label')==='Like'?'Unlike':'Like');};
signin.onclick=()=>{const d=document.createElement('div'); d.id='dlg'; d.setAttribute('role','dialog'); d.setAttribute('aria-label','Sign in'); d.innerHTML='<h2>Sign in</h2><button id=close>Close</button>'; document.body.appendChild(d); d.querySelector('#close').onclick=()=>d.remove();};
menu.onclick=()=>{const o=menu.getAttribute('aria-expanded')==='true'; menu.setAttribute('aria-expanded', String(!o)); items.hidden=o;};
skip.onclick=()=>banner.remove();
more.onclick=()=>{for(let i=0;i<10;i++){const li=document.createElement('li'); li.textContent='Item number '+i; list.appendChild(li);}};
focusbtn.onclick=()=>q.focus();
</script>`;
const PAGE2 = '<!doctype html><title>Page two</title><h1>Second page</h1>';

let srv, chrome, profile, base, cdp, B;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const reload = async () => { await cdp.cdpNavigate(`${base}/`); await cdp.cdpWaitForSelector('#star', 8000); };
const click = async (sel) => B.click(sel);

test.before(async () => {
  if (skip) return;
  srv = http.createServer((q, res) => { res.setHeader('Content-Type', 'text/html'); res.end(q.url.startsWith('/page2') || q.url.startsWith('/results') ? PAGE2 : PAGE); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${srv.address().port}`;
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-effect-test-'));
  chrome = spawn(chromePath, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=900,900', 'about:blank'], { stdio: 'ignore' });
  for (let i = 0; i < 80; i++) { try { await fetch(`http://127.0.0.1:${PORT}/json/version`); break; } catch { await sleep(250); } }
  cdp = await import('../agent/computer/cdpAutomation.js');
  B = await import('../agent/v3/browser.js');
  await reload();
});
test.after(() => {
  try { cdp?.cdpClose?.(); } catch { /* */ }
  try { if (chrome?.pid) execFileSync(process.platform === 'win32' ? 'taskkill' : 'kill', process.platform === 'win32' ? ['/pid', String(chrome.pid), '/T', '/F'] : ['-9', String(chrome.pid)], { stdio: 'ignore' }); } catch { /* gone */ }
  try { srv?.close(); } catch { /* */ }
  setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* chrome may still hold files */ } }, 1500).unref();
});

test('a toggle button reports it is now pressed, and the tool verifies with that evidence', { skip, timeout: 30_000 }, async () => {
  await reload();
  const r = await click('#star');
  assert.equal(r.changed, true); assert.match(r.effect, /^button now pressed \(Star\)$/);
  const { TOOLS } = await import('../agent/v3/toolRegistry.js');
  const v = await TOOLS.browser_click.verify({ target: '#star' }, r);
  assert.equal(v.verified, true); assert.match(v.evidence, /now pressed/);
  const again = await click('#star'); assert.match(again.effect, /now unpressed/);
});

test('an icon whose name flips (Like → Unlike) shows both names', { skip, timeout: 30_000 }, async () => {
  await reload();
  const r = await click('#like');
  assert.equal(r.changed, true); assert.match(r.effect, /Like/); assert.match(r.effect, /Unlike/);
});

test('links: an in-page jump and a real navigation both say the URL changed', { skip, timeout: 30_000 }, async () => {
  await reload();
  const a = await click('#hash'); assert.equal(a.changed, true); assert.match(a.effect, /URL changed to .*#section2/);
  await reload();
  const b = await click('#nav'); assert.equal(b.changed, true); assert.match(b.effect, /URL changed to .*\/page2/);
});

test('a dialog opener names the dialog; closing it says dialog closed', { skip, timeout: 30_000 }, async () => {
  await reload();
  const a = await click('#signin'); assert.equal(a.changed, true); assert.match(a.effect, /^dialog opened: Sign in$/);
  const b = await click('#close'); assert.equal(b.changed, true); assert.match(b.effect, /^dialog closed: Sign in$/);
});

test('a dead button and a disabled button report nothing visibly changed, and that is UNKNOWN, not success', { skip, timeout: 40_000 }, async () => {
  await reload();
  const dead = await click('#dead');
  assert.equal(dead.changed, false); assert.equal(dead.effect, 'nothing visible changed');
  const off = await click('#off');
  assert.equal(off.changed, false); assert.match(off.effect, /control is disabled/);
  const { TOOLS } = await import('../agent/v3/toolRegistry.js');
  const v = await TOOLS.browser_click.verify({ target: '#dead' }, dead);
  assert.equal(v.verified, 'unknown'); assert.match(v.evidence, /no visible change/);
});

test('menu, checkbox, a removed banner, loaded content and focus are each described', { skip, timeout: 60_000 }, async () => {
  await reload();
  assert.match((await click('#menu')).effect, /^menu opened \(Menu\)$/);
  assert.match((await click('#cb')).effect, /^checkbox now checked/);
  const skipAd = await click('#skip'); assert.equal(skipAd.changed, true); assert.match(skipAd.effect, /went away/);
  const more = await click('#more'); assert.equal(more.changed, true); assert.match(more.effect, /page content changed \(\+\d+ elements/);
  assert.match((await click('#focusbtn')).effect, /^focus moved to textbox "Search here"$/);
});

test('typing: plain typing reports the field; a submit that navigates says so; a submit that goes nowhere is honest', { skip, timeout: 60_000 }, async () => {
  await reload();
  const plain = await B.type('#note', 'hello', false);
  assert.equal(plain.changed, true); assert.match(plain.effect, /text entered/);
  const nav = await B.type('#fq', 'lofi', true);
  assert.equal(nav.navigated, true); assert.equal(nav.changed, true); assert.match(nav.effect, /URL changed to/);
  await reload();
  const nowhere = await B.type('#note', 'hello', true);
  assert.equal(nowhere.navigated, false); assert.equal(nowhere.changed, false); assert.match(nowhere.effect, /nothing visible changed/);
});

test('coordinate clicks (browser_click_control) also report the effect', { skip, timeout: 40_000 }, async () => {
  await reload();
  const M = await import('../agent/v3/media.js');
  const r = await M.clickControl('Star');
  assert.equal(r.ok, true); assert.equal(r.changed, true); assert.match(r.effect, /now pressed/);
  const v = await M.MEDIA_TOOLS.browser_click_control.verify({ name: 'Star' }, r);
  assert.equal(v.verified, true);
});

test('effect results are small (a model reads them every step)', async () => {
  const d = E.describeEffect(sig(), sig({ url: 'https://example.test/' + 'x'.repeat(500) }));
  assert.ok(d.effect.length < 140, `effect length ${d.effect.length}`);
});
