// ─────────────────────────────────────────────────────────────────────────────
// core/preferences.js — WHICH provider should satisfy this capability, for THIS
// user, in THIS context, right now?
//
// core/providers.js answers what COULD do a thing. This answers what SHOULD.
// Keeping them apart is what lets someone say "use Brave for searches" without
// the discovery layer needing to know what Brave is, and lets a new browser be
// preferred the day it is installed.
//
// ── WHY SCOPE IS THE WHOLE DESIGN ───────────────────────────────────────────
// A preference without a scope is a bug waiting to happen, because users do not
// speak in absolutes:
//
//   "Use Brave for searches."          → browsing, not everything
//   "Open YouTube with my personal account."  → YouTube, not Gmail
//   "Use Firefox for college work."    → a context, not permanently
//   "Just use Chrome for this one."    → this task, and then stop
//
// Flattening those into one setting produces an agent that is confidently wrong
// in a way that feels personal: it uses the work browser for private things and
// the wrong account for mail. So every preference records the scope it was
// learned at, and resolution walks them narrowest-first.
//
// ── PRECEDENCE ──────────────────────────────────────────────────────────────
// Narrowest and most recent instruction wins. Reading top to bottom, this is
// "what did they just say" → "what does this task need" → "what did they tell
// me about this situation" → "what do they always want" → "what does the
// machine do by default".
//
//   TEMPORARY   an explicit one-off: "use Chrome for this"
//   MISSION     bound to the mission in flight, gone when it finishes
//   CONTEXT     a named situation: college work, personal, a project
//   SERVICE     tied to one service: YouTube's account, Gmail's account
//   DEVICE      this machine specifically
//   GLOBAL      "always"
//   (then the environment's own default, which is not stored here)
//
// ── AVAILABILITY IS PART OF RESOLUTION ──────────────────────────────────────
// A preference for something that is not installed any more is not an error and
// must not be a dead end. If the preferred provider is gone, resolution says so
// and falls through to the next rule. The directive is explicit: rediscover,
// do not fail because a favourite disappeared.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'node:fs';
import path from 'node:path';
import { resolveMemoryDir } from './dataDir.js';

/** Ordered narrowest → broadest. The order IS the precedence. */
export const SCOPE = Object.freeze({
  TEMPORARY: 'temporary',
  MISSION: 'mission',
  CONTEXT: 'context',
  SERVICE: 'service',
  DEVICE: 'device',
  GLOBAL: 'global',
});

const PRECEDENCE = [SCOPE.TEMPORARY, SCOPE.MISSION, SCOPE.CONTEXT, SCOPE.SERVICE, SCOPE.DEVICE, SCOPE.GLOBAL];

// A temporary preference that never expires is just a global one with a
// misleading label, so it carries a real lifetime.
const TEMPORARY_TTL_MS = Number(process.env.PREF_TEMPORARY_TTL_MS || 15 * 60 * 1000);

function sanitize(storageKey) { return String(storageKey || 'default').replace(/[^a-zA-Z0-9_-]/g, '_'); }

// Per-user file, in the same per-device layout memoryManager already uses.
// Preferences are NOT put in the memory store on purpose: memory is recall,
// this is policy, and mixing them means "forget what I told you about my
// weekend" can silently change which browser opens.
function fileFor(storageKey) {
  return path.join(resolveMemoryDir(), 'devices', sanitize(storageKey), 'preferences.json');
}

function loadAll(storageKey) {
  try { return JSON.parse(fs.readFileSync(fileFor(storageKey), 'utf8')); }
  catch { return { preferences: [], corrections: [] }; }
}

function saveAll(storageKey, data) {
  const f = fileFor(storageKey);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(data, null, 2), 'utf8');
}

function isLive(pref, now) {
  if (pref.expiresAt && now > pref.expiresAt) return false;
  return true;
}

/** Two preferences occupy the same slot when they would answer the same question. */
function sameSlot(a, b) {
  return a.scope === b.scope
    && (a.capability || null) === (b.capability || null)
    && (a.context || null) === (b.context || null)
    && (a.service || null) === (b.service || null)
    && (a.missionId || null) === (b.missionId || null);
}

/**
 * Record what the user wants.
 *
 * @param {string} storageKey            the authenticated owner — never optional
 * @param {object} pref
 * @param {string} pref.provider         'brave', 'jiosaavn', an account id…
 * @param {string} [pref.capability]     what it is a preference FOR
 * @param {string} pref.scope            one of SCOPE
 * @param {string} [pref.context]        required when scope is CONTEXT
 * @param {string} [pref.service]        required when scope is SERVICE
 * @param {string} [pref.missionId]      required when scope is MISSION
 * @param {string} [pref.source]         'stated' | 'correction' | 'observed'
 */
export function setPreference(storageKey, pref = {}) {
  if (!storageKey) return { ok: false, error: 'preferences are per-user; storageKey is required' };
  const scope = String(pref.scope || '').toLowerCase();
  if (!PRECEDENCE.includes(scope)) {
    return { ok: false, error: `unknown scope "${pref.scope}" (expected one of ${PRECEDENCE.join(', ')})` };
  }
  if (!pref.provider) return { ok: false, error: 'a preference needs a provider' };
  // A scope that needs a qualifier and lacks one would silently behave as
  // global — the exact over-reach this design exists to prevent.
  if (scope === SCOPE.CONTEXT && !pref.context) return { ok: false, error: 'context scope requires a context' };
  if (scope === SCOPE.SERVICE && !pref.service) return { ok: false, error: 'service scope requires a service' };
  if (scope === SCOPE.MISSION && !pref.missionId) return { ok: false, error: 'mission scope requires a missionId' };

  const now = Date.now();
  const record = {
    provider: String(pref.provider).toLowerCase(),
    capability: pref.capability ? String(pref.capability).toLowerCase() : null,
    scope,
    context: pref.context ? String(pref.context).toLowerCase() : null,
    service: pref.service ? String(pref.service).toLowerCase() : null,
    account: pref.account || null,
    missionId: pref.missionId || null,
    source: pref.source || 'stated',
    setAt: now,
    expiresAt: scope === SCOPE.TEMPORARY ? now + TEMPORARY_TTL_MS : null,
  };

  const data = loadAll(storageKey);
  // Supersede rather than stack. Two live answers to the same question is not
  // richer information, it is an unresolved contradiction.
  const superseded = data.preferences.filter((p) => sameSlot(p, record));
  data.preferences = data.preferences.filter((p) => !sameSlot(p, record));
  data.preferences.push(record);
  saveAll(storageKey, data);
  return { ok: true, preference: record, superseded: superseded.length };
}

/**
 * Resolve the provider to use, given everything currently true.
 *
 * `available` is the list from core/providers.js. Passing it is what makes a
 * stale preference recoverable instead of fatal.
 *
 * @returns {{provider:string|null, scope:string|null, why:string,
 *            preferenceUnavailable?:string, considered:Array}}
 */
export function resolveProvider(storageKey, {
  capability = null, context = null, service = null, missionId = null, available = null,
} = {}) {
  const now = Date.now();
  const data = loadAll(storageKey);
  const live = data.preferences.filter((p) => isLive(p, now));

  const wanted = {
    capability: capability ? String(capability).toLowerCase() : null,
    context: context ? String(context).toLowerCase() : null,
    service: service ? String(service).toLowerCase() : null,
    missionId: missionId || null,
  };

  // A preference applies when nothing it specifies contradicts the situation.
  // A preference with no capability applies to any; one that names a capability
  // applies only to that one.
  const applies = (p) => {
    if (p.capability && wanted.capability && p.capability !== wanted.capability) return false;
    if (p.capability && !wanted.capability) return false;
    if (p.scope === SCOPE.CONTEXT && p.context !== wanted.context) return false;
    if (p.scope === SCOPE.SERVICE && p.service !== wanted.service) return false;
    if (p.scope === SCOPE.MISSION && p.missionId !== wanted.missionId) return false;
    return true;
  };

  const canUse = (id) => {
    if (!Array.isArray(available)) return true;          // availability unknown — do not veto
    return available.some((a) => String(a.id || a).toLowerCase() === String(id).toLowerCase());
  };

  const considered = [];
  let unavailable = null;

  for (const scope of PRECEDENCE) {
    const inScope = live.filter((p) => p.scope === scope && applies(p))
      .sort((a, b) => b.setAt - a.setAt);           // most recent statement wins within a scope
    for (const p of inScope) {
      considered.push({ scope, provider: p.provider, usable: canUse(p.provider) });
      if (canUse(p.provider)) {
        return {
          provider: p.provider,
          scope,
          account: p.account || null,
          why: `${scope} preference${p.context ? ` for "${p.context}"` : ''}${p.service ? ` on ${p.service}` : ''}`,
          // Reported on SUCCESS as well, not only when everything fails. If a
          // narrower favourite was skipped because it is not installed here,
          // the user is about to get a DIFFERENT application than the one they
          // asked for, and silently substituting is the failure mode this
          // whole layer exists to avoid. Previously this field appeared only
          // on the no-provider return, so the common case — "Brave is gone,
          // fall back to the global preference" — said nothing at all.
          preferenceUnavailable: unavailable || undefined,
          considered,
        };
      }
      // Remembered, and kept walking. A favourite that has been uninstalled
      // should degrade to the next rule, not to a refusal.
      if (!unavailable) unavailable = p.provider;
    }
  }

  return {
    provider: null,
    scope: null,
    why: unavailable
      ? `no usable preference — "${unavailable}" is preferred but is not available here`
      : 'no preference recorded for this situation',
    preferenceUnavailable: unavailable || undefined,
    considered,
  };
}

/**
 * The user is telling us we got it wrong.
 *
 * "I told you to use Brave" is not an apology prompt — it is an instruction
 * that must change behaviour. Recording the correction alongside the updated
 * preference matters because the same mistake repeated after an explicit
 * correction is the thing that makes an assistant feel unusable.
 */
export function recordCorrection(storageKey, { capability = null, context = null, service = null,
  wrongProvider = null, correctProvider, scope = SCOPE.GLOBAL, missionId = null } = {}) {
  if (!correctProvider) return { ok: false, error: 'a correction needs the provider that SHOULD have been used' };

  const applied = setPreference(storageKey, {
    provider: correctProvider, capability, context, service, scope, missionId, source: 'correction',
  });
  if (!applied.ok) return applied;

  const data = loadAll(storageKey);
  data.corrections.push({
    at: Date.now(),
    capability: capability || null,
    context: context || null,
    service: service || null,
    wrongProvider: wrongProvider ? String(wrongProvider).toLowerCase() : null,
    correctProvider: String(correctProvider).toLowerCase(),
    scope,
  });
  // Bounded: this is behavioural history, not an audit log.
  if (data.corrections.length > 200) data.corrections = data.corrections.slice(-200);
  saveAll(storageKey, data);

  return { ok: true, preference: applied.preference, corrections: data.corrections.length };
}

/** Everything recorded for this user — for inspection, export and deletion. */
/**
 * What this user has already told us, as one short line for the reasoner.
 *
 * ── WHY THIS EXISTS ────────────────────────────────────────────────────────
 * The reasoner could not see any of this. server.js assembles its hints from
 * memory/execHistory.js, which reports OBSERVED habits — the music service
 * they use most, the apps they open most — and knows nothing about the
 * preferences stored here. So a user could say "always use JioSphere", have it
 * correctly recorded and correctly honoured by chooseProvider, and still be
 * asked "which browser did you want?" on the next request that happened to
 * reach the reasoner first.
 *
 * Being asked for something you have already said is the specific friction
 * this system is supposed to remove, and it is worse after a correction than
 * before one: the user has just gone to the trouble of correcting Sammy, and
 * the very next question proves it did not stick.
 *
 * ── WHY IT IS NOT FILTERED BY AVAILABILITY ─────────────────────────────────
 * Checking whether each preferred app is still installed means asking the OS,
 * and this runs on every message. chooseProvider() already handles a missing
 * favourite at the moment it matters, and now says so out loud, so the cost of
 * naming one here that has since been uninstalled is small and self-correcting.
 *
 * Empty string for a user with no preferences, so a new account pays nothing.
 */
export function preferenceSummary(storageKey, { limit = 6 } = {}) {
  if (!storageKey) return '';
  const now = Date.now();
  const live = loadAll(storageKey).preferences.filter((p) => isLive(p, now));
  if (!live.length) return '';

  // Narrowest first, so if the list is trimmed it is the broadest — least
  // situation-specific — statements that fall off the end.
  const ordered = live
    .sort((a, b) => (PRECEDENCE.indexOf(a.scope) - PRECEDENCE.indexOf(b.scope)) || (b.setAt - a.setAt))
    .slice(0, limit);

  // Read back the way a person would say it. "firefox when it is college work"
  // and "jiosaavn for play_media" are both understandable and both slightly
  // wrong, and this line goes into every prompt — an awkward phrasing is a
  // small tax paid on every message rather than once.
  const VERB = { browse: 'browsing', play_media: 'playing media' };
  const phrase = (p) => {
    const what = p.capability ? ` for ${VERB[p.capability] || String(p.capability).replace(/_/g, ' ')}` : '';
    if (p.scope === SCOPE.CONTEXT) return `${p.provider} while doing ${p.context}`;
    if (p.scope === SCOPE.SERVICE) return `${p.provider} for ${p.service}`;
    if (p.scope === SCOPE.MISSION) return `${p.provider} for the task in flight`;
    if (p.scope === SCOPE.TEMPORARY) return `${p.provider}${what} right now`;
    return `${p.provider}${what}`;
  };

  return `They have already told you which app to use: ${ordered.map(phrase).join('; ')}. `
    + 'Use these rather than asking, and never ask which app to use when one of them already answers it.';
}

export function listPreferences(storageKey) {
  const now = Date.now();
  const data = loadAll(storageKey);
  return {
    preferences: data.preferences.filter((p) => isLive(p, now)),
    expired: data.preferences.filter((p) => !isLive(p, now)),
    corrections: data.corrections || [],
  };
}

/** Drop one slot, or everything. The user must be able to undo what we learned. */
export function forgetPreference(storageKey, { scope = null, capability = null, context = null, service = null, all = false } = {}) {
  const data = loadAll(storageKey);
  const before = data.preferences.length;
  if (all) { data.preferences = []; data.corrections = []; }
  else {
    data.preferences = data.preferences.filter((p) => !(
      (!scope || p.scope === scope)
      && (!capability || p.capability === String(capability).toLowerCase())
      && (!context || p.context === String(context).toLowerCase())
      && (!service || p.service === String(service).toLowerCase())
    ));
  }
  saveAll(storageKey, data);
  return { ok: true, removed: before - data.preferences.length };
}

/** A mission's own preferences die with it. */
export function clearMissionPreferences(storageKey, missionId) {
  if (!missionId) return { ok: false, error: 'missionId required' };
  const data = loadAll(storageKey);
  const before = data.preferences.length;
  data.preferences = data.preferences.filter((p) => p.missionId !== missionId);
  saveAll(storageKey, data);
  return { ok: true, removed: before - data.preferences.length };
}
