// ─────────────────────────────────────────────────────────────────────────────
// core/geminiKeyPool.js — Gemini twin of core/groqKeyPool.js. Same shared-pool
// read + cross-caller cooldown pattern, kept as a separate module (not a
// generic "keyPool.js" parameterized by provider) because that's the existing
// convention this codebase already established for groqKeyPool.js — matching
// it rather than introducing a second abstraction style for one more provider.
// ─────────────────────────────────────────────────────────────────────────────

export function geminiKeys() {
  const keys = [];
  for (let i = 1; i <= 200; i++) {
    const k = process.env[`GEMINI_API_KEY_${i}`];
    if (k && !k.startsWith('your_')) keys.push(k);
  }
  return keys;
}

export function makeKeyRotator() {
  let idx = 0;
  return function nextKey() {
    // COOLDOWN-AWARE (fixed 2026-08-22, forensic audit). This rotator used to
    // call geminiKeys() directly and hand out ANY key in round-robin order,
    // completely ignoring the _coolingUntil map defined further down in this
    // same file — so a Gemini key that another concurrent caller had JUST
    // marked 429'd was immediately handed back out, wasting the attempt and
    // re-hammering a key that needed to recover.
    //
    // This is precisely the bug groqKeyPool.js's own rotator was fixed for on
    // 2026-07-22 ("nextKey() used to hand out ANY key ... could still be handed
    // straight back out here"). The Gemini twin was written by copying the
    // pre-fix shape and never received the same correction, so the cooldown
    // map here was being WRITTEN by markKeyCooling() and never READ by
    // anything — dead defensive machinery that looked live.
    const keys = excludeCoolingKeys(geminiKeys());
    if (!keys.length) return null;
    const k = keys[idx % keys.length];
    idx = (idx + 1) % keys.length;
    return k;
  };
}

// Same process-wide cooldown reasoning as groqKeyPool.js — a 429 on any
// Gemini key must be invisible to every concurrent caller, not just the one
// that hit it, or simultaneous multi-user load re-hammers a key with no
// chance to recover.
const COOLDOWN_MS = 60000;
const _coolingUntil = new Map();

export function markKeyCooling(key, ms = COOLDOWN_MS) {
  if (!key) return;
  _coolingUntil.set(key, Date.now() + ms);
}

export function isKeyCooling(key) {
  const until = _coolingUntil.get(key);
  return !!until && until > Date.now();
}

export function excludeCoolingKeys(keys) {
  if (!keys || !keys.length) return keys || [];
  const live = keys.filter((k) => !isKeyCooling(k));
  return live.length ? live : keys;
}
