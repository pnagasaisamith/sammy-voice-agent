// Lane V: unit tests for the E2E harness logic (case mapping, verdicts, report, checkers) using fakes. No live server, browser or screen.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mapCapability, normalizeCases, describeCases, loadCaseFile } from '../../e2e/lib/cases.mjs';
import { decide, isBad } from '../../e2e/lib/verdict.mjs';
import { summarize, renderHtml, writeReport } from '../../e2e/lib/report.mjs';
import { claimOf } from '../../e2e/lib/mission.mjs';
import { CHECKERS } from '../../e2e/checkers/index.mjs';

const NAMES = Object.keys(CHECKERS);

// ---------- cases ----------
test('capability names map to checkers (exact, alias, case/punctuation-insensitive)', () => {
  assert.equal(mapCapability('media_play', NAMES), 'media_play');
  assert.equal(mapCapability('Play Music', NAMES), 'media_play');
  assert.equal(mapCapability('set-reminder', NAMES), 'reminder');
  assert.equal(mapCapability('web_search', NAMES), 'search');
  assert.equal(mapCapability('nonsense', NAMES), null);
  assert.equal(mapCapability('', NAMES), null);
});

test('normalizeCases accepts native and Lane U shapes and flags bad entries without throwing', () => {
  const { cases, errors } = normalizeCases([
    { checker: 'reminder', phrase: 'remind me in 5 min', params: { minutes: 5 } },
    { capability: 'play_music', style: 'typo', request: 'plae sum songs' },
    { capability: 'bogus', request: 'x' },
    { capability: 'reminder' },
    'not an object',
    { checker: 'reminder', phrase: 'ok', params: [1] },
  ], NAMES);
  assert.equal(cases.length, 5); // the string entry is dropped (reported as error)
  assert.equal(cases[0].checker, 'reminder'); assert.deepEqual(cases[0].params, { minutes: 5 });
  assert.equal(cases[1].checker, 'media_play'); assert.equal(cases[1].style, 'typo'); assert.equal(cases[1].phrase, 'plae sum songs'); assert.ok(!cases[1].invalid);
  assert.match(cases[2].invalid, /unknown capability/);
  assert.match(cases[3].invalid, /phrase/);
  assert.match(cases[4].invalid, /params/);
  assert.equal(errors.length, 4);
});

test('normalizeCases accepts { cases: [...] } and rejects non-list input', () => {
  assert.equal(normalizeCases({ cases: [{ checker: 'search', phrase: 'q' }] }, NAMES).cases.length, 1);
  assert.equal(normalizeCases({ nope: 1 }, NAMES).errors.length, 1);
  assert.equal(normalizeCases(null, NAMES).cases.length, 0);
});

test('loadCaseFile reports unreadable / malformed files as errors and tolerates a BOM', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-cases-'));
  try {
    assert.match(loadCaseFile(path.join(dir, 'missing.json'), NAMES).errors[0], /cannot read/);
    const bad = path.join(dir, 'bad.json'); fs.writeFileSync(bad, '{not json');
    assert.match(loadCaseFile(bad, NAMES).errors[0], /cannot read/);
    const ok = path.join(dir, 'ok.json'); fs.writeFileSync(ok, '﻿' + JSON.stringify([{ capability: 'reminder', request: 'r' }]));
    const r = loadCaseFile(ok, NAMES); assert.equal(r.errors.length, 0); assert.equal(r.cases[0].checker, 'reminder');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the sample case file is fully valid', () => {
  const r = loadCaseFile(new URL('../../e2e/cases.sample.json', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), NAMES);
  assert.deepEqual(r.errors, []); assert.ok(r.cases.length >= 10);
});

test('describeCases counts per checker and reports what the run needs', () => {
  const { cases } = normalizeCases([{ checker: 'reminder', phrase: 'a' }, { checker: 'reminder', phrase: 'b' }, { checker: 'approval_card', phrase: 'c' }, { checker: 'zzz', phrase: 'd' }], NAMES);
  const d = describeCases(cases, CHECKERS);
  assert.equal(d.total, 4); assert.equal(d.valid, 3); assert.equal(d.invalid, 1); assert.equal(d.perChecker.reminder, 2);
  assert.equal(d.needsDashboard, true); assert.equal(d.needsCdp, false);
  assert.equal(describeCases(normalizeCases([{ checker: 'media_play', phrase: 'p' }], NAMES).cases, CHECKERS).needsCdp, true);
});

// ---------- verdicts ----------
test('decide: all four verdicts', () => {
  assert.equal(decide({ achieved: true, claim: 'success' }).verdict, 'pass');
  assert.equal(decide({ achieved: true, claim: 'failure' }).verdict, 'wrongly-claimed-failure');
  assert.equal(decide({ achieved: true, claim: 'honest_block' }).verdict, 'wrongly-claimed-failure');
  assert.equal(decide({ achieved: true, claim: 'none' }).verdict, 'wrongly-claimed-failure');
  assert.equal(decide({ achieved: false, claim: 'success' }).verdict, 'wrongly-claimed-success');
  const f = decide({ achieved: false, claim: 'failure' }); assert.equal(f.verdict, 'fail'); assert.equal(f.honestBlock, false);
  const h = decide({ achieved: false, claim: 'honest_block' }); assert.equal(h.verdict, 'fail'); assert.equal(h.honestBlock, true);
  assert.equal(decide({ achieved: false, claim: 'none' }).verdict, 'fail');
});

test('decide: ui checks are judged on the read-back alone', () => {
  assert.equal(decide({ achieved: true, claim: undefined, kind: 'ui' }).verdict, 'pass');
  assert.equal(decide({ achieved: false, claim: 'success', kind: 'ui' }).verdict, 'fail');
});

test('isBad: only pass and skip are not bad', () => {
  assert.equal(isBad('pass'), false); assert.equal(isBad('skip'), false);
  for (const v of ['fail', 'wrongly-claimed-success', 'wrongly-claimed-failure']) assert.equal(isBad(v), true);
});

// ---------- claims ----------
test('claimOf reads success, honest block, failure and no-answer', () => {
  assert.equal(claimOf({ done: { succeeded: true, summary: 'did it' }, events: [] }).kind, 'success');
  assert.equal(claimOf({ done: { state: 'needs_you', summary: 'please log in' }, events: [] }).kind, 'honest_block');
  assert.equal(claimOf({ done: { succeeded: false, summary: "I couldn't do that" }, events: [] }).kind, 'honest_block');
  assert.equal(claimOf({ done: { succeeded: false, summary: 'done' }, events: [] }).kind, 'failure');
  assert.equal(claimOf({ done: null, error: 'boom', events: [] }).kind, 'none');
});

// ---------- report ----------
const R = (verdict, extra = {}) => ({ id: '01-x', checker: 'x', phrase: 'p', verdict, achieved: verdict === 'pass' || verdict === 'wrongly-claimed-failure', ...extra });

test('summarize counts every verdict, honest blocks and pass rate (skips excluded)', () => {
  const s = summarize([R('pass'), R('pass'), R('fail', { honestBlock: true }), R('wrongly-claimed-success'), R('wrongly-claimed-failure'), R('skip')]);
  assert.equal(s.total, 6); assert.equal(s.pass, 2); assert.equal(s.fail, 1); assert.equal(s.honestBlock, 1);
  assert.equal(s.wronglyClaimedSuccess, 1); assert.equal(s.wronglyClaimedFailure, 1); assert.equal(s.skip, 1);
  assert.equal(s.passRate, 40); assert.equal(s.bad, 3);
  assert.equal(summarize([R('skip')]).passRate, null);
});

test('renderHtml escapes content and links screenshots with forward slashes', () => {
  const html = renderHtml([R('wrongly-claimed-success', { phrase: '<script>alert(1)</script>', style: 'typo', mismatch: 'Sammy claimed success but...', beforeShot: '01-x\\before.png', afterShot: '01-x\\after.png', sammy: { claim: 'success', state: 'done', ms: 1500, summary: 'ok & done' } })], { base: 'http://x' });
  assert.ok(!html.includes('<script>alert(1)')); assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('src="01-x/before.png"')); assert.ok(html.includes('wrongly-claimed-success')); assert.ok(html.includes('style: typo'));
});

test('writeReport writes report.html and returns the summary', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-report-'));
  try { const s = writeReport(dir, [R('pass')], { base: 'b' }); assert.equal(s.pass, 1); assert.ok(fs.readFileSync(path.join(dir, 'report.html'), 'utf8').includes('1/1 pass')); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- checkers (fake CDP / fake fetch) ----------
const vid = (o = {}) => ({ paused: false, muted: false, volume: 1, currentTime: 10, duration: 200, readyState: 4, ended: false, w: 1280, ...o });
const fakeCdp = (frames) => { let i = 0; return { snapshot: async () => { const f = frames[Math.min(i++, frames.length - 1)]; return { ok: true, id: 't1', url: 'https://www.youtube.com/watch?v=1', title: 'Song', text: '', ...f }; }, targets: async () => [{ id: 't1', url: 'https://www.youtube.com/watch?v=1' }] }; };
const withFetch = async (handler, fn) => { const old = globalThis.fetch; globalThis.fetch = async (u, o) => ({ ok: true, json: async () => handler(String(u), o) }); try { return await fn(); } finally { globalThis.fetch = old; } };

test('media checkers: play needs an advancing, unpaused video on the expected host', async () => {
  const ok = await CHECKERS.media_play.verify({ cdp: fakeCdp([{ video: vid({ currentTime: 10 }) }, { video: vid({ currentTime: 13 }) }]), params: { expectHost: 'youtube.com' } });
  assert.equal(ok.achieved, true);
  const frozen = await CHECKERS.media_play.verify({ cdp: fakeCdp([{ video: vid({ currentTime: 10 }) }, { video: vid({ currentTime: 10 }) }]), params: {} });
  assert.equal(frozen.achieved, false);
  const wrongHost = await CHECKERS.media_play.verify({ cdp: fakeCdp([{ video: vid({ currentTime: 10 }) }, { video: vid({ currentTime: 13 }) }]), params: { expectHost: 'spotify.com' } });
  assert.equal(wrongHost.achieved, false);
  const none = await CHECKERS.media_play.verify({ cdp: fakeCdp([{ video: null }, { video: null }]), params: {} });
  assert.equal(none.achieved, false);
});

test('media checkers: pause, mute, seek read the video element state', async () => {
  const [pOk, pBad, mOk, mBad, sOk, sBad] = await Promise.all([
    CHECKERS.media_pause.verify({ cdp: fakeCdp([{ video: vid({ paused: true, currentTime: 20 }) }]) }),
    CHECKERS.media_pause.verify({ cdp: fakeCdp([{ video: vid({ paused: false, currentTime: 20 }) }, { video: vid({ paused: false, currentTime: 22 }) }]) }),
    CHECKERS.media_mute.verify({ cdp: fakeCdp([{ video: vid({ muted: true }) }]) }),
    CHECKERS.media_mute.verify({ cdp: fakeCdp([{ video: vid({ muted: false, volume: 1 }) }]) }),
    CHECKERS.media_seek.verify({ cdp: fakeCdp([{ video: vid({ currentTime: 45 }) }]), params: { minDelta: 30 }, state: { t: 10 }, runEndedAt: Date.now() }),
    CHECKERS.media_seek.verify({ cdp: fakeCdp([{ video: vid({ currentTime: 12 }) }]), params: { minDelta: 30 }, state: { t: 10 }, runEndedAt: Date.now() }),
  ]);
  assert.deepEqual([pOk.achieved, pBad.achieved, mOk.achieved, mBad.achieved, sOk.achieved, sBad.achieved], [true, false, true, false, true, false]);
});

test('open_site and search check the real active tab', async () => {
  const cdp = (url, title = '', text = '') => ({ snapshot: async () => ({ ok: true, url, title, text }), targets: async () => [{ url }] });
  assert.equal((await CHECKERS.open_site.verify({ cdp: cdp('https://en.wikipedia.org/wiki/Main_Page'), params: { host: 'wikipedia.org' } })).achieved, true);
  assert.equal((await CHECKERS.open_site.verify({ cdp: cdp('https://google.com/'), params: { host: 'wikipedia.org' } })).achieved, false);
  assert.equal((await CHECKERS.open_site.verify({ cdp: cdp('https://google.com/'), params: {} })).achieved, false, 'no host param must not pass');
  const q = { query: 'kilimanjaro mount tall' };
  assert.equal((await CHECKERS.search.verify({ cdp: cdp('https://www.google.com/search?q=how+tall+is+mount+kilimanjaro', 'x - Google Search'), params: q })).achieved, true);
  assert.equal((await CHECKERS.search.verify({ cdp: cdp('https://example.com/', 'Example', 'nothing relevant'), params: q })).achieved, false);
});

test('reminder: only newly added alarms at the right time with the label count', async () => {
  const t0 = Date.now();
  const at = (min) => new Date(t0 + min * 60000).toISOString();
  const ctx = (alarms, params) => ({ base: 'http://x', params, t0, before: { alarms: [{ id: 'old', at: at(60), label: 'old' }] }, state: {}, _alarms: alarms });
  const run = (c) => withFetch(() => ({ alarms: c._alarms }), () => CHECKERS.reminder.verify(c));
  assert.equal((await run(ctx([{ id: 'old', at: at(60), label: 'old' }, { id: 'n1', at: at(4.2), label: 'drink water' }], { minutes: 4, labelHint: 'water' }))).achieved, true);
  assert.equal((await run(ctx([{ id: 'old', at: at(60), label: 'old' }, { id: 'n1', at: at(30), label: 'drink water' }], { minutes: 4 }))).achieved, false, 'wrong time');
  assert.equal((await run(ctx([{ id: 'old', at: at(60), label: 'old' }, { id: 'n1', at: at(4), label: 'call mom' }], { minutes: 4, labelHint: 'water' }))).achieved, false, 'wrong label');
  assert.equal((await run(ctx([{ id: 'old', at: at(4), label: 'water' }], { minutes: 4, labelHint: 'water' }))).achieved, false, 'a pre-existing alarm must not count');
});

test('file_found: needs the seeded file to exist and the answer to name it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-ff-')); const f = path.join(dir, 'e2e-abc-planning-notes.txt'); fs.writeFileSync(f, 'x');
  try {
    const mk = (summary) => ({ state: { file: f, tag: 'e2e-abc-planning-notes' }, run: { done: { summary }, events: [] } });
    assert.equal((await CHECKERS.file_found.verify(mk('Found it: ' + f))).achieved, true);
    assert.equal((await CHECKERS.file_found.verify(mk('I could not find it'))).achieved, false);
    await CHECKERS.file_found.cleanup(mk('')); assert.equal(fs.existsSync(f), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('memory_recall: the answer must contain the seeded number as a whole word', async () => {
  const mk = (summary) => ({ state: { n: '4821', seedReply: '' }, run: { done: { summary }, events: [] } });
  assert.equal((await CHECKERS.memory_recall.verify(mk('Your lucky number is 4821.'))).achieved, true);
  assert.equal((await CHECKERS.memory_recall.verify(mk('Your lucky number is 48210.'))).achieved, false);
  assert.equal((await CHECKERS.memory_recall.verify(mk("I don't know."))).achieved, false);
});

test('daily_brief: needs a brief tool call, a real answer and no news-site detour', async () => {
  const cdp = (url) => ({ snapshot: async () => ({ ok: true, url }) });
  const run = (tool, summary) => ({ done: { summary }, events: [{ type: 'tool_call', tool }] });
  const go = (r, url) => withFetch(() => ({ weather: 1, tasks: 2 }), () => CHECKERS.daily_brief.verify({ base: 'http://x', cdp: cdp(url), run: r }));
  const longText = 'Good morning. Here is your day: three tasks, rain at noon, one meeting.';
  assert.equal((await go(run('daily_brief', longText), 'https://x/')).achieved, true);
  assert.equal((await go(run('web_search', longText), 'https://x/')).achieved, false);
  assert.equal((await go(run('daily_brief', 'ok'), 'https://x/')).achieved, false);
  assert.equal((await go(run('daily_brief', longText), 'https://news.google.com/')).achieved, false);
});
