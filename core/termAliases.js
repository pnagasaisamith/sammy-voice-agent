// ─────────────────────────────────────────────────────────────────────────────
// core/termAliases.js — general correction-learning, "when I say X I mean Y"
// (priority item #5, 2026-08-14). Distinct from core/intelligence/
// aliasStore.js: that store maps a spoken name to a full, already-resolved
// Entity object (id/kind/target — "yes, Cursor" -> the app entity). This
// store maps a bare TERM to free-text MEANING with no entity resolution
// required ("college" -> "<college name>"), for definitions that don't
// correspond to a registered app/file/website — e.g. a place, a nickname
// for a person, a personal shorthand. Both are real, neither duplicates the
// other; using aliasStore for this would force every definition through
// entity resolution it doesn't need or have.
//
// Built on memory/uiStore.js, the same substrate every other per-user store
// here uses. Consumed by core/reason.js's prompt context (see the
// "known term aliases" injection) so a defined term actually changes how
// Sammy interprets FUTURE ambiguous references — the same "changes real
// behavior, not just logged" bar every other correction in this pass meets.
// ─────────────────────────────────────────────────────────────────────────────
import { getUserStore, setUserStore } from '../memory/uiStore.js';

const STORE_KEY = 'term-aliases';
const MAX_ALIASES = 50;

function normalize(term) { return String(term || '').trim().toLowerCase(); }

export async function setTermAlias(storageKey, term, meaning) {
  const key = normalize(term);
  const value = String(meaning || '').trim();
  if (!key || key.length > 40) throw new Error('termAliases.setTermAlias: term must be 1-40 chars');
  if (!value || value.length > 120) throw new Error('termAliases.setTermAlias: meaning must be 1-120 chars');
  const all = (await getUserStore(storageKey, STORE_KEY).catch(() => null)) || {};
  all[key] = { meaning: value, at: Date.now() };
  // Bounded ring buffer, same discipline as every other per-user list store
  // in this codebase — evict the oldest when over the cap.
  const entries = Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, MAX_ALIASES);
  await setUserStore(storageKey, STORE_KEY, Object.fromEntries(entries));
  return all[key];
}

export async function getTermAlias(storageKey, term) {
  if (!storageKey) return null;
  try {
    const all = await getUserStore(storageKey, STORE_KEY);
    return all?.[normalize(term)]?.meaning || null;
  } catch { return null; }
}

export async function getAllTermAliases(storageKey) {
  if (!storageKey) return {};
  try { return (await getUserStore(storageKey, STORE_KEY)) || {}; } catch { return {}; }
}
