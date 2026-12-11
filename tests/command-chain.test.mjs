// Several commands in one breath: all of them are kept apart and none is cut off after the fourth. Pure parsing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { commandSentences, isCommandChain, stepsFor, runSteps } from '../agent/v3/chain.js';
import { splitChain, quickable } from '../agent/v3/quick.js';

test('sentences that each start like a command become separate steps', () => {
  assert.deepEqual(commandSentences('Open Chrome. Go to YouTube. Play a song.'), ['Open Chrome', 'Go to YouTube', 'Play a song']);
  assert.deepEqual(commandSentences('What is the battery? And then tell me the time.'), ['What is the battery', 'tell me the time']);
  assert.equal(commandSentences('open notepad'), null);
  assert.equal(commandSentences('Open notepad. I told him yesterday.'), null);
  assert.equal(isCommandChain('Spotify, YouTube, Netflix, Discord, Telegram'), false, 'a list overheard from a video stays quiet');
});

test('more than four joined steps are still split', () => {
  assert.equal(splitChain('open calculator then open notepad then open paint then open settings then open chrome then open edge').length, 6);
});

test('longer requests are walked step by step; one-thing sentences are left alone', () => {
  const steps = (s) => stepsFor(s, splitChain);
  assert.deepEqual(steps('Open notepad. Type hello. Save it.'), ['Open notepad', 'Type hello', 'Save it']);
  assert.deepEqual(steps('open calculator then open notepad then increase the volume'), ['open calculator', 'open notepad', 'increase the volume']);
  assert.deepEqual(steps('open youtube and play lofi and make it full screen and set volume to 30'),
    ['open youtube', 'play lofi and make it full screen', 'set volume to 30']);
  for (const one of ['open amazon and search headphones', 'play tom and jerry', 'search for lofi then play the first one',
    'send a message to mom saying eat then sleep', 'remember that I wake up then go for a run', 'what is the time']) {
    assert.equal(steps(one), null, one);
  }
});

test('steps run in order and stop at a failure, saying what was left', async () => {
  const ran = [];
  const ok = await runSteps(['open notepad', 'type hello'], async (p) => { ran.push(p); return { handled: true, ok: true, message: p + ' done.' }; }, async () => {});
  assert.deepEqual(ran, ['open notepad', 'type hello']);
  assert.equal(ok.message, 'open notepad done. type hello done.');
  ran.length = 0;
  const bad = await runSteps(['open xyz', 'type hello', 'save it'], async (p) => { ran.push(p); return { handled: true, ok: false, message: 'Could not open it.' }; }, async () => {});
  assert.deepEqual(ran, ['open xyz']);
  assert.match(bad.message, /Not done yet: type hello, save it\./);
});

test('a chain the instant lane cannot finish is refused before its first step runs', () => {
  assert.equal(quickable('Play a song', false), false);
  assert.equal(quickable('play it again', false), false);
  assert.equal(quickable('play kesariya', false), true);
});
