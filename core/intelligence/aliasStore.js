// ─────────────────────────────────────────────────────────────────────────────
// core/intelligence/aliasStore.js — AliasStore (per 17-LOCAL-INTELLIGENCE-
// ARCHITECTURE.md). Persistent, per-storageKey memory of "user said X, meant
// entity Y" — "Yes, Cursor" -> future "cursor" resolves instantly, no re-asking.
//
// Built on memory/uiStore.js's getUserStore/setUserStore rather than
// reimplementing atomic-write/.bak/cloud-sync from scratch (Rule Zero: reuse
// existing, already-hardened persistence infrastructure — same local/cloud
// dual-adapter, same per-storageKey isolation, same Windows-filename-safe
// storage every other per-user store in this codebase already uses).
// ─────────────────────────────────────────────────────────────────────────────
import { getUserStore, setUserStore } from '../../memory/uiStore.js';

const STORE_KEY = 'intelligence-aliases';

function normalize(alias) {
  return String(alias || '').trim().toLowerCase();
}

async function loadAll(storageKey) {
  if (!storageKey) throw new Error('aliasStore: storageKey is required');
  const data = await getUserStore(storageKey, STORE_KEY);
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

// { entity } | null — the full Entity object as last learned, or null if this
// alias has never been taught.
export async function get(storageKey, alias) {
  const key = normalize(alias);
  if (!key) return null;
  const all = await loadAll(storageKey);
  return all[key] || null;
}

// Persist alias -> entity. Overwrites any prior mapping for the same alias
// (a correction relearns, it never leaves two conflicting mappings around —
// see recordCorrection() in learningEngine.js, which calls this).
export async function learn(storageKey, alias, entity) {
  const key = normalize(alias);
  if (!key) throw new Error('aliasStore.learn: alias is required');
  if (!entity || typeof entity !== 'object' || !entity.id) {
    throw new Error('aliasStore.learn: entity must be a real Entity object with an id');
  }
  const all = await loadAll(storageKey);
  all[key] = { ...entity, learnedAt: Date.now() };
  await setUserStore(storageKey, STORE_KEY, all);
  return all[key];
}

export async function forget(storageKey, alias) {
  const key = normalize(alias);
  if (!key) return false;
  const all = await loadAll(storageKey);
  if (!Object.prototype.hasOwnProperty.call(all, key)) return false;
  delete all[key];
  await setUserStore(storageKey, STORE_KEY, all);
  return true;
}

// Full alias -> entity map for this storageKey (e.g. for a "manage your
// aliases" future UI, or for EntityResolver to do an in-memory fuzzy pass
// over learned alias names without round-tripping per-candidate).
export async function all(storageKey) {
  return loadAll(storageKey);
}
