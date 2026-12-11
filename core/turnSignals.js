// ─────────────────────────────────────────────────────────────────────────────
// core/turnSignals.js — short-lived, per-user security signals for THIS turn.
//
// WHY A SEPARATE MODULE. The untrusted-content scan (core/trustBoundary.js)
// happens deep inside whichever channel actually read the content — the vision
// loop reading an accessibility tree, a file read, a connector payload. The
// consumer is core/policyEngine.js, called from server.js's callAction(), which
// is several layers away and has no reference to any of those readers.
//
// Threading a parameter through every layer would mean every future
// observation channel has to remember to do it — the "one call site missed"
// bug class this codebase keeps rediscovering. A shared, tiny, explicit store
// means a channel only has to record what it saw, and the policy layer only
// has to ask.
//
// It lives here rather than in server.js so agent/visionLoop.js can write to it
// without importing the HTTP server (a circular import), and so a future
// non-HTTP entry point gets the same behaviour for free.
//
// ── WHY IT EXPIRES ──────────────────────────────────────────────────────────
// A signal means "content observed RECENTLY tried to steer Sammy". Left
// forever, one hostile page would put a user into permanent confirm-everything
// mode with no way out, which trains people to click yes without reading —
// worse than no signal at all. Signals expire, and a turn that completes
// cleanly clears them.
//
// ── SCOPE ───────────────────────────────────────────────────────────────────
// Keyed by storageKey, so one user's hostile page never gates another user's
// actions. Deliberately in-memory: this is transient operational state, not
// user data, and persisting "what a user had on screen" would create a record
// the product has no reason to keep.
// ─────────────────────────────────────────────────────────────────────────────

const TTL_MS = 60_000;
const MAX_KEYS = 500;
const _signals = new Map(); // storageKey -> { signals: Set<string>, source, at }

/**
 * Record injection signals seen while reading untrusted content.
 * Additive within the TTL window: two channels flagging in the same turn both
 * count, and the refreshed timestamp keeps the window open while the turn is
 * still actively reading hostile content.
 */
export function noteInjectionSignals(storageKey, signals, source = 'unknown') {
  if (!storageKey || !signals) return;
  const list = Array.isArray(signals) ? signals : [...signals];
  if (!list.length) return;
  if (_signals.size > MAX_KEYS) _signals.clear(); // bounded; crude is fine for transient state
  const cur = _signals.get(storageKey);
  if (cur && Date.now() - cur.at <= TTL_MS) {
    for (const s of list) cur.signals.add(s);
    cur.at = Date.now();
    cur.source = source;
    return;
  }
  _signals.set(storageKey, { signals: new Set(list), source, at: Date.now() });
}

/** Signals still in effect for this user. Always an array, never null. */
export function getInjectionSignals(storageKey) {
  if (!storageKey) return [];
  const hit = _signals.get(storageKey);
  if (!hit) return [];
  if (Date.now() - hit.at > TTL_MS) { _signals.delete(storageKey); return []; }
  return [...hit.signals];
}

/** Where the flagged content came from, for the user-facing warning. */
export function getInjectionSource(storageKey) {
  const hit = _signals.get(storageKey);
  if (!hit || Date.now() - hit.at > TTL_MS) return null;
  return hit.source;
}

/** Clear after a turn completes without the user needing to be warned again. */
export function clearInjectionSignals(storageKey) {
  if (storageKey) _signals.delete(storageKey); else _signals.clear();
}
