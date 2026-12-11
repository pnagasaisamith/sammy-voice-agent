// "Hey Sammy" wake-phrase parsing in the REAL public/browser-voice.js, run with stubbed browser globals.
// Regression: Whisper writes "Hey, Sammy, open Instagram." (comma after the greeting) and the old
// parser only accepted "Hey Sammy" with no punctuation, so the usual transcript was silently ignored.
// This proves the parser only. It does not prove microphone capture, speech-to-text, or command execution.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../public/browser-voice.js', import.meta.url), 'utf8');
const win = {};
const ctx = {
  window: win,
  document: { getElementById: () => null, addEventListener() {} },
  sessionStorage: { getItem: () => '1', setItem() {} },
  speechSynthesis: { cancel() {}, speak() {} },
  fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
  navigator: {}, setInterval: () => 0, clearTimeout() {}, setTimeout: () => 0, btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
};
win.shell = { settings: () => Promise.resolve({}), onSettings() {}, setSetting() {}, panel() {} };
vm.createContext(ctx);
vm.runInContext(src, ctx);
const { parseWake } = win.__sammyVoice;

const cases = [
  ['Hey, Sammy, open Instagram.', 'open instagram'],
  ['Hey Sammy open instagram', 'open instagram'],
  ['Hi, Sammy. Open reels', 'open reels'],
  ['Okay, Sammy, like the reel', 'like the reel'],
  ['Hey Sam, open youtube', 'open youtube'],
  ['Hey there Sammy open google', 'open google'],
  ['Hey Sammie, play Shiddat on Hotstar', 'play shiddat on hotstar'],
  ['Hey Sunny open youtube', 'open youtube'],
];
for (const [said, cmd] of cases) {
  test(`wakes and extracts the command: ${said}`, () => {
    const p = parseWake(said);
    assert.equal(p.wake, true);
    assert.equal(p.command, cmd);
  });
}

test('a bare wake phrase wakes with no command (opens the follow-up window)', () => {
  for (const t of ['Hey Sammy.', 'Hey, Sammy!', 'Hey, Sam.']) { const p = parseWake(t); assert.equal(p.wake, true, t); assert.equal(p.command, '', t); }
});

test('ordinary speech does not wake it', () => {
  for (const t of ['open instagram', 'my friend Sam is here', 'the sunny day was nice and long today', 'hey there', '']) assert.equal(parseWake(t).wake, false, t);
});

test('a looping transcript collapses to one command', () => {
  assert.equal(parseWake('hey sammy open google hey sammy open google hey sammy open google').command, 'open google');
});

// ── Phase 19: Hinglish / Telugu-English, barge-in, echo guard ──
const { isStop, isEchoOf, pickLang, bargeStep } = win.__sammyVoice;

const multi = [
  ['Hey Sammy, paly veera veera', 'paly veera veera'],
  ['Hey Sammy, reel like karo', 'reel like karo'],
  ['Hey Sammy next song pettu', 'next song pettu'],
  ['Hey Sami, ee song play chey', 'ee song play chey'],
  ['hey sammi yaar volume kam karo', 'yaar volume kam karo'],
  ['हे सैमी रील लाइक करो', 'रील लाइक करो'],
  ['హే సామి నెక్స్ట్ సాంగ్ పెట్టు', 'నెక్స్ట్ సాంగ్ పెట్టు'],
];
for (const [said, cmd] of multi) {
  test(`multilingual wake: ${said}`, () => { const p = parseWake(said); assert.equal(p.wake, true); assert.equal(p.command, cmd); });
}

test('stop words in English, Hinglish and Telugu', () => {
  for (const s of ['stop', 'ruko', 'bas karo', 'chup', 'aapu', 'రుక్', 'रुको', 'ఆపు']) assert.equal(isStop(s), s !== 'రుక్', s);
});

test('echo guard: our own reply is ignored, a new command is not', () => {
  const said = 'Opening YouTube and playing your music now';
  assert.equal(isEchoOf('opening youtube and playing your music', said), true);
  assert.equal(isEchoOf('hey sammy next song', said), false);
  assert.equal(isEchoOf('ok', said), false);
});

test('reply language follows the script', () => {
  assert.equal(pickLang('Playing now'), 'en-IN');
  assert.equal(pickLang('ఇప్పుడు ప్లే చేస్తున్నాను'), 'te-IN');
  assert.equal(pickLang('अभी चला रहा हूँ'), 'hi-IN');
});

test('barge-in needs ~4 consecutive loud frames; a click or echo does not trigger it', () => {
  let n = 0, hit = false;
  for (const rms of [0.2, 0.01, 0.2, 0.2, 0.2]) { const b = bargeStep(n, rms, 0.01); n = b.count; hit = hit || b.barge; }
  assert.equal(hit, false);
  n = 0; for (const rms of [0.2, 0.2, 0.2, 0.2]) { const b = bargeStep(n, rms, 0.01); n = b.count; hit = b.barge; }
  assert.equal(hit, true);
  assert.equal(bargeStep(0, 0.03, 0.01).count, 0);        // quiet echo residue stays below the barge threshold
});
