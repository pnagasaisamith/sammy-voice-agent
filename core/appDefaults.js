// ─────────────────────────────────────────────────────────────────────────────
// core/appDefaults.js — general correction-learning, "default app for a
// category" (priority item #5, 2026-08-14). Closes the exact gap the audit
// found: "'Use Edge instead' is handled only as a same-turn correction via
// core/reason.js's CORRECTION_RE... not persisted as a lasting default
// browser preference for future unrelated turns."
//
// Built on memory/uiStore.js's getUserStore/setUserStore — the same
// substrate every other per-user store in this codebase uses, not a new
// storage mechanism. A category (browser, musicService, ...) maps to a
// launch target string; readers (agent/actionEngine.js's open_app/
// play_music) check this BEFORE falling back to their own hardcoded default,
// which is what makes this a real, provable behavior change rather than a
// preference that's stored but never consumed.
// ─────────────────────────────────────────────────────────────────────────────
import { getUserStore, setUserStore } from '../memory/uiStore.js';

const STORE_KEY = 'app-default-corrections';

// category -> { spoken name -> launch target }. Only categories with a real
// hardcoded default TODAY get an entry here — adding a category the reader
// side doesn't actually consume would be exactly the "log it, call it
// learning" anti-pattern the founder explicitly rejected.
export const CATEGORIES = {
  browser: { chrome: 'chrome', edge: 'msedge', firefox: 'firefox', brave: 'brave', opera: 'opera' },
  musicService: { youtube: 'youtube', spotify: 'spotify', netflix: 'netflix', hotstar: 'hotstar', prime: 'prime' },
};

export function normalizeChoice(category, spoken) {
  const table = CATEGORIES[category];
  if (!table) return null;
  const key = String(spoken || '').trim().toLowerCase();
  return table[key] || null;
}

export async function setAppDefault(storageKey, category, spoken) {
  const target = normalizeChoice(category, spoken);
  if (!target) throw new Error(`appDefaults.setAppDefault: "${spoken}" is not a known ${category} choice`);
  const all = (await getUserStore(storageKey, STORE_KEY).catch(() => null)) || {};
  all[category] = { target, label: String(spoken).trim().toLowerCase(), at: Date.now() };
  await setUserStore(storageKey, STORE_KEY, all);
  return all[category];
}

// Returns the launch target string, or null if the user never set one for
// this category (callers fall back to their own existing hardcoded default).
export async function getAppDefault(storageKey, category) {
  if (!storageKey) return null;
  try {
    const all = await getUserStore(storageKey, STORE_KEY);
    return all?.[category]?.target || null;
  } catch { return null; }
}
