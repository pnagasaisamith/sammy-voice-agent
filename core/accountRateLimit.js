// ─────────────────────────────────────────────────────────────────────────────
// core/accountRateLimit.js — per-account rate limiting (spec §28, priority
// item #4, 2026-08-14). Adds a SECOND, independent layer on top of server.js's
// existing per-IP limiter (§3 in server.js, `rl`/`RL_RULES`) — that layer is
// untouched and still runs first; this one runs after identity resolution
// (server.js §4), when a verified accountUserId is actually available.
//
// WHY A SEPARATE LAYER, NOT A REPLACEMENT: the existing IP limiter has no way
// to know which authenticated account is asking — every account behind the
// same IP (a shared office network, a NAT) shares one IP bucket, and a single
// account rotating IPs is bounded by nothing at all. Per-account budgets close
// exactly that gap without touching the IP layer, which stays valuable in its
// own right (an unauthenticated/local-only request has no account to key by).
//
// SCOPE: only applies to authMode 'guest' and 'authenticated' (real Supabase
// identities — both carry a real accountUserId; Supabase anonymous auth still
// issues one, isAnonymous just tags it 'guest'). Deliberately does NOT apply
// to 'local-only' — a desktop install is single-user by construction (see
// core/dataDir.js's whole per-installation model), so "one account exhausting
// shared resources for other accounts" isn't a coherent threat there; the
// existing per-IP layer already covers a local install's own abuse case.
//
// STORAGE: in-memory Maps, matching this codebase's own established
// precedent for exactly this kind of state (server.js's own `rl` object,
// connectors' `_oauthPending`) — explicitly documented elsewhere in this repo
// (core/deviceDispatch.js) as the deliberate choice for a single-process
// server, not an oversight. No new database table for the same reason the
// existing IP limiter doesn't have one.
//
// BYOK AWARENESS: an account using its own Groq/Gemini keys isn't drawing on
// the shared pool, so it gets a materially looser budget than a shared-pool
// account — enforced by passing `tier: 'byok'` from the call site (server.js
// already knows this via userGroqKeys/userGeminiKeys before this module is
// ever consulted).
// ─────────────────────────────────────────────────────────────────────────────

// perMin budgets per (authMode/tier, bucket). 'route' buckets mirror the
// existing IP layer's own grouping (chat+action together, tts+stt+voice
// together) so this stays consistent with, not a fork of, that convention.
// 'vision'/'research' are NEW, finer-grained buckets the IP layer has no
// equivalent for — those two operations are the genuinely most expensive
// (a real screenshot+vision-model round trip; several parallel search-API
// calls), and neither has its own HTTP route to key by (both are invoked
// from inside /api/chat), so they need their own explicit budget instead of
// inheriting the coarser 'chat' bucket.
const BUDGETS = {
  guest:         { chat: 10, voice: 15, vision: 3,  research: 2  },
  authenticated: { chat: 20, voice: 40, vision: 6,  research: 4  },
  byok:          { chat: 60, voice: 80, vision: 15, research: 10 },
};

const counts = new Map(); // `${accountUserId}|${bucket}` -> count this minute
setInterval(() => counts.clear(), 60_000).unref?.();

// tier: 'guest' | 'authenticated' | 'byok' — caller's job to resolve BYOK
// status (server.js already has userGroqKeys/userGeminiKeys for this).
// bucket: 'chat' | 'voice' | 'vision' | 'research'
// Returns null when allowed (and records the usage), or a decline object
// when the budget is exhausted — never throws, never silently lets the
// caller through on an error (fail toward "counted", not "uncounted").
export function checkAccountBudget(accountUserId, tier, bucket) {
  if (!accountUserId) return null; // no identity to key by — not this layer's job (local-only path)
  const limits = BUDGETS[tier] || BUDGETS.guest; // unknown tier fails toward the TIGHTEST budget, not the loosest
  const limit = limits[bucket];
  if (!limit) return null; // unknown bucket — nothing configured, don't block on a typo
  const key = `${accountUserId}|${bucket}`;
  const n = (counts.get(key) || 0) + 1;
  counts.set(key, n);
  if (n > limit) {
    return { limited: true, bucket, retryAfterSec: 60 };
  }
  return null;
}

// Test/ops visibility only — never exposed over HTTP.
export function _debugCounts() { return new Map(counts); }
export function _resetForTests() { counts.clear(); }
