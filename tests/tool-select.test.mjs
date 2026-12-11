// Tool selection (agent/v3/toolSelect.js): send the model only the tools a request could need.
//
// Deterministic — no model call. It proves (1) every request in a broad, realistic list still gets the tool it needs, and (2) the
// request is much smaller, which is what lets the fast models (8,000 tokens/minute on Groq's free tier) accept it. It does not prove
// the model PICKS the right tool among those offered (scripts/plan-check.mjs measures that against the real planner).
import test from 'node:test';
import assert from 'node:assert/strict';
const S = await import('../agent/v3/toolSelect.js');
const { TOOLS, toolsFor } = await import('../agent/v3/toolRegistry.js');
const all = toolsFor({ allow: null, deny: [] }).tools;
const full = S.toolChars(all);
const names = (g, ctx = '') => S.selectToolNames(g, ctx);
const screen = (url, title, media) => `The browser is showing: "${title}" — ${url}${media ? `\nA video/audio player on that page is PLAYING at 1:23 of 4:49.` : ''}`;

// [request, context, tools that MUST be offered]
const NEEDS = [
  ['open instagram', '', ['browser_navigate', 'finish']],
  ['go to geo hotstar and play big boss season 10', '', ['browser_navigate', 'media_control']],
  ['watch 5 reels and like every one', '', ['media_watch_feed', 'media_like', 'feed_step']],
  ['click the three dots at the top right', screen('https://x.example', 'Some page'), ['browser_act', 'browser_controls', 'browser_see']],
  ['what is on this page?', screen('https://x.example', 'Some page'), ['browser_see', 'browser_read_page']],
  ['add this to the cart', screen('https://shop.example', 'Backpack'), ['browser_act', 'browser_click']],
  ['remind me to call amma at 6 pm today', '', ['create_reminder']],
  ['what is the weather in Mangaluru right now', '', ['live_data']],
  ['remember that my favourite colour is blue', '', ['memory_remember']],
  ['research the best budget phones of 2026 and compare them', '', ['research_topic']],
  ['find my resume pdf', '', ['file_search', 'file_list']],
  ['create a report about sales and save it to documents', '', ['create_document', 'file_write']],
  ['open notepad and type hello world', '', ['computer_open_app', 'computer_type']],
  ['turn the volume down a bit', '', ['system_control', 'computer_do']],
  ['take a screenshot', '', ['browser_screenshot', 'computer_look_at_screen']],
  ['play the song again from the start', screen('https://www.youtube.com/watch?v=1', 'Song', true), ['media_control']],
  ['do that again', 'Recent requests:\n- (1 min ago) "open youtube" → done [tools: browser_navigate, browser_act]', ['browser_navigate', 'browser_act']],
  ['no, the other one', screen('https://shop.example', 'Backpack'), ['browser_act', 'browser_controls']],
  ['schedule a daily 9am summary of my emails', '', ['schedule_task', 'create_reminder']],
  ['run my morning mode', '', ['run_mode']],
  ['ask gemini for a second opinion on this', '', ['gateway_ask']],
  ['run npm install in my project folder', '', ['execute_command']],
  ['send a whatsapp message to amma saying I will be late', '', ['computer_open_app']],
  ['hello', '', ['finish']],
  ['asdfgh', '', ['finish']],
];
for (const [req, ctx, must] of NEEDS) test(`offers what "${req.slice(0, 50)}" needs`, () => { const n = names(req, ctx); for (const m of must) assert.ok(n.has(m), `${m} missing; offered: ${[...n].join(', ')}`); });

test('every name the selector can offer is a real tool (no typos in the groups)', () => {
  const real = new Set(Object.keys(TOOLS)); const all2 = new Set(); for (const [req, ctx] of NEEDS) for (const n of names(req, ctx)) all2.add(n);
  for (const n of all2) assert.ok(real.has(n), `${n} is not in the tool registry`);
});

test('requests are much smaller: typical requests use well under half of the full tool payload, and none exceeds 75%', () => {
  const sizes = NEEDS.map(([req, ctx]) => S.toolChars(S.selectTools(req, all, ctx)) / full);
  const avg = sizes.reduce((a, b) => a + b, 0) / sizes.length;
  assert.ok(avg < 0.5, 'average share of the full tool payload: ' + avg.toFixed(2));
  assert.ok(Math.max(...sizes) < 0.75, 'worst case: ' + Math.max(...sizes).toFixed(2));
  const insta = S.toolChars(S.selectTools('open instagram', all)); assert.ok(insta < full * 0.45, 'a simple "open instagram" sends ' + Math.round(insta / full * 100) + '% of the tools');
  console.log(`  tool payload: full ${full} chars; average ${Math.round(avg * 100)}% (about ${Math.round(full * avg / 3.6)} tokens instead of ${Math.round(full / 3.6)})`);
});

test('dangerous tools are not offered unless the request is about them', () => {
  const n = names('open instagram and watch some reels'); for (const t of ['execute_command', 'file_delete', 'gateway_ask', 'schedule_task']) assert.equal(n.has(t), false, t);
});

test('a request that matches nothing specific still gets the browser, apps, research and memory — never a tiny set', () => {
  const picked = S.selectTools('asdfgh qwerty', all); assert.ok(picked.length >= 15, 'offered ' + picked.length);
  assert.equal(S.selectTools('x', all.slice(0, 3)).length, 3, 'a tiny list is returned whole');
});

test('companion tools: offered only when the real Chrome/Edge or its tabs are named', () => {
  for (const g of ['close the other tabs in my chrome', 'what am i watching in edge right now', 'switch to the gmail tab in chrome', 'read the article open in my real browser']) {
    assert.ok(S.selectToolNames(g).has('companion_tabs'), g);
  }
  for (const g of ['play a song on youtube', 'search the weather in hubli', 'remind me in 5 minutes to study']) {
    assert.ok(!S.selectToolNames(g).has('companion_tabs'), g);
  }
});
