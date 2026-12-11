import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SAMMY_BRAIN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-brief-'));
const B = await import('../brain/brief.js');
const P = await import('../brain/personal.js');

const NOW = new Date(2026, 11, 3, 9, 0, 0).getTime();            // local 09:00
const H = 3600_000;
const yesterday = (totalMin, extra = {}) => ({ ok: true, total: `${totalMin} min`, totalMs: totalMin * 60_000, topApps: [{ name: 'chrome', ms: totalMin * 60_000 }], lateNightMs: 0, lateNight: 'under a minute', previous: { deltaMs: 0, delta: 'about the same' }, ...extra });

beforeEach(() => { P.forgetEverything(); for (const f of ['brief.json', 'brief-last.json', 'brief-state.json']) fs.rmSync(path.join(process.env.SAMMY_BRAIN_DIR, f), { force: true }); });

test('everything is off by default', () => {
  const c = B.briefConfig();
  assert.equal(c.enabled, false); assert.equal(c.nudges.enabled, false);
  assert.equal(B.briefDue({ cfg: c, now: NOW }), false);
});

test('settings validate and persist', () => {
  B.setBriefConfig({ enabled: true, time: '07:30', screenGoalMin: 120, nudges: { enabled: true, maxPerDay: 9, muted: ['screen', 'bogus'] } });
  const c = B.briefConfig();
  assert.equal(c.enabled, true); assert.equal(c.time, '07:30'); assert.equal(c.screenGoalMin, 120);
  assert.equal(c.nudges.maxPerDay, 5); assert.deepEqual(c.nudges.muted, ['screen']);
  B.setBriefConfig({ time: '25:99' });
  assert.equal(B.briefConfig().time, '07:30');                     // an invalid time is ignored
});

test('briefDue: after the chosen time, once per day, only when enabled', () => {
  B.setBriefConfig({ enabled: true, time: '08:00' });
  assert.equal(B.briefDue({ now: new Date(2026, 11, 3, 7, 59).getTime() }), false);
  assert.equal(B.briefDue({ now: NOW }), true);
  assert.equal(B.briefDue({ now: NOW, st: { lastBriefDay: '2026-12-03' } }), false);
});

test('composeBrief: reminders, tasks, screen time vs goal, downloads', () => {
  const b = B.composeBrief({
    now: NOW, cfg: B.briefConfig(),
    alarms: [{ at: new Date(NOW + 2 * H).toISOString(), label: 'Call Rahul' }, { at: new Date(NOW + 3 * H).toISOString(), label: 'gone', dismissed: true }, { at: new Date(NOW + 30 * H).toISOString(), label: 'too far' }],
    tasks: [{ name: 'Submit report', deadline: new Date(NOW - H).toISOString(), status: 'open' }, { name: 'done one', status: 'done' }],
    activity: yesterday(300), downloads: { ok: true, files: 40, mb: 900, older30: 22, oldInstallers: 3, oldInstallersMb: 400, biggest: [{ name: 'setup.exe', mb: 300 }] },
    lessons: [], facts: [],
  });
  const by = (id) => b.sections.find((s) => s.id === id);
  assert.deepEqual(by('reminders').items.length, 1); assert.match(by('reminders').items[0], /Call Rahul/);
  assert.match(by('screen').items[0], /goal 4 h.*1 h over/); assert.equal(by('screen').over, true);
  assert.equal(by('tasks').lateCount, 1); assert.equal(by('tasks').items.length, 1);
  assert.match(by('downloads').items[0], /3 old installer/);
  assert.match(b.summary, /Good morning/); assert.match(b.summary, /over your goal/);
});

test('sections whose source is off say so instead of inventing data', () => {
  const b = B.composeBrief({ now: NOW, cfg: B.briefConfig(), activity: { ok: false, error: 'Activity tracking is off.' }, downloads: { ok: false, error: 'nope' }, lessons: [], facts: [] });
  const sc = b.sections.find((s) => s.id === 'screen'); assert.equal(sc.off, true); assert.equal(sc.items.length, 0); assert.match(sc.empty, /off/i);
  assert.equal(b.sections.find((s) => s.id === 'learned').off, true);
  assert.match(b.summary, /Nothing needs your attention/);
});

test('scanDownloads reads names/ages only and ignores in-progress files', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dl-'));
  fs.writeFileSync(path.join(d, 'old-setup.exe'), 'x'); fs.writeFileSync(path.join(d, 'new.pdf'), 'x'); fs.writeFileSync(path.join(d, 'half.crdownload'), 'x');
  const old = new Date(NOW - 60 * 86400_000); fs.utimesSync(path.join(d, 'old-setup.exe'), old, old);
  const r = B.scanDownloads(d, { now: NOW });
  assert.equal(r.files, 2); assert.equal(r.oldInstallers, 1); assert.equal(r.older30, 1);
  assert.equal(B.scanDownloads(path.join(d, 'missing')).ok, false);
  assert.ok(fs.existsSync(path.join(d, 'old-setup.exe')));         // nothing moved or deleted
});

test('quiet hours wrap past midnight', () => {
  const cfg = B.briefConfig();
  assert.equal(B.inQuietHours(cfg, new Date(2026, 11, 3, 23, 0).getTime()), true);
  assert.equal(B.inQuietHours(cfg, new Date(2026, 11, 3, 3, 0).getTime()), true);
  assert.equal(B.inQuietHours(cfg, new Date(2026, 11, 3, 12, 0).getTime()), false);
});

const brief300 = () => B.composeBrief({ now: NOW, cfg: B.briefConfig(), activity: yesterday(300, { lateNightMs: 60 * 60_000, lateNight: '1 h' }), downloads: { ok: true, files: 40, mb: 900, older30: 22, oldInstallers: 3, oldInstallersMb: 400, biggest: [] }, lessons: [], facts: [] });

test('nudges: off by default, then gentle — one kind per day, capped, mutable, quiet-aware', async () => {
  const sent = []; const deliver = async (kind, text) => { sent.push({ kind, text }); return { delivered: true }; };
  const brief = brief300();
  assert.equal((await B.runNudge({ brief, now: NOW, deliver })).fired, null);            // off
  assert.equal(sent.length, 0);

  B.setBriefConfig({ nudges: { enabled: true, maxPerDay: 2, muted: ['downloads'] } });
  assert.equal((await B.runNudge({ brief, now: new Date(2026, 11, 3, 23, 30).getTime(), deliver })).reason, 'quiet hours');
  const a = await B.runNudge({ brief, now: NOW, deliver }); assert.equal(a.fired.kind, 'screen');
  const b = await B.runNudge({ brief, now: NOW, deliver }); assert.equal(b.fired.kind, 'late');
  const c = await B.runNudge({ brief, now: NOW, deliver }); assert.match(c.reason, /already sent 2/);   // cap reached
  assert.deepEqual(sent.map((x) => x.kind), ['screen', 'late']);                        // downloads was muted
  const next = await B.runNudge({ brief, now: NOW + 86400_000, deliver }); assert.equal(next.fired.kind, 'screen');   // new day resets
});

test('nudge wording is a soft offer, never a command or a guilt trip', () => {
  const texts = B.candidateNudges({ brief: brief300(), cfg: B.briefConfig(), todayMs: 6 * H, now: NOW }).map((n) => n.text);
  assert.ok(texts.length >= 3);
  for (const t of texts) { assert.match(t, /\?|like|whenever|can/i); assert.doesNotMatch(t, /stop now|you must|too much|addict|waste/i); }
});

test('generateBrief saves the last brief but does not mark the scheduled one done', async () => {
  B.setBriefConfig({ enabled: true, time: '08:00' });
  const brief = await B.generateBrief({ now: NOW, deps: { activity: () => yesterday(30), downloads: () => ({ ok: true, files: 1, mb: 1, older30: 0, oldInstallers: 0, oldInstallersMb: 0, biggest: [] }), alarms: async () => [], tasks: async () => [] } });
  assert.equal(brief.ok, true); assert.equal(B.lastBrief().day, brief.day);
  assert.equal(B.briefDue({ now: NOW }), true);                    // viewing it on demand does not use up the morning delivery
  await B.generateBrief({ now: NOW, markScheduled: true, deps: { activity: () => yesterday(30), downloads: () => ({ ok: false }), alarms: async () => [], tasks: async () => [] } });
  assert.equal(B.briefDue({ now: NOW }), false);
});
