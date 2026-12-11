import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseStep } from '../agent/v3/screenTask.js';

test('one action per step, from the model reply', () => {
  assert.deepEqual(parseStep('{"do":"click","target":"Red","say":"Picking red"}'), { do: 'click', target: 'Red', text: '', keys: '', say: 'Picking red' });
  assert.equal(parseStep('```json\n{"do":"press","keys":"ctrl s"}\n```').do, 'press');
  assert.equal(parseStep('{"do":"done","say":"Red is selected."}').say, 'Red is selected.');
});

test('replies that cannot be acted on are refused', () => {
  assert.equal(parseStep('I will click red'), null);
  assert.equal(parseStep('{"do":"click"}'), null);
  assert.equal(parseStep('{"do":"press","keys":"the magic key"}'), null);
  assert.equal(parseStep('{"do":"delete_everything"}'), null);
  assert.equal(parseStep('{"do":"type","target":"Search"}'), null);
});