// Phase 5 — a checklist for requests with several parts, and a finish gate that refuses a "succeeded" with parts still open (ONCE).
// Part 1 is pure (agent/v3/plan.js). Part 2 runs the real mission loop against a FAKE model (scripted tool calls, no network, no real keys,
// temp data folder, no browser) to prove the tool, the event, the gate and the Phase 3 compaction are actually wired into runMission.
// It does not prove a real model will write a good plan.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-plan-'));
process.env.SAMMY_DATA_DIR = tmp; process.env.SAMMY_CONVO_FILE = path.join(tmp, 'conversation.json'); process.env.SAMMY_CDP_PORT = '59999';
for (const k of Object.keys(process.env)) if (/^(GROK|GROQ|GEMINI|OPENROUTER|ANTHROPIC|OPENAI|DEEPSEEK)_/.test(k)) delete process.env[k];
process.env.GROK_API_KEY_1 = 'gsk_fake_1';

const P = await import('../agent/v3/plan.js');
const C = await import('../agent/v3/compact.js');
const { runMission } = await import('../agent/v3/mission.js');
const R = await import('../agent/v3/toolRegistry.js');
const S = await import('../agent/v3/toolSelect.js');
const Prompt = await import('../agent/v3/prompt.js');

const realFetch = globalThis.fetch;
test.after(() => { globalThis.fetch = realFetch; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } });

// ── Part 1: pure ────────────────────────────────────────────────────────────

test('the first plan call sets the checklist; later calls tick parts (1-based); ticks survive a re-plan with unchanged text', () => {
  const w = {};
  assert.equal(P.applyPlan(w, { done: [1] }).ok, false, 'ticking with no plan is refused');
  const a = P.applyPlan(w, { items: ['open youtube', 'play the second video', 'like it'] });
  assert.ok(a.ok); assert.deepEqual(w.plan.map((p) => p.done), [false, false, false]);
  P.applyPlan(w, { done: [1, 2] });
  assert.equal(P.renderPlan(w.plan), '[x] 1. open youtube  [x] 2. play the second video  [ ] 3. like it');
  P.applyPlan(w, { items: ['open youtube', 'play the second video', 'like it', 'unmute'] });
  assert.deepEqual(w.plan.map((p) => p.done), [true, true, false, false], 'same text stays ticked, the new part is open');
  const bad = P.applyPlan(w, { done: [9, 'x', 2] }); assert.ok(bad.ok); assert.deepEqual(bad.ignored, [9, 'x']);
});

test('limits: 1 to 8 items, blanks dropped', () => {
  assert.equal(P.applyPlan({}, { items: [] }).ok, false);
  assert.equal(P.applyPlan({}, { items: ['', '  '] }).ok, false);
  assert.equal(P.applyPlan({}, { items: Array.from({ length: 9 }, (_, i) => 'p' + i) }).ok, false);
  assert.ok(P.applyPlan({}, { items: Array.from({ length: 8 }, (_, i) => 'p' + i) }).ok);
});

test('the finish gate refuses a succeeded finish once, then accepts it only as an honest "not everything was done"', () => {
  const plan = [{ text: 'find the pdfs', done: true }, { text: 'move them', done: false }, { text: 'tell me how many', done: false }];
  const state = {};
  const first = P.finishGate(plan, { succeeded: true, summary: 'done' }, state);
  assert.equal(first.action, 'refuse'); assert.match(first.message, /Not finished: \[ \] 2\. move them {2}\[ \] 3\. tell me how many/);
  const second = P.finishGate(plan, { succeeded: true, summary: 'done' }, state);
  assert.equal(second.action, 'accept'); assert.equal(second.downgraded, true); assert.equal(second.report.succeeded, false);
  assert.match(second.report.summary, /Still open: \[ \] 2\. move them/);
  const third = P.finishGate(plan, { succeeded: true, summary: 'done' }, state); assert.equal(third.action, 'accept', 'never loops');
});

test('the gate stays out of the way: no plan, all ticked, or an honest succeeded=false are all accepted untouched', () => {
  const rep = { succeeded: true, summary: 'ok' };
  assert.deepEqual(P.finishGate(null, rep, {}), { action: 'accept', report: rep });
  assert.deepEqual(P.finishGate([{ text: 'a', done: true }], rep, {}), { action: 'accept', report: rep });
  const no = { succeeded: false, summary: 'could not log in' };
  assert.deepEqual(P.finishGate([{ text: 'a', done: false }], no, {}), { action: 'accept', report: no });
  const st = {}; P.finishGate([{ text: 'a', done: false }], no, st); assert.equal(st.refused, undefined, 'a succeeded=false finish does not use up the one refusal');
});

test('the checklist leads the PROGRESS note, so it survives the history being folded away', () => {
  const w = { plan: [{ text: 'open youtube', done: true }, { text: 'play the second video', done: false }] };
  assert.ok(C.buildProgress({ steps: [], world: w }).startsWith('Checklist: [x] open youtube [ ] play the second video'));
});

test('the plan tool is offered for every request, is cheap, never needs a yes, and the prompt tells the model when to use it', () => {
  const all = R.toolsFor({ allow: null, deny: [] }).tools;
  for (const g of ['open instagram', 'remind me at 6', 'find my resume pdf', 'what is the weather']) assert.ok(S.selectTools(g, all, '').some((t) => t.function.name === 'plan'), g);
  const t = R.getTool('plan'); assert.equal(t.confirm, false); assert.ok(C.estimateTokens(all.find((x) => x.function.name === 'plan')) <= 110);
  const prompt = Prompt.composePrompt({ goal: 'open instagram', today: 'Monday' });
  assert.match(prompt, /2 or more parts, call plan first/); assert.match(prompt, /One-part requests skip plan/);
});

// ── Part 2: the real loop with a fake model ─────────────────────────────────

const call = (name, args, id) => ({ id: id || 'c_' + Math.random().toString(36).slice(2, 8), type: 'function', function: { name, arguments: JSON.stringify(args) } });
function fakeModel(script) {
  const bodies = []; let i = 0;
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('groq.com')) return new Response('{}', { status: 500 });
    const body = JSON.parse(init.body); bodies.push(body);
    const step = typeof script === 'function' ? script(bodies.length, body) : script[Math.min(i++, script.length - 1)];
    const calls = (Array.isArray(step) ? step : [step]).map((s) => call(s.name, s.args));
    return new Response(JSON.stringify({ choices: [{ message: { content: '', tool_calls: calls } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
  };
  return bodies;
}
const run = (goal, extra = {}) => { const events = []; return runMission({ goal, actor: { storageKey: 'plan-test', id: 'plan-test' }, mode: 'assist', onEvent: (e) => events.push(e), ...extra }).then((out) => ({ out, events })); };

test('real loop: plan → finish(true) with parts open is refused once; the same claim again ends as "not everything was done"', async () => {
  const bodies = fakeModel([
    { name: 'plan', args: { items: ['wait a moment', 'say hello'] } },
    { name: 'wait', args: { seconds: 0.2 } },
    { name: 'finish', args: { summary: 'all done', succeeded: true } },      // refused: 2 parts open
    { name: 'finish', args: { summary: 'all done really', succeeded: true } }, // downgraded
  ]);
  const { out, events } = await run('wait a moment then say hello');
  assert.equal(out.succeeded, false, JSON.stringify(out.report));
  assert.match(out.report.summary, /Not everything was done\. Still open: \[ \] 1\. wait a moment {2}\[ \] 2\. say hello/);
  const planEv = events.find((e) => e.type === 'plan'); assert.ok(planEv, 'a plan event reaches the UI'); assert.deepEqual(planEv.items.map((x) => x.text), ['wait a moment', 'say hello']); assert.equal(planEv.remaining, 2);
  assert.deepEqual(events.filter((e) => e.type === 'plan_gate').map((e) => e.action), ['refused', 'downgraded']);
  assert.equal(bodies.length, 4);
  // the refusal reached the model as a tool result it could act on
  const lastBody = bodies[3]; const refusal = lastBody.messages.filter((m) => m.role === 'tool').map((m) => m.content).join('\n');
  assert.match(refusal, /Not finished: \[ \] 1\. wait a moment/);
});

test('real loop: tick every part, then finish(true) is accepted as a real success', async () => {
  fakeModel([
    { name: 'plan', args: { items: ['wait a moment', 'say hello'] } },
    { name: 'wait', args: { seconds: 0.2 } },
    { name: 'plan', args: { done: [1, 2] } },
    { name: 'finish', args: { summary: 'waited and said hello', succeeded: true } },
  ]);
  const { out, events } = await run('wait a moment then say hello');
  assert.equal(out.succeeded, true, JSON.stringify(out.report));
  assert.equal(events.filter((e) => e.type === 'plan_gate').length, 0);
  assert.equal(events.filter((e) => e.type === 'plan').at(-1).remaining, 0);
});

test('real loop: a one-part request that never plans finishes normally; an honest succeeded=false is never refused', async () => {
  fakeModel([{ name: 'finish', args: { summary: 'hello', succeeded: true } }]);
  assert.equal((await run('say hi')).out.succeeded, true);
  fakeModel([{ name: 'plan', args: { items: ['log in', 'play the show'] } }, { name: 'finish', args: { summary: 'You need to log in first', succeeded: false } }]);
  const r = await run('log in and play the show');
  assert.equal(r.out.succeeded, false); assert.equal(r.events.filter((e) => e.type === 'plan_gate').length, 0);
});

test('real loop: a 12-step mission sends a flat-sized request (system + goal + PROGRESS + at most the last two tool rounds) and logs estTokens', async () => {
  const bodies = fakeModel((n) => (n <= 12 ? { name: 'wait', args: { seconds: 0.2 } } : { name: 'finish', args: { summary: 'waited', succeeded: true } }));
  const { out, events } = await run('wait twelve times');
  assert.equal(out.succeeded, true, JSON.stringify(out.report));
  assert.equal(bodies.length, 13);
  for (const b of bodies.slice(3)) {
    assert.ok(b.messages.length <= 7, `${b.messages.length} messages sent`);
    assert.equal(b.messages[2].role, 'user'); assert.ok(b.messages[2].content.startsWith('PROGRESS SO FAR:'));
    const open = new Set(); for (const m of b.messages) { if (m.tool_calls) m.tool_calls.forEach((c) => open.add(c.id)); if (m.role === 'tool') assert.ok(open.delete(m.tool_call_id), 'orphan tool message'); }
    assert.equal(open.size, 0, 'a tool_call without its result');
  }
  assert.equal(bodies[12].messages[0].content, bodies[0].messages[0].content, 'system prompt unchanged');
  const turns = events.filter((e) => e.type === 'model_turn'); assert.equal(turns.length, 13);
  assert.ok(turns.every((t) => t.estTokens > 0)); assert.ok(turns[12].estTokens - turns[4].estTokens < 250, `${turns[4].estTokens} → ${turns[12].estTokens}`);
  assert.ok(turns[12].fullHistoryTokens > turns[12].estTokens, 'the full history is bigger than what was sent');
});
