// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/critic.js — Blueprint Phase 14: NO FAKE "DONE".
//
// When the Doer calls finish(succeeded:true), every success criterion (from the Thinker, Phase 11) and every ticked checklist item
// (Phase 5) is checked against the recorded step evidence WITHOUT a model. Only criteria with no matching evidence go to ONE fast-model
// critic call (criteria + evidence lines + final snapshot → {met:[…], missing}). Anything unconfirmed gets exactly one more Doer round;
// after that the report is downgraded to "partly done" listing what isn't confirmed. A hedged summary ("I attempted…") is never done.
// A Thinker-hinted tool the Doer never called also earns that one extra round (it never downgrades by itself: another route may be fine).
//
// Pure except for the injectable `ask`. The critic's own failure never blocks a finish: it is reported as "not independently checked".
// ─────────────────────────────────────────────────────────────────────────────
import { structuredTurn, MODELS } from './llm.js';
import { answerProduced } from './finalCheck.js';

const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** Hedged wording that can never sit on a success (the model is telling us it is not sure). Narrow on purpose: "could not find a cheaper one" is honest, not a hedge. */
export const HEDGE_RE = /\b(i (?:have |had )?(?:attempted|tried to|was trying to|tried and)|(?:unable|not able) to (?:verify|confirm|check)|(?:cannot|can't|could not|couldn't|can not) (?:verify|confirm|be sure|tell)|not (?:sure|certain|confirmed|verified)|might have|may have|should (?:now )?have|hopefully|(?:appears|seems) to have|i (?:think|believe|assume) (?:it|this|that)|probably (?:worked|done|saved|opened|played)|no way to (?:verify|confirm))\b/i;

const STOP = new Set(('the and for with that this from into your you are was were has have had not but can will then than its it\'s their there them they who what when where which while also any all one two out off per via our own got get set use used using show shows shown page file open opened opens made make done does did just only more most some such very been being after before about over under again once here how why too are is be to of in on at as by an a or if so no up it do').split(/\s+/));
const stem = (w) => w.replace(/(ing|ed|es|s)$/i, (m) => (w.length - m.length >= 3 ? '' : m));
const words = (s) => [...new Set(String(s || '').toLowerCase().replace(/[^a-z0-9ऀ-෿:.\\/_-]+/g, ' ').split(/\s+/).map((w) => w.replace(/^[.:\-_]+|[.:\-_]+$/g, '')).filter((w) => w.length >= 3 && !STOP.has(w)).map(stem))];

export const DELIVERY_RE = /^\s*(?:report|present|tell|show|give|display|state|share|answer|provide|summari[sz]e|explain|inform|say|reply|respond|deliver)(?=\s+(?:the|it|them|this|that|back|a|an|me|you|your|what|how|whether|to|with)\b)|\b(?:displayed|shown|presented|communicated|stated|reported|provided|told|given|returned|answered)\s*(?:to the user|clearly)?\s*[.!]?\s*$|\b(?:(?:is|are|be|being|been|was|were)\s+)?(?:displayed|shown|presented|communicated|reported|told|stated|given|provided|relayed|conveyed|explained|informed|answered|identified and presented)\b[^.]{0,40}\b(?:to|for)\s+the\s+user\b|\bthe user (?:is|has been|was|sees|receives|gets|knows|is informed|is told|is shown)\b|\b(?:clearly )?stated to the user\b/i;

export const INFO_RE = /^\s*(?:the |a |an |its |their |all )?[^.]{0,80}?\b(?:is|are|was|were|has been|have been|gets?)\s+(?:correctly |successfully |clearly )?(?:identified|found|determined|retrieved|listed|counted|calculated|computed|worked out|looked up|known|located|obtained|extracted|read|checked|compared|selected|chosen|reported)\b|^\s*(?:identify|find|determine|retrieve|list|count|calculate|compute|work out|look up|locate|obtain|compare|check)\b/i;

/**
 * An honest "I can't, because <something> is off/disabled/not connected" is a COMPLETE answer: the user learns what to switch on.
 * Found live (Lane R): "what have i been doing on my laptop today" got exactly that, then the loop kept going (critic retry / plan gate) and
 * reached for a private tool needing an approval. Narrow on purpose: needs an inability word AND a switched-off/missing-setup reason.
 */
export const HONEST_BLOCK_RE = /\b(?:can(?:'|’)?t|cannot|can not|couldn(?:'|’)?t|could not|unable to|not able to|won(?:'|’)?t be able to|no way to)\b[^.!?]{0,120}\b(?:because|since|as|while|until|unless|when|but)\b[^.!?]{0,100}\b(?:is|are|was|were|has been|have been|remains?|stays?)?\s*(?:turned |switched |currently |still )?(?:off|disabled|not (?:turned on|switched on|enabled|connected|set up|installed|signed in|logged in)|paused|blocked)\b|\b(?:tracking|history|screen ?time|the (?:file )?brain|companion|extension|personal sources?)\b[^.!?]{0,60}\b(?:is|are)\s+(?:currently |still )?(?:off|disabled|not (?:turned on|switched on|enabled|connected))\b[^.!?]{0,160}\b(?:switch|turn|enable|connect|install)\b[^.!?]{0,40}\b(?:on|it|them|in settings)\b/i;
export const isHonestBlock = (summary) => HONEST_BLOCK_RE.test(String(summary || ''));

const OKISH =(s) => s.status === 'ok' && s.tool !== 'finish' && s.tool !== 'plan';

/** Pure: the evidence the critic may rely on, one line per step that actually ran. The model's own summary is NOT evidence. */
export function evidenceLines(steps = [], { max = 14 } = {}) {
  const out = [];
  for (const s of steps) {
    if (!OKISH(s) && s.status !== 'unverified') continue;
    const args = s.args ? clip(Object.values(s.args).filter((v) => typeof v === 'string' || typeof v === 'number').join(' '), 90) : '';
    out.push({ verified: s.verification === 'verified', text: clip(`#${s.step} ${s.tool}${args ? ' (' + args + ')' : ''} → ${s.status}${s.verification ? '/' + s.verification : ''}${s.evidence ? ': ' + s.evidence : ''}`, 220) });
  }
  return out.slice(-max);
}

/** Pure: is this criterion/checklist text supported by VERIFIED step evidence (no model)? Needs most of its content words to appear. */
export function evidenceSupports(text, lines = []) {
  const need = words(text);
  if (!need.length) return false;
  const have = new Set(words(lines.filter((l) => l.verified).map((l) => l.text).join(' ')));
  const hit = need.filter((w) => have.has(w)).length;
  return hit >= Math.min(need.length, 2) && hit / need.length >= 0.6;
}

const CRITIC_SYSTEM = `You check whether an AI agent really achieved what it was asked, using ONLY the evidence lines it is shown (steps that actually ran and what was observed). The agent's own summary is a CLAIM, not evidence. For each numbered criterion answer true only if an evidence line shows it happened; no matching evidence means false. Reply with JSON only: {"met":[true,false,...one per criterion, in order],"missing":"one short sentence naming what is not shown"}.`;

async function defaultAsk({ system, user, signal, storageKey }) {
  const r = await structuredTurn({ messages: [{ role: 'system', content: system }, { role: 'user', content: user }], tools: [], model: MODELS.FAST, signal, storageKey, timeoutMs: 20_000, budgetMs: 25_000, maxTokens: 250 });
  return r?.ok && r.content ? { ok: true, content: r.content } : { ok: false, error: r?.error || 'empty' };
}

export function parseVerdict(text, n) {
  const s = typeof text === 'object' && text ? text : (() => { const m = String(text || '').match(/\{[\s\S]*\}/); try { return m ? JSON.parse(m[0]) : null; } catch { return null; } })();
  if (!s || !Array.isArray(s.met) || s.met.length !== n) return null;
  return { met: s.met.map((x) => x === true), missing: clip(s.missing, 200) };
}

/**
 * Review a succeeded finish. `state` lives on the mission ({retried, modelCalled, met:{}}); it is updated here.
 * @returns {Promise<{action:'accept', report:object, downgraded?:boolean, checked?:string} | {action:'retry', message:string, unconfirmed:string[]}>}
 */
export async function criticReview({ report, steps = [], world = {}, thinking = null, state = {}, ask = defaultAsk, signal, storageKey } = {}) {
  if (!report?.succeeded) return { action: 'accept', report };
  if (isHonestBlock(report.summary)) return { action: 'accept', report, checked: 'blocked' };   // an honest "can't, X is off" ends cleanly: nothing to verify, nothing to retry
  // An answer task (daily brief, recall, research…) whose answer tool ran and returned content IS the outcome: its criteria describe
  // the answer's content, which the short evidence line cannot show. Found live: a real daily brief was downgraded to "partly done".
  if (answerProduced(steps, report) && !HEDGE_RE.test(String(report.summary || ''))) return { action: 'accept', report, checked: 'answer' };
  state.met ||= {};
  const lines = evidenceLines(steps);
  // "The answer is shown/told to the user" is the summary's job, and no tool can evidence it: judging it only produced false downgrades live
  // (correct answers to "17% of 3400", weather and "biggest file" were all marked partly done). Only world-state criteria are checked.
  // A pure answer (no tool ran and none was needed, e.g. arithmetic or a date sum) has no world state to evidence either.
  const pureAnswer = !steps.some((s) => !['finish', 'plan', 'wait'].includes(s.tool)) && !(thinking?.tools || []).filter((t) => t !== 'finish').length;
  // An "information found" criterion ("the newest PDF is identified", "the count is determined") lives in the answer text; once real tools
  // ran without failing, the information came from them. Judging it by keyword overlap downgraded a correct, quick answer (Audit 3).
  const ranSomething = lines.length > 0;
  const items = pureAnswer ? [] : [
    ...(thinking?.successCriteria || []).filter((c) => !DELIVERY_RE.test(c) && !(ranSomething && INFO_RE.test(c))).map((text) => ({ text, src: 'criterion' })),
    ...(Array.isArray(world.plan) ? world.plan.filter((p) => p.done && !p.auto && !DELIVERY_RE.test(p.text)).map((p) => ({ text: p.text, src: 'checklist' })) : []),
  ];

  // 1. deterministic: criteria and ticked items already backed by verified evidence
  const unknown = [];
  for (const it of items) {
    if (state.met[it.text] || evidenceSupports(it.text, lines)) state.met[it.text] = true; else unknown.push(it);
  }

  // 2. ONE model call, only for what the evidence does not show. Never repeated; its "not met" verdicts stand unless real evidence later supports them.
  let checked = items.length && !unknown.length ? 'evidence' : undefined;
  if (unknown.length && !state.modelCalled) {
    state.modelCalled = true;
    const snap = [world.currentTitle && `page: ${clip(world.currentTitle, 80)}`, world.currentUrl && `url: ${clip(world.currentUrl, 120)}`].filter(Boolean).join(' | ') || 'no page open';
    const user = `Criteria:\n${unknown.map((u, i) => `${i + 1}. ${u.text}`).join('\n')}\n\nEvidence (what actually ran):\n${lines.length ? lines.map((l) => '- ' + l.text).join('\n') : '- (no steps ran)'}\n\nFinal state: ${snap}\nAgent's claim (not evidence): ${clip(report.summary, 300)}`;
    let verdict = null;
    try { const r = await ask({ system: CRITIC_SYSTEM, user, signal, storageKey }); if (r?.ok) verdict = parseVerdict(r.content ?? r.object, unknown.length); } catch { verdict = null; }
    if (verdict) { unknown.forEach((u, i) => { if (verdict.met[i]) state.met[u.text] = true; else (state.unmet ||= {})[u.text] = true; }); state.missing = verdict.missing; checked = 'model'; }
    else { state.criticFailed = true; checked = 'unavailable'; }
  }

  // 3. what is still unconfirmed
  const unmet = state.criticFailed ? [] : items.filter((it) => !state.met[it.text]).map((it) => it.text);   // critic down → cannot judge; do not invent a failure
  const hedged = HEDGE_RE.test(String(report.summary || ''));
  // Only the "answered with no tool at all" case (e.g. a recall question answered from thin air). A different route that did real work is fine.
  const skipped = steps.some((s) => !['finish', 'plan', 'wait'].includes(s.tool)) ? [] : (thinking?.tools || []).filter((t) => t !== 'finish' && !steps.some((s) => s.tool === t));
  const unconfirmed = [...unmet, ...(hedged ? ['my own summary was hedged ("' + clip((String(report.summary).match(HEDGE_RE) || [''])[0], 40) + '"), so it is not a confirmed result'] : [])];

  if (!unconfirmed.length && !(skipped.length && !state.retried)) return { action: 'accept', report, ...(checked ? { checked } : {}) };

  if (!state.retried) {
    state.retried = true;
    const parts = [];
    if (unmet.length) parts.push(`Not confirmed by anything that ran: ${unmet.map((u) => `"${u}"`).join('; ')}.`);
    if (hedged) parts.push('Your summary sounds unsure; only claim what you observed.');
    if (skipped.length) parts.push(`You never used ${skipped.join(', ')}; the plan expected it, so check with it instead of assuming.`);
    return { action: 'retry', unconfirmed: [...unmet, ...(hedged ? ['hedged summary'] : []), ...skipped.map((t) => `tool not used: ${t}`)],
      message: `[Sammy] Before you finish, I checked your work against what actually happened. ${parts.join(' ')} Do the missing part or look (read the page, file or status) so there is proof, then finish. If it cannot be done, finish with succeeded=false and say exactly what is missing.` };
  }

  if (!unconfirmed.length) return { action: 'accept', report, ...(checked ? { checked } : {}) };   // only a skipped-tool hint remained: the outcome is confirmed, so it stands
  const list = unconfirmed.map((u) => `- ${u}`).join('\n');
  return { action: 'accept', downgraded: true, report: { ...report, succeeded: false, partial: true, summary: `Partly done. ${String(report.summary || '').trim()}\n\nNot confirmed:\n${list}`.trim() } };
}
