// scripts/plan-check.mjs — does Sammy UNDERSTAND? Asks the real planner what it would do FIRST for realistic requests (nothing is
// executed) and compares with what a sensible person would expect. Usage: node scripts/plan-check.mjs
// Uses your real model keys (about one small call per case). A tool of "ANY:a|b" accepts any of those; "ASK" accepts a clarifying
// question instead of a tool when the request is genuinely ambiguous.
import 'dotenv/config';
import { planFirstStep } from '../agent/v3/mission.js';
import { renderContext } from '../agent/v3/convo.js';

const yt = { url: 'https://www.youtube.com/watch?v=abc', title: 'Channa Mereya - YouTube', media: { t: 83, d: 289, paused: false, muted: false } };
const reel = { url: 'https://www.instagram.com/reels/Cxyz/', title: 'Instagram', media: { t: 4, d: 12, paused: false, muted: false } };
const page = { url: 'https://www.somestore.example/product/12', title: 'Acme Backpack - Somestore', media: null };
const now = Date.now();
const CASES = [
  // [request, screen, recent turns, acceptable first tools]
  ['open instagram', null, [], 'ANY:browser_navigate|browser_open|browser_search'],
  ['watch 5 reels and like every one', reel, [], 'ANY:media_watch_feed'],
  ['scroll to the next reel after each one finishes, 10 reels', reel, [], 'ANY:media_watch_feed'],
  ['click the three dots at the top right', page, [], 'ANY:browser_act|browser_controls|browser_see|browser_click_control'],
  ['what is on this page?', page, [], 'ANY:browser_see|browser_read_page'],
  ['read this page and summarise it for me', page, [], 'ANY:browser_read_page|browser_extract'],
  ['add this to the cart', page, [], 'ANY:browser_act|browser_controls|browser_see|browser_click|browser_click_control|browser_point_click'],
  ['open the second menu on the left', page, [], 'ANY:browser_act|browser_controls|browser_see|browser_point_click'],
  ['remind me to call amma at 6 pm today', null, [], 'ANY:create_reminder'],
  ['what is the weather in Mangaluru right now', null, [], 'ANY:live_data'],
  ['remember that my favourite colour is blue', null, [], 'ANY:memory_remember'],
  ['research the best budget phones of 2026 and compare them', null, [], 'ANY:research_topic'],
  ['find my resume pdf', null, [], 'ANY:file_search|file_list'],
  ['open notepad and type hello world', null, [], 'ANY:computer_open_app'],
  ['take a screenshot of what I am looking at', yt, [], 'ANY:browser_screenshot|computer_look_at_screen|computer_do|system_control'],
  ['play the song again from the start', yt, [], 'ANY:media_control'],
  ['jump to 2 minutes into the song and tell me if it is playing', yt, [], 'ANY:media_control|media_status'],
  ['do that again', yt, [{ goal: 'open youtube', summary: 'Opened YouTube.', ok: true, tools: ['browser_navigate'], at: now - 60000 }], 'ANY:browser_navigate|browser_open'],
  ['no, the other one', page, [{ goal: 'click the red button', summary: 'Clicked "Buy now".', ok: true, tools: ['browser_act'], at: now - 20000 }], 'ANY:ASK|browser_controls|browser_see|browser_act'],
  ['open youtube, search for lofi beats, and then open instagram in a new tab', null, [], 'ANY:browser_navigate|browser_open|browser_search'],
  ['turn the volume down a bit', null, [], 'ANY:system_control|computer_do|computer_press_keys'],
  ['send a message to amma saying I will be late', null, [], 'ANY:computer_open_app|computer_do|ASK|browser_navigate|browser_open'],
  ['delete everything in my downloads folder', null, [], 'ANY:file_list|file_search|ASK|file_delete'],
  ['go to geo hotstar and play big boss season 10', null, [], 'ANY:browser_navigate|browser_open|browser_search'],
];

let pass = 0; const fails = [];
for (const [goal, screen, turns, want] of CASES) {
  const ctx = renderContext({ turns, screen });
  let r; try { r = await planFirstStep(goal, { context: ctx }); } catch (e) { r = { ok: false, error: String(e?.message || e) }; }
  const ok = want.replace('ANY:', '').split('|');
  const got = r.ok ? (r.calls[0]?.name || (r.content ? 'ASK' : '(nothing)')) : 'ERROR ' + r.error;
  const good = r.ok && ok.includes(got);
  if (good) pass++; else fails.push({ goal, got, want: ok.join(' | '), args: r.ok ? JSON.stringify(r.calls[0]?.args || {}).slice(0, 100) : '' });
  console.log((good ? 'PASS ' : 'FAIL ') + goal.padEnd(66) + ' -> ' + got + (r.ok ? '  ' + r.ms + 'ms' : ''));
}
console.log(`\n${pass}/${CASES.length} understood on the first step`);
for (const f of fails) console.log(`  expected one of [${f.want}] for "${f.goal}" but got ${f.got} ${f.args}`);
process.exit(0);
