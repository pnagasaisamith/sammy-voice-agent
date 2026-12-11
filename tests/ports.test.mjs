import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_PORT as COMPANION_PORT } from '../agent/v3/companionHub.js';
import { LAUNCHER_PORT } from '../agent/v3/remote.js';
import { createLauncher } from '../launcher/sammy-launcher.mjs';

// Both were 8795: Sammy's server took the port, the "start Sammy from my phone" helper could never run, and the phone app
// showed "Could not reach the launcher on your laptop" (2026-12-07).
test('the phone launcher and the browser companion use different ports', () => {
  assert.notEqual(LAUNCHER_PORT, COMPANION_PORT);
  assert.match(createLauncher.toString(), new RegExp(`SAMMY_LAUNCHER_PORT \\|\\| ${LAUNCHER_PORT}\\b`));
});