import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Every test runs against its own rules file: the real %LOCALAPPDATA%\Sammy\rules.json is never touched.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-rules-'));
process.env.SAMMY_RULES_FILE = path.join(dir, 'rules.json');

const R = await import('../agent/v3/userRules.js');
const { LANE_C_TOOLS } = await import('../agent/v3/tools/laneC.js');
const reset = () => { try { fs.unlinkSync(process.env.SAMMY_RULES_FILE); } catch { /* none */ } };

// A stand-in for the small model: returns whatever JSON the test scripts, and counts calls.
const fakeModel = (rules, { raw } = {}) => { const f = async () => { f.calls++; return raw ?? JSON.stringify({ rules }); }; f.calls = 0; return f; };

// ── The gate (docs/lanes/LANE_C.md, Phase 13 held-out table) ─────────────────
const TEACHING = [
  'like reel means u need press on that heart symbol',
  'when i say like reel means u need press on that heart sysmbol not name when i ask who liked this rel then need to click likes',
  'unmute means see here bottom right of reel u can see sound bar sybmol',
  'i told like the reel means u need to doduble tap reel',
  'u can see that side arrows okay u can press down arrow remeber that dont let me tell evevrythying',
  'when I say music I mean YouTube Music, not Spotify',
  'always open things in Sammy Browser',
  'never use Google, use DuckDuckGo',
  'jab main next bolun matlab agla reel, gaana nahi',
  'nenu play ante youtube lo, spotify lo kaadu',
  'listen, "dark" is what i call night light',
  'bro remember when i say save it i mean bookmark the page',
  'hamesha pehle sammy browser me kholna',
];
for (const t of TEACHING) test(`gate fires on teaching: "${t.slice(0, 60)}"`, () => assert.equal(R.looksLikeTeaching(t).hit, true));

const NOT_TEACHING = ['what is 17 times 23', 'play kesariya song', 'open instagram', 'i like this song', 'paly veera veera', 'scroll', 'find my resume pdf'];
for (const t of NOT_TEACHING) test(`gate stays quiet on a normal request: "${t}"`, () => assert.equal(R.looksLikeTeaching(t, { lastTurn: { goal: 'x', summary: 'y' } }).hit, false));

test('a correction needs something to correct, and must start the sentence', () => {
  assert.equal(R.looksLikeTeaching('no bro go back').hit, false);
  assert.equal(R.looksLikeTeaching('no bro go back', { lastTurn: { goal: 'go back', summary: 'played a song' } }).hit, true);
  assert.equal(R.looksLikeTeaching('nah bro the other way, the heart', { lastTurn: { goal: 'like', summary: 'opened likes' } }).hit, true);
  assert.equal(R.looksLikeTeaching('i know nothing about that', { lastTurn: { goal: 'a', summary: 'b' } }).hit, false);
});

test('no model call when the gate misses, and none for sensitive text', async () => {
  reset();
  const m = fakeModel([{ when: 'x y', means: 'do z', confidence: 1 }]);
  assert.equal(await R.proposeRule('u', 'open instagram please', { complete: m }), null);
  assert.equal(m.calls, 0);
  for (const s of ['remember my password is hunter2', 'when I say login use otp 123456', 'always use my card 4111 1111 1111 1111']) {
    assert.equal(await R.proposeRule('u', s, { complete: m }), null, s);
  }
  assert.equal(m.calls, 0, 'sensitive text must never reach a model');
  assert.equal(R.listRules('u').length, 0);
});

test('the model answer is CHECKED: low confidence, bad site, empty trigger, secrets and extras are dropped', () => {
  const v = R.validateRules({ rules: [
    { when: 'like reel', means: 'press the heart', site: 'https://www.example.com/path', confidence: 0.9 },
    { when: 'weak', means: 'guess', confidence: 0.3 },
    { when: '', means: 'no trigger', confidence: 1 },
    { when: 'two words', means: 'ok', site: 'not a host', confidence: 0.8 },
    { when: 'pw thing', means: 'use password is hunter2', confidence: 1 },
    { when: 'one', means: 'first', confidence: 1 }, { when: 'two', means: 'second', confidence: 1 },
  ] });
  assert.equal(v.length, 3);                                   // capped at 3
  assert.equal(v[0].site, 'example.com');
  assert.equal(v[1].site, null);
  assert.deepEqual(R.validateRules({ rules: 'nope' }), []);
  assert.deepEqual(R.validateRules(null), []);
});

test('an unavailable model is reported, not treated as "nothing taught"', async () => {
  const p = await R.proposeRule('u', 'always do the thing', { complete: async () => null });
  assert.equal(p.unavailable, true);
  assert.match(p.message, /say it again/i);
  const garbage = await R.proposeRule('u', 'always do the thing', { complete: fakeModel(null, { raw: 'not json at all' }) });
  assert.equal(garbage, null);
});

test('propose does NOT save; only a yes does; a no saves nothing', async () => {
  reset();
  const rule = { when: 'like reel', means: 'press the heart icon', site: 'example.com', confidence: 0.95 };
  const p = await R.proposeRule('u1', 'like reel means press the heart', { complete: fakeModel([rule]), url: 'https://example.com/x' });
  assert.equal(p.proposed, true);
  assert.match(p.question, /remember that/i);
  assert.equal(R.listRules('u1').length, 0, 'nothing is stored before the user answers');
  assert.equal(R.answerPending('u1', p.id, false).saved, 0);
  assert.equal(R.listRules('u1').length, 0);
  assert.equal(R.answerPending('u1', p.id, true).ok, false, 'a pending proposal cannot be answered twice');

  const p2 = await R.proposeRule('u1', 'like reel means press the heart', { complete: fakeModel([rule]) });
  const a = R.answerPending('u1', p2.id, true);
  assert.equal(a.saved, 1);
  assert.equal(R.listRules('u1')[0].when, 'like reel');
  assert.equal(R.listRules('other-user').length, 0, 'rules are per user');
});

test('one message can hold two rules and neither is lost', async () => {
  reset();
  const m = fakeModel([
    { when: 'like', means: 'press the heart icon', confidence: 0.9 },
    { when: 'who liked this', means: 'open the likes list', confidence: 0.9 },
  ]);
  const p = await R.proposeRule('u', 'when i say like press the heart, when i ask who liked this click likes', { complete: m });
  assert.equal(p.rules.length, 2);
  assert.equal(R.answerPending('u', p.id, true).saved, 2);
  assert.equal(R.listRules('u').length, 2);
});

test('a newer rule for the same trigger REPLACES the older one', () => {
  reset();
  R.saveRule('u', { when: 'like reel', means: 'double tap the video', site: 'a.com' });
  const second = R.saveRule('u', { when: 'like  reel', means: 'press the heart', site: 'a.com' });
  assert.equal(second.replaced, true);
  const list = R.listRules('u');
  assert.equal(list.length, 1);
  assert.equal(list[0].means, 'press the heart');
  R.saveRule('u', { when: 'like reel', means: 'other site rule', site: 'b.com' });
  assert.equal(R.listRules('u').length, 2, 'the same words on another site are a different rule');
});

test('rules are matched by MEANING, not by the words that were taught', () => {
  reset();
  R.saveRule('u', { when: 'like reel', means: 'press the heart icon, never the count', site: 'example.com' });
  R.saveRule('u', { when: 'music', means: 'use the music site, not the other app' });
  const ids = (goal, url = '') => R.rulesFor('u', { goal, url }).map((r) => r.when);
  for (const g of ['heart this one', 'give it a like bro', 'like karo', 'lik the reel']) assert.deepEqual(ids(g, 'https://www.example.com/reels/1'), ['like reel'], g);
  for (const g of ['play some music', 'music laga do', 'gaana laga do']) assert.ok(ids(g).includes('music'), g);
  assert.deepEqual(ids('open notepad', 'https://www.example.com/'), []);
  assert.deepEqual(ids('open my files'), []);
  assert.deepEqual(ids('heart this one', 'https://other-site.org/'), [], 'a rule taught for one site is not applied on another');
});

test('a standing preference always applies, after the specific rules', () => {
  reset();
  R.saveRule('u', { when: '*', means: 'open things in the app browser' });
  R.saveRule('u', { when: 'next', means: 'go to the next item' });
  const r = R.rulesFor('u', { goal: 'next one please' });
  assert.deepEqual(r.map((x) => x.when), ['next', '*']);
  assert.deepEqual(R.rulesFor('u', { goal: 'anything else' }).map((x) => x.when), ['*']);
});

test('caps: 100 rules stored, at most 5 and 300 tokens applied', () => {
  reset();
  // A store already holding the maximum (written directly, so the test is fast), then one more is saved.
  const full = Array.from({ length: R.MAX_RULES }, (_, i) => ({ id: `r${i}`, when: `trigger${i} word`, means: `do thing number ${i}`, site: null, at: 1000 + i, uses: 0 }));
  fs.writeFileSync(process.env.SAMMY_RULES_FILE, JSON.stringify({ version: 1, users: { u: full } }));
  assert.equal(R.listRules('u').length, R.MAX_RULES);
  R.saveRule('u', { when: 'brand new thing', means: 'newest rule' });
  const after = R.listRules('u');
  assert.equal(after.length, R.MAX_RULES, 'never more than the maximum');
  assert.equal(after[0].means, 'newest rule', 'the newest is kept');
  assert.equal(after.some((r) => r.id === 'r0'), false, 'the oldest is dropped');
  reset();
  const many = Array.from({ length: 12 }, (_, i) => ({ id: `m${i}`, when: 'common', means: `a fairly long instruction that goes on a while to use tokens ${'x'.repeat(40)} ${i}`, site: `s${i}.example.com`, at: 2000 + i, uses: 0 }));
  fs.writeFileSync(process.env.SAMMY_RULES_FILE, JSON.stringify({ version: 1, users: { u: many } }));
  R.saveRule('u', { when: '*', means: 'standing' });
  const applied = R.rulesFor('u', { goal: 'common' });
  assert.ok(applied.length <= R.MAX_APPLIED);
  const tokens = applied.reduce((n, r) => n + Math.ceil(`${r.when} ${r.means}`.length / 3.6) + 6, 0);
  assert.ok(tokens <= R.MAX_RULE_TOKENS, `${tokens} tokens`);
});

test('forget that / delete / clear', () => {
  reset();
  R.saveRule('u', { when: 'one', means: 'first' });
  R.saveRule('u', { when: 'two', means: 'second' });
  const f = R.forgetLast('u');
  assert.equal(f.forgot.when, 'two');
  assert.deepEqual(R.listRules('u').map((r) => r.when), ['one']);
  assert.equal(R.deleteRule('u', R.listRules('u')[0].id).removed, 1);
  assert.equal(R.forgetLast('u').ok, false);
  R.saveRule('u', { when: 'three', means: 'x' });
  assert.equal(R.clearRules('u').removed, 1);
});

test('nothing sensitive is ever stored, even if a caller tries', () => {
  reset();
  assert.equal(R.saveRule('u', { when: 'login', means: 'type the password is hunter2' }).ok, false);
  assert.equal(R.listRules('u').length, 0);
  const saved = R.saveRule('u', { when: 'ok thing', means: 'press down arrow key', text: 'remember key sk-abcdef1234567890abcd' });
  assert.equal(saved.ok, true);
  assert.equal(JSON.stringify(R.listRules('u')).includes('sk-abcdef'), false);
});

test('rules survive a restart: they are read back from the file', () => {
  reset();
  R.saveRule('u', { when: 'persist me', means: 'still here' });
  const onDisk = JSON.parse(fs.readFileSync(process.env.SAMMY_RULES_FILE, 'utf8'));
  assert.equal(onDisk.users.u[0].when, 'persist me');
  assert.equal(R.rulesFor('u', { goal: 'persist me please' })[0].means, 'still here');
});

test('the planner block says rules override playbooks; empty when none apply', () => {
  reset();
  R.saveRule('u', { when: 'like reel', means: 'press the heart', site: 'a.com' });
  const block = R.rulesPrompt(R.rulesFor('u', { goal: 'like reel', url: 'https://a.com/' }));
  assert.match(block, /override any playbook/);
  assert.match(block, /means the same thing as its trigger/);
  assert.match(block, /press the heart/);
  assert.equal(R.rulesPrompt([]), '');
  assert.equal(R.rulesEvent([{ id: 'x' }]).count, 1);
});

test('rules_list and rules_forget tools use the caller\'s own rules', async () => {
  reset();
  R.saveRule('me', { when: 'alpha', means: 'first thing' });
  R.saveRule('you', { when: 'beta', means: 'second thing' });
  const l = await LANE_C_TOOLS.rules_list.handler({}, { storageKey: 'me' });
  assert.equal(l.count, 1);
  const f = await LANE_C_TOOLS.rules_forget.handler({}, { storageKey: 'me' });
  assert.equal(f.ok, true);
  assert.equal(R.listRules('you').length, 1, "another user's rule is untouched");
  assert.equal((await LANE_C_TOOLS.rules_forget.handler({}, { storageKey: 'me' })).ok, false);
});

test('no site, app or example phrase is hard-coded in userRules.js (golden rule)', () => {
  const src = fs.readFileSync(new URL('../agent/v3/userRules.js', import.meta.url), 'utf8').toLowerCase();
  for (const banned of ['instagram', 'youtube', 'hotstar', 'whatsapp', 'heart', 'like reel', 'spotify', 'duckduckgo']) assert.equal(src.includes(banned), false, `userRules.js must not mention "${banned}"`);
});
