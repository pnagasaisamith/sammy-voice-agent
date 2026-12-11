// ─────────────────────────────────────────────────────────────────────────────
// core/corrections.js — "I told you to use JioSphere."
//
// A correction is not a complaint to be apologised for. It is an instruction
// that must change what happens next time, and the thing that makes an
// assistant feel unusable is repeating a mistake after being told.
//
// ── WHY THIS IS NOT A REGEX ─────────────────────────────────────────────────
// The existing detection is a phrase list, and it has application names inside
// it — /on (spotify|youtube|yt)/. That fails twice over. It cannot recognise a
// correction phrased in a way nobody anticipated ("nah, the Jio one", "why
// aren't you using the browser I said", a correction in Hinglish), and it can
// never name a provider that was not compiled in, so a browser installed
// tomorrow can never be the subject of a correction.
//
// Detection here is semantic, and the CANDIDATE PROVIDERS ARE DISCOVERED, not
// listed. The model is shown what is actually installed on this machine and
// asked which of those the user is asking for. That is what makes an
// unrecognised application correctable on the day it appears.
//
// ── WHY IT IS CHEAP ─────────────────────────────────────────────────────────
// A correction only makes sense as a reply to something. With no recent action
// to be wrong about, this returns immediately without a model call — so the
// common case (an ordinary first instruction) costs nothing at all.
//
// ── WHY SCOPE IS DECIDED HERE ───────────────────────────────────────────────
// "Use Brave for searches", "use Firefox for college" and "just use Chrome for
// this one" are all corrections, and applying any of them at the wrong scope is
// its own failure: the first two would silently take over everything, and the
// third would never expire. The scope is part of what is being detected, not a
// constant chosen afterwards.
// ─────────────────────────────────────────────────────────────────────────────
import { groqComplete, parseJsonReply } from './providerCall.js';
import { SCOPE, recordCorrection } from './preferences.js';

/** What the model is allowed to answer with. Anything else is discarded. */
const VALID_SCOPES = new Set(Object.values(SCOPE));

const DETECT_SYSTEM = `You decide whether a user is telling an assistant WHICH APPLICATION to use — either by correcting a choice it just made, or by stating a preference.

You are given: what the assistant just did, which application it used, and the list of applications ACTUALLY INSTALLED on this machine.

Answer STRICT JSON only:
{"intent": "correction"|"preference"|"neither", "provider": "<id from the installed list>"|null, "scope": "temporary"|"mission"|"context"|"service"|"global"|null, "context": "<short label>"|null, "service": "<service name>"|null, "confidence": 0.0-1.0, "reason": "<one short sentence>"}

INTENT
- "correction" — they are objecting to, or replacing, the application just used. ("no, use X", "I told you to use X", "why aren't you using X")
- "preference" — they are stating what to use in future, without necessarily objecting to what just happened. ("always use X for Y", "I use X, not Z", "from now on open Y in X")
- "neither" — a new unrelated request, a question, or anything that is not about which application to use. Most messages are "neither".

RULES
- "provider" MUST be an id from the installed list. If the user names something not installed, use null and say so in reason — never invent an id.
- SCOPE is what they actually said, and getting it wrong is a real failure:
  * "always", "from now on", or a flat statement of what they use, with no qualifier -> "global"
  * a named situation ("for college", "for work", "when I'm studying") -> "context", and put that label in "context"
  * tied to one service ("for YouTube", "on Gmail", "open YouTube in X") -> "service", and put that service in "service"
  * "just this once", "for this one", "right now" -> "temporary"
  * about the task in flight and nothing beyond it -> "mission"
- "I told you to use X" means they had ALREADY given this instruction, so it is a standing one: prefer "global" unless they attached a situation or service, in which case use that.
- When the scope is genuinely unclear, prefer "global" ONLY if they used absolute language; otherwise prefer "temporary". Over-applying is worse than under-applying, because it silently changes behaviour they never asked to change.
- confidence below 0.6 means you are guessing. Say so honestly; the caller will ignore it.`;

/**
 * Did the user just correct which application was used?
 *
 * @param {string} message                what they said now
 * @param {object} ctx
 * @param {string} [ctx.lastAction]        what the assistant just did
 * @param {string} [ctx.lastProvider]      which application it used
 * @param {Array}  [ctx.available]         providers discovered on this machine
 * @param {string} [ctx.missionId]
 * @returns {Promise<null|{provider,scope,context,service,confidence,reason}>}
 */
export async function detectCorrection(message, ctx = {}) {
  const text = String(message || '').trim();
  if (!text) return null;

  // Nothing to correct → not a correction. Free, and it is the common case.
  if (!ctx.lastAction && !ctx.lastProvider) return null;

  // Long messages are new instructions, not corrections. A correction is short
  // by nature — it refers back rather than describing something new.
  if (text.length > 240) return null;

  const installed = (ctx.available || []).filter((p) => p && p.id);
  if (!installed.length) return null;      // nothing to correct TO

  const user = [
    `WHAT THE ASSISTANT JUST DID: ${ctx.lastAction || 'an action'}`,
    `APPLICATION IT USED: ${ctx.lastProvider || 'unknown'}`,
    `INSTALLED APPLICATIONS (id — name): ${installed.slice(0, 40).map((p) => `${p.id} — ${p.name || p.id}`).join(', ')}`,
    `USER JUST SAID: "${text}"`,
  ].join('\n');

  // A LADDER, not one model on two keys. This runs on the interactive path
  // right after an action, which is exactly when the provider has just been
  // used and is most likely to be rate-limited — so a single model here fails
  // far more often than it looks like it should.
  //
  // SMALLEST MODEL FIRST, which is the opposite of the usual ordering here and
  // is measured, not assumed. Run against the seven cases this was built for:
  //
  //   gpt-oss-20b    7/7 correct, 0 refused
  //   gpt-oss-120b   3/3 correct of the 3 that ran — the other 4 rate-limited
  //
  // The larger model is no more accurate at this and is far less available. It
  // is also the FIRST rung of core/reason.js's own ladder, so leading with it
  // here meant a cheap classifier spending the capacity the actual reasoning
  // call needs — one full test run of this file was enough to push reason.js's
  // first rung into 429 and fail the liveness suite. Deciding which app the
  // user meant is a small classification; it should not compete with thinking.
  const r = await groqComplete({
    messages: [{ role: 'system', content: DETECT_SYSTEM }, { role: 'user', content: user }],
    models: ['openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'qwen/qwen3.6-27b'],
    maxTokens: 400, temperature: 0, json: true,
    tag: 'correction-detect', maxKeysPerModel: 3, timeoutMs: 12000,
  });

  // "COULD NOT CHECK" IS NOT "NOT A CORRECTION", and conflating them is a
  // false success of its own kind. Measured while building this: the model
  // answers "no, use Firefox for college work" perfectly and at 0.99
  // confidence, but under load the call was refused and this returned null —
  // so the user's correction was silently discarded and Sammy went on using
  // the wrong browser, having appeared to accept the instruction.
  //
  // Returned as a distinct outcome so the caller can say "I didn't catch that,
  // say it again" instead of quietly ignoring an explicit instruction.
  if (!r.ok) {
    return { unavailable: true, reason: r.error || 'detector unavailable', tried: r.tried || [] };
  }

  const d = parseJsonReply(r.content);
  const intent = typeof d?.intent === 'string' ? d.intent.toLowerCase() : 'neither';
  // Both intents change the same stored preference; they differ in what the
  // user is told back. Treating a stated preference as "not a correction" —
  // which the first version did — meant "always open YouTube in Comet" was
  // understood perfectly and then thrown away.
  if (intent !== 'correction' && intent !== 'preference') return null;

  // Everything below is the model's answer being CHECKED, not trusted. A
  // detector that can invent a provider or a scope is a detector that can
  // silently rewrite a user's settings.
  const confidence = typeof d.confidence === 'number' ? d.confidence : 0;
  if (confidence < 0.6) return null;

  const provider = typeof d.provider === 'string' ? d.provider.toLowerCase() : null;
  if (!provider) return null;
  if (!installed.some((p) => p.id === provider)) return null;   // not installed → not actionable

  let scope = typeof d.scope === 'string' ? d.scope.toLowerCase() : null;
  if (!VALID_SCOPES.has(scope)) scope = SCOPE.TEMPORARY;        // unknown scope → the narrowest one

  // A scope that needs a qualifier and did not get one would behave as global,
  // which is precisely the over-reach the prompt warns about. Narrow instead.
  const context = typeof d.context === 'string' && d.context.trim() ? d.context.trim().toLowerCase() : null;
  const service = typeof d.service === 'string' && d.service.trim() ? d.service.trim().toLowerCase() : null;
  if (scope === SCOPE.CONTEXT && !context) scope = SCOPE.TEMPORARY;
  if (scope === SCOPE.SERVICE && !service) scope = SCOPE.TEMPORARY;
  if (scope === SCOPE.MISSION && !ctx.missionId) scope = SCOPE.TEMPORARY;

  return {
    intent,
    provider,
    scope,
    context: scope === SCOPE.CONTEXT ? context : null,
    service: scope === SCOPE.SERVICE ? service : null,
    confidence,
    reason: typeof d.reason === 'string' ? d.reason.slice(0, 160) : '',
  };
}

/**
 * Detect and APPLY in one step, returning what a user should be told.
 *
 * Applying is the whole point — a correction that is understood and not acted
 * on is indistinguishable from one that was ignored.
 *
 * @returns {Promise<null|{applied:true, provider, scope, message}>}
 */
export async function applyCorrection(storageKey, message, ctx = {}) {
  if (!storageKey) return null;            // preferences are per-user; no owner, no learning
  const found = await detectCorrection(message, ctx);
  if (!found) return null;
  // Surfaced, never swallowed. The caller decides what to tell the user; what
  // it must NOT do is carry on as though no instruction was given.
  if (found.unavailable) {
    return {
      applied: false, unavailable: true, reason: found.reason,
      message: "I couldn't check that just now — say it again and I'll set it.",
    };
  }

  const result = recordCorrection(storageKey, {
    capability: ctx.capability || null,
    context: found.context,
    service: found.service,
    // Only a CORRECTION has something that was wrong. Recording the last
    // provider as "wrong" for a freely stated preference would put a mistake
    // in the history that never happened.
    wrongProvider: found.intent === 'correction' ? (ctx.lastProvider || null) : null,
    correctProvider: found.provider,
    scope: found.scope,
    missionId: found.scope === SCOPE.MISSION ? ctx.missionId : null,
  });
  if (!result.ok) return null;

  const named = (ctx.available || []).find((p) => p.id === found.provider);
  const label = named?.name || found.provider;

  // Said back in the user's terms, and specific about the SCOPE — so an
  // over-broad reading is visible immediately and can be corrected again,
  // rather than silently governing everything from now on.
  const where = found.scope === SCOPE.GLOBAL ? 'from now on'
    : found.scope === SCOPE.CONTEXT ? `for ${found.context}`
      : found.scope === SCOPE.SERVICE ? `for ${found.service}`
        : found.scope === SCOPE.MISSION ? 'for this task'
          : 'for now';

  return {
    applied: true,
    intent: found.intent,
    provider: found.provider,
    scope: found.scope,
    // The QUALIFIER travels with the scope. A caller told only "context" knows
    // the preference is narrow but not what it is narrow TO, which is not
    // enough to show the user what was stored or to let them undo it.
    context: found.context,
    service: found.service,
    message: `Got it — I'll use ${label} ${where}.`,
  };
}
