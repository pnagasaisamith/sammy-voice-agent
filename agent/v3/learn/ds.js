// agent/v3/learn/ds.js — small, dependency-free data structures Sammy's learning layer uses:
//   LRUCache   O(1) get/set, least-recently-used eviction, per-entry TTL (Map keeps insertion order = recency order)
//   MinHeap    binary heap; topK() keeps the best K of a stream in O(n log K)
//   tokenize   words + character 3-grams, with typo/Hinglish-tolerant normalisation, for the text models
// Pure; tested in tests/learn.test.mjs.

export class LRUCache {
  constructor({ max = 500, ttlMs = 10 * 60_000, now = () => Date.now() } = {}) {
    this.max = max; this.ttlMs = ttlMs; this.now = now; this.map = new Map();
    this.hits = 0; this.misses = 0;
  }
  get(key) {
    const e = this.map.get(key);
    if (!e) { this.misses++; return undefined; }
    if (e.exp <= this.now()) { this.map.delete(key); this.misses++; return undefined; }
    this.map.delete(key); this.map.set(key, e);          // touch: move to most-recent end
    this.hits++;
    return e.value;
  }
  set(key, value, ttlMs = this.ttlMs) {
    this.map.delete(key);
    this.map.set(key, { value, exp: this.now() + ttlMs });
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);   // oldest first
    return this;
  }
  has(key) { return this.get(key) !== undefined; }
  delete(key) { return this.map.delete(key); }
  get size() { return this.map.size; }
  stats() { const t = this.hits + this.misses; return { size: this.map.size, hits: this.hits, misses: this.misses, hitRate: t ? this.hits / t : 0 }; }
}

export class MinHeap {
  constructor(score = (x) => x) { this.a = []; this.score = score; }
  get size() { return this.a.length; }
  peek() { return this.a[0]; }
  push(x) {
    const a = this.a; a.push(x);
    for (let i = a.length - 1; i > 0;) {
      const p = (i - 1) >> 1;
      if (this.score(a[p]) <= this.score(a[i])) break;
      [a[p], a[i]] = [a[i], a[p]]; i = p;
    }
  }
  pop() {
    const a = this.a; if (!a.length) return undefined;
    const top = a[0], last = a.pop();
    if (a.length) {
      a[0] = last;
      for (let i = 0; ;) {
        const l = 2 * i + 1, r = l + 1; let m = i;
        if (l < a.length && this.score(a[l]) < this.score(a[m])) m = l;
        if (r < a.length && this.score(a[r]) < this.score(a[m])) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]]; i = m;
      }
    }
    return top;
  }
}

/** The K highest-scoring items of `items`, best first. Stable for ties (earlier item wins). */
export function topK(items, k, score) {
  const h = new MinHeap((e) => e.s);
  let i = 0;
  for (const x of items) {
    const e = { x, s: score(x) - (i++) * 1e-9 };          // tiny index penalty keeps the order stable on ties
    if (h.size < k) h.push(e);
    else if (e.s > h.peek().s) { h.pop(); h.push(e); }
  }
  const out = []; while (h.size) out.push(h.pop().x);
  return out.reverse();
}

// Common spellings folded together so "wats", "whats" and "what's" are one feature, and Hinglish asks map onto the same
// shape as English ones. This is normalisation of spelling, not a list of supported requests.
const FOLD = [
  [/\b(wat|wht|wut|whta)\b/g, 'what'], [/\b(whats|wats|what's|what’s)\b/g, 'what is'], [/\b(hw)\b/g, 'how'],
  [/\b(u|yu)\b/g, 'you'], [/\b(ur)\b/g, 'your'], [/\b(pls|plz|plss|pleas|plse)\b/g, 'please'],
  [/\b(r)\b/g, 'are'], [/\b(tmrw|tmr|tommorow|tomorow|tommorow)\b/g, 'tomorrow'], [/\b(2day|tday)\b/g, 'today'],
  [/\b(kya|kyaa)\b/g, 'kya'], [/\b(btao|bata|batao|bataao|bolo|batana)\b/g, 'batao'], [/\b(kholo|khol|kholna|open karo)\b/g, 'kholo'],
  [/\b(chalao|chala|chalana|bajao|baja|lagao)\b/g, 'chalao'], [/\b(kitna|kitne|kitni)\b/g, 'kitna'], [/\b(kaun|kon|kaon)\b/g, 'kaun'],
  [/\b(kab|kb)\b/g, 'kab'], [/\b(kaha|kahan|kidhar)\b/g, 'kahan'], [/\b(kaisa|kaise|kaisi)\b/g, 'kaise'],
];
export function normalise(text) {
  let s = String(text || '').toLowerCase().replace(/[“”"]/g, ' ').replace(/[’']/g, "'");
  for (const [re, to] of FOLD) s = s.replace(re, to);
  return s.replace(/\d+(?:[.,]\d+)?/g, ' 0 ').replace(/[^a-z0-9'?\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Features: unigrams, bigrams, the first word (sentence shape), a trailing "?" and character 3-grams of each word. */
export function tokenize(text) {
  const s = normalise(text);
  const q = /\?\s*$/.test(s);
  const words = s.replace(/\?/g, ' ').split(' ').filter(Boolean);
  const f = [];
  if (words[0]) f.push('^' + words[0]);
  if (q) f.push('<?>');
  for (let i = 0; i < words.length; i++) {
    f.push('w:' + words[i]);
    if (i + 1 < words.length) f.push('b:' + words[i] + '_' + words[i + 1]);
    const w = `#${words[i]}#`;
    if (w.length > 4) for (let j = 0; j + 3 <= w.length; j++) f.push('c:' + w.slice(j, j + 3));
  }
  return f;
}
