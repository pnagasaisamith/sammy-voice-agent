import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SAMMY_BRAIN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-rec-'));
process.env.SAMMY_RULES_FILE = path.join(process.env.SAMMY_BRAIN_DIR, 'rules-none.json');
const R = await import('../brain/recall.js');
const P = await import('../brain/personal.js');
const C = await import('../brain/curator.js');
const F = await import('../brain/profile.js');
const NOW = new Date('2026-12-03T10:00:00Z').getTime();

const calls = [];
const fakeStore = (name, on, n, extra = {}) => ({ on: () => on, get: async (goal, win) => { calls.push({ name, goal, win }); return Array.from({ length: n }, (_, i) => ({ source: name, date: '2026-12-02', text: `${name} item ${i} ${'x'.repeat(extra.len || 20)}` })); } });
const stores = (o = {}) => ({ files: fakeStore('file', o.files ?? true, 4), history: fakeStore('history', o.history ?? true, 4), activity: fakeStore('activity', o.activity ?? true, 4), tasks: fakeStore('task', o.tasks ?? true, 4), memory: fakeStore('memory', o.memory ?? true, 4), rules: fakeStore('rule', true, 0) });

test('personal-question gate: own-past questions pass, ordinary requests do not', () => {
  for (const q of ['send me the notes I was reading yesterday', 'open the video I was watching last night', 'what did I ask you to do on Monday', 'find that pdf from last week', 'how much time did I spend on youtube', 'do you know my college', 'where is my resume file']) assert.equal(R.isPersonalQuestion(q), true, q);
  for (const q of ['open gmail', 'play some songs', 'what is the weather in pune', 'search gpu prices', 'open my gmail', 'who is the pm of india']) assert.equal(R.isPersonalQuestion(q), false, q);
});

test('routing picks sources from the wording', () => {
  assert.deepEqual(R.routeFor('find that pdf I downloaded'), ['files']);
  assert.ok(R.routeFor('the video I was watching last night').includes('history'));
  assert.ok(R.routeFor('how much time did I spend on instagram').includes('activity'));
  assert.ok(R.routeFor('what did I ask you on Monday').includes('tasks'));
  assert.ok(R.routeFor('do you know my college').includes('memory'));
});

test('ordinary request: nothing is queried and nothing is sent', async () => {
  calls.length = 0; const r = await R.recallFor('open gmail', { now: NOW, stores: stores() });
  assert.equal(r.personal, false); assert.equal(r.prompt, ''); assert.equal(calls.length, 0);
});

test('caps: ≤6 snippets and ≤600 tokens, tagged with source and date, spread across sources', async () => {
  const r = await R.recallFor('find that pdf file and the page I opened yesterday, what did I ask you', { now: NOW, stores: stores() });
  assert.ok(r.snippets.length <= 6 && r.snippets.length >= 3); assert.ok(r.tokens <= 600);
  assert.ok(new Set(r.snippets.map((s) => s.group)).size >= 2);
  assert.match(r.prompt, /\[file, 2026-12-02\]/);
  const big = { files: fakeStore('file', true, 6, { len: 900 }), history: fakeStore('history', true, 6, { len: 900 }), rules: fakeStore('rule', true, 0) };
  const r2 = await R.recallFor('that pdf file and page from yesterday', { now: NOW, stores: big });
  assert.ok(r2.tokens <= 600 && r2.snippets.length <= 6);
});

test('switched-off sources are never queried', async () => {
  calls.length = 0;
  const r = await R.recallFor('the pdf file and the page I opened yesterday', { now: NOW, stores: stores({ files: false, history: false }) });
  assert.ok(!calls.some((c) => c.name === 'file' || c.name === 'history'));
  assert.ok(!r.queried.includes('files') && !r.queried.includes('history'));
  assert.ok(r.snippets.every((s) => s.group !== 'files' && s.group !== 'history'));
});

test('the used-event matches exactly what was sent, and usedText reads naturally', async () => {
  const r = await R.recallFor('that pdf file I downloaded last week', { now: NOW, stores: { files: fakeStore('file', true, 2), rules: fakeStore('rule', true, 0) } });
  assert.equal(r.usedText, 'Used: 2 files'); assert.deepEqual(r.event.recall.used, { files: 2 }); assert.equal(r.event.recall.count, r.snippets.length);
  assert.equal(r.prompt.split('\n').filter((l) => l.startsWith('[')).length, r.snippets.length);
  const mixed = await R.recallFor('that file and the page I visited yesterday', { now: NOW, stores: { files: fakeStore('file', true, 2), history: fakeStore('history', true, 1), rules: fakeStore('rule', true, 0) } });
  assert.equal(mixed.usedText, 'Used: 2 files, 1 history item');
});

test('topicOf strips personal and time phrasing so the search sees only the topic', () => {
  assert.equal(R.topicOf('find that document I downloaded last week'), 'document');
  assert.equal(R.topicOf('the installer I got a few days ago'), 'installer');
  assert.equal(R.topicOf('send me the notes I was reading yesterday'), 'notes');
  assert.equal(R.topicOf('what did I ask you on Monday'), '');
  assert.equal(R.topicOf('that GPU site I opened'), 'gpu site');
});

test('time windows are read from the question and passed to the store', async () => {
  assert.ok(R.timeWindow('what did I ask you yesterday', NOW).to > R.timeWindow('what did I ask you yesterday', NOW).from);
  assert.equal(R.timeWindow('open gmail', NOW), null);
  calls.length = 0; await R.recallFor('what did I ask you on Monday', { now: NOW, stores: stores() });
  assert.ok(calls.some((c) => c.name === 'task' && c.win && c.win.to > c.win.from));
});

// ── Phase 28 ────────────────────────────────────────────────────────────────
test('profile brief: ≤250 tokens even with a lot of facts, and priority facts survive', async () => {
  const facts = [{ kind: 'name', value: 'Sam' }, { kind: 'college', value: 'NITK' }, { kind: 'city', value: 'Mangaluru' }, ...Array.from({ length: 60 }, (_, i) => ({ kind: 'favourite', value: `artist number ${i} with a long name` })), ...Array.from({ length: 40 }, (_, i) => ({ kind: 'project', value: `project ${i} something long here` }))];
  const b = await F.profileBrief({ now: NOW, inputs: { facts, rules: [{ means: 'Always prefer Sammy Browser' }], lessons: [], habits: ['Mostly uses chrome.'] } });
  assert.ok(b.tokens <= 250, 'tokens ' + b.tokens); assert.match(b.text, /Sam/); assert.match(b.text, /NITK/); assert.match(b.text, /Mangaluru/);
});

test('profile brief uses only switched-on sources, rebuilds only on change', async () => {
  P.forgetEverything(); F.resetProfileCache();
  assert.equal((await F.profileBrief({ now: NOW })).text, '');
  P.setPersonalSource('memory', true);
  C.upsert([{ kind: 'city', value: 'Mangaluru', source: 'I live in Mangaluru', expires: null }, { kind: 'favourite', value: 'Anirudh', source: 'I love Anirudh', expires: null }], { now: NOW });
  const a = await F.profileBrief({ now: NOW }); assert.match(a.text, /Mangaluru/); assert.equal(a.cached, false);
  const b = await F.profileBrief({ now: NOW }); assert.equal(b.cached, true);
  C.upsert([{ kind: 'city', value: 'Bangalore', source: 'I live in Bangalore', expires: null }], { now: NOW + 1000 });
  const c = await F.profileBrief({ now: NOW }); assert.equal(c.cached, false); assert.match(c.text, /Bangalore/);
  P.setPersonalSource('memory', false);
  const d = await F.profileBrief({ now: NOW }); assert.equal(d.text, ''); assert.equal(await F.profileBriefPrompt({ now: NOW }), '');
  P.setPersonalSource('memory', true); assert.equal((await F.profileBrief({ now: NOW })).text, '');                  // off wiped the facts
});
