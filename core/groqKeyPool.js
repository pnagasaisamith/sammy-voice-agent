// ─────────────────────────────────────────────────────────────────────────────
// core/groqKeyPool.js — shared Groq key-pool reader. This exact small pattern
// (scan GROK_API_KEY_1..200, round-robin) was already independently
// duplicated across core/reason.js, core/ai.js, live/research.js, and
// memory/autoMemory.js (flagged, not yet consolidated, per this session's own
// earlier architecture audit). Rather than add a FIFTH copy for the new deep-
// research pipeline, this is the one shared version new code should use. The
// four pre-existing copies are intentionally NOT migrated to this in the same
// pass — each is a hardened, live, carefully-tuned production hot path;
// refactoring all four under time pressure is exactly the kind of unforced
// risk Rule Zero warns against. Consolidating them is a real, separate,
// lower-priority cleanup item.
// ─────────────────────────────────────────────────────────────────────────────

export function groqKeys() {
  const keys = [];
  for (let i = 1; i <= 200; i++) {
    const k = process.env[`GROK_API_KEY_${i}`];
    if (k && !k.startsWith('your_')) keys.push(k);
  }
  return keys;
}

// One rotation cursor per pool-consumer (not global) — a caller that wants
// its own independent rotation sequence gets one via makeKeyRotator().
//
// RELIABILITY FIX (2026-07-22 audit): nextKey() used to hand out ANY key in
// round-robin order with no awareness of the cooldown map below it in this
// same file — codingEngine.js, deepResearch.js, executionEngine.js, and
// agent/visionLoop.js all consume this function directly and never wired in
// excludeCoolingKeys themselves, so a key another caller had JUST marked
// 429'd (core/ai.js and agent/actionEngine.js already do this correctly)
// could still be handed straight back out here, wasting an attempt under
// real concurrent multi-user load — exactly the scenario this cooldown map
// exists to prevent. Since _coolingUntil is PROCESS-WIDE (by design, per
// the comment below), filtering here means every consumer of this shared
// rotator benefits immediately from cooldown info ANY other part of the
// process already knows, with no change needed in those four files.
export function makeKeyRotator() {
  let idx = 0;
  return function nextKey() {
    const keys = excludeCoolingKeys(groqKeys());
    if (!keys.length) return null;
    const k = keys[idx % keys.length];
    idx = (idx + 1) % keys.length;
    return k;
  };
}

// ── Cross-caller cooldown (Founder Directive, 2026-07-17: "30+ Groq keys and
// 10+ Gemini keys ... if two test friends fire deep research goals at the
// same millisecond, they will exhaust a key instantly if the architecture
// isn't tracking it"). Real gap this closes: core/ai.js's existing rotation
// is per-storageKey, so a 429 on key #7 from Friend A's request only skips
// #7 for Friend A's OWN next attempt — Friend B's independently-indexed
// rotation can hit that same still-limited key immediately. This map is
// PROCESS-WIDE on purpose (not per-storageKey) — provider rate limits belong
// to the key, not to any one Sammy account, so a key going bad must be
// invisible to every concurrent caller at once, not just the one that found out.
const COOLDOWN_MS = 60000;
const _coolingUntil = new Map(); // key string -> timestamp ms it becomes usable again

export function markKeyCooling(key, ms = COOLDOWN_MS) {
  if (!key) return;
  _coolingUntil.set(key, Date.now() + ms);
}

export function isKeyCooling(key) {
  const until = _coolingUntil.get(key);
  return !!until && until > Date.now();
}

// Filters a key list down to non-cooling keys, preserving order. Never
// returns an empty array when the input wasn't empty — if literally every
// key is cooling (real exhaustion, not just one bad key), retrying a
// cooling key is still strictly better than refusing to try anything.
export function excludeCoolingKeys(keys) {
  if (!keys || !keys.length) return keys || [];
  const live = keys.filter((k) => !isKeyCooling(k));
  return live.length ? live : keys;
}
