// Final verification before "done" (agent/v3/finalCheck.js), the answer rule for answer tools (daily brief…), and the
// understanding of terse / polite-recall / scrambled phrasings (agent/v3/understand.js). No model calls: every LLM is a stub.
import test from 'node:test';
import assert from 'node:assert/strict';
import { understand, plannerGoal } from '../agent/v3/understand.js';
import { finalVerify, expectationsFor, answerProduced } from '../agent/v3/finalCheck.js';
import { criticReview } from '../agent/v3/critic.js';
import { autoTick, finishGate } from '../agent/v3/plan.js';
import { selectTools } from '../agent/v3/toolSelect.js';
import { TOOLS } from '../agent/v3/toolRegistry.js';

const ALL = Object.values(TOOLS).map((t) => ({ type: 'function', function: { name: t.id } }));
const offered = (goal) => selectTools(goal.split('\n\n[Sammy')[0], ALL, '').map((t) => t.function.name);
// A stub LLM that counts its calls and answers with whatever the test gives it. Never a network call.
const stubLlm = (reply) => { const fn = async () => { fn.calls += 1; return { ok: true, content: JSON.stringify(reply) }; }; fn.calls = 0; return fn; };
const noLlm = () => { const fn = async () => { fn.calls += 1; throw new Error('the model must not be called'); }; fn.calls = 0; return fn; };

// ── understanding: the three audited phrasings + six invented variants ─────────────────────────────────────────────────────

test('terse app + content: "notepad buy milk and eggs" means open Notepad and type the words', async () => {
  const llm = noLlm();
  const r = await understand('notepad buy milk and eggs', { llm });
  assert.equal(r.intent, 'type_text');
  assert.equal(r.normalized, 'open notepad and type buy milk and eggs');
  assert.deepEqual(r.slots, { app: 'notepad', text: 'buy milk and eggs' });
  assert.equal(llm.calls, 0, 'rules resolved it: no model call');
  assert.ok(offered(plannerGoal(r)).includes('computer_open_app'));
  assert.ok(offered(plannerGoal(r)).includes('computer_type'));
});

test('variant 1: app named LAST with a preposition, payload keeps its case and punctuation', async () => {
  const r = await understand('Call the plumber at 5, in notepad', { model: false });
  assert.equal(r.intent, 'type_text');
  assert.equal(r.slots.text, 'Call the plumber at 5');
  assert.equal(r.normalized, 'open notepad and type Call the plumber at 5');
});

test('variant 2: terse site + words uses the site\'s default action (play / search), but not words about the site itself', async () => {
  const p = await understand('youtube lofi beats to study', { model: false });
  assert.equal(p.intent, 'media_play'); assert.equal(p.normalized, 'play lofi beats to study on youtube');
  const s = await understand('amazon wireless earbuds', { model: false });
  assert.equal(s.intent, 'search'); assert.equal(s.normalized, 'search wireless earbuds on amazon');
  const about = await understand('youtube is down', { model: false });
  assert.equal(about.normalized, 'youtube is down');   // a statement about the site is left alone
});

test('polite recall: "could you kindly remind me what my blood group is" is a memory question, not a reminder', async () => {
  const llm = noLlm();
  const r = await understand('could you kindly remind me what my blood group is', { llm });
  assert.equal(r.intent, 'memory_recall');
  assert.equal(r.normalized, 'recall what my blood group is');
  assert.equal(llm.calls, 0);
  const pg = plannerGoal(r);
  assert.match(pg, /exact words: could you kindly remind me what my blood group is/);
  assert.match(pg, /do not create a reminder/);
  assert.ok(offered(pg).includes('memory_recall'));
});

test('variant 3: other indirect recalls ("do you remember my…", "tell me where I parked…")', async () => {
  for (const [g, want] of [['do you remember my wifi password?', 'recall my wifi password'], ['Hey Sammy, tell me where I parked my scooter', 'recall where I parked my scooter']]) {
    const r = await understand(g, { model: false });
    assert.equal(r.intent, 'memory_recall', g);
    assert.equal(r.normalized, want, g);
  }
});

test('variant 4: reminder-setting is NOT mistaken for recall (a time, or "remind me to")', async () => {
  for (const g of ['remind me to buy milk tomorrow', 'remind me about my dentist appointment at 5pm', 'kindly remind me to call my mom in 10 minutes']) {
    const r = await understand(g, { model: false });
    assert.notEqual(r.intent, 'memory_recall', g);
    assert.ok(offered(plannerGoal(r) || g).includes('create_reminder'), g);
  }
  // no personal reference and no time: ambiguous, left for the planner untouched
  const amb = await understand('remind me when the match starts', { model: false });
  assert.notEqual(amb.intent, 'memory_recall');
});

test('scrambled order: "brief daily my give" becomes "give my daily brief" and the brief tool is offered', async () => {
  const before = offered('brief daily my give').includes('daily_brief');
  const r = await understand('brief daily my give', { model: false });
  assert.equal(r.normalized, 'give my daily brief');
  assert.ok(r.confidence >= 0.6);
  assert.equal(before, false, 'the raw salad never reached the brief tool');
  assert.ok(offered(plannerGoal(r)).includes('daily_brief'));
});

test('variant 5: other word salads are reordered; real English with the same words is not', async () => {
  assert.equal((await understand('weather today the show', { model: false })).normalized, 'show the weather today');
  assert.equal((await understand('news latest me tell', { model: false })).normalized, 'tell me latest news');
  assert.equal((await understand('the show must go on', { model: false })).normalized, 'the show must go on');
  assert.equal((await understand('compare iphone 15 and pixel 8 battery life', { model: false })).normalized, 'compare iphone 15 and pixel 8 battery life');
});

test('variant 6: the model gets a scrambled request (stubbed); its sane rewrite wins, and a model outage keeps the rules\' order', async () => {
  const llm = stubLlm({ normalized: 'give me my morning brief', confidence: 0.9 });
  const r = await understand('morning brief my give me', { llm });
  assert.equal(llm.calls, 1);
  assert.equal(r.via, 'model');
  assert.equal(r.normalized, 'give me my morning brief');
  const down = await understand('morning brief my give me', { llm: async () => ({ ok: false, error: 'quota' }) });
  assert.equal(down.normalized, 'give me my morning brief');   // the rules' own reorder
  const recall = stubLlm({ normalized: 'Recall what my blood group is', confidence: 0.8 });
  const lr = await understand('blood group mine what remind', { llm: recall });
  assert.ok(recall.calls <= 1);
  assert.ok(!/remind me to/.test(lr.normalized));
});

// ── the answer rule (problem b): a produced answer counts as success ───────────────────────────────────────────────────────

const briefSteps = () => [
  { step: 1, tool: 'daily_brief', args: {}, status: 'ok', verification: 'verified', evidence: '2 reminders due today, 3 open tasks. (5 sections; brief off, nudges off)', answerText: 'Good morning. 2 reminders due today, 3 open tasks.\nScreen time: 4h yesterday vs 3h goal' },
  { step: 2, tool: 'finish', args: {}, status: 'ok' },
];
const briefReport = { succeeded: true, summary: 'Here is your daily brief: 2 reminders due today (call mom 6pm, gym 7pm), 3 open tasks, and 4h of screen time yesterday against a 3h goal.' };

test('daily brief: the critic accepts a produced answer without a model call, and the checklist is ticked', async () => {
  let asked = 0;
  const v = await criticReview({ report: briefReport, steps: briefSteps(), world: {}, state: {},
    thinking: { successCriteria: ['The brief includes reminders, open tasks and screen time'], tools: ['daily_brief'] },
    ask: async () => { asked += 1; return { ok: true, content: '{"met":[false],"missing":"x"}' }; } });
  assert.equal(v.action, 'accept'); assert.equal(v.report.succeeded, true); assert.equal(asked, 0);
  const plan = [{ text: 'Get the daily brief', done: false }, { text: 'Summarise reminders, tasks and screen time', done: false }];
  autoTick(plan, briefSteps().slice(0, -1), { answered: answerProduced(briefSteps(), briefReport) });
  assert.equal(finishGate(plan, briefReport, {}).action, 'accept');
});

test('daily brief: an earlier "Partly done" downgrade is undone by the final check; the model\'s own "couldn\'t" is not', async () => {
  const downgraded = { succeeded: false, partial: true, summary: `Partly done. ${briefReport.summary}\n\nNot confirmed:\n- The brief includes screen time` };
  const fv = await finalVerify({ report: downgraded, goal: 'give my daily brief\n[the user\'s exact words: brief daily my give]', steps: briefSteps(), probes: {} });
  assert.equal(fv.verdict, 'answer'); assert.equal(fv.report.succeeded, true); assert.equal(fv.report.summary, briefReport.summary);
  const honest = { succeeded: false, summary: 'I could not find your blood group in what you have told me.' };
  const recallSteps = [{ step: 1, tool: 'memory_recall', status: 'ok', verification: 'unknown', answerText: 'likes cricket; lives in Hyderabad' }];
  assert.equal((await finalVerify({ report: honest, goal: 'recall what my blood group is', steps: recallSteps })).report.succeeded, false);
  // an empty recall is not an answer, and a mission that also changed things is not an answer-only task
  assert.equal(answerProduced([{ tool: 'memory_recall', status: 'ok', verification: 'unknown', answerText: '' }], { summary: 'Your blood group is O positive, as you told me.' }), false);
  assert.equal(answerProduced([...briefSteps(), { tool: 'computer_type', status: 'ok' }], briefReport), false);
});

// ── the final verification step (problem a): re-observe the end state ──────────────────────────────────────────────────────

const probes = (o = {}) => ({
  page: async () => o.page ?? { readable: false },
  media: async () => o.media ?? { readable: false },
  windows: async () => o.windows ?? { readable: false },
  windowText: async () => o.windowText ?? { readable: false },
  file: async (p) => (o.files ? (p in o.files ? { readable: true, exists: true, text: o.files[p] } : { readable: true, exists: false }) : { readable: false }),
});
const ok = (tool, args = {}, extra = {}) => ({ tool, args, status: 'ok', verification: 'verified', ...extra });
const done = (summary = 'Done.') => ({ succeeded: true, summary });

test('open a site: "done" is refused when the browser is on another site, kept when it is there', async () => {
  const steps = [ok('browser_navigate', { url: 'https://www.youtube.com/' }), ok('finish')];
  const wrong = await finalVerify({ report: done('Opened YouTube.'), goal: 'open youtube', steps, probes: probes({ page: { readable: true, url: 'https://www.google.com/search?q=youtube', title: 'youtube - Google Search', text: '' } }) });
  assert.equal(wrong.verdict, 'failed'); assert.equal(wrong.report.succeeded, false); assert.match(wrong.report.summary, /not done: the browser is on google\.com, not youtube/);
  const right = await finalVerify({ report: done('Opened YouTube.'), goal: 'open youtube', steps, probes: probes({ page: { readable: true, url: 'https://www.youtube.com/', title: 'YouTube' } }) });
  assert.equal(right.verdict, 'verified'); assert.equal(right.report.succeeded, true);
});

test('search: the page must show the query; an unreadable browser gives "Partly done", never a silent success', async () => {
  const steps = [ok('browser_search', { query: 'french revolution causes' })];
  const hit = await finalVerify({ report: done(), goal: 'search the French revolution causes', steps, probes: probes({ page: { readable: true, url: 'https://duckduckgo.com/?q=french+revolution+causes', title: 'french revolution causes at DuckDuckGo' } }) });
  assert.equal(hit.report.succeeded, true);
  const blind = await finalVerify({ report: done('Here are the results.'), goal: 'search the French revolution causes', steps, probes: probes() });
  assert.equal(blind.verdict, 'unsure'); assert.equal(blind.report.succeeded, false); assert.equal(blind.report.partial, true); assert.match(blind.report.summary, /^Partly done\./);
});

test('notepad: the window must exist and hold the typed text', async () => {
  const goal = 'open notepad and type buy milk and eggs\n[the user\'s exact words: notepad buy milk and eggs]';
  const steps = [ok('computer_open_app', { name: 'Notepad' }), ok('computer_type', { window: 'Notepad', text: 'buy milk and eggs' })];
  const none = await finalVerify({ report: done('Typed it.'), goal, steps, probes: probes({ windows: { readable: true, windows: [{ title: 'Inbox - Gmail', process: 'chrome' }], foreground: 'Inbox - Gmail' } }) });
  assert.equal(none.report.succeeded, false); assert.match(none.report.summary, /no notepad window is open/i);
  const empty = await finalVerify({ report: done('Typed it.'), goal, steps, probes: probes({ windows: { readable: true, windows: [{ title: 'Untitled - Notepad', process: 'Notepad' }] }, windowText: { readable: true, text: '' } }) });
  assert.equal(empty.report.succeeded, false); assert.match(empty.report.summary, /not in it/);
  const good = await finalVerify({ report: done('Typed it.'), goal, steps, probes: probes({ windows: { readable: true, windows: [{ title: '*Untitled - Notepad', process: 'Notepad' }] }, windowText: { readable: true, text: 'buy milk and eggs' } }) });
  assert.equal(good.verdict, 'verified'); assert.equal(good.report.succeeded, true);
});

test('files: a written file must be on disk with its content; a deleted one must be gone', async () => {
  const p = 'C:\\Users\\x\\Documents\\todo.txt';
  const steps = [ok('file_write', { path: 'todo.txt', content: 'milk' }, { outPath: p })];
  assert.equal((await finalVerify({ report: done(), goal: 'save my todo list', steps, probes: probes({ files: { [p]: 'milk' } }) })).report.succeeded, true);
  assert.equal((await finalVerify({ report: done(), goal: 'save my todo list', steps, probes: probes({ files: {} }) })).report.succeeded, false);
  const del = [ok('file_delete', { path: p })];
  assert.equal((await finalVerify({ report: done(), goal: 'delete todo.txt', steps: del, probes: probes({ files: { [p]: 'x' } }) })).report.succeeded, false);
  // a relative path with no recorded result path is not guessed at
  assert.equal(expectationsFor({ goal: 'x', steps: [ok('file_write', { path: 'todo.txt', content: 'm' })] }).length, 0);
});

test('play: "done" with nothing playing is not a success; an under-claimed play that IS playing becomes one', async () => {
  const steps = [ok('browser_search', { query: 'lofi beats' }), ok('browser_click', { target: 'first video' })];
  const silent = await finalVerify({ report: done('Started lofi beats.'), goal: 'play lofi beats on youtube', steps, probes: probes({ media: { readable: true, playing: false } }) });
  assert.equal(silent.report.succeeded, false);
  const under = { succeeded: false, partial: true, summary: 'Partly done. Started lofi beats.\n\nNot confirmed:\n- the video plays' };
  const playing = await finalVerify({ report: under, goal: 'play lofi beats on youtube', steps, probes: probes({ media: { readable: true, playing: true } }) });
  assert.equal(playing.report.succeeded, true); assert.match(playing.report.summary, /it is done/);
});

test('a site that is also a desktop app: the app window is checked, not the browser, and desktop playback is not probed', async () => {
  const steps = [ok('computer_open_app', { name: 'Spotify' })];
  const win = { readable: true, windows: [{ title: 'Spotify Premium', process: 'Spotify' }] };
  const open = await finalVerify({ report: done('Opened Spotify.'), goal: 'open spotify', steps, probes: probes({ windows: win, page: { readable: true, url: 'https://www.google.com/' } }) });
  assert.equal(open.report.succeeded, true); assert.equal(open.checks[0].kind, 'window');
  assert.equal(expectationsFor({ goal: 'play zindagi on spotify', steps }).some((e) => e.kind === 'media'), false);
});

test('typed text read back by the typing step stands when the window text cannot be read at the end', async () => {
  const goal = 'open notepad and type buy milk';
  const steps = [ok('computer_open_app', { name: 'Notepad' }), ok('computer_type', { window: 'Notepad', text: 'buy milk' }, { evidence: 'read back from the document' })];
  const win = { readable: true, windows: [{ title: 'Untitled - Notepad', process: 'Notepad' }], foreground: 'Sammy' };
  assert.equal((await finalVerify({ report: done(), goal, steps, probes: probes({ windows: win }) })).report.succeeded, true);
  // without a verified read-back the same blind spot is only "Partly done"
  const unverified = [steps[0], { ...steps[1], verification: 'unknown' }];
  const r = await finalVerify({ report: done(), goal, steps: unverified, probes: probes({ windows: win }) });
  assert.equal(r.report.succeeded, false); assert.equal(r.report.partial, true);
});

test('a site\'s own product after its name is not a search ("google calendar", "youtube studio")', async () => {
  for (const g of ['google calendar', 'youtube studio']) assert.notEqual((await understand(g, { model: false })).intent, 'search', g);
});

test('nothing to look at (e.g. a volume change verified by its own tool): the earlier decision stands untouched', async () => {
  const report = done('Volume set to 30%.');
  const fv = await finalVerify({ report, goal: 'set the volume to 30 percent', steps: [ok('system_control', { action: 'volume_set' })], probes: probes() });
  assert.equal(fv.verdict, 'none'); assert.equal(fv.report, report);
  // blockers, approvals and cancellations are never re-judged
  const blocked = { succeeded: false, blocker: 'login', summary: 'Log in first.' };
  assert.equal((await finalVerify({ report: blocked, goal: 'open youtube', steps: [], probes: probes() })).report, blocked);
});
