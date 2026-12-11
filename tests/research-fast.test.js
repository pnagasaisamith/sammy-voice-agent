import test from 'node:test';
import assert from 'node:assert/strict';
import { htmlToText, datesFromHtml, fetchPage, fetchMany } from '../agent/v3/researchFast.js';

const page = (extra = '') => `<html><head><title>Phone Review 2026</title>
<meta property="article:published_time" content="2026-11-02T10:00:00Z">${extra}<style>x{}</style><script>var a=1</script></head>
<body><p>Battery &amp; screen</p><div>Second line</div></body></html>`;

test('htmlToText drops scripts/styles and decodes entities', () => {
  const t = htmlToText(page());
  assert.match(t, /Battery & screen/); assert.match(t, /Second line/); assert.doesNotMatch(t, /var a=1|x\{\}/);
});

test('datesFromHtml reads meta, json-ld and title year', () => {
  const d = datesFromHtml(page());
  assert.equal(d.published, '2026-11-02T10:00:00Z'); assert.equal(d.titleYear, 2026);
  assert.equal(datesFromHtml('<script>{"datePublished":"2025-01-05"}</script>').published, '2025-01-05');
});

const fakeFetch = (map) => async (url) => {
  const v = map[url];
  if (v === 'throw') throw new Error('boom');
  if (!v) return { ok: false, status: 404, headers: new Headers(), text: async () => '' };
  return { ok: true, status: 200, url, headers: new Headers({ 'content-type': 'text/html' }), text: async () => v };
};

test('fetchPage never throws and reports failures honestly', async () => {
  const f = fakeFetch({ 'http://a': page(), 'http://c': 'throw' });
  assert.equal((await fetchPage('http://a', { fetchImpl: f })).ok, true);
  assert.equal((await fetchPage('http://b', { fetchImpl: f })).error, 'http 404');
  assert.match((await fetchPage('http://c', { fetchImpl: f })).error, /boom/);
});

test('fetchMany keeps input order and respects the limit', async () => {
  let live = 0; let peak = 0;
  const f = async (u) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 10)); live--; return { ok: true, status: 200, url: u, headers: new Headers({ 'content-type': 'text/html' }), text: async () => page() }; };
  const urls = ['http://1', 'http://2', 'http://3', 'http://4', 'http://5'];
  const out = await fetchMany(urls, { limit: 2, fetchImpl: f });
  assert.deepEqual(out.map((o) => o.url), urls); assert.ok(peak <= 2);
});
