// Phase 19: barge-in in the REAL public/browser-voice.js — speech starts, loud sustained mic frames cancel it and open the
// no-wake-word follow-up window. Run with stubbed browser globals (no real mic / speakers: this proves the logic and the call to
// speechSynthesis.cancel(), not that a room's echo stays under the threshold).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../public/browser-voice.js', import.meta.url), 'utf8');

async function load() {
  const win = {}; const calls = { cancel: 0, spoken: [] };
  let keydown = null;
  const ctx = {
    window: win,
    document: { getElementById: () => null, addEventListener: (ev, f) => { if (ev === 'keydown') keydown = f; } },
    sessionStorage: { getItem: () => '1', setItem() {} },
    speechSynthesis: { speaking: true, cancel() { calls.cancel++; }, speak(u) { calls.spoken.push(u.text); } },
    SpeechSynthesisUtterance: class { constructor(t) { this.text = t; } },
    fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
    navigator: {}, setInterval: () => 0, clearTimeout() {}, setTimeout: () => 0, btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
  };
  win.speechSynthesis = ctx.speechSynthesis;
  win.shell = { settings: () => Promise.resolve({ speakReplies: true }), onSettings() {}, setSetting() {}, panel() {} };
  vm.createContext(ctx); vm.runInContext(src, ctx);
  await new Promise((r) => setImmediate(r));     // let settings() resolve
  return { v: win.__sammyVoice, win, calls, keydown: () => keydown };
}
const frame = (amp) => new Float32Array(1024).fill(amp);

test('4 sustained loud frames while Sammy is speaking cancel the speech and open the follow-up window', async () => {
  const { v, win, calls } = await load();
  v.speak('The weather today is thirty degrees and sunny with a light breeze.');
  assert.equal(v.isSpeaking(), true);
  const before = calls.cancel;                    // speak() itself cancels any earlier utterance
  for (let i = 0; i < 3; i++) v.onFrame(frame(0.3));
  assert.equal(v.isSpeaking(), true, 'three frames (a click or cough) must not interrupt');
  v.onFrame(frame(0.3));
  assert.equal(v.isSpeaking(), false);
  assert.equal(calls.cancel, before + 1, 'speechSynthesis.cancel() was called exactly once by the barge-in');
  assert.equal(win.__sammyBargeWhy, 'voice');
  assert.equal(v.followOpen(), true, 'no wake word needed for the next 8 s');
});

test('a quiet room / echo-level audio never interrupts, and a gap resets the count', async () => {
  const { v, calls } = await load();
  v.speak('Reading your calendar for tomorrow, you have two meetings and a dentist appointment.');
  const before = calls.cancel;
  for (let i = 0; i < 20; i++) v.onFrame(frame(0.02));                 // below the 0.06 floor
  for (let i = 0; i < 3; i++) v.onFrame(frame(0.3));
  v.onFrame(frame(0.01));                                              // silence resets
  for (let i = 0; i < 3; i++) v.onFrame(frame(0.3));
  assert.equal(v.isSpeaking(), true); assert.equal(calls.cancel, before);
});

test('Esc interrupts speech too, and does nothing when Sammy is silent', async () => {
  const { v, calls, keydown } = await load();
  const k = keydown(); assert.ok(k, 'an Escape handler is registered');
  const c0 = calls.cancel; k({ key: 'Escape' }); assert.equal(calls.cancel, c0, 'silent: nothing to cancel');
  v.speak('Here is a fairly long answer that is still being read out loud right now.');
  const c1 = calls.cancel; k({ key: 'Escape' });
  assert.equal(v.isSpeaking(), false); assert.equal(calls.cancel, c1 + 1);
});
