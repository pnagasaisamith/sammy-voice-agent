// Sammy's learning layer: data structures, the trained intent model, the answer cache and host ranking.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LRUCache, MinHeap, topK, tokenize } from '../agent/v3/learn/ds.js';
import { IntentModel } from '../agent/v3/learn/intentModel.js';
import { baseCorpus, exampleFromMission, userWords } from '../agent/v3/learn/corpus.js';
import { classifyRequest } from '../agent/v3/answerIntent.js';
import { cachedLive, cachedResearch, _test } from '../agent/v3/learn/answerCache.js';

test('LRU evicts the least recently used and expires by TTL', () => {
  let t = 0; const c = new LRUCache({ max: 2, ttlMs: 100, now: () => t });
  c.set('a', 1).set('b', 2); c.get('a'); c.set('c', 3);
  assert.equal(c.get('b'), undefined, 'b was least recent');
  assert.equal(c.get('a'), 1); assert.equal(c.get('c'), 3);
  t = 150; assert.equal(c.get('a'), undefined, 'expired');
});

test('heap pops in order and topK keeps the best K, stable on ties', () => {
  const h = new MinHeap(); for (const x of [5, 1, 9, 3, 7]) h.push(x);
  const out = []; while (h.size) out.push(h.pop());
  assert.deepEqual(out, [1, 3, 5, 7, 9]);
  assert.deepEqual(topK([4, 9, 2, 9, 7], 3, (x) => x), [9, 9, 7]);
  assert.deepEqual(topK(['x', 'y', 'z'], 2, () => 1), ['x', 'y']);
});

test('features fold typos and Hinglish spellings together', () => {
  assert.ok(tokenize('wats the weather').includes('w:what'));
  assert.ok(tokenize('btao na').includes('w:batao'));
});

test('a model trained on the corpus generalises to unseen phrasings', () => {
  const m = new IntentModel().train(baseCorpus());
  for (const q of ['virat kohli kaun hai', 'expalin black holes in simple words', 'mumbai me kal barish hogi kya']) assert.equal(m.predict(q).kind, 'answer', q);
  for (const a of ['open notepad and write hello', 'play kesariya on youtube', 'notepad kholo']) assert.equal(m.predict(a).kind, 'act', a);
});

test('the model only adds silent answers where rules had no signal; explicit actions stay actions', () => {
  const sure = () => ({ pAnswer: 0.99, nb: 0.99, knn: 0.99 });
  assert.equal(classifyRequest('open youtube', { predict: sure }).kind, 'act');
  assert.equal(classifyRequest('my battery level', { predict: sure }).kind, 'act');
  assert.equal(classifyRequest('virat kohli kaun hai', { predict: sure }).kind, 'answer');
  assert.equal(classifyRequest('virat kohli kaun hai', { model: false }).kind, 'act');
  assert.equal(classifyRequest('virat kohli kaun hai', { predict: () => ({ pAnswer: 0.9, nb: 0.9, knn: 0.4 }) }).kind, 'act', 'halves disagree');
});

test('missions become labelled examples: answer-tool-only success = a question', () => {
  assert.equal(userWords("search x\n[the user's exact words: x kya hai]"), 'x kya hai');
  const q = exampleFromMission({ goal: 'gold price', report: { succeeded: true }, steps: [{ tool: 'live_data', status: 'ok' }, { tool: 'finish', status: 'ok' }] });
  assert.equal(q.kind, 'answer');
  const a = exampleFromMission({ goal: 'open paint', report: { succeeded: true }, steps: [{ tool: 'computer_open_app', status: 'ok' }] });
  assert.deepEqual([a.kind, a.tools], ['act', ['computer_open_app']]);
  assert.equal(exampleFromMission({ goal: 'x', report: { succeeded: false }, steps: [] }), null);
});

test('answer cache: repeat questions are served from memory; failures and the clock are never cached', async () => {
  _test.reset(); let calls = 0;
  const f = async () => { calls++; return { ok: true, value: 42 }; };
  await cachedLive({ kind: 'weather', place: 'Pune' }, f);
  const r = await cachedLive({ kind: 'weather', place: 'pune' }, f);
  assert.equal(calls, 1); assert.equal(r.cached, true);
  await cachedLive({ kind: 'time' }, f); await cachedLive({ kind: 'time' }, f);
  assert.equal(calls, 3);
  let rc = 0; const bad = async () => { rc++; return { ok: false }; };
  await cachedResearch('q', {}, bad); await cachedResearch('q', {}, bad);
  assert.equal(rc, 2);
});

import { finishGate } from '../agent/v3/plan.js';
test('a reasoning-only checklist item is fulfilled by a substantive answer, an action item is not', () => {
  const answer = 'Flipkart has boAt BassHeads 211 at Rs 249, Rockerz 110 at Rs 999 and Rockerz 235 Pro at Rs 899; the BassHeads are the best value for under 1000.';
  const plan = [{ text: 'Search flipkart for boat earphones', done: true }, { text: 'Identify the best option based on price and ratings', done: false }];
  assert.equal(finishGate(plan, { succeeded: true, summary: answer }).action, 'accept');
  const plan2 = [{ text: 'Add the earphones to the cart', done: false }];
  assert.equal(finishGate(plan2, { succeeded: true, summary: answer }).action, 'refuse');
  const plan3 = [{ text: 'Compare the options', done: false }];
  assert.equal(finishGate(plan3, { succeeded: true, summary: 'done.' }).action, 'refuse', 'a one-word finish proves nothing');
});

import { wantsBrowser } from '../agent/v3/mission.js';
test('only requests that name a site, a page or a browser action get the visible browser', () => {
  for (const g of ['check flipkart for boat earphones', 'open youtube', 'add rice to my amazon cart', 'go to github.com', 'fill this form']) assert.ok(wantsBrowser(g), g);
  for (const g of ['suggest a good book on habits', 'write a 5 line poem about rain in notepad', 'what is the gst on 2450', 'make a packing list for goa']) assert.ok(!wantsBrowser(g), g);
  assert.ok(wantsBrowser('summarise it', 'The browser is showing: X — https://x.com'));
});

import { toolBlocked } from '../agent/v3/mission.js';
test('tools run only if offered: questions cannot reach the browser, quiet tasks only once stuck', () => {
  const q = { permitted: new Set(['live_data', 'finish']) };
  assert.equal(toolBlocked(q, 'live_data'), '');
  assert.match(toolBlocked(q, 'browser_search'), /not available/);
  const task = { quietWeb: true };
  assert.match(toolBlocked(task, 'browser_navigate'), /Do not open the browser/);
  assert.equal(toolBlocked(task, 'computer_open_app'), '');
  assert.equal(toolBlocked({ quietWeb: true, wideTools: true }, 'browser_navigate'), '');
  assert.equal(toolBlocked({}, 'browser_navigate'), '');
});

import { queryTerms, relevance, parseNewsRss, httpSearch } from '../agent/v3/researchFast.js';
test('search relevance drops off-topic results; news RSS parses to dated headlines', async () => {
  const t = queryTerms('what is the latest iphone model 2026');
  assert.deepEqual(t, ['iphone', 'model']);
  assert.equal(relevance(t, { title: 'Latest News: Today\'s big news headlines from India' }), 0);
  assert.equal(relevance(t, { title: 'iPhone 18 model lineup' }), 1);
  const h = parseNewsRss('<item><title><![CDATA[iPhone 18: what we know - CNET]]></title><pubDate>Wed, 03 Dec 2026 08:00:00 GMT</pubDate><source url="https://cnet.com">CNET</source></item>');
  assert.deepEqual(h, [{ title: 'iPhone 18: what we know - CNET', outlet: 'CNET', date: '2026-12-03T08:00:00.000Z' }]);
  // Bing returning only off-topic pages (seen live) is a failure, not a result.
  const junk = '<li class="b_algo"><h2><a href="https://ndtv.com/latest">Latest News headlines</a></h2></li>';
  const r = await httpSearch('chola dynasty capital', { fetchImpl: async (u) => new Response(String(u).includes('bing') ? junk : '', { status: 200 }) });
  assert.equal(r.ok, false);
});
