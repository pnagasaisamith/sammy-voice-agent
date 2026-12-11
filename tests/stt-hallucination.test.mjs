// Whisper invents subtitle credits from noise; those must never reach the planner (seen live: 137 s of unrelated actions).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isGarbage } from '../voice/stt.js';

test('subtitle/credit hallucinations are rejected; real commands pass', () => {
  for (const t of ['Sous-titrage Société Radio-Canada', 'Sous-titres réalisés para la communauté d\'Amara.org', 'Thanks for watching!', 'Subtitles by the Amara.org community'])
    assert.equal(isGarbage(t), true, t);
  for (const t of ['Open Google.', 'Open Google bird.', 'play arijit singh on youtube', 'volume up'])
    assert.equal(isGarbage(t), false, t);
});

test('looping output from background audio is rejected (real false wakes, 2026-12-06)', () => {
  for (const t of ['Sveik, Sveik, Sveik, Sveik, Sveik.', 'Ats and services are available. Ats and services are available. Ats and services are available.',
    'Sashim, who was allowing our trip? Sashim, who was allowing our trip? Sashim, who was allowing our trip?'])
    assert.equal(isGarbage(t), true, t);
  for (const t of ['play play date song', 'next next', 'open notepad and type hello hello', 'volume up, volume up'])
    assert.equal(isGarbage(t), false, t);
});