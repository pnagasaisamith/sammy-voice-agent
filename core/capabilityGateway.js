// ─────────────────────────────────────────────────────────────────────────────
// core/capabilityGateway.js — SEMANTIC CAPABILITY DISPATCH (architecture §7).
//
// ── THE PROBLEM THIS EXISTS TO FIX ──────────────────────────────────────────
//
// Sammy's understanding layer is genuinely semantic: core/reason.js reads a
// message with an LLM and returns a goal plus a clean plan. But every plan step
// is a NATURAL-LANGUAGE STRING, and that string is then handed to
// agent/actionEngine.js's detectActions() — a 5,000-line table of 130 actions,
// 346 hand-tuned regexes, whose ORDER is load-bearing.
//
//     LLM plan  →  "open spotify"  →  regex match  →  run()
//
// So the pipeline understands meaning, then throws the meaning away and matches
// words. The regex table is therefore the hard ceiling on everything Sammy can
// do: if no pattern matches, the request silently resolves to nothing, no
// matter how clearly the model understood it. That is what makes the product
// feel like a trigger engine to anyone who does not phrase things the way the
// table expects — and it is why the codebase kept accreting typo tables, fuzzy
// vocabulary passes and per-phrase aliases, none of which raise the ceiling.
//
// Concretely, all of these mean "open Chrome" and none of them have a regex:
//     "chrome kholo"        "can you bring up chrome"
//     "browser pls"         "get me to a browser"
//
// ── WHAT THIS MODULE DOES ───────────────────────────────────────────────────
//
// It is the SECOND path to a capability, taken only when the deterministic
// regex path found nothing. It resolves by MEANING instead of by words:
//
//     unresolved goal
//        → selectCapabilitySemantic()   which capability CLASS is this?
//        → capability.execute(goal)     the class resolves the concrete action
//        → structured CapabilityResult
//
// The capability classes already exist and are already registered over the
// proven action table (agent/actionEngine.js registers 17 of them:
// application_control, browser_navigation, media_control, file_management,
// messaging, scheduling, system_control, …). What was missing is that NOTHING
// in the live request path ever consulted them — server.js contains zero
// references to the registry, so a whole semantic dispatch layer sat built and
// unreachable while the regex table remained the only way in.
//
// ── WHAT THIS IS HONESTLY NOT ───────────────────────────────────────────────
//
// This is not a full typed-capability rewrite, and it does not claim to be.
// Parameter extraction still ultimately flows through the action table, because
// that is where the real, live-tuned extraction logic lives and re-deriving it
// would be a rewrite of the most bug-hunted file in the project. What changes
// is the CEILING: a request no longer has to match a regex to reach a
// capability — it has to be UNDERSTANDABLE. Adding a capability no longer
// requires adding a trigger.
//
// ── SAFETY ──────────────────────────────────────────────────────────────────
//
// This layer only ever RESOLVES. It never authorizes and never executes
// directly: the caller runs whatever it resolves through the same
// callAction() → core/policyEngine.js path as every other action, so a
// semantically-resolved action is gated exactly like a regex-resolved one.
// A model choosing a capability must never be able to widen what is allowed.
// ─────────────────────────────────────────────────────────────────────────────
import { selectCapabilitySemantic, getCapability, describeCapabilities } from '../agent/capabilityRegistry.js';

// ── The typed call contract (architecture §7) ───────────────────────────────
/**
 * @typedef {Object} CapabilityCall
 * @property {string}  capability   registered capability class (e.g. 'application_control')
 * @property {string}  goal         the user-meaningful goal text this call serves
 * @property {Object}  [parameters] resolved parameters, when the class produced any
 * @property {Object}  [context]    caller context (storageKey, missionId, confirmed)
 * @property {string}  [expectedOutcome] what success should look like, for verification
 * @property {number}  confidence   0..1 from the resolver
 * @property {string}  source       'semantic' — how this call was resolved
 */

/**
 * @typedef {Object} CapabilityResolution
 * @property {boolean} resolved
 * @property {CapabilityCall} [call]
 * @property {string}  [reason]  why nothing resolved, when resolved === false
 * @property {string[]} [tried]  capability classes considered
 */

// Resolutions are cached briefly: the semantic resolver is an LLM call, and a
// single turn can ask for the same unresolved step more than once (a plan step
// re-checked after a recovery, a retry). Short TTL because capability
// availability is per-user and can change when a connector connects.
const _cache = new Map(); // goalText -> { resolution, at }
const CACHE_TTL_MS = 30_000;
const CACHE_MAX = 200;

/**
 * Resolve a goal to a capability by MEANING. Returns a resolution, never
 * throws, and never executes anything.
 *
 * @param {string} goalText
 * @param {object} [opts]
 * @param {string[]} [opts.exclude]  capability classes already tried and rejected
 * @param {boolean}  [opts.allowLlm] set false to stay purely deterministic
 * @returns {Promise<CapabilityResolution>}
 */
export async function resolveCapability(goalText, opts = {}) {
  const text = String(goalText || '').trim();
  if (!text) return { resolved: false, reason: 'empty_goal', tried: [] };

  const cacheKey = text + '::' + (opts.exclude || []).join(',');
  const hit = _cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.resolution;

  let candidates = [];
  try {
    candidates = await selectCapabilitySemantic(text, { exclude: opts.exclude || [] });
  } catch {
    // A resolver failure is an honest miss, never a guess. The caller falls
    // back to whatever it would have done with no capability layer at all.
    return { resolved: false, reason: 'resolver_unavailable', tried: [] };
  }

  const tried = describeCapabilities().map((c) => c.name);

  // The votes disagreed with each other. That is a fact about the REQUEST
  // being ambiguous, not about Sammy lacking the capability, and the caller
  // needs it in order to ask a question instead of declining flatly.
  // The model replied and the replies were unusable. Not a missing capability.
  if (candidates?.unusable) {
    const unusable = { resolved: false, reason: 'selector_replies_unusable', detail: candidates.detail, tried };
    // NOT cached: unlike a real miss, this is a transient condition and
    // caching it would make one bad minute look like a permanent limitation
    // for the whole TTL.
    return unusable;
  }

  if (candidates?.split) {
    const ambiguous = {
      resolved: false, reason: 'ambiguous_no_majority',
      candidates: candidates.candidates || [], tried,
    };
    cache(cacheKey, ambiguous);
    return ambiguous;
  }

  if (!candidates.length) {
    const miss = { resolved: false, reason: 'no_capability_matched', tried };
    cache(cacheKey, miss);
    return miss;
  }

  // ── AN UNCHECKED PICK IS NOT A RESOLVED ONE ──────────────────────────────
  // The registry keeps a pick whose validator could not RUN, rather than
  // discarding it — that fix was right, because discarding it made Sammy claim
  // it had no capability for something three votes had just agreed on.
  //
  // Accepting it here would be the opposite mistake, and measured: under
  // rate-limit pressure the validator goes unavailable, and "the thing I was
  // staring at before all this" — a request whose object exists only in a
  // pronoun — went from declining 6 times out of 6 to resolving 2 times out of
  // 3. Acting on an unchecked pick for an ungrounded reference is the
  // fabrication failure this codebase guards hardest against.
  //
  // So it is neither. It is a third outcome: the capability could not be
  // confirmed, which the caller can retry or ask about, and must not act on.
  if (candidates[0]?.validated === false) {
    const unchecked = {
      resolved: false, reason: 'capability_unverified',
      candidate: candidates[0].name,
      detail: candidates[0].validationSkipped || 'the pick could not be checked',
      tried,
    };
    // Not cached: like the other transient states, this is a condition of the
    // minute, not a fact about what Sammy can do.
    return unchecked;
  }

  const top = candidates[0];
  const resolution = {
    resolved: true,
    call: {
      capability: top.name,
      goal: text,
      parameters: {},
      context: {},
      expectedOutcome: top.describe || null,
      confidence: typeof top.confidence === 'number' ? top.confidence : 0.6,
      source: 'semantic',
    },
    tried,
  };
  cache(cacheKey, resolution);
  return resolution;
}

function cache(key, resolution) {
  if (_cache.size >= CACHE_MAX) _cache.delete(_cache.keys().next().value);
  _cache.set(key, { resolution, at: Date.now() });
}

/** Test-only: clear the resolution cache between assertions. */
export function _clearResolutionCache() { _cache.clear(); }

/**
 * Execute a resolved CapabilityCall through its registered capability class.
 *
 * IMPORTANT: the capability class is responsible for turning the goal into a
 * concrete action and running it through the SAME runAction path everything
 * else uses — it is not a second execution engine. `goal.confirmed` and
 * `goal.storageKey` are stamped so a class whose actions need per-user state or
 * a prior authorization sees them, exactly as the goal-graph path already does.
 *
 * @param {CapabilityCall} call
 * @param {object} ctx  { storageKey, confirmed, missionId }
 * @returns {Promise<{ok:boolean,message:string,capability:string,verification?:string}>}
 */
export async function executeCapabilityCall(call, ctx = {}) {
  if (!call || !call.capability) {
    return { ok: false, message: 'No capability to run.', capability: null };
  }
  const cap = getCapability(call.capability);
  if (!cap) {
    return { ok: false, message: `Capability "${call.capability}" is not registered.`, capability: call.capability };
  }
  const goal = {
    text: call.goal,
    params: call.parameters || {},
    storageKey: ctx.storageKey ?? null,
    confirmed: ctx.confirmed === true,
    missionId: ctx.missionId ?? null,
  };
  let result;
  try {
    result = await cap.execute(goal);
  } catch (e) {
    return {
      ok: false,
      capability: call.capability,
      message: `That didn't work: ${String(e && e.message ? e.message : e).slice(0, 120)}`,
      verification: 'failed',
    };
  }
  const out = {
    ok: !!(result && result.ok),
    message: (result && result.message) || '',
    capability: call.capability,
  };

  // Independent verification, when this class genuinely has one. A class with
  // no real check gets 'unknown' — never a rubber-stamped 'verified'. Same
  // three-state contract the main execution path uses.
  if (out.ok && typeof cap.verify === 'function') {
    try {
      const v = await cap.verify(goal, result);
      out.verification = v && v.ok === false ? 'failed' : 'verified';
      if (v && v.observed) out.evidence = v.observed;
      if (out.verification === 'failed') {
        out.ok = false;
        out.message += ' (verification failed — I could not confirm that actually happened)';
      }
    } catch {
      out.verification = 'unknown'; // a verifier that throws proves nothing
    }
  } else {
    out.verification = out.ok ? 'unknown' : 'failed';
  }
  return out;
}

/**
 * Convert a plan step from reason.js ({ command, why }) into a
 * CapabilityCall-compatible object. This bridges the reasoner's natural-
 * language plan output with the typed CapabilityCall interface, enabling
 * the semantic gateway to be used as a structured dispatch when the regex
 * path fails.
 *
 * @param {Object} step - { command: string, why?: string }
 * @param {Object} [ctx] - { storageKey, confirmed, missionId }
 * @returns {CapabilityCall}
 */
export function planStepToCapabilityCall(step, ctx = {}) {
  const command = (step && step.command) || '';
  return {
    capability: null, // will be resolved by semantic gateway
    goal: command,
    parameters: {},
    context: {
      storageKey: ctx.storageKey || null,
      confirmed: ctx.confirmed === true,
      missionId: ctx.missionId || null,
      why: step.why || null,
    },
    expectedOutcome: null,
    confidence: 0,
    source: 'plan-step',
  };
}

/** Human-readable capability inventory — powers "what can you actually do?". */
export function capabilityInventory() {
  return describeCapabilities().map((c) => ({
    name: c.name,
    describe: c.describe || null,
    prerequisites: c.prerequisites || [],
    limitations: c.limitations || [],
    examples: c.examples || [],
    hasVerification: !!c.hasVerification,
  }));
}
