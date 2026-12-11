// Phase 11 (Thinker plans, Doer acts) + Phase 12 (understand what was meant).
// Pure parsing/trigger tests, then the real mission loop against a FAKE Doer (scripted tool calls over a faked fetch) and a FAKE Thinker (injected `thinkerAsk`).
// These prove the wiring (called once, again only when stuck, never on reflexes, malformed handled, plan reaches the Doer). They do NOT prove a real
// model writes a good plan or obeys it; Phase 12 prompt tests check shape and size only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-thinker-'));
process.env.SAMMY_DATA_DIR = tmp; process.env.SAMMY_CONVO_FILE = path.join(tmp, 'conversation.json'); process.env.SAMMY_CDP_PORT = '59999';
for (const k of Object.keys(process.env)) if (/^(GROK|GROQ|GEMINI|OPENROUTER|ANTHROPIC|OPENAI|DEEPSEEK)_/.test(k)) delete process.env[k];
process.env.GROK_API_KEY_1 = 'gsk_fake_1';

const T = await import('../agent/v3/thinker.js');
const { runMission } = await import('../agent/v3/mission.js');

const good = (over = {}) => ({ understanding: 'Play the song Kesariya on YouTube', assumptions: ['use YouTube because none was named'], plan: ['search YouTube for the song', 'open the best match', 'confirm it is playing'], successCriteria: ['the video is playing'], risks: [], tools: ['finish', 'not_a_real_tool'], askUser: null, ...over });

// ── pure ────────────────────────────────────────────────────────────────────
test('parseThinking: accepts fenced JSON, trims, filters tools to ones that exist, caps lists', () => {
  const t = T.parseThinking('Here you go:\n```json\n' + JSON.stringify(good({ plan: Array.from({ length: 12 }, (_, i) => 'step ' + i) })) + '\n```', { toolIds: ['finish', 'wait'], goal: 'play kesariya' });
  assert.equal(t.understanding, 'Play the song Kesariya on YouTube');
  assert.equal(t.plan.length, 8);
  assert.deepEqual(t.tools, ['finish']);
});

test('parseThinking: malformed or hollow output is null (mission falls back to the single loop)', () => {
  for (const bad of ['', 'sure! I will open youtube', '{"understanding": "x"}', '{"plan": ["a"]}', '{"understanding":"x","plan":[]}', '{not json', null, undefined]) assert.equal(T.parseThinking(bad), null, String(bad));
});

test('askUser is honoured only for risky requests; otherwise it becomes an assumption (small models over-ask)', () => {
  const q = good({ askUser: 'Which song exactly?' });
  const calm = T.parseThinking(q, { goal: 'play something chill' });
  assert.equal(calm.askUser, null); assert.ok(calm.assumptions.some((a) => /Which song exactly/.test(a)));
  for (const g of ['buy the cheapest earphones', 'send this to my boss', 'delete my old downloads', 'post this on instagram', 'mail priya the report', 'pay my electricity bill']) assert.ok(T.parseThinking(q, { goal: g }).askUser, g);
  for (const g of ['open the second video', 'what is the weather', 'make my laptop faster', 'scrol when reel completd']) assert.equal(T.parseThinking(q, { goal: g }).askUser, null, g);
});

test('shouldRethink: 2 failures in a row, or 3 actions that changed nothing; never on fresh/ok steps; counts only steps since the last re-plan', () => {
  const ok = { tool: 'browser_click', status: 'ok', verification: 'verified', evidence: 'page changed' };
  const bad = { tool: 'browser_click', status: 'failed', error: 'x' };
  const flat = { tool: 'browser_click', status: 'ok', verification: 'unknown', evidence: 'no visible change' };
  assert.equal(T.shouldRethink([ok, ok, ok]), null);
  assert.equal(T.shouldRethink([bad]), null);
  assert.equal(T.shouldRethink([ok, bad]), null);
  assert.match(T.shouldRethink([ok, bad, bad]), /two failures/);
  assert.equal(T.shouldRethink([flat, flat]), null);
  assert.match(T.shouldRethink([ok, flat, flat, flat]), /changed nothing/);
  assert.equal(T.shouldRethink([bad, bad], 2), null, 'those failures were already handled by the last re-plan');
  assert.equal(T.shouldRethink([bad, { tool: 'plan', status: 'ok' }, bad]) != null, true, 'bookkeeping steps do not break a streak');
});

test('thinkingBlock is compact and carries understanding, assumptions, steps, criteria', () => {
  const b = T.thinkingBlock(T.parseThinking(good({ risks: ['ads may play first'] }), { toolIds: ['finish'] }));
  for (const s of ['Understood as: Play the song Kesariya', 'Assumptions', '1. search YouTube', 'Done only when', 'the video is playing', 'ads may play first', 'Start with these tools: finish']) assert.ok(b.includes(s), s);
  assert.ok(b.length < 1500);
  assert.equal(T.thinkingBlock(null), '');
});

// ── Phase 12: prompt shape and size only ────────────────────────────────────
test('Phase 12: the Thinker prompt demands implicit requirements, defaults from rules/profile/context, observable criteria and typo/mixed-language repair', () => {
  const s = T.THINKER_SYSTEM;
  for (const re of [/implicit requirements/i, /sensible defaults/i, /taught rules, profile and context/i, /observable success criteria/i, /typos/i, /Hinglish/i, /JSON/, /askUser/, /costly or irreversible/i, /suggest, do not do/i]) assert.match(s, re);
  assert.ok(s.length < 3600, 'sent once per mission, but keep it cheap: ' + s.length);
  assert.doesNotMatch(s, /insane 3D|kesariya|veera|chill telugu/i, 'no blueprint example is hard-coded');
});

test('Phase 12: the user message carries the raw request, screen context, taught rules and (on a re-plan) the progress; capped', () => {
  const u = T.thinkerUser({ goal: 'insatgram kholo and scrol', context: 'The browser is showing: Home — https://x.test/', rules: 'like reel = press the heart', toolIds: ['a', 'b'], today: 'Monday' });
  for (const s of ['insatgram kholo and scrol', 'https://x.test/', 'like reel = press the heart', 'Tools available: a, b', 'Now: Monday']) assert.ok(u.includes(s), s);
  assert.doesNotMatch(u, /PROGRESS SO FAR/);
  assert.match(T.thinkerUser({ goal: 'g', progress: 'did step 1', stuck: 'two failures' }), /PROGRESS SO FAR[\s\S]*two failures[\s\S]*did step 1/);
  assert.ok(T.thinkerUser({ goal: 'x'.repeat(9000), context: 'y'.repeat(9000), rules: 'z'.repeat(9000) }).length < 4200);
});

test('runThinker never throws: ask failure, malformed text and a good answer', async () => {
  assert.equal((await T.runThinker({ goal: 'g', ask: async () => { throw new Error('boom'); } })).error, 'boom');
  assert.equal((await T.runThinker({ goal: 'g', ask: async () => ({ ok: false, error: 'rate_limited' }) })).error, 'rate_limited');
  const m = await T.runThinker({ goal: 'g', ask: async () => ({ ok: true, content: 'no json here' }) }); assert.equal(m.ok, false); assert.equal(m.malformed, true);
  const r = await T.runThinker({ goal: 'play x', toolIds: ['finish'], ask: async () => ({ ok: true, content: JSON.stringify(good()), model: 'fake' }) });
  assert.equal(r.ok, true); assert.equal(r.model, 'fake'); assert.deepEqual(r.thinking.tools, ['finish']);
});

test('reflexes never reach the Thinker: reflex.js has no path into mission.js or thinker.js', () => {
  const src = fs.readFileSync(new URL('../agent/v3/reflex.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /thinker|runMission|from '\.\/mission/);
});

// ── the real loop with a fake Doer ──────────────────────────────────────────
const call = (name, args) => ({ id: 'c_' + Math.random().toString(36).slice(2, 8), type: 'function', function: { name, arguments: JSON.stringify(args) } });
function fakeDoer(script) {
  const bodies = []; let i = 0;
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('groq.com')) return new Response('{}', { status: 500 });
    const body = JSON.parse(init.body); bodies.push(body);
    const step = script[Math.min(i++, script.length - 1)];
    return new Response(JSON.stringify({ choices: [{ message: { content: '', tool_calls: (Array.isArray(step) ? step : [step]).map((s) => call(s.name, s.args)) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
  };
  return bodies;
}
const fin = (summary = 'Done: it is finished.', succeeded = true) => ({ name: 'finish', args: { summary, succeeded } });
const run = (goal, extra = {}) => { const events = []; return runMission({ goal, actor: { storageKey: 'thinker-test', id: 'thinker-test' }, mode: 'assist', criticAsk: async () => ({ ok: false, error: 'off' }), onEvent: (e) => events.push(e), ...extra }).then((out) => ({ out, events })); };
const counted = (content) => { const c = { n: 0, users: [] }; c.ask = async ({ user }) => { c.n += 1; c.users.push(user); return { ok: true, content: typeof content === 'function' ? content(c.n) : content, model: 'fake-thinker' }; }; return c; };

test('real loop: the Thinker is called ONCE on a normal mission and its plan reaches the Doer', async () => {
  const th = counted(JSON.stringify(good({ successCriteria: [] })));
  const bodies = fakeDoer([fin('I waited as planned.')]);
  const { out, events } = await run('wait for a moment', { thinkerAsk: th.ask });
  assert.equal(out.succeeded, true, JSON.stringify(out.report));
  assert.equal(th.n, 1);
  const ev = events.find((e) => e.type === 'thinking'); assert.ok(ev); assert.equal(ev.round, 1); assert.equal(ev.understanding, 'Play the song Kesariya on YouTube'); assert.equal(ev.plan.length, 3);
  const sys = bodies[0].messages[0].content;
  assert.match(sys, /Understood as: Play the song Kesariya on YouTube/); assert.match(sys, /1\. search YouTube for the song/);
  assert.ok(th.users[0].includes('wait for a moment'));
});

test('real loop: after 2 failures in a row the Thinker is asked once more, with progress; never a third time', async () => {
  const th = counted((n) => JSON.stringify(good({ understanding: n === 1 ? 'first view' : 'second view', successCriteria: [] })));
  const bodies = fakeDoer([{ name: 'no_such_tool_1', args: {} }, { name: 'no_such_tool_2', args: {} }, { name: 'no_such_tool_3', args: {} }, { name: 'no_such_tool_4', args: {} }, { name: 'no_such_tool_5', args: {} }, fin('could not do it', false)]);
  const { events } = await run('do the impossible thing', { thinkerAsk: th.ask });
  assert.equal(th.n, 2, 'start + one re-plan, not more');
  assert.match(th.users[1], /PROGRESS SO FAR[\s\S]*two failures in a row/);
  assert.deepEqual(events.filter((e) => e.type === 'thinking').map((e) => e.round), [1, 2]);
  assert.ok(bodies.some((b) => /second view/.test(b.messages[0].content)), 'the Doer sees the new plan');
  assert.ok(!bodies.at(-1).messages[0].content.includes('first view'));
});

test('real loop: malformed Thinker JSON → honest event, the single loop still completes', async () => {
  const th = counted('sorry, I cannot produce JSON');
  fakeDoer([fin('hello')]);
  const { out, events } = await run('say hi', { thinkerAsk: th.ask });
  assert.equal(out.succeeded, true);
  const f = events.find((e) => e.type === 'thinker_failed'); assert.ok(f); assert.equal(f.error, 'malformed_json'); assert.equal(f.fallback, 'single_loop');
  assert.equal(events.filter((e) => e.type === 'thinking').length, 0);
});

test('real loop: a Thinker that is down is not a mission failure', async () => {
  fakeDoer([fin('hello')]);
  const { out, events } = await run('say hi', { thinkerAsk: async () => ({ ok: false, error: 'every_rung_failed' }) });
  assert.equal(out.succeeded, true); assert.equal(events.find((e) => e.type === 'thinker_failed').error, 'every_rung_failed');
});

test('real loop: askUser stops a RISKY request before the Doer acts; a non-risky one just proceeds on its assumptions', async () => {
  const th = counted(JSON.stringify(good({ askUser: 'Which of the 3 items should I order?' })));
  const bodies = fakeDoer([fin('ordered')]);
  const risky = await run('order the headphones from the store', { thinkerAsk: th.ask });
  assert.equal(risky.out.succeeded, false); assert.equal(risky.out.report.blocker, 'needs_answer'); assert.equal(risky.out.report.summary, 'Which of the 3 items should I order?'); assert.equal(bodies.length, 0, 'the Doer never ran');
  const calm = await run('play something relaxing', { thinkerAsk: th.ask });
  assert.equal(calm.out.succeeded, true); assert.equal(bodies.length, 1);
});

test('real loop: thinker:false and SAMMY_THINKER=0 skip the Thinker entirely', async () => {
  const th = counted(JSON.stringify(good()));
  fakeDoer([fin('hi')]);
  await run('say hi', { thinkerAsk: th.ask, thinker: false });
  process.env.SAMMY_THINKER = '0'; try { await run('say hi', { thinkerAsk: th.ask }); } finally { delete process.env.SAMMY_THINKER; }
  assert.equal(th.n, 0);
});
