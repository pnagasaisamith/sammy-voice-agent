import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-sup-'));
process.env.SAMMY_STARTUP_DIR = path.join(tmp, 'Startup'); process.env.SAMMY_SUPERVISOR_LOG = path.join(tmp, 'sup.log');
const S = await import('../scripts/sammy-supervisor.mjs');

test('startup entry: hidden-window script, installs and removes one file only', () => {
  const v = S.vbsContent('C:\\n\\node.exe', 'C:\\s\\sup.mjs');
  assert.match(v, /Run """C:\\n\\node.exe"" ""C:\\s\\sup.mjs""", 0, False/);
  assert.throws(() => S.vbsContent('a"b', 'c'));
  const f = S.installStartup(); assert.ok(fs.existsSync(f)); assert.equal(path.basename(f), 'Sammy Supervisor.vbs');
  S.removeStartup(); assert.ok(!fs.existsSync(f)); assert.doesNotThrow(() => S.removeStartup());
});

test('crash → restart → give up after repeated crashes, reported in plain words', async () => {
  const kids = [], said = [];
  const spawnFn = () => { const c = new EventEmitter(); c.kill = () => {}; kids.push(c); return c; };
  const dog = S.makeServerWatchdog({ spawnFn, report: (m) => said.push(m), probe: async () => true, policy: { baseDelayMs: 5, maxCrashes: 3 } });
  dog.run(); assert.equal(kids.length, 1);
  kids[0].emit('exit', 1, null); assert.match(said.at(-1), /restarting/);
  await new Promise((r) => setTimeout(r, 40)); assert.equal(kids.length, 2, 'restarted');
  kids[1].emit('exit', 1, null); await new Promise((r) => setTimeout(r, 60)); assert.equal(kids.length, 3);
  kids[2].emit('exit', 1, null); assert.match(said.at(-1), /gave up/); assert.equal(dog.status().gaveUp, true);
  await new Promise((r) => setTimeout(r, 40)); assert.equal(kids.length, 3, 'no more restarts after giving up');
  const ok = new EventEmitter(); ok.kill = () => {};
  dog.stop();
});
