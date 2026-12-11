// Phase 23 — the file brain. Temp-folder fixtures and a FAKE embedder only: no real disk is indexed, no model is downloaded.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-fileindex-'));
process.env.SAMMY_BRAIN_DIR = path.join(ROOT, 'brain-data');
process.env.SAMMY_WORKSPACE = path.join(ROOT, 'workspace');          // classify() creates the workspace folder; keep it in the sandbox

const FI = await import('../brain/fileIndex.js');
const { indexDenied } = await import('../agent/v3/files.js');
const { LANE_E_TOOLS } = await import('../agent/v3/tools/laneE.js');
const { selectToolNames } = await import('../agent/v3/toolSelect.js');
const { composePrompt } = await import('../agent/v3/prompt.js');
const { mountBrainRoutes } = await import('../agent/v3/brainRoutes.js');

const DAY = 86400_000;
const NOW = Date.now();

// A fake "meaning" embedder: synonym groups → one dimension each, so "machine learning" is close to "neural network" with no shared word.
const CONCEPTS = [
  ['machine', 'learning', 'neural', 'network', 'networks', 'gradient', 'regression', 'classifier', 'supervised', 'ai'],
  ['marks', 'grades', 'grade', 'semester', 'results', 'score', 'gpa', 'subject'],
  ['resume', 'cv', 'curriculum', 'experience', 'skills', 'projects'],
  ['fest', 'festival', 'college', 'event', 'budget', 'sponsors'],
  ['thermodynamics', 'entropy', 'heat', 'enthalpy'],
  ['invoice', 'payment', 'receipt', 'amount'],
];
const fakeEmbedder = (calls) => async (texts) => {
  calls?.push(texts.length);
  return texts.map((t) => { const w = String(t).toLowerCase().match(/[a-z]+/g) || []; return CONCEPTS.map((g) => w.filter((x) => g.includes(x)).length); });    // no concept → zero vector (unrelated text stays unrelated)
};

function write(rel, content = '', ageDays = 1) {
  const abs = path.join(FIX, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  const t = new Date(NOW - ageDays * DAY); fs.utimesSync(abs, t, t);
  return abs;
}
let FIX, N = 0;
function fresh() {                                                // each test: its own folders and its own brain dir
  N++; FIX = path.join(ROOT, 'fx' + N);
  process.env.SAMMY_BRAIN_DIR = path.join(ROOT, 'brain-' + N);
  fs.mkdirSync(FIX, { recursive: true });
  return FIX;
}
function buildFixture() {
  fresh();
  write('Documents/ml_week3_notes.txt', 'neural networks and gradient descent for a classifier', 2);
  write('Documents/Prof_Rao_lecture.txt', 'supervised machine learning and regression, sent by the professor', 5);
  write('Documents/semester5_results.csv', 'subject,marks,grade\nmaths,88,A\nphysics,79,B', 20);
  write('Documents/Resume_Samith_2025.txt', 'cv experience skills projects', 40);
  write('Documents/fest_plan.txt', 'college fest event budget and sponsors', 12);
  write('Documents/thermo.txt', 'entropy and enthalpy problems', 3);
  write('Pictures/Screenshot 2026-11-30.png', 'binary-ish', 1);
  write('Downloads/setup_node.exe', 'x'.repeat(5000), 200);
  write('Downloads/fresh_setup.msi', 'y'.repeat(3000), 5);
  write('Downloads/copy_a.bin', 'D'.repeat(4096), 30);
  write('Downloads/copy_b.bin', 'D'.repeat(4096), 31);
  write('Downloads/other.bin', 'E'.repeat(4096), 32);
  // things that must NEVER reach the index
  write('Documents/passwords.txt', 'gmail: SUPERSECRET-PW-1');
  write('Documents/My_Passwords-2024.xlsx', 'SUPERSECRET-PW-2');
  write('Documents/Aadhaar Card.pdf', 'SUPERSECRET-ID-1');
  write('Documents/bank_statement_oct.pdf', 'SUPERSECRET-BANK-1');
  write('Documents/.env', 'API_KEY=SUPERSECRET-KEY-1');
  write('Documents/wallet.dat', 'SUPERSECRET-WALLET');
  write('Documents/id_rsa', 'SUPERSECRET-SSH');
  write('Documents/vault.kdbx', 'SUPERSECRET-KDBX');
  write('Documents/.ssh/config', 'SUPERSECRET-SSHCFG');
  write('Documents/Passport scans/photo1.jpg', 'SUPERSECRET-PASSPORT');
  return FIX;
}
const DENIED_MARKERS = ['SUPERSECRET', 'passwords', 'Passwords', 'Aadhaar', 'bank_statement', 'wallet.dat', 'id_rsa', 'kdbx', '.env', 'Passport'];
const indexText = () => { try { return fs.readFileSync(path.join(FI.brainDir(), 'file-index.jsonl'), 'utf-8'); } catch { return ''; } };
async function enabledIndex({ embedder = fakeEmbedder() } = {}) {
  buildFixture();
  const r = FI.setFileSource({ enabled: true, folders: [path.join(FIX, 'Documents'), path.join(FIX, 'Downloads'), path.join(FIX, 'Pictures')] });
  assert.equal(r.ok, true, JSON.stringify(r));
  const reads = [];
  const stats = await FI.indexFiles({ embedder, readContent: async (abs) => { reads.push(abs); return fs.statSync(abs).size < 3000 ? fs.readFileSync(abs, 'utf-8').slice(0, 2000) : ''; }, now: NOW });
  assert.equal(stats.ok, true, JSON.stringify(stats));
  return { stats, reads };
}

test('everything is OFF by default: no search, no index run, nothing on disk', async () => {
  fresh();
  const st = FI.fileBrainStatus();
  assert.equal(st.enabled, false); assert.deepEqual(st.folders, []);
  const s = await FI.searchFiles('resume'); assert.equal(s.ok, false); assert.match(s.error, /off/i);
  const i = await FI.indexFiles({ embedder: null }); assert.equal(i.ok, false);
  const o = await FI.folderOverview(FIX); assert.equal(o.ok, false);
  assert.equal(indexText(), '');
});

test('deny list: secrets, password files, wallets, key stores, ID and bank documents are denied — and ordinary files are not', () => {
  const denied = ['.env', '.env.local', 'passwords.txt', 'My_Passwords-2024.xlsx', 'AadhaarCard.pdf', 'aadhar scan.jpg', 'Aadhaar Card.pdf', 'bank statement oct.pdf', 'bank_statement.pdf', 'Passport copy.png',
    'driving licence.jpg', 'PAN card.pdf', 'vault.kdbx', 'id_rsa', 'id_ed25519', 'server.pem', 'my.wallet', 'wallet.dat', 'seed phrase.txt', 'recovery_phrase.txt', 'metamask backup.json', 'credentials.json', 'logins.csv', 'api keys.txt', 'credit card details.txt'];
  for (const n of denied) assert.ok(indexDenied(path.join(ROOT, 'x', n)), 'should be denied: ' + n);
  for (const n of ['.ssh/config', '.aws/credentials', 'node_modules/x/index.js', '.git/HEAD']) assert.ok(indexDenied(path.join(ROOT, 'x', n)), 'protected folder: ' + n);
  const ok = ['Resume.pdf', 'lecture notes.txt', 'marks.xlsx', 'keynote.pptx', 'loginpage.html', 'Passing marks 2025.txt', 'thermo.txt', 'holiday photo.jpg', 'invoice 22.pdf', 'Screenshot 2026-11-30.png', 'résumé.docx'];
  for (const n of ok) assert.equal(indexDenied(path.join(ROOT, 'x', n)), null, 'should be allowed: ' + n);
});

test('a denied file is never read, never listed, never in the index file on disk, never in a result', async () => {
  const { stats, reads } = await enabledIndex();
  assert.ok(stats.denied >= 9, 'denied count ' + stats.denied);
  for (const p of reads) assert.equal(indexDenied(p), null, 'readContent was called on a denied path: ' + p);
  const raw = indexText();
  assert.ok(raw.length > 0);
  for (const m of DENIED_MARKERS) assert.ok(!raw.includes(m), 'index file contains ' + m);
  for (const q of ['password', 'aadhaar card', 'bank statement', 'wallet', 'ssh key', 'SUPERSECRET', 'passport']) {
    const r = await FI.searchFiles(q, { embedder: fakeEmbedder() });
    assert.ok(r.ok);
    for (const x of r.results) assert.equal(indexDenied(x.path), null, `"${q}" surfaced ${x.path}`);
  }
});

test('meaning search: a file is found by what it is about even when its name shares no word with the request', async () => {
  await enabledIndex();
  const emb = fakeEmbedder();
  const a = await FI.searchFiles('the pdf my professor sent about machine learning', { embedder: emb });
  assert.equal(a.mode, 'semantic');
  assert.ok(a.results.slice(0, 2).some((r) => r.name === 'Prof_Rao_lecture.txt'), JSON.stringify(a.results.map((r) => r.name)));
  assert.ok(a.results.slice(0, 2).some((r) => r.name === 'ml_week3_notes.txt'));
  const b = await FI.searchFiles('bro that excel with my grades', { embedder: emb });
  assert.equal(b.results[0].name, 'semester5_results.csv');
  const c = await FI.searchFiles('curriculum vitae', { embedder: emb });
  assert.equal(c.results[0].name, 'Resume_Samith_2025.txt');
  const d = await FI.searchFiles('heat and entropy homework', { embedder: emb });
  assert.equal(d.results[0].name, 'thermo.txt');
  const none = await FI.searchFiles('quantum cooking recipes for dinosaurs', { embedder: emb });
  assert.equal(none.results.length, 0, 'unrelated request returns nothing instead of the closest junk');
});

test('keyword fallback is honest (mode says so), survives typos, and works with no embedder at all', async () => {
  await enabledIndex({ embedder: null });
  assert.equal(FI.fileBrainStatus().withVectors, 0);
  const r = await FI.searchFiles('find my resme', { embedder: null });          // typo
  assert.equal(r.mode, 'keyword'); assert.match(r.note, /words only/i);
  assert.equal(r.results[0].name, 'Resume_Samith_2025.txt');
  const r2 = await FI.searchFiles('fest', { embedder: null });
  assert.equal(r2.results[0].name, 'fest_plan.txt');
  const r3 = await FI.searchFiles('gradient descent', { embedder: null });       // content, not name
  assert.equal(r3.results[0].name, 'ml_week3_notes.txt');
});

test('filters: type (with aliases) and since (relative or ISO) narrow the result; filter-only queries return the newest', async () => {
  await enabledIndex();
  const emb = fakeEmbedder();
  const img = await FI.searchFiles('', { type: 'screenshot', embedder: emb });
  assert.equal(img.mode, 'recent'); assert.deepEqual(img.results.map((r) => r.name), ['Screenshot 2026-11-30.png']);
  const recent = await FI.searchFiles('', { since: '7d', type: 'doc', embedder: emb });
  assert.deepEqual(new Set(recent.results.map((r) => r.name)), new Set(['ml_week3_notes.txt', 'Prof_Rao_lecture.txt', 'thermo.txt']));
  assert.ok(recent.results[0].modified >= recent.results.at(-1).modified, 'newest first');
  const iso = await FI.searchFiles('', { since: new Date(NOW - 15 * DAY).toISOString().slice(0, 10), type: 'sheet', embedder: emb });
  assert.deepEqual(iso.results.map((r) => r.name), []);                         // the csv is 20 days old
  const bad = await FI.searchFiles('x', { type: 'sandwich' }); assert.equal(bad.ok, false);
  const badDate = await FI.searchFiles('x', { since: 'whenever' }); assert.equal(badDate.ok, false);
  const inFolder = await FI.searchFiles('', { folder: path.join(FIX, 'Downloads'), embedder: emb });
  assert.ok(inFolder.results.length > 0 && inFolder.results.every((r) => r.path.includes('Downloads')));
});

test('incremental re-index: unchanged files are not re-read or re-embedded; changes, additions and deletions are picked up', async () => {
  const calls = [];
  const emb = fakeEmbedder(calls);
  const { stats } = await enabledIndex({ embedder: emb });
  assert.ok(stats.added >= 10 && stats.unchanged === 0);
  const firstCalls = calls.length;
  let reads = 0;
  const again = await FI.indexFiles({ embedder: emb, readContent: async () => { reads++; return ''; }, now: NOW });
  assert.equal(again.added, 0); assert.equal(again.updated, 0); assert.equal(again.removed, 0); assert.equal(again.unchanged, stats.added);
  assert.equal(reads, 0, 'unchanged files were re-read'); assert.equal(calls.length, firstCalls, 'unchanged files were re-embedded');
  // change one, add one, delete one
  write('Documents/fest_plan.txt', 'college fest event budget and sponsors and a much longer plan', 0);
  write('Documents/new_invoice.txt', 'invoice payment receipt amount', 0);
  fs.rmSync(path.join(FIX, 'Documents/thermo.txt'));
  const third = await FI.indexFiles({ embedder: emb, readContent: async (abs) => fs.readFileSync(abs, 'utf-8'), now: NOW });
  assert.equal(third.updated, 1); assert.equal(third.added, 1); assert.equal(third.removed, 1);
  const gone = await FI.searchFiles('entropy enthalpy', { embedder: emb }); assert.equal(gone.results.length, 0);
  const inv = await FI.searchFiles('payment receipt', { embedder: emb }); assert.equal(inv.results[0].name, 'new_invoice.txt');
});

test('embedder failure mid-run keeps the files (keyword search still works) and reports the error', async () => {
  buildFixture();
  FI.setFileSource({ enabled: true, folders: [path.join(FIX, 'Documents')] });
  const r = await FI.indexFiles({ embedder: async () => { throw new Error('model offline'); }, readContent: async () => '', now: NOW });
  assert.equal(r.ok, true); assert.equal(r.embedError, 'model offline'); assert.equal(r.mode, 'keyword');
  const s = await FI.searchFiles('resume', { embedder: null }); assert.equal(s.results[0].name, 'Resume_Samith_2025.txt');
});

test('switching the source off deletes the data at once; removing a folder deletes just that folder\'s files', async () => {
  await enabledIndex();
  assert.ok(FI.fileBrainStatus().files > 5);
  const r = FI.setFileSource({ folders: [path.join(FIX, 'Documents')] });          // drop Downloads and Pictures
  assert.equal(r.ok, true);
  const s = await FI.searchFiles('', { embedder: null, limit: 30 });
  assert.ok(s.results.length > 0 && s.results.every((x) => x.path.includes('Documents')), 'files from a removed folder remain');
  const off = FI.setFileSource({ enabled: false });
  assert.equal(off.wiped, true);
  assert.equal(indexText(), ''); assert.equal(FI.fileBrainStatus().files, 0);
  assert.equal((await FI.searchFiles('resume')).ok, false);
  assert.equal(loadStatusEnabled(), false);
});
const loadStatusEnabled = () => FI.loadSources().files.enabled;

test('choosing a protected or missing folder is refused', () => {
  fresh();
  fs.mkdirSync(path.join(FIX, '.ssh'), { recursive: true });
  assert.equal(FI.setFileSource({ enabled: true, folders: [path.join(FIX, '.ssh')] }).ok, false);
  assert.equal(FI.setFileSource({ enabled: true, folders: [path.join(FIX, 'nope')] }).ok, false);
  assert.equal(FI.setFileSource({ enabled: true, folders: [path.join(FIX, 'Passport scans')] }).ok, false);
  assert.equal(FI.fileBrainStatus().enabled, false, 'a refused request must not switch anything on');
});

test('a torn line in the index file is skipped, not fatal', async () => {
  await enabledIndex();
  fs.appendFileSync(path.join(FI.brainDir(), 'file-index.jsonl'), '{"p":"broken\n');
  const r = await FI.searchFiles('resume', { embedder: null }); assert.equal(r.ok, true); assert.equal(r.results[0].name, 'Resume_Samith_2025.txt');
});

test('shouldPause (battery) holds an index run off; maxFiles bounds the work', async () => {
  buildFixture();
  FI.setFileSource({ enabled: true, folders: [path.join(FIX, 'Documents'), path.join(FIX, 'Downloads')] });
  const p = await FI.indexFiles({ embedder: null, shouldPause: async () => true }); assert.equal(p.ok, false); assert.equal(p.paused, true);
  const c = await FI.indexFiles({ embedder: null, readContent: async () => '', maxFiles: 3 }); assert.equal(c.ok, true); assert.equal(c.capped, true); assert.equal(c.total, 3);
});

test('folder overview: counts, biggest, duplicates by size+hash, old installers; protected items counted, never listed; only chosen folders', async () => {
  await enabledIndex();
  const o = await FI.folderOverview(path.join(FIX, 'Downloads'), { now: NOW });
  assert.equal(o.ok, true); assert.equal(o.totalFiles, 5);
  assert.equal(o.duplicates.length, 1); assert.equal(o.duplicates[0].copies, 2);
  assert.deepEqual(new Set(o.duplicates[0].paths.map((p) => path.basename(p))), new Set(['copy_a.bin', 'copy_b.bin']));   // other.bin: same size, different bytes
  assert.equal(o.duplicateBytes, 4096);
  assert.deepEqual(o.oldInstallers.map((i) => path.basename(i.path)), ['setup_node.exe']);                             // fresh_setup.msi is 5 days old
  assert.equal(o.biggest[0].bytes, 5000); assert.equal(o.byType.installer.count, 2);
  const docs = await FI.folderOverview(path.join(FIX, 'Documents'), { now: NOW });
  assert.ok(docs.hiddenCount >= 9, 'protected items are counted but not listed');
  assert.ok(!JSON.stringify(docs).includes('passwords') && !JSON.stringify(docs).includes('Aadhaar'));
  const outside = await FI.folderOverview(ROOT); assert.equal(outside.ok, false); assert.match(outside.error, /not one of the folders/);
});

test('parseSince / queryTokens / normaliseType understand the loose ways people say things', () => {
  assert.equal(FI.parseSince('7d', NOW), NOW - 7 * DAY);
  assert.equal(FI.parseSince('2 weeks', NOW), NOW - 14 * DAY);
  assert.equal(FI.parseSince('2 weeks ago', NOW), NOW - 14 * DAY);
  assert.equal(FI.parseSince('3h', NOW), NOW - 3 * 3600_000);
  assert.equal(FI.parseSince('last month', NOW), NOW - 31 * DAY);
  assert.ok(FI.parseSince('yesterday', NOW) < NOW && FI.parseSince('yesterday', NOW) > NOW - 2 * DAY);
  assert.equal(FI.parseSince('2026-11-20'), Date.parse('2026-11-20'));
  assert.equal(FI.parseSince(''), null); assert.equal(FI.parseSince('someday'), null);
  assert.deepEqual(FI.queryTokens('Bro find my resume pdf plz'), ['resume', 'pdf']);
  assert.deepEqual(FI.queryTokens('aa assignment file ki date vachindi'), ['aa', 'assignment', 'ki', 'date']);
  assert.equal(FI.normaliseType('PDF'), 'doc'); assert.equal(FI.normaliseType('Excel'), 'sheet'); assert.equal(FI.normaliseType('photos'), 'image'); assert.equal(FI.normaliseType('nonsense'), null);
  assert.equal(FI.fileTypeOf('a.PDF'), 'doc'); assert.equal(FI.fileTypeOf('a.csv'), 'sheet'); assert.equal(FI.fileTypeOf('a.xyz'), 'other');
});

test('the debouncer fires once after a burst (fake timers)', () => {
  const pending = []; let fired = 0;
  const d = FI.makeDebouncer(() => fired++, 1000, { setT: (fn) => { const t = { fn }; pending.push(t); return t; }, clearT: (t) => { t.cleared = true; } });
  d(); d(); d();
  assert.equal(pending.filter((t) => !t.cleared).length, 1, 'only the last timer is live');
  pending.find((t) => !t.cleared).fn(); assert.equal(fired, 1);
  d(); d.cancel(); assert.ok(pending.at(-1).cleared);
});

test('the tools: registered with the lane contract, report honestly, work through the handler', async () => {
  for (const t of Object.values(LANE_E_TOOLS)) {
    assert.equal(typeof t.handler, 'function'); assert.equal(typeof t.verify, 'function'); assert.ok(t.schema && t.description.length < 260, t.id + ' description should be one short sentence');
  }
  fresh();
  const off = await LANE_E_TOOLS.brain_find_files.handler({ query: 'resume' });
  const offV = await LANE_E_TOOLS.brain_find_files.verify({}, off);
  assert.equal(offV.verified, false); assert.match(offV.evidence, /off/i);
  await enabledIndex();
  const emb = fakeEmbedder();
  // the tool calls searchFiles with the default embedder; make it deterministic by using keyword mode (no vectors are loaded for default)
  const r = await LANE_E_TOOLS.brain_find_files.handler({ query: 'resume', type: 'doc' });
  const v = await LANE_E_TOOLS.brain_find_files.verify({}, r);
  assert.equal(v.verified, true); assert.match(v.evidence, /Resume_Samith_2025\.txt/);
  const ov = await LANE_E_TOOLS.brain_folder_overview.handler({ path: path.join(FIX, 'Downloads') });
  assert.match((await LANE_E_TOOLS.brain_folder_overview.verify({}, ov)).evidence, /5 file\(s\).*1 duplicate group/);
  void emb;
  const reg = await import('../agent/v3/toolRegistry.js');
  assert.ok(reg.getTool('brain_find_files') && reg.getTool('brain_folder_overview'));
});

test('tool selection and prompt: RETRIEVAL requests offer the brain tools; creating/saving/other requests do not (prompt-size budget)', () => {
  for (const g of ['find my resume pdf', 'what is taking space in downloads', 'the ppt from last month about the fest', 'bro that doc kaha hai in my documents', 'any duplicate photos in pictures',
    'where did i save the invoice', 'aa assignment file ki date vachindi 2 weeks back', 'show me the excel i downloaded yesterday', 'old setup files i dont need', 'find that ai agents doc i made']) {
    const names = selectToolNames(g);
    assert.ok(names.has('brain_find_files') && names.has('brain_folder_overview'), 'not offered for: ' + g);
    assert.match(composePrompt({ goal: g, today: 'x', places: '' }), /brain_find_files/);
  }
  for (const g of ['pause the video', 'make a word document with a 5-line summary of AI agents', 'open notepad and write my notes then save them to my desktop', 'research and compare the best budget phones then save a report to my documents and remind me tomorrow',
    'create a folder called college on desktop', 'open instagram']) {
    assert.ok(!selectToolNames(g).has('brain_find_files'), 'wrongly offered for: ' + g);
    assert.ok(!/brain_find_files/.test(composePrompt({ goal: g, today: 'x' })), 'prompt mentions it for: ' + g);
  }
});

test('API: status, opt-in, refuse a protected folder, index in the background, wipe', async () => {
  fresh(); write('Documents/a.txt', 'hello', 1);
  const routes = {};
  mountBrainRoutes({ get: (p, h) => (routes['GET ' + p] = h), post: (p, h) => (routes['POST ' + p] = h), delete: (p, h) => (routes['DELETE ' + p] = h) });
  const call = (key, body) => new Promise((resolve) => { const res = { code: 200, status(c) { this.code = c; return this; }, json(o) { resolve({ code: this.code, body: o }); } }; routes[key]({ body }, res); });
  const s0 = await call('GET /api/v3/brain/files'); assert.equal(s0.body.enabled, false); assert.ok(Array.isArray(s0.body.suggestedFolders));
  assert.equal((await call('POST /api/v3/brain/files/index')).code, 400, 'indexing while off is refused');
  fs.mkdirSync(path.join(FIX, '.ssh'), { recursive: true });
  assert.equal((await call('POST /api/v3/brain/files/source', { enabled: true, folders: [path.join(FIX, '.ssh')] })).code, 400);
  const on = await call('POST /api/v3/brain/files/source', { enabled: true, folders: [path.join(FIX, 'Documents')] });
  assert.equal(on.code, 200); assert.equal(on.body.status.enabled, true);
  const kick = await call('POST /api/v3/brain/files/index'); assert.equal(kick.body.started, true);
  for (let i = 0; i < 100 && !FI.loadSources().files.lastIndexedAt; i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(FI.loadSources().files.lastIndexedAt, 'background index finished');
  const wiped = await call('DELETE /api/v3/brain/files'); assert.equal(wiped.body.status.enabled, false); assert.equal(wiped.body.status.files, 0);
});

test.after(() => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ } });
