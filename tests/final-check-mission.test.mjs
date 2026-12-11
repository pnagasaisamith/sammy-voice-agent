// The final check wired into the REAL mission loop, against a FAKE model (scripted tool calls, no network, no real keys, temp data
// folder, no browser). Proves runMission calls finalVerify with the request and the recorded steps, honours injected end-state
// probes, and that a produced daily brief ends as a success. It does not prove the real probes read a real screen.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-final-'));
process.env.SAMMY_DATA_DIR = tmp; process.env.SAMMY_CONVO_FILE = path.join(tmp, 'conversation.json'); process.env.SAMMY_CDP_PORT = '59999';
for (const k of Object.keys(process.env)) if (/^(GROK|GROQ|GEMINI|OPENROUTER|ANTHROPIC|OPENAI|DEEPSEEK)_/.test(k)) delete process.env[k];
process.env.GROK_API_KEY_1 = 'gsk_fake_1';

const { runMission } = await import('../agent/v3/mission.js');

const call = (name, args) => ({ id: 'c_' + Math.random().toString(36).slice(2, 8), type: 'function', function: { name, arguments: JSON.stringify(args) } });
function fakeModel(script) {
  let i = 0;
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('groq.com')) return new Response('{}', { status: 500 });
    JSON.parse(init.body);
    const step = script[Math.min(i++, script.length - 1)];
    return new Response(JSON.stringify({ choices: [{ message: { content: '', tool_calls: (Array.isArray(step) ? step : [step]).map((s) => call(s.name, s.args)) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
  };
}
const unreadable = async () => ({ readable: false });
const probes = (o = {}) => ({ page: unreadable, media: unreadable, windows: unreadable, windowText: unreadable, file: unreadable, ...o });
const run = (goal, extra = {}) => { const events = []; return runMission({ goal, actor: { storageKey: 'final-test', id: 'final-test' }, mode: 'assist', thinker: false,
  criticAsk: async () => ({ ok: true, content: '{"met":[false],"missing":"not shown"}' }), onEvent: (e) => events.push(e), ...extra }).then((out) => ({ out, events })); };

test('real loop: "done" on the wrong page is turned into "not done" by the end-state check', async () => {
  fakeModel([{ name: 'finish', args: { summary: 'Opened YouTube for you.', succeeded: true } }]);
  const { out, events } = await run('open youtube', { endStateProbes: probes({ page: async () => ({ readable: true, url: 'https://www.google.com/', title: 'Google', text: '' }) }) });
  assert.equal(out.succeeded, false, JSON.stringify(out.report));
  assert.equal(out.state, 'failed');
  assert.match(out.report.summary, /not done: the browser is on google\.com/);
  const fc = events.find((e) => e.type === 'final_check');
  assert.equal(fc?.verdict, 'failed');
});

test('real loop: the same claim with YouTube really on screen stays a success', async () => {
  fakeModel([{ name: 'finish', args: { summary: 'Opened YouTube for you.', succeeded: true } }]);
  const { out, events } = await run('open youtube', { endStateProbes: probes({ page: async () => ({ readable: true, url: 'https://www.youtube.com/', title: 'YouTube' }) }) });
  assert.equal(out.succeeded, true, JSON.stringify(out.report));
  assert.equal(events.find((e) => e.type === 'final_check')?.verdict, 'verified');
});

test('real loop: a produced daily brief with a checklist ends as a success (not "partly done" / "not everything was done")', async () => {
  fakeModel([
    { name: 'plan', args: { items: ['get the daily brief', 'summarise reminders, open tasks and screen time'] } },
    { name: 'daily_brief', args: {} },
    { name: 'finish', args: { summary: 'Here is your daily brief: nothing is due today, no open tasks, and no screen time was recorded yesterday.', succeeded: true } },
  ]);
  const { out, events } = await run('give my daily brief\n[the user\'s exact words: brief daily my give]', { endStateProbes: probes() });
  assert.equal(out.succeeded, true, JSON.stringify(out.report));
  assert.equal(events.filter((e) => e.type === 'plan_gate').length, 0, 'the checklist gate did not refuse the answer');
  assert.equal(events.find((e) => e.type === 'final_check')?.verdict, 'answer');
});
