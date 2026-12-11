// scripts/train-sammy.mjs — train Sammy's intent model and report HONEST held-out accuracy.
//   node scripts/train-sammy.mjs
// Cross-validation is grouped by template, so a test sentence never shares a template with any training sentence: the score
// measures generalisation to phrasings the model has not seen, not memorisation. Real (audit/history/learned) examples are
// always tested out-of-sample too.
import { IntentModel, modelInfo } from '../agent/v3/learn/intentModel.js';
import { fullCorpus } from '../agent/v3/learn/corpus.js';
import { classifyRequest } from '../agent/v3/answerIntent.js';

const all = fullCorpus();
const by = (k) => all.filter((e) => e.src === k).length;
console.log(`corpus: ${all.length} examples (base ${by('base')}, audit ${by('audit')}, history ${by('history')}, live ${by('live')})`);
console.log(`answer ${all.filter((e) => e.kind === 'answer').length} / act ${all.filter((e) => e.kind === 'act').length}`);

const groupOf = (e, i) => e.tpl || `${e.src}:${i}`;
const groups = [...new Set(all.map(groupOf))];
const K = 5;
const fold = new Map(groups.map((g, i) => [g, i % K]));
const tally = { nb: 0, knn: 0, hybrid: 0, rules: 0, combined: 0, n: 0 };
const realTally = { hybrid: 0, rules: 0, combined: 0, n: 0 };
const misses = [];
for (let f = 0; f < K; f++) {
  const train = all.filter((e, i) => fold.get(groupOf(e, i)) !== f);
  const test = all.filter((e, i) => fold.get(groupOf(e, i)) === f);
  const m = new IntentModel().train(train);
  for (const e of test) {
    const p = m.predict(e.text);
    const rules = classifyRequest(e.text, { model: false }).kind;
    const combined = classifyRequest(e.text, { predict: (t) => m.predict(t) }).kind;
    tally.n++;
    tally.nb += (p.nb >= 0.5 ? 'answer' : 'act') === e.kind;
    tally.knn += (p.knn >= 0.5 ? 'answer' : 'act') === e.kind;
    tally.hybrid += p.kind === e.kind;
    tally.rules += rules === e.kind;
    tally.combined += combined === e.kind;
    // The costly mistake is an ACTION answered in words (nothing happens). Count it separately for rules vs rules+model.
    if (e.kind === 'act') { tally.actN = (tally.actN || 0) + 1; tally.rulesFalseAns = (tally.rulesFalseAns || 0) + (rules === 'answer'); tally.combFalseAns = (tally.combFalseAns || 0) + (combined === 'answer'); }
    else { tally.ansN = (tally.ansN || 0) + 1; tally.rulesHit = (tally.rulesHit || 0) + (rules === 'answer'); tally.combHit = (tally.combHit || 0) + (combined === 'answer'); }
    if (e.src !== 'base') { realTally.n++; realTally.hybrid += p.kind === e.kind; realTally.rules += rules === e.kind; realTally.combined += combined === e.kind; }
    if (combined !== e.kind && misses.length < 25) misses.push(`${e.kind.padEnd(6)} got ${combined.padEnd(6)} p=${p.pAnswer.toFixed(2)}  ${e.text}`);
  }
}
const pct = (x, n) => `${((100 * x) / (n || 1)).toFixed(1)}%`;
console.log(`\nheld-out accuracy (${K}-fold, grouped by template, n=${tally.n}):`);
console.log(`  naive Bayes ${pct(tally.nb, tally.n)} | kNN ${pct(tally.knn, tally.n)} | hybrid ${pct(tally.hybrid, tally.n)}`);
console.log(`  rules only ${pct(tally.rules, tally.n)} | rules + model (what Sammy runs) ${pct(tally.combined, tally.n)}`);
console.log(`  questions answered silently: rules ${pct(tally.rulesHit, tally.ansN)} -> rules + model ${pct(tally.combHit, tally.ansN)}`);
console.log(`  actions wrongly treated as questions: rules ${pct(tally.rulesFalseAns, tally.actN)} -> rules + model ${pct(tally.combFalseAns, tally.actN)}`);
if (realTally.n) console.log(`  real examples only (n=${realTally.n}): rules ${pct(realTally.rules, realTally.n)} | rules + model ${pct(realTally.combined, realTally.n)}`);
console.log('\nsample misses (rules + model):'); for (const l of misses) console.log('  ' + l);
console.log('\nfull model:', modelInfo());
