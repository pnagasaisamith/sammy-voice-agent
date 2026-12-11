// Gateways (FreeLLMAPI / OmniRoute): exercised against a REAL local HTTP server that
// speaks the OpenAI wire format. No third-party gateway is involved, so this proves
// Sammy's side of the contract only: config, health probe, ladder order, and the
// request actually reaching /chat/completions with the key. It does NOT prove that
// FreeLLMAPI or OmniRoute themselves work.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const seen = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
    res.setHeader('Content-Type', 'application/json');
    if (req.headers.authorization !== 'Bearer good-key') { res.statusCode = 401; return res.end(JSON.stringify({ error: { message: 'bad key' } })); }
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'auto' }, { id: 'llama-3.3-70b' }, { id: 'gemini-flash' }] }));
    if (req.url === '/v1/chat/completions') {
      return res.end(JSON.stringify({ model: 'llama-3.3-70b', choices: [{ message: { role: 'assistant', content: 'pong' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }));
    }
    res.statusCode = 404; res.end('{}');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/v1`;
test.after(() => server.close());

const clear = () => { for (const k of Object.keys(process.env)) if (/^(FREELLMAPI|OMNIROUTE)_/.test(k)) delete process.env[k]; };

test('nothing is configured without a key', async () => {
  clear();
  const G = await import('../agent/v3/gateways.js');
  assert.deepEqual(G.gatewayRungs(), []);
  const st = await G.gatewayStatus();
  assert.equal(st.length, 2);
  assert.ok(st.every((s) => s.configured === false && s.reachable === false));
});

test('a configured, running gateway is reported reachable and gets a ladder rung', async () => {
  clear();
  process.env.OMNIROUTE_API_KEY = 'good-key'; process.env.OMNIROUTE_BASE_URL = base;
  const G = await import('../agent/v3/gateways.js');
  assert.deepEqual(G.gatewayRungs(), ['omniroute:auto']);
  const st = (await G.gatewayStatus()).find((s) => s.id === 'omniroute');
  assert.equal(st.reachable, true); assert.equal(st.authorized, true); assert.equal(st.models, 3); assert.equal(st.local, true);
  assert.equal(JSON.stringify(st).includes('good-key'), false, 'status must never echo the key');
});

test('a wrong key is reported as rejected, not as healthy', async () => {
  clear();
  process.env.FREELLMAPI_API_KEY = 'wrong'; process.env.FREELLMAPI_BASE_URL = base;
  const G = await import('../agent/v3/gateways.js');
  const st = (await G.gatewayStatus()).find((s) => s.id === 'freellmapi');
  assert.equal(st.reachable, true); assert.equal(st.authorized, false);
});

test('an unreachable gateway says so', async () => {
  clear();
  process.env.FREELLMAPI_API_KEY = 'k'; process.env.FREELLMAPI_BASE_URL = 'http://127.0.0.1:1/v1';
  const G = await import('../agent/v3/gateways.js');
  const st = (await G.gatewayStatus()).find((s) => s.id === 'freellmapi');
  assert.equal(st.reachable, false);
  assert.match(st.detail, /Could not reach/);
});

test('a non-http base URL is refused rather than used', async () => {
  clear();
  process.env.OMNIROUTE_API_KEY = 'k'; process.env.OMNIROUTE_BASE_URL = 'file:///etc/passwd';
  const G = await import('../agent/v3/gateways.js');
  assert.equal(G.gatewayConfig('omniroute'), null);
});

test('structuredTurn reaches the gateway last and sends the key + messages', async () => {
  clear();
  const saved = {};
  for (const k of Object.keys(process.env)) if (/^(GROK_API_KEY|GEMINI_API_KEY|OPENROUTER_API_KEY)/.test(k)) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.OMNIROUTE_API_KEY = 'good-key'; process.env.OMNIROUTE_BASE_URL = base;
  try {
    seen.length = 0;
    const { structuredTurn } = await import('../agent/v3/llm.js');
    const r = await structuredTurn({ messages: [{ role: 'user', content: 'ping' }] });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.model, 'omniroute:auto');
    assert.equal(r.content, 'pong');
    const call = seen.find((s) => s.url === '/v1/chat/completions');
    assert.equal(call.auth, 'Bearer good-key');
    assert.equal(call.body.model, 'auto');
    assert.equal(call.body.messages[0].content, 'ping');
  } finally { Object.assign(process.env, saved); clear(); }
});

test('gateway tools: ask is OUTBOUND and confirmed; status/models are read-only', async () => {
  const { GATEWAY_TOOLS } = await import('../agent/v3/gateways.js');
  const { EFFECT } = await import('../core/risk.js');
  assert.equal(GATEWAY_TOOLS.gateway_ask.effect, EFFECT.OUTBOUND);
  assert.equal(GATEWAY_TOOLS.gateway_ask.confirm, true);
  assert.equal(GATEWAY_TOOLS.gateway_status.effect, EFFECT.INFORMATIONAL);
  assert.equal(GATEWAY_TOOLS.gateway_models.effect, EFFECT.INFORMATIONAL);
  const { TOOLS } = await import('../agent/v3/toolRegistry.js');
  for (const id of ['gateway_status', 'gateway_models', 'gateway_ask']) assert.ok(TOOLS[id], `${id} registered`);
});

test('gateway_ask returns the model answer through the tool handler', async () => {
  clear();
  process.env.OMNIROUTE_API_KEY = 'good-key'; process.env.OMNIROUTE_BASE_URL = base;
  const { GATEWAY_TOOLS } = await import('../agent/v3/gateways.js');
  const r = await GATEWAY_TOOLS.gateway_ask.handler({ gateway: 'omniroute', prompt: 'hi' });
  assert.equal(r.ok, true); assert.equal(r.answer, 'pong');
  const v = await GATEWAY_TOOLS.gateway_ask.verify({}, r);
  assert.equal(v.verified, true);
  clear();
});
