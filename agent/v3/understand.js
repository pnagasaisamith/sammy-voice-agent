// agent/v3/understand.js — LANE U: turn however the user phrased it into a clear request, without losing their words.
//
//   understand(goal, { context }) -> { normalized, intent, slots, confidence, notes, original, via }
//
// Layers, cheapest first:
//   1. RULES (no network, ~0 ms): Hinglish/Telugu-English phrases, typo repair against a small command vocabulary, word-order
//      changes ("on youtube X play"), indirect asks ("I'm bored, put some music"), and follow-ups ("do the same on spotify").
//   2. ONE small free model call, only when the rules could not resolve a request that LOOKS like it needs help (typos,
//      Hinglish, odd order). Strict token budget + timeout. Its output is validated: it may not add numbers or names the user
//      did not say. Any doubt -> the original text comes back unchanged.
//
// Contract for callers (see docs/REALITY_AUDIT.md "Lane U" for the exact mission.js hook):
//   - `normalized` is a SUGGESTION. Keep `original` in the user-visible transcript and memory; give the planner BOTH,
//     e.g. `${normalized}\n[user's exact words: ${original}]`, so a wrong rewrite can never hide what was actually said.
//   - When `normalized === original` (or confidence < 0.5) nothing was changed: use the goal as-is.
//   - It never invents details: payload words (song names, queries, names, numbers, quoted text) are copied verbatim.
//
// Vocabulary below is a SKELETON of command words, not a list of demo sentences. Payload (what to play/search) is never "corrected".

export const VERSION = 1;

// ── vocabulary ───────────────────────────────────────────────────────────────────────────────────────────────────────────
const SITES = {
  youtube: 'youtube', ytube: 'youtube', yt: 'youtube', spotify: 'spotify', gaana: null, instagram: 'instagram', insta: 'instagram', ig: 'instagram',
  google: 'google', gmail: 'gmail', whatsapp: 'whatsapp', wikipedia: 'wikipedia', wiki: 'wikipedia', netflix: 'netflix', amazon: 'amazon',
  flipkart: 'flipkart', twitter: 'twitter', reddit: 'reddit', github: 'github', linkedin: 'linkedin', facebook: 'facebook', maps: 'maps',
  chatgpt: 'chatgpt', notepad: 'notepad', wordpad: 'wordpad', jiosaavn: 'jiosaavn', saavn: 'jiosaavn', hotstar: 'hotstar', telegram: 'telegram',
};
// Terse "<app/site> <words>" with no verb ("notepad buy milk", "youtube lofi beats", "buy milk in notepad"): what the bare words mean
// for that app or site. Data, not sentences: a text app takes the words as text to type, a player plays them, a catalogue searches them.
const TERSE_DEFAULT = {
  notepad: 'type', wordpad: 'type',
  youtube: 'play', spotify: 'play', jiosaavn: 'play',
  google: 'search', wikipedia: 'search', amazon: 'search', flipkart: 'search', reddit: 'search', github: 'search',
};
// After a terse site name these words are about the site itself ("youtube is down", "amazon login"), not something to play/search.
const ABOUT_THE_SITE = /^(?:is|are|was|isn'?t|not|down|working|account|login|log|sign|settings|history|password|app|website|site|page|home|homepage|subscription|premium|studio|music|shorts|prime|calendar|docs|drive|sheets|slides|photos|translate|meet|keep|classroom|news|mail|pay|lens)\b/i;   // the site's own products ("google calendar", "youtube studio")

// Recall vs reminder. A request that ASKS for something the user told Sammy before ("could you kindly remind me what my blood group is",
// "do you remember my wifi password", "tell me where I parked") is a memory question, not a new reminder. Cues are data; the
// rule needs a recall cue AND a personal reference, and steps aside for anything that names a future time or a task to be reminded of.
const RECALL_CUE = /\b(?:remind me (?:of|what|where|which|who|when|how)|tell me (?:what|where|which|who|when|how|my)|do you (?:remember|know|recall)|can you recall|recall|what did i (?:tell|say to) you(?: about)?|did i (?:tell|mention to) you)\b/i;
const PERSONAL_REF = /\b(?:my|mine|i (?:told|said|mentioned|parked|kept|put|left|saved))\b/i;
const FUTURE_REMINDER = /\bremind me (?:to|that|at|in|on|tomorrow|tonight|every|before|after)\b|\b(?:tomorrow|tonight|every (?:day|week|morning|evening|night)|in \d+ ?(?:min|minutes?|hours?|hrs?|days?)|at \d{1,2}(?::\d{2})?|\d{1,2}(?::\d{2})? ?(?:am|pm)|baje|kal)\b/i;
// Personal DATA that has its own tools (brief, screen time, files, schedule): not a remembered fact, so not this rule.
const NOT_A_FACT = /\b(?:brief|briefing|my day|screen ?time|schedule|calendar|files?|folders?|downloads?|documents?|pdfs?|reminders?|alarms?|tasks?|battery|volume|weather)\b/i;

// Word salad: a short request whose action word is not first ("brief daily my give", "weather today the show"). Reordered to
// verb, object pronoun, determiner, modifiers, the rest, time words. Only when every word is a plain content/command word: any
// auxiliary or connective ("must", "is", "and", "to") means it is real English and is left alone.
// Only words that are almost always verbs ("brief", "call", "list", "set" are nouns too often to lead a reordered request).
const SALAD_VERBS = new Set(['give', 'show', 'tell', 'open', 'play', 'search', 'find', 'read', 'check', 'stop', 'send', 'make', 'create', 'take', 'close', 'get', 'run', 'pause', 'mute', 'summarize', 'summarise', 'explain', 'write', 'type']);
const SALAD_OBJ = new Set(['me', 'us']);
const SALAD_DET = new Set(['my', 'the', 'a', 'an', 'your', 'this', 'that', 'our', 'some', 'today\'s', 'todays']);
const SALAD_MOD = new Set(['daily', 'morning', 'evening', 'weekly', 'monthly', 'latest', 'new', 'old', 'last', 'next', 'first', 'top', 'quick', 'full', 'short', 'long', 'local', 'current', 'recent', 'favourite', 'favorite', 'unread', 'big', 'small']);
const SALAD_TIME = new Set(['today', 'tomorrow', 'tonight', 'now', 'later', 'yesterday']);
const SALAD_BLOCK = /\b(?:is|are|was|were|be|been|am|must|will|shall|can|could|should|would|may|might|do|does|did|have|has|had|to|not|of|and|or|but|if|which|who|what|why|how|when|where|i|you|he|she|it|they|we|in|on|at|for|with|from|by|about|than|then)\b/i;
// word -> canonical command word (typo repair targets these AND the site names above)
const WORDS = {
  play: 'play', pause: 'pause', resume: 'resume', stop: 'stop', mute: 'mute', unmute: 'unmute', open: 'open', launch: 'open', search: 'search',
  find: 'find', remind: 'remind', reminder: 'reminder', remember: 'remember', next: 'next', previous: 'previous', skip: 'skip', like: 'like',
  volume: 'volume', brightness: 'brightness', music: 'music', song: 'song', video: 'video', reel: 'reel', open_: 'open', compare: 'compare',
  explain: 'explain', screen: 'screen', summarize: 'summarize', organise: 'organise', organize: 'organise', files: 'files', file: 'file',
  folder: 'folder', document: 'document', draft: 'draft', email: 'email', message: 'message', type: 'type', write: 'write', brief: 'brief',
  forward: 'forward', rewind: 'rewind', louder: 'louder', quieter: 'quieter', lower: 'lower', increase: 'increase', decrease: 'decrease',
  pausing: 'pause', skipping: 'skip', opening: 'open', searching: 'search', muting: 'mute', jump: 'skip', aage: 'forward', peeche: 'rewind', ahead_: 'forward',
  tomorrow: 'tomorrow', tonight: 'tonight', today: 'today', minutes: 'minutes', seconds: 'seconds', hours: 'hours', recall: 'recall',
};
const TYPO_TARGETS = [...new Set([...Object.keys(WORDS), ...Object.keys(SITES).filter((k) => SITES[k])].filter((w) => w.length >= 4 && !w.endsWith('_')))];
// never "repair" real words that happen to sit one edit away from a command word
const PROTECT = new Set(['plan', 'plat', 'plot', 'player', 'plays', 'played', 'playing', 'opens', 'opened', 'spot', 'stops', 'stoop', 'liked', 'likes', 'likely',
  'files', 'filed', 'fine', 'find', 'mind', 'kind', 'lint', 'text', 'next', 'note', 'notes', 'nest', 'nets', 'news', 'name', 'mail', 'meta', 'meter', 'mouse', 'music', 'muse',
  'search', 'beach', 'reels', 'reeled', 'seek', 'week', 'weeks', 'song', 'songs', 'sing', 'long', 'type', 'types', 'typed', 'wire', 'write', 'wrote', 'draft', 'drift', 'brief', 'grief',
  'screen', 'screed', 'green', 'video', 'videos', 'lower', 'lowers', 'power', 'tower', 'level', 'mutex', 'amazon', 'google', 'maps', 'map', 'mean', 'meant']);
const FIXED_BY_RULE = new Set(Object.keys(WORDS).concat(Object.keys(SITES)));

// Hinglish / Telugu-English phrases (applied to the raw text, longest first). Output is plain English command words.
const PHRASES = [
  [/\b(?:don'?t|do not) let me forget(?: to)?\b/gi, 'remind me to'],
  [/\bmake sure (?:i|that i) (?:remember|don'?t forget)(?: to)?\b/gi, 'remind me to'],
  [/\bjust so you know\b[,:]?/gi, 'remember that'],
  [/\bmake a note of (?:this|that|the following)\b[^:]*:\s*/gi, 'remember that '],
  [/\b(?:likho|likh do|likhdo|raayi|rasi)\b/gi, 'write'],
  [/\b(?:chala|chalaa|chalao|chalaao|chalu|chaalu|laga|lagao|lagaao|bajao|bajaao|baja|sunao|sunaao)\s+(?:do|dena|de|dijiye|dijiyea|karo|kar do|kar|ji|na)\b/gi, 'play'],
  [/\b(?:chala|chalaa|chalao|chalaao|bajao|bajaao|lagao|lagaao|sunao|sunaao)\b/gi, 'play'],
  [/\b(?:pettu|pettandi|petti|vinipinchu|vinipinchandi|pedu)\b/gi, 'play'],
  [/\b(?:rok|ruk|ruko|roko|thehro|thahro|aapu|apandi)\s*(?:do|dena|de|karo|kar do|ji)?\b/gi, 'pause'],
  [/\b(?:band|bandh)\s+(?:kar|karo|kardo|kar do|kar de|kardena|kar dena|cheyyi|cheyyandi|chey|chesey)\b/gi, 'stop'],
  [/\b(?:khol|kholo|kholna|kholdo|khol do|kholiye|teru|teruvu|teravandi)\s*(?:do|dena|de|karo|ji|cheyyi|cheyyandi)?\b/gi, 'open'],
  [/\b(?:dhundo|dhundho|dhoondo|dhoondho|dhund do|dhoond do|khojo|vethuku|vetuku|vethukandi)\b/gi, 'search'],
  [/\byaad\s*(?:dila|dilao|dilana|dila do|dilado|dilaana|dilaao)\b/gi, 'remind me'],
  [/\b(?:yaad rakho|yaad rakhna|gurthupettu|gurthu pettuko)\b/gi, 'remember'],
  [/\b(?:like|pasand)\s+(?:karo|kar do|kardo|kar|kar de|cheyyi|cheyyandi|chey)\b/gi, 'like'],
  [/\b(?:dikhao|dikha do|dikhado|dikhaao|chupinchu|chupinchandi|chupinchu)\b/gi, 'show'],
  [/\b(?:bhejo|bhej do|bhejdo|pampu|pampandi)\b/gi, 'send'],
  [/\b(?:agla|agle|agli|next wala|aglaa|tarvata)\b/gi, 'next'],
  [/\b(?:pichla|pichle|pichli|pehle wala|pehla wala|mundu)\b/gi, 'previous'],
  [/\b(?:awaaz|awaz|aawaz|sound level|volume level)\b/gi, 'volume'],
  [/\b(?:gaana|gana|gaane|gaano|gaanon|paata|paatalu|pata|patalu|sangeet|sangeeth)\b/gi, 'song'],
  [/\b(?:kam|taggu|taggindi)\s*(?:karo|kar do|kardo|kar|cheyyi|karna)?\b/gi, 'lower'],
  [/\b(?:badha|badhao|badhaao|badha do|zyada|ekkuva)\s*(?:karo|kar do|kardo|kar|cheyyi|do)?\b/gi, 'increase'],
  [/\b(?:chup|chup kar|chup karo)\b/gi, 'mute'],
  [/\b(?:video|vid)\s+(?:ko)\s+(?:pause|rok)/gi, 'pause'],
];
const FLUFF = [
  /[,.]?\s*\b(?:yes|yeah|yep|yup)\b[,]?\s*(?:that|do it|go ahead)(?: please)?\b[,.]?/gi,
  /[,.]?\s*\b(?:same )?as (?:you did )?(?:before|earlier|last time|previously)\b[,.]?/gi,
  /\b(?:good (?:morning|evening|afternoon)|sorry to (?:bother|trouble) you(?: but)?|excuse me|hello|hey there)\b[,.]?/gi,
  /\b(?:hey|hi|ok|okay|so|well|um|uh)\s+sammy\b[,.]?/gi,
  /\b(?:could|would|can|will) you (?:please |kindly )*(?:mind |possibly )?(?:take a (?:moment|second|minute) to |help me (?:to )?|go ahead and )?/gi,
  /\b(?:i (?:would|d) like (?:you )?to|i want you to|i need you to|i'd like you to)\b/gi,
  /\b(?:please|kindly|pls|plz)\b[,]?/gi,
  /[,.]?\s*\b(?:thanks|thank you|thankyou|thx)(?: (?:so|very) much| a lot)?\b[.!]?\s*$/gi,
  /\b(?:for me|if you can|if possible|right now|real quick|quickly)\b/gi,
];
const STOP = new Set(['aur', 'phir', 'fir', 'tho', 'the', 'a', 'an', 'on', 'in', 'at', 'to', 'for', 'me', 'my', 'please', 'pls', 'plz', 'kindly', 'can', 'you', 'could', 'would', 'will', 'i', 'want', 'need', 'wanna',
  'like_', 'ka', 'ko', 'ki', 'ke', 'hai', 'hain', 'ho', 'se', 'mein', 'me_', 'pe', 'par', 'do', 'karo', 'kar', 'de', 'dena', 'yaar', 'bhai', 'bro', 'sammy', 'hey', 'hi', 'ok', 'okay', 'now',
  'lo', 'ni', 'ki_', 'cheyyi', 'chey', 'cheyyandi', 'kavali', 'thanks', 'thank', 'and', 'then', 'just', 'it', 'this', 'that', 'is', 'am', 'im', "i'm", 'some', 'something', 'bit', 'little',
  'web', 'internet', 'online', 'net', 'baare', 'kya', 'batao', 'about', 'by', 'ahead', 'ke', 'ka_', 'mere', 'mera_', 'jo', 'wala', 'wali', 'whatever', 'is', 'playing',
  'with', 'of', 'up', 'so', 'once', 'quickly', 'right', 'ek', 'zara', 'thoda', 'ji', 'na', 'tu', 'aap', 'hamen', 'mujhe', 'mera', 'meri', 'naku', 'nenu', 'ela', 'undi']);
const NOUNS = new Set(['reel', 'video', 'song', 'music', 'clip', 'short', 'it', 'this', 'that', 'one', 'the', 'a', 'on', 'screen', 'sound', 'audio', 'playback']);

const CONTROL = { pause: 'pause', resume: 'resume', mute: 'mute', unmute: 'unmute', next: 'next', previous: 'previous', like: 'like', stop: 'stop', skip: 'skip', forward: 'forward', rewind: 'rewind' };

// ── tiny edit distance (Damerau, optimal string alignment) ───────────────────────────────────────────────────────────────
export function editDistance(a, b) {
  if (a === b) return 0;
  const al = a.length, bl = b.length;
  if (!al || !bl) return Math.max(al, bl);
  const d = Array.from({ length: al + 1 }, (_, i) => { const r = new Array(bl + 1).fill(0); r[0] = i; return r; });
  for (let j = 0; j <= bl; j++) d[0][j] = j;
  for (let i = 1; i <= al; i++) for (let j = 1; j <= bl; j++) {
    const c = a[i - 1] === b[j - 1] ? 0 : 1;
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + c);
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[al][bl];
}
const isTransposition = (a, b) => a.length === b.length && editDistance(a, b) === 1 && [...a].filter((c, i) => c !== b[i]).length === 2;

/** Repair one token against the command/site vocabulary. Returns the canonical word or null. Conservative on purpose. */
export function repairToken(tok) {
  const t = tok.toLowerCase();
  if (t.length < 4 || PROTECT.has(t) || FIXED_BY_RULE.has(t) || /\d/.test(t)) return null;
  let best = null, bestD = 99;
  for (const w of TYPO_TARGETS) {
    if (Math.abs(w.length - t.length) > 2) continue;
    if (t.length > w.length && t.startsWith(w)) continue;   // inflection (documents, playlist...), not a typo
    const d = editDistance(t, w);
    const limit = t.length === 4 ? (isTransposition(t, w) || (w.length === 5 && w[0] === t[0] && d === 1) ? 1 : 0) : t.length >= 8 ? 2 : 1;
    const canon = (x) => WORDS[x] || SITES[x] || x;
    if (d <= limit && d < bestD) { best = w; bestD = d; } else if (d === bestD && d <= limit && best && canon(best) !== canon(w)) best = null;   // ambiguous -> leave alone
  }
  return best;
}

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const siteOf = (w) => (SITES[w] ? SITES[w] : null);

/** Pure, synchronous rules pass. Exported for tests and for the bench pre-step. */
export function rulesPass(goal, context = {}) {
  const original = clean(goal);
  const notes = [];
  let text = original;
  let hinglish = 0, typos = 0;

  // protect quoted spans: swap for placeholders so nothing inside them is touched
  const quotes = [];
  text = text.replace(/(["“”'‘’])([^"“”'‘’]{1,200})\1/g, (_m, _q, inner) => { quotes.push(inner); return ` __Q${quotes.length - 1}__ `; });

  for (const [rx, to] of PHRASES) text = text.replace(rx, () => { hinglish++; return ` ${to} `; });
  // politeness / lead-in fluff is dropped (the user's exact words still travel in plannerGoal)
  for (const rx of FLUFF) text = text.replace(rx, ' ');
  text = clean(text);

  // tokenise, keep case for payload
  const raw = text.split(/\s+/).filter(Boolean).map((tok) => {
    const m = tok.match(/^([("'\[]*)(.*?)([.,!?;:)"'\]]*)$/);
    return { w: m ? m[2] : tok, lc: (m ? m[2] : tok).toLowerCase(), post: m ? m[3] : '' };
  }).filter((t) => t.w);

  const toks = raw.map((t, i) => {
    if (/^__q\d+__$/i.test(t.w)) return { ...t, kind: 'quote' };
    if (WORDS[t.lc] || siteOf(t.lc)) return { ...t, canon: WORDS[t.lc] || siteOf(t.lc), kind: siteOf(t.lc) ? 'site' : 'word' };
    const fix = repairToken(t.lc);
    if (fix) { typos++; notes.push(`typo ${t.lc}->${fix}`); return { ...t, canon: WORDS[fix] || siteOf(fix) || fix, kind: siteOf(fix) ? 'site' : 'word' }; }
    // a Capitalised stop-word mid-sentence is part of a title/name ("Tum Hi Ho"), not filler
    return { ...t, kind: STOP.has(t.lc) && !(i > 0 && /^[A-Z]/.test(t.w) && !['sammy', 'please', 'kindly', 'thanks', 'thank', 'hey', 'pls', 'bro', 'bhai', 'yaar', 'ok', 'okay'].includes(t.lc)) ? 'stop' : 'payload' };
  });
  if (hinglish) notes.push(`hinglish phrases:${hinglish}`);

  // phrase-mapped output words ("play", "open", "pause"...) arrive as plain tokens already handled by WORDS
  const words = toks.filter((t) => t.kind === 'word').map((t) => t.canon);
  const sites = toks.filter((t) => t.kind === 'site').map((t) => t.canon);
  const payload = () => toks.filter((t) => t.kind === 'payload' || t.kind === 'quote' || (t.kind === 'word' && !t.used)).filter((t) => t.kind !== 'word' || !t.used);
  const restore = (s) => s.replace(/__Q(\d+)__/gi, (_m, i) => quotes[Number(i)] ?? '');
  const has = (w) => words.includes(w);
  const verb = ['play', 'pause', 'resume', 'mute', 'unmute', 'stop', 'open', 'search', 'remind', 'remember', 'like', 'next', 'previous', 'skip', 'forward', 'rewind'].find(has) || null;
  const changed = hinglish > 0 || typos > 0;
  // A long sentence has too much room for filler to be mistaken for the thing to play/search: only a clear Capitalised run,
  // a quoted span, or a short query is trusted as payload; otherwise the request is left to the planner/model unchanged.
  const longSentence = toks.length > 9;
  const caps = (() => { let best = [], cur = []; toks.forEach((t, i) => { if (t.kind === 'payload' && /^[A-Z0-9]/.test(t.w) && (i > 0 || toks.length === 1)) cur.push(t); else { if (cur.length > best.length) best = cur; cur = []; } }); return cur.length > best.length ? cur : best; })();

  const out = (intent, normalized, slots, confidence, extra = {}) => ({ original, normalized: clean(restore(normalized)), intent, slots, confidence, notes, hinglish, typos, changed, ...extra });
  const text2 = (parts) => parts.filter(Boolean).join(' ');
  // payload = the longest run of payload/quote tokens; stop words INSIDE the run stay ("finish the report"), at its edges they go
  const runs = (skip = []) => {
    const out = []; let cur = [];
    const LEAD = new Set(['web', 'internet', 'online', 'net', 'for', 'about', 'me', 'my', 'to', 'on', 'in', 'at', 'it', 'this', 'that', 'some', 'something', 'with', 'of']);
    const flush = () => {
      let cut = -1; cur.forEach((t, i) => { if (i === cut + 1 && t.kind === 'stop' && LEAD.has(t.lc)) cut = i; });
      let lead = cur.slice(cut + 1).findIndex((t) => t.kind !== 'stop'); lead = lead < 0 ? cur.length - cut - 1 : lead;
      const keepArticle = lead >= 1 && ['the', 'a', 'an'].includes(cur[cut + lead]?.lc) && cur[cut + lead]?.kind === 'stop';   // never when the article is the last stop before payload? it is, by construction
      cur = cur.slice(cut + 1); while (cur.length && cur[0].kind === 'stop' && !(keepArticle && cur.length > 1 && cur[1].kind !== 'stop' && ['the', 'a', 'an'].includes(cur[0].lc))) cur.shift(); while (cur.length && cur.at(-1).kind === 'stop') cur.pop(); if (cur.length) out.push(cur); cur = []; };
    for (const t of toks) { if ((t.kind === 'payload' && !skip.includes(t.lc)) || t.kind === 'quote' || t.kind === 'stop') cur.push(t); else flush(); }
    flush(); return out;
  };
  const query = (skip = []) => {
    const parts = longSentence ? [...toks.filter((t) => t.kind === 'quote'), ...caps]
      : runs(skip).sort((a, b) => b.filter((t) => t.kind !== 'stop').length - a.filter((t) => t.kind !== 'stop').length).slice(0, 1).flat();
    return parts.map((t, i) => t.w + (i < parts.length - 1 ? (t.post || '').replace(/[)"'\]]/g, '') : '')).join(' ').trim().replace(/__Q(\d+)__/gi, (_m, i) => quotes[Number(i)] ?? '');
  };
  // another action word means this is a compound request ("open notepad and type X"): leave it whole for the planner
  const ACTION = new Set(['type', 'write', 'draft', 'email', 'message', 'compare', 'explain', 'organise', 'summarize', 'volume', 'brightness', 'remind', 'remember', 'brief', 'files', 'file', 'folder', 'document', 'screen']);
  const multi = words.some((w) => w !== verb && ACTION.has(w)) || /\b(?:computer|pc|laptop|desktop|downloads|my drive)\b/i.test(original);

  // ── follow-up: "do the same on spotify", "ussi ko youtube pe" ──
  const prev = clean(context.previousGoal || context.lastGoal || context.previous?.goal || (Array.isArray(context.history) ? context.history.at(-1)?.goal : '') || '');
  const followRx = /\b(?:same|again|that too|ditto|usi|ussi|wahi|wohi|aise hi|adhe|ade)\b/i;
  if (prev && followRx.test(original) && sites.length >= 1 && !verb && toks.filter((t) => t.kind === 'payload').length <= 3) {
    const site = sites.at(-1);
    const prevSite = Object.keys(SITES).find((k) => SITES[k] && new RegExp(`\\b${k}\\b`, 'i').test(prev));
    const next = prevSite ? prev.replace(new RegExp(`\\b${prevSite}\\b`, 'i'), site) : `${prev} on ${site}`;
    notes.push('follow-up: previous goal re-aimed');
    const again = prev.length < 300 ? rulesPass(next, {}) : null;
    if (again && !again.unresolved) return out('follow_up', again.normalized, { ...again.slots, site, previous: prev, resolvedIntent: again.intent }, 0.8);
    return out('follow_up', next, { site, previous: prev }, 0.8);
  }

  // ── a polite or indirect RECALL ("could you kindly remind me what my blood group is") is a memory question, not a new reminder ──
  { const plain = clean(restore(text));
    if (RECALL_CUE.test(plain) && PERSONAL_REF.test(plain) && !FUTURE_REMINDER.test(plain) && !NOT_A_FACT.test(plain)) {
      const clause = plain.replace(/^.*?\b(?:remind me(?: of)?|tell me|do you (?:remember|know|recall)|can you recall|recall|what did i (?:tell|say to) you(?: about)?|did i (?:tell|mention to) you(?: about)?)\s*/i, '').replace(/[?.!\s]+$/, '').trim();
      if (clause && clause.split(/\s+/).length <= 14) {
        notes.push('indirect: recall, not a reminder');
        return out('memory_recall', `recall ${clause}`, { question: clause }, 0.75,
          { note: 'this asks for something the user told Sammy before: answer it from memory (memory_recall); do not create a reminder' });
      }
    } }

  // ── indirect asks ──
  if (/\b(?:bored|boring|boredom|sad|tired|relax|chill|mood|vibe|party)\b/i.test(original) && !verb) {
    if (/\b(?:music|song|songs|tunes?|playlist)\b/i.test(original) || toks.some((t) => t.canon === 'song' || t.canon === 'music')) {
      notes.push('indirect: wants music');
      const named = original.match(/\b(?:maybe|perhaps|something like|like|such as)\s+(.+?)(?:\s+(?:on|in)\s+(\w+))?[.!?]?$/i);
      if (named && named[1].split(/\s+/).length <= 6) { const st = (named[2] && siteOf(named[2].toLowerCase())) || sites[0] || null; return out('media_play', `play ${named[1]}${st ? ` on ${st}` : ''}`, { query: named[1], site: st, indirect: true }, 0.7); }
      return out('media_play', `play some music${sites.length ? ` on ${sites[0]}` : ''}`, { query: '', site: sites[0] || null, indirect: true }, 0.7);
    }
  }
  if (/\b(?:put|turn|switch)\s+on\s+(?:some\s+)?(?:music|songs?|tunes?)\b/i.test(original) && !verb) return out('media_play', `play some music${sites.length ? ` on ${sites[0]}` : ''}`, { query: '', site: sites[0] || null, indirect: true }, 0.7);

  // "I feel like listening to X", "in the mood for X": a play request in disguise (payload copied verbatim)
  { const m = (!verb || verb === 'like') && original.match(/\b(?:listen(?:ing)? to|in the mood for|want to hear|wanna hear|feel like (?:hearing|listening to))\s+(.+?)(?:\s+(?:on|in|at)\s+(\w+))?[.!?]?$/i);
    if (m && m[1] && m[1].split(/\s+/).length <= 6) { const site = m[2] && siteOf(m[2].toLowerCase()); notes.push('indirect: listen-to'); return out('media_play', `play ${m[1]}${site ? ` on ${site}` : ''}`, { query: m[1], site: site || null, indirect: true }, 0.7); } }
  // ── volume / brightness: "set X to N percent" in any word order; "too loud" with no number means lower it ──
  { const setting = has('volume') ? 'volume' : has('brightness') ? 'brightness' : /\b(?:too loud|too noisy|so loud)\b/i.test(original) ? 'volume' : /\b(?:too bright|too dim|too dark|eyes hurt)\b/i.test(original) ? 'brightness' : null;
    const n = original.match(/(\d{1,3})\s*(?:%|percent|per cent)?/);
    if (setting && !verb) {
      if (n && Number(n[1]) <= 100) return out('system_control', `set the ${setting} to ${n[1]} percent`, { setting, level: Number(n[1]) }, 0.85);
      const down = /\b(?:too loud|too noisy|so loud|too bright|lower|quieter|decrease|reduce|down|kam|taggu|dim)\b/i.test(original) || has('lower');
      const up = /\b(?:too quiet|too low|too dim|too dark|louder|increase|raise|up|badha|zyada|ekkuva)\b/i.test(original) || has('increase');
      if (down !== up) return out('system_control', `${down ? 'lower' : 'increase'} the ${setting}`, { setting, direction: down ? 'down' : 'up' }, 0.7);
    } }
  // bare site name, or "I need to get on <site>": open it
  if (!verb && sites.length === 1 && !multi && !toks.some((t) => t.kind === 'payload' || t.kind === 'quote')) return out('open_site', `open ${sites[0]}`, { site: sites[0] }, toks.length === 1 ? 0.6 : 0.7);
  if (!verb && sites.length === 1 && /\b(?:get on|go to|take me to|head to|visit|pull up|bring up|navigate to|browse)\b/i.test(original) && !multi) return out('open_site', `open ${sites[0]}`, { site: sites[0] }, 0.7);
  // a break from the sound
  if (!verb && /\b(?:break from the (?:sound|noise|music|audio)|need (?:quiet|silence)|too much noise)\b/i.test(original)) return out('media_control', 'pause', { action: 'pause', indirect: true }, 0.6);
  // "I'd like to know more about X", "look X up": a web search in disguise
  if ((!verb || verb === 'like') && !multi) { const m = original.match(/\b(?:know more about|learn (?:more )?about|read up on|find out (?:more )?about)\s+(.+?)(?:\s*,?\s*(?:look (?:it|that|this) up|search.*))?[.!?]?$/i);
    if (m && m[1].split(/\s+/).length <= 8) { notes.push('indirect: wants info'); return out('search', `search ${m[1]}`, { query: m[1], site: null, indirect: true }, 0.65); } }
  // open notepad and type X (any order / wording)
  if (sites.includes('notepad') && (has('type') || has('write')) && !has('draft') && !has('email') && !has('message')) {
    const lead = original.match(/\b(?:following|this|text|saying|that)[^:]{0,20}:\s*(.+)$/i);
    const q = lead ? lead[1] : query(['application', 'app', 'following', 'text', 'into', 'window']);
    if (q && q.split(/\s+/).length <= 40) return out('type_text', `open notepad and type ${q}`, { app: 'notepad', text: q }, 0.8);
  }
  // ── terse "<app> <words>" / "<words> in <app>" with no verb: the app's default action on those words (TERSE_DEFAULT) ──
  if (!verb && sites.length === 1) {
    const i = toks.findIndex((t) => t.kind === 'site');
    const site = toks[i].canon; const action = TERSE_DEFAULT[site];
    const PREP = new Set(['in', 'on', 'into', 'to', 'at']);
    const first = toks.slice(0, i).every((t) => t.kind === 'stop' && PREP.has(t.lc));
    const last = i === toks.length - 1;
    if (action && (first || last) && toks.length > 1) {
      let rest = first ? toks.slice(i + 1) : toks.slice(0, i);
      if (last && rest.length && PREP.has(rest.at(-1).lc)) rest = rest.slice(0, -1);
      const content = clean(restore(rest.map((t, k) => t.w + (k < rest.length - 1 ? t.post : (t.post || '').replace(/[.,;:!?]+$/, ''))).join(' ')));
      const words = content ? content.split(/\s+/).length : 0;
      if (action === 'type' && words && words <= 60) {
        notes.push(`terse: ${site} + text`);
        return out('type_text', `open ${site} and type ${content}`, { app: site, text: content }, 0.8);
      }
      if ((action === 'play' || action === 'search') && words && words <= 8 && !ABOUT_THE_SITE.test(content) && !rest.some((t) => t.kind === 'site')) {
        notes.push(`terse: ${site} + ${action}`);
        return out(action === 'play' ? 'media_play' : 'search', `${action} ${content} on ${site}`, { query: content, site }, 0.7);
      }
    }
  }
  // ── play ──
  if (verb === 'play' && !multi) {
    const q = query(['music', 'song']);
    const site = sites[0] || null;
    const isNounOnly = !q && !site && toks.every((t) => t.kind !== 'payload');
    if (isNounOnly && (has('song') || has('music'))) return out('media_play', 'play some music', { query: '', site: null }, 0.75);
    if (isNounOnly) return out('media_control', 'play', { action: 'play' }, 0.8);
    if (q || site) return out('media_play', text2(['play', q || (has('song') ? 'some music' : ''), site ? `on ${site}` : '']), { query: q, site }, q ? 0.9 : 0.75);
  }
  // ── media control ──
  const ctl = verb && CONTROL[verb];
  if (ctl && !['play', 'open', 'search', 'remind', 'remember'].includes(verb)) {
    const leftover = toks.filter((t) => t.kind === 'payload').map((t) => t.lc).filter((w) => !NOUNS.has(w));
    const num = original.match(/(\d+(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?|s|m)\b/i);
    const hasNoun = toks.some((t) => ['reel', 'video', 'song', 'music', 'audio', 'sound'].includes(t.lc));
    const lenient = hasNoun && ['pause', 'stop', 'mute', 'unmute', 'resume'].includes(verb) && leftover.length <= 4 && !toks.some((t) => t.kind === 'payload' && /^[A-Z0-9]/.test(t.w) && t.w !== t.w.toLowerCase() && toks.indexOf(t) > 0);
    if (!leftover.length || lenient || (num && ['skip', 'forward', 'rewind'].includes(verb)) || (num && leftover.every((w) => /^[\d.]+$/.test(w) || /^(?:seconds?|secs?|minutes?|mins?|s|m)$/.test(w)))) {
      const noun = toks.some((t) => ['reel', 'video', 'song', 'music'].includes(t.canon)) ? (toks.find((t) => ['reel', 'video', 'song', 'music'].includes(t.canon)).canon) : '';
      let n = verb;
      if (verb === 'stop' && hasNoun) n = `pause the ${toks.find((t) => ['reel', 'video', 'song', 'music', 'audio', 'sound'].includes(t.lc)).lc}`.replace('the reel', 'it');   // stopping media = pausing it
      if (verb === 'like') n = `like this ${noun || 'video'}`;
      else if (verb === 'next') n = `next${noun === 'song' || noun === 'music' ? ' song' : noun ? ` ${noun}` : ''}`;
      else if (verb === 'previous') n = `previous${noun ? ` ${noun}` : ''}`;
      else if (verb === 'pause' && noun && noun !== 'reel') n = `pause the ${noun}`;
      if ((verb === 'skip' || verb === 'forward' || verb === 'rewind') && num) n = `${verb === 'rewind' ? 'back' : 'skip'} ${num[1]} ${/^m/i.test(num[2]) ? 'minutes' : 'seconds'}`;
      else if (verb === 'skip' && !num) n = 'next';
      return out('media_control', n, { action: verb, amount: num ? `${num[1]} ${num[2]}` : null }, 0.85);
    }
  }
  // ── open site ──
  if (verb === 'open' && !multi && sites.length && !toks.some((t) => t.kind === 'payload')) return out('open_site', `open ${sites[0]}`, { site: sites[0] }, 0.9);
  if (verb === 'open' && !multi && sites.length) { const q = query(); if (q.split(/\s+/).length <= 3) return out('open_site', `open ${sites[0]} ${q}`.trim(), { site: sites[0], extra: q }, 0.6); }
  // ── search ──
  if (verb === 'search' && !multi) {
    const about = original.match(/\babout\s+(.+?)[.!?]?$/i);
    const q = about && about[1].split(/\s+/).length <= 8 ? about[1].replace(/\s*,?\s*(?:look (?:it|that) up|search.*)$/i, '') : query();
    if (q) return out('search', text2(['search', q, sites[0] ? `on ${sites[0]}` : '']), { query: q, site: sites[0] || null }, 0.85);
  }
  // ── remind / remember: keep the user's structure, only repaired words ──
  if ((verb === 'remind' || has('reminder')) && !/remind me (?:what|where|who|which|when|how)\b/i.test(original) && /\b(?:to|that|about|in|at|on|tomorrow|tonight|today|every|after|baje|kal|subah|shaam)\b|\d/i.test(original)) return out('remind', rebuild(toks, restore), {}, changed ? 0.7 : 0.6);
  if (verb === 'remember' && !/\b(?:can'?t|cannot|don'?t|couldn'?t|forgot|forget|where)\b[^.]*\bremember\b/i.test(original) && !/\bremember\b[^.]*\bwhere\b/i.test(original)) return out('memory_remember', rebuild(toks, restore), {}, changed ? 0.7 : 0.6);

  // ── word salad: "brief daily my give" → "give my daily brief" (see SALAD_*). The model, when allowed, gets a look as well. ──
  if (!context._salad && !quotes.length) {
    const ws = clean(restore(text)).toLowerCase().replace(/[?.!,]+/g, ' ').split(/\s+/).filter(Boolean);
    const vi = ws.map((w, k) => (SALAD_VERBS.has(w) ? k : -1)).filter((k) => k >= 0);
    if (ws.length >= 2 && ws.length <= 7 && vi.length === 1 && vi[0] > 0 && !/\d/.test(ws.join(' ')) && !SALAD_BLOCK.test(ws.join(' '))) {
      const v = ws[vi[0]]; const others = ws.filter((_w, k) => k !== vi[0]);
      const pick = (set) => others.filter((w) => set.has(w));
      const rest = others.filter((w) => !SALAD_OBJ.has(w) && !SALAD_DET.has(w) && !SALAD_MOD.has(w) && !SALAD_TIME.has(w));
      const reordered = [v, ...pick(SALAD_OBJ), ...pick(SALAD_DET), ...pick(SALAD_MOD), ...rest, ...pick(SALAD_TIME)].join(' ');
      notes.push('word order: reordered');
      const again = rulesPass(reordered, { ...context, _salad: true });
      if (!again.unresolved) return out(again.intent, again.normalized, again.slots, 0.65, { scrambled: true, note: again.note });
      return out('reordered', reordered, {}, 0.65, { scrambled: true });
    }
  }

  // not resolved: report what we know. normalized = lightly repaired text only when something was actually repaired
  const repaired = changed ? rebuild(toks, restore) : original;
  // repaired typos / Hinglish words are deterministic edits to command words only, so a repaired sentence is trusted (0.6)
  return out('unknown', repaired, {}, changed ? 0.6 : 0.3, { unresolved: true });
}

/** Rebuild a sentence from tokens: canonical words/sites where recognised, original words elsewhere (punctuation kept). */
function rebuild(toks, restore) {
  return restore(toks.map((t) => (t.canon && t.kind !== 'stop' ? t.canon : t.w) + (t.post || '')).join(' '));
}

// ── optional model rewrite ───────────────────────────────────────────────────────────────────────────────────────────────
const SYSTEM = `You rewrite one messy user request into one clear English command for a PC assistant.
Rules: fix typos; translate Hinglish/Telugu-English words to English; put the verb first; keep names, titles, numbers and quoted text EXACTLY as written.
If the words are jumbled ("brief daily my give"), put them in natural order ("give my daily brief").
A bare app name with words and no verb ("notepad buy milk") means: open that app and type those words ("open notepad and type buy milk").
"remind me what/where/who ... my ...", "do you remember my ...", "tell me what my ... is" ask about something the user told before: rewrite as "recall ..." (a question), never as setting a reminder. Only write "remind me to ..." when the user wants a future reminder.
Never add details, names, numbers or sites that the user did not say. If it is already clear or you are unsure, return it unchanged.
Reply with ONE line of JSON only: {"normalized":"...","confidence":0.0-1.0}`;

function sane(original, candidate) {
  if (!candidate || typeof candidate !== 'string') return false;
  const c = candidate.trim();
  if (!c || c.length > original.length * 2.5 + 40 || /\n/.test(c)) return false;
  const nums = (s) => (s.match(/\d+(?:[.:]\d+)?/g) || []);
  const have = new Set(nums(original));
  if (nums(c).some((n) => !have.has(n))) return false;                    // never invents a number
  // any capitalised / unusual word in the output must come from the input (names are copied, not made up)
  const orig = original.toLowerCase();
  for (const w of c.match(/[A-Z][a-zA-Z]{2,}/g) || []) { if (!orig.includes(w.toLowerCase()) && !(WORDS[w.toLowerCase()] || SITES[w.toLowerCase()])) return false; }
  return true;
}

/** Looks like it could benefit from a model: command-ish but unresolved, with repairs/Hinglish/odd order. */
function wantsModel(r, goal) {
  if (r.scrambled) return true;                  // the rules reordered it; the model may know the phrase better (rules result is the fallback)
  if (!r.unresolved) return false;
  if (r.hinglish || r.typos) return true;
  if (/[^\x00-\x7F]/.test(goal) && goal.length <= 160) return true;
  if (/\b(?:bored|boring|mood|vibe|sad|tired|sleepy|hungry)\b/i.test(goal) && goal.length <= 160) return true;
  return false;
}

// Public entry. understand(text, { convo, context, model, llm, timeoutMs }) -> { request, intent, slots, confidence, changed, ... }
//   convo: recent conversation, as strings or {role,content|goal|text}; the last USER turn is the follow-up anchor.
export async function understand(goal, opts = {}) {
  const res = await understandCore(goal, { ...opts, context: contextFrom(opts) });
  return { ...res, request: res.normalized, changed: res.normalized !== res.original };
}

function contextFrom(opts = {}) {
  const ctx = { ...(opts.context || {}) };
  const c = opts.convo;
  if (!ctx.previousGoal && Array.isArray(c)) {
    for (let i = c.length - 1; i >= 0; i--) {
      const m = c[i];
      if (typeof m === 'string') { ctx.previousGoal = m; break; }
      if (m && (m.role === undefined || m.role === 'user') && (m.goal || m.content || m.text)) { ctx.previousGoal = String(m.goal || m.content || m.text); break; }
    }
  } else if (!ctx.previousGoal && typeof c === 'string') ctx.previousGoal = c;
  return ctx;
}

async function understandCore(goal, opts = {}) {
  const original = clean(goal);
  const base = { original, normalized: original, intent: 'unknown', slots: {}, confidence: 0.3, notes: [], via: 'none' };
  if (!original) return base;
  if (original.length > 600) return { ...base, notes: ['long input: left unchanged'], via: 'passthrough' };
  let r;
  try { r = rulesPass(original, opts.context || {}); } catch (e) { return { ...base, notes: [`rules error: ${e?.message || e}`], via: 'error' }; }
  let res = { original, normalized: r.normalized || original, intent: r.intent, slots: r.slots, confidence: r.confidence, notes: r.notes, via: 'rules', ...(r.note ? { note: r.note } : {}) };
  if (r.unresolved && !r.changed) res.normalized = original;     // nothing recognised: do not touch it

  if (opts.model !== false && wantsModel(r, original)) {
    const call = opts.llm || (async (messages, o) => { const { structuredTurn, MODELS } = await import('./llm.js'); return structuredTurn({ messages, tools: [], only: MODELS.FAST, maxTokens: 120, timeoutMs: o.timeoutMs, budgetMs: o.timeoutMs + 1500, storageKey: opts.storageKey }); });
    const timeoutMs = opts.timeoutMs || 5000;
    try {
      const hint = res.normalized !== original ? `\n(A rules pass suggested: ${res.normalized})` : '';
      const resp = await Promise.race([
        call([{ role: 'system', content: SYSTEM }, { role: 'user', content: `${original}${hint}` }], { timeoutMs }),
        new Promise((_r, rej) => setTimeout(() => rej(new Error('understand_timeout')), timeoutMs + 800)),
      ]);
      const m = String(resp?.content || '').match(/\{[\s\S]*\}/);
      const j = m ? JSON.parse(m[0]) : null;
      const cand = j?.normalized && clean(j.normalized);
      const conf = Number(j?.confidence);
      if (resp?.ok !== false && cand && Number.isFinite(conf) && conf >= 0.6 && sane(original, cand)) {
        const again = rulesPass(cand, opts.context || {});
        const note = again.note || (again.unresolved ? res.note : undefined);
        res = { original, normalized: cand, intent: again.unresolved ? res.intent : again.intent, slots: again.unresolved ? res.slots : again.slots, confidence: Math.min(0.85, conf), notes: [...res.notes, 'model rewrite'], via: 'model', ...(note ? { note } : {}) };
      } else res.notes = [...res.notes, resp?.ok === false ? `model unavailable: ${resp.error}` : 'model rewrite rejected (unsure or invented detail)'];
    } catch (e) { res.notes = [...res.notes, `model skipped: ${e?.message || e}`]; }
  }
  if (res.confidence < 0.5 && res.via !== 'model') res.normalized = original;   // unsure -> the user's words untouched
  return res;
}

/** The text to hand the planner: normalized request plus the user's exact words, so nothing is hidden. */
export function plannerGoal(u) {
  if (!u || !u.normalized || u.normalized === u.original || u.confidence < 0.5) return u?.original || '';
  return `${u.normalized}\n[the user's exact words: ${u.original}]${u.note ? `\n[note: ${u.note}]` : ''}`;
}
