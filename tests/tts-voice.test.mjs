import test from 'node:test';
import assert from 'node:assert/strict';
import { TTSController } from '../voice/tts.js';
import { createPlayer } from '../voice/player.js';

const fakePlayer = (log) => ({ play: async (f) => { log.push(['play', f]); return true; }, say: async (t) => { log.push(['say', t]); return true; }, stop() {}, warm() {} });

// Sammy was silent for as long as Microsoft's service answered 403 (2026-12-09).
test('when the online voice refuses, the Windows voice says the reply, and the service is not asked again for a while', async () => {
  let t = 0, asked = 0;
  const log = [], problems = [];
  const tts = new TTSController({ generate: async () => { asked++; throw new Error('Unexpected server response: 403'); }, player: fakePlayer(log), now: () => t, retryMs: 1000 });
  tts.onProblem = (m) => problems.push(m);
  await tts.speak("It's done.");
  await tts.speak('Second reply.');
  assert.deepEqual(log, [['say', "It's done."], ['say', 'Second reply.']]);
  assert.equal(asked, 1);
  assert.equal(problems.length, 1);
  t = 2000; await tts.speak('Third reply.');
  assert.equal(asked, 2, 'tried again after the wait');
});

test('a working online voice is played, and one that hangs is given up on', async () => {
  const log = [];
  await new TTSController({ generate: async () => 'C:/nowhere/a.mp3', player: fakePlayer(log) }).speak('Hello.');
  await new TTSController({ generate: () => new Promise(() => {}), player: fakePlayer(log), generateTimeoutMs: 50 }).speak('Slow one.');
  assert.deepEqual(log, [['play', 'C:/nowhere/a.mp3'], ['say', 'Slow one.']]);
});

test('one player process speaks reply after reply (silent output)', { skip: process.platform !== 'win32', timeout: 60_000 }, async () => {
  const p = createPlayer({ silent: true });
  try {
    assert.equal(await p.say('first'), true);
    const pid = p.pid();
    const t = Date.now();
    assert.equal(await p.say('second, with "quotes" and $(Get-Date)'), true);
    assert.ok(Date.now() - t < 900, `second reply took ${Date.now() - t} ms`);
    assert.equal(p.pid(), pid, 'same process');
    assert.equal(await p.play('C:/nowhere/missing.mp3'), false, 'a file that cannot play is reported, not ignored');
    assert.equal(await p.say('third'), true, 'still usable after a failure');
  } finally { p.close(); }
});
