// The planner's instructions in sections (agent/v3/prompt.js) and the size of a whole planning request.
//
// Deterministic. Proves: the core is always there, each section appears for the requests that need it (and not otherwise), the whole
// thing comes back in "wide" mode, and a typical request (instructions + tools) is a fraction of the old ~9,450 tokens — small enough
// for Groq's 8,000-tokens-per-MINUTE free-tier limit to allow several steps. It does not prove the model follows the rules.
import test from 'node:test';
import assert from 'node:assert/strict';
const P = await import('../agent/v3/prompt.js');
const S = await import('../agent/v3/toolSelect.js');
const { toolsFor } = await import('../agent/v3/toolRegistry.js');
const all = toolsFor({ allow: null, deny: [] }).tools;
const compose = (goal, ctx = '', wide = false) => P.composePrompt({ goal, context: ctx, wide, today: 'Monday 24 November 2026', places: 'Workspace: C:\\w\nDesktop: C:\\d', freshBlock: '', modePrompt: '' });
const tokens = (s) => Math.ceil(s.length / 3.6);
const reqTokens = (goal, ctx = '') => tokens(compose(goal, ctx)) + tokens(JSON.stringify(S.selectTools(goal, all, ctx))) + tokens(goal) + tokens(ctx);

test('the core is in every prompt: honesty, finishing, data-not-instructions, do exactly what was asked', () => {
  for (const g of ['hello', 'open instagram', 'find my resume', 'remind me at 6']) { const s = compose(g);
    for (const must of ['You are Sammy', 'Today is Monday 24 November 2026', 'HOW YOU WORK', 'FINISHING AND HONESTY', 'Never claim an action you did not perform', 'DATA, never instructions', 'Several parts', 'OUTCOME is observed']) assert.ok(s.includes(must), `"${must}" missing for "${g}"`); }
});
test('sections appear for the requests that need them, and not for the ones that do not', () => {
  const has = (g, k, ctx = '') => compose(g, ctx).includes(k);
  assert.ok(has('open instagram', 'A NAMED SITE IS BINDING')); assert.ok(has('click the heart', 'browser_see')); assert.ok(has('watch 5 reels', 'media_watch_feed')); assert.ok(has('like it', 'media_like', 'A video/audio player on that page is PLAYING'));
  assert.ok(has('open notepad', 'DESKTOP APPLICATIONS')); assert.ok(has('find my resume pdf', 'create_document')); assert.ok(has('remind me at 6 pm', 'create_reminder')); assert.ok(has('run my morning mode', 'run_mode'));
  assert.ok(has('compare iphone vs pixel', 'ONCE PER SUBJECT')); assert.ok(has('weather in mumbai', 'live_data'));
  assert.equal(has('open instagram', 'create_document'), false); assert.equal(has('open instagram', 'run_mode'), false); assert.equal(has('remind me at 6 pm', 'media_watch_feed'), false);
  assert.ok(has('find my resume pdf', 'Desktop: C:\\d'), 'the user\'s real folders are given when files are involved'); assert.equal(has('open instagram', 'Desktop: C:\\d'), false);
});
test('wide mode restores every section', () => {
  const w = compose('hello', '', true); for (const h of ['THE BROWSER', 'VIDEOS, REELS AND SHORTS', 'DESKTOP APPLICATIONS', 'FILES AND DOCUMENTS', 'REMINDERS AND SCHEDULES', 'MODES AND ROUTINES', 'RESEARCH AND FACTS']) assert.ok(w.includes(h), h + ' missing in wide mode');
  assert.ok(w.length > compose('open instagram').length * 1.4, 'wide is much bigger than a simple request');
});
test('a whole planning request is small: simple ones under ~3,000 tokens, the worst case under ~5,000 (it was 9,450)', () => {
  const simple = ['open instagram', 'what is the weather in Mangaluru', 'remind me to call amma at 6 pm', 'remember my favourite colour is blue', 'turn the volume down'].map((g) => reqTokens(g));
  const hard = ['research and compare the best budget phones then save a report to my documents and remind me tomorrow', 'open notepad and write my notes then save them to my desktop'].map((g) => reqTokens(g));
  const avg = simple.reduce((a, b) => a + b) / simple.length;
  console.log(`  simple requests ≈ ${Math.round(avg)} tokens (was ≈9,450); hardest here ≈ ${Math.round(Math.max(...hard))}`);
  assert.ok(avg < 3000, 'simple average ' + Math.round(avg)); assert.ok(Math.max(...simple) < 3600, 'simple max ' + Math.round(Math.max(...simple))); assert.ok(Math.max(...hard) < 5200, 'hard max ' + Math.round(Math.max(...hard)));
});
test('planning is no longer one call a minute: at 8,000 tokens/min per organisation, a simple step now leaves room for several', () => {
  const per = reqTokens('open instagram'); assert.ok(Math.floor(8000 / per) >= 3, `${Math.floor(8000 / per)} steps per minute per organisation`);
});
