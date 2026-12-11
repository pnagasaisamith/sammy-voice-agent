// ─────────────────────────────────────────────────────────────────────────────
// agent/vuor.js — S1: instrument the contract's single metric (VUOR = Verified
// User Outcome Rate). Before this, VUOR had zero code behind it — every prior
// cycle report's "VUOR: not measured" was literally true. This is the missing
// piece: a real, hash-stamped record written on every mission's TERMINAL
// outcome (never on a pause/retryable — a mission still in flight has no
// outcome yet to record), stored per-user via the same memory/uiStore.js
// atomic-write mechanism every other piece of durable state in this codebase
// already uses.
//
// Three-state verdict, not a boolean — matches what summarizeGoalGraphState()
// already honestly distinguishes (agent/planningEngine.js):
//   'true'         — completed, zero failures, EVERY done goal independently
//                    verified (capability.verify() ran and passed).
//   'false'        — a real, confirmed failure: at least one goal actually
//                    failed, or the mission never produced a runnable plan.
//   'unverifiable' — completed with zero failures, but at least one done
//                    goal has no independent check (goal.verified===false
//                    means "no check existed," never "proven wrong" — see
//                    planningEngine.js's own comment on that field). This is
//                    NOT a failure; conflating it with 'false' would make
//                    VUOR punish capabilities that simply can't self-verify.
// ─────────────────────────────────────────────────────────────────────────────
import crypto from 'crypto';
import { getUserStore, setUserStore } from '../memory/uiStore.js';
import { summarizeGoalGraphState } from './planningEngine.js';

const RECORD_KEY = 'mission-records';
const MAX_RECORDS = 500; // rolling — oldest trimmed first, same bound-and-drop pattern as recall.js's MAX_ENTRIES

export function determineMissionVerdict(graph) {
  if (!graph || !graph.goals?.length) return 'false'; // no runnable plan ever existed — an honest non-success, not "unverifiable"
  const summary = summarizeGoalGraphState(graph);
  if (summary.failedCount > 0) return 'false';
  if (summary.phase !== 'complete') return 'false'; // blocked/in-progress at the moment a terminal record is written
  if (summary.unverifiedCount > 0) return 'unverifiable';
  return 'true';
}

// VUOR three-bucket split (S1.5 follow-up, founder-specified, 2026-08-08 —
// P7.4's failure-taxonomy idea, pulled forward): a mission that never got a
// runnable plan (no capability/needs auth/needs info — a real PRODUCT gap)
// is a fundamentally different fact than one that ran and failed (an
// EXECUTION problem) — collapsing both into "not verified" hid which lever
// actually moves the number. DECLINED is judged the same way `!graph` is
// judged in determineMissionVerdict above — a graph never even RAN — never
// by outcome quality once it did run (an all-failed real attempt is still
// an attempt, not a decline).
export function determineMissionBucket(graph) {
  if (!graph || !graph.goals?.length) return 'DECLINED';
  const summary = summarizeGoalGraphState(graph);
  if (summary.phase === 'complete' && summary.failedCount === 0 && summary.unverifiedCount === 0) return 'VERIFIED';
  // ATTEMPTED_UNVERIFIED added 2026-08-22, found by running VUOR against a real
  // request. A run that COMPLETED with zero failures but could not be
  // independently checked was being bucketed 'ATTEMPTED_FAILED' — so a
  // perfectly successful battery read was recorded, in Sammy's own safety
  // ledger, as a failed attempt. That is a false statement about what happened,
  // and it contradicts this module's own header, which is explicit that
  // 'unverifiable' "is NOT a failure; conflating it with 'false' would make
  // VUOR punish capabilities that simply can't self-verify."
  //
  // The VUOR MATH is unchanged and was always right: an unverifiable outcome is
  // not a verified outcome, so it stays in the denominator and out of the
  // numerator, and it correctly drags the score below 100%. What changes is
  // only that the record now says what actually occurred.
  if (summary.phase === 'complete' && summary.failedCount === 0) return 'ATTEMPTED_UNVERIFIED';
  return 'ATTEMPTED_FAILED';
}

// Canonical field order + JSON.stringify (no whitespace) so the hash is
// reproducible from the record's own visible fields — anyone can recompute
// it and confirm the record wasn't altered after the fact (full hash-CHAIN
// tamper-evidence is P7.2's job; this is the per-record primitive it will
// build on, not a duplicate of it).
function hashRecord(rec) {
  const canonical = JSON.stringify({
    id: rec.id, timestamp: rec.timestamp, mission: rec.mission,
    outcome: rec.outcome, verified: rec.verified, bucket: rec.bucket, evidenceRef: rec.evidenceRef,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

// Called from missionRunner.js's finishRun() at both terminal branches
// ('complete' and 'unhandled') — never from the 'retryable' pause branch,
// which has no outcome yet to record.
export async function recordMissionOutcome(storageKey, { mission, outcome, graph, sessionId } = {}) {
  if (!storageKey) return null; // no owner to attribute this record to — same rule as every other per-user store write
  const verified = determineMissionVerdict(graph);
  const bucket = determineMissionBucket(graph);
  const evidenceRef = graph ? summarizeGoalGraphState(graph) : null;
  const rec = {
    id: sessionId || `mr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: new Date().toISOString(),
    mission: String(mission || '').slice(0, 300),
    outcome: String(outcome || '').slice(0, 500),
    verified,
    bucket,
    evidenceRef,
  };
  rec.hash = hashRecord(rec);
  try {
    const existing = (await getUserStore(storageKey, RECORD_KEY)) || [];
    existing.push(rec);
    if (existing.length > MAX_RECORDS) existing.splice(0, existing.length - MAX_RECORDS);
    await setUserStore(storageKey, RECORD_KEY, existing);
  } catch { /* VUOR instrumentation must never break a real mission's own response */ }
  return rec;
}

// windowSize bounds how far back VUOR looks — "rolling window," not
// lifetime-since-install, so a bad week doesn't haunt the score forever and
// a good week doesn't hide a regression under years of old data.
export async function computeVUOR(storageKey, windowSize = 100) {
  const empty = {
    verified: 0, total: 0, vuor: null,
    breakdown: { true: 0, false: 0, unverifiable: 0 },
    buckets: { DECLINED: 0, ATTEMPTED_FAILED: 0, ATTEMPTED_UNVERIFIED: 0, VERIFIED: 0 },
  };
  if (!storageKey) return empty;
  let all = [];
  try { all = (await getUserStore(storageKey, RECORD_KEY)) || []; } catch { /* honest zero-state on read failure, never a fabricated number */ }
  const window = all.slice(-windowSize);
  const total = window.length;
  const breakdown = { true: 0, false: 0, unverifiable: 0 };
  const buckets = { DECLINED: 0, ATTEMPTED_FAILED: 0, ATTEMPTED_UNVERIFIED: 0, VERIFIED: 0 };
  for (const r of window) {
    if (breakdown[r.verified] !== undefined) breakdown[r.verified]++;
    // Older records (written before this bucket split existed) have no
    // `bucket` field — re-derive it honestly from the verdict they DO have,
    // rather than silently dropping them from the denominator.
    const b = r.bucket || (r.verified === 'true' ? 'VERIFIED' : r.verified === 'false' ? 'ATTEMPTED_FAILED' : 'ATTEMPTED_UNVERIFIED');
    if (buckets[b] !== undefined) buckets[b]++;
  }
  // VUOR = VERIFIED / (total - DECLINED) — a declined mission (no capability
  // / needs auth / needs info) is a PRODUCT gap, not an execution failure;
  // folding it into the denominator would make VUOR punish gaps the founder
  // explicitly wants tracked separately (P7.4's failure taxonomy).
  const attemptedTotal = total - buckets.DECLINED;
  return {
    verified: breakdown.true,
    total,
    vuor: attemptedTotal > 0 ? Math.round((buckets.VERIFIED / attemptedTotal) * 1000) / 10 : null,
    breakdown,
    buckets,
  };
}

export async function getMissionRecords(storageKey, limit = 20) {
  if (!storageKey) return [];
  try {
    const all = (await getUserStore(storageKey, RECORD_KEY)) || [];
    return all.slice(-limit).reverse(); // newest first
  } catch { return []; }
}

// ── LIVE-PATH RECORDER (added 2026-08-22, forensic audit) ───────────────────
//
// WHY THIS EXISTS. Everything above was written against the GOAL-GRAPH shape
// (summarizeGoalGraphState from agent/planningEngine.js), and the goal graph is
// reached by almost nothing in the live request path — so VUOR, the contract's
// single headline metric, was still measuring nothing. The module's own opening
// comment says every prior report's "VUOR: not measured" was literally true;
// that stayed true after it was written, because nothing called it.
//
// The live execution path (server.js runSteps) already produces exactly the
// information VUOR needs, in exactly the same three states:
//
//     runSteps result.verification   VUOR verdict
//     ────────────────────────────   ────────────
//     'verified'                  →  'true'          independently observed
//     'failed'                    →  'false'         a real, confirmed failure
//     'unknown'                   →  'unverifiable'  no check existed
//
// That correspondence is not a coincidence — both were built from the same
// principle that "we checked and it worked" and "nobody could check" must never
// collapse into one boolean. So this recorder maps the live shape directly,
// with no goal graph involved.
//
// §37 is explicit that FALSE-SUCCESS RATE is a critical safety metric. A run
// reporting ok:true while carrying an unverifiable step is precisely the shape
// that metric has to catch, and it is now recorded on every real run.
export async function recordRunOutcome(storageKey, { mission, result, sessionId } = {}) {
  if (!storageKey || !result) return null;

  // Map the live three-state verification onto the VUOR verdict. `declined`
  // is kept separate from `failed` for the same reason computeVUOR() excludes
  // DECLINED from the denominator: a refusal (policy said no, nothing could do
  // it, confirmation needed) is a PRODUCT gap, not an execution failure, and
  // folding the two together would make the metric punish the safety layer
  // for doing its job.
  const declined = result.type === 'confirm' || result.type === 'blocked'
    || result.needsConfirmation === true || !!result.policy;

  let verified;
  if (declined) verified = 'unverifiable';
  else if (result.verification === 'verified') verified = 'true';
  else if (result.verification === 'failed' || result.ok === false) verified = 'false';
  else verified = 'unverifiable';

  // Three attempted outcomes, kept distinct — see determineMissionBucket()'s
  // note. A run that succeeded but could not be independently checked is
  // ATTEMPTED_UNVERIFIED, never ATTEMPTED_FAILED: calling a successful battery
  // read a "failed attempt" in Sammy's own safety ledger is a false statement,
  // and it is the exact conflation this module's header forbids. VUOR's math is
  // unaffected — unverifiable still counts against the score, because it
  // genuinely is not a verified outcome.
  const bucket = declined ? 'DECLINED'
    : (verified === 'true' ? 'VERIFIED'
      : (verified === 'unverifiable' ? 'ATTEMPTED_UNVERIFIED' : 'ATTEMPTED_FAILED'));

  // Evidence reference, built from what the run actually observed — never
  // invented. Records WHICH steps could be independently checked and which
  // could not, which is the detail that makes a bad VUOR actionable rather
  // than merely alarming.
  const steps = Array.isArray(result.results) ? result.results : [];
  const evidenceRef = steps.length
    ? steps.map((s) => `${s.id}:${s.verification || 'unknown'}${s.evidence ? '(' + String(s.evidence).slice(0, 40) + ')' : ''}`).join(' | ')
    : null;

  const rec = {
    id: sessionId || `mr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: new Date().toISOString(),
    mission: String(mission || '').slice(0, 300),
    outcome: String(result.message || '').slice(0, 500),
    verified,
    bucket,
    evidenceRef,
    stepCount: steps.length,
    // A run that aborted part-way skipped its dependents deliberately; that is
    // a different shape from one that ran everything and failed at the end.
    aborted: result.aborted === true,
  };
  rec.hash = hashRecord(rec);
  try {
    const existing = (await getUserStore(storageKey, RECORD_KEY)) || [];
    existing.push(rec);
    if (existing.length > MAX_RECORDS) existing.splice(0, existing.length - MAX_RECORDS);
    await setUserStore(storageKey, RECORD_KEY, existing);
  } catch { /* instrumentation must never break the real run's own response */ }
  return rec;
}
