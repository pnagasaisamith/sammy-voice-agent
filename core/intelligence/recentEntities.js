// ─────────────────────────────────────────────────────────────────────────────
// core/intelligence/recentEntities.js — Phase 1 v2 (2026-07-16): grounds
// anaphoric/temporal references ("that pdf", "the thing from yesterday",
// "open it again") in REAL recent activity instead of leaving them entirely
// to the LLM's unaided guess.
//
// Verified gap (audit, this pass): open_app's matcher explicitly DECLINES a
// pronoun-led name ("open that pdf" never reaches it — see agent/
// actionEngine.js's `if (/^(it|this|that|...)\b/.test(name)) return false;`)
// and defers to core/reason.js's llmReason(), which had ZERO knowledge of
// what was actually opened/found recently — REASON_SYSTEM's own "use recent
// context to resolve references" instruction had nothing concrete to resolve
// against beyond the last chat turn's TEXT, not real entity data.
//
// Per-user ring buffer of entities Sammy actually resolved/opened, built on
// the same uiStore.js pattern already used by aliasStore.js and deep-research
// history — no new storage mechanism. Only ever recorded from REAL successful
// actions (never fabricated) — same "count what really happened" philosophy
// as LearningEngine/execHistory.js elsewhere in this codebase.
// ─────────────────────────────────────────────────────────────────────────────
import { getUserStore, setUserStore } from '../../memory/uiStore.js';

const STORE_KEY = 'recent-entities';
const MAX_ENTRIES = 15;

export async function record(storageKey, entity) {
  if (!storageKey || !entity?.displayName) return;
  const existing = (await getUserStore(storageKey, STORE_KEY).catch(() => null)) || [];
  const list = Array.isArray(existing) ? existing : [];
  // De-dupe by id: re-touching the same entity moves it to the front instead
  // of stacking duplicates — "recent" should reflect the last time it was
  // actually used, not how many times.
  const filtered = list.filter((e) => e?.id !== entity.id);
  // Real bug found live (Product Polish, 2026-08-07 — search_continuation's
  // own rigor test): this used to whitelist only {id,kind,displayName,
  // target}, silently dropping any other field a caller passed — web_search
  // recorded `site` on every in-site search entity, but it never actually
  // persisted, so a later "part 2" continuation always fell back to a
  // generic web search instead of staying on the right site. Extra fields
  // (like `site`) are now preserved — the fixed fields below still WIN on
  // conflict, so this can't be used to corrupt the entity's own identity.
  filtered.unshift({
    ...entity,
    id: entity.id || `${entity.kind}:${entity.target}`,
    kind: entity.kind || 'unknown',
    displayName: entity.displayName,
    target: entity.target || '',
    at: Date.now(),
  });
  await setUserStore(storageKey, STORE_KEY, filtered.slice(0, MAX_ENTRIES));
}

export async function recent(storageKey, limit = 8) {
  if (!storageKey) return [];
  const list = (await getUserStore(storageKey, STORE_KEY).catch(() => null)) || [];
  return (Array.isArray(list) ? list : []).slice(0, limit);
}

function fmtAge(ms) {
  const mins = Math.round(ms / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days}d ago`;
}

// Formats a short, cheap context line for the LLM reasoner — same pattern as
// core/worldState.js's formatWorldState(): a code-assembled fact string, no
// extra LLM call, computed from data already sitting in the ring buffer.
export function formatRecentEntities(list) {
  if (!list?.length) return '';
  const items = list.map((e) => `${e.displayName} (${e.kind}, ${fmtAge(Date.now() - e.at)})`).join(', ');
  return `Recently opened/found/played on this device — use this to resolve "that", "it", "that song", "the thing from yesterday", or similar backward references, by substituting the REAL name into your command: ${items}`;
}
