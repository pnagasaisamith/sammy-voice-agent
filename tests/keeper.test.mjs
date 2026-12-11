import test from 'node:test';
import assert from 'node:assert/strict';
import { createKeeper, createStarter } from '../launcher/sammy-launcher.mjs';

test('no second copy is started while the first is still booting', () => {
  let t = 0, spawned = 0, child;
  const start = createStarter({ spawn: () => { spawned++; return (child = { pid: spawned, exitCode: null, signalCode: null }); }, graceMs: 1000, now: () => t });
  assert.equal(start(), true);
  t = 500; assert.equal(start(), false); assert.equal(spawned, 1);
  child.exitCode = 1; assert.equal(start(), true, 'one that exited is replaced at once');
  t = 2000; assert.equal(start(), true, 'one stuck past the grace time is replaced');
  assert.equal(spawned, 3);
});

// The user asked for Sammy to be there 24/7 without starting it from PowerShell (2026-12-07).
test('Sammy is started again only after it has been down for two checks in a row', async () => {
  let up = true, starts = 0;
  const check = createKeeper({ isUp: async () => up, start: () => { starts++; } });
  await check(); assert.equal(starts, 0);
  up = false; await check(); assert.equal(starts, 0, 'one miss may be a restart in progress');
  up = true; await check(); up = false; await check(); assert.equal(starts, 0, 'the count starts over once it answers');
  await check(); assert.equal(starts, 1);
  await check(); assert.equal(starts, 1, 'a start is given time before another');
});