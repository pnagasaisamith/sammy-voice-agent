// A phone signed in by the always-on LAUNCHER must be recognised by Sammy's phone BRIDGE (a different process).
//
// The bug this guards: each process kept the paired-phone list in its own memory. After "Sign in" on the launcher the phone got a
// cookie, but the bridge never saw it, answered 401 and the login screen came back with no error message at all.
// Here the "second process" is simulated by a fresh copy of the module (own memory, same file) loaded with a query string.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-share-'));
process.env.SAMMY_REMOTE_STATE = path.join(dir, 'devices.json');
process.env.SAMMY_REMOTE_ACCOUNT = path.join(dir, 'account.json');

const launcher = await import('../agent/v3/remoteApp.js?launcher');
const bridge = await import('../agent/v3/remoteApp.js?bridge');

test('a phone signed in by one process is recognised by the other, in both directions', () => {
  assert.equal(bridge.listDevices().length, 0);                       // bridge loads (and caches) the empty list first, like a running server
  const d = launcher.addDevice('My phone');
  assert.ok(bridge.verifyDevice(d.cookie), 'the bridge must see the phone the launcher just signed in');
  const e = bridge.addDevice('Second phone');
  assert.ok(launcher.verifyDevice(e.cookie), 'and the other way round');
  assert.ok(launcher.verifyDevice(d.cookie) && bridge.verifyDevice(e.cookie), 'neither process loses the other one\'s phone');
  assert.equal(bridge.listDevices().length, 2);
});

test('removing a phone in one process takes effect in the other', () => {
  const d = launcher.addDevice('Lost phone');
  assert.ok(bridge.verifyDevice(d.cookie));
  assert.equal(bridge.revokeDevice(d.id), true);
  assert.equal(launcher.verifyDevice(d.cookie), null, 'a revoked phone is refused by the process that did not revoke it');
});

test('a cookie that was never issued is still refused', () => {
  assert.equal(bridge.verifyDevice('0123456789abcdef.' + 'x'.repeat(43)), null);
  assert.equal(bridge.verifyDevice(''), null);
});
