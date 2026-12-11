// ── Proactive decision engine — when to speak, ask, wait, or stay silent ────
// The difference between "the best proactive" and annoying spam is a real
// decision every time, not a fixed timer. Given a candidate intervention and
// the current context, this scores it and returns one of four verdicts:
//
//   SPEAK   — surface it now, as a statement/nudge.
//   ASK     — surface it now, but as a question (Sammy isn't sure it's wanted).
//   WAIT    — hold it; it's real but now isn't the moment (bundle into a briefing).
//   SILENT  — drop it; not worth an interruption at all.
//
// Pure and ₹0 — no LLM, no network, fully unit-testable. Silence is a
// first-class valid outcome, not a failure.
export const VERDICT = { SPEAK: 'speak', ASK: 'ask', WAIT: 'wait', SILENT: 'silent' };

// Quiet hours default; a real user preference overrides via ctx.quietHours.
const DEFAULT_QUIET_START = 23; // 11pm
const DEFAULT_QUIET_END = 7;    // 7am

function inQuietHours(hour, ctx) {
  const start = ctx.quietHours?.start ?? DEFAULT_QUIET_START;
  const end = ctx.quietHours?.end ?? DEFAULT_QUIET_END;
  // Window can wrap midnight (23 → 7).
  return start > end ? (hour >= start || hour < end) : (hour >= start && hour < end);
}

// candidate: {
//   key,                unique id for dedup (required)
//   relevance,          0..1  how relevant to what the user cares about NOW
//   urgency,            0..1  how time-sensitive (deadline tonight = high)
//   confidence,         0..1  how sure Sammy is the underlying signal is real
//   value,              0..1  expected usefulness if surfaced
//   interruptionCost,   0..1  how disruptive interrupting right now would be
//   canWaitForBriefing, bool  is this fine to bundle into the next briefing?
// }
// ctx: {
//   hour,               0..23 current local hour (defaults to now)
//   mode,               'quiet'|'balanced'|'active'|'guardian'  user's proactivity level
//   alreadyFired,       Set<key> or array — keys surfaced recently (dedup)
//   recentInterruptions,number  how many proactive messages sent recently
//   quietHours,         { start, end }
//   userBusy,           bool  user is in a focus/do-not-disturb state
// }
export function scoreIntervention(candidate, ctx = {}) {
  const c = candidate || {};
  const hour = ctx.hour ?? new Date().getHours();
  const mode = ctx.mode || 'balanced';
  const fired = ctx.alreadyFired instanceof Set ? ctx.alreadyFired : new Set(ctx.alreadyFired || []);
  const reasons = [];

  if (!c.key) return { verdict: VERDICT.SILENT, score: 0, reasons: ['no_key'] };

  // Hard gates — these force SILENT regardless of score.
  if (fired.has(c.key)) return { verdict: VERDICT.SILENT, score: 0, reasons: ['already_surfaced'] };
  if (mode === 'quiet' && (c.urgency ?? 0) < 0.9) {
    return { verdict: VERDICT.SILENT, score: 0, reasons: ['quiet_mode_non_urgent'] };
  }
  // Systematic defect audit (BUG-014): real gap found by tracing, not just
  // threading ctx.userBusy through — every real candidate in this codebase
  // (insights/proactiveEngine.js, server.js's pushNudge) ALWAYS sets its own
  // explicit interruptionCost, so the old `c.interruptionCost ?? (userBusy
  // ? 0.7 : 0.3)` fallback below could NEVER actually apply in practice —
  // userBusy would have been silently threaded through with zero real
  // effect on any live nudge decision. "A proactive task must never
  // randomly interrupt a foreground task" is an absolute, not a
  // score-dependent preference, so this is a hard gate exactly like the
  // two above, not another weighted input — the same class of bug the
  // "cancelled task must not continue physical control" fix addressed.
  if (ctx.userBusy) return { verdict: VERDICT.SILENT, score: 0, reasons: ['user_busy_mission_active'] };

  // Quiet hours: only a genuinely urgent, high-confidence signal breaks through;
  // everything else waits for morning.
  const quiet = inQuietHours(hour, ctx);
  if (quiet && !((c.urgency ?? 0) >= 0.85 && (c.confidence ?? 0) >= 0.7)) {
    return { verdict: VERDICT.WAIT, score: 0, reasons: ['quiet_hours_deferred'] };
  }

  // Weighted value score. Relevance, urgency, value, confidence push up;
  // interruption cost and recent-interruption fatigue push down.
  const relevance = clamp(c.relevance);
  const urgency = clamp(c.urgency);
  const confidence = clamp(c.confidence);
  const value = clamp(c.value ?? c.relevance);
  // ctx.userBusy already returned SILENT above (hard gate) when true, so
  // this default only ever applies in the not-busy case now.
  const interruptionCost = clamp(c.interruptionCost ?? 0.3);

  // Interruption fatigue: each recent proactive message makes the next one
  // cost more (diminishing willingness to interrupt).
  const fatigue = Math.min(0.5, (ctx.recentInterruptions || 0) * 0.15);

  const modeBoost = { quiet: -0.2, balanced: 0, active: 0.1, guardian: 0.2 }[mode] ?? 0;

  let score =
    0.30 * relevance +
    0.30 * urgency +
    0.20 * value +
    0.20 * confidence -
    0.35 * interruptionCost -
    fatigue +
    modeBoost;
  score = Math.max(0, Math.min(1, score));

  reasons.push(`score=${score.toFixed(2)}`, `mode=${mode}`, quiet ? 'quiet_override' : 'active_hours');

  // Confidence too low to assert → if it clears the bar at all, ASK rather
  // than SPEAK (Sammy checks instead of presuming).
  const lowConfidence = confidence < 0.55;

  // Thresholds. A candidate that can wait for a briefing and isn't urgent is
  // held even if it scores moderately — that's the anti-spam discipline.
  if (score >= 0.55 && urgency >= 0.75) {
    return { verdict: lowConfidence ? VERDICT.ASK : VERDICT.SPEAK, score, reasons };
  }
  if (score >= 0.5) {
    if (c.canWaitForBriefing && urgency < 0.6) {
      return { verdict: VERDICT.WAIT, score, reasons: [...reasons, 'bundled_to_briefing'] };
    }
    return { verdict: lowConfidence ? VERDICT.ASK : VERDICT.SPEAK, score, reasons };
  }
  if (score >= 0.3 && c.canWaitForBriefing) {
    return { verdict: VERDICT.WAIT, score, reasons: [...reasons, 'low_score_deferred'] };
  }
  return { verdict: VERDICT.SILENT, score, reasons: [...reasons, 'below_threshold'] };
}

function clamp(v) { return Math.max(0, Math.min(1, Number(v) || 0)); }
