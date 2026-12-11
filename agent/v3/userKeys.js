// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/userKeys.js — BRING YOUR OWN KEY, ANY PROVIDER, AS MANY AS YOU WANT.
//
// ── THE MODEL ────────────────────────────────────────────────────────────────
//
// Sammy ships with a shared free-tier pool (34 Groq keys + Gemini + OpenRouter,
// see agent/v3/llm.js) so it works out of the box at ₹0. That pool has a real
// ceiling — Groq's 200k-tokens/day-per-organisation cap, OpenRouter's daily
// request cap. When a user hits it, they can paste in their OWN key from
// ANY of six providers and Sammy keeps going on THEIR quota, tried only after
// the shared pool is exhausted.
//
// Unlimited keys, deliberately. A user with 1 key gets one extra rung; a user
// who pastes 200 gets 200 chances before Sammy has to say it is out of
// capacity. The only cap here is a sanity ceiling against a malformed paste
// (an accidental multi-megabyte clipboard dump), not a product limit.
//
// ── STORAGE ──────────────────────────────────────────────────────────────────
//
// Reuses memory/uiStore.js's per-storageKey blob store — the same primitive
// core/ai.js's own /api/keys already uses — so this inherits the existing
// local-vs-cloud storage split for free rather than reinventing it. Keys are
// never echoed back by any endpoint; only counts and masked previews are.
// ─────────────────────────────────────────────────────────────────────────────

import { getUserStore, setUserStore } from '../../memory/uiStore.js';

export const PROVIDERS = Object.freeze(['openrouter', 'openai', 'anthropic', 'deepseek', 'groq', 'gemini']);

// Loose, non-blocking sanity checks. Providers change key formats over time;
// the goal is to catch an obviously-wrong paste (empty, a sentence, a URL),
// not to be the source of truth on what a valid key looks like. Correctness
// is proven the only honest way — the provider itself accepts or rejects the
// key on first real use, and a failing key is simply skipped by the ladder.
const SANITY = {
  openrouter: /^sk-or-[A-Za-z0-9-]{10,}$/,
  openai:     /^sk-[A-Za-z0-9_-]{10,}$/,
  anthropic:  /^sk-ant-[A-Za-z0-9_-]{10,}$/,
  deepseek:   /^sk-[A-Za-z0-9_-]{10,}$/,
  groq:       /^gsk_[A-Za-z0-9]{10,}$/,
  gemini:     /^AIza[A-Za-z0-9_-]{10,}$/,
};

const STORE_KEY = 'v3-provider-keys';
const MAX_PER_PROVIDER = 2000; // sanity ceiling, not a product limit

function assertProvider(p) {
  if (!PROVIDERS.includes(p)) throw new Error(`unknown provider "${p}" — use one of ${PROVIDERS.join(', ')}`);
}

async function loadAll(storageKey) {
  const data = await getUserStore(storageKey, STORE_KEY).catch(() => null);
  const out = {};
  for (const p of PROVIDERS) out[p] = Array.isArray(data?.[p]) ? data[p] : [];
  return out;
}

/**
 * Add keys for one provider. Rejects obviously-malformed entries and reports
 * exactly how many were rejected, rather than silently dropping them.
 */
export async function addUserKeys(storageKey, provider, rawKeys) {
  assertProvider(provider);
  const incoming = (Array.isArray(rawKeys) ? rawKeys : [rawKeys])
    .map((k) => String(k || '').trim())
    .filter(Boolean);

  const re = SANITY[provider];
  const valid = incoming.filter((k) => re.test(k));
  const rejected = incoming.length - valid.length;

  const all = await loadAll(storageKey);
  const before = all[provider].length;
  const merged = [...new Set([...all[provider], ...valid])].slice(0, MAX_PER_PROVIDER);
  all[provider] = merged;
  await setUserStore(storageKey, STORE_KEY, all);

  return { ok: true, provider, added: merged.length - before, total: merged.length, rejected };
}

export async function removeUserKey(storageKey, provider, keySuffix) {
  assertProvider(provider);
  const all = await loadAll(storageKey);
  const before = all[provider].length;
  all[provider] = all[provider].filter((k) => !k.endsWith(String(keySuffix || '')));
  await setUserStore(storageKey, STORE_KEY, all);
  return { ok: true, provider, removed: before - all[provider].length, total: all[provider].length };
}

export async function clearProvider(storageKey, provider) {
  assertProvider(provider);
  const all = await loadAll(storageKey);
  all[provider] = [];
  await setUserStore(storageKey, STORE_KEY, all);
  return { ok: true, provider };
}

/** Raw keys for the ladder to use. Never sent to a client. */
export async function getUserKeys(storageKey, provider) {
  assertProvider(provider);
  const all = await loadAll(storageKey);
  return all[provider];
}

/** Safe-to-display summary: counts and masked previews, never full keys. */
export async function keySummary(storageKey) {
  const all = await loadAll(storageKey);
  const out = {};
  for (const p of PROVIDERS) {
    out[p] = {
      count: all[p].length,
      preview: all[p].slice(0, 3).map((k) => k.length > 10 ? `${k.slice(0, 6)}…${k.slice(-4)}` : '••••'),
    };
  }
  return out;
}
