// Scores what the brain decides for real-style commands, without doing anything on the PC.
//   node scripts/brain-eval.mjs            (reads keys from .env)
// Expected = the tool names in order; 'text' = a spoken answer with no tool; 'ask' = a short question back.
import fs from 'node:fs';
for (const line of fs.readFileSync(new URL('../.env', import.meta.url), 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
const { think, buildMessages } = await import('../agent/v3/brain.js');

const CASES = [
  ['kesariya chalao', 'play_media'],
  ['arijit ka koi sad gaana chala do', 'play_media'],
  ['play believer by imagine dragons in full screen', 'play_media'],
  ['koi accha sa gaana lagao', 'play_media'],
  ['open google bird', 'open_website|web_search|open_app'],
  ['youtube kholo', 'open_website'],
  ['open you tube and play lofi', 'play_media'],
  ['search cats on google', 'web_search'],
  ['amazon pe headphones dhundo', 'web_search'],
  ['flipkart par iphone 15 ka price dikhao', 'web_search'],
  ['open instagram', 'open_website|open_app'],
  ['whatsapp kholo', 'open_app|open_website'],
  ['open notepad', 'open_app'],
  ['calculator khol do', 'open_app'],
  ['notepad band karo', 'close_app'],
  ['close chrome', 'close_app'],
  ['awaz thodi kam kar aur notepad khol', 'volume+open_app'],
  ['volume full kar do', 'volume'],
  ['set volume to 30', 'volume'],
  ['mute kar do', 'volume|media_control'],
  ['brightness kam karo', 'brightness'],
  ['gaana roko', 'media_control'],
  ['pause the video', 'media_control'],
  ['agla gaana', 'media_control'],
  ['skip this song', 'media_control'],
  ['full screen kar do', 'media_control'],
  ['like this video', 'media_control'],
  ['scroll down', 'browser'],
  ['go back', 'browser'],
  ['click the first video', 'click'],
  ['take a screenshot', 'pc'],
  ['what is the capital of australia', 'text'],
  ['tell me a joke', 'text'],
  ['what is 15 percent of 2400', 'text'],
  ['aaj mumbai ka weather kaisa hai', 'live_answer'],
  ['who won the match yesterday', 'live_answer'],
  ['send a whatsapp message to mom saying i will be late', 'deep_task'],
  ['compare iphone 16 and pixel 9 prices on amazon and flipkart', 'live_answer'],   // was deep_task (126 s); now a 5-10 s web answer
  ['boat airdopes ko cart mein daal do amazon pe', 'deep_task'],
  ["Cammie stop, don't listen to her, you listen to me, she's not gonna shoot you", 'ignore|text'],
  ['play it again', 'play_media|media_control', [{ goal: 'play kesariya', summary: 'Playing “Kesariya”.' }]],
  // Added 2026-12-07 after a harder probe found gaps.
  ['Sotify, YouTube, Netflix, Discord, Teregram.', 'ignore'],
  ['type hello world', 'pc_command'],
  ['kal ka alarm 6 baje laga do', 'pc_command'],
  ['10 minute ka timer laga do', 'pc_command'],
  ['downloads folder kholo', 'pc_command|open_app'],
  ['instagram reels chalao', 'open_website'],
  ['wifi band kar do', 'radio'],
  ['bluetooth chalu karo', 'radio'],
  ['battery kitni hai', 'pc_command'],
  ['bitcoin ka price kya hai', 'live_answer'],
  ['petrol ka rate kya hai', 'live_answer'],
];

const ok = (exp, got) => exp.split('|').some((alt) => alt === got);
let pass = 0; const ms = [];
const GAP = Number(process.env.EVAL_GAP_MS || 6000);   // stay near real use: a few commands a minute, not 40 at once
for (const [goal, expect, turns] of CASES) {
  if (ms.length) await new Promise((r) => setTimeout(r, GAP));
  let got = 'ERROR', note = '', t = 0;
  try {
    const r = await think(buildMessages(goal, { turns: turns || [], screen: 'Sammy Browser current tab: "YouTube" https://www.youtube.com/ (video playing).' }));
    t = r.ms; ms.push(t);
    got = r.calls.length ? r.calls.map((c) => c.name).join('+') : (/\?\s*$/.test(r.text) ? 'ask' : 'text');
    note = r.calls.length ? r.calls.map((c) => JSON.stringify(c.args)).join(' ') : r.text.slice(0, 70);
    note += ` [${r.provider}]`;
  } catch (e) { note = String(e.message).slice(0, 80); }
  const good = ok(expect, got) || (expect === 'text' && got === 'ask');
  if (good) pass++;
  console.log(`${good ? 'PASS' : 'FAIL'} ${String(t).padStart(5)}ms  ${goal.slice(0, 48).padEnd(48)} -> ${got.padEnd(18)} ${note}`);
}
ms.sort((a, b) => a - b);
console.log(`\n${pass}/${CASES.length} correct. median ${ms[Math.floor(ms.length / 2)] || 0} ms, worst ${ms.at(-1) || 0} ms`);
process.exit(0);
