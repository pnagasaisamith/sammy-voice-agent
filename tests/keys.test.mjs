import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseKeyCombo } from '../agent/actionEngine.js';

test('single keys Windows itself names', () => {
  assert.deepEqual(parseKeyCombo('press shift'), { codes: [0x10], name: 'Shift' });
  assert.deepEqual(parseKeyCombo('press the windows key'), { codes: [0x5B], name: 'Win' });
  assert.deepEqual(parseKeyCombo('press f5'), { codes: [0x74], name: 'F5' });
  assert.deepEqual(parseKeyCombo('hit page down'), { codes: [0x22], name: 'Page Down' });
  assert.deepEqual(parseKeyCombo('press the escape key'), { codes: [0x1B], name: 'Esc' });
});

test('combos with spaces or plus signs, Win is the real Win key (not Ctrl)', () => {
  assert.deepEqual(parseKeyCombo('press alt tab'), { codes: [0x12, 0x09], name: 'Alt+Tab' });
  assert.deepEqual(parseKeyCombo('win+d'), { codes: [0x5B, 0x44], name: 'Win+D' });
  assert.deepEqual(parseKeyCombo('ctrl shift esc'), { codes: [0x11, 0x10, 0x1B], name: 'Ctrl+Shift+Esc' });
  assert.deepEqual(parseKeyCombo('press ctrl c'), { codes: [0x11, 0x43], name: 'Ctrl+C' });
});

test('anything that is not all keys is not a key press', () => {
  assert.equal(parseKeyCombo('press the like button'), null);
  assert.equal(parseKeyCombo('press play'), null);
  assert.equal(parseKeyCombo('open notepad'), null);
  assert.equal(parseKeyCombo('press a b c d e'), null);
});