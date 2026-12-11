import test from 'node:test';
import assert from 'node:assert/strict';
import { createListenState } from '../voice/listenState.js';
import { trayModel, dotBitmap, STATE_COLOR, statusText } from '../electron/trayState.mjs';

const noon = new Date(2026, 0, 5, 12, 0);
const ids = (m) => m.items.map((i) => i.id).filter(Boolean);

test('tray colour tracks the real mic state: grey -> yellow -> green -> orange -> red', () => {
  const ls = createListenState();
  assert.deepEqual(trayModel(ls.snapshot({ date: noon })).color, STATE_COLOR.off);
  ls.answerConsent({ startWithWindows: false, listen: true });
  assert.deepEqual(trayModel(ls.snapshot({ date: noon })).color, STATE_COLOR.not_listening);   // allowed but no page mic: not green
  ls.report(true);
  assert.deepEqual(trayModel(ls.snapshot({ date: noon })).color, STATE_COLOR.listening);
  ls.pause(3_600_000);
  assert.deepEqual(trayModel(ls.snapshot({ date: noon })).color, STATE_COLOR.paused);
  ls.resume(); ls.micOff(true);
  assert.deepEqual(trayModel(ls.snapshot({ date: noon })).color, STATE_COLOR.mic_off);
});

test('menu offers pause / mic-off / quiet hours, and swaps to resume / mic-on when they are active', () => {
  const ls = createListenState(); ls.answerConsent({ startWithWindows: false, listen: true });
  let m = trayModel(ls.snapshot({ date: noon }));
  assert.deepEqual(ids(m).slice(0, 5), ['status', 'pause1h', 'micoff', 'quiet', 'show']);
  ls.pause(3_600_000); m = trayModel(ls.snapshot({ date: noon }));
  assert.ok(ids(m).includes('resume') && !ids(m).includes('pause1h'));
  ls.resume(); ls.micOff(true); m = trayModel(ls.snapshot({ date: noon }));
  assert.equal(m.items.find((i) => i.id === 'resume').label, 'Turn the mic on'); assert.ok(!ids(m).includes('micoff'));
  ls.setQuiet({ enabled: true }); assert.equal(trayModel(ls.snapshot({ date: noon })).items.find((i) => i.id === 'quiet').checked, true);
});

test('running tasks are listed with Show me and Stop; waiting ones are marked; list is capped', () => {
  const ls = createListenState();
  const tasks = Array.from({ length: 7 }, (_, i) => ({ goal: `research phones ${i}`, state: i === 1 ? 'waiting' : 'running', missionId: `m${i}` }));
  const m = trayModel(ls.snapshot({ date: noon }), tasks);
  assert.equal(ids(m).filter((i) => i.startsWith('stop:')).length, 5);
  assert.ok(m.items.some((i) => /waiting\) — Show me/.test(i.label || '')));
  assert.match(m.tooltip, /7 tasks running/);
  assert.ok(m.tooltip.length <= 120);
});

test('first-run text says "not asked yet"; the dot bitmap is a BGRA circle with a transparent corner', () => {
  assert.match(statusText(createListenState().snapshot({ date: noon })), /not asked yet/);
  const b = dotBitmap([10, 20, 30]);
  assert.equal(b.length, 16 * 16 * 4);
  assert.equal(b[3], 0);                                   // corner transparent
  const mid = (8 * 16 + 8) * 4; assert.deepEqual([...b.subarray(mid, mid + 4)], [30, 20, 10, 255]);   // centre opaque, BGRA order
});
