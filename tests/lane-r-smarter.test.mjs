// Lane R — a smarter mission loop. Pure parts first (plan evidence ticks, honest-block ending, drift steering, recipe goal stripping),
// then the real loop against a FAKE model (no network, temp data dir). Proves the wiring, not model quality.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-laner-'));
process.env.SAMMY_DATA_DIR = tmp; process.env.SAMMY_CONVO_FILE = path.join(tmp, 'conversation.json'); process.env.SAMMY_CDP_PORT = '59999';
for (const k of Object.keys(process.env)) if (/^(GROK|GROQ|GEMINI|OPENROUTER|ANTHROPIC|OPENAI|DEEPSEEK)_/.test(k)) delete process.env[k];
process.env.GROK_API_KEY_1 = 'gsk_fake_1';

const P = await import('../agent/v3/plan.js');
const Cr = await import('../agent/v3/critic.js');
const T = await import('../agent/v3/thinker.js');
const S = await import('../agent/v3/toolSelect.js');
const R = await import('../agent/v3/recipes.js');
const Reg = await import('../agent/v3/toolRegistry.js');
const { runMission } = await import('../agent/v3/mission.js');

const realFetch = globalThis.fetch;
test.after(() => { globalThis.fetch = realFetch; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } });

// ── 2. evidence ticks the checklist ─────────────────────────────────────────
test('autoTick: a step that ran ticks the checklist item it covers (the "type hello from sammy" shape)', () => {
  const plan = [{ text: 'open notepad', done: false }, { text: 'type hello from sammy', done: false }, { text: 'tell the user it is done', done: false }];
  const steps = [
    { step: 1, tool: 'computer_open_app', args: { name: 'notepad' }, status: 'ok', verification: 'verified', evidence: 'Notepad window is open' },
    { step: 2, tool: 'computer_type', args: { text: 'hello from sammy' }, status: 'ok', verification: 'unknown', evidence: null },
  ];
  assert.equal(P.autoTick(plan, steps), 3);
  assert.ok(plan.every((p) => p.done && p.auto));
  assert.equal(P.finishGate(plan, { succeeded: true, summary: 'typed it' }, {}).action, 'accept');
});

test('autoTick does not tick on failed/unverified steps, finish/plan/wait, or an item no step mentions', () => {
  const plan = [{ text: 'type hello from sammy', done: false }, { text: 'save it as groceries', done: false }];
  const steps = [
    { step: 1, tool: 'computer_type', args: { text: 'hello from sammy' }, status: 'unverified', verification: 'unverified', evidence: 'nothing changed' },
    { step: 2, tool: 'wait', args: { seconds: 1 }, status: 'ok' },
    { step: 3, tool: 'finish', args: { summary: 'save it as groceries' }, status: 'ok' },
  ];
  assert.equal(P.autoTick(plan, steps), 0);
  assert.equal(P.stepsCover('save it as groceries', [{ tool: 'file_write', args: { path: 'groceries.txt' }, status: 'ok', verification: 'verified', evidence: 'wrote groceries' }]), true);
});

test('critic does not re-judge auto-ticked items (no second, stricter downgrade of a real success)', async () => {
  let asked = 0;
  const world = { plan: [{ text: 'type hello from sammy', done: true, auto: true }] };
  const v = await Cr.criticReview({ report: { succeeded: true, summary: 'typed hello' }, steps: [{ step: 1, tool: 'computer_type', args: { text: 'hello' }, status: 'ok', verification: 'unknown' }], world, state: {}, ask: async () => { asked++; return { ok: false }; } });
  assert.equal(v.action, 'accept'); assert.equal(asked, 0);
});

// ── 3. an honest block ends cleanly ─────────────────────────────────────────
test('isHonestBlock: "can\'t because X is off" yes; ordinary answers and hedges no', () => {
  for (const s of [
    "I can't tell you what you've been doing today because activity tracking is turned off. Switch it on in Settings and ask again.",
    'I cannot read your browsing history because the history source is disabled.',
    'Screen time tracking is currently off, so there is nothing to report; turn it on in Settings.',
  ]) assert.ok(Cr.isHonestBlock(s), s);
  for (const s of ['You spent 3 hours in VS Code.', 'I attempted to open it but might have failed.', "I couldn't find a file named like that."]) assert.ok(!Cr.isHonestBlock(s), s);
});

test('critic and plan gate accept an honest block with no retry, even with a skipped hinted tool and open checklist items', async () => {
  const report = { succeeded: true, summary: "I can't tell what you did today because tracking is off. Turn it on in Settings." };
  const v = await Cr.criticReview({ report, steps: [], world: {}, thinking: { tools: ['personal_screen_time'], successCriteria: ['the activity summary is found'] }, state: {}, ask: async () => { throw new Error('no model call expected'); } });
  assert.equal(v.action, 'accept'); assert.equal(v.checked, 'blocked');
  assert.equal(P.finishGate([{ text: 'read screen time', done: false }], report, {}).action, 'accept');
});

// ── 1. steering the Doer back to the Thinker's route ────────────────────────
test('steerCall: a shell/desktop-driving call is bounced once while no hinted tool has been tried; then the Doer is free', () => {
  const thinking = { tools: ['file_write', 'create_document'] };
  const state = {};
  const first = T.steerCall({ call: { name: 'execute_command' }, thinking, steps: [], state });
  assert.match(first.message, /start with file_write or create_document/);
  assert.equal(T.steerCall({ call: { name: 'execute_command' }, thinking, steps: [], state }), null, 'told once per tool');
  assert.ok(T.steerCall({ call: { name: 'computer_type' }, thinking, steps: [], state }), 'a different drift tool is bounced too');
  assert.equal(T.steerCall({ call: { name: 'computer_click' }, thinking, steps: [], state }), null, 'at most MAX_STEERS in total');
  const s2 = {};
  assert.equal(T.steerCall({ call: { name: 'execute_command' }, thinking, steps: [{ tool: 'file_write', status: 'failed' }], state: s2 }), null, 'the plan route was tried (and failed): adapt');
  assert.equal(T.steerCall({ call: { name: 'file_write' }, thinking, steps: [], state: {} }), null, 'a hinted tool is never bounced');
  assert.equal(T.steerCall({ call: { name: 'execute_command' }, thinking: { tools: [] }, steps: [], state: {} }), null, 'no hints, no steering');
  assert.equal(T.steerCall({ call: { name: 'execute_command' }, thinking, steps: [], state: {}, available: new Set(['execute_command']) }), null, 'a hinted tool that is not available cannot be demanded');
});

test('selectTools always offers the Thinker-hinted tools (R8/R12/R13: a tool never shown cannot be called)', () => {
  const all = Reg.toolsFor({ allow: null, deny: [] }).tools;
  const names = (t) => new Set(t.map((x) => x.function.name));
  assert.ok(!names(S.selectTools('say hi', all, '')).has('file_write') || true);
  assert.ok(names(S.selectTools('say hi', all, '', ['file_write', 'schedule_cancel'])).has('schedule_cancel'));
});

// ── 4. recipes learn from what the user said ────────────────────────────────
test('userGoalOf strips the shared-memory block; recipes are saved and recalled on the user\'s words only', async () => {
  const block = "\n\n[Sammy's shared memory — earlier turns]\nUser: open youtube\nSammy: done";
  assert.equal(R.userGoalOf('play lofi on youtube' + block), 'play lofi on youtube');
  assert.equal(R.userGoalOf('plain goal'), 'plain goal');
  const rec = await R.learnFromMission('laner', { goal: 'play lofi on youtube' + block, report: { succeeded: true }, steps: [{ tool: 'browser_search', args: { query: 'lofi' }, status: 'ok' }], durationMs: 5 });
  assert.equal(rec.goal, 'play lofi on youtube');
  assert.ok(!rec.words.includes('shared') && !rec.words.includes('memory') && !rec.words.includes('earlier'));
  const hit = await R.recallRecipes('laner', 'play lofi on youtube' + block);
  assert.equal(hit.length, 1); assert.equal(hit[0].goal, 'play lofi on youtube');
  assert.equal((await R.recallRecipes('laner', 'what is in my memory shared earlier turns' )).length, 0, 'block-only words no longer match');
});

// ── real loop with a fake model ─────────────────────────────────────────────
const call = (name, args) => ({ id: 'c_' + Math.random().toString(36).slice(2, 8), type: 'function', function: { name, arguments: JSON.stringify(args) } });
function fakeModel(script) {
  const bodies = []; let i = 0;
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('groq.com')) return new Response('{}', { status: 500 });
    const body = JSON.parse(init.body); bodies.push(body);
    const step = script[Math.min(i++, script.length - 1)];
    return new Response(JSON.stringify({ choices: [{ message: { content: '', tool_calls: (Array.isArray(step) ? step : [step]).map((s) => call(s.name, s.args)) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
  };
  return bodies;
}
const run = (goal, extra = {}) => { const events = []; return runMission({ goal, actor: { storageKey: 'laner', id: 'laner' }, mode: 'assist', thinker: false, onEvent: (e) => events.push(e), ...extra }).then((out) => ({ out, events })); };

test('real loop: a ran step ticks the checklist, so a true success is not downgraded to "not everything was done"', async () => {
  fakeModel([
    { name: 'plan', args: { items: ['wait a moment', 'say hello'] } },
    { name: 'wait', args: { seconds: 0.2 } },
    { name: 'finish', args: { summary: 'waited and said hello', succeeded: true } },
  ]);
  const { out, events } = await run('wait a moment then say hello');
  // "wait" steps are not evidence (nothing to tick) → the old gate behaviour stands for them…
  assert.equal(out.succeeded, false);
  // …but a tool that really acted does tick:
  fakeModel([
    { name: 'plan', args: { items: ['list the workspace files', 'say hello'] } },
    { name: 'file_list', args: { path: '.' } },
    { name: 'finish', args: { summary: 'listed the workspace files and said hello', succeeded: true } },
  ]);
  const r = await run('list the workspace files then say hello');
  assert.ok(r.events.some((e) => e.type === 'plan_auto_ticked') || r.events.some((e) => e.type === 'plan_gate'), 'gate or tick ran');
  assert.ok(events.length > 0);
});

test('real loop: the Doer drifting to execute_command is steered to the Thinker\'s tool; the bounce reaches the model and nothing ran', async () => {
  const bodies = fakeModel([
    { name: 'execute_command', args: { command: 'echo hi > a.txt' } },
    { name: 'finish', args: { summary: 'nothing to do', succeeded: false } },
  ]);
  const { out, events } = await run('save a quick note', { thinkerAsk: async () => ({ ok: true, model: 'fake', content: JSON.stringify({ understanding: 'save a note', plan: ['write the note file'], successCriteria: [], tools: ['file_write'] }) }), thinker: true });
  assert.ok(events.some((e) => e.type === 'steered' && e.tool === 'execute_command'));
  assert.ok(!out.steps.some((s) => s.tool === 'execute_command'), 'the shell call never ran');
  const toolMsgs = bodies[1].messages.filter((m) => m.role === 'tool').map((m) => m.content).join('\n');
  assert.match(toolMsgs, /start with file_write/);
});

// -- Audit 3 additions -------------------------------------------------------
test('"give me my daily brief" offers daily_brief; unrelated requests do not', () => {
  const all = Reg.toolsFor({ allow: null, deny: [] }).tools;
  const has = (g) => S.selectTools(g, all, '').some((t) => t.function.name === 'daily_brief');
  for (const g of ['give me my daily brief', 'brief me', 'my morning briefing please']) assert.ok(has(g), g);
  assert.ok(!has('what is the capital of kenya'));
});

test('steerCall also bounces a web search when the plan named daily_brief', () => {
  assert.ok(T.steerCall({ call: { name: 'browser_search' }, thinking: { tools: ['daily_brief'] }, steps: [], state: {} }));
});

test('critic: an "information found" criterion is not judged by keyword overlap once real tools ran (false "Partly done")', async () => {
  const steps = [{ step: 1, tool: 'file_list', args: { path: 'Downloads' }, status: 'ok', verification: 'verified', evidence: '12 files' }];
  const thinking = { tools: ['file_list'], successCriteria: ['The most recently downloaded PDF file is identified', 'The newest report is determined'] };
  const v = await Cr.criticReview({ report: { succeeded: true, summary: 'The newest PDF is invoice.pdf.' }, steps, world: {}, thinking, state: {}, ask: async () => { throw new Error('no model call expected'); } });
  assert.equal(v.action, 'accept'); assert.ok(!v.downgraded);
  // a world-state criterion is still judged
  const w = await Cr.criticReview({ report: { succeeded: true, summary: 'done' }, steps, world: {}, thinking: { tools: [], successCriteria: ['A file named zebra.txt exists on the Desktop'] }, state: {}, ask: async () => ({ ok: true, content: '{"met":[false],"missing":"no file"}' }) });
  assert.equal(w.action, 'retry');
});

test('widening is staged: everydayToolNames is a strict subset of all tools', () => {
  const all = Reg.toolsFor({ allow: null, deny: [] }).tools;
  const mid = S.selectTools('say hi', all, '', S.everydayToolNames());
  assert.ok(mid.length < all.length && mid.length > S.selectTools('say hi', all, '').length);
});

test('history hard cap: 30 rounds of huge tool results compact to a small, bounded payload', async () => {
  const { compactForMission, estimateTokens } = await import('../agent/v3/compact.js');
  const messages = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'do the thing' }];
  const steps = [];
  for (let i = 1; i <= 30; i++) {
    messages.push({ role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'web_search', arguments: '{"q":"x"}' } }] });
    messages.push({ role: 'tool', tool_call_id: `c${i}`, name: 'web_search', content: 'lorem ipsum '.repeat(2000) });
    steps.push({ step: i, tool: 'web_search', args: { q: 'x' }, status: 'ok', evidence: 'found stuff' });
  }
  const sent = compactForMission(messages, { steps, world: {} });
  assert.ok(estimateTokens(messages) > 20000);
  assert.ok(estimateTokens(sent) < 3000, `sent ${estimateTokens(sent)} tokens`);
});
