// agent/v3/learn/corpus.js — TRAINING DATA for Sammy's intent model, collected from everywhere Sammy has it:
//   1. a generated base corpus (templates × slot values × typo/Hinglish variants) — broad coverage on day one;
//   2. the e2e audit cases (each case's checker says whether it is a question or a task);
//   3. Sammy's own mission history (memory/v3_missions.*.json): what was asked, which tools actually succeeded;
//   4. examples learned live after every finished mission (data/training/learned.jsonl, see intentModel.learn()).
// Labels: kind 'answer' (words only, nothing opened) or 'act'; tools = the tools a successful run used (for kNN tool hints).
// The template words are training data, not a list of supported requests: the model generalises from their shape.
import fs from 'node:fs';
import path from 'node:path';
// Same list as answerIntent.ANSWER_TOOLS (not imported: answerIntent imports this layer, and a cycle would break start-up).
const ANSWER_TOOLS = ['finish', 'wait', 'plan', 'live_data', 'research_topic', 'memory_recall'];

const ROOT = process.cwd();
const DATA_DIR = process.env.SAMMY_DATA_DIR || path.join(ROOT, 'data');
export const LEARNED_FILE = path.join(DATA_DIR, 'training', 'learned.jsonl');

// Deterministic PRNG so the corpus (and the model) is identical on every start.
function rng(seed = 1234567) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }

const SLOTS = {
  place: ['delhi', 'mumbai', 'hyderabad', 'bangalore', 'pune', 'chennai', 'kolkata', 'goa', 'london', 'new york', 'dubai', 'tokyo', 'paris', 'jaipur', 'vizag', 'my city'],
  person: ['elon musk', 'virat kohli', 'sundar pichai', 'the prime minister of india', 'shah rukh khan', 'taylor swift', 'albert einstein', 'apj abdul kalam', 'the president of usa', 'ms dhoni', 'the ceo of google'],
  thing: ['photosynthesis', 'black holes', 'inflation', 'machine learning', 'blockchain', 'the stock market', 'gst', 'a mutual fund', 'quantum computing', 'the french revolution', 'dna', 'climate change', 'an sip', 'cloud computing', 'the internet', 'chatgpt'],
  word: ['serendipity', 'ephemeral', 'ubiquitous', 'nostalgia', 'jugaad', 'resilience', 'empathy', 'paradigm'],
  asset: ['bitcoin', 'gold', 'petrol', 'the dollar', 'tesla stock', 'reliance share', 'silver', 'ethereum', 'onion', 'iphone 16'],
  event: ['the india match', 'ipl final', 'the world cup', 'the election results', 'diwali', 'the budget'],
  app: ['notepad', 'calculator', 'chrome', 'spotify', 'paint', 'file explorer', 'settings', 'word', 'excel', 'vs code', 'whatsapp', 'task manager', 'camera', 'powerpoint'],
  site: ['youtube', 'amazon', 'flipkart', 'instagram', 'gmail', 'netflix', 'linkedin', 'github', 'google maps', 'wikipedia', 'swiggy', 'zomato', 'irctc', 'makemytrip'],
  media: ['arijit singh songs', 'lofi music', 'the new marvel trailer', 'a cooking video', 'kesariya', 'some relaxing music', 'shorts', 'reels', 'a podcast'],
  file: ['my resume', 'the budget sheet', 'my notes', 'that pdf', 'the invoice', 'my photos', 'the project report', 'yesterday\'s download'],
  n: ['12', '250', '17', '3400', '99', '1500', '45', '8', '2450', '75000'],
};

const ANSWER_T = [
  'what is the weather in {place}', 'weather {place}', 'will it rain in {place} tomorrow', 'is it hot in {place} today', 'temperature in {place} right now',
  'who is {person}', 'who was {person}', 'tell me about {person}', 'how old is {person}', 'where was {person} born',
  'what is {thing}', 'explain {thing}', 'explain {thing} in simple words', 'how does {thing} work', 'why is {thing} important', 'can you explain {thing} to me',
  'meaning of {word}', 'what does {word} mean', 'define {word}', 'synonym of {word}', 'spell {word}',
  'price of {asset}', '{asset} price today', 'what is the price of {asset}', 'how much is {asset} now', 'is {asset} going up',
  'what is {n} times {n}', '{n} plus {n}', 'what is {n} percent of {n}', 'calculate {n} divided by {n}', 'square root of {n}', '{n} * {n}',
  'convert {n} dollars to rupees', 'how much is {n} euro in inr', '{n} km in miles', 'convert {n} celsius to fahrenheit',
  'what time is it', 'what is the date today', 'what day is it', 'time in {place}', 'what day of the week is christmas',
  'when is {event}', 'who won {event}', 'score of {event}', 'latest news', 'any news about {thing}', 'what is happening in {place}',
  'capital of {place}', 'population of {place}', 'how far is {place} from {place}', 'best time to visit {place}', 'distance between {place} and {place}',
  'how to make tea', 'how do i cook rice', 'how to lose weight', 'how many calories in a banana', 'how to improve my english', 'tips for an interview',
  'which is better iphone or samsung', 'difference between {thing} and {thing}', 'is it safe to eat eggs daily', 'why is the sky blue',
  'do you know {person}', 'any idea about {thing}', 'i want to know about {thing}', 'i wonder why {thing} matters', 'quick question what is {thing}',
  'aaj {place} ka weather kya hai', '{place} me barish hogi kya', '{person} kaun hai', '{thing} kya hai batao', '{asset} ka rate kitna hai',
  '{n} aur {n} ka sum kitna hai', 'time kya hua', 'aaj date kya hai', '{event} kab hai', '{thing} ke baare me batao', 'mujhe {thing} samjhao',
  'yaar {thing} kya hota hai', 'bhai {asset} ka price batao', '{place} kitna door hai', '{word} ka matlab kya hai',
  'is {place} safe for tourists', 'how many people live in {place}', 'what should i eat for dinner', 'suggest a good book', 'give me a fun fact',
  'what is the gst on {n} rupees', 'emi for {n} lakh loan', 'is today a holiday', 'what are the symptoms of dengue', 'how long to boil an egg',
];

const ACT_T = [
  'open {app}', '{app} kholo', 'launch {app}', 'start {app}', 'can you open {app} for me', 'please open {app}', 'pls open {app}', 'open {app} and type hello',
  'close {app}', 'switch to {app}', 'minimise {app}', 'open {site}', 'go to {site}', 'visit {site}', '{site} kholo', 'take me to {site}',
  'play {media}', 'play {media} on youtube', '{media} chalao', 'put on {media}', 'i want to watch {media}', 'show me {media}', 'next reel', 'pause the video', 'skip this song', 'like this reel',
  'search {thing} on {site}', 'search for {asset} on {site}', 'find {asset} on {site}', 'google {thing}', 'look for {asset} on {site} under {n}', 'check {site} for {asset}',
  'show me flights from {place} to {place}', 'book a cab to {place}', 'order food from {site}', 'add {asset} to cart', 'book train tickets to {place}',
  'write a letter in notepad', 'type {thing} in notepad', 'jot down {thing} in notepad', 'make a txt file about {thing}', 'create a document about {thing}', 'save this as a pdf',
  'write an email to my boss', 'send a whatsapp message to mom', 'message rahul on whatsapp', 'reply to that email', 'draft a mail about leave',
  'remind me to call mom at {n}', 'set an alarm for {n}', 'set a timer for {n} minutes', 'schedule a meeting tomorrow', 'remind me tomorrow about {thing}',
  'find {file}', 'where is {file}', 'open {file}', 'delete {file}', 'move {file} to desktop', 'rename {file}', 'organise my downloads', 'clean up my desktop',
  'turn on bluetooth', 'turn off wifi', 'increase the volume', 'mute the sound', 'set brightness to {n}', 'lock my pc', 'take a screenshot', 'open bluetooth settings',
  'i want to change my bluetooth settings', 'connect my earphones', 'is my battery low', 'how much storage is left on my pc', 'what apps are running',
  'click the first result', 'scroll down', 'go back', 'fill this form', 'log in to {site}', 'subscribe to this channel', 'download this file',
  'research {thing} and make a report', 'compare {asset} prices on {site} and {site}', 'summarise this page', 'what is on my screen', 'read this page to me',
  'remember that my favourite colour is blue', 'forget my address', 'build a todo app', 'make a website for my shop', 'run my morning routine',
  '{app} me {thing} likh do', 'ek letter likh ke save kar do', 'mere liye {site} pe {asset} dhundo', 'gaana chalao', 'volume badhao', '{file} kahan hai',
];

function fill(t, r) { return t.replace(/\{(\w+)\}/g, (_, k) => { const a = SLOTS[k]; return a[Math.floor(r() * a.length)]; }); }

function typo(s, r) {
  const w = s.split(' ');
  const i = Math.floor(r() * w.length), x = w[i];
  if (x.length < 4) return s;
  const j = 1 + Math.floor(r() * (x.length - 2));
  const kind = r();
  w[i] = kind < 0.4 ? x.slice(0, j) + x.slice(j + 1)                       // dropped letter
    : kind < 0.8 ? x.slice(0, j - 1) + x[j] + x[j - 1] + x.slice(j + 1)     // swapped letters
      : x.slice(0, j) + x[j] + x.slice(j);                                   // doubled letter
  return w.join(' ');
}

const LEADS = ['', '', '', 'hey sammy ', 'sammy ', 'bro ', 'yo ', 'ok sammy ', 'bhai ', 'quickly '];
const TAILS = ['', '', '', '?', ' please', ' pls', ' bro', ' yaar', ' na'];

/** The generated base corpus: [{text, kind}]. Deterministic. */
export function baseCorpus({ perTemplate = 9, seed = 7 } = {}) {
  const r = rng(seed); const out = [];
  for (const [kind, list] of [['answer', ANSWER_T], ['act', ACT_T]]) {
    for (const t of list) {
      for (let i = 0; i < perTemplate; i++) {
        let s = LEADS[Math.floor(r() * LEADS.length)] + fill(t, r);
        let tail = TAILS[Math.floor(r() * TAILS.length)];
        if (kind === 'act' && tail === '?') tail = '';
        s += tail;
        if (r() < 0.3) s = typo(s, r);
        out.push({ text: s, kind, src: 'base', tpl: t });
      }
    }
  }
  return out;
}

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

/** The user's own words from a stored mission goal (which may carry a rewrite and a memory brief). */
export function userWords(goal) {
  const g = String(goal || '');
  const m = g.match(/\[the user's exact words: ([^\]\n]+)\]/);
  return (m ? m[1] : g.split('\n')[0]).trim();
}

const answerToolSet = new Set(ANSWER_TOOLS);
/** One labelled example from a finished mission, or null when it teaches nothing (failed, or no tool really worked). */
export function exampleFromMission(m) {
  if (!m) return null;
  const ok = m.report?.succeeded ?? m.succeeded;
  const text = userWords(m.goal);
  if (!ok || !text || text.length > 200) return null;
  const tools = [...new Set((m.steps || []).filter((s) => s.status === 'ok' && s.tool).map((s) => s.tool))];
  const work = tools.filter((t) => !['finish', 'wait', 'plan'].includes(t));
  if (!work.length && !m.answerOnly) return null;
  // A run that succeeded using only answer tools was a question, whatever route it took: that is the most useful label.
  const kind = work.every((t) => answerToolSet.has(t)) ? 'answer' : 'act';
  return { text, kind, tools: work, src: 'history' };
}

export function historyCorpus(dirs = [path.join(ROOT, 'memory')]) {
  const out = [];
  for (const d of dirs) {
    let files = []; try { files = fs.readdirSync(d).filter((f) => /^v3_missions\..*\.json$/.test(f)); } catch { continue; }
    for (const f of files) {
      const j = readJson(path.join(d, f)); if (!j) continue;
      for (const m of (Array.isArray(j) ? j : Object.values(j))) { const e = exampleFromMission(m); if (e) out.push(e); }
    }
  }
  return out;
}

const QUESTION_CHECKERS = /^(info_answer|answer|spoken_answer)$/;
export function auditCorpus(dir = path.join(ROOT, 'e2e')) {
  const out = [];
  let files = []; try { files = fs.readdirSync(dir).filter((f) => /^cases.*\.json$/.test(f)); } catch { return out; }
  for (const f of files) {
    const j = readJson(path.join(dir, f)); const list = Array.isArray(j) ? j : j?.cases || [];
    for (const c of list) {
      const text = String(c.phrase || c.goal || c.prompt || c.say || '').replace(/\{\w+\}/g, 'x').trim();
      const ck = String(c.checker || c.check || c.type || '');
      if (text && ck) out.push({ text, kind: QUESTION_CHECKERS.test(ck) ? 'answer' : 'act', src: 'audit' });
    }
  }
  return out;
}

export function learnedCorpus(file = LEARNED_FILE) {
  try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; }
}

export function appendLearned(ex, file = LEARNED_FILE) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.appendFileSync(file, JSON.stringify(ex) + '\n'); return true; } catch { return false; }
}

/** Everything, with real experience listed after the generated base (later = weighted more, see intentModel). */
export function fullCorpus() {
  return [...baseCorpus(), ...auditCorpus(), ...historyCorpus(), ...learnedCorpus()];
}
