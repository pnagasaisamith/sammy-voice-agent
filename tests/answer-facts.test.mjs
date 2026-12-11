// Exact facts Sammy computes instead of letting a model guess: weekdays for dates, and currency pairs for live rates.
import test from 'node:test';
import assert from 'node:assert/strict';
import { dateFacts, answerPrompt } from '../agent/v3/answerIntent.js';
import { parseCurrencyPair } from '../agent/v3/liveData.js';
import { expectationsFor } from '../agent/v3/finalCheck.js';

const NOW = new Date(2026, 11, 3);   // Thursday 3 December 2026

test('weekday facts: written dates, month-first, dd/mm/yyyy, no year = next one', () => {
  const f = dateFacts('what day is 15 august 2027, christmas dec 25, and 26/01/2027?', NOW).join('\n');
  assert.match(f, /Today is Thursday, 3 December 2026/);
  assert.match(f, /15 August 2027 is a Sunday/);       // a model answered "Monday" in the live audit
  assert.match(f, /25 December 2026 is a Friday \(in 22 days\)/);
  assert.match(f, /26 January 2027 is a Tuesday/);
  assert.match(dateFacts('my birthday is 3rd of march', NOW).join(' '), /3 March 2027 is a Wednesday/);
  assert.equal(dateFacts('31 june 2027', NOW).length, 1, 'an impossible date adds nothing');
});

test('the answer-only prompt carries the computed facts', () => {
  assert.match(answerPrompt({ answerOnly: true, goal: 'what day of the week is 15 august 2027' }), /15 August 2027 is a Sunday/);
  assert.equal(answerPrompt({ answerOnly: false, voice: false, goal: '15 august 2027' }), '');
});

test('currency pairs from how people and models phrase them', () => {
  assert.deepEqual(parseCurrencyPair('USD to INR'), ['USD', 'INR']);        // the live audit's failing query
  assert.deepEqual(parseCurrencyPair('usd/inr'), ['USD', 'INR']);
  assert.deepEqual(parseCurrencyPair('convert 100 dollars to rupees'), ['USD', 'INR']);
  assert.deepEqual(parseCurrencyPair('euro in rupees'), ['EUR', 'INR']);
  assert.deepEqual(parseCurrencyPair('EUR/GBP'), ['EUR', 'GBP']);
  assert.deepEqual(parseCurrencyPair('dirham'), ['AED', 'INR']);
});

test('opening a Settings page expects a Settings window, as the goal outcome when asked about settings', () => {
  const steps = [{ tool: 'system_control', status: 'ok', args: { action: 'settings_open', page: 'bluetooth' } }];
  assert.deepEqual(expectationsFor({ goal: 'i want to change my bluetooth settings', steps }), [{ kind: 'window', app: 'Settings', from: 'goal' }]);
  assert.deepEqual(expectationsFor({ goal: 'turn up the volume', steps: [] }), []);
});

import { coinIds } from '../agent/v3/liveData.js';
test('crypto queries map tickers and names to price-API ids (an unknown ticker once returned an empty list)', () => {
  assert.equal(coinIds('BTC'), 'bitcoin');
  assert.equal(coinIds('Bitcoin INR'), 'bitcoin');
  assert.equal(coinIds('btc, eth'), 'bitcoin,ethereum');
  assert.equal(coinIds(''), 'bitcoin,ethereum,solana');
});

import { namesCoin } from '../agent/v3/liveData.js';
test('a forex/stock query that names a coin is treated as crypto (forex once answered "BTC to USD" with the rupee rate)', () => {
  assert.equal(namesCoin('BTC to USD'), true);
  assert.equal(namesCoin('ethereum price in inr'), true);
  assert.equal(coinIds('BTC to USD'), 'bitcoin');
  assert.equal(namesCoin('USD to INR'), false);
  assert.equal(namesCoin('dollar rate'), false);
});
