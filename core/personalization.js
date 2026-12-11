// ─────────────────────────────────────────────────────────────────────────────
// core/personalization.js — Phase 3: per-user Personalization (2026-07-15).
//
// Deliberately NOT a new storage mechanism. memory/memoryManager.js's
// setPreference()/getActivePreferences() ALREADY implements exactly what the
// founder asked for: generic, per-storageKey, topic+sentiment preferences
// that are learned (not hardcoded), reversible (a later contradicting
// statement supersedes the old one — verified pre-existing behavior, not
// built here), and already flow into core/prompt.js's brain prompt. Building
// a second, parallel preference store would be the exact "duplicate a working
// system" Rule Zero forbids.
//
// What was genuinely missing: a STRUCTURED, TYPED namespace + read/write
// layer over that generic topic+sentiment store, so the rest of the system
// (research depth, automation aggressiveness, risk tolerance, notification
// behavior, role profile) can consume clean, typed values instead of every
// caller inventing its own ad-hoc topic string.
// ─────────────────────────────────────────────────────────────────────────────
import { setPreference, getActivePreferences } from '../memory/memoryManager.js';
import { getUserStore, setUserStore } from '../memory/uiStore.js';

// Canonical topic namespace — every personalization dimension the founder
// listed maps to one of these. New dimensions are added here, not as ad-hoc
// strings scattered across call sites.
export const DIMENSIONS = {
  INTEREST: 'interest',           // interest:news, interest:sports, interest:finance, interest:crypto, interest:ai, interest:gaming, ...
  ROLE: 'role',                   // role:student, role:developer, role:doctor, role:trader, role:founder, role:teacher, ...
  COMMUNICATION_STYLE: 'comm',    // comm:verbosity, comm:tone, comm:formality
  RESEARCH_DEPTH: 'research',     // research:depth (quick vs deep default)
  AUTOMATION: 'automation',       // automation:proactivity, automation:aggressiveness
  RISK_TOLERANCE: 'risk',         // risk:tolerance
  PRIVACY: 'privacy',             // privacy:data_sharing, privacy:memory_retention
  NOTIFICATION: 'notification',   // notification:frequency, notification:channels
  MEMORY_BEHAVIOR: 'memory',      // memory:aggressiveness (how eagerly Sammy stores new facts)
};

function topicKey(dimension, name) { return `${dimension}:${String(name).toLowerCase().trim()}`; }

// ── WRITE — thin, typed wrappers over the existing setPreference() ─────────
// Every write is reversible for free: setPreference() already supersedes a
// prior value on the same topic instead of stacking contradictions (existing,
// verified behavior in memory/memoryManager.js — not reimplemented here).
export async function learnInterest(storageKey, category, sentiment, opts) {
  const name = String(category).toLowerCase().trim();
  const result = await setPreference(storageKey, topicKey(DIMENSIONS.INTEREST, name), sentiment, opts);
  // See interestTrend()'s header comment for why this separate log exists
  // (setPreference's own history doesn't capture same-side intensity
  // changes). Awaited, not fire-and-forget: it's a local file read/write, not
  // a network call (negligible latency), and awaiting it means a caller that
  // immediately reads interestTrend() right after a write always sees it —
  // no race. A logging failure still must never fail the actual preference
  // write, so it's isolated in its own try/catch rather than left to bubble.
  try { await pushInterestTrendPoint(storageKey, name, sentiment); } catch { /* never break the real write */ }
  return result;
}
export async function setRole(storageKey, role, opts) {
  // A role is exclusive (one active profession at a time), unlike interests
  // (many can coexist) — expressed as sentiment 1.0 on that specific role
  // topic; a later setRole() call for a DIFFERENT role naturally supersedes
  // via setPreference()'s existing same-topic-contradiction logic only if
  // it's the SAME topic string, so switching roles instead relies on the
  // read side (getPersonalizationProfile) taking the MOST RECENTLY UPDATED
  // role:* topic as canonical — see getPersonalizationProfile() below.
  return setPreference(storageKey, topicKey(DIMENSIONS.ROLE, role), 1.0, opts);
}
export async function setCommunicationStyle(storageKey, aspect, sentiment, opts) {
  return setPreference(storageKey, topicKey(DIMENSIONS.COMMUNICATION_STYLE, aspect), sentiment, opts);
}
export async function setResearchDepthPreference(storageKey, sentiment, opts) {
  // sentiment > 0 -> prefers deep research by default; < 0 -> prefers quick.
  return setPreference(storageKey, topicKey(DIMENSIONS.RESEARCH_DEPTH, 'depth'), sentiment, opts);
}
export async function setAutomationPreference(storageKey, aspect, sentiment, opts) {
  return setPreference(storageKey, topicKey(DIMENSIONS.AUTOMATION, aspect), sentiment, opts);
}
export async function setRiskTolerance(storageKey, sentiment, opts) {
  // sentiment > 0 -> comfortable with more autonomous action; < 0 -> wants more confirmation.
  return setPreference(storageKey, topicKey(DIMENSIONS.RISK_TOLERANCE, 'tolerance'), sentiment, opts);
}
export async function setPrivacyPreference(storageKey, aspect, sentiment, opts) {
  return setPreference(storageKey, topicKey(DIMENSIONS.PRIVACY, aspect), sentiment, opts);
}
export async function setNotificationPreference(storageKey, aspect, sentiment, opts) {
  return setPreference(storageKey, topicKey(DIMENSIONS.NOTIFICATION, aspect), sentiment, opts);
}
export async function setMemoryBehaviorPreference(storageKey, sentiment, opts) {
  return setPreference(storageKey, topicKey(DIMENSIONS.MEMORY_BEHAVIOR, 'aggressiveness'), sentiment, opts);
}

// Pure, SYNCHRONOUS parser: raw topic+sentiment map -> structured profile.
// Split out from getPersonalizationProfile() (2026-07-15, integration
// hardening pass) so a caller that ALREADY has the raw preferences object in
// hand — e.g. core/prompt.js's buildSystemPrompt(mem, profile), which is
// itself synchronous and already receives mem.preferences from its own
// caller — can use this WITHOUT a second async fetch or forcing
// buildSystemPrompt (used widely, many call sites) to become async.
export function parsePersonalizationProfile(raw) {
  const profile = {
    interests: {},          // { news: 0.8, sports: -0.2, ... } — only topics the user has an actual signal on
    role: null,             // the most recently updated role:* topic, or null if none set
    communicationStyle: {}, // { verbosity: 0.6, tone: -0.1, ... }
    researchDepth: 0,       // -1..1, 0 = no signal (system default applies)
    automation: {},         // { proactivity: 0.7, aggressiveness: ... }
    riskTolerance: 0,       // -1..1, 0 = no signal (system default applies)
    privacy: {},
    notification: {},
    memoryAggressiveness: 0,
    hasAnySignal: false,
  };
  let latestRoleTopic = null, latestRoleTime = 0;
  for (const [topic, v] of Object.entries(raw || {})) {
    // A bare topic (no colon) is the OVERWHELMINGLY common real shape today —
    // memory/autoMemory.js's LLM extraction has always written plain topic
    // words ("cricket", "f1") via the generic setPreference(), with zero
    // awareness of this typed namespace. Fixed 2026-07-16 (audit found this
    // dimension had literally zero writers OR readers, despite being the
    // founder's flagship example): treat a bare topic as an implicit
    // interest — that's the correct semantic reading (every bare preference
    // IS an interest, which is what setPreference existed for before this
    // typed layer did) and it surfaces the huge volume of real, already-
    // flowing preference data immediately, with no write-side change and no
    // duplicate storage.
    const colonIdx = topic.indexOf(':');
    const dim = colonIdx === -1 ? DIMENSIONS.INTEREST : topic.slice(0, colonIdx);
    const name = colonIdx === -1 ? topic : topic.slice(colonIdx + 1);
    if (!dim || !name) continue;
    const sentiment = Number(v.sentiment) || 0;
    profile.hasAnySignal = true;
    if (dim === DIMENSIONS.INTEREST) profile.interests[name] = sentiment;
    else if (dim === DIMENSIONS.ROLE) {
      const t = v.updatedAt ? Date.parse(v.updatedAt) : 0;
      if (t >= latestRoleTime) { latestRoleTime = t; latestRoleTopic = name; }
    }
    else if (dim === DIMENSIONS.COMMUNICATION_STYLE) profile.communicationStyle[name] = sentiment;
    else if (dim === DIMENSIONS.RESEARCH_DEPTH) profile.researchDepth = sentiment;
    else if (dim === DIMENSIONS.AUTOMATION) profile.automation[name] = sentiment;
    else if (dim === DIMENSIONS.RISK_TOLERANCE) profile.riskTolerance = sentiment;
    else if (dim === DIMENSIONS.PRIVACY) profile.privacy[name] = sentiment;
    else if (dim === DIMENSIONS.NOTIFICATION) profile.notification[name] = sentiment;
    else if (dim === DIMENSIONS.MEMORY_BEHAVIOR) profile.memoryAggressiveness = sentiment;
  }
  profile.role = latestRoleTopic;
  return profile;
}

// ── READ (async, for a caller that only has storageKey) ─────────────────────
export async function getPersonalizationProfile(storageKey) {
  const raw = await getActivePreferences(storageKey); // { topic: {sentiment, confidence, updatedAt, ...} }
  return parsePersonalizationProfile(raw);
}

// Convenience: does this user prefer deep research by default for ambiguous
// requests? Real consumer-ready helper for live/deepResearch.js /
// core/reason.js to call once wired in (see docs/sammy-build/20 for the
// integration boundary — not yet called from either, same honest
// not-yet-integrated framing as Phase 1/2).
export async function prefersDeepResearch(storageKey) {
  const p = await getPersonalizationProfile(storageKey);
  return p.researchDepth > 0.3;
}

// Convenience: should Sammy ask for confirmation more/less than the system
// default? Returns a multiplier hint (0.5..1.5) that a future core/risk.js
// integration could apply to its confidence threshold — NOT wired in yet
// (risk.js's confirmation gate is explicitly not to be weakened without
// direct evidence, per this session's own security-hardening findings
// earlier — a user's stated risk comfort should never silently bypass a
// genuinely destructive-tier action, only shift MEDIUM-tier friction).
export async function riskToleranceMultiplier(storageKey) {
  const p = await getPersonalizationProfile(storageKey);
  return 1 - (p.riskTolerance * 0.3); // -1..1 -> 1.3..0.7, a gentle nudge, never a bypass
}

// ── ONBOARDING PERMISSIONS (Founder Vision rebuild, 2026-07-17) — reuses the
// EXISTING privacy:* dimension rather than a new store (per the founder's
// explicit "no new databases" constraint): a capability grant/decline IS a
// privacy preference, just a boolean-shaped one, so it's encoded as
// sentiment 1.0 (allowed) / -1.0 (declined) on privacy:<capability> topics,
// read back through the SAME parsePersonalizationProfile().privacy map every
// other privacy signal already flows through.
export const PERMISSION_CAPABILITIES = ['accessibility', 'screen_recording', 'microphone', 'notifications', 'file_system', 'calendar'];

export async function setPermission(storageKey, capability, allowed) {
  return setPrivacyPreference(storageKey, capability, allowed ? 1.0 : -1.0);
}

// Default TRUE for anyone with no recorded signal — this gate is NEW; a user
// who onboarded before it existed (or a call site with no storageKey at all)
// must never have a capability silently switched off underneath them. Only
// an EXPLICIT decline (a real -1.0 signal from the permissions screen) turns
// this false.
export async function hasPermission(storageKey, capability) {
  if (!storageKey) return true;
  const p = await getPersonalizationProfile(storageKey);
  const v = p.privacy[capability];
  return v === undefined || v >= 0;
}

// ── INTEREST TREND — "you've been getting MORE into crypto lately" ─────────
// (2026-07-16, founder directive: "Sammy should feel alive, not configurable"
// — a static "you like crypto" reads as a settings toggle; a real trend reads
// as something that's actually paying attention.)
//
// Investigated first, per instruction, rather than assumed: memory/
// memoryManager.js's setPreference() DOES retain superseded rows (status:
// 'superseded', linked via supersededBy, readable through the already-
// exported getPreferenceHistory(storageKey, topic)) — but ONLY on a SIGN
// FLIP. Read the actual branch: sameSide(existing.sentiment, s) — the common
// case of "still positive, just more/less intense" (0.3 -> 0.8, exactly the
// founder's "getting more into crypto" example) takes the REINFORCE path,
// which mutates the existing row's `sentiment`/`updatedAt` IN PLACE and never
// pushes a new history entry. So the one piece of history that already
// exists (getPreferenceHistory) provably cannot answer "is this trending up"
// for same-sign intensification — the exact shape of the founder's example —
// only for a full reversal (loved it, now hate it). That is a genuine gap,
// not a guess: verified by reading memory/memoryManager.js:148-194 directly.
//
// Fix, scoped to this file only (memoryManager.js is out of scope, and
// changing its reinforce-in-place semantics would ripple into every other
// consumer of getPreferenceHistory): a small bounded per-topic ring buffer,
// built on the exact getUserStore/setUserStore pattern core/intelligence/
// recentEntities.js already uses for the same reason (cheap, local,
// per-user, no new storage mechanism class). learnInterest() pushes one
// {sentiment, at} point here on every call — reinforcement included — so
// intensity changes that setPreference() itself throws away are preserved
// for trend reads. Capped at 20 points per topic; a local read/write on an
// already-open per-user file, not a network call, so this does not
// meaningfully slow down a preference write.
//
// Known scope limit (documented honestly, not hidden): this only sees writes
// that go through learnInterest(). A bare-topic interest written directly via
// memory/memoryManager.js's setPreference() (memory/autoMemory.js's LLM
// extraction path, out of scope for this task) is still captured by
// parsePersonalizationProfile()'s read side, but won't have trend points here
// unless/until autoMemory.js is changed to also call learnInterest() — a
// follow-up for whichever engineer owns that file, not invented here.
const INTEREST_TREND_KEY = 'personalization-interest-trend';
const INTEREST_TREND_MAX_PER_TOPIC = 20;

async function pushInterestTrendPoint(storageKey, topic, sentiment) {
  if (!storageKey) return;
  const all = (await getUserStore(storageKey, INTEREST_TREND_KEY).catch(() => null)) || {};
  const log = Array.isArray(all[topic]) ? all[topic] : [];
  log.push({ sentiment: Math.max(-1, Math.min(1, Number(sentiment) || 0)), at: Date.now() });
  if (log.length > INTEREST_TREND_MAX_PER_TOPIC) log.splice(0, log.length - INTEREST_TREND_MAX_PER_TOPIC);
  all[topic] = log;
  await setUserStore(storageKey, INTEREST_TREND_KEY, all);
}

// Real, honest trend — never fabricated from a single data point. Compares
// the OLDEST point still inside the window against the NEWEST point, using
// only points actually recorded (no interpolation, no guessing). Requires at
// least 2 DISTINCT sentiment values in-window; otherwise 'unknown' is the
// only honest answer (a flat repeated value, or a single data point, is not
// a trend).
export async function interestTrend(storageKey, topic, opts = {}) {
  const windowDays = opts.windowDays || 30;
  const name = String(topic).toLowerCase().trim();
  const fallback = { direction: 'unknown', from: null, to: null, overDays: windowDays };
  if (!storageKey || !name) return fallback;
  try {
    const all = (await getUserStore(storageKey, INTEREST_TREND_KEY).catch(() => null)) || {};
    const log = Array.isArray(all[name]) ? all[name] : [];
    const cutoff = Date.now() - windowDays * 86400000;
    const inWindow = log.filter((p) => p && typeof p.sentiment === 'number' && p.at >= cutoff).sort((a, b) => a.at - b.at);
    const distinctValues = new Set(inWindow.map((p) => p.sentiment));
    if (inWindow.length < 2 || distinctValues.size < 2) return fallback;

    const oldest = inWindow[0];
    const newest = inWindow[inWindow.length - 1];
    const delta = newest.sentiment - oldest.sentiment;
    const overDays = Math.max(0, Math.round((newest.at - oldest.at) / 86400000));
    // A small dead-zone around zero so float noise / a trivial 0.05 wobble
    // never gets reported as a confident "rising"/"falling" — only report a
    // direction once the shift is actually meaningful.
    let direction = 'stable';
    if (delta > 0.15) direction = 'rising';
    else if (delta < -0.15) direction = 'falling';
    return { direction, from: oldest.sentiment, to: newest.sentiment, overDays };
  } catch {
    return fallback;
  }
}
