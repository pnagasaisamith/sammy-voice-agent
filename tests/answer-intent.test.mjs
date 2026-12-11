// "When I ask things it opens and shows the weather — no bro, not needed." A question gets words; only "open / show /
// play / do X" opens anything. Pure tests: no LLM, no network, no browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyRequest, missionOptionsFor, answerPrompt, ANSWER_TOOLS } from '../agent/v3/answerIntent.js';
import { researchTopic } from '../agent/v3/research.js';
import { TOOLS, toolsFor } from '../agent/v3/toolRegistry.js';

const ANSWER = [
  "what's the weather",
  'whats the weather in hyderabad today',
  'is it going to rain tomorrow',
  'will it rain in pune this weekend?',
  'hey sammy what time is it',
  "what's the date today",
  'what day is it',
  'who is the prime minister of japan',
  'who won the ipl final',
  'how far is the moon',
  'define entropy',
  'meaning of serendipity',
  'what does ephemeral mean',
  "what's 17% of 3400",
  '45*12',
  'calculate 15% of 240',
  'latest news',
  'news today',
  'bitcoin price',
  'weather in delhi',
  'usd to inr rate',
  'can you tell me the weather',
  'bro tell me the score',
  'explain how vaccines work',
  'why is the sky blue',
  'how do I make pasta',
  'how to write a cover letter',
  'what is python',
  'capital of australia?',
  "what's my name",
  'check the weather',
  'check the cricket score',
];

const ACT = [
  'open youtube',
  'show me the weather',
  'show the weather on the screen',
  'play arijit singh songs',
  'can you open the weather website',
  'please play some music',
  'search for laptops on amazon',
  'google the weather',
  "what's the weather and open spotify",
  "what's on my screen",
  'what is this page about',
  'how much battery do I have left on my laptop',
  'remind me to drink water at 5',
  'what are my reminders',
  'go to weather.com',
  'check https://example.com',
  'open notepad and type hello',
  'build a todo app',
  'give me my daily brief',
  'I want to watch the india match',
  'volume up',
  'like this reel',
  'next',
  'research the best phones under 20000',
  'remember that my wifi password is in the drawer',
  'find the pdf about taxes I downloaded last week',
  'tell mom I will be late',
  'is bluetooth on',
  'how much disk space is left on C',
  "what's my ip address",
  'which song is playing',
  'what apps are running',
  'is wifi connected',
  'how much battery left',
  'what is the cpu usage',
  '',
];

test('information questions are answered in words, never by opening something', () => {
  for (const q of ANSWER) assert.equal(classifyRequest(q).kind, 'answer', `"${q}" should be answer-only (${classifyRequest(q).why})`);
});

test('open / show / play / do requests, screen questions and own-PC questions stay actions', () => {
  for (const q of ACT) assert.equal(classifyRequest(q).kind, 'act', `"${q}" should stay an action (${classifyRequest(q).why})`);
});

test('a bare "search X" or "google X" is an action (the user named the action); "look up X" / "find out X" is a question', () => {
  assert.equal(classifyRequest('search quantum computing').kind, 'act');
  assert.equal(classifyRequest('google who won the match').kind, 'act');
  assert.equal(classifyRequest('look up the population of india').kind, 'answer');
  assert.equal(classifyRequest('find out when diwali is this year').kind, 'answer');
});

test('an answer-only mission is offered no tool that can open a window, tab or app', () => {
  const o = missionOptionsFor("what's the weather in chennai");
  assert.equal(o.answerOnly, true);
  assert.equal(o.thinker, false, 'no Thinker call: saves shared quota and its tool hints cannot add browser tools back');
  assert.deepEqual(o.allowTools, [...ANSWER_TOOLS]);
  for (const name of o.allowTools) {
    assert.ok(!/^(browser_|computer_|companion_|media_|feed_|project_|file_|execute_|system_)/.test(name), `${name} could open or operate something`);
    assert.ok(TOOLS[name] || ['finish', 'wait', 'plan'].includes(name), `${name} must be a real tool id`);
  }
});

test('the registry offers exactly the answer tools for an answer-only mission (the same toolsFor runMission calls)', () => {
  const { tools } = toolsFor({ allow: [...ANSWER_TOOLS] });
  const names = tools.map((t) => t.function?.name).sort();
  assert.deepEqual(names, [...ANSWER_TOOLS].sort(), 'every answer tool exists and nothing else is offered');
});

test('actions keep the full planner; an explicit caller allow-list is never overridden', () => {
  const act = missionOptionsFor('open youtube and play lofi');
  assert.equal(act.answerOnly, false);
  assert.equal(act.allowTools, undefined);
  const pinned = missionOptionsFor('what is the weather', { allowTools: ['browser_open', 'finish'] });
  assert.equal(pinned.answerOnly, false);
  assert.equal(pinned.allowTools, undefined);
});

test('source:"voice" asks for a short spoken answer with no links or markdown', () => {
  const o = missionOptionsFor('who is the president of france', { source: 'voice' });
  assert.equal(o.answerOnly, true);
  assert.equal(o.voice, true);
  assert.match(answerPrompt({ voice: true }), /SPOKEN/);
  assert.match(answerPrompt({ voice: true }), /No links, no markdown/);
  assert.doesNotMatch(answerPrompt({ voice: false }), /SPOKEN/);
  assert.equal(answerPrompt({ answerOnly: false, voice: false }), '', 'a typed action gets no extra instructions');
  assert.match(answerPrompt({ answerOnly: false, voice: true }), /SPOKEN/, 'a spoken action still gets a speakable reply');
  assert.doesNotMatch(answerPrompt({ answerOnly: false, voice: true }), /ANSWER ONLY/);
  assert.equal(missionOptionsFor('who is the president of france', { source: 'text' }).voice, false);
});

// ── research_topic with noBrowser: plain HTTP only, never Sammy Browser ─────────────────────────────────────────────
function spyBrowser() {
  const calls = [];
  const rec = (name) => async (...a) => { calls.push(name); return { ok: false, error: 'browser must not be used' }; };
  return { calls, b: { search: rec('search'), navigate: rec('navigate'), readPage: rec('readPage'), ensureBrowserSilently: rec('ensureBrowserSilently'), pageDates: rec('pageDates') } };
}

test('research with noBrowser fails honestly when HTTP search fails, and never touches the browser', async () => {
  const { calls, b } = spyBrowser();
  const fetchImpl = async () => { throw new Error('offline'); };
  const r = await researchTopic('who won the 2026 world cup', { noBrowser: true, fetchImpl, browser: b });
  assert.equal(r.ok, false);
  assert.deepEqual(calls, []);
});

test('research with noBrowser reads pages over HTTP and skips (not browser-loads) the ones HTTP cannot read', async () => {
  const { calls, b } = spyBrowser();
  // Titles must be about the question: httpSearch drops results that share no meaningful word with it (researchFast.relevance).
  const bing = `<li class="b_algo"><h2><a href="https://a.example/one">Boiling point of water</a></h2><p>first</p></li>`
    + `<li class="b_algo"><h2><a href="https://b.example/two">Water boiling point explained</a></h2><p>second</p></li>`;
  const article = `<html><head><title>Answer page</title><meta property="article:published_time" content="${new Date().toISOString()}"></head><body><p>${'Real content about the question. '.repeat(40)}</p></body></html>`;
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('bing.com')) return new Response(bing, { status: 200, headers: { 'content-type': 'text/html' } });
    if (u.includes('a.example')) return new Response(article, { status: 200, headers: { 'content-type': 'text/html' } });
    return new Response('blocked', { status: 403, headers: { 'content-type': 'text/html' } });
  };
  const r = await researchTopic('what is the boiling point of water', { noBrowser: true, fetchImpl, browser: b, sources: 2 });
  assert.equal(r.ok, true);
  assert.equal(r.sourcesRead, 1);
  assert.equal(r.sources[0].host, 'a.example');
  assert.ok(r.skipped.some((s) => /b\.example/.test(s.url)), 'the unreadable page is reported as skipped');
  assert.deepEqual(calls, []);
});
