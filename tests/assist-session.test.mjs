import test from 'node:test';
import assert from 'node:assert/strict';
import { createAssistSession, isEndPhrase } from '../electron/assistSession.mjs';

const mk = () => { let t = 0; const s = createAssistSession({ now: () => t, silenceMs: 60_000 }); return { s, adv: (ms) => { t += ms; return t; } }; };

test('full flow: idle → seeing → listening → acting → listening → ended', () => {
  const { s } = mk();
  assert.equal(s.state, 'idle');
  assert.deepEqual(s.start(), [{ type: 'see' }]); assert.equal(s.state, 'seeing');
  const e = s.seen('An Instagram reel\nmore'); assert.equal(s.state, 'listening');
  assert.equal(e[0].text, 'I see: An Instagram reel');
  assert.deepEqual(s.hear('like it'), [{ type: 'do', text: 'like it' }]); assert.equal(s.state, 'acting');
  assert.deepEqual(s.taskDone(), [{ type: 'listen' }]); assert.equal(s.state, 'listening');
  assert.equal(s.hear("that's all")[0].type, 'end'); assert.equal(s.state, 'ended');
});

test('Esc cancels from any live state, and is a no-op when idle/ended', () => {
  const { s } = mk();
  assert.deepEqual(s.esc(), []);
  s.start(); assert.equal(s.esc()[0].reason, 'Esc'); assert.equal(s.state, 'ended');
  assert.deepEqual(s.esc(), []);
});

test('60 s of silence ends a listening session, but never while a task is running', () => {
  const { s, adv } = mk();
  s.start(); s.seen('x');
  assert.deepEqual(s.tick(adv(59_000)), []);
  assert.match(s.tick(adv(1_000))[0].reason, /silence/);
  const b = mk(); b.s.start(); b.s.seen('x'); b.s.hear('do a thing');
  assert.deepEqual(b.s.tick(b.adv(10 * 60_000)), [], 'acting is never timed out');
  b.s.taskDone(); assert.deepEqual(b.s.tick(b.adv(59_000)), [], 'silence clock restarts when the task finishes');
});

test('sentences spoken while acting are queued and run in order; hotkey again toggles off', () => {
  const { s } = mk(); s.start(); s.seen('x'); s.hear('one');
  assert.equal(s.hear('two')[0].type, 'queued');
  assert.deepEqual(s.taskDone(), [{ type: 'do', text: 'two' }]); assert.equal(s.state, 'acting');
  assert.equal(s.start()[0].type, 'end');
});

test('end phrases; empty speech and early speech are ignored', () => {
  for (const p of ["that's all", 'That is all.', 'ok stop', 'never mind', "that's it"]) assert.ok(isEndPhrase(p), p);
  for (const p of ['like that one', 'stop the music at the end of the song', '']) assert.ok(!isEndPhrase(p), p);
  const { s } = mk(); assert.deepEqual(s.hear('hello'), []); s.start(); assert.deepEqual(s.hear('hello'), [], 'not listening until the screen was seen');
  s.seen(''); assert.match(s.state, /listening/); assert.deepEqual(s.hear('  '), []);
});
