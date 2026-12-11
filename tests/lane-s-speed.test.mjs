import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeBingUrl, parseBingResults, httpSearch, htmlToText } from '../agent/v3/researchFast.js';
import { breakdown } from '../bench/lib.mjs';

const b64 = (s) => Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const ck = (url) => `https://www.bing.com/ck/a?!&amp;&amp;p=abc&amp;u=a1${b64(url)}&amp;ntb=1`;

test('decodeBingUrl unwraps the /ck/a redirect and passes direct URLs through', () => {
  assert.equal(decodeBingUrl(ck('https://www.youtube.com/watch?v=abc')), 'https://www.youtube.com/watch?v=abc');
  assert.equal(decodeBingUrl('https://example.com/x'), 'https://example.com/x');
  assert.equal(decodeBingUrl('https://www.bing.com/ck/a?p=1'), null);
});

test('parseBingResults reads title, real url, host and snippet, and dedupes', () => {
  const html = `<ol><li class="b_algo"><h2><a href="${ck('https://goodreturns.in/gold-rate')}">Gold <b>Rate</b> Today</a></h2><p>22K at &#8377;1&#0183;000</p></li>`
    + `<li class="b_algo"><h2><a href="${ck('https://goodreturns.in/gold-rate')}">dup</a></h2></li>`
    + `<li class="b_algo"><h2><a href="https://a.com/p">Second</a></h2></li></ol>`;
  const r = parseBingResults(html);
  assert.equal(r.length, 2);
  assert.deepEqual([r[0].rank, r[0].host, r[0].title], [1, 'goodreturns.in', 'Gold Rate Today']);
  assert.match(r[0].snippet, /22K at/);
  assert.equal(r[1].url, 'https://a.com/p');
});

test('httpSearch reports failure honestly (no fake results) so callers can fall back', async () => {
  const bad = await httpSearch('x', { fetchImpl: async () => ({ ok: false, status: 503 }) });
  assert.equal(bad.ok, false);
  const none = await httpSearch('x', { fetchImpl: async () => ({ ok: true, text: async () => '<html>captcha</html>' }) });
  assert.equal(none.ok, false);
  assert.match(none.error, /no relevant results.*bing: no results parsed/);
  const thrown = await httpSearch('x', { fetchImpl: async () => { throw new Error('fetch failed'); } });
  assert.equal(thrown.ok, false);
  const good = await httpSearch('x', { fetchImpl: async () => ({ ok: true, text: async () => '<li class="b_algo"><h2><a href="https://a.com/p">T</a></h2></li>' }) });
  assert.equal(good.ok, true);
  assert.equal(good.results[0].host, 'a.com');
});

test('htmlToText decodes numeric entities', () => {
  assert.equal(htmlToText('<p>Rs&#8377;5</p>'), 'Rs₹5');
});

test('breakdown attributes seconds to thinker, model turns and each tool', () => {
  const b = breakdown([
    { type: 'thinking', ms: 2000 }, { type: 'model_turn', ms: 500 }, { type: 'model_turn', ms: 700 },
    { type: 'step_started', step: 1, tool: 'browser_search', at: 1000 }, { type: 'step_finished', step: 1, at: 14000 },
  ]);
  assert.deepEqual([b.thinkMs, b.modelMs, b.tools.browser_search], [2000, 1200, { n: 1, ms: 13000 }]);
});

test('checkTargets grades medians and flags request-too-large', async () => {
  const { checkTargets } = await import('../bench/lib.mjs');
  const ok = checkTargets([{ id: 'a', kind: 'play', ms: 10000 }, { id: 'b', kind: 'lookup', ms: 18000 }, { id: 'c', kind: 'compare', ms: 50000 }]);
  assert.equal(ok.ok, true);
  const slow = checkTargets([{ id: 'a', kind: 'lookup', ms: 30000 }, { id: 'b', kind: 'compare', ms: 40000 }]);
  assert.deepEqual([slow.simpleOk, slow.researchOk, slow.ok], [false, true, false]);
  const big = checkTargets([{ id: 'a', kind: 'play', ms: 1, why: 'Request too large for model' }]);
  assert.deepEqual([big.tooLargeOk, big.tooLarge], [false, ['a']]);
});

test('offline fake bench run summarises without a server', async () => {
  const { fakeEvents, summariseRun } = await import('../bench/lib.mjs');
  const row = summariseRun({ id: 'x', goal: 'g', kind: 'play' }, fakeEvents({ goal: 'g' }), 500);
  assert.equal(row.ms, 500);
  assert.ok(row.breakdown.tools.fake_tool.ms > 0);
});
