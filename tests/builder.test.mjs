// Phase 29 Builder. Fake model only; real filesystem, a real static server and (when installed) a real headless Chrome on a random port.
// This proves the sandbox, the allow list and the preview judgement. It does NOT prove a live model builds good sites.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as B from '../agent/v3/builder.js';
import { LANE_F_TOOLS, BUILDER_TOOL_NAMES } from '../agent/v3/tools/laneF.js';
import { groupsFor, selectToolNames } from '../agent/v3/toolSelect.js';
import { composePrompt } from '../agent/v3/prompt.js';
import { TOOLS } from '../agent/v3/toolRegistry.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-bld-test-'));
B._setRootForTests(root);
test.after(() => { B._reset(); try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* */ } });

const mk = (n) => B.createProject(n).slug;

test('slugify makes safe folder names, even from hostile or empty input', () => {
  assert.equal(B.slugify('My Cool Portfolio!!'), 'my-cool-portfolio');
  assert.equal(B.slugify('../../Windows'), 'windows');
  assert.match(B.slugify('???'), /^project-/);
});

test('path escapes are refused: .., absolute, drive, UNC, NUL', async () => {
  const s = mk('escape-test');
  for (const bad of ['../x.txt', 'a/../../x.txt', '..\\x.txt', '/etc/passwd', 'C:\\Windows\\x.txt', 'c:x.txt', '\\\\server\\share\\x', 'a\0b.txt', path.join(root, 'abs.txt')]) {
    const r = await B.writeFiles(s, [{ path: bad, content: 'x' }]);
    assert.equal(r.ok, false, `should refuse ${JSON.stringify(bad)}`);
  }
  assert.equal(fs.existsSync(path.join(root, 'x.txt')), false);
  assert.equal(fs.existsSync(path.join(root, 'abs.txt')), false);
});

test('one bad path refuses the whole batch (no half-written project)', async () => {
  const s = mk('batch-test');
  const r = await B.writeFiles(s, [{ path: 'ok.txt', content: 'a' }, { path: '../bad.txt', content: 'b' }]);
  assert.equal(r.ok, false);
  assert.equal(fs.existsSync(path.join(root, s, 'ok.txt')), false);
});

test('symlinks and junctions inside a project are refused (read and write)', async () => {
  const s = mk('link-test');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-outside-'));
  try {
    fs.symlinkSync(outside, path.join(root, s, 'evil'), 'junction');
  } catch { fs.rmSync(outside, { recursive: true, force: true }); return; }        // cannot create links here: nothing to test
  const r = await B.writeFiles(s, [{ path: 'evil/pwned.txt', content: 'x' }]);
  assert.equal(r.ok, false);
  assert.equal(fs.existsSync(path.join(outside, 'pwned.txt')), false);
  assert.equal(B.resolveInProject(s, 'evil').ok, false);
  fs.rmSync(outside, { recursive: true, force: true });
});

test('a project folder that is itself a link is refused', () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-outside2-'));
  try { fs.symlinkSync(outside, path.join(root, 'linked-proj'), 'junction'); } catch { fs.rmSync(outside, { recursive: true, force: true }); return; }
  assert.equal(B.resolveInProject('linked-proj', 'a.txt').ok, false);
  fs.rmSync(outside, { recursive: true, force: true });
});

test('commands: allow list accepts the documented family and refuses everything else', () => {
  const s = mk('cmd-test');
  fs.writeFileSync(path.join(root, s, 'a.py'), 'print(1)'); fs.writeFileSync(path.join(root, s, 'a.js'), '1');
  const ok = ['npm init -y', 'npm install', 'npm install three vite --save-dev', 'npm i @scope/pkg@1.2.3', 'npm run build', 'npm run dev', 'npx vite', 'npx vite build', 'python -m http.server 8123', 'python a.py', 'python a.py --n 3', 'node a.js'];
  for (const c of ok) assert.equal(B.parseCommand(s, c).ok, true, c);
  const bad = ['npm install -g typescript', 'npm i --global x', 'npm install ./local', 'npm install https://evil.test/x.tgz', 'npm install git+https://x/y', 'npm publish', 'npm run build && del /s *', 'node a.js | more', 'node a.js > out.txt', 'node -e 1', 'python -c 1', 'python ../x.py', 'python C:\\x.py', 'python -m pip install x', 'python -m http.server 80', 'rm -rf .', 'del /s /q *', 'powershell -c x', 'curl http://x', 'git push', 'vercel --prod', 'npx create-react-app x', 'npx vite --config ../x', 'node ../a.js', 'node /abs/a.js', 'npm run "x y"', 'npm install $(whoami)', ''];
  for (const c of bad) assert.equal(B.parseCommand(s, c).ok, false, `should refuse: ${c}`);
});

test('runCommand runs node inside the sandbox cwd and refuses off-list commands without running them', async () => {
  const s = mk('run-test');
  await B.writeFiles(s, [{ path: 'hello.js', content: 'console.log("cwd=" + process.cwd()); require("fs").writeFileSync("made.txt","1")' }]);
  const r = await B.runCommand(s, 'node hello.js');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(r.output.toLowerCase().includes(path.join(root, s).toLowerCase()));
  assert.equal(fs.existsSync(path.join(root, s, 'made.txt')), true);
  const bad = await B.runCommand(s, 'del /s *.*');
  assert.equal(bad.ok, false);
  assert.match(B.getLogs(s).logs, /cwd=/);
});

test('a failing script reports the error text so the model can fix it', async () => {
  const s = mk('fail-test');
  await B.writeFiles(s, [{ path: 'bad.js', content: 'throw new Error("boom-marker")' }]);
  const r = await B.runCommand(s, 'node bad.js');
  assert.equal(r.ok, false);
  assert.match(r.output, /boom-marker/);
});

test('first npm install asks once: tool layer says confirm until install-ok exists', () => {
  const s = mk('confirm-test');
  const tool = LANE_F_TOOLS.project_run;
  assert.equal(tool.effectFor({ project: s, command: 'npm install three' }).confirm, true);
  assert.equal(tool.effectFor({ project: s, command: 'node a.js' }).confirm, false);
  assert.equal(tool.effectFor({ project: s, command: 'rm -rf /' }).confirm, false);   // refused in the handler; no prompt to approve it
  fs.writeFileSync(path.join(root, s, '.sammy', 'install-ok'), 'x');
  assert.equal(tool.effectFor({ project: s, command: 'npm install three' }).confirm, false);
});

test('big files go through the Thinker stub; without one the model is told to split the file', async () => {
  const s = mk('thinker-test');
  B.setThinker(null);
  const no = await B.writeFiles(s, [{ path: 'big.js', spec: 'a very long scene' }]);
  assert.equal(no.ok, false); assert.match(no.error, /big-file writer|smaller/);
  B.setThinker(async ({ path: p, spec }) => `// generated ${p}: ${spec}`);
  const yes = await B.writeFiles(s, [{ path: 'big.js', spec: 'a very long scene' }]);
  assert.equal(yes.ok, true);
  assert.match(fs.readFileSync(path.join(root, s, 'big.js'), 'utf8'), /generated big.js: a very long scene/);
  B.setThinker(null);
});

test('judgePreview: done needs loaded, zero console errors and every criterion visible', () => {
  assert.equal(B.judgePreview({ loaded: true, errors: [], text: 'Hello World Score: 0' }, ['hello', 'score']).done, true);
  assert.equal(B.judgePreview({ loaded: true, errors: ['x is not defined'], text: 'Hello' }, []).done, false);
  assert.deepEqual(B.judgePreview({ loaded: true, errors: [], text: 'Hello' }, ['Hello', 'Play']).missingCriteria, ['Play']);
  assert.equal(B.judgePreview({ loaded: false, errors: [], text: 'x' }, []).done, false);
  assert.equal(B.judgePreview({ loaded: true, errors: [], text: '   ' }, []).done, false);
});

test('rounds are limited, then the builder says to stop and be honest', async () => {
  const s = mk('rounds-test');
  const driver = { open: async () => ({ loaded: true, errors: ['still broken'], text: 'x', screenshot: null }), close() {} };
  let last;
  for (let i = 0; i < B.MAX_ROUNDS + 1; i++) last = await B.previewProject(s, { driver });
  assert.equal(last.ok, false); assert.match(last.error, /rounds used/);
});

test('fake-model loop: broken build -> read the console error -> fix -> preview passes (fake driver)', async () => {
  const s = mk('loop-test');
  // the fake "model" writes a page with a bug, the fake page-driver reports what a browser would say, the fake model fixes it
  const fakeDriverFor = () => ({
    open: async () => {
      const html = fs.readFileSync(path.join(root, s, 'index.html'), 'utf8');
      return { loaded: true, errors: /undefinedFn\(\)/.test(html) ? ['ReferenceError: undefinedFn is not defined'] : [], text: html.replace(/<[^>]+>/g, ' '), screenshot: null };
    }, close() {},
  });
  await B.writeFiles(s, [{ path: 'index.html', content: '<h1>Todo</h1><script>undefinedFn()</script>' }]);
  const r1 = await B.previewProject(s, { driver: fakeDriverFor(), criteria: ['Todo'] });
  assert.equal(r1.done, false); assert.match(r1.consoleErrors[0], /undefinedFn/);
  await B.writeFiles(s, [{ path: 'index.html', content: '<h1>Todo</h1><p>Add task</p>' }]);
  const r2 = await B.previewProject(s, { driver: fakeDriverFor(), criteria: ['Todo', 'Add task'] });
  assert.equal(r2.done, true);
});

test('preview refuses non-local addresses', async () => {
  const s = mk('url-test');
  const r = await B.previewProject(s, { url: 'https://example.com/', driver: { open: async () => ({}), close() {} } });
  assert.equal(r.ok, false);
});

test('static server serves project files, hides .sammy, and cannot be walked out of', async () => {
  const s = mk('static-test');
  await B.writeFiles(s, [{ path: 'index.html', content: '<h1>hi</h1>' }, { path: 'sub/a.css', content: 'b{}' }]);
  fs.writeFileSync(path.join(root, s, '.sammy', 'secret.txt'), 's');
  fs.writeFileSync(path.join(root, 'outside-secret.txt'), 'nope');
  const { url } = await B.serveStatic(s);
  assert.equal((await fetch(url)).status, 200);
  assert.match((await fetch(url + 'sub/a.css')).headers.get('content-type'), /css/);
  assert.equal((await fetch(url + '.sammy/secret.txt')).status, 403);
  const port = new URL(url).port;
  const raw = await new Promise((resolve) => { import('node:net').then(({ default: net }) => { const c = net.connect(Number(port), '127.0.0.1', () => c.write('GET /../outside-secret.txt HTTP/1.0\r\n\r\n')); let d = ''; c.on('data', (x) => { d += x; }); c.on('close', () => resolve(d)); }); });
  assert.doesNotMatch(raw, /nope/);
  B.stopProject(s);
});

// ── Real headless Chrome on a random port (skipped when no Chrome/Edge is installed) ──
const chrome = await B.chromePath();
test('a static site built by a fake model loads in a real Chrome preview and is judged done', { skip: !chrome && 'no Chrome/Edge installed' }, async () => {
  const s = mk('chrome-site');
  await B.writeFiles(s, [
    { path: 'index.html', content: '<!doctype html><html><head><title>Fest</title><link rel="stylesheet" href="style.css"></head><body><h1>College Fest 2026</h1><button id="b">Register</button><script src="main.js"></script></body></html>' },
    { path: 'style.css', content: 'h1{color:#c00}' },
    { path: 'main.js', content: 'document.getElementById("b").onclick=()=>{document.title="ok"}' },
  ]);
  const good = await B.previewProject(s, { criteria: ['College Fest 2026', 'Register'] });
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.equal(good.done, true, JSON.stringify(good));
  assert.ok(good.screenshot && fs.statSync(good.screenshot).size > 1000);
  // now break it: a console error and a missing criterion must both be caught by the real browser
  await B.writeFiles(s, [{ path: 'main.js', content: 'nope.missing()' }]);
  const bad = await B.previewProject(s, { criteria: ['College Fest 2026', 'Sponsors'] });
  assert.equal(bad.done, false);
  assert.ok(bad.consoleErrors.some((e) => /nope/.test(e)), JSON.stringify(bad));
  assert.deepEqual(bad.missingCriteria, ['Sponsors']);
  B.stopProject(s);
});

// ── Wiring: tools are registered, and build requests of many kinds pick the builder (non-builder requests do not) ──
test('builder tools are in the registry with the contract fields', () => {
  for (const id of BUILDER_TOOL_NAMES) { assert.ok(TOOLS[id] || TOOLS?.get?.(id), id); }
});

const BUILD = [
  'Hey Sammy, here, build me a insane 3D website for me, further my portfolio, kind of,',
  'bro mak me a todo app wiht dark mode, saves in localstorage',
  'ek python script likh jo meri photos ko date ke hisaab se rename kare',
  'make a node cli that counts words in every txt file',
  'build a snake game in the browser with arrow keys and a score',
  'create a landing page for my college fest, 3 sections',
  'make a dashboard page with a bar chart of my spending',
];
const NOT_BUILD = ['make a word document with a 5-line summary of AI agents', 'open jio hostor and play bigg boss s10 telgug', 'Find the cheapest option here', 'push it to vercel'];
test('build requests of different kinds switch the builder tools on; unrelated ones do not', () => {
  for (const g of BUILD) { assert.ok(groupsFor(g).has('builder'), g); for (const n of BUILDER_TOOL_NAMES) assert.ok(selectToolNames(g).has(n), `${n} for ${g}`); assert.match(composePrompt({ goal: g, today: 'x', places: 'x' }), /BUILDING THINGS/); }
  for (const g of NOT_BUILD) { assert.equal(groupsFor(g).has('builder'), false, g); assert.doesNotMatch(composePrompt({ goal: g, today: 'x', places: 'x' }), /BUILDING THINGS/); }
});
