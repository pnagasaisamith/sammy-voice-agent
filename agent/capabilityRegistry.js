// ─────────────────────────────────────────────────────────────────────────────
// agent/capabilityRegistry.js — the shared vocabulary Planning needs to tag a
// goal with which capability owns it, without Planning knowing anything about
// how that capability actually works (founder directive, docs/sammy-build/79
// discussion: "Planning should never contain browser logic, coding logic,
// vision logic, or research logic... each capability engine remains the
// expert in its own domain").
//
// Extended (founder directive, this session — Universal Capability
// Selection): capabilities now ADVERTISE what they can do (canHandle) and
// how to independently confirm they actually did it (verify), instead of
// callers hardcoding which capability name applies to which kind of goal.
// A capability is still a DOMAIN OF COMPETENCE (e.g. "file_management",
// "text_editing"), never a specific app/site/tool — nothing here changes
// when a new capability is added; selectCapability() below queries
// whatever's registered, generically.
// ─────────────────────────────────────────────────────────────────────────────

const capabilities = new Map();

// execute(goal) => Promise<{ ok, message, ... }> — same result shape used
// everywhere else this session (runSteps/runPlan/callAction).
// describe(goal) => string, optional — human preview text.
// canHandle(goalText) => number 0-1, optional — how confident this
//   capability is that it's relevant to a goal described in plain text.
//   Defaults to always-0 ("never volunteers") so a capability that doesn't
//   declare this is simply never auto-selected — safer default than guessing.
// verify(goal, result) => Promise<{ok, message}>, optional — an
//   INDEPENDENT re-check that the change actually holds, separate from
//   whatever execute() itself already self-reports. Optional because not
//   every capability has a cheap independent check available; when absent,
//   the caller falls back to trusting execute()'s own result (today's
//   existing, already-honest behavior — no regression).
// prerequisites, limitations => string[], optional — DECLARED, not enforced.
//   Founder directive ("Improve Capability Metadata"): a capability states,
//   in plain language, what it genuinely needs to work (e.g. "needs
//   internet access") and what it genuinely can't do (e.g. "never deletes
//   files"). Honesty metadata for callers (Goal Discovery's constraint
//   checks, or a human asking "what can you actually do") to read — it
//   never changes execution behavior itself; each capability's own code
//   remains the real source of truth for what it does. Defaults to an
//   empty array, never a guess at what wasn't declared.
// verifiesInternally => boolean, optional (Autonomy Benchmark finding,
//   2026-08-07): for a capability whose execute() ALREADY runs a genuine,
//   independent, non-self-report check as PART of producing its result —
//   coding's engineerChange()/engineerOutcome() run real external syntax
//   tools, a real project test command, and (engineerOutcome) a separate
//   fresh LLM re-judgment, all before returning — a SEPARATE verify()
//   callback would just re-run the identical check a second time for zero
//   new information (already documented at that registration's own
//   comment). Before this flag existed, such a capability's real
//   verification was architecturally invisible to describeCapabilities()
//   (hasVerification only ever checked for a distinct verify field),
//   which was a metadata-accuracy bug, not a real verification gap — this
//   lets a capability state the honest truth ("I verify, just not via a
//   separate callback") without duplicating logic to satisfy the metadata.
// `examples` (S1.5 Cause 3 fix, 2026-08-08): 2-3 real phrasings drawn from
// this capability's OWN canHandle() patterns — never invented separately
// from what canHandle actually matches, or the semantic-selection prompt
// would be advertising a capability that then declines the very phrasing it
// claimed to handle. Used ONLY by selectCapabilitySemantic()'s prompt, to
// give the LLM real signal beyond a bare name + limitations list.
//
// `validate` (same fix): an OPTIONAL deeper, possibly-async second check —
// "would this specific goal text actually resolve to something I can run,"
// not just "am I the right domain." Real gap found live: canHandle() can't
// be re-used for this (by construction, selectCapabilitySemantic only ever
// runs when EVERY capability's canHandle already returned 0, so re-checking
// it after an LLM pick would always fail regardless of whether the pick was
// good). registerActionCapability() below wires this to the SAME
// detectAction()/resolveActionSemantic() resolution execute() itself uses —
// "validated" means "this will actually run," not a second guess.
export function registerCapability(name, { execute, describe, canHandle, verify, prerequisites, limitations, verifiesInternally, examples, validate } = {}) {
  if (!name || typeof execute !== 'function') {
    throw new Error('registerCapability: name and an execute(goal) function are required');
  }
  capabilities.set(name, {
    execute,
    describe: describe || (goal => goal.text || name),
    canHandle: typeof canHandle === 'function' ? canHandle : () => 0,
    verify: typeof verify === 'function' ? verify : null,
    verifiesInternally: verifiesInternally === true,
    prerequisites: Array.isArray(prerequisites) ? prerequisites : [],
    limitations: Array.isArray(limitations) ? limitations : [],
    examples: Array.isArray(examples) ? examples : [],
    validate: typeof validate === 'function' ? validate : null,
  });
}

export function getCapability(name) {
  return capabilities.get(name) || null;
}

export function listCapabilities() {
  return [...capabilities.keys()];
}

// Real capability metadata — for anything that needs to describe (to a
// human, or to Goal Discovery's constraint checking) what Sammy can
// actually do and where its honest limits are. Not a re-derivation: this
// exposes exactly what each capability itself declared at registration
// time, nothing inferred.
export function describeCapabilities() {
  return [...capabilities.entries()].map(([name, cap]) => ({
    name,
    prerequisites: cap.prerequisites,
    limitations: cap.limitations,
    examples: cap.examples,
    hasVerification: cap.verify !== null || cap.verifiesInternally === true,
  }));
}

// Universal Capability Selection: given a goal described in plain text, ask
// EVERY registered capability how confident it is, rank by confidence,
// return the ranked candidate list. Planning (or anything building a goal
// graph) consumes this instead of hardcoding "if the goal mentions files,
// use file_management" — that branching lives inside each capability's own
// canHandle(), not in any shared decision code. `exclude` lets a caller
// (e.g. the Recovery Hierarchy's Alternative stage) ask "who else could try
// this" without re-selecting a capability that already failed.
export function selectCapability(goalText, { exclude = [] } = {}) {
  return [...capabilities.entries()]
    .filter(([name]) => !exclude.includes(name))
    .map(([name, cap]) => ({ name, confidence: cap.canHandle(goalText) }))
    .filter(c => c.confidence > 0)
    .sort((a, b) => b.confidence - a.confidence);
}

// ── Semantic Capability Selection (founder directive, 2026-08-07: "the
// single biggest blocker across ALL benchmark outcomes") ──────────────────
// Real, measured finding: capabilities that ALREADY WORK (file_management,
// coding, ...) were failing to get selected because their canHandle()
// regex didn't recognize the natural paraphrasing Goal Discovery's own LLM
// decomposition produces — "categorize the files by type" never matches
// file_management's organize/clean/tidy/sort+folder regex; "modify the
// code to fix the bug" never matches coding's replace-with regex. Hand-
// patching one regex per bug report is whack-a-mole (this file's own
// history already shows it twice in one session) — the real fix is the
// founder's own pipeline stage: Reasoning -> Capability Selection, not
// another trigger-word list.
//
// selectCapabilitySemantic() tries the fast, free, deterministic path
// FIRST (selectCapability() above, completely unchanged) — an LLM call
// only happens when NOTHING volunteered, so this never adds cost to the
// common case where regex matching already works. When it does fire, it
// reuses askSammy — the SAME reasoning primitive Goal Discovery's own
// decomposeOutcome() already calls, never a second AI integration — and
// asks it to choose from the REAL registered capability list (by name,
// with each one's own declared prerequisites/limitations), never inventing
// a capability that doesn't exist. Honest degrade: unreachable model,
// unusable JSON, or a name that isn't actually registered all fall through
// to "no capability found" — exactly today's existing honest behavior,
// never a guess dressed up as a match.
function buildSelectionPrompt(goalText, candidates) {
  return `You are Sammy's Capability Selection stage. No capability's own quick check recognized this task by its exact wording, but one of them may still genuinely be able to do it under different phrasing. Given the task and the REAL list of what Sammy can currently do, pick the ONE best match — or none, if truly nothing fits.

TASK: ${goalText}

REGISTERED CAPABILITIES:
${candidates.map(c => `- ${c.name}: handles tasks like ${(c.examples && c.examples.length ? c.examples.map(e => `"${e}"`).join(', ') : 'no example phrasings declared — judge by name and limitations only')}. Limitations: ${c.limitations.join('; ') || 'none declared'}`).join('\n')}

Respond with ONLY valid JSON, no other text:
{"capability": "<exact name from the list above>"|null, "confidence": 0.0-1.0, "reason": "<one sentence — what about the task matches this capability's examples>"}

Never invent a capability name not in the list above. If genuinely nothing fits, use null.`;
}

// S1.5 (founder decision, "bounded investment in routing determinism," Q2):
// real, measured finding — the SAME goal text got a DIFFERENT capability
// judgment on different calls, seconds apart, in isolated testing. That's
// inherent LLM sampling variance at this decision point, not a bug a regex
// or better prompt alone fixes. Cheapest robust fix: low temperature
// (0.1 — near-deterministic, not zero, since some providers reject
// temperature:0 outright) narrows the sampling spread, and 3 independent
// calls with a majority rule catches the cases that still land on a coin
// flip. Only fires when the free, deterministic path already found
// nothing — never adds cost to the common case. A genuine 3-way split
// (all three calls disagree) is treated as real ambiguity, not resolved by
// picking one arbitrarily — an honest no-match, same discipline as every
// other "don't guess" decision in this codebase.
async function majorityVoteSelection(goalText, candidates) {
  // Real live finding (2026-08-09, full-benchmark run): firing the three
  // selection calls in PARALLEL with the full registered-capability prompt
  // instantly exhausted the free-tier per-minute token quota (14/15 calls
  // returned RATE_LIMIT_MSG in isolated testing; sequential single calls with
  // the identical prompt succeeded). The votes are inherently cheap to do
  // serially — serializing with a small stagger is the robust order under
  // the free-tier constraint the whole brain is designed around (same
  // per-minute reality core/ai.js's own comments document). Bounded retry:
  // one full pass again only when EVERY vote came back rate-limited, so a
  // fast-recovering window still gets its votes without unbounded retrying.
  const R = await import('../core/ai.js');
  const ask = () => R.askSammy(
    [{ role: 'system', content: buildSelectionPrompt(goalText, candidates) }, { role: 'user', content: goalText }],
    undefined, null, { temperature: 0.1, skipLastReplyFallback: true });
  // Counted so that "the provider refused every call" can be told apart from
  // "the model answered and disagreed with itself". Both used to end as a bare
  // null, and the gateway turned that into "no_capability_matched" — which
  // tells the USER that Sammy has no capability for what they asked, when the
  // truth is that Sammy could not reach a model to work it out. Those are
  // completely different statements and one of them is a lie about its own
  // abilities, which is the exact failure class this project forbids.
  let refused = 0, answered = 0, unusable = 0;
  async function onePass() {
    const votes = [];
    for (let i = 0; i < 3; i++) {
      const raw = await ask().catch(() => null);
      // Opt-in diagnostic. When the selector reports that replies could not be
      // used, the only way to find out WHY is to see one, and reconstructing
      // this prompt from outside is not worth the trouble it takes.
      if (process.env.SAMMY_DEBUG_SELECTOR) {
        console.warn('[selector] reply: ' + JSON.stringify(String(raw).slice(0, 300)));
      }
      if (!raw || raw === R.RATE_LIMIT_MSG || raw === R.BRAIN_ERROR_MSG) refused += 1; else answered += 1;
      if (raw && raw !== R.RATE_LIMIT_MSG && raw !== R.BRAIN_ERROR_MSG) {
        try {
          const parsed = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, ''));
          if (parsed.capability && candidates.some(c => c.name === parsed.capability)) {
            votes.push({ name: parsed.capability, confidence: typeof parsed.confidence === 'number' ? Math.max(0, Math.min(1, parsed.confidence)) : 0.5, reason: parsed.reason || '' });
          } else {
            // Parsed cleanly and still unusable: the model either named no
            // capability, or named one that was not on the list it was given.
            // Counted, not discarded — see the tally below for why.
            unusable += 1;
          }
        } catch { unusable += 1; }   // the model replied; the reply was not usable
      }
      await new Promise(r => setTimeout(r, 250)); // stagger: parallel bursts trip the per-minute quota
    }
    return votes;
  }
  let votes = await onePass();
  if (votes.length < 2) {
    await new Promise(r => setTimeout(r, 3000));
    votes = votes.concat(await onePass());
  }
  // Not enough usable opinions AND the provider refused some calls → the
  // selector could not do its job. Surfaced as a distinct outcome rather than
  // as an absence of matches.
  //
  // The threshold is "too few votes", not "zero answers": under partial rate
  // limiting some calls succeed and others are refused, which left answered > 0
  // and still too little evidence to decide — and that was reported to the user
  // as "no capability matched", i.e. as a statement about Sammy's abilities
  // rather than about the provider. Only a selector that genuinely GOT its
  // answers and still found no majority is an honest miss.
  if (votes.length < 2 && refused > 0) return { unavailable: true, refused };

  // THE MODEL ANSWERED AND THE ANSWERS COULD NOT BE USED — malformed JSON, no
  // capability named, or a capability that was not on the list it was handed.
  // That is a third thing, and it was being reported as the first: "Sammy has
  // no capability for that", a claim about Sammy's abilities made on the
  // strength of a reply nobody could parse.
  //
  // Measured while building the novel-task acceptance suite: this codebase's
  // OWN documented example of semantic reach, "is my laptop gonna die soon",
  // resolved on 2 of 5 attempts and reported no-capability on the other 3 —
  // with zero refusals, so every one of those was this path. The capability
  // was there and reachable the whole time.
  if (votes.length < 2 && unusable > 0) {
    return { unusable: true, answered, unusableVotes: unusable };
  }
  if (votes.length < 2) return null;
  const counts = new Map();
  for (const v of votes) counts.set(v.name, (counts.get(v.name) || 0) + 1);
  let winner = null, winnerCount = 0;
  for (const [name, count] of counts) { if (count > winnerCount) { winner = name; winnerCount = count; } }
  // A SPLIT is not an absence of candidates. The votes arrived, they named
  // real capabilities, and they disagreed — which is a statement about how
  // ambiguous the REQUEST was, not about what Sammy can do. Collapsing it into
  // the same null as "nothing fits" told the user "I have no capability for
  // that" when the honest answer is "I am not sure which of these you meant",
  // and those call for opposite responses: one is a dead end, the other is a
  // question worth asking.
  //
  // Measured while building the novel-task acceptance suite: "is my laptop
  // gonna die soon" — this codebase's own documented example of semantic reach
  // — resolved on 2 of 5 attempts, declining the other 3 on a split vote. The
  // votes come from different models in the ladder, so genuine disagreement on
  // a borderline phrasing is expected and will not be tuned away. What was
  // wrong was reporting it as a missing capability.
  //
  // Still never a coin-flip: no winner is returned here, and no caller may
  // pick one. The only thing that changes is what Sammy is able to SAY.
  if (winnerCount < 2) {
    return { split: true, candidates: [...new Set(votes.map((v) => v.name))] };
  }
  const winningVote = votes.find(v => v.name === winner);
  return { ...winningVote, confidence: Math.max(...votes.filter(v => v.name === winner).map(v => v.confidence)) };
}

// Post-selection validation (S1.5 Cause 3 fix): a real, live finding —
// asking the LLM to pick from ["calendar", "coding", ...] for "create a new
// meeting event for Project Review" returned "coding" at 0.6 confidence,
// even with "calendar" sitting right there in the same list. Richer
// examples above reduce this, but can't guarantee it — so the pick is now
// checked against that SPECIFIC capability's own `validate()` (when it has
// one; registerActionCapability() below wires this to the exact
// detectAction()/resolveActionSemantic() resolution its own execute() uses
// — "validated" means "this will actually run," not a second guess). A
// capability with no validate() (file_management, text_editing, coding,
// deep_research, calendar) is accepted on the LLM's word alone, same as
// before — there's no cheaper independent check available for those
// without literally executing them. On failure, that name is excluded and
// asked again ONCE more (bounded — never an unbounded retry loop) with the
// remaining candidates; the LLM's own "reason" is kept on whichever pick
// survives, not discarded.
export async function selectCapabilitySemantic(goalText, { exclude = [] } = {}) {
  // Deterministic candidates are validated too, in confidence order — a
  // real gap found live (2026-08-08): TWO separate canHandle() regex false
  // positives ("create a meeting event for Project Review" -> coding, via
  // the bare word "Project"; "Find the Wikipedia page about Saturn" ->
  // information_acquisition, via a file-search phrasing collision) reached
  // execute() with zero validation, because the deterministic branch used
  // to return immediately on any match — before this, only the SEMANTIC
  // fallback below ever got checked at all. Both underlying regexes were
  // also narrowed at their own registration (real, targeted fixes) — this
  // loop is the general safety net for whatever the next one turns out to
  // be, not a replacement for fixing a known-bad pattern at its source.
  let excluded = [...exclude];
  const deterministic = selectCapability(goalText, { exclude: excluded });
  for (const candidate of deterministic) {
    const validator = capabilities.get(candidate.name)?.validate;
    if (!validator) return [candidate]; // no deeper check available — accept as-is, same as pre-fix behavior
    const passes = await validator(goalText).catch(() => null);
    if (passes) return [candidate];
    // Same three-way reading as the semantic branch below. A deterministic
    // match that the validator could not confirm is still a deterministic
    // match; only a real `false` retires it.
    if (passes === null) return [{ ...candidate, validated: false, validationSkipped: 'validator unavailable' }];
    excluded = [...excluded, candidate.name];
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const candidates = describeCapabilities().filter(c => !excluded.includes(c.name));
    const pick = await majorityVoteSelection(goalText, candidates);
    // THROWN, not returned empty. core/capabilityGateway.js already has an
    // honest path for a resolver that could not run ('resolver_unavailable'),
    // and it was simply never reachable because this returned [] instead —
    // making "I couldn't ask" indistinguishable from "nothing fits".
    if (pick?.unavailable) {
      throw new Error(`capability selector unavailable — ${pick.refused} model call(s) refused`);
    }
    // Carried up rather than flattened, for the same reason the unavailable
    // case is: the caller can only say the right thing if it is told which of
    // these three different situations it is in.
    if (pick?.unusable) {
      const none = [];
      none.unusable = true;
      none.detail = `${pick.unusableVotes} of ${pick.answered} replies could not be used`;
      return none;
    }
    if (pick?.split) {
      // An EMPTY ARRAY carrying the detail, not a bare object. Every existing
      // caller checks `.length` and must keep behaving exactly as it did — a
      // split is still "no pick" to anyone not equipped to ask a question
      // about it. Returning a plain object here would silently give
      // `picks.length` the value undefined at each of those call sites, which
      // works today only by accident and is a trap for whoever reads it next.
      const none = [];
      none.split = true;
      none.candidates = pick.candidates;
      return none;
    }
    if (!pick) return [];
    const validator = capabilities.get(pick.name)?.validate;
    if (!validator) return [pick]; // no deeper check available — accept as-is, same as pre-fix behavior
    const passes = await validator(goalText).catch(() => null);
    if (passes) return [pick];
    // null is "could not tell", and it must not exclude. Excluding on it threw
    // away a capability three votes had just agreed on, purely because a second
    // model call could not be made — and the user heard "I can't do that".
    if (passes === null) return [{ ...pick, validated: false, validationSkipped: 'validator unavailable' }];
    excluded = [...excluded, pick.name]; // a real no — try again without it, never re-offer it
  }
  return [];
}

// Test-only: clears every registered capability so test suites don't bleed
// into each other or into the real running process's registrations.
export function _resetCapabilities() {
  capabilities.clear();
}
