import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.SAMMY_BRAIN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-act-'));
const A = await import('../brain/activity.js');
const P = await import('../brain/personal.js');
const { readSqliteTable } = await import('../brain/sqliteRead.js');
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'chrome-history-fixture.db');

const T0 = new Date(2026, 11, 3, 10, 0, 0).getTime();             // local 10:00
const S = (min, app, extra = {}) => ({ t: T0 + min * 60_000, app, title: '', domain: null, ...extra });
const stream = (from, to, app, extra) => { const o = []; for (let m = from; m < to; m += 0.25) o.push(S(m, app, extra)); return o; };   // a sample every 15 s

beforeEach(() => { P.forgetEverything(); });

test('segments merge, and an idle gap ends one', () => {
  const samples = [...stream(0, 10, 'chrome', { domain: 'instagram.com', title: 'Instagram' }), ...stream(30, 35, 'chrome', { domain: 'instagram.com', title: 'Instagram' })];
  const segs = A.buildSegments(samples, { now: T0 + 40 * 60_000 });
  assert.equal(segs.length, 2);
  assert.equal(Math.round((segs[0].end - segs[0].start) / 60000), 10);
  assert.equal(Math.round((segs[1].end - segs[1].start) / 60000), 5);
});

test('a switch of app starts a new segment; totals add up per app and site', () => {
  const samples = [...stream(0, 20, 'chrome', { domain: 'instagram.com', title: 'Instagram' }), ...stream(20, 50, 'Code', { title: 'x.js' })];
  const s = A.activitySummary({ range: 'today', now: T0 + 60 * 60_000, samples });
  assert.equal(s.ok, true);
  assert.equal(s.topApps[0].name, 'Code'); assert.equal(s.topApps[0].minutes, 30);
  assert.equal(s.topSites[0].name, 'instagram.com'); assert.equal(s.topSites[0].minutes, 20);
  const ig = A.activitySummary({ range: 'today', app: 'instagram', now: T0 + 60 * 60_000, samples });
  assert.equal(ig.totalMs, 20 * 60_000);
});

test('midnight split: a session across midnight lands in two days and counts as late night', () => {
  const start = new Date(2026, 11, 3, 23, 30).getTime();
  const samples = []; for (let t = start; t < start + 60 * 60_000; t += 15_000) samples.push({ t, app: 'chrome', title: 'YouTube', domain: 'youtube.com' });
  const days = A.dailyTotals(samples, { now: start + 61 * 60_000 });
  const keys = Object.keys(days).sort(); assert.equal(keys.length, 2);
  assert.ok(Math.abs(days[keys[0]].totalMs - 30 * 60_000) < 20_000); assert.ok(Math.abs(days[keys[1]].totalMs - 30 * 60_000) < 20_000);
  assert.ok(days[keys[0]].lateNightMs > 29 * 60_000 && days[keys[1]].lateNightMs > 29 * 60_000);
});

test('idle samples are not stored; private windows and credential titles lose their title', () => {
  P.setPersonalSource('activity', true);
  assert.equal(A.recordSample({ app: 'chrome', title: 'x', idleMs: 200_000 }, T0), null);
  const p = A.recordSample({ app: 'chrome', title: 'Secret thing - Incognito', domain: 'evil.com' }, T0);
  assert.equal(p.title, ''); assert.equal(p.domain, null); assert.equal(p.private, true);
  assert.equal(A.recordSample({ app: 'chrome', title: 'Sign in to your bank - Chrome' }, T0).title, '');
  assert.equal(A.recordSample({ app: 'KeePassXC', title: 'my vault' }, T0).title, '');
  const ok = A.recordSample({ app: 'chrome.exe', title: 'Instagram • Reels - Google Chrome' }, T0);
  assert.equal(ok.app, 'chrome'); assert.equal(ok.domain, 'instagram.com');
});

test('source off records nothing and turning it off wipes the file', () => {
  assert.equal(A.recordSample({ app: 'chrome', title: 'x' }, T0), null);
  P.setPersonalSource('activity', true); A.recordSample({ app: 'chrome', title: 'x' }, T0);
  assert.equal(P.readLines('activity.jsonl').length, 1);
  assert.equal(P.setPersonalSource('activity', false).wiped, true);
  assert.equal(P.readLines('activity.jsonl').length, 0);
  assert.equal(A.activitySummary({ range: 'today' }).ok, false);
});

test('ranges, comparison with the previous period, and unreadable ranges', () => {
  const now = T0 + 60 * 60_000;
  const y = new Date(2026, 11, 2, 10).getTime();
  const samples = [...stream(0, 10, 'chrome', { domain: 'youtube.com', title: 'YouTube' }), ...Array.from({ length: 80 }, (_, i) => ({ t: y + i * 15_000, app: 'chrome', title: 'YouTube', domain: 'youtube.com' }))];
  const t = A.activitySummary({ range: 'today', app: 'youtube', now, samples });
  assert.equal(Math.round(t.totalMs / 60000), 10); assert.equal(Math.round(t.previous.totalMs / 60000), 20);
  assert.match(t.previous.delta, /^-/);
  assert.equal(A.activitySummary({ range: 'blorp', now, samples }).ok, false);
  assert.equal(A.activitySummary({ range: 'yesterday', now, samples }).totalMs > 0, true);
  assert.ok(A.activitySummary({ range: 'today', app: 'netflix', now, samples }).note);
});

test('yourDay nudges only when over the limit', () => {
  const now = T0 + 90 * 60_000; const samples = stream(0, 70, 'chrome', { domain: 'instagram.com', title: 'Instagram' });
  assert.equal(A.yourDay({ now, samples, limits: { instagram: 60 } }).nudges.length, 1);
  assert.equal(A.yourDay({ now, samples, limits: { instagram: 120 } }).nudges.length, 0);
});

test('History fixture: only url/title/time are read; query strings and sensitive hosts are dropped; overflow rows decode', () => {
  const buf = fs.readFileSync(FIX);
  const rows = readSqliteTable(buf, 'urls', ['url', 'title', 'last_visit_time']);
  assert.equal(rows.length, 305); assert.deepEqual(Object.keys(rows[0]), ['url', 'title', 'last_visit_time']);
  assert.throws(() => readSqliteTable(buf, 'urls', ['password_value']), /lacks column/);
  const kept = A.rowsToBrowsing(rows, 'chrome');
  assert.ok(!kept.some((e) => /netbanking/.test(e.u)) && !kept.some((e) => e.u.startsWith('chrome:')));
  const gpu = kept.find((e) => /graphics/.test(e.u)); assert.equal(gpu.u, 'https://www.techradar.com/best/best-graphics-cards'); assert.ok(!/token/.test(gpu.u));
  assert.equal(new Date(gpu.v).getUTCFullYear(), 2025);
});

test('importBrowserHistory + browsingSearch find "that GPU site" with a fake embedder and with words only', async () => {
  assert.equal(A.importBrowserHistory({ file: FIX, now: new Date('2025-12-10').getTime() }).ok, false);   // history source is off
  P.setPersonalSource('history', true);
  const r = A.importBrowserHistory({ file: FIX, now: new Date('2025-12-10').getTime() });
  assert.equal(r.ok, true); assert.ok(r.total >= 300);
  const kw = await A.browsingSearch('graphics card site', { embedder: null });
  assert.equal(kw.mode, 'keyword'); assert.match(kw.results[0].title, /graphics/i);
  const fake = async (texts) => texts.map((t) => (/gpu|graphics|rtx/i.test(t) ? [1, 0] : [0, 1]));
  const sem = await A.browsingSearch('gpu', { embedder: fake });
  assert.equal(sem.mode, 'semantic'); assert.match(sem.results[0].title, /graphics/i);
  P.setPersonalSource('history', false);
  assert.equal((await A.browsingSearch('gpu')).ok, false);
});
