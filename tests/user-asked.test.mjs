// agent/v3/systemActions.js userAskedFor: when the user's own words already ask for exactly this PC action, the planner
// path does not ask a second time (the user's rule, 2026-12-07). A call nobody asked for still asks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { userAskedFor, confirmFor } from '../agent/v3/systemActions.js';

test('closing an app the user named is not asked again', () => {
  assert.equal(userAskedFor('app_close', { app: 'notepad' }, 'notepad band karo'), true);
  assert.equal(userAskedFor('app_close', { app: 'notepad' }, 'Close Notepad please'), true);
  assert.equal(userAskedFor('app_close', { app: 'Calculator' }, 'calculator aur notepad dono band kar do'), true);
  assert.equal(userAskedFor('app_close', { app: 'chrome.exe' }, 'quit chrome'), true);
});

test('a close the user did not ask for still asks', () => {
  assert.equal(userAskedFor('app_close', { app: 'notepad' }, 'write a poem in notepad'), false, 'named but not asked to close');
  assert.equal(userAskedFor('app_close', { app: 'word' }, 'close notepad'), false, 'asked to close a different app');
  assert.equal(userAskedFor('app_close', { app: 'whatsapp' }, 'clean up my desktop'), false);
  assert.equal(userAskedFor('app_close', { app: '' }, 'close it'), false);
  assert.ok(confirmFor('app_close', { app: 'notepad' }), 'the question itself is unchanged for the cases that still ask');
});

test('Wi-Fi off only skips the question when the user said Wi-Fi off', () => {
  assert.equal(userAskedFor('wifi_off', {}, 'wifi band kar do'), true);
  assert.equal(userAskedFor('wifi_off', {}, 'turn off the wi-fi'), true);
  assert.equal(userAskedFor('wifi_off', {}, 'wifi on karo'), false);
  assert.equal(userAskedFor('wifi_off', {}, 'my internet is slow, fix it'), false);
  assert.equal(userAskedFor('volume_set', { level: 10 }, 'volume 10'), false, 'only the two asking actions are judged here');
});

test('answers come back in the language the user spoke', async () => {
  const { replyLanguage } = await import('../agent/v3/brain.js');
  assert.equal(replyLanguage('What is the weather in Hyderabad today?'), 'English');
  assert.equal(replyLanguage('What is the price of Bitcoin?'), 'English');
  assert.match(replyLanguage('aaj hyderabad ka weather kaisa hai'), /^Hinglish/);
  assert.match(replyLanguage('bitcoin kitne ka hai'), /^Hinglish/);
  assert.match(replyLanguage('मौसम कैसा है'), /^Hinglish/);
});
