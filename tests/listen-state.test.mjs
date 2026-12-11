// Phase 18.4/18.5: the mic-light / pause / quiet-hours / consent state machine (voice/listenState.js) and its HTTP routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import express from 'express';
import { createListenState, inQuietHours, REPORT_FRESH_MS } from '../voice/listenState.js';
import { mountListenRoutes } from '../voice/listenRoutes.js';

const mk = () => { let t = 1_000_000; const clock = { now: () => t, advance: (ms) => { t += ms; } }; return { clock, ls: createListenState({ now: clock.now }) }; };
const noon = new Date(2026, 0, 5, 12, 0), night = new Date(2026, 0, 5, 23, 30), early = new Date(2026, 0, 5, 6, 0);

test('first run: nothing listens until the user says yes to both questions', () => {
  const { ls } = mk();
  let s = ls.snapshot({ date: noon });
  assert.equal(s.allowed, false); assert.equal(s.state, 'off'); assert.equal(s.consent.asked, false); assert.equal(s.consent.startWithWindows, false);
  s = ls.answerConsent({ startWithWindows: false, listen: false });          // "no" is remembered, not asked again
  assert.equal(s.consent.asked, true); assert.equal(s.allowed, false); assert.equal(s.reason, 'declined');
  s = ls.answerConsent({ startWithWindows: 'yes', listen: 1 });              // only a real `true` counts
  assert.equal(s.consent.listen, false); assert.equal(s.consent.startWithWindows, false);
  s = ls.answerConsent({ startWithWindows: true, listen: true });
  assert.equal(s.allowed, true);
});

test('honest mic light: allowed is not listening until a page reports its mic is really open, and it goes stale', () => {
  const { ls, clock } = mk();
  ls.answerConsent({ startWithWindows: false, listen: true });
  assert.equal(ls.snapshot({ date: noon }).state, 'not_listening');
  ls.report(true); assert.equal(ls.snapshot({ date: noon }).state, 'listening');
  clock.advance(REPORT_FRESH_MS + 1); assert.equal(ls.snapshot({ date: noon }).state, 'not_listening');   // page stopped reporting: no green light
  ls.report(true); ls.report(false); assert.equal(ls.snapshot({ date: noon }).state, 'not_listening');
});

test('pause 1 h blocks the mic and lifts by itself; mic off holds until turned on', () => {
  const { ls, clock } = mk();
  ls.answerConsent({ startWithWindows: false, listen: true }); ls.report(true);
  let s = ls.pause(3_600_000); assert.equal(s.state, 'paused'); assert.equal(s.allowed, false);
  clock.advance(3_600_001); ls.report(true); assert.equal(ls.snapshot({ date: noon }).state, 'listening');
  s = ls.micOff(true); clock.advance(10 * 3_600_000); ls.report(true);
  assert.equal(ls.snapshot({ date: noon }).state, 'mic_off');                 // does NOT expire
  assert.equal(ls.micOff(false).allowed, true);
});

test('quiet hours cross midnight and block the mic inside the window only', () => {
  const q = { enabled: true, start: '22:00', end: '07:00' };
  assert.equal(inQuietHours(q, night), true); assert.equal(inQuietHours(q, early), true); assert.equal(inQuietHours(q, noon), false);
  assert.equal(inQuietHours({ ...q, enabled: false }, night), false);
  assert.equal(inQuietHours({ enabled: true, start: 'bad', end: '07:00' }, night), false);
  const { ls } = mk(); ls.answerConsent({ startWithWindows: false, listen: true }); ls.setQuiet({ enabled: true, start: '22:00', end: '07:00' });
  assert.equal(ls.snapshot({ date: night }).state, 'quiet'); assert.equal(ls.snapshot({ date: noon }).allowed, true);
});

test('Sammy Browser has its own opt-in, so consent does not gate it but pause/mic-off/quiet do', () => {
  const { ls } = mk();
  assert.equal(ls.snapshot({ date: noon }).allowedBrowser, true);
  ls.micOff(true); assert.equal(ls.snapshot({ date: noon }).allowedBrowser, false);
});

test('state persists across restarts', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'listen-')), 'ls.json');
  const a = createListenState({ file }); a.answerConsent({ startWithWindows: true, listen: true }); a.micOff(true);
  const b = createListenState({ file }); const s = b.snapshot({ date: noon });
  assert.equal(s.consent.listen, true); assert.equal(s.micOff, true);
});

test('routes: consent/pause/report work on loopback, unknown action refused, non-loopback host refused', async () => {
  const app = express(); app.use(express.json()); const ls = createListenState(); mountListenRoutes(app, ls);
  const srv = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); }); const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, j: await r.json() }));
    assert.equal((await fetch(base + '/api/listen/state').then((r) => r.json())).state, 'off');
    assert.equal((await post('/api/listen/action', { action: 'consent', startWithWindows: false, listen: true })).j.allowed, true);
    await post('/api/listen/report', { active: true });
    assert.equal((await fetch(base + '/api/listen/state').then((r) => r.json())).state, 'listening');
    assert.equal((await post('/api/listen/action', { action: 'pause', ms: 60_000 })).j.state, 'paused');
    assert.equal((await post('/api/listen/action', { action: 'nope' })).status, 400);
    const evil = await new Promise((ok, no) => {   // fetch() cannot forge a Host header; node:http can
      const r = http.request({ host: '127.0.0.1', port: srv.address().port, path: '/api/listen/action', method: 'POST', headers: { host: 'evil.example.com', 'content-type': 'application/json' } }, (res) => { res.resume(); ok(res.statusCode); });
      r.on('error', no); r.end('{"action":"resume"}');
    });
    assert.equal(evil, 403);
  } finally { srv.closeAllConnections?.(); srv.close(); }
});
