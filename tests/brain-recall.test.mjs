import test from 'node:test';
import assert from 'node:assert/strict';
import { recallAnswer, foreignReply } from '../agent/v3/brain.js';

const now = 1_000_000_000;
const turns = [
  { goal: 'open notepad', summary: 'Opened Notepad.', ok: true, at: now - 600_000 },
  { goal: 'play alfaaz', summary: 'Playing Alfaaz on YouTube.', ok: true, at: now - 300_000 },
  { goal: 'open google.com', summary: 'Opened google.com.', ok: true, at: now - 120_000 },
  { goal: 'which song is playing', summary: 'Playing now: Alfaaz.', ok: true, at: now - 60_000 },
  { goal: 'how much battery do I have', summary: 'Battery is at 59%.', ok: true, at: now - 30_000 },
];

// "what did I open last" was answered "I cannot know it" (2026-12-07): the model only saw the last 3 turns, all questions.
test('what was opened or played last comes from Sammy\'s own record', () => {
  assert.match(recallAnswer('what did I open last', turns, now), /open google\.com.*2 minutes ago/);
  assert.match(recallAnswer('what did you play before?', turns, now), /play alfaaz/);
  assert.match(recallAnswer('which song did you play last', turns, now), /play alfaaz/);
  assert.match(recallAnswer('what did I search last', turns, now), /haven't searched/);
});

// The user's real, polite phrasing (data/training/learned.jsonl, 2026-12-07): matched by what Sammy said it did.
test('polite requests are recalled from Sammy\'s own reply', () => {
  const real = [
    { goal: 'can you please open Sammy browser?', summary: 'Opened Sammy Browser.', ok: true, at: now - 900_000 },
    { goal: 'Can you play this Banjaram etheera song on YouTube? Fullscreen please.', summary: 'Playing Banjaram Etheera on YouTube, full screen.', ok: true, at: now - 400_000 },
    { goal: 'what is on my screen', summary: 'You are watching a video.', ok: true, at: now - 100_000 },
  ];
  assert.match(recallAnswer('what did you play last', real, now), /Banjaram/);
  assert.match(recallAnswer('what did I open last', real, now), /Sammy browser/);
  // A request that failed was never done.
  assert.match(recallAnswer('what did you play last', [...real, { goal: 'play xyz', summary: 'I could not find that.', ok: false, at: now - 10_000 }], now), /Banjaram/);
});

test('ordinary questions and requests are not recall questions', () => {
  for (const s of ['open notepad', 'which song is playing', 'what is on my screen', 'can you open the last tab', 'play the last song again']) {
    assert.equal(recallAnswer(s, turns, now), null, s);
  }
});

// Speech-to-text noise "Pense a mi." got "¿En qué puedo ayudarte hoy?" (2026-12-07).
test('a reply in another language to noise is caught', () => {
  assert.equal(foreignReply('Pense a mi.', '¿En qué puedo ayudarte hoy?'), true);
  assert.equal(foreignReply('Hi, how are you?', "I'm doing great, ready to help."), false);
  assert.equal(foreignReply('play despacito by Luis Fonsi', 'Playing Despacito.'), false);
  assert.equal(foreignReply('who sang Beyoncé songs', 'Beyoncé sang Halo.'), false);
  assert.equal(foreignReply('who scored for france', 'Kylian Mbappé scored twice.'), false);
  assert.equal(foreignReply('where can I get coffee', 'There is a café near Banjara Hills.'), false);
  assert.equal(foreignReply('Pense a mi.', 'Claro, estoy aquí para ayudarte, qué necesitas.'), true);
});
