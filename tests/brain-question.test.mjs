import test from 'node:test';
import assert from 'node:assert/strict';
import { isPlainQuestion } from '../agent/v3/brain.js';

// A plain question must be answered in words, never by opening or closing something ("what did I open last" opened the
// task switcher, 2026-12-07). Requests phrased politely are still requests.
test('plain questions are told apart from polite requests', () => {
  for (const s of ['what did I open last', 'which tab was that', 'what is on my screen', 'enti idi', 'kya chal raha hai']) assert.equal(isPlainQuestion(s), true, s);
  for (const s of ['can you open notepad?', 'open notepad', 'please close chrome', 'play alfaaz', 'how do I open settings']) assert.equal(isPlainQuestion(s), false, s);
});