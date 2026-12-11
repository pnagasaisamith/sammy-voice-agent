// Drawing: the request is understood, the model's SVG is made safe, and what is rendered has the colours and positions it
// asked for. Paint is never opened here and no model is called.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { drawRequest, cleanSvg, parseBox, drawPicture } from '../agent/v3/draw.js';
import { quickCommand } from '../agent/v3/quick.js';

test('drawing requests are recognised, in English and mixed Telugu/Hindi', () => {
  for (const [said, subject] of [
    ['draw bmw logo in paint', 'bmw logo'], ['Hey Sammy, draw BMW logo in Paint.', 'BMW logo'], ['open paint and draw a red car', 'a red car'],
    ['can you draw me the symbol of X here?', 'the symbol of X'], ['paint lo bmw logo draw cheyyi', 'bmw logo'], ['paint mein ek ghar banao', 'ek ghar'],
    ['paint open chesi bmw logo draw cheyyi', 'bmw logo'], ['paint kholo aur ek ghar banao', 'ek ghar'],
  ]) assert.deepEqual(drawRequest(said), { subject, fromScreen: false }, said);
  for (const said of ['draw this exact pic on screen in paint', 'tell draw this', 'draw the picture on my screen in paint']) {
    const r = drawRequest(said.replace(/^tell /, ''));
    assert.equal(r?.fromScreen, true, said);
  }
  for (const said of ['open paint', 'pick red in paint', 'draw the curtains', 'open youtube and play lofi']) assert.equal(drawRequest(said), null, said);
});

test('the instant lane leaves a drawing request whole', async () => {
  assert.deepEqual(await quickCommand('open paint and draw bmw logo', { storageKey: 'draw-test', guess: false }), { handled: false });
});

test('scripts, event handlers and outside references are removed from the model svg', () => {
  const bad = '<svg onload="x()"><script>alert(1)</script><image href="http://x/y.png"/><use href="http://x/z#a"/><rect fill="url(http://x/p)" width="5" height="5" onclick=\'y()\'/><circle r="1" fill="url(#g)"/></svg>';
  const out = cleanSvg('here it is ' + bad + ' done');
  assert.doesNotMatch(out, /script|onload|onclick|http:\/\/x|<image/i);
  assert.match(out, /url\(#g\)/);
  assert.match(out, /width="1000" height="1000"/);
  assert.equal(cleanSvg('sorry, I cannot'), null);
});

test('a screen box is read as fractions; nonsense is refused', () => {
  assert.deepEqual(parseBox('[100, 200, 600, 700]'), { x: 0.2, y: 0.1, w: 0.5, h: 0.5 });
  assert.equal(parseBox('NONE'), null);
  assert.equal(parseBox('[500, 500, 505, 505]'), null);
});

const edge = process.platform === 'win32' && fs.existsSync(`${process.env['ProgramFiles(x86)']}\\Microsoft\\Edge\\Application\\msedge.exe`);
const pixels = (file, points) => {
  const q = file.replace(/'/g, "''");
  const script = `Add-Type -AssemblyName System.Drawing; $b=New-Object System.Drawing.Bitmap '${q}'; "$($b.Width)x$($b.Height)"; `
    + points.map(([x, y]) => `$c=$b.GetPixel(${x},${y}); "{0:X2}{1:X2}{2:X2}" -f $c.R,$c.G,$c.B; `).join('') + '$b.Dispose()';
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const r = spawnSync(exe, ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, r.stderr || String(r.error));
  return r.stdout.trim().split(/\r?\n/);
};

test('the picture opened in Paint has the colours in the places asked for', { skip: !edge && 'Edge not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-draw-test-'));
  const reply = '<svg viewBox="0 0 1000 1000"><circle cx="500" cy="500" r="480" fill="#000000"/><circle cx="500" cy="500" r="300" fill="#ffffff"/>'
    + '<path d="M500 500 L200 500 A300 300 0 0 1 500 200 Z" fill="#0066b1"/><path d="M500 500 L800 500 A300 300 0 0 1 500 800 Z" fill="#0066b1"/></svg>';
  const paint = async (art, canvas) => { fs.copyFileSync(art, canvas); return { ok: true, seconds: 1, saved: true, match: 1 }; };
  const r = await drawPicture({ subject: 'a roundel' }, { write: async () => reply, paint, dir });
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(pixels(r.file, [[400, 400], [600, 400], [400, 600], [600, 600], [500, 100], [5, 5]]),
    ['1000x1000', '0066B1', 'FFFFFF', 'FFFFFF', '0066B1', '000000', 'FFFFFF']);
  // "this picture": exactly the area the vision step points at, pixel for pixel
  const shot = fs.readFileSync(r.file).toString('base64');
  const copy = await drawPicture({ subject: 'this', fromScreen: true }, { capture: async () => shot, see: async () => '[200, 200, 500, 500]', paint, dir });
  assert.equal(copy.ok, true, copy.message);
  assert.deepEqual(pixels(copy.file, [[150, 150]]), ['300x300', '0066B1']);
  // no live drawing possible: the finished picture is opened, and that is not reported as drawn
  let opened = null;
  const no = await drawPicture({ subject: 'x' }, { write: async () => reply, paint: async () => ({ ok: false, reason: 'Paint did not open' }), open: (f) => { opened = f; }, dir });
  assert.equal(no.ok, false);
  assert.equal(opened, no.file);
  // the stroke plan itself reproduces the picture (nothing on screen is touched)
  const prev = path.join(dir, 'plan.png');
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const out = spawnSync(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'agent/v3/penDraw.ps1', '-Art', r.file, '-Canvas', prev, '-PlanOnly'], { encoding: 'utf8', windowsHide: true });
  const plan = JSON.parse(out.stdout.trim().split(/\r?\n/).pop());
  assert.ok(plan.match > 0.97 && plan.clean > 0.97, out.stdout);
  fs.rmSync(dir, { recursive: true, force: true });
});
