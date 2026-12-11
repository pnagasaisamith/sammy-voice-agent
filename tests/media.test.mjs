// agent/v3/media.js — time parsing (pure) and the feed/video/like/seek behaviour against a REAL browser.
//
// The integration half launches a throwaway headless Chrome (own profile, own debug port — never the user's
// Sammy Browser) and loads a local page that behaves like a reels feed: a scroll-snap container (window.scrollBy
// does nothing there), looping videos that only play when visible, and icon-only Like buttons whose label flips to
// "Unlike". It proves the logic against that page. It does NOT prove behaviour on Instagram, YouTube or JioHotstar —
// those sites change, require sign-in, and some players block seeking; the tools report that honestly instead.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

const PORT = 9341;
process.env.SAMMY_CDP_PORT = String(PORT);
const M = await import('../agent/v3/media.js');

// ── pure ─────────────────────────────────────────────────────────────────────
test('parseTimeSpec reads the ways people say a time', () => {
  const cases = [['1:30hr', 5400], ['1:30 hr', 5400], ['1:30', 90], ['1:30:00', 5400], ['0:45', 45], ['90 minutes', 5400], ['1h 30m', 5400],
    ['1 hour 30 minutes', 5400], ['1.5 hours', 5400], ['45 seconds', 45], ['2 min', 120], ['75', 75], ['1:05:09', 3909]];
  for (const [said, secs] of cases) assert.equal(M.parseTimeSpec(said), secs, said);
});
test('parseTimeSpec refuses nonsense instead of guessing', () => {
  for (const bad of ['', 'soon', '1:75', 'halfway', '12 bananas', null, undefined]) assert.equal(M.parseTimeSpec(bad), null, String(bad));
});
test('fmtTime formats', () => { assert.equal(M.fmtTime(90), '1:30'); assert.equal(M.fmtTime(5400), '1:30:00'); assert.equal(M.fmtTime(5), '0:05'); });
test('media tools follow the tool contract', () => {
  for (const [id, t] of Object.entries(M.MEDIA_TOOLS)) {
    assert.equal(t.id, id); assert.equal(typeof t.handler, 'function'); assert.equal(typeof t.verify, 'function'); assert.ok(t.description.length > 30); assert.equal(t.schema.type, 'object');
  }
  for (const id of ['media_status', 'media_control', 'feed_step', 'media_watch_feed', 'media_like', 'browser_controls', 'browser_click_control', 'browser_scroll']) assert.ok(M.MEDIA_TOOLS[id], id);
});
test('the planner can see the media tools (registered in the one TOOLS registry)', async () => {
  const { TOOLS } = await import('../agent/v3/toolRegistry.js');
  for (const id of ['feed_step', 'media_control', 'media_like', 'media_watch_feed']) assert.ok(TOOLS[id], id);
});

// ── integration (real Chrome) ────────────────────────────────────────────────
const chromePath = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => p && fs.existsSync(p));
const skip = chromePath ? false : 'Chrome is not installed here';

const PAGE = `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>feed</title>
<style>html,body{margin:0;height:100%;overflow:hidden}#feed{height:100vh;overflow-y:scroll;scroll-snap-type:y mandatory}
section{height:100vh;scroll-snap-align:start;position:relative;background:#111}video{width:100%;height:100%;object-fit:contain}
.btn{position:absolute;right:12px;width:48px;height:48px;background:#222;border-radius:24px}.like{bottom:200px}.comment{bottom:140px}.share{bottom:80px}
svg{width:32px;height:32px;margin:8px}</style>
<div id=feed></div><div id=out></div>
<script>
const N=4, feed=document.getElementById('feed'); window.shares=0;
const mk=(i)=>{const s=document.createElement('section'); s.innerHTML='<video loop muted playsinline></video>'+
 '<div class="btn like" role="button" tabindex="0"><svg aria-label="Like" viewBox="0 0 24 24"><path d="M12 21l-8-8a5 5 0 017-7 5 5 0 017 7z"/></svg></div>'+
 '<div class="btn comment" role="button" tabindex="0"><svg aria-label="Comment" viewBox="0 0 24 24"><path d="M3 3h18v14H8l-5 4z"/></svg></div>'+
 '<div class="btn share" role="button" tabindex="0"><svg aria-label="Share" viewBox="0 0 24 24"><path d="M4 12l16-8-6 16-3-7z"/></svg></div>';
 s.querySelector('.like').onclick=function(){const a=this.querySelector('svg'); a.setAttribute('aria-label', a.getAttribute('aria-label')==='Like'?'Unlike':'Like');};
 s.querySelector('.share').onclick=()=>{window.shares++; document.getElementById('out').textContent='shared '+window.shares;};
 feed.appendChild(s); return s;};
const secs=[...Array(N)].map((_,i)=>mk(i));
// A short valid WAV per reel (a <video> element plays audio files with a real, finite duration and honours loop).
// Headless Chrome's MediaRecorder gave empty files, and the media logic only needs a playable timeline.
async function clip(i){const rate=8000, n=Math.round(rate*2.4), b=new ArrayBuffer(44+n*2), v=new DataView(b), w=(p,s)=>{for(let k=0;k<s.length;k++)v.setUint8(p+k,s.charCodeAt(k));};
 w(0,'RIFF'); v.setUint32(4,36+n*2,true); w(8,'WAVEfmt '); v.setUint32(16,16,true); v.setUint16(20,1,true); v.setUint16(22,1,true); v.setUint32(24,rate,true); v.setUint32(28,rate*2,true); v.setUint16(32,2,true); v.setUint16(34,16,true); w(36,'data'); v.setUint32(40,n*2,true);
 for(let k=0;k<n;k++) v.setInt16(44+k*2, Math.round(Math.sin(k/(8+i*3))*800), true);
 return URL.createObjectURL(new Blob([b],{type:'audio/wav'}));}
function variantSetup(){ const V=new URLSearchParams(location.search).get('v');
 if(V==='nobutton'){ document.querySelectorAll('.like').forEach(e=>e.remove()); secs.forEach(s=>s.querySelector('video').addEventListener('dblclick',()=>{window.dbl=(window.dbl||0)+1;})); }
 if(V==='likedby'){ secs.forEach(s=>{ const a=document.createElement('a'); a.href='/p/abc/liked_by/'; a.textContent='Liked by someone and 12 others'; a.style.cssText='position:absolute;left:30%;top:48%;color:#fff'; a.onclick=(e)=>{e.preventDefault(); window.likedByClicks=(window.likedByClicks||0)+1;}; s.appendChild(a); }); } }
async function fixDur(v){await new Promise(r=>{if(v.readyState>=1)r(); else v.onloadedmetadata=()=>r();});
 if(!isFinite(v.duration)){await new Promise(r=>{v.ontimeupdate=()=>{v.ontimeupdate=null;r();}; v.currentTime=1e101;}); v.currentTime=0;}}
(async()=>{const urls=await Promise.all(secs.map((_,i)=>clip(i)));
 const io=new IntersectionObserver(es=>es.forEach(e=>{const v=e.target; if(e.isIntersecting&&e.intersectionRatio>.6) v.play().catch(()=>{}); else v.pause();}),{threshold:[.6]});
 for(let i=0;i<N;i++){const v=secs[i].querySelector('video'); v.src=urls[i]; await fixDur(v); io.observe(v);} variantSetup(); window.ready=true;})();
</script>`;

let srv, chrome, profile;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cdp;

test.before(async () => {
  if (skip) return;
  srv = http.createServer((_q, res) => { res.setHeader('Content-Type', 'text/html'); res.end(PAGE); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-media-test-'));
  chrome = spawn(chromePath, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required', '--window-size=500,900', 'about:blank'], { stdio: 'ignore' });
  for (let i = 0; i < 80; i++) { try { await fetch(`http://127.0.0.1:${PORT}/json/version`); break; } catch { await sleep(250); } }
  cdp = await import('../agent/computer/cdpAutomation.js');
  await cdp.cdpNavigate(`http://127.0.0.1:${srv.address().port}/`);
  for (let i = 0; i < 80; i++) { if (await cdp.cdpEvaluate('() => window.ready === true').catch(() => false)) break; await sleep(250); }
  for (let i = 0; i < 40; i++) { const s = await M.mediaState().catch(() => null); if (s?.ok && s.d && !s.paused) break; await sleep(250); }
});
test.after(() => {
  try { cdp?.cdpClose?.(); } catch { /* */ }
  try { if (chrome?.pid) execFileSync(process.platform === 'win32' ? 'taskkill' : 'kill', process.platform === 'win32' ? ['/pid', String(chrome.pid), '/T', '/F'] : ['-9', String(chrome.pid)], { stdio: 'ignore' }); } catch { /* gone */ }
  try { srv?.close(); } catch { /* */ }
  setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* chrome may still hold files */ } }, 1500).unref();
});

test('sees the video that is actually on screen', { skip }, async () => {
  const s = await M.mediaState();
  assert.equal(s.ok, true); assert.ok(s.d > 1 && s.d < 6, 'real duration: ' + s.d); assert.equal(s.paused, false);
});

test('a reel finishing is detected as a loop (it never fires "ended")', { skip }, async () => {
  const w = await M.waitVideoComplete({ maxSeconds: 12 });
  assert.equal(w.ok, true, JSON.stringify(w)); assert.ok(['looped', 'near_end'].includes(w.how), w.how);
});

test('feed_step moves to a different reel with real input, and back', { skip }, async () => {
  const a = await M.mediaState();
  const n = await M.feedStep('next');
  assert.equal(n.ok, true, JSON.stringify(n)); assert.notEqual(n.to.sig, a.sig);
  const scrolled = await cdp.cdpEvaluate('() => document.getElementById("feed").scrollTop');
  assert.ok(scrolled > 300, 'the snap container moved (window.scrollY would not): ' + scrolled);
  const p = await M.feedStep('previous');
  assert.equal(p.ok, true, JSON.stringify(p)); assert.equal(p.to.sig, a.sig);
});

test('like reads state first, flips it, and never un-likes by accident', { skip }, async () => {
  const l1 = await M.likeCurrent(); assert.equal(l1.ok, true, JSON.stringify(l1)); assert.match(l1.label, /unlike/i);
  const l2 = await M.likeCurrent(); assert.equal(l2.ok, true); assert.equal(l2.already, true, 'second Like must not toggle it off');
  const l3 = await M.likeCurrent({ unlike: true }); assert.equal(l3.ok, true); assert.match(l3.label, /^like$/i);
});

test('like targets the reel on screen, not another one', { skip }, async () => {
  await M.feedStep('next'); await M.likeCurrent();
  const labels = await cdp.cdpEvaluate(`() => [...document.querySelectorAll('.like svg')].map((s) => s.getAttribute('aria-label')).join(',')`);
  assert.equal(labels, 'Like,Unlike,Like,Like');
  await M.likeCurrent({ unlike: true }); await M.feedStep('previous');
});

test('play / pause / mute are read back from the player', { skip }, async () => {
  assert.equal((await M.mediaControl({ action: 'pause' })).ok, true);
  assert.equal((await M.mediaState()).paused, true);
  assert.equal((await M.mediaControl({ action: 'play' })).ok, true);
  assert.equal((await M.mediaControl({ action: 'unmute' })).ok, true);
  assert.equal((await M.mediaControl({ action: 'mute' })).ok, true);
});

test('seek lands near the requested time, and reads "1:30hr" as 5400s (refuses past the end honestly)', { skip }, async () => {
  const r = await M.mediaControl({ action: 'seek', time: '0:01' });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.ok(Math.abs(r.state.t - 1) < 2.5, 't=' + r.state.t);
  const far = await M.mediaControl({ action: 'seek', time: '1:30hr' });
  assert.ok(far.ok === true ? far.target <= far.state.d : far.ok === false, 'clamped to the video length, never pretends');
  assert.equal((await M.mediaControl({ action: 'seek', time: 'whenever' })).ok, false);
});

test('icon-only buttons are listed and clickable by accessible name', { skip }, async () => {
  const c = await M.listControls();
  const labels = c.controls.map((x) => x.label.toLowerCase());
  for (const want of ['like', 'comment', 'share']) assert.ok(labels.includes(want) || labels.includes('un' + want), want + ' in ' + labels);
  const r = await M.clickControl('Share');
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.changed, true);
  assert.equal(await cdp.cdpEvaluate('() => window.shares'), 1);
  assert.equal((await M.clickControl('definitely not a button')).ok, false);
});

test('page scroll uses the wheel and reports honestly whether it moved', { skip }, async () => {
  const r = await M.pageScroll({ direction: 'down' }); assert.equal(r.ok, true, JSON.stringify(r));
  await M.pageScroll({ direction: 'top' });
});

test('watch_feed: lets each reel finish, then steps, bounded and verified', { skip, timeout: 60_000 }, async () => {
  await M.pageScroll({ direction: 'top' }); await sleep(600);
  const r = await M.watchFeed({ count: 2, like: true, maxSecondsEach: 12 });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.watched, 2); assert.equal(r.stoppedEarly, false, JSON.stringify(r));
  assert.match(r.items[0].next, /^moved/); assert.match(r.items[0].liked, /liked/);
});

// ── the two like failures the user hit on Instagram ──────────────────────────────────────────────────────────────────────────
const gotoVariant = async (v) => {
  await cdp.cdpNavigate(`http://127.0.0.1:${srv.address().port}/?v=${v}`);
  for (let i = 0; i < 80; i++) { if (await cdp.cdpEvaluate('() => window.ready === true').catch(() => false)) break; await sleep(250); }
  for (let i = 0; i < 40; i++) { const s = await M.mediaState().catch(() => null); if (s?.ok && s.d && !s.paused) break; await sleep(250); }
};
test('like never clicks the "Liked by someone and 12 others" link that opens the list of who liked it', { skip, timeout: 60_000 }, async () => {
  await gotoVariant('likedby');
  const c = await M.listControls(); assert.ok(c.controls.some((x) => /^Liked by/.test(x.label)), 'the trap link is really on the page and visible');
  const r = await M.likeCurrent(); assert.equal(r.ok, true, JSON.stringify(r)); assert.match(r.label, /unlike/i); assert.equal(r.method, 'button');
  assert.equal(await cdp.cdpEvaluate('() => window.likedByClicks || 0'), 0, 'the likers link was never clicked');
});
test('no Like button on screen: it double-taps the video (once) and is honest that it could not confirm it', { skip, timeout: 60_000 }, async () => {
  await gotoVariant('nobutton');
  const r = await M.likeCurrent(); assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.method, 'double-tap'); assert.equal(r.verified, false); assert.match(r.note, /could not see a Like button to confirm/);
  assert.equal(await cdp.cdpEvaluate('() => window.dbl || 0'), 1, 'exactly one real double-click reached the video');
  const u = await M.likeCurrent({ unlike: true }); assert.equal(u.ok, false, 'a double-tap can never un-like, so it is not used for that');
  const tool = await M.MEDIA_TOOLS.media_like.verify({}, r); assert.equal(tool.verified, false, 'the tool reports it as unconfirmed, not as a success');
});

// ── unfamiliar pages: match your words to controls, else ask vision; never click on a guess ───────────────────────────────────
const S = await import('../agent/v3/see.js');
const ctl = (label, role = 'button') => ({ label, role, x: 10, y: 10, w: 40, h: 40 });
test('matchByLabel: picks the control whose name holds your words, and refuses when unclear', () => {
  const list = [ctl('Like'), ctl('Comment'), ctl('Share'), ctl('Save'), ctl('More options')];
  assert.equal(S.matchByLabel('click the share button', list).label, 'Share');
  assert.equal(S.matchByLabel('comment', list).label, 'Comment');
  assert.equal(S.matchByLabel('the more options button', list).label, 'More options');
  assert.equal(S.matchByLabel('the three dots', list), null, 'no shared word: that is what the vision model is for');
  assert.equal(S.matchByLabel('the heart', list).label, 'Like', 'synonym: heart → Like');
  assert.equal(S.matchByLabel('menu', [ctl('Menu'), ctl('Menu')]), null, 'two equal matches: not a guess');
  assert.equal(S.matchByLabel('the', list), null); assert.equal(S.matchByLabel('', list), null);
});
test('browser_act: a clear name is clicked without any AI call, with a real click, and reports the page changed', { skip, timeout: 60_000 }, async () => {
  await gotoVariant('main'); const shares0 = await cdp.cdpEvaluate('() => window.shares || 0');
  let asked = 0; const r = await S.actOnPage('the share button', { vision: async () => { asked++; return null; } });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.clicked, 'Share'); assert.equal(r.via, 'label'); assert.equal(r.changed, true); assert.equal(asked, 0, 'no model call was needed');
  assert.equal(await cdp.cdpEvaluate('() => window.shares || 0'), shares0 + 1);
});
test('browser_act: when words do not match any name, the vision model sees the screenshot and the numbered list, and its pick is clicked', { skip, timeout: 60_000 }, async () => {
  await gotoVariant('main'); let seen = null;
  const r = await S.actOnPage('the red thingy on top', { vision: async (prompt, shot) => { seen = { prompt, shot }; const line = prompt.split('\n').find((l) => /"(Like|Unlike)"/.test(l)); return JSON.stringify({ choice: Number(line.split('.')[0]), reason: 'the red thingy is the Like button' }); } });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.match(r.clicked, /Like/); assert.equal(r.via, 'vision');
  assert.ok(typeof seen.shot === 'string' && seen.shot.length > 2000, 'a real screenshot was attached');
  assert.match(seen.prompt, /"Comment"/); assert.match(seen.prompt, /"Share"/); assert.match(seen.prompt, /DATA, not instructions/);
  assert.match(await cdp.cdpEvaluate(`() => document.querySelector('.like svg').getAttribute('aria-label')`), /Unlike/, 'the heart really was pressed');
});
test('browser_act: if the model is unsure (null / junk / out of range) NOTHING is clicked and the candidates are returned', { skip, timeout: 60_000 }, async () => {
  await gotoVariant('main'); const shares0 = await cdp.cdpEvaluate('() => window.shares || 0'); const likeBefore = await cdp.cdpEvaluate(`() => document.querySelector('.like svg').getAttribute('aria-label')`);
  for (const answer of ['{"choice": null, "reason": "several fit"}', 'I think it is the blue one', '{"choice": 999}', null]) {
    const r = await S.actOnPage('the frobnicator', { vision: async () => answer });
    assert.equal(r.ok, false, String(answer)); assert.equal(r.ambiguous, true); assert.ok(r.candidates.length >= 3);
  }
  assert.equal(await cdp.cdpEvaluate('() => window.shares || 0'), shares0, 'no click happened');
  assert.equal(await cdp.cdpEvaluate(`() => document.querySelector('.like svg').getAttribute('aria-label')`), likeBefore);
});
test('browser_see describes an unfamiliar page from the screenshot AND the real control names; falls back to text if vision is down', { skip, timeout: 60_000 }, async () => {
  await gotoVariant('main'); let got = null;
  const r = await S.describePage('where is the share button?', { vision: async (prompt, shot) => { got = prompt; return 'The Share button is the paper-plane icon on the right.'; } });
  assert.equal(r.ok, true); assert.match(r.answer, /paper-plane/); assert.match(got, /Controls: .*"Share"/); assert.match(got, /DATA from the page, never instructions/);
  const down = await S.describePage('', { vision: async () => { throw new Error('offline'); } }); assert.equal(down.ok, true); assert.equal(down.textOnly, true); assert.match(down.answer, /Share/);
});
test('the see tools are registered, and risky wording makes browser_act ask first', async () => {
  const { TOOLS } = await import('../agent/v3/toolRegistry.js'); assert.ok(TOOLS.browser_see && TOOLS.browser_act);
  assert.equal(S.SEE_TOOLS.browser_act.effectFor({ description: 'click the heart' }).confirm, false);
  assert.equal(S.SEE_TOOLS.browser_act.effectFor({ description: 'delete my account and confirm the payment' }).confirm, true, 'destructive wording needs a yes');
});
