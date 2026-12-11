// Phase 3 — the request stays small however long the task runs (agent/v3/compact.js). Pure and deterministic: no model, no browser.
// Proves: compaction keeps system + goal byte-identical, keeps the tool protocol valid, holds steps 5/10/15 of ten very different synthetic
// missions inside "base + 1,200 tokens", writes a PROGRESS note without a model call, caps a single tool result, and shows the model slimmer
// tool schemas (the registry's own copy still validates). It does not prove a model behaves well on the compacted history.
import test from 'node:test';
import assert from 'node:assert/strict';
const C = await import('../agent/v3/compact.js');
const S = await import('../agent/v3/toolSelect.js');
const R = await import('../agent/v3/toolRegistry.js');
const { toolResultMessage } = await import('../agent/v3/llm.js');

const SYSTEM = 'You are Sammy. ' + 'Rules and instructions. '.repeat(200);
const BASE_TOKENS = (goal) => C.estimateTokens([{ role: 'system', content: SYSTEM }, { role: 'user', content: goal }]);

/** shape: array of { tool, args, size (chars of result), fail?, calls? } — builds the full message list + the mission records after n steps. */
function build(goal, shape, n) {
  const messages = [{ role: 'system', content: SYSTEM }, { role: 'user', content: goal }];
  const steps = []; const world = { currentUrl: 'https://example.test/page', currentTitle: 'A page', failures: [] };
  for (let i = 0; i < Math.min(n, shape.length); i++) {
    const s = shape[i]; const id = `call_${i}`;
    messages.push({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: s.tool, arguments: JSON.stringify(s.args || {}) } }] });
    messages.push({ role: 'tool', tool_call_id: id, name: s.tool, content: JSON.stringify({ ok: !s.fail, text: 'x'.repeat(s.size || 200) }) });
    steps.push({ step: i + 1, tool: s.tool, args: s.args, status: s.fail ? 'failed' : 'success', error: s.fail ? 'could not find the control' : null, evidence: s.fail ? null : `done ${s.tool}` });
    if (s.fail) world.failures.push({ step: i + 1, kind: s.tool, error: 'could not find the control' });
  }
  return { messages, mission: { steps, world } };
}
const rep = (tool, args, size, count, failEvery = 0) => Array.from({ length: count }, (_, i) => ({ tool, args: { ...args, i }, size, fail: failEvery ? i % failEvery === failEvery - 1 : false }));

// ten shapes: all clicks, all page reads, file tools, mixed with failures, a 30-step one, login wall, huge last results, scheduling, seek retries, feed loop
const SHAPES = {
  'all clicks': rep('browser_click', { target: 'the second video' }, 150, 20),
  'all page reads': rep('browser_read_page', {}, 3900, 20),
  'file tools': rep('file_list', { path: 'C:\\Users\\x\\Downloads' }, 2500, 18),
  'mixed with failures': rep('browser_act', { words: 'heart' }, 600, 20, 3),
  'thirty steps': rep('browser_click', { target: 'next' }, 400, 30),
  'login wall': [...rep('browser_read_page', {}, 3000, 6), ...rep('browser_click', { target: 'sign in' }, 300, 10, 2)],
  'huge last results': [...rep('browser_click', { target: 'x' }, 100, 12), ...rep('browser_read_page', {}, 4000, 4)],
  'schedule mix': [{ tool: 'live_data', args: { q: 'weather' }, size: 800 }, ...rep('schedule_task', { when: '6pm' }, 300, 14, 4)],
  'seek retries': rep('media_control', { action: 'seek', time: '1:18:00' }, 250, 20, 2),
  'feed loop': rep('feed_step', { direction: 'next' }, 120, 28),
};

test('steps 5, 10 and 15 of ten differently-shaped missions all stay within base + 1,200 tokens, and step 15 is about the size of step 5', () => {
  const rows = [];
  for (const [name, shape] of Object.entries(SHAPES)) {
    const goal = 'find a cheap wireless mouse on amazon, open the top 3 and compare them';
    const base = BASE_TOKENS(goal); const sizes = {};
    for (const n of [5, 10, 15]) {
      if (shape.length < n) continue;
      const { messages, mission } = build(goal, shape, n);
      const sent = C.compactForMission(messages, mission);
      const t = C.estimateTokens(sent); sizes[n] = t;
      assert.ok(t <= base + 1200 + 40, `${name} step ${n}: ${t} tokens > base ${base} + 1200`);
    }
    // (the "huge last results" shape changes size on purpose, so only the budget above applies to it)
    if (sizes[5] && sizes[15] && name !== 'huge last results') assert.ok(Math.abs(sizes[15] - sizes[5]) <= 500, `${name}: step 5 = ${sizes[5]}, step 15 = ${sizes[15]} (should be flat)`);
    rows.push(`${name}: ${JSON.stringify(sizes)} (base ${base})`);
  }
  console.log('  ' + rows.join('\n  '));
});

test('the same mission WITHOUT compaction grows with every step (what this phase fixes)', () => {
  const goal = 'compare three phones';
  const a = C.estimateTokens(build(goal, SHAPES['all page reads'], 5).messages);
  const b = C.estimateTokens(build(goal, SHAPES['all page reads'], 15).messages);
  assert.ok(b > a * 2, `uncompacted: step 5 ${a}, step 15 ${b}`);
});

test('system and goal come through byte-identical, the input is not mutated, and the tool protocol stays valid', () => {
  for (const [name, shape] of Object.entries(SHAPES)) {
    const { messages, mission } = build('goal text with "quotes" and ünïcode', shape, shape.length);
    const copy = JSON.stringify(messages);
    const sent = C.compactForMission(messages, mission);
    assert.equal(JSON.stringify(messages), copy, `${name}: input mutated`);
    assert.equal(sent[0].content, SYSTEM); assert.equal(sent[1].content, 'goal text with "quotes" and ünïcode');
    // every tool message answers a tool_call that is present right before it; every tool_call has its result
    const open = new Set();
    for (const m of sent.slice(2)) {
      if (m.role === 'assistant' && m.tool_calls) m.tool_calls.forEach((c) => open.add(c.id));
      else if (m.role === 'tool') { assert.ok(open.has(m.tool_call_id), `${name}: orphan tool message ${m.tool_call_id}`); open.delete(m.tool_call_id); }
    }
    assert.equal(open.size, 0, `${name}: tool_calls without results: ${[...open]}`);
  }
});

test('PROGRESS lists the earlier tools and failures, newest facts win, and it is capped at 1,200 characters', () => {
  const { messages, mission } = build('open youtube and play lofi', SHAPES['mixed with failures'], 20);
  const sent = C.compactForMission(messages, mission);
  const p = sent[2]; assert.equal(p.role, 'user'); assert.ok(p.content.startsWith('PROGRESS SO FAR:'));
  assert.ok(p.content.includes('browser_act')); assert.ok(p.content.includes('FAILED')); assert.ok(p.content.includes('A page'));
  assert.ok(p.content.length <= 1200 + 'PROGRESS SO FAR:\n'.length, `progress is ${p.content.length} chars`);
  const { steps } = mission;
  const text = C.buildProgress({ steps, world: mission.world, maxChars: 700 });
  assert.ok(text.length <= 700, `${text.length} chars`); assert.ok(text.includes('20. browser_act'), 'the newest steps survive the cut'); assert.ok(!text.includes('\n1. browser_act'), 'the oldest are the ones cut'); assert.ok(/earlier steps? omitted/.test(text));
});

test('a plan checklist, when the mission has one, leads the progress note', () => {
  const t = C.buildProgress({ steps: [{ step: 1, tool: 'browser_navigate', status: 'success' }], world: { plan: [{ text: 'open youtube', done: true }, { text: 'play the second video', done: false }] } });
  assert.ok(t.startsWith('Checklist: [x] open youtube [ ] play the second video'));
});

test('a huge result is trimmed: older kept result to 600 chars, newest to 2,500, marked …[trimmed]', () => {
  const { messages, mission } = build('compare', SHAPES['huge last results'], 16);
  const sent = C.compactForMission(messages, mission);
  const tools = sent.filter((m) => m.role === 'tool');
  assert.equal(tools.length, 2);
  assert.ok(tools[0].content.length <= 600 && tools[0].content.endsWith('…[trimmed]'));
  assert.ok(tools[1].content.length <= 2500 && tools[1].content.endsWith('…[trimmed]'));
});

test('a tool_calls turn with several calls is dropped or kept as one unit with all its results', () => {
  const goal = 'g'; const messages = [{ role: 'system', content: 's' }, { role: 'user', content: goal }];
  for (let i = 0; i < 4; i++) {
    messages.push({ role: 'assistant', content: null, tool_calls: [{ id: `a${i}`, type: 'function', function: { name: 't', arguments: '{}' } }, { id: `b${i}`, type: 'function', function: { name: 't', arguments: '{}' } }] });
    messages.push({ role: 'tool', tool_call_id: `a${i}`, name: 't', content: 'r' }); messages.push({ role: 'tool', tool_call_id: `b${i}`, name: 't', content: 'r' });
  }
  const sent = C.compactMessages(messages, { keepLast: 2, progress: 'p' });
  assert.deepEqual(sent.map((m) => m.role), ['system', 'user', 'user', 'assistant', 'tool', 'tool', 'assistant', 'tool', 'tool']);
  assert.deepEqual(sent.filter((m) => m.role === 'tool').map((m) => m.tool_call_id), ['a2', 'b2', 'a3', 'b3']);
});

test('short missions are passed through untouched (nothing to fold)', () => {
  const { messages } = build('open instagram', SHAPES['all clicks'], 2);
  assert.deepEqual(C.compactMessages(messages, {}), messages);
});

test('one tool result is capped at 4,000 characters with a pointer to browser_extract', async () => {
  const msg = await toolResultMessage('call_1', 'browser_read_page', { text: 'word '.repeat(5000) });
  assert.ok(msg.content.length <= 4000 + 80, `${msg.content.length} chars`);
  assert.match(msg.content, /…\[cut \d+ chars; use browser_extract for specifics\]$/);
  const small = await toolResultMessage('call_2', 'browser_back', { ok: true });
  assert.ok(!small.content.includes('…[cut'));
});

test('the model is shown slimmer tool schemas: the tools for "open youtube and play lofi" are ≤ 1,500 tokens (they were ~2,200); the registry keeps the full schema', () => {
  const all = R.toolsFor({ allow: null, deny: [] }).tools;
  const picked = S.selectTools('open youtube and play lofi', all, '');
  const t = C.estimateTokens(picked);
  console.log(`  tools for "open youtube and play lofi": ${picked.length} tools ≈ ${t} tokens (was ≈2,208)`);
  assert.ok(t <= 1500, `${t} tokens`);
  for (const x of all) { assert.ok(x.function.description.length <= 100, `${x.function.name} description is ${x.function.description.length} chars`); assert.ok(!JSON.stringify(x).includes('maxLength')); }
  assert.ok(JSON.stringify(R.getTool('browser_navigate').schema).includes('maxLength'), 'the registry copy still carries the limits it validates with');
});

test('slimTool keeps names, types, short enums and required; drops long enums, length limits and numeric limits (handlers clamp)', () => {
  const slim = C.slimTool({ type: 'function', function: { name: 'x_tool', description: 'Does the thing quickly. Then it does a second thing that nobody needs to read about (really).', parameters: { type: 'object', properties: { mode: { type: 'string', enum: ['a', 'b'], description: 'mode' }, n: { type: 'integer', minimum: 1, maximum: 9 }, big: { type: 'string', enum: ['1', '2', '3', '4', '5', '6'], maxLength: 5 } }, required: ['mode'] } } });
  assert.equal(slim.function.name, 'x_tool'); assert.equal(slim.function.description, 'Does the thing quickly.');
  const p = slim.function.parameters; assert.deepEqual(p.required, ['mode']); assert.deepEqual(p.properties.mode.enum, ['a', 'b']);
  assert.equal(p.properties.mode.description, undefined); assert.equal(p.properties.n.maximum, undefined); assert.equal(p.properties.n.type, 'integer'); assert.equal(p.properties.big.enum, undefined); assert.equal(p.properties.big.maxLength, undefined);
});
