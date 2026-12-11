// Reflexes: everyday commands answered instantly and exactly, without the AI planner (agent/v3/reflex.js).
//
// Part 1 is pure: what each phrase MEANS, and — just as important — what is NOT a reflex (those must reach the planner untouched).
// Part 2 runs the reflexes in a real, throwaway Chrome on a simulated reels feed. It does NOT prove behaviour on Instagram, YouTube or
// JioHotstar themselves.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { PAGE } from './fixtures/reels-page.mjs';

const PORT = 9343;
process.env.SAMMY_CDP_PORT = String(PORT);
process.env.SAMMY_CONVO_FILE = path.join(os.tmpdir(), 'sammy-reflex-convo-' + process.pid + '.json');
const R = await import('../agent/v3/reflex.js');
const M = await import('../agent/v3/media.js');

// ── Part 1: meaning ──────────────────────────────────────────────────────────
const one = (t) => { const s = R.parseReflex(t); assert.ok(s && s.length === 1, `"${t}" should be one reflex, got ${JSON.stringify(s)}`); return s[0]; };
test('like / unlike / double-tap', () => {
  for (const t of ['like it', 'like', 'Like this reel', 'hey sammy, like this video please', 'heart it', 'give it a like', 'hit like', 'like the post', 'like that one']) assert.deepEqual(one(t), { do: 'like' }, t);
  for (const t of ['unlike', 'unlike it', 'remove the like', 'remove my like from it']) assert.deepEqual(one(t), { do: 'like', unlike: true }, t);
  for (const t of ['double tap', 'double tap it', 'double click the video']) assert.deepEqual(one(t), { do: 'doubletap' }, t);
});
test('seeking: relative, absolute (1:30hr is an hour and a half), and restart', () => {
  assert.deepEqual(one('skip 30 seconds'), { do: 'seek', by: 30 }); assert.deepEqual(one('forward 2 minutes'), { do: 'seek', by: 120 });
  assert.deepEqual(one('skip ahead 10 secs'), { do: 'seek', by: 10 }); assert.deepEqual(one('rewind 10 seconds'), { do: 'seek', by: -10 });
  assert.deepEqual(one('go back 30 seconds'), { do: 'seek', by: -30 }, '"go back 30 seconds" is a seek …'); assert.deepEqual(one('back 1 minute'), { do: 'seek', by: -60 });
  for (const t of ['go to 1:30:00', 'jump to 1:30hr', 'seek to 90 minutes', 'skip to 1h 30m']) assert.equal(one(t).do, 'seek', t);
  assert.equal(one('go to 1:30hr').time, '1:30hr'); assert.deepEqual(one('from the start'), { do: 'seek', time: '0' }); assert.deepEqual(one('restart'), { do: 'seek', time: '0' });
});
test('"go back" is the browser Back button — never a song, never a seek', () => {
  for (const t of ['go back', 'back', 'Go back please', 'go back a page', 'previous page', 'back button']) assert.deepEqual(one(t), { do: 'nav', what: 'back' }, t);
  assert.deepEqual(one('go forward'), { do: 'nav', what: 'forward' }); assert.deepEqual(one('refresh'), { do: 'nav', what: 'reload' }); assert.deepEqual(one('reload the page'), { do: 'nav', what: 'reload' });
});
test('playback controls', () => {
  assert.deepEqual(one('pause'), { do: 'media', action: 'pause' }); assert.deepEqual(one('pause the video'), { do: 'media', action: 'pause' }); assert.deepEqual(one('stop the music'), { do: 'media', action: 'pause' });
  assert.deepEqual(one('play'), { do: 'media', action: 'play' }); assert.deepEqual(one('resume'), { do: 'media', action: 'play' });
  assert.deepEqual(one('mute'), { do: 'media', action: 'mute' }); assert.deepEqual(one('unmute'), { do: 'media', action: 'unmute' }); assert.deepEqual(one('sound on'), { do: 'media', action: 'unmute' });
});
test('feeds and scrolling: next/previous reel, scroll up/down/top/bottom; a bare "next" is flagged so it only means a reel on a feed', () => {
  for (const t of ['next reel', 'next short', 'go to the next video', 'swipe to the next one', 'scroll to the next reel', 'next one']) assert.deepEqual(one(t), { do: 'feed', dir: 'next', bare: false }, t);
  assert.deepEqual(one('next'), { do: 'feed', dir: 'next', bare: true }); assert.deepEqual(one('skip'), { do: 'feed', dir: 'next', bare: true });
  for (const t of ['previous reel', 'go to the previous video', 'last one']) assert.deepEqual(one(t), { do: 'feed', dir: 'previous', bare: false }, t);
  assert.deepEqual(one('previous'), { do: 'feed', dir: 'previous', bare: true });
  assert.deepEqual(one('scroll'), { do: 'scroll', dir: 'down' }); assert.deepEqual(one('scroll down'), { do: 'scroll', dir: 'down' }); assert.deepEqual(one('scroll up'), { do: 'scroll', dir: 'up' });
  assert.deepEqual(one('scroll to the top'), { do: 'scroll', dir: 'top' }); assert.deepEqual(one('scroll to the bottom'), { do: 'scroll', dir: 'bottom' }); assert.deepEqual(one('page down'), { do: 'scroll', dir: 'down' });
});
test('combinations run in order, up to four steps', () => {
  assert.deepEqual(R.parseReflex('like it and go to the next one'), [{ do: 'like' }, { do: 'feed', dir: 'next', bare: false }]);
  assert.deepEqual(R.parseReflex('Hey Sammy like it, then next reel'), [{ do: 'like' }, { do: 'feed', dir: 'next', bare: false }]);
  assert.equal(R.parseReflex('pause and mute and scroll down and refresh').length, 4); assert.equal(R.parseReflex('like and next and like and next and like'), null, 'five steps is too many for a reflex');
});
test('everything that is NOT a plain everyday command goes to the planner (parseReflex returns null)', () => {
  for (const t of ['play kesariya song', 'open instagram', 'search for cats and play the first video', 'like the video of cats on youtube', 'go back to the home page and search cats', 'next song', 'scroll after each reel completes',
    'watch 10 reels and like them', 'stop', 'what is on the screen', 'download this', 'send a message to amma', 'skip the ads on youtube', 'like and subscribe to this channel', 'go back and delete my account', '', 'hello', 'more']) assert.equal(R.parseReflex(t), null, `"${t}" must reach the planner`);
});
test('isFeedUrl knows the reels/Shorts/TikTok feeds', () => {
  for (const u of ['https://www.instagram.com/reels/abc/', 'https://www.youtube.com/shorts/xyz', 'https://www.tiktok.com/@a/video/1']) assert.equal(R.isFeedUrl(u), true, u);
  for (const u of ['https://www.youtube.com/watch?v=1', 'https://www.google.com/', '']) assert.equal(R.isFeedUrl(u), false, u);
});
test('a reflex result looks like a finished mission to the dashboard, the phone chat and the task history', () => {
  const r = R.reflexResult('like it', { ok: true, message: 'Liked.', steps: [{ ok: true, message: 'Liked.' }] });
  assert.equal(r.state, 'completed'); assert.equal(r.succeeded, true); assert.equal(r.report.summary, 'Liked.'); assert.equal(r.steps[0].verification, 'verified'); assert.equal(r.reflex, true);
  const f = R.reflexResult('next', { ok: false, message: 'It did not move.', steps: [{ ok: false, message: 'It did not move.' }] }); assert.equal(f.state, 'failed'); assert.equal(f.steps[0].status, 'failed');
});

// ── Part 2: in a real browser ────────────────────────────────────────────────
const chromePath = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => p && fs.existsSync(p));
const skip = chromePath ? false : 'Chrome is not installed here';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let srv, chrome, profile, cdp, base;
test.before(async () => {
  if (skip) return;
  srv = http.createServer((_q, res) => { res.setHeader('Content-Type', 'text/html'); res.end(PAGE); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${srv.address().port}`;
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-reflex-test-'));
  chrome = spawn(chromePath, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--autoplay-policy=no-user-gesture-required', '--window-size=500,900', 'about:blank'], { stdio: 'ignore' });
  for (let i = 0; i < 80; i++) { try { await fetch(`http://127.0.0.1:${PORT}/json/version`); break; } catch { await sleep(250); } }
  cdp = await import('../agent/computer/cdpAutomation.js');
});
const load = async (q = '') => {
  await cdp.cdpNavigate(`${base}/${q}`);
  for (let i = 0; i < 80; i++) { if (await cdp.cdpEvaluate('() => window.ready === true').catch(() => false)) break; await sleep(250); }
  for (let i = 0; i < 40; i++) { const s = await M.mediaState().catch(() => null); if (s?.ok && s.d && !s.paused) break; await sleep(250); }
};
const run = async (t) => R.runReflex(R.parseReflex(t));
test.after(() => {
  try { cdp?.cdpClose?.(); } catch { /* */ }
  try { if (chrome?.pid) execFileSync(process.platform === 'win32' ? 'taskkill' : 'kill', process.platform === 'win32' ? ['/pid', String(chrome.pid), '/T', '/F'] : ['-9', String(chrome.pid)], { stdio: 'ignore' }); } catch { /* gone */ }
  try { srv?.close(); } catch { /* */ }
  setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* */ } process.exit(0); }, 1500).unref();
});

test('like it / unlike: exact, on the reel on screen', { skip, timeout: 60_000 }, async () => {
  await load('?v=likedby');
  const a = await run('like it'); assert.deepEqual([a.handled, a.ok, a.message], [true, true, 'Liked.']);
  assert.equal(await cdp.cdpEvaluate('() => window.likedByClicks || 0'), 0, 'never the "Liked by" link');
  assert.equal((await run('like it')).message, 'Already liked.');
  assert.equal((await run('unlike')).message, 'Unliked.');
});
test('next reel / previous reel / scroll move the feed with real input; a bare "previous" off a feed is left to the planner', { skip, timeout: 60_000 }, async () => {
  await load(''); const s0 = (await M.mediaState()).sig;
  const n = await run('next reel'); assert.equal(n.ok, true, JSON.stringify(n)); assert.notEqual((await M.mediaState()).sig, s0);
  const p = await run('previous reel'); assert.equal(p.ok, true); assert.equal((await M.mediaState()).sig, s0);
  const sc = await run('scroll'); assert.equal(sc.ok, true, JSON.stringify(sc)); assert.equal(sc.message, 'Scrolled.', 'off a feed URL "scroll" is a page scroll');
  const bare = await run('previous'); assert.equal(bare.handled, false, 'a bare "previous" on a non-feed page is not a reflex');
});
test('pause / play / mute act on the video on screen and are read back', { skip, timeout: 60_000 }, async () => {
  await load(''); assert.equal((await run('pause')).ok, true); assert.equal((await M.mediaState()).paused, true);
  assert.equal((await run('play')).ok, true); assert.equal((await M.mediaState()).paused, false);
  assert.equal((await run('mute')).message, 'Muted.'); assert.equal((await M.mediaState()).muted, true);
});
test('seek to a time lands there', { skip, timeout: 60_000 }, async () => {
  await load(''); const r = await run('go to 0:01'); assert.equal(r.ok, true, JSON.stringify(r)); assert.match(r.message, /^Jumped to 0:0[0-3]\.$/);
});
test('"go back" is the Back button: it returns to the previous page', { skip, timeout: 60_000 }, async () => {
  await load('?v=first'); await load('?v=second'); assert.match(await cdp.cdpEvaluate('() => location.search'), /second/);
  const r = await run('go back'); assert.equal(r.ok, true); assert.equal(r.message, 'Went back.'); await sleep(900);
  assert.match(await cdp.cdpEvaluate('() => location.search'), /first/, 'it went BACK A PAGE (it did not seek or search for a song)');
});
test('"like it and go to the next one" does both, in order, and says so', { skip, timeout: 60_000 }, async () => {
  await load(''); const s0 = (await M.mediaState()).sig;
  const r = await run('like it and go to the next one'); assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.steps.length, 2); assert.equal(r.message, 'Liked. Next one.');
  assert.notEqual((await M.mediaState()).sig, s0);
  const labels = await cdp.cdpEvaluate(`() => [...document.querySelectorAll('.like svg')].map((s) => s.getAttribute('aria-label')).join(',')`); assert.match(labels, /^Unlike,/, 'the FIRST reel was the one liked');
});
test('a failing step stops the sequence and the failure is reported plainly', { skip, timeout: 60_000 }, async () => {
  await load('?v=nobutton'); const r = await run('unlike it and next reel');
  assert.equal(r.handled, true); assert.equal(r.ok, false); assert.equal(r.steps.length, 1, 'it did not go on to "next reel" after the first step failed'); assert.match(r.message, /could not find a Like button/i);
});
test('the instant lane uses the reflexes (so the browser shell and voice get them too)', { skip, timeout: 90_000 }, async () => {
  await load(''); const { quickCommand } = await import('../agent/v3/quick.js');
  const q = await quickCommand('next reel'); assert.equal(q.handled, true, JSON.stringify(q)); assert.equal(q.message, 'Next one.');
});
