// The model ladder's memory (agent/v3/llm.js circuit breaker).
//
// Measured on the real machine before this existed: a trivial request took 15.7 s and real commands failed after 33-132 s with
// "every reasoning model I tried failed", because every command re-tried models that were already over their daily quota, and a
// retired OpenRouter model sat at the end. These tests use a FAKE provider (no network, no real keys) that answers the way the real
// ones did: Groq returns its "tokens per day" error, Gemini works.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

for (const k of Object.keys(process.env)) if (/^(GROK|GROQ|GEMINI|OPENROUTER|ANTHROPIC|OPENAI|DEEPSEEK)_/.test(k)) delete process.env[k];
for (let i = 1; i <= 4; i++) process.env[`GROK_API_KEY_${i}`] = 'gsk_fake_' + i;
process.env.GEMINI_API_KEY_1 = 'fake-gemini-key';
// Phase 7 persists rung health (ladder-health.json) in the memory dir: keep the FAKE provider's "gone" verdicts out of the real one.
process.env.SAMMY_DATA_DIR = fs.mkdtempSync((await import('node:path')).join((await import('node:os')).tmpdir(), 'sammy-llm-breaker-'));

const L = await import('../agent/v3/llm.js');
const realFetch = globalThis.fetch;
const calls = { groq: 0, gemini: 0, other: 0 }; let geminiMode = 'ok';
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('groq.com')) { calls.groq++; return new Response(JSON.stringify({ error: { message: 'Rate limit reached for model `openai/gpt-oss-20b` in organization `org_x` service tier `on_demand` on tokens per day (TPD): Limit 200000, Used 199900, Requested 500. Please try again in 13m2.4s.' } }), { status: 429 }); }
  if (u.includes('generativelanguage')) {
    calls.gemini++;
    if (geminiMode === 'gone') return new Response(JSON.stringify({ error: { message: 'models/gemini-3.1-flash-lite is not found for API version v1beta' } }), { status: 404 });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1 } }), { status: 200 });
  }
  calls.other++; return new Response('{}', { status: 500 });
};
test.after(() => { globalThis.fetch = realFetch; });

test('classifyFailure: how long each kind of failure benches a model', () => {
  const org = L.classifyFailure('Rate limit reached ... in organization `org_x` ... on tokens per day (TPD): Limit 200000 ... Please try again in 13m2.4s.', 429, true);
  assert.equal(org.kind, 'org_limit'); assert.ok(Math.abs(org.ttl - 782_400) < 2000, 'uses the wait the provider asked for: ' + org.ttl);
  assert.equal(L.classifyFailure('Rate limit reached ... in organization ... Please try again in 2h3m.', 429, true).ttl, 3_600_000, 'capped at an hour');
  assert.equal(L.classifyFailure('rate limit', 429, true).kind, 'rate'); assert.ok(L.classifyFailure('rate limit', 429, true).ttl >= 20_000);
  assert.equal(L.classifyFailure('This model is unavailable for free. Use nvidia/nemotron-3-super-120b-a12b instead', 200, false).kind, 'gone');
  assert.equal(L.classifyFailure('models/x is not found', 404, false).kind, 'gone');
  assert.equal(L.classifyFailure('http_503', 503, false).kind, 'transient'); assert.equal(L.classifyFailure('model_timeout', 0, false).kind, 'transient');
  assert.equal(L.classifyFailure('tool call validation failed (finish args)', 400, false).ttl, 0, 'a one-off glitch never benches a good model');
});

test('the retired free model is gone from every tier', () => {
  const src = fs.readFileSync(new URL('../agent/v3/llm.js', import.meta.url), 'utf8');
  const live = src.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  assert.equal(/openrouter:nvidia\/nemotron-3-super-120b-a12b:free/.test(live), false, 'not in LADDER, MODELS or BYOK rungs');
  assert.equal(L.MODELS.DEEP.includes(':free'), false);
});

test('a model over its daily limit is tried a few times, then SKIPPED on the next command; the answer still arrives', async () => {
  L._resetLadderState(); calls.groq = calls.gemini = 0;
  const t0 = Date.now(); const a = await L.structuredTurn({ messages: [{ role: 'user', content: 'say ok' }] });
  assert.equal(a.ok, true, JSON.stringify(a)); assert.match(a.model, /^gemini:/); assert.equal(a.content, 'ok');
  const first = calls.groq; assert.ok(first <= 6, 'the first command spends at most 3 attempts on each over-limit Groq model, not every key: ' + first);
  const benched = L.ladderState(); assert.ok(benched.some((b) => b.ref === 'groq:openai/gpt-oss-20b' && b.kind === 'org_limit'), JSON.stringify(benched));
  assert.ok(benched.every((b) => b.secondsLeft > 500), 'benched for the 13 minutes the provider asked for');

  const before = calls.groq; const b = await L.structuredTurn({ messages: [{ role: 'user', content: 'say ok' }] });
  assert.equal(b.ok, true); assert.equal(calls.groq, before, 'the SECOND command does not touch the benched Groq models at all');
  assert.deepEqual(b.tried.filter((r) => r.startsWith('groq:openai')), [], 'and says so');
  assert.ok(Date.now() - t0 < 3000, 'whole thing is fast with a fake provider');
  assert.match(JSON.stringify(L.llmStats().benched), /org_limit/);
});

test('a model that has been removed is benched for hours after one failure', async () => {
  L._resetLadderState(); geminiMode = 'gone'; calls.gemini = 0; calls.groq = 0;
  const r = await L.structuredTurn({ messages: [{ role: 'user', content: 'say ok' }] });
  assert.equal(r.ok, false, 'with every model failing the turn fails honestly');
  const gone = L.ladderState().filter((b) => b.kind === 'gone'); assert.ok(gone.length >= 1 && gone[0].secondsLeft > 3600 * 5, JSON.stringify(L.ladderState()));
  const g1 = calls.gemini; await L.structuredTurn({ messages: [{ role: 'user', content: 'again' }] });
  assert.ok(calls.gemini - g1 <= 2, 'with everything benched it tries each model ONCE (two Gemini rungs), never every key: ' + (calls.gemini - g1));
  geminiMode = 'ok';
});

test('if EVERY model is benched, the ladder still tries them instead of refusing', async () => {
  L._resetLadderState(); geminiMode = 'ok'; calls.gemini = 0;
  await L.structuredTurn({ messages: [{ role: 'user', content: 'x' }] });             // benches Groq
  const r = await L.structuredTurn({ messages: [{ role: 'user', content: 'y' }] });
  assert.equal(r.ok, true); assert.match(r.model, /^gemini:/);
});

test('a model that says "request too large" is not asked again for requests that cannot fit — and the next model still answers', async () => {
  L._resetLadderState(); geminiMode = 'ok';
  const real = globalThis.fetch; let groqCalls = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('groq.com')) { groqCalls++; return new Response(JSON.stringify({ error: { message: 'Request too large for model \`openai/gpt-oss-20b\` in organization \`org_x\` service tier \`on_demand\` on tokens per minute (TPM): Limit 8000, Requested 9475, please reduce your message size and try again.' } }), { status: 413 }); }
    return real(url, init);
  };
  try {
    const big = [{ role: 'user', content: 'x'.repeat(40_000) }];                         // about 11,700 tokens
    const a = await L.structuredTurn({ messages: big }); assert.equal(a.ok, true, JSON.stringify(a)); assert.match(a.model, /^gemini:/);
    // Phase 7: the per-minute window (8,000 for Groq) already knows this request cannot fit, so it may never be sent at all (0 calls);
    // either way it must not hammer the rung.
    const first = groqCalls; assert.ok(first <= 3, 'at most a few wasted calls on a request that cannot fit: ' + first);
    if (first) assert.ok(L.rungCaps().some((c) => c.ref.startsWith('groq:openai/gpt-oss') && c.cap === 8000), JSON.stringify(L.rungCaps()));
    const b = await L.structuredTurn({ messages: big }); assert.equal(b.ok, true); assert.equal(groqCalls, first, 'the next request of that size never reaches the model that cannot take it');
    const small = await L.structuredTurn({ messages: [{ role: 'user', content: 'hi' }] }); assert.ok(groqCalls > first, 'but a SMALL request still goes to it');
  } finally { globalThis.fetch = real; }
});
