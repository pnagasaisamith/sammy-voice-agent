// The instant lane's pure parsers: Hinglish/casual phrasing, searches, and no-model answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCommand, parseSearch, instantAnswer, splitChain } from '../agent/v3/quick.js';

test('Hinglish and casual phrasing normalise to plain commands', () => {
  const cases = {
    'youtube kholo': 'open youtube', 'notepad khol do': 'open notepad', 'whatsapp open karo': 'open whatsapp',
    'arijit singh ka gaana chalao': 'play arijit singh', 'kesariya bajao': 'play kesariya', 'lofi music laga do': 'play lofi',
    'awaaz badhao': 'volume up', 'awaaz kam karo': 'volume down', 'gaana roko': 'pause', 'agla gaana': 'next',
    'biryani recipe search karo': 'search biryani recipe', 'youtube pe lofi dhundo': 'search lofi on youtube',
    'open youtube': 'open youtube', 'play kesariya': 'play kesariya', 'notepad band karo': 'close notepad', 'gaana band karo': 'pause',
  };
  for (const [i, o] of Object.entries(cases)) assert.equal(normalizeCommand(i), o, i);
});

test('searches: engine and query from every common phrasing', () => {
  const c = [
    ['search cats on google', 'google', 'cats'], ['google weather in hyderabad', 'google', 'weather in hyderabad'],
    ['search lofi on youtube', 'youtube', 'lofi'], ['open youtube and search lofi beats', 'youtube', 'lofi beats'],
    ['open amazon and search headphones', 'amazon', 'headphones'], ['search flipkart for iphone 15', 'flipkart', 'iphone 15'],
    ['look up black holes on wikipedia', 'wikipedia', 'black holes'], ['search for best laptops', 'google', 'best laptops'],
  ];
  for (const [s, e, q] of c) { const r = parseSearch(s); assert.ok(r, s); assert.equal(r.engine, e, s); assert.equal(r.query, q, s); }
  for (const s of ['open youtube', 'play kesariya', 'volume up', 'what is the time']) assert.equal(parseSearch(s), null, s);
});

test('time, date and arithmetic are answered without a model', () => {
  const now = new Date(2026, 11, 3, 14, 5);
  assert.match(instantAnswer('what time is it', now), /2:05/);
  assert.match(instantAnswer('kitne baje hai', now), /2:05/);
  assert.match(instantAnswer("what's the date", now), /3 December,? 2026/);
  assert.match(instantAnswer('what day is it', now), /Thursday/);
  assert.match(instantAnswer('what is 25 times 4', now), /= 100\./);
  assert.match(instantAnswer('12 divided by 5', now), /= 2\.4\./);
  assert.equal(instantAnswer('245 into 18 kitna hota hai', now), '245 × 18 = 4,410.');
  assert.match(instantAnswer('kitne baje hai', now), /^Abhi .* hue hain\.$/);
  assert.match(instantAnswer('what time is it', now), /^It's /);
  assert.match(instantAnswer('aaj kya date hai', now), /^Aaj .*2026 hai\.$/);
  for (const s of ['what is the capital of france', 'open notepad', '5 divided by 0']) assert.equal(instantAnswer(s, now), null, s);
});
test('"search X and play the first one" is just "play X"', () => {
  assert.equal(normalizeCommand('open youtube and search lofi then play the first video'), 'play lofi');
  assert.equal(normalizeCommand('search kesariya on youtube and play the first one'), 'play kesariya');
});

test('joined commands split only where a new command starts', () => {
  assert.deepEqual(splitChain('open notepad and set volume to 30'), ['open notepad', 'set volume to 30']);
  assert.deepEqual(splitChain('pause then open whatsapp'), ['pause', 'open whatsapp']);
  assert.deepEqual(splitChain('open youtube, play kesariya and full screen'), ['open youtube', 'play kesariya', 'full screen']);
  assert.equal(splitChain('play tom and jerry'), null);
  assert.equal(splitChain('search rock and roll history'), null);
});

test('Hinglish chains split on aur / phir even though the verb comes last', () => {
  assert.deepEqual(splitChain('calculator kholo aur volume 30 kar do'), ['calculator kholo', 'volume 30 kar do']);
  assert.deepEqual(splitChain('volume 50 kar do phir notepad kholo').map(normalizeCommand), ['volume 50 kar do', 'open notepad']);
  assert.deepEqual(splitChain('notepad kholo uske baad awaaz kam karo').map(normalizeCommand), ['open notepad', 'volume down']);
});
test('a request in English letters gets a video titled in English letters when one is in the top three', async () => {
  const { pickVideo } = await import('../agent/v3/quick.js');
  const found = [{ id: 'a', name: 'तुम ही हो आशिकी 2 पूरा गाना' }, { id: 'b', name: 'Tum Hi Ho - Aashiqui 2 | Arijit Singh' }];
  assert.equal(pickVideo(found, 'arijit singh tum hi ho').id, 'b');
  assert.equal(pickVideo(found, 'तुम ही हो').id, 'a');
  assert.equal(pickVideo([{ id: 'a', name: 'तुम ही हो' }], 'tum hi ho').id, 'a');
  assert.equal(pickVideo([], 'x'), null);
});

test('timers are timers: never "play …", never a mute', async () => {
  const { detectActions } = await import('../agent/actionEngine.js');
  assert.equal(normalizeCommand('1 minute ka timer laga do'), 'set a timer for 1 minute');
  assert.equal(normalizeCommand('10 second ka timer lagao'), 'set a timer for 10 seconds');
  assert.equal(normalizeCommand('2 ghante ka timer'), 'set a timer for 2 hours');
  assert.equal(normalizeCommand('kal 6 baje ka alarm laga do'), 'kal 6 baje ka alarm laga do');
  assert.deepEqual(detectActions('5 minute timer').map((x) => x.action.id).filter((id) => id === 'mute'), []);
  assert.equal(normalizeCommand('kesariya laga do'), 'play kesariya');
});

test('"screenshot le lo" is a screenshot', () => {
  for (const s of ['screenshot le lo', 'screenshot lo', 'ek screenshot le lo', 'ss le lo']) assert.equal(normalizeCommand(s), 'take a screenshot', s);
});

test('Telugu in English letters: the everyday commands', async () => {
  const { parseRadio } = await import('../agent/v3/radio.js');
  const cases = {
    'notepad open cheyyi': 'open notepad', 'calculator teruvu': 'open calculator', 'volume 30 pettu': 'set volume to 30',
    'sound tagginchu': 'volume down', 'volume penchu': 'volume up',
    // As Whisper writes them (full stop, question forms, spellings): "Sound koncham penchava." was heard live.
    'Sound koncham penchava.': 'volume up', 'Sound kancham penchava.': 'volume up', 'koncham sound penchava': 'volume up',
    'sound tagginchava?': 'volume down', 'volume takkuva cheyava': 'volume down', 'notepad open cheyava': 'open notepad',
    'What is the price of Bitcoin?': 'What is the price of Bitcoin?','paata aapu': 'pause', 'next paata': 'next',
    'kesariya play cheyyi': 'play kesariya', 'arijit singh songs pettu': 'play arijit singh', 'youtube lo lofi search cheyyi': 'search lofi on youtube',
    'notepad close cheyyi': 'close notepad', 'screenshot teeyi': 'take a screenshot', '5 nimishala timer pettu': 'set a timer for 5 minutes',
  };
  for (const [s, want] of Object.entries(cases)) assert.equal(normalizeCommand(s), want, s);
  assert.deepEqual(splitChain('notepad open cheyyi mariyu volume 30 pettu').map(normalizeCommand), ['open notepad', 'set volume to 30']);
  assert.match(instantAnswer('time entha'), /^It's /);
  assert.deepEqual(parseRadio('wifi on cheyyi'), { device: 'wifi', state: 'on' });
  assert.deepEqual(parseRadio('bluetooth aapeyyi'), { device: 'bluetooth', state: 'off' });
});
