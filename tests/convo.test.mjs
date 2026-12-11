// Short-term conversation memory + live screen context given to the mission planner (agent/v3/convo.js).
//
// Proves the CONTEXT is built correctly and wired into every mission's instructions. It does NOT prove how a language model uses
// it — that needs a live model call, and the rules below are what we give it for resolving "go back" / "do it again" / "next".
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import os from 'node:os'; import path from 'node:path';
process.env.SAMMY_CONVO_FILE = path.join(os.tmpdir(), 'sammy-convo-test-' + process.pid + '.json');   // never the user's real memory
process.env.SAMMY_CDP_PORT = '18999';                  // nothing listens here: tests must never look at the user's real browser
const C = await import('../agent/v3/convo.js');

test('turns are remembered per user, capped, and forgotten after 24 hours', () => {
  C.forgetTurns();
  for (let i = 1; i <= 12; i++) C.rememberTurn('a', { goal: 'request ' + i, summary: 'done ' + i, ok: true, tools: ['browser_open'] });
  C.rememberTurn('b', { goal: 'someone else' });
  const a = C.recentTurns('a'); assert.equal(a.length, 12, 'capped'); assert.equal(a[0].goal, 'request 1'); assert.equal(a.at(-1).goal, 'request 12');
  assert.equal(C.recentTurns('b').length, 1, 'users never see each other\'s turns'); assert.equal(C.recentTurns('nobody').length, 0);
  const real = Date.now; Date.now = () => real() + 25 * 3_600_000;
  try { assert.equal(C.recentTurns('a').length, 0, 'older than 24 hours is forgotten'); } finally { Date.now = real; }
  C.forgetTurns('a'); assert.equal(C.recentTurns('a').length, 0);
});

test('the context block carries the recent requests, the page, the video, and the rules for short commands', () => {
  const now = 1_000_000;
  const text = C.renderContext({
    now,
    turns: [{ goal: 'open youtube', summary: 'Opened YouTube.', ok: true, tools: ['browser_navigate'], at: now - 120_000 }, { goal: 'play channa mereya', summary: 'Playing it.', ok: true, tools: ['browser_click'], at: now - 40_000 }],
    screen: { url: 'https://www.youtube.com/watch?v=abc', title: 'Channa Mereya - YouTube', media: { t: 83, d: 289, paused: false, muted: false } },
  });
  assert.match(text, /"open youtube" → done: Opened YouTube\./); assert.match(text, /"play channa mereya" → done/);
  assert.match(text, /2 min ago/); assert.match(text, /40s ago/);
  assert.match(text, /Channa Mereya - YouTube/); assert.match(text, /PLAYING at 1:23 of 4:49/);
  assert.match(text, /"go back" \/ "back" = go BACK A PAGE in the browser \(browser_back\)/, 'the exact failure the user hit');
  assert.match(text, /never treat them as a topic to search for or a title to play/i);
  assert.match(text, /feed_step/); assert.match(text, /ask ONE short question/);
});

test('a failed request is marked as such, and an empty conversation / no browser are stated plainly', () => {
  const t = C.renderContext({ turns: [{ goal: 'open hotstar', summary: 'It needs a login.', ok: false, at: Date.now() }], screen: null });
  assert.match(t, /did NOT work: It needs a login/); assert.match(t, /No browser page is open right now/);
  const e = C.renderContext({ turns: [], screen: null }); assert.match(e, /No earlier requests/);
});

test('with no browser to look at, liveScreen answers null quickly and buildContext still works', async () => {
  const t0 = Date.now(); assert.equal(await C.liveScreen({ timeoutMs: 1500 }), null); assert.ok(Date.now() - t0 < 2000);
  C.forgetTurns(); C.rememberTurn('k', { goal: 'close the tab', summary: 'Closed.' });
  const ctx = await C.buildContext('k'); assert.match(ctx, /"close the tab" → done/); assert.match(ctx, /No browser page is open/);
});

test('every mission gets this context and records its own outcome (wired into mission.js)', () => {
  const src = fs.readFileSync(new URL('../agent/v3/mission.js', import.meta.url), 'utf8');
  assert.match(src, /import \{ buildContext, rememberTurn \} from '\.\/convo\.js'/);
  assert.match(src, /await buildContext\(actor\.storageKey\)/); assert.match(src, /const userGoal = goal\.split\([^)]*\)\[0\]/);
  // (Phase 11: the system prompt is composed by sysPrompt() so the Thinker's plan block can be swapped in; the context still comes last.)
  assert.match(src, /buildSystemPrompt\(userGoal, mode, convoContext, wide\) \+ recipePrompt\(recalled\) \+ \(wide \? '' : skillsPrompt\(skills\) \+ rulesPrompt\(rules\) \+ personalBlock\) \+ thinkBlock \+ convoContext/);
  assert.match(src, /rememberTurn\(mission\.storageKey/);
});

test('the memory survives a restart (saved in the user\'s own folder), and forgetting really deletes it', () => {
  C.forgetTurns(); C.rememberTurn('p', { goal: 'open geo hotstar', summary: 'Opened it.', ok: true, tools: ['browser_navigate'] });
  C.rememberTurn('p', { goal: 'play big boss', summary: 'Playing.', ok: true });
  C._dropMemoryCache();                                          // what a server restart does to the in-memory copy
  const back = C.recentTurns('p'); assert.deepEqual(back.map((t) => t.goal), ['open geo hotstar', 'play big boss']);
  const raw = fs.readFileSync(process.env.SAMMY_CONVO_FILE, 'utf8'); assert.ok(raw.includes('open geo hotstar'));
  C.forgetTurns(); C._dropMemoryCache(); assert.equal(C.recentTurns('p').length, 0, 'forgotten for good, not just in memory');
});
