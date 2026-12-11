// ─────────────────────────────────────────────────────────────────────────────
// core/lastUse.js — what Sammy just did, and with what.
//
// A correction refers backwards. "No, use JioSphere" is meaningless without
// the fact that a browser was opened a moment ago and it was Edge. Nothing in
// the codebase recorded that, so the detector had no premise to work from.
//
// ── WHY IN MEMORY, AND WHY THAT IS THE HONEST CHOICE ────────────────────────
// This is deliberately NOT persisted. A correction only makes sense inside a
// live conversation; after a restart, "no, the other one" refers to nothing,
// and reviving a day-old action to interpret it against would be a confident
// guess at what the user meant. Losing it on restart is the correct behaviour,
// not a limitation to work around later.
//
// It also keeps a record of which application a user opened out of their
// on-disk data entirely, which is the right default for something with no
// reason to outlive the conversation.
//
// ── WHY IT IS BOUNDED ───────────────────────────────────────────────────────
// Hosted mode runs many accounts in one process. An unbounded map keyed by
// account is a slow leak, so this holds a fixed number of entries and evicts
// the least recently touched. One entry per account is all that is ever
// needed — the map only grows with concurrent users, not with time.
//
// ── WHY IT EXPIRES ──────────────────────────────────────────────────────────
// An action from twenty minutes ago is not what "no, the other one" means. A
// stale premise is worse than none: it would let the detector attach a
// correction to an action the user has long forgotten, and silently store a
// preference from it.
// ─────────────────────────────────────────────────────────────────────────────

const MAX_ACCOUNTS = 500;
const STALE_MS = Number(process.env.LAST_USE_TTL_MS || 10 * 60_000);

/** storageKey -> { action, provider, capability, at } */
const _last = new Map();

/**
 * Record that a capability was just satisfied by a particular provider.
 *
 * Call this only when the action actually HAPPENED. Recording an attempt that
 * failed would let a correction be attached to something the user never saw,
 * and the reply ("I'll use X from now on") would be about a mistake that was
 * never made.
 */
export function recordUse(storageKey, { action, provider, capability = null } = {}) {
  if (!storageKey || !provider) return;
  // Re-inserting moves the key to the end of Map iteration order, which is
  // what makes the eviction below least-recently-used rather than arbitrary.
  _last.delete(storageKey);
  _last.set(storageKey, {
    action: String(action || '').slice(0, 200),
    provider: String(provider),
    capability,
    at: Date.now(),
  });
  while (_last.size > MAX_ACCOUNTS) {
    const oldest = _last.keys().next().value;
    if (oldest === undefined) break;
    _last.delete(oldest);
  }
}

/**
 * What was just done for this account — or null if nothing recent enough.
 *
 * @returns {null|{action:string, provider:string, capability:string|null, ageMs:number}}
 */
export function lastUse(storageKey) {
  if (!storageKey) return null;
  const e = _last.get(storageKey);
  if (!e) return null;
  const ageMs = Date.now() - e.at;
  if (ageMs > STALE_MS) { _last.delete(storageKey); return null; }
  return { action: e.action, provider: e.provider, capability: e.capability, ageMs };
}

/** Forget this account's last action — used when a session ends or on request. */
export function clearUse(storageKey) {
  if (storageKey) _last.delete(storageKey);
}

/** Test seam: total tracked accounts, for asserting the bound actually holds. */
export function _size() { return _last.size; }
