import test from 'node:test';
import assert from 'node:assert/strict';
import { understand, rulesPass, repairToken, plannerGoal, editDistance } from '../agent/v3/understand.js';

const u = (g, context) => understand(g, { context, model: false });

test('typos in command words and sites are repaired, payload is not', async () => {
  assert.equal(repairToken('paly'), 'play');
  assert.equal(repairToken('yutube'), 'youtube');
  assert.equal(repairToken('plan'), null);          // real word, not a typo of play
  const r = await u('paly Blinding Lights on yutube');
  assert.equal(r.intent, 'media_play');
  assert.equal(r.normalized, 'play Blinding Lights on youtube');
  assert.equal(r.slots.query, 'Blinding Lights');
});

test('word order does not matter', async () => {
  const r = await u('on spotify zindagi play');
  assert.equal(r.normalized, 'play zindagi on spotify');
  assert.equal(r.slots.site, 'spotify');
});

test('Hinglish and Telugu-English', async () => {
  assert.equal((await u('gaana chala do')).normalized, 'play some music');
  const a = await u('youtube lo naatu naatu pettu');
  assert.equal(a.normalized, 'play naatu naatu on youtube');
  assert.equal((await u('is reel ko like karo')).intent, 'media_control');
  assert.match((await u('kal subah 7 baje yaad dilao gym jaana hai')).normalized, /remind me/);
});

test('very short and polite long commands', async () => {
  assert.equal((await u('pause')).normalized, 'pause');
  assert.equal((await u('pasue')).normalized, 'pause');
  const r = await u('Hey Sammy, could you please kindly play Tum Hi Ho for me on youtube, thanks');
  assert.equal(r.normalized, 'play Tum Hi Ho on youtube');
});

test('indirect ask and follow-up', async () => {
  assert.equal((await u("I'm bored, put some music")).normalized, 'play some music');
  const f = await u('do the same on spotify', { previousGoal: 'play Kesar on youtube' });
  assert.equal(f.intent, 'follow_up');
  assert.equal(f.normalized, 'play Kesar on spotify');
});

test('never touches clear unrelated English; never invents', async () => {
  const g = 'compare iphone 15 and pixel 8 battery life';
  const r = await u(g);
  assert.equal(r.normalized, g);
  const q = await u('play "plan b" on yutube');
  assert.equal(q.slots.query, 'plan b');
});

test('model rewrite is validated: invented numbers are rejected, sane output accepted', async () => {
  const bad = await understand('tuu kuch gaana wala kar', { llm: async () => ({ ok: true, content: '{"normalized":"play song 42 on youtube","confidence":0.9}' }) });
  assert.ok(!/42/.test(bad.normalized));            // invented number never reaches the planner
  assert.notEqual(bad.via, 'model');
  const good = await understand('tuu kuch gaana wala kar', { llm: async () => ({ ok: true, content: '{"normalized":"play some music","confidence":0.8}' }) });
  assert.equal(good.via, 'model');
  assert.equal(good.normalized, 'play some music');
  const down = await understand('tuu kuch gaana wala kar', { llm: async () => ({ ok: false, error: 'no_model_credentials' }) });
  assert.notEqual(down.via, 'model');                // model down -> rules result only, no crash
  assert.equal(down.normalized, (await u('tuu kuch gaana wala kar')).normalized);
});

test('compound requests are left whole, and payload keeps its interior words', async () => {
  const c = 'open notepad and type todo: finish the report';
  assert.equal((await u(c)).normalized, c);
  assert.equal((await u('search the web for the French revolution')).normalized, 'search the French revolution');
  assert.equal((await u('organise my Documents folder')).normalized, 'organise my Documents folder');   // plural is not a typo of document
  assert.equal((await u('volume 80 percent kar do')).normalized, 'set the volume to 80 percent');
  assert.equal((await u('it is too loud')).intent, 'system_control');
});

test('public API: request/changed fields and convo follow-up', async () => {
  const r = await understand('do that again on youtube', { convo: [{ role: 'user', content: 'play Kesar on spotify' }, { role: 'assistant', content: 'done' }], model: false });
  assert.equal(r.request, 'play Kesar on youtube');
  assert.equal(r.changed, true);
  const same = await understand('compare a and b', { model: false });
  assert.equal(same.changed, false);
  assert.equal(same.request, 'compare a and b');
});

test('plannerGoal keeps the user\'s words', async () => {
  const r = await u('paly xyz on yutube');
  assert.match(plannerGoal(r), /exact words: paly xyz on yutube/);
  assert.equal(plannerGoal(await u('compare a and b')), 'compare a and b');
  assert.equal(editDistance('kitten', 'sitting'), 3);
});
