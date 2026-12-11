// Phase 30 — the organiser. Temp-folder fixtures only: it proposes first, moves nothing before Apply, never deletes, and undo restores everything.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-organise-'));
process.env.SAMMY_WORKSPACE = path.join(ROOT, 'workspace');
process.env.SAMMY_BRAIN_DIR = path.join(ROOT, 'brain');

const O = await import('../brain/organise.js');
const { LANE_E_TOOLS } = await import('../agent/v3/tools/laneE.js');
const { selectToolNames, brainIntent } = await import('../agent/v3/toolSelect.js');

const DAY = 86400_000;
const NOW = Date.now();
let N = 0, FIX;
function fresh() { N++; FIX = path.join(ROOT, 'workspace', 'fx' + N); fs.mkdirSync(FIX, { recursive: true }); process.env.SAMMY_BRAIN_DIR = path.join(ROOT, 'brain' + N); return FIX; }
function put(rel, content = 'x', ageDays = 10) {
  const abs = path.join(FIX, rel); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, content);
  const t = new Date(NOW - ageDays * DAY); fs.utimesSync(abs, t, t); return abs;
}
function tidyFixture() {
  fresh();
  put('holiday.jpg', 'img1', 400); put('notes.pdf', 'pdf-notes', 5); put('marks.xlsx', 'sheet', 30); put('deck.pptx', 'deck', 30);
  put('setup_tool.exe', 'e'.repeat(2000), 200); put('archive.zip', 'zipzip', 20); put('script.py', 'print(1)', 3); put('song.mp3', 'mp3mp3', 3); put('readme.txt', 'hi', 3); put('mystery.xyz', 'huh', 3);
  put('copy_one.bin', 'SAMEBYTES-SAMEBYTES', 50); put('copy_two.bin', 'SAMEBYTES-SAMEBYTES', 40); put('different.bin', 'DIFFERENT-BYTES!!!!', 45);
  // things that must stay exactly where they are
  put('passwords.txt', 'SUPERSECRET'); put('Aadhaar.pdf', 'SUPERSECRET'); put('.hidden', 'h'); put('shortcut.lnk', 'l'); put('big.crdownload', 'd'); put('fresh_download.pdf', 'just now', 0);
  put('sub/inner.jpg', 'inner'); put('sub/deeper/inner2.txt', 'inner2');
  return FIX;
}
function snapshot(dir) {          // every file under dir → relative path + sha1 of bytes
  const out = {};
  (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { out['DIR ' + path.relative(dir, p)] = 1; walk(p); } else out[path.relative(dir, p)] = crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex'); } })(dir);
  return out;
}
const STAYS = ['passwords.txt', 'Aadhaar.pdf', '.hidden', 'shortcut.lnk', 'big.crdownload', 'fresh_download.pdf', 'sub/inner.jpg', 'sub/deeper/inner2.txt'].map((p) => p.replace(/\//g, path.sep));

test('PLAN moves nothing: the folder is byte-identical afterwards, and the preview names where each file would go', async () => {
  tidyFixture();
  const before = snapshot(FIX);
  const p = await O.planOrganise(FIX, { now: NOW });
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.deepEqual(snapshot(FIX), before, 'planning changed the folder');
  assert.ok(p.planId && p.moveCount >= 10);
  assert.match(p.note, /NOTHING has been moved/);
  const byFolder = Object.fromEntries(p.summary.map((s) => [s.folder, s.count]));
  assert.equal(byFolder.Images, 1); assert.equal(byFolder.Spreadsheets, 1); assert.equal(byFolder.Presentations, 1); assert.equal(byFolder.Installers, 1);
  assert.equal(byFolder.Archives, 1); assert.equal(byFolder.Code, 1); assert.equal(byFolder.Audio, 1); assert.equal(byFolder.Other >= 1, true);
  assert.match(p.table, /\| Goes into \| Files \| Examples \|/);
  assert.equal(p.preview.find((x) => x.file === 'holiday.jpg').to, 'Images/holiday.jpg');
});

test('protected, hidden, shortcut, half-downloaded and just-modified files and all subfolders are never planned, and protected names are never listed', async () => {
  tidyFixture();
  const p = await O.planOrganise(FIX, { now: NOW });
  const listed = JSON.stringify(p);
  for (const n of ['passwords', 'Aadhaar', '.hidden', 'shortcut.lnk', 'big.crdownload', 'fresh_download', 'inner']) assert.ok(!listed.includes(n), 'the plan mentions ' + n);
  assert.equal(p.skipped.protected, 2); assert.equal(p.skipped.hidden, 1); assert.equal(p.skipped.shortcuts, 1); assert.equal(p.skipped.partialDownloads, 1); assert.equal(p.skipped.inUse, 1); assert.equal(p.skipped.subfolders, 1);
});

test('APPLY moves the files into folders inside the same folder, NEVER deletes, leaves the protected ones alone, and verifies each move', async () => {
  tidyFixture();
  const before = snapshot(FIX);
  const p = await O.planOrganise(FIX, { now: NOW });
  const a = O.applyPlan(p.planId, { now: NOW });
  assert.equal(a.ok, true, JSON.stringify(a)); assert.equal(a.moved, p.moveCount); assert.equal(a.verified, a.moved); assert.deepEqual(a.skipped, []);
  assert.ok(fs.existsSync(path.join(FIX, 'Images', 'holiday.jpg')) && !fs.existsSync(path.join(FIX, 'holiday.jpg')));
  for (const s of STAYS) assert.ok(fs.existsSync(path.join(FIX, s)), s + ' was touched');
  const after = snapshot(FIX);
  const bytesBefore = Object.entries(before).filter(([k]) => !k.startsWith('DIR ')).map(([, v]) => v).sort();
  const bytesAfter = Object.entries(after).filter(([k]) => !k.startsWith('DIR ')).map(([, v]) => v).sort();
  assert.deepEqual(bytesAfter, bytesBefore, 'a file was lost, changed or created');
});

test('duplicates: one copy stays, the extras go to "_Sammy duplicates", different files of the same size are not duplicates, nothing is deleted', async () => {
  tidyFixture();
  const p = await O.planOrganise(FIX, { now: NOW });
  assert.equal(p.duplicates.groups, 1); assert.equal(p.duplicates.filesToMove, 1);
  O.applyPlan(p.planId, { now: NOW });
  assert.ok(fs.existsSync(path.join(FIX, '_Sammy duplicates', 'copy_two.bin')), 'the newer copy moved aside');
  assert.ok(fs.existsSync(path.join(FIX, 'Other', 'copy_one.bin')) || fs.existsSync(path.join(FIX, 'Other', 'copy_one.bin')), 'the oldest copy is sorted normally and stays in play');
  assert.ok(fs.existsSync(path.join(FIX, 'Other', 'different.bin')), 'same size, different bytes = not a duplicate');
});

test('UNDO puts every file back byte-for-byte, removes the folders the apply created, and is idempotent', async () => {
  tidyFixture();
  const before = snapshot(FIX);
  const p = await O.planOrganise(FIX, { now: NOW });
  const a = O.applyPlan(p.planId, { now: NOW });
  assert.notDeepEqual(snapshot(FIX), before);
  const u = O.undoOrganise();                                                    // default = the latest
  assert.equal(u.ok, true, JSON.stringify(u)); assert.equal(u.restored, a.moved); assert.deepEqual(u.conflicts, []);
  assert.deepEqual(snapshot(FIX), before, 'undo did not restore the folder exactly');
  const again = O.undoOrganise(a.undoId);
  assert.equal(again.restored, 0); assert.equal(again.alreadyUndone, true);
  assert.equal(O.undoOrganise().ok, false, 'nothing left to undo');
});

test('undo never overwrites: if something new now sits at the original place it is reported, and the rest is still restored', async () => {
  tidyFixture();
  const p = await O.planOrganise(FIX, { now: NOW });
  const a = O.applyPlan(p.planId, { now: NOW });
  fs.writeFileSync(path.join(FIX, 'holiday.jpg'), 'a brand new file the user made');
  const u = O.undoOrganise(a.undoId);
  assert.equal(u.conflicts.length, 1); assert.match(u.conflicts[0].why, /did not overwrite/);
  assert.equal(fs.readFileSync(path.join(FIX, 'holiday.jpg'), 'utf-8'), 'a brand new file the user made');
  assert.ok(fs.existsSync(path.join(FIX, 'Images', 'holiday.jpg')), 'the sorted copy is kept, not destroyed');
  assert.equal(u.restored, a.moved - 1);
});

test('a name already taken at the destination becomes "name (2).ext" — no move ever overwrites', async () => {
  fresh(); put('photo.jpg', 'new one', 5); put('Images/photo.jpg', 'already here', 90);
  const p = await O.planOrganise(FIX, { now: NOW });
  assert.equal(p.preview[0].to, 'Images/photo (2).jpg');
  const a = O.applyPlan(p.planId, { now: NOW }); assert.equal(a.moved, 1);
  assert.equal(fs.readFileSync(path.join(FIX, 'Images', 'photo.jpg'), 'utf-8'), 'already here');
  assert.equal(fs.readFileSync(path.join(FIX, 'Images', 'photo (2).jpg'), 'utf-8'), 'new one');
  // an existing "photo (2).jpg" too: the next free number is used, still no overwrite
  fresh(); put('photo.jpg', 'third', 5); put('Images/photo.jpg', 'one', 90); put('Images/photo (2).jpg', 'two', 90);
  assert.equal((await O.planOrganise(FIX, { now: NOW })).preview[0].to, 'Images/photo (3).jpg');
});

test('a file that changed or vanished between preview and apply is skipped and reported; the others still move', async () => {
  tidyFixture();
  const p = await O.planOrganise(FIX, { now: NOW });
  fs.appendFileSync(path.join(FIX, 'notes.pdf'), ' edited since the preview');
  fs.rmSync(path.join(FIX, 'marks.xlsx'));
  const a = O.applyPlan(p.planId, { now: NOW });
  assert.equal(a.ok, true);
  assert.deepEqual(new Set(a.skipped.map((s) => s.file)), new Set(['notes.pdf', 'marks.xlsx']));
  assert.ok(a.skipped.find((s) => s.file === 'notes.pdf').why.includes('changed'));
  assert.ok(fs.existsSync(path.join(FIX, 'notes.pdf')), 'the changed file stays put');
  assert.ok(fs.existsSync(path.join(FIX, 'Images', 'holiday.jpg')));
  assert.equal(a.moved, p.moveCount - 2);
});

test('styles: type-year nests by the file\'s year, year uses just the year; bad styles are refused', async () => {
  fresh(); put('old.jpg', 'a', 800); put('new.jpg', 'b', 3);
  const y = new Date(NOW - 800 * DAY).getFullYear(), ny = new Date(NOW - 3 * DAY).getFullYear();
  const t = await O.planOrganise(FIX, { style: 'type-year', now: NOW });
  assert.deepEqual(new Set(t.preview.map((x) => x.to)), new Set([`Images/${y}/old.jpg`, `Images/${ny}/new.jpg`]));
  const only = await O.planOrganise(FIX, { style: 'year', now: NOW });
  assert.deepEqual(new Set(only.preview.map((x) => x.to)), new Set([`${y}/old.jpg`, `${ny}/new.jpg`]));
  assert.equal((await O.planOrganise(FIX, { style: 'alphabet' })).ok, false);
});

test('a folder that is already tidy yields no plan; an empty one too', async () => {
  fresh(); put('Images/a.jpg', 'a'); put('sub/b.txt', 'b');
  const p = await O.planOrganise(FIX, { now: NOW }); assert.equal(p.ok, true); assert.equal(p.moveCount, 0); assert.equal(p.planId, null); assert.match(p.note, /tidy/);
});

test('REFUSED: your whole user folder, a drive root, a project folder, a protected folder, a missing folder, a file, system locations', async () => {
  fresh();
  const proj = path.join(FIX, 'proj'); fs.mkdirSync(proj); fs.writeFileSync(path.join(proj, 'package.json'), '{}'); fs.writeFileSync(path.join(proj, 'a.jpg'), 'x');
  const git = path.join(FIX, 'repo'); fs.mkdirSync(path.join(git, '.git'), { recursive: true });
  const prot = path.join(FIX, 'Passport scans'); fs.mkdirSync(prot);
  const ssh = path.join(FIX, '.ssh'); fs.mkdirSync(ssh);
  const file = put('a-file.txt');
  const cases = [os.homedir(), path.parse(os.homedir()).root, proj, git, prot, ssh, path.join(FIX, 'nope'), file, process.env.SystemRoot || 'C:\\Windows', '', 'C:\\Program Files'];
  for (const c of cases) { const r = await O.planOrganise(c, { now: NOW }); assert.equal(r.ok, false, 'should refuse: ' + JSON.stringify(c)); assert.ok(r.error); }
  assert.ok(fs.existsSync(path.join(proj, 'a.jpg')), 'refusing must leave the folder untouched');
});

test('plans: unknown / expired / already-applied ids are refused, and a tampered plan file cannot move anything outside the folder', async () => {
  tidyFixture();
  assert.equal(O.applyPlan('deadbeef').ok, false); assert.equal(O.applyPlan('../../etc').ok, false); assert.equal(O.applyPlan('').ok, false);
  const p = await O.planOrganise(FIX, { now: NOW });
  assert.equal(O.applyPlan(p.planId, { now: NOW + 2 * DAY }).ok, false, 'a day-old preview is stale');
  // tamper: aim one move outside the folder, and one source outside the folder
  const f = path.join(process.env.SAMMY_BRAIN_DIR, 'plans', p.planId + '.json');
  const plan = JSON.parse(fs.readFileSync(f, 'utf-8'));
  const outside = path.join(ROOT, 'escaped'); fs.mkdirSync(outside); const victim = path.join(outside, 'victim.txt'); fs.writeFileSync(victim, 'safe');
  plan.moves[0].to = path.join(outside, 'stolen.jpg');
  plan.moves[1].from = victim; plan.moves[1].to = path.join(FIX, 'Documents', 'victim.txt'); plan.moves[1].size = 4; plan.moves[1].mtime = fs.statSync(victim).mtimeMs;
  fs.writeFileSync(f, JSON.stringify(plan));
  const a = O.applyPlan(p.planId, { now: NOW });
  assert.equal(a.ok, true);
  assert.ok(a.skipped.filter((s) => /refused/.test(s.why)).length >= 2);
  assert.ok(fs.existsSync(victim) && !fs.existsSync(path.join(outside, 'stolen.jpg')), 'the tampered plan moved something outside the folder');
  assert.equal(O.applyPlan(p.planId, { now: NOW }).ok, false, 'applying twice is refused');
});

test('a crash after the intent line but before the rename is still undoable (journal-first)', async () => {
  tidyFixture();
  const before = snapshot(FIX);
  const p = await O.planOrganise(FIX, { now: NOW });
  const a = O.applyPlan(p.planId, { now: NOW });
  const jf = path.join(process.env.SAMMY_BRAIN_DIR, 'undo', a.undoId + '.jsonl');
  fs.appendFileSync(jf, JSON.stringify({ t: 'move', from: path.join(FIX, 'ghost.txt'), to: path.join(FIX, 'Documents', 'ghost.txt') }) + '\n{"t":"mo');   // an intent that never happened + a torn last line
  const u = O.undoOrganise(a.undoId);
  assert.equal(u.ok, true); assert.equal(u.restored, a.moved); assert.equal(u.conflicts.length, 1);
  assert.deepEqual(Object.keys(snapshot(FIX)).sort(), Object.keys(before).sort());
});

test('the tools: lane contract, plan is read-only, apply is gated by confirmation, undo restores; routed by intent, not by example phrases', async () => {
  const T = LANE_E_TOOLS;
  assert.equal(T.organise_apply.confirm, true); assert.match(T.organise_apply.confirmText({ planId: 'abc' }), /nothing is deleted/i);
  assert.equal(T.organise_folder.confirm, false); assert.equal(T.organise_undo.confirm, false);
  tidyFixture();
  const before = snapshot(FIX);
  const plan = await T.organise_folder.handler({ path: FIX });
  assert.deepEqual(snapshot(FIX), before);
  assert.match((await T.organise_folder.verify({}, plan)).evidence, /preview only, nothing moved/);
  const bad = await T.organise_folder.handler({ path: os.homedir() }); assert.equal((await T.organise_folder.verify({}, bad)).verified, false);
  const ap = await T.organise_apply.handler({ planId: plan.planId });
  const apv = await T.organise_apply.verify({}, ap); assert.equal(apv.verified, true); assert.match(apv.evidence, /verified at the new place/);
  const un = await T.organise_undo.handler({});
  const unv = await T.organise_undo.verify({}, un); assert.equal(unv.verified, true); assert.match(unv.evidence, /restored/);
  assert.deepEqual(snapshot(FIX), before);
  for (const g of ['clean up my downloads', 'sort my desktop bro its a mess', 'downloads folder ni organise cheyyi', 'tidy up the pictures folder but dont delete anything', 'are there duplicate files in downloads', 'put all the installers in one folder', 'arrange my documents by year please organise them']) {
    assert.ok(brainIntent(g) && selectToolNames(g).has('organise_folder'), 'not routed: ' + g);
  }
  const reg = await import('../agent/v3/toolRegistry.js');
  for (const id of ['organise_folder', 'organise_apply', 'organise_undo']) assert.ok(reg.getTool(id), id + ' missing from the registry');
});

test.after(() => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ } });

test('just-written files are left alone AND said so: "0 would be sorted" is never presented as "already tidy" (found live)', async () => {
  fresh(); for (const n of ['a.txt', 'b.pdf', 'c.jpg']) put(n, n, 0); for (const n of ['a.txt', 'b.pdf', 'c.jpg']) fs.utimesSync(path.join(FIX, n), new Date(), new Date());
  const r = await O.planOrganise(FIX);
  assert.equal(r.moveCount, 0); assert.equal(r.skipped.inUse, 3);
  assert.match(r.note, /3 file\(s\) changed in the last minute/); assert.doesNotMatch(r.note, /already tidy/);
  const v = await LANE_E_TOOLS.organise_folder.verify({}, r);
  assert.match(v.evidence, /left alone: 3 changed in the last minute/);
});
