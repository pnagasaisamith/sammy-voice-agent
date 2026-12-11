// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/plan.js — A CHECKLIST FOR REQUESTS WITH SEVERAL PARTS (Blueprint Phase 5). Pure: no model, no I/O.
//
// The model calls the `plan` tool once for a multi-part request ({items:[…]}) and again as parts complete ({done:[1,3]}, 1-based).
// The list lives in mission.world.plan as [{text, done}]. compact.js renders it at the top of the PROGRESS note, so it survives the
// history being folded away. The finish gate stops a "succeeded" finish while parts are unticked, ONCE; after that the mission may
// only finish honestly (the claim is downgraded to "not everything was done" with the open parts listed).
// ─────────────────────────────────────────────────────────────────────────────

import { DELIVERY_RE, isHonestBlock } from './critic.js';

export const MAX_PLAN_ITEMS = 8;

// ── Evidence ticks (Lane R) ──
// Found live: "open notepad and type hello from sammy" typed the text (window title showed it) but the model never ticked its own
// checklist, so the finish gate downgraded a real success to "Not everything was done". A checklist item is now ticked by what RAN:
// a step that finished without being refused/unverified whose tool name + arguments + evidence cover the item's content words.
const NOISE = new Set('the and for with that this from into your you are was were has have had not but can will then than its their there them they who what when where which while also any all one two out off per via our own got get set use used using then and a an to of in on at as by or if so no up it do me my i please sammy'.split(/\s+/));
const SYN = { launch: 'open', start: 'open', run: 'open', type: 'write', enter: 'write', input: 'write', put: 'write', save: 'write', create: 'write', make: 'write', look: 'read', check: 'read', view: 'read', find: 'search', locate: 'search', lookup: 'search', remove: 'delete', erase: 'delete' };
const stem = (w) => w.replace(/(ing|ed|es|s)$/i, (m) => (w.length - m.length >= 3 ? '' : m));
const toks = (s) => [...new Set(String(s || '').toLowerCase().replace(/[_\-/\\.:,;()"'“”]+/g, ' ').split(/\s+/).filter((w) => w.length >= 3 && !NOISE.has(w)).map(stem).map((w) => SYN[w] || w))];

/** Pure: does a step that ran cover this checklist item? Same 60% / at-least-two-words bar the critic uses, but any non-failed step counts. */
export function stepsCover(text, steps = []) {
  const need = toks(text);
  if (!need.length) return false;
  const ran = steps.filter((s) => s.status === 'ok' && s.verification !== 'unverified' && s.tool !== 'finish' && s.tool !== 'plan' && s.tool !== 'wait');
  if (!ran.length) return false;
  const have = new Set(toks(ran.map((s) => `${s.tool} ${Object.values(s.args || {}).filter((v) => typeof v === 'string' || typeof v === 'number').join(' ')} ${s.evidence || ''}`).join(' ')));
  const hit = need.filter((w) => have.has(w)).length;
  return hit >= Math.min(need.length, 2) && hit / need.length >= 0.6;
}

/**
 * Tick open checklist items that recorded steps back up (and pure delivery items like "tell the user", which nothing can evidence).
 * Marks them auto:true so the critic does not judge them a second time. Mutates and returns the number ticked.
 */
export function autoTick(plan, steps = [], { answered = false } = {}) {
  let n = 0;
  for (const p of plan || []) {
    if (p.done) continue;
    // answered: an answer-only task whose answer tool returned content (finalCheck.answerProduced): every part is part of that answer
    if (answered || DELIVERY_RE.test(p.text) || stepsCover(p.text, steps)) { p.done = true; p.auto = true; n += 1; }
  }
  return n;
}

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);

/** The checklist as the model reads it: "[x] 1. open youtube  [ ] 2. play the second video". */
export function renderPlan(plan = []) {
  return plan.map((p, i) => `[${p.done ? 'x' : ' '}] ${i + 1}. ${p.text}`).join('  ');
}
export const openItems = (plan = []) => plan.map((p, i) => ({ n: i + 1, text: p.text, done: p.done })).filter((p) => !p.done);

/**
 * Apply one `plan` call to the mission's world. Returns { ok, plan, error?, ignored? } and sets world.plan on success.
 *  - first call (no plan yet) needs items (1..8);
 *  - later calls tick `done` (1-based). Sending `items` again re-plans: ticks are kept for items whose text is unchanged.
 */
export function applyPlan(world, { items, done } = {}) {
  const prev = Array.isArray(world.plan) ? world.plan : null;
  let plan = prev ? prev.map((p) => ({ ...p })) : null;
  if (Array.isArray(items)) {
    const texts = items.map(clean).filter(Boolean);
    if (!texts.length) return { ok: false, error: 'plan needs 1 to 8 short items.' };
    if (texts.length > MAX_PLAN_ITEMS) return { ok: false, error: `plan allows at most ${MAX_PLAN_ITEMS} items; merge the small ones.` };
    const was = new Map((prev || []).map((p) => [p.text.toLowerCase(), p.done]));
    plan = texts.map((t) => ({ text: t, done: Boolean(was.get(t.toLowerCase())) }));
  }
  if (!plan) return { ok: false, error: 'There is no plan yet: call plan with items first.' };
  const ignored = [];
  if (Array.isArray(done)) {
    for (const n of done) {
      const i = Number(n) - 1;
      if (Number.isInteger(i) && i >= 0 && i < plan.length) plan[i].done = true; else ignored.push(n);
    }
  }
  world.plan = plan;
  return { ok: true, plan, ...(ignored.length ? { ignored } : {}) };
}

/**
 * The finish gate. Called when the model calls finish. `state` is a small object kept on the world ({refused:number}); it is updated here.
 *  - no plan, or every item ticked, or succeeded=false  → accept as is;
 *  - succeeded=true with open items, first time          → refuse ("Not finished: [ ] 2. …") and let the model carry on;
 *  - succeeded=true with open items, after one refusal   → accept, but as succeeded=false with the open parts named (never loop).
 * @returns {{action:'accept', report:{succeeded:boolean, summary:string}, downgraded?:boolean} | {action:'refuse', message:string}}
 */
// Thinking-only checklist items: done IN the answer, never by a tool, so no step can evidence them. Found in the live audit:
// "check flipkart for boat earphones under 1000" listed three real options with prices, yet "[ ] Identify the best option based on
// price and ratings" stayed open and a correct result was reported as a failure.
const REASONING_ITEM = /^(?:then\s+)?(?:identify|pick|choose|select|decide|determine|compare|recommend|suggest|summari[sz]e|analy[sz]e|evaluate|rank|shortlist|conclude|figure out|work out|note|report|present|give|tell|explain)\b/i;
export function tickReasoning(plan, summary) {
  if (String(summary || '').replace(/\s+/g, ' ').trim().length < 120) return 0;   // a real answer, not "done."
  let n = 0;
  for (const p of plan || []) if (!p.done && REASONING_ITEM.test(p.text)) { p.done = true; p.auto = true; n += 1; }
  return n;
}

export function finishGate(plan, report, state = {}) {
  if (report?.succeeded) tickReasoning(plan, report.summary);
  const open = openItems(plan || []);
  if (!plan?.length || !open.length || !report?.succeeded) return { action: 'accept', report };
  if (isHonestBlock(report.summary)) return { action: 'accept', report };   // "can't, X is off" is a complete answer, never loop on it
  const list = open.map((p) => `[ ] ${p.n}. ${p.text}`).join('  ');
  if (!state.refused) {
    state.refused = 1;
    return { action: 'refuse', message: `Not finished: ${list}. Do those parts (and tick them with plan), or call finish with succeeded=false and say honestly which parts were not done and why.` };
  }
  return {
    action: 'accept',
    downgraded: true,
    report: { ...report, succeeded: false, summary: `${report.summary || ''}\n\nNot everything was done. Still open: ${list}.`.trim() },
  };
}
