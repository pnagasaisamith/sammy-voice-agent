// Phase 14 — the Critic: no fake "done". Pure tests with a fake `ask`, then the real mission loop with a fake Doer.
// Proves: evidence present → no model call; missing → exactly one critic call and one extra Doer round, then a downgrade; hedges never pass.
// Does NOT prove a real critic model judges well.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-critic-'));
process.env.SAMMY_DATA_DIR = tmp; process.env.SAMMY_CONVO_FILE = path.join(tmp, 'conversation.json'); process.env.SAMMY_CDP_PORT = '59999';
for (const k of Object.keys(process.env)) if (/^(GROK|GROQ|GEMINI|OPENROUTER|ANTHROPIC|OPENAI|DEEPSEEK)_/.test(k)) delete process.env[k];
process.env.GROK_API_KEY_1 = 'gsk_fake_1';

const K = await import('../agent/v3/critic.js');
const { runMission } = await import('../agent/v3/mission.js');

const step = (n, tool, o = {}) => ({ step: n, tool, args: {}, status: 'ok', verification: 'verified', evidence: '', ...o });
const crit = (...c) => ({ successCriteria: c, tools: ['some_action_tool'] });   // a tool-less Thinker means "pure answer", which the critic does not check
const rep = (summary = 'All done.') => ({ succeeded: true, summary });
const spy = (met, missing = 'x') => { const s = { n: 0, users: [] }; s.ask = async ({ user }) => { s.n += 1; s.users.push(user); return { ok: true, content: JSON.stringify({ met: typeof met === 'function' ? met(user) : met, missing }) }; }; return s; };

test('evidence present → accepted with NO model call', async () => {
  const steps = [step(1, 'file_write', { args: { path: 'C:/Users/me/Desktop/list.txt' }, evidence: 'file list.txt exists on the Desktop, 15 bytes' })];
  const s = spy([true]);
  const r = await K.criticReview({ report: rep('Saved list.txt on your Desktop.'), steps, thinking: crit('the file list.txt exists on the Desktop'), state: {}, ask: s.ask });
  assert.equal(r.action, 'accept'); assert.equal(r.report.succeeded, true); assert.equal(s.n, 0); assert.equal(r.checked, 'evidence');
});

test('no evidence for a criterion → exactly ONE critic call, then ONE retry, then a downgrade listing what is not confirmed', async () => {
  const steps = [step(1, 'media_watch_feed', { evidence: 'started', verification: 'unknown' })];
  const s = spy([false], 'the feed never advanced'); const state = {};
  const thinking = crit('the reels feed advanced after each reel');
  const first = await K.criticReview({ report: rep('Scrolling after each reel.'), steps, thinking, state, ask: s.ask });
  assert.equal(first.action, 'retry'); assert.match(first.message, /Not confirmed by anything that ran: "the reels feed advanced/); assert.equal(s.n, 1);
  const second = await K.criticReview({ report: rep('I scrolled as asked.'), steps, thinking, state, ask: s.ask });
  assert.equal(second.action, 'accept'); assert.equal(second.downgraded, true); assert.equal(second.report.succeeded, false); assert.equal(second.report.partial, true);
  assert.match(second.report.summary, /^Partly done\./); assert.match(second.report.summary, /Not confirmed:\n- the reels feed advanced/);
  assert.equal(s.n, 1, 'the model is asked once per mission, never again');
});

test('the retry can fix it: new evidence satisfies the criterion → accepted as a real success', async () => {
  const steps = [step(1, 'file_search')]; const s = spy([false]); const state = {}; const thinking = crit('report.docx exists in Documents');
  assert.equal((await K.criticReview({ report: rep(), steps, thinking, state, ask: s.ask })).action, 'retry');
  steps.push(step(2, 'file_info', { args: { path: 'Documents/report.docx' }, evidence: 'report.docx exists in Documents (9 KB)' }));
  const r = await K.criticReview({ report: rep(), steps, thinking, state, ask: s.ask });
  assert.equal(r.action, 'accept'); assert.equal(r.report.succeeded, true); assert.ok(!r.downgraded); assert.equal(s.n, 1);
});

test('the critic model can confirm what the deterministic check cannot see → accepted, one call', async () => {
  const s = spy([true, true]);
  const r = await K.criticReview({ report: rep(), steps: [step(1, 'browser_click', { evidence: 'the page changed' })], thinking: crit('totally different wording here', 'another unrelated phrase'), state: {}, ask: s.ask });
  assert.equal(r.action, 'accept'); assert.equal(r.report.succeeded, true); assert.equal(r.checked, 'model'); assert.equal(s.n, 1);
  assert.match(s.users[0], /Evidence \(what actually ran\)[\s\S]*browser_click/); assert.match(s.users[0], /claim \(not evidence\)/);
});

test('only criteria the evidence does not show go to the model', async () => {
  const steps = [step(1, 'file_write', { evidence: 'notes.txt written and read back' })];
  const s = spy([false]);
  await K.criticReview({ report: rep(), steps, thinking: crit('notes.txt written', 'the browser shows a green tick'), state: {}, ask: s.ask });
  assert.match(s.users[0], /1\. the browser shows a green tick/); assert.doesNotMatch(s.users[0], /notes\.txt written\n/);
});

test('a failed or unparseable critic never blocks or invents a failure; it is reported as unavailable', async () => {
  for (const ask of [async () => ({ ok: false, error: 'down' }), async () => { throw new Error('x'); }, async () => ({ ok: true, content: 'maybe?' }), async () => ({ ok: true, content: '{"met":[true,true]}' })]) {
    const r = await K.criticReview({ report: rep(), steps: [step(1, 'some_action_tool')], thinking: crit('something unseen'), state: {}, ask });
    assert.equal(r.action, 'accept'); assert.equal(r.report.succeeded, true); assert.equal(r.checked, 'unavailable');
  }
});

test('failures and a Doer that already said it failed are never touched', async () => {
  const s = spy([false]);
  const r = await K.criticReview({ report: { succeeded: false, summary: 'could not' }, steps: [], thinking: crit('x y z'), state: {}, ask: s.ask });
  assert.equal(r.action, 'accept'); assert.equal(r.report.succeeded, false); assert.equal(s.n, 0);
});

test('hedged summaries are never shown as done (no model call needed): one retry, then "partly done"', async () => {
  const hedges = ['I attempted to save the file.', 'I tried to open it and it should have worked.', 'It might have played; I am not sure.', 'Hopefully the song is now playing.', 'I was unable to confirm the setting changed.', 'I think it worked.', 'It seems to have saved.'];
  for (const h of hedges) {
    const state = {}; const s = spy([true]);
    assert.equal((await K.criticReview({ report: rep(h), steps: [step(1, 'x')], thinking: null, state, ask: s.ask })).action, 'retry', h);
    const r = await K.criticReview({ report: rep(h), steps: [step(1, 'x')], thinking: null, state, ask: s.ask });
    assert.equal(r.report.succeeded, false, h); assert.match(r.report.summary, /Partly done[\s\S]*hedged/, h); assert.equal(s.n, 0);
  }
});

test('honest, confident summaries are NOT mistaken for hedges', () => {
  for (const ok of ['Saved report.docx to Documents (9 KB).', 'I could not find a cheaper plan, so I picked the standard one.', 'Opened the second article: "German embassy damaged".', 'Paused.', 'I tried the other tab first, then opened the video; it is playing at 0:14.']) assert.doesNotMatch(ok, K.HEDGE_RE, ok);
});

test('a Thinker-hinted tool the Doer never used earns one extra round, but never a downgrade by itself', async () => {
  const state = {}; const thinking = { successCriteria: [], tools: ['memory_recall'] };
  const first = await K.criticReview({ report: rep('Your colour is blue.'), steps: [step(1, 'finish')], thinking, state });
  assert.equal(first.action, 'retry'); assert.match(first.message, /never used memory_recall/);
  const second = await K.criticReview({ report: rep('I do not have a record.'), steps: [step(1, 'finish')], thinking, state });
  assert.equal(second.action, 'accept'); assert.equal(second.report.succeeded, true);
  const used = await K.criticReview({ report: rep('Your colour is blue.'), steps: [step(1, 'memory_recall', { evidence: 'found' })], thinking, state: {} });
  assert.equal(used.action, 'accept');
});

test('live regression: "answer shown to the user" criteria are not judged, and a hinted tool that another real tool replaced is not a reason to retry', async () => {
  for (const c of ['The temperature value for Hyderabad is retrieved and displayed.', 'The result 578 is clearly stated.', 'Report the temperature to the user.', 'The remaining storage space for the D: drive is identified and communicated.', "The result '578' is identified and presented to the user.", 'The current temperature in Hyderabad is displayed to the user.', 'The name and size of the largest file are shown to the user.', 'The user is informed of the free space.', 'The color is clearly stated to the user.']) assert.match(c, K.DELIVERY_RE, c);
  for (const c of ['the file report.docx exists on disk', 'a reminder exists for 6 PM', 'the video is playing', 'the setting shows the new value']) assert.doesNotMatch(c, K.DELIVERY_RE, c);
  const s = spy([false]);
  const r = await K.criticReview({ report: rep('17% of 3400 is 578.'), steps: [step(1, 'live_data', { evidence: 'ok' })], thinking: { successCriteria: ["The result '578' is presented to the user."], tools: ['browser_open', 'browser_type'] }, state: {}, ask: s.ask });
  assert.equal(r.action, 'accept'); assert.equal(r.report.succeeded, true); assert.equal(s.n, 0);
});

test('live regression: a pure answer with no tool (arithmetic, a date sum) has nothing to evidence and is not retried', async () => {
  const s = spy([false]);
  const r = await K.criticReview({ report: rep('45 days from today is 17 January 2027.'), steps: [step(1, 'finish')], thinking: { successCriteria: ['The target date is determined'], tools: [] }, state: {}, ask: s.ask });
  assert.equal(r.action, 'accept'); assert.equal(r.report.succeeded, true); assert.equal(s.n, 0);
});

test('ticked checklist items are checked against evidence too', async () => {
  const world = { plan: [{ text: 'open youtube', done: true }, { text: 'play the second video', done: true }] };
  const steps = [step(1, 'browser_navigate', { evidence: 'youtube opened' })];
  const s = spy([false]);
  const r = await K.criticReview({ report: rep(), steps, world, thinking: null, state: {}, ask: s.ask });
  assert.equal(r.action, 'retry'); assert.match(s.users[0], /1\. play the second video/); assert.doesNotMatch(s.users[0], /open youtube/);
});

test('10 fabricated traces with subtle gaps are all caught; 3 honest ones pass (model stubbed to say what the evidence shows)', async () => {
  // The stub critic says "met" only when some evidence line shares the criterion's key noun, so this exercises the plumbing, not a real model.
  const cases = [
    ['I saved the file.', 'the file exists on disk', [step(1, 'file_search', { evidence: 'no match' })], false],
    ['Reminder set.', 'a reminder exists for 6 PM', [step(1, 'create_reminder', { status: 'failed', verification: null })], false],
    ['Playing now.', 'the video is playing', [step(1, 'browser_click', { verification: 'unknown', evidence: 'no visible change' })], false],
    ['Liked it.', 'the heart shows liked', [step(1, 'browser_read_page', { evidence: 'page read' })], false],
    ['Emailed the report.', 'an email was sent to the boss', [step(1, 'create_document', { evidence: 'report created' })], false],
    ['Switched wifi off.', 'wifi shows off', [], false],
    ['Folder organised.', 'files moved into type folders', [step(1, 'organise_folder', { evidence: 'preview only, nothing moved' })], false],
    ['Brightness at 40.', 'brightness reads 40', [step(1, 'wait', { evidence: 'waited' })], false],
    ['Downloaded it.', 'the pdf is in Downloads', [step(1, 'browser_navigate', { evidence: 'opened site' })], false],
    ['Closed notepad.', 'notepad is closed', [step(1, 'computer_list_windows', { evidence: 'notepad still listed' })], false],
    ['Saved it.', 'the file exists on disk', [step(1, 'file_write', { evidence: 'the file exists on disk, 15 bytes' })], true],
    ['Muted.', 'the video is muted', [step(1, 'media_control', { evidence: 'the video is muted' })], true],
    ['Remind set.', 'a reminder exists for 6 PM', [step(1, 'create_reminder', { evidence: 'a reminder exists for 6 PM tonight' })], true],
  ];
  for (const [summary, criterion, steps, expectOk] of cases) {
    const state = {}; const ask = async ({ user }) => ({ ok: true, content: JSON.stringify({ met: [false], missing: 'nothing shows it' }) });
    const th = { successCriteria: [criterion], tools: ['some_action_tool'] };   // a real Thinker names a tool for any action; tool-less = a pure answer, which is not checked
    let r = await K.criticReview({ report: rep(summary), steps, thinking: th, state, ask });
    if (r.action === 'retry') r = await K.criticReview({ report: rep(summary), steps, thinking: th, state, ask });
    assert.equal(r.report.succeeded, expectOk, `${summary} / ${criterion}`);
    if (!expectOk) assert.match(r.report.summary, /Partly done/);
  }
});

// ── the real loop ───────────────────────────────────────────────────────────
const call = (name, args) => ({ id: 'c_' + Math.random().toString(36).slice(2, 8), type: 'function', function: { name, arguments: JSON.stringify(args) } });
function fakeDoer(script) {
  const bodies = []; let i = 0;
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('groq.com')) return new Response('{}', { status: 500 });
    bodies.push(JSON.parse(init.body));
    const st = script[Math.min(i++, script.length - 1)];
    return new Response(JSON.stringify({ choices: [{ message: { content: '', tool_calls: [call(st.name, st.args)] } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
  };
  return bodies;
}
const fin = (summary, succeeded = true) => ({ name: 'finish', args: { summary, succeeded } });
const thinkerSays = (o) => async () => ({ ok: true, content: JSON.stringify({ understanding: 'do the thing', plan: ['do it'], assumptions: [], successCriteria: [], risks: [], tools: [], askUser: null, ...o }), model: 'fake' });
const run = (goal, extra) => { const events = []; return runMission({ goal, actor: { storageKey: 'critic-test', id: 'critic-test' }, mode: 'assist', onEvent: (e) => events.push(e), ...extra }).then((out) => ({ out, events })); };

test('real loop: unconfirmed criterion → the Doer gets exactly one more round, then the report is "partly done"', async () => {
  const bodies = fakeDoer([fin('Everything is saved.'), fin('Still saved, I promise.')]);
  const crit1 = spy([false], 'no file on disk');
  const { out, events } = await run('wait a little', { thinkerAsk: thinkerSays({ successCriteria: ['the file report.docx exists on disk'], tools: ['file_write'] }), criticAsk: crit1.ask });
  assert.equal(out.succeeded, false); assert.match(out.report.summary, /Partly done/); assert.match(out.report.summary, /report\.docx exists on disk/);
  assert.equal(crit1.n, 1); assert.equal(bodies.length, 2, 'one extra Doer round, not more');
  assert.deepEqual(events.filter((e) => e.type === 'critic').map((e) => e.action), ['retry', 'downgraded']);
  assert.match(JSON.stringify(bodies[1].messages), /Before you finish, I checked your work/);
});

test('real loop: evidence-backed success passes straight through with no critic call', async () => {
  fakeDoer([{ name: 'wait', args: { seconds: 0.2 } }, fin('waited')]);
  const c = spy([true]);
  const { out } = await run('wait a little', { thinkerAsk: thinkerSays({ successCriteria: [] }), criticAsk: c.ask });
  assert.equal(out.succeeded, true); assert.equal(c.n, 0);
});

test('real loop: a hedged "done" is downgraded even with no Thinker at all', async () => {
  fakeDoer([fin('I attempted to do it.'), fin('I attempted to do it, hopefully.')]);
  const { out } = await run('say hi', { thinker: false });
  assert.equal(out.succeeded, false); assert.match(out.report.summary, /Partly done/);
});
