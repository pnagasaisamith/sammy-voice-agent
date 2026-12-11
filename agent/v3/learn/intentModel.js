// agent/v3/learn/intentModel.js — SAMMY'S TRAINED INTENT MODEL.
//
// Two classic models, trained in-process in well under a second from agent/v3/learn/corpus.js and updated online after every
// finished mission (learn()):
//   • Multinomial naive Bayes (Laplace smoothing) over word, bigram and character-3-gram features → P(answer | words).
//     Character n-grams make it tolerant of typos and Hinglish spellings no rule list anticipates.
//   • k-nearest-neighbours on TF-IDF cosine similarity over remembered successful requests → a second opinion on the kind, and
//     the TOOLS that similar past requests actually succeeded with (offered to the planner as hints).
// The two are averaged. answerIntent.js only consults this where its rules have no clear signal, and never lets it override an
// explicit "open / play / show / send": a model can widen what is answered silently, not take an action away from the user.
import { tokenize, topK } from './ds.js';
import { fullCorpus, appendLearned } from './corpus.js';

const SRC_WEIGHT = { base: 1, audit: 3, history: 3, live: 3 };
const KNN_MAX = 4000;

export class IntentModel {
  constructor() {
    this.docs = { answer: 0, act: 0 };
    this.tok = { answer: new Map(), act: new Map() };
    this.tot = { answer: 0, act: 0 };
    this.vocab = new Set();
    this.df = new Map(); this.nDocs = 0;
    this.mem = [];                                  // kNN memory: {vec, norm, kind, tools, w}
  }

  add(ex) {
    const kind = ex.kind === 'answer' ? 'answer' : 'act';
    const w = SRC_WEIGHT[ex.src] || 1;
    const feats = tokenize(ex.text);
    if (!feats.length) return;
    this.docs[kind] += w;
    const m = this.tok[kind];
    for (const f of feats) { m.set(f, (m.get(f) || 0) + w); this.tot[kind] += w; this.vocab.add(f); }
    const uniq = new Set(feats);
    for (const f of uniq) this.df.set(f, (this.df.get(f) || 0) + 1);
    this.nDocs++;
    this.mem.push({ feats, kind, tools: ex.tools || [], w });
    if (this.mem.length > KNN_MAX) this.mem.splice(0, this.mem.length - KNN_MAX);   // forget the oldest, keep recent experience
    this._vecCache = null;
  }

  train(examples) { for (const e of examples) this.add(e); return this; }

  nb(feats) {
    const V = this.vocab.size + 1, D = this.docs.answer + this.docs.act || 1;
    const lp = {};
    for (const c of ['answer', 'act']) {
      let s = Math.log((this.docs[c] + 1) / (D + 2));
      const m = this.tok[c], den = this.tot[c] + V;
      for (const f of feats) s += Math.log(((m.get(f) || 0) + 1) / den);
      lp[c] = s;
    }
    // Probabilities from log-likelihoods, tempered by feature count (NB's independence assumption makes it overconfident).
    const t = Math.max(1, feats.length / 6);
    const a = lp.answer / t, b = lp.act / t, mx = Math.max(a, b);
    const ea = Math.exp(a - mx), eb = Math.exp(b - mx);
    return ea / (ea + eb);
  }

  idf(f) { return Math.log((this.nDocs + 1) / ((this.df.get(f) || 0) + 1)) + 1; }
  vec(feats) {
    const v = new Map();
    for (const f of feats) v.set(f, (v.get(f) || 0) + 1);
    let n = 0; for (const [f, c] of v) { const x = c * this.idf(f); v.set(f, x); n += x * x; }
    return { v, n: Math.sqrt(n) || 1 };
  }
  memVecs() {
    if (!this._vecCache) this._vecCache = this.mem.map((m) => ({ ...m, ...this.vec(m.feats) }));
    return this._vecCache;
  }

  /** The k most similar remembered requests, with cosine similarity. Heap-based top-k: O(n log k). */
  neighbours(text, k = 7) {
    const q = this.vec(tokenize(text));
    const cos = (m) => { let s = 0; const [a, b] = q.v.size < m.v.size ? [q.v, m.v] : [m.v, q.v]; for (const [f, x] of a) { const y = b.get(f); if (y) s += x * y; } return s / (q.n * m.n); };
    const scored = this.memVecs().map((m) => ({ m, s: cos(m) }));
    return topK(scored, k, (e) => e.s).filter((e) => e.s > 0.05);
  }

  /** {pAnswer, kind, confidence, tools:[{tool, score}], nb, knn} */
  predict(text) {
    const feats = tokenize(text);
    if (!feats.length || !this.nDocs) return { pAnswer: 0.5, kind: 'act', confidence: 0, tools: [], nb: 0.5, knn: 0.5 };
    const nb = this.nb(feats);
    const nn = this.neighbours(text);
    let wa = 0, wt = 0; const tools = new Map();
    for (const { m, s } of nn) {
      const w = s * s * m.w; wt += w; if (m.kind === 'answer') wa += w;
      for (const t of m.tools) tools.set(t, (tools.get(t) || 0) + w);
    }
    const knn = wt ? wa / wt : 0.5;
    const pAnswer = wt ? 0.5 * nb + 0.5 * knn : nb;
    const toolList = [...tools].map(([tool, s]) => ({ tool, score: wt ? s / wt : 0 })).sort((a, b) => b.score - a.score);
    return { pAnswer, kind: pAnswer >= 0.5 ? 'answer' : 'act', confidence: Math.abs(pAnswer - 0.5) * 2, tools: toolList, nb, knn, nearest: nn[0]?.s || 0 };
  }
}

let MODEL = null;
let TRAINED_AT = 0;
export function model() {
  if (!MODEL) {
    const t = Date.now();
    MODEL = new IntentModel().train(fullCorpus());
    TRAINED_AT = Date.now(); MODEL.trainMs = TRAINED_AT - t;
  }
  return MODEL;
}
export function retrain() { MODEL = null; return model(); }
export function modelInfo() { const m = model(); return { examples: m.nDocs, vocab: m.vocab.size, memory: m.mem.length, trainMs: m.trainMs, trainedAt: TRAINED_AT }; }

export function predictIntent(text) { try { return model().predict(text); } catch { return null; } }

/**
 * Learn from one finished mission, online: the in-memory model is updated now and the example is saved for the next start.
 * Only successful runs teach (a failure says nothing reliable about what the user wanted).
 * @param {{text:string, kind:'answer'|'act', tools?:string[]}} ex
 */
export function learn(ex) {
  if (!ex?.text || !ex.kind) return false;
  const e = { text: String(ex.text).slice(0, 200), kind: ex.kind, tools: ex.tools || [], src: 'live', at: Date.now() };
  try { model().add(e); } catch { /* model unavailable: still persist */ }
  return appendLearned(e);
}
