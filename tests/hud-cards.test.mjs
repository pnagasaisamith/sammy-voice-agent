// Cards drawn by the voice HUD (agent/v3/cards.js) and the voice turn's reply wording (voice/wakeDaemon.js voiceReply).
// Live-data inputs below are the exact shapes getLiveData() returned on 2026-12-07.
import test from 'node:test';
import assert from 'node:assert/strict';
import { liveCard, actionCard, stepsCard, mediaCard, cleanTitle, inrWords, sayCard, speakCard } from '../agent/v3/cards.js';
import { holdFor, hudState, hudListening, hudHeard, hudResult } from '../agent/v3/hud.js';
import { voiceReply } from '../voice/wakeDaemon.js';

test('weather data becomes a weather card with the numbers the reply speaks', () => {
  const c = liveCard({ ok: true, kind: 'weather', place: 'Hyderabad', now: { temp: 23.4, feels: 24, desc: 'Overcast', humidity: 54, high: 30, low: 20, rainChancePct: 0 },
    tomorrow: { max: 31, min: 20, desc: 'Overcast' }, airQuality: { usAqi: 144, band: 'Unhealthy for sensitive groups' } });
  assert.equal(c.type, 'weather');
  assert.equal(c.temp, 23);
  assert.equal(c.place, 'Hyderabad');
  assert.deepEqual(c.aqi, { value: 144, band: 'Unhealthy for sensitive groups' });
  assert.equal(c.tomorrow.max, 31);
  assert.equal(liveCard({ ok: true, kind: 'weather', now: {} }), null);
});

test('crypto, stock and currency data become quote cards; empty news and no cricket give no card', () => {
  const btc = liveCard({ ok: true, kind: 'crypto', prices: [{ id: 'bitcoin', usd: 46932, inr: 4361248, change24h: 7.29 }] });
  assert.equal(btc.items[0].label, 'Bitcoin');
  assert.equal(btc.items[0].value, '$46,932');
  assert.equal(btc.items[0].sub, '₹43.61 lakh');
  assert.equal(btc.items[0].change, 7.29);
  const rel = liveCard({ ok: true, kind: 'stock', name: 'Reliance Industries Limited', price: 1341.6, changePct: -3.02, dayHigh: 1346.7, dayLow: 1322.6, currency: 'INR', exchange: 'NSE' });
  assert.equal(rel.items[0].value, '₹1,342');
  assert.equal(rel.items[0].change, -3.02);
  assert.equal(rel.items[0].label, 'Reliance Industries');
  assert.equal(rel.items[0].tag, 'NSE · Today');
  assert.equal(rel.items[0].range.low, '₹1,323');
  assert.equal(rel.items[0].range.high, '₹1,347');
  assert.ok(rel.items[0].range.at > 0.7 && rel.items[0].range.at < 0.85);
  const fx = liveCard({ ok: true, kind: 'forex', rate: 92.98, pair: 'USD/INR', date: '2026-12-04' });
  assert.equal(fx.items[0].label, 'USD → INR');
  assert.equal(fx.items[0].sub, 'for 1 USD');
  assert.equal(fx.items[0].value, '₹92.98');
  assert.equal(liveCard({ ok: true, kind: 'news', headlines: [] }), null);
  assert.equal(liveCard({ ok: true, kind: 'cricket', matches: [] }), null);
  assert.equal(liveCard({ ok: false }), null);
});

test('action replies become the right card', () => {
  assert.deepEqual(actionCard({ message: 'Volume set to 40%. 🔊' }), { type: 'level', what: 'Volume', value: 40 });
  assert.deepEqual(actionCard({ message: 'Muted. 🔇' }), { type: 'level', what: 'Volume', value: null, muted: true });
  assert.deepEqual(actionCard({ message: 'Brightness set to 70%. ☀️' }), { type: 'level', what: 'Brightness', value: 70 });
  assert.deepEqual(actionCard({ message: 'Battery: 81% ⚡ charging — fine.' }), { type: 'level', what: 'Battery', value: 81, charging: true });
  assert.deepEqual(actionCard({ message: 'Bluetooth is on.' }), { type: 'toggle', what: 'Bluetooth', on: true });
  assert.deepEqual(actionCard({ message: 'Wi-Fi is off.' }), { type: 'toggle', what: 'Wi-Fi', on: false });
  assert.equal(actionCard({ message: 'Closed Calculator.' }).icon, 'close');
  assert.equal(actionCard({ message: 'Searching google for "lofi".', tool: 'web_search' }).icon, 'search');
  assert.equal(actionCard({ message: 'Opened youtube.com.', tool: 'open_website' }).icon, 'globe');
  assert.deepEqual(actionCard({ message: 'Close Notepad? Say yes.', ok: false, ask: true }), { type: 'ask', text: 'Close Notepad? Say yes.' });
  assert.deepEqual(actionCard({ message: 'My browser is not open.', ok: false }), { type: 'error', text: 'My browser is not open.' });
  assert.deepEqual(actionCard({ message: 'Canberra.', answered: true }), { type: 'answer', text: 'Canberra.' });
});

test('several actions make a steps card; one action stays itself', () => {
  const a = { type: 'level', what: 'Volume', value: 50 }; const b = { type: 'action', icon: 'close', text: 'Closed Calculator.' };
  assert.deepEqual(stepsCard([a, b]), { type: 'steps', items: [a, b] });
  assert.equal(stepsCard([a]), a);
});

test('a video card carries its YouTube thumbnail only for a real video id', () => {
  assert.equal(mediaCard('Kesariya', 'https://www.youtube.com/watch?v=BddP6PYo2gs').thumb, 'https://i.ytimg.com/vi/BddP6PYo2gs/hqdefault.jpg');
  assert.equal(mediaCard('Kesariya', '').thumb, undefined);
});

test('a YouTube title becomes the song and its first credits', () => {
  assert.deepEqual(cleanTitle('Kesariya - Brahmāstra | Ranbir Kapoor | Alia Bhatt | Pritam | Arijit Singh | 4K'), { title: 'Kesariya', sub: 'Brahmāstra · Ranbir Kapoor' });
  assert.deepEqual(cleanTitle('Arijit Singh: Apna Bana Le | Bhediya | Varun Dhawan, Kriti Sanon'), { title: 'Apna Bana Le', sub: 'Arijit Singh · Bhediya' });
  assert.equal(cleanTitle('Tum Hi Ho (Full Video Song) | Aashiqui 2').title, 'Tum Hi Ho');
  assert.equal(cleanTitle('(3) Lofi beats - YouTube').title, 'Lofi beats');
  assert.equal(mediaCard('Kesariya - Brahmāstra | Ranbir Kapoor').title, 'Kesariya');
});

test('rupees read the Indian way', () => {
  assert.equal(inrWords(4388190), '₹43.88 lakh');
  assert.equal(inrWords(15000000), '₹1.5 crore');
  assert.equal(inrWords(10960), '₹10,960');
  assert.equal(inrWords('x'), '');
});

test('a device-state card is spoken as a plain sentence', () => {
  assert.equal(sayCard({ type: 'level', what: 'Battery', value: 100, charging: true }), 'Battery is at 100% and charging.');
  assert.equal(sayCard({ type: 'level', what: 'Volume', value: 40 }), 'Volume is at 40%.');
  assert.equal(sayCard({ type: 'level', what: 'Volume', value: null, muted: true }), 'Sound is muted.');
  assert.equal(sayCard({ type: 'toggle', what: 'Bluetooth', on: true }), 'Bluetooth is on.');
  assert.equal(sayCard({ type: 'action', icon: 'close', text: 'Closed Calculator.' }), null);
});

test('a live card can be read aloud without a model', () => {
  assert.equal(speakCard({ type: 'weather', place: 'Hyderabad', temp: 25, desc: 'Overcast', high: 30, low: 20, aqi: { value: 144 } }), 'Hyderabad: 25°C, overcast. High 30°, low 20°. Air quality 144.');
  assert.equal(speakCard({ type: 'quote', items: [{ label: 'Bitcoin', value: '$46,870', change: 5.61 }] }), 'Bitcoin $46,870, up 5.6%.');
  assert.equal(speakCard({ type: 'action', text: 'x' }), '');
});

test('numbers stay up long enough to read; a plain done goes quickly', () => {
  assert.ok(holdFor({ type: 'weather' }) > holdFor({ type: 'action' }));
  assert.ok(holdFor({ type: 'quote' }) >= 9000);
});

test('the HUD walks listening -> thinking -> result', () => {
  hudListening(); assert.equal(hudState().phase, 'listening');
  hudHeard('kesariya chalao'); assert.equal(hudState().phase, 'thinking'); assert.equal(hudState().heard, 'kesariya chalao');
  hudResult({ reply: 'Playing.', card: { type: 'media', title: 'Kesariya' }, ms: 2310 });
  const s = hudState(); assert.equal(s.phase, 'result'); assert.equal(s.card.type, 'media'); assert.equal(s.ms, 2310);
});

test('live facts and device state are looked up, never answered from the model memory', async () => {
  const { mustLookUp } = await import('../agent/v3/brain.js');
  assert.deepEqual(mustLookUp('bitcoin ka price kya hai'), { live: 'crypto' });
  assert.deepEqual(mustLookUp('battery kitni hai'), { device: { pc: 'battery status' } });
  assert.deepEqual(mustLookUp('bluetooth on hai kya'), { device: { radio: 'bluetooth' } });
  assert.deepEqual(mustLookUp('aaj baarish hogi kya'), { live: 'weather' });
  assert.deepEqual(mustLookUp('dollar ka rate'), { live: 'forex' });
  assert.deepEqual(mustLookUp('petrol ka price hyderabad mein'), { live: 'other' });
  assert.equal(mustLookUp('capital of australia kya hai'), null);
  assert.equal(mustLookUp('what is a neural network'), null);
  assert.equal(mustLookUp('tum kaise ho'), null);
});

test('pure device questions are recognised; commands are not', async () => {
  const { deviceQuestions } = await import('../agent/v3/brain.js');
  assert.equal(deviceQuestions('battery kitni hai aur bluetooth on hai kya').length, 2);
  assert.equal(deviceQuestions('awaz kitni hai').length, 1);
  assert.equal(deviceQuestions('bluetooth on karo'), null);
  assert.equal(deviceQuestions('volume up'), null);
  assert.equal(deviceQuestions('battery kitni hai aur notepad kholo'), null);
  assert.equal(deviceQuestions('bitcoin ka price kya hai'), null);
});

test('a text reply that claims an action is caught; real answers are not', async () => {
  const { claimsUndoneAction } = await import('../agent/v3/brain.js');
  assert.equal(claimsUndoneAction('notepad band karo', 'Notepad band kar diya. ✅'), true);
  assert.equal(claimsUndoneAction('youtube kholo', 'YouTube khol diya.'), true);
  assert.equal(claimsUndoneAction('capital of australia kya hai', 'Canberra.'), false);
  assert.equal(claimsUndoneAction('tum kaise ho', 'Main theek hoon, sab ho gaya.'), false);
  assert.equal(claimsUndoneAction('notepad band karo', 'Notepad is not open.'), false);
});

test('decimals stay whole and emoji are not read out', async () => {
  const { spokenSummary } = await import('../voice/wakeDaemon.js');
  assert.equal(spokenSummary('Dollar ka rate 92.98 rupaye hai.'), 'Dollar ka rate 92.98 rupaye hai.');
  assert.equal(spokenSummary("Volume's at 40%.  🔊"), "Volume's at 40%.");
  assert.equal(spokenSummary('Battery: 100% ⚡ charging — 🔋 healthy.'), 'Battery: 100% charging — healthy.');
  assert.equal(spokenSummary('One. Two. Three.'), 'One. Two.');
});

test('a spoken confirm asks for a plain "yes", because the follow-up window listens without the wake phrase', () => {
  const v = voiceReply({ ok: true, report: { summary: 'Close Notepad? Say yes.' }, card: { type: 'ask', text: 'Close Notepad? Say yes.' } });
  assert.equal(v.said, 'Close Notepad? Say yes to go ahead.');
  assert.equal(v.ask, true);
  const w = voiceReply({ ok: true, report: { summary: 'Turn Wi-Fi off? I need the internet to hear you, so you would turn it back on from the taskbar, or type "wifi on" to me. Say yes to go ahead.' } });
  assert.match(w.said, /Say yes to go ahead\.$/);
  assert.equal(w.card.type, 'ask');
  const done = voiceReply({ ok: true, succeeded: true, report: { summary: 'Bluetooth is on.' }, card: { type: 'toggle', what: 'Bluetooth', on: true } });
  assert.equal(done.said, 'Bluetooth is on.'); assert.equal(done.ok, true);
  const fail = voiceReply({ succeeded: false, report: { summary: 'Sorry, I could not reach my brain: fetch failed' } });
  assert.equal(fail.card.type, 'error');
});

test('action cards drop the chat-log emoji; the card draws its own icon', () => {
  assert.deepEqual(actionCard({ message: 'Opening calculator. ✅' }), { type: 'action', icon: 'open', text: 'Opening calculator.' });
  assert.equal(actionCard({ message: 'Volume set to 30%. 🔊' }).value, 30);
  assert.equal(actionCard({ message: 'Closed Calculator. ✖️' }).text, 'Closed Calculator.');
});

test('maths is shown with symbols and spoken in words', async () => {
  const { spokenSummary } = await import('../voice/wakeDaemon.js');
  assert.equal(spokenSummary('245 × 18 = 4,410.'), '245 times 18 is 4,410.');
  assert.equal(spokenSummary('100 − 7 = 93.'), '100 minus 7 is 93.');
});

test('answer cards drop markdown the model wrote', () => {
  const c = actionCard({ answered: true, message: 'The tab is **"Google Search"** at `https://google.com` and [docs](https://x.y).' });
  assert.equal(c.text, 'The tab is "Google Search" at https://google.com and docs.');
});
test('a long answer stays up long enough to read, and the card keeps the whole answer', async () => {
  assert.equal(holdFor({ type: 'answer', text: 'Short.' }), 7000);
  assert.ok(holdFor({ type: 'answer', text: 'x'.repeat(600) }) >= 30000);
  const { KEEP_PAUSED } = await import('../voice/wakeDaemon.js');
  for (const g of ['pause', 'paata aapu', 'play alfaaz', 'next song', 'gaana band karo']) assert.match(g, KEEP_PAUSED);
  for (const g of ['volume up', 'what is the time', 'open notepad', 'weather in Hyderabad']) assert.doesNotMatch(g, KEEP_PAUSED);
  const long = 'One. Two. Three. Four has more words. Five ends it.';
  assert.equal(voiceReply({ ok: true, succeeded: true, report: { summary: long } }).card.text, long);
});
test('over music, a clip only wakes Sammy when Whisper hears the name', async () => {
  const { NAME_IN_CLIP } = await import('../voice/wakeDaemon.js');
  for (const s of ['Hey Sammy.', 'Hey, Sammy, pause the song.', 'hey sami']) assert.match(s, NAME_IN_CLIP);
  for (const s of ['Hey, pause this.', 'Hey Siri', 'hey there']) assert.doesNotMatch(s, NAME_IN_CLIP);
});