// Phase 7 — the free model ladder knows its limits (agent/v3/ladderLimits.js + llm.js), and the step-1 request stays small
// (convo.renderContext / taskLog.memoryBrief are capped). Fake clock, fake fetch, temp data dir: no network, no real keys.
// It does not prove a live provider behaves this way; it proves the ladder code reacts to these signals.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-ladder-'));
process.env.SAMMY_DATA_DIR = tmp; process.env.SAMMY_CONVO_FILE = path.join(tmp, 'conversation.json'); process.env.SAMMY_CDP_PORT = '59999';
for (const k of Object.keys(process.env)) if (/^(GROK|GROQ|GEMINI|OPENROUTER|ANTHROPIC|OPENAI|DEEPSEEK)_/.test(k)) delete process.env[k];
process.env.GROK_API_KEY_1 = 'gsk_fake_1';
process.env.SAMMY_RUNG_TPM = JSON.stringify({ 'groq:openai/gpt-oss-20b': 1000, 'groq:openai/gpt-oss-120b': 1000 });

const L = await import('../agent/v3/ladderLimits.js');
const LLM = await import('../agent/v3/llm.js');
const Convo = await import('../agent/v3/convo.js');
const Tasks = await import('../agent/v3/taskLog.js');
const C = await import('../agent/v3/compact.js');

const realFetch = globalThis.fetch;
test.after(() => { globalThis.fetch = realFetch; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } });

const clock = (t0 = 1_000_000) => { let t = t0; const now = () => t; now.advance = (ms) => { t += ms; }; return now; };

test('rolling window: 3,000 + 3,000 tokens inside a minute do not fit an 8,000/min rung; after 70 s they do', () => {
  const now = clock(); const lim = L.createLimiter({ now, limitFor: (r) => L.tpmLimitFor(r, {}) });   // default limits, not the env override used below
  const ref = 'groq:openai/gpt-oss-20b';
  assert.ok(lim.fits(ref, 3000)); lim.record(ref, 3000);
  assert.ok(lim.fits(ref, 3000)); lim.record(ref, 3000);
  assert.equal(lim.fits(ref, 3000), false, '9,000 > 90% of 8,000');
  const w = lim.waitMs(ref, 3000); assert.ok(w > 0 && w <= 60_000, `wait ${w}`);
  now.advance(70_000); assert.ok(lim.fits(ref, 3000)); assert.equal(lim.used(ref), 0);
});

test('a request bigger than the whole limit never fits (waiting does not help); unknown rungs are unlimited', () => {
  const lim = L.createLimiter({ now: clock(), limitFor: (r) => L.tpmLimitFor(r, {}) });
  assert.equal(lim.canEverFit('groq:openai/gpt-oss-20b', 9000), false); assert.equal(lim.waitMs('groq:openai/gpt-oss-20b', 9000), Infinity);
  assert.ok(lim.fits('openai:gpt-x', 10_000_000)); assert.equal(lim.waitMs('openai:gpt-x', 1e9), 0);
});

test('gone is remembered 24 h, written to ladder-health.json, and read back by a new limiter (a restart)', () => {
  const now = clock(); const file = path.join(tmp, 'h1.json');
  const a = L.createLimiter({ now, file }); a.markGone('groq:qwen/x', 'does not exist');
  const b = L.createLimiter({ now, file }); assert.ok(b.isGone('groq:qwen/x'));
  now.advance(23 * 3_600_000); assert.ok(L.createLimiter({ now, file }).isGone('groq:qwen/x'));
  now.advance(2 * 3_600_000); assert.equal(L.createLimiter({ now, file }).isGone('groq:qwen/x'), false);
  assert.equal(L.GONE_TTL_MS, 24 * 3_600_000);
});

test('retry-after: header seconds win over the 20 s floor only when longer; a short one keeps the floor; "gone" is 24 h', () => {
  assert.equal(L.parseRetryAfter('37'), 37_000); assert.equal(L.parseRetryAfter(null), 0);
  assert.equal(LLM.classifyFailure('Rate limit reached', 429, true, 37_000).ttl, 37_000);
  assert.equal(LLM.classifyFailure('Rate limit reached', 429, true, 3_000).ttl, 20_000);
  assert.equal(LLM.classifyFailure('tokens per day (TPD) Limit 200000 try again in 1h12m3s', 429, true).ttl, 60 * 60_000);
  assert.equal(LLM.classifyFailure('The model does not exist', 404, false).ttl, 24 * 3_600_000);
  assert.equal(LLM.classifyFailure('tool call validation failed', 400, false).ttl, 0, 'a one-off glitch benches nothing');
  assert.equal(LLM.classifyFailure('fetch failed', 0, false).ttl, 45_000);
});

const ok = (text = 'ok') => new Response(JSON.stringify({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 10, completion_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
const big = (n) => [{ role: 'user', content: 'x'.repeat(Math.round(n * 3.4)) }];

test('through structuredTurn: the second ~600-token request skips the full first rung and goes to the next; nothing 429s', async () => {
  LLM._resetLadderState();
  const hits = [];
  globalThis.fetch = async (url, init) => { const m = JSON.parse(init.body).model; hits.push(m); return ok(); };
  const a = await LLM.structuredTurn({ messages: big(600) }); const b = await LLM.structuredTurn({ messages: big(600) });
  assert.equal(a.ok && b.ok, true);
  assert.deepEqual(hits, ['openai/gpt-oss-20b', 'openai/gpt-oss-120b']);
  const h = LLM.ladderHealth(); const r20 = h.find((x) => x.ref === 'groq:openai/gpt-oss-20b');
  assert.ok(r20.tokensThisMinute >= 500 && r20.tokensPerMinute === 1000 && r20.ok === 1);
  assert.ok(!JSON.stringify(h).includes('gsk_fake'), 'no key in the health output');
});

test('a rung that answers "does not exist" is benched, persisted, and still skipped after a restart (limiter reloaded from file)', async () => {
  LLM._resetLadderState();
  const hits = [];
  globalThis.fetch = async (url, init) => { const m = JSON.parse(init.body).model; hits.push(m); return m === 'openai/gpt-oss-20b' ? new Response(JSON.stringify({ error: { message: 'The model `x` does not exist' } }), { status: 404 }) : ok(); };
  const r = await LLM.structuredTurn({ messages: big(50) }); assert.ok(r.ok); assert.equal(r.model, 'groq:openai/gpt-oss-120b');
  assert.ok(fs.existsSync(path.join(tmp, 'ladder-health.json')));
  LLM._resetLadderState(); hits.length = 0;     // a "restart": in-memory state gone, file stays
  const again = await LLM.structuredTurn({ messages: big(50) }); assert.ok(again.ok);
  assert.deepEqual(hits, ['openai/gpt-oss-120b'], 'the dead rung is not asked again');
  assert.ok(LLM.ladderState().some((s) => s.kind === 'gone' && s.ref === 'groq:openai/gpt-oss-20b'));
});

test('step 1 stays small: shared-memory brief and conversation context are capped however long the stored summaries are', async () => {
  const k = 'ladder-test';
  for (let i = 0; i < 12; i++) { const t = await Tasks.startTask(k, { goal: 'research the best phones ' + 'very long goal '.repeat(40), source: 'sammy' }); await Tasks.updateTask(k, t.id, { status: 'done', endedAt: Date.now(), summary: 'long summary '.repeat(300) }); }
  const brief = await Tasks.memoryBrief(k);
  assert.ok(brief.length <= 800, `brief ${brief.length} chars`); assert.ok(brief.split('\n').length <= 5);
  const turns = Array.from({ length: 8 }, (_, i) => ({ at: Date.now() - i * 1000, goal: 'g '.repeat(300), ok: true, summary: 'summary '.repeat(400), tools: ['a', 'b', 'c', 'd', 'e', 'f'], entities: ['e1', 'e2', 'e3', 'e4'] }));
  const ctx = Convo.renderContext({ turns, screen: { title: 't', url: 'https://x.test', canBack: true } });
  const t = C.estimateTokens(ctx); console.log(`  convo context with 8 huge turns: ${t} tokens; memory brief: ${C.estimateTokens(brief)} tokens`);
  assert.ok(t <= 900, `${t} tokens`);
});
