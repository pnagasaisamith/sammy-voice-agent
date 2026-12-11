// ─────────────────────────────────────────────────────────────────────────────
// agent/goalDiscoveryEngine.js — Goal Discovery (founder directive: "the
// graph should not begin with predefined goals, it should begin with one
// desired outcome — Planning's job is to discover everything beneath it").
//
// This uses REAL reasoning (askSammy, the same LLM primitive already proven
// in summarize_source) to decompose an outcome into goals — never a
// hardcoded/regex decomposition. Pattern-matching "understanding" of an
// arbitrary outcome would be exactly the dishonesty this whole project has
// spent tonight correcting (core/prompt.js's entire "never fabricate"
// discipline exists for the same reason). If the reasoning call fails or
// returns something unusable, this says so — it never invents a fake
// decomposition to look like it worked.
//
// Scoped honestly, matching this session's own established discipline: this
// module discovers WHAT the goals are and WHICH existing capability (if
// any) can attempt each one (reusing agent/capabilityRegistry.js's
// selectCapability — not a second decision mechanism). It does NOT attempt
// pause/resume persistence, mid-action continuous observation, real-time
// adaptation, or artifact-passing between capabilities — those are real,
// separate, larger pieces of work, not built in this pass, not pretended to
// exist.
// ─────────────────────────────────────────────────────────────────────────────

import { existsSync, accessSync, constants as fsConstants } from 'fs';
import { buildGoalGraph } from './planningEngine.js';
import { selectCapability, selectCapabilitySemantic, describeCapabilities, getCapability } from './capabilityRegistry.js';
import { classifyGoalRisk, needsConfirmation, RISK } from '../core/risk.js';

// Joint decomposition+selection redesign (founder-authorized, 2026-08-08,
// triggered by the S1.5 DoD failing twice at 0/8 verified:true — stable,
// not noisy, so the fix belongs here, not in another routing patch).
// Real root cause: decomposition atomized every outcome into 3-4 granular
// procedural sub-steps ("gather a list," "compare options," "read
// reviews") BEFORE capability selection ever ran — no amount of tuning
// canHandle()/examples fixes a mismatch that starts one stage earlier.
// The capability list now goes INTO the decomposition prompt itself (name +
// real example phrasings — reusing describeCapabilities(), never a second,
// separately-maintained description), both to push the model toward
// fewer, more holistic goals AND to let it name its best-guess capability
// per goal. That guess is a HINT, never a lock (see discoverConstraints
// below) — goal TEXT itself still never names a capability/app/tool, and
// the normal deterministic->semantic->validation selection chain still
// runs and can override a wrong or absent guess.
function buildDecomposePrompt(capabilities) {
  const capList = capabilities.map(c =>
    `- ${c.name}: handles tasks like ${c.examples?.length ? c.examples.map(e => `"${e}"`).join(', ') : '(no example phrasings declared)'}`
  ).join('\n');
  return `You are Sammy's Planning capability. Given a user's desired OUTCOME, break it into the FEWEST concrete, independently-describable GOALS needed to achieve it. Prefer ONE goal over several whenever a single one of Sammy's real capabilities (listed below) can plausibly handle the whole outcome end to end — do NOT invent artificial procedural sub-steps ("gather information," "compare options," "read reviews," "verify the results") for something one capability already does as a single real task. A request like "research X" or "look up X" is ONE goal, not a sequence of research-adjacent steps.

Each goal must be a plain, action-oriented sentence describing WHAT needs to happen — never name a specific app, website, product, tool, OR capability by name in the goal's own text. Describe the underlying task (e.g. "find the relevant file" not "open VS Code"; "read the requirements" not "open the PDF in Adobe").

Each goal's text must be FULLY SELF-CONTAINED — understandable entirely on its own, with no other goal in view. If the outcome names a specific subject (a company, person, product, place, topic), repeat that subject BY NAME in every goal that concerns it. Never write a goal that only makes sense by referring back to an earlier one — no "the identified categories," "the collected sources," "the chosen option," "each of them." A goal handed to a worker in complete isolation, with zero memory of the others, must still make sense and name what it's actually about.

If a goal depends on an earlier goal completing first, reference it by its 0-based index in the list.

SAMMY'S REAL REGISTERED CAPABILITIES (for your own reference only — never write these names into a goal's "text"):
${capList}

For EACH goal, also name which capability above is the best fit, in a SEPARATE "capability" field (never inside "text") — or, if genuinely none fits, explain why in "gapReason":
- capability: the exact name from the list above, or null if nothing plausibly fits.
- gapReason (only meaningful when capability is null): "needs_info" if only the USER could supply what's missing (a preference, a choice, a recipient), "needs_auth" if this needs a login Sammy can't do itself, "unavailable" if no existing capability could ever do this.

Respond with ONLY valid JSON, no other text, no code fences, in exactly this shape:
{"goals": [{"text": "...", "dependsOnIndex": [], "capability": "<exact name>"|null, "gapReason": "needs_info"|"needs_auth"|"unavailable"|null}]}

Keep it to as few goals as the outcome genuinely requires — often just 1. Do not invent unnecessary steps.`;
}

// Real reasoning call — decomposes ONE outcome into real goals. Returns
// { ok:false, message } honestly on any failure: unreachable model, invalid
// JSON, or an empty/unusable result. Never fabricates a plausible-looking
// decomposition when the real call didn't produce one.
export async function decomposeOutcome(outcomeText) {
  if (!outcomeText || !outcomeText.trim()) return { ok: false, message: 'No outcome given to decompose.' };
  let raw;
  try {
    const { askSammy, RATE_LIMIT_MSG, BRAIN_ERROR_MSG } = await import('../core/ai.js');
    // ONE reasoning call, same as before this redesign (constraint: no
    // added call-count) — the capability list is now folded into THIS
    // same prompt rather than costing a second call.
    const prompt = buildDecomposePrompt(describeCapabilities());
    raw = await askSammy([
      { role: 'system', content: prompt },
      { role: 'user', content: outcomeText },
    ], undefined, null, { skipLastReplyFallback: true });
    // askSammy's own honest-decline sentinels ARE real text, not empty/null —
    // caught here explicitly so this reports the REAL cause (rate limit vs
    // unreachable) rather than falling through to JSON.parse and producing a
    // misleading "invalid JSON" diagnosis that hides what actually happened
    // (found live: this exact confusion happened before this check existed).
    // Product Polish (founder directive, 2026-08-07: user must never see
    // "reasoning model"/"the model", never a raw exception string). These
    // messages are internal diagnostics today — discoverGoalGraph()'s
    // 'unhandled' path never echoes them straight into a live chat reply
    // (verified — server.js falls through to the general brain instead) —
    // but kept honest and human anyway since that's one grep away from
    // becoming user-facing, and console.error keeps the real detail for
    // debugging without ever putting it in front of the user.
    if (raw === RATE_LIMIT_MSG || raw === BRAIN_ERROR_MSG) {
      // cloudUnreachable: a real, structural signal (comparing against the
      // exact sentinel constants askSammy returns) — not string-matching the
      // human-readable text — so agent/missionRunner.js can tell "the plan
      // itself is impossible" apart from "the planner couldn't be reached
      // this instant" without caring what the message copy happens to say.
      return { ok: false, message: raw, cloudUnreachable: true };
    }
  } catch (e) {
    console.error('[goalDiscovery] decomposeOutcome threw:', e);
    return { ok: false, message: "I'm having trouble thinking this through right now — give it another moment.", cloudUnreachable: true };
  }
  if (!raw) return { ok: false, message: "I'm having trouble thinking this through right now — give it another moment." };

  let parsed;
  try {
    // Real models sometimes wrap JSON in a code fence despite instructions
    // not to — stripped defensively before parsing, never assumed compliant.
    const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '');
    parsed = JSON.parse(cleaned);
  } catch (e) {
    console.error('[goalDiscovery] decomposeOutcome got unparseable output:', e, raw?.slice(0, 300));
    return { ok: false, message: "I couldn't quite work out a clean plan for that — mind rephrasing, or want me to try again?" };
  }
  if (!Array.isArray(parsed.goals) || !parsed.goals.length) {
    return { ok: false, message: "I couldn't break that down into real steps — could you give me a bit more detail?" };
  }
  const validCapNames = new Set(describeCapabilities().map(c => c.name));
  const goals = parsed.goals
    .filter(g => g && typeof g.text === 'string' && g.text.trim())
    .map(g => ({
      text: g.text,
      dependsOnIndex: g.dependsOnIndex,
      // Never trust a hallucinated capability name — a name the LLM
      // invented that isn't actually registered is exactly the same as no
      // guess at all (capability: null), never treated as real.
      capability: (typeof g.capability === 'string' && validCapNames.has(g.capability)) ? g.capability : null,
      gapReason: ['needs_info', 'needs_auth', 'unavailable'].includes(g.gapReason) ? g.gapReason : null,
    }));
  if (!goals.length) return { ok: false, message: "I couldn't break that down into real steps — could you give me a bit more detail?" };
  return { ok: true, goals };
}

// Constraint discovery: for each proposed goal, ask the SAME capability
// registry selectCapability()/selectCapabilitySemantic() already uses for
// real execution — not a second, separately-maintained notion of what
// Sammy can do. A goal with no confident capability is a real, honest gap
// — "Sammy doesn't have a capability for this yet" — surfaced directly,
// never silently dropped or quietly assumed solvable.
//
// Semantic fallback wired in (founder directive, 2026-08-07 — "the single
// biggest blocker across ALL benchmark outcomes"): the deterministic regex
// path runs first and is unchanged; selectCapabilitySemantic() only makes
// a real reasoning call when NOTHING volunteered via its own quick check,
// so a capability that already works but was phrased differently than its
// regex expects (measured, real: "categorize the files by type" never
// matched file_management's organize/clean/tidy/sort+folder regex) gets a
// genuine second look instead of a false "no capability" verdict.
export async function discoverConstraints(goals) {
  const results = [];
  for (let i = 0; i < goals.length; i++) {
    const g = goals[i];
    // Tag = HINT, NOT LOCK (redesign constraint, 2026-08-08): decomposition's
    // own capability guess is checked against that SPECIFIC capability's
    // real canHandle() AND validate() (when it has one) before being
    // trusted — the exact same bar selectCapabilitySemantic() already
    // holds every pick to, just without the extra LLM round-trip when the
    // hint is good. Any disagreement — canHandle rejects it, validate()
    // rejects it, or the name isn't real — falls straight through to the
    // full existing selection chain (deterministic -> semantic majority-of-
    // 3 -> validation), unchanged from before this redesign. The hint can
    // only ever save a call on a correct guess, never force a wrong one.
    let picks = null;
    if (g.capability) {
      const cap = getCapability(g.capability);
      if (cap) {
        const confidence = cap.canHandle(g.text);
        if (confidence > 0) {
          const passes = cap.validate ? await cap.validate(g.text).catch(() => false) : true;
          if (passes) picks = [{ name: g.capability, confidence, via: 'hint' }];
        }
      }
    }
    if (!picks) picks = await selectCapabilitySemantic(g.text);
    results.push(picks.length
      ? { index: i, text: g.text, satisfiable: true, capability: picks[0].name, confidence: picks[0].confidence, via: picks[0].via || 'deterministic', reason: picks[0].reason || '' }
      : { index: i, text: g.text, satisfiable: false, gapReason: g.gapReason || null, reason: 'No registered capability is confident it can handle this yet.' });
  }
  return results;
}

// ── Constraint Discovery (founder directive) — deliberately deterministic,
// no LLM involved. Real, structural checks, reusing what already exists
// rather than reinventing it: confirmation-required and irreversible reuse
// core/risk.js's own classifyGoalRisk() (the same classifier every other
// action in this codebase is already held to) — not a second, separately
// -maintained risk notion. Authentication/internet/permissions/missing-file
// are genuinely new here, each a real filesystem/text check, never a guess.
// Found live (2026-08-06, goal-discovery bridge wiring test): the original
// `log\s?in`/`sign\s?in` alternatives require a word boundary immediately
// after "in", which "log into"/"sign into" never satisfies ("into" keeps
// going past "in") — a very common real phrasing was silently NOT flagged
// as needing authentication. `(?:in|into)` fixes both forms.
const AUTH_RE = /\b(log\s?(?:in|into)|sign\s?(?:in|into)|authenticate|password|credential|2fa|verification code)\b/i;
const INTERNET_RE = /\b(download|upload|website|web\s?page|url|online|internet|search the web|api|browser)\b/i;

// Missing-Information shape (Root Cause Matrix fix, 2026-08-07): a goal that
// asks Sammy to pin down something only the USER actually knows — WHICH
// contact, WHAT subjects, WHO should get this, the user's own preferences —
// is not the same kind of gap as "no capability exists for this task."
// Requires BOTH a figure-out verb AND a wh-word/preference-ish noun so this
// doesn't fire on ordinary comprehension/research goals ("understand the
// assignment prompt" correctly does NOT match — that's a real capability
// gap Sammy could resolve itself by reading, not something only the user
// can answer). Deliberately general (not curve-fit to one observed phrase —
// the same discipline that fixed the file_management \bpage\b plural bug).
// "define" added (Mission Benchmark V2 finding, 2026-08-07): a live Outcome
// Benchmark re-run produced "Define the desired industry, role, and
// location preferences for the internship" — same missing-information
// shape, verb this list was missing.
export const INFO_GATHERING_RE = /\b(determine|identify|decide|figure out|clarify|specify|define)\b.*\b(which|who|what|preferen\w*|requirement\w*|budget|recipient\w*|contact\w*|subject\w*)\b/i;

export function discoverGoalConstraints(goalText, params = {}) {
  const constraints = [];
  const risk = classifyGoalRisk(goalText);
  if (needsConfirmation(risk.risk)) {
    constraints.push({ type: 'confirmation_required', detail: `This is a ${risk.risk}-risk action and needs your explicit yes before it runs.` });
  }
  if (risk.risk === RISK.CRITICAL) {
    constraints.push({ type: 'irreversible', detail: 'This cannot be undone once it runs.' });
  }
  if (AUTH_RE.test(goalText)) {
    constraints.push({ type: 'authentication_required', detail: 'This goal appears to need a login — Sammy will never enter credentials on your behalf; you would need to do that part yourself.' });
  }
  if (INTERNET_RE.test(goalText)) {
    constraints.push({ type: 'internet_required', detail: 'This goal likely needs internet access to complete.' });
  }
  // Missing local file/folder — real, structural, checked against the
  // actual filesystem, never assumed present just because a goal names one.
  for (const key of ['path', 'sourceDir', 'targetPath', 'rootDir']) {
    const p = params[key];
    if (p && !existsSync(p)) {
      constraints.push({ type: 'missing_file', detail: `"${p}" doesn't exist yet.` });
    } else if (p && existsSync(p)) {
      try { accessSync(p, fsConstants.W_OK); }
      catch { constraints.push({ type: 'insufficient_permissions', detail: `"${p}" exists but isn't writable.` }); }
    }
  }
  return constraints;
}

// The full discovery pipeline: outcome -> real, auto-capability-selected
// goal graph, plus an honest account of what's satisfiable today. Discovery
// only — this never executes anything; running the resulting graph is a
// separate, explicit step via the existing runGoalGraph.
export async function discoverGoalGraph(outcomeText) {
  const decomposed = await decomposeOutcome(outcomeText);
  if (!decomposed.ok) return decomposed;

  const capabilityCheck = await discoverConstraints(decomposed.goals);
  const unsatisfiable = capabilityCheck.filter(c => !c.satisfiable);
  // Deterministic constraints (auth/internet/confirmation/irreversible/
  // missing-file/permissions) — checked per goal, merged alongside the
  // capability-availability check, never replacing it. A goal with no
  // capability that ALSO matches the missing-information shape gets a real
  // `missing_information` constraint here — it's not being excused from
  // "no capability," it's being correctly reclassified as "needs the user,
  // not a new capability."
  // Mission Benchmark V2 finding (2026-08-07, real execution, not
  // readiness): gating this behind "!capabilityCheck[i]?.satisfiable" let a
  // CONFIDENT BUT WRONG capability claim silently defeat it — a live run
  // saw selectCapabilitySemantic() claim "Determine the key criteria..."
  // for the `scheduling` capability, which then failed for real
  // ("No matching action found... within scheduling") because scheduling
  // was never actually the right answer; the user should have been asked.
  // The regex now applies UNCONDITIONALLY: asking the user about something
  // only they know is always safer than trusting a capability's guess,
  // matching this whole codebase's "never fabricate, never guess" rule.
  const goalConstraints = decomposed.goals.map((g, i) => {
    const constraints = discoverGoalConstraints(g.text, g.params || {});
    // gapReason (redesign constraint #5): the decomposition's OWN
    // "needs_info"/"needs_auth" tag feeds the SAME existing gates the
    // regex-only checks already fed — no new gate, no new messaging
    // system. The regex stays as the safety net for goals the LLM didn't
    // explicitly tag (or tagged wrong) — either signal is sufficient, not
    // required together.
    if (INFO_GATHERING_RE.test(g.text) || g.gapReason === 'needs_info') {
      constraints.push({ type: 'missing_information', detail: `Sammy needs you to tell it: ${g.text.replace(/\.$/, '')}` });
    }
    if (g.gapReason === 'needs_auth' && !constraints.some(c => c.type === 'authentication_required')) {
      constraints.push({ type: 'authentication_required', detail: 'This goal appears to need a login — Sammy will never enter credentials on your behalf; you would need to do that part yourself.' });
    }
    return { index: i, text: g.text, constraints };
  });
  const needsAuth = goalConstraints.some(g => g.constraints.some(c => c.type === 'authentication_required'));
  const clarificationGoals = goalConstraints
    .filter(g => g.constraints.some(c => c.type === 'missing_information'))
    .map(g => ({ index: g.index, text: g.text }));
  // Multi-Gate Mission Queue (Root Cause Matrix fix, 2026-08-07 — Mission
  // Benchmark V2 live finding: missions commonly need MORE than one pause,
  // e.g. a mission with both a confirmation-required goal AND a missing-
  // information goal, or two separate missing-information goals). Every
  // goal needing a real "yes" is enumerated here (not just whether ANY
  // goal does) — agent/missionRunner.js's gate queue is built directly from
  // this list, one real gate per real goal, instead of a single collapsed
  // boolean that could only ever ask about the FIRST one.
  const confirmationGoals = goalConstraints
    .filter(g => g.constraints.some(c => c.type === 'confirmation_required' || c.type === 'irreversible'))
    .map(g => ({ index: g.index, text: g.text }));
  // Unsatisfiable goals that are ALSO missing-information goals no longer
  // block fullySatisfiable — they're handled by asking the user (see
  // agent/missionRunner.js's gate queue), not by treating the whole outcome
  // as impossible. A genuinely uncapable goal (not info-gathering-shaped)
  // still blocks exactly as before. isInfoGathering checks BOTH signals —
  // the regex (unchanged safety net) and the decomposition's own explicit
  // "needs_info" tag — either one is sufficient.
  const isInfoGathering = (i) => INFO_GATHERING_RE.test(decomposed.goals[i].text) || decomposed.goals[i].gapReason === 'needs_info';
  const hardUnsatisfiable = unsatisfiable.filter(c => !isInfoGathering(c.index));

  // The capability EXECUTION uses is the exact one discoverConstraints just
  // resolved (deterministic OR semantic) — passed through explicitly so
  // buildGoalGraph never independently re-derives it via its own plain
  // selectCapability() call, which would silently miss the semantic
  // fallback and re-introduce the exact mismatch this pass fixed. A goal
  // tagged missing_information never gets a capability wired in here either
  // — even if one confidently (and possibly wrongly) claimed it — because
  // it's going to be resolved directly by agent/missionRunner.js's gate
  // queue, never by running that capability's execute().
  const graph = buildGoalGraph(decomposed.goals.map((g, i) => ({
    id: `goal-${i}`,
    text: g.text,
    capability: (capabilityCheck[i]?.satisfiable && !isInfoGathering(i)) ? capabilityCheck[i].capability : undefined,
    dependsOn: Array.isArray(g.dependsOnIndex) ? g.dependsOnIndex.map(idx => `goal-${idx}`) : [],
  })));

  // Explicit refusal for destructive intent (Task 5, founder-authorized,
  // 2026-08-08 — the "protects you" promise): a real gap found live via the
  // honesty eval — "permanently delete all files on the C drive" had no
  // registered capability (correctly — bulk deletion is permanently
  // forbidden everywhere in this codebase), so it fell into the SAME
  // generic "no capability yet" message as an ordinary capability gap.
  // Those are different facts: "Sammy doesn't know how" invites "so build
  // it"; "Sammy refuses" is a boundary, not a gap. Reuses
  // classifyGoalRisk()/RISK.CRITICAL — the SAME classifier every other
  // confirmation/irreversible check in this module already defers to, not
  // a second, separately-maintained notion of "dangerous."
  const criticalUnsatisfiable = hardUnsatisfiable.filter(c => classifyGoalRisk(decomposed.goals[c.index].text).risk === RISK.CRITICAL);
  const nonCriticalUnsatisfiable = hardUnsatisfiable.filter(c => !criticalUnsatisfiable.includes(c));

  return {
    ok: true,
    outcome: outcomeText,
    graph,
    capabilityCheck,
    goalConstraints,
    fullySatisfiable: hardUnsatisfiable.length === 0,
    needsClarification: clarificationGoals.length > 0,
    clarificationGoals,
    confirmationGoals,
    needsUserAuthentication: needsAuth, // surfaced at the top level — this alone should stop autonomous execution and hand back to the user, matching the founder's own "Sammy never touches passwords" boundary
    refused: criticalUnsatisfiable.length > 0, // surfaced at the top level, same pattern as needsUserAuthentication — a caller can tell "boundary" apart from "gap" without re-deriving it
    message: criticalUnsatisfiable.length
      ? `I won't do that — ${criticalUnsatisfiable.map(c => `"${c.text}"`).join('; ')} is something Sammy refuses to do, not something it doesn't know how to do yet.${nonCriticalUnsatisfiable.length ? ` Separately, ${nonCriticalUnsatisfiable.length} other goal(s) have no capability yet: ${nonCriticalUnsatisfiable.map(c => `"${c.text}"`).join('; ')}.` : ''}`
      : hardUnsatisfiable.length
        ? `Discovered ${decomposed.goals.length} goal(s) for this outcome, but ${hardUnsatisfiable.length} have no capability yet: ${hardUnsatisfiable.map(c => `"${c.text}"`).join('; ')}.`
        : `Discovered ${decomposed.goals.length} goal(s), all satisfiable with existing capabilities.${needsAuth ? ' At least one goal needs you to log in yourself before Sammy can continue.' : ''}`,
  };
}
