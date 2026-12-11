// A preview or test copy of the server must never take the microphone; the real one retries if the lock is held.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { isPrimarySammy } from '../agent/v3/primary.js';

test('only the usual port is the real Sammy', () => {
  assert.equal(isPrimarySammy(8787, {}), true);
  assert.equal(isPrimarySammy(8788, {}), false);
  assert.equal(isPrimarySammy(8791, {}), false);
  assert.equal(isPrimarySammy(9000, { SAMMY_MAIN_PORT: '9000' }), true);
});

test('a copy on another port does not take the listening lock', { skip: process.platform !== 'win32' }, async () => {
  process.env.SAMMY_WAKE_LOCK_PORT = '8993';
  delete process.env.SAMMY_WAKE;
  const { startWakeDaemon, stopWakeDaemon } = await import('../voice/wakeDaemon.js');
  const r = await startWakeDaemon({ port: 8788 });
  assert.deepEqual(r, { started: false, why: 'only the main Sammy listens' });
  const s = net.createServer();                      // the lock is still free
  await new Promise((res, rej) => { s.once('error', rej); s.listen(8993, '127.0.0.1', res); });
  const busy = await startWakeDaemon({ port: 8787, retryMs: 60_000 });
  assert.equal(busy.why, 'another Sammy is already listening');
  stopWakeDaemon();
  s.close();
});
