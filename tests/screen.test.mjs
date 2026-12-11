import { test } from 'node:test';
import assert from 'node:assert/strict';
import { namesAgree, boxToPoint, scoreName, bestControl } from '../agent/v3/screen.js';

test('a control name must fit the words asked for, as whole words', () => {
  assert.equal(namesAgree('File', 'File'), true);
  assert.equal(namesAgree('the save button', 'Save'), true);
  assert.equal(namesAgree('recycle bin', 'Recycle Bin'), true);
  assert.equal(namesAgree('ok', 'Bookmarks'), false);
  assert.equal(namesAgree('file menu', 'Chat messages'), false);
});

test('a 0-1000 box becomes a point on the screen as the host clicks it', () => {
  // Measured live 2026-12-07: Notepad's File menu, vision box -> (156,193); Windows said (159,192).
  assert.deepEqual(boxToPoint([150, 70, 172, 92], { x: 0, y: 0, width: 1920, height: 1200 }), { x: 156, y: 193 });
  assert.deepEqual(boxToPoint([0, 0, 1000, 1000], { x: -1920, y: 0, width: 3840, height: 1200 }), { x: 0, y: 600 });
  assert.equal(boxToPoint([500, 500, 400, 600], { x: 0, y: 0, width: 100, height: 100 }), null);
  assert.equal(boxToPoint([1, 2, 3], { x: 0, y: 0, width: 100, height: 100 }), null);
});
test('the exact name wins over a longer one that contains it (Paint, live 2026-12-07)', () => {
  const rows = [
    { name: 'Dark red', type: 'ControlType.ToolTip', x: 1148, y: 167, w: 60, h: 20, enabled: true },
    { name: 'Colour 1: Dark red', type: 'ControlType.RadioButton', x: 1064, y: 217, w: 44, h: 44, enabled: true },
    { name: 'Dark red', type: 'ControlType.ListItem', x: 1177, y: 218, w: 30, h: 30, enabled: true },
    { name: 'Red', type: 'ControlType.ListItem', x: 1207, y: 218, w: 30, h: 30, enabled: true },
    { name: 'File', type: 'ControlType.MenuItem', x: 205, y: 162, w: 52, h: 40, enabled: true },
    { name: 'Bookmarks', type: 'ControlType.Button', x: 10, y: 10, w: 40, h: 40, enabled: true },
  ];
  assert.equal(bestControl('red colour', rows).label, 'Red');
  assert.equal(bestControl('dark red', rows).label, 'Dark red');
  assert.deepEqual(bestControl('the file menu', rows), { x: 231, y: 182, label: 'File', type: 'ControlType.MenuItem' });
  assert.equal(bestControl('ok', rows), null);
  assert.equal(bestControl('red color swatch', rows).label, 'Red');
  assert.equal(bestControl('the bright red one', rows).label, 'Red');
  assert.equal(scoreName('close', 'Close'), 100);
  assert.ok(scoreName('close', 'Close tab') < scoreName('close', 'Close'));
});