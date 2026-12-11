// ── Mission Persistence ─────────────────────────────────────────────────────
// Saves completed/failed missions to disk so they survive server restarts.
// In-memory missions are fast; this only writes at mission end for durability.
//
// PER-USER ISOLATION (2026-08-27, cross-tenant leak fix): this used to be ONE
// shared array and ONE shared file regardless of who asked. Harmless for a
// single local desktop install (there is only one real user), but a genuine
// data leak the moment more than one account shares this process (HOSTED_MODE)
// — every other per-user store in this codebase (memory/uiStore.js and
// everything built on it: widgets, userKeys, browserDetect) already keys on
// storageKey; this module was simply never brought in line when v3 shipped.
// Now keyed the same way, with a ONE-TIME migration of the old shared file
// into the local install's own scoped slot so existing real history is not
// lost (see migrateLegacy() below — this was already the subject of a data-
// loss incident earlier tonight, so migration renames, it never rewrites).
//
// LOCKED MODE (agent/v3/historyLock.js): when the user has turned on chat-
// history encryption, EVERYTHING here delegates there instead of touching the
// plaintext file — reading or writing plaintext while locked would defeat the
// entire point. See historyLock.js for what "locked" actually guarantees.
// ─────────────────────────────────────────────────────────────────────────────

import fs from 'fs';
import path from 'path';
import { resolveMemoryDir } from './dataDir.js';
import { localStorageKey } from '../agent/v3/identity.js';

const LEGACY_STORE_FILE = 'v3_missions.json';
const MAX_STORED = 100; // keep last N missions, per user

const _byUser = new Map(); // storageKey -> array of mission summaries

// storageKey is always "installation:<id>" or "account:<uuid>" (identity.js)
// — colon is the only character that needs escaping to be filesystem-safe.
function safeKeyName(storageKey) {
  return String(storageKey || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
}
function storePath(storageKey) {
  return path.join(resolveMemoryDir(), `v3_missions.${safeKeyName(storageKey)}.json`);
}

// One-time: if the OLD shared file exists and this (local-install) key has no
// scoped file of its own yet, rename (never copy-and-leave-both, never
// rewrite the content) the legacy file into the new scoped path. Scoped to
// the local install's own key only — an account-mode key has no legacy file
// to inherit, since HOSTED_MODE never wrote the old shared path.
function migrateLegacy() {
  try {
    const legacy = path.join(resolveMemoryDir(), LEGACY_STORE_FILE);
    const mine = storePath(localStorageKey());
    if (fs.existsSync(legacy) && !fs.existsSync(mine)) {
      fs.renameSync(legacy, mine);
    }
  } catch { /* best effort — never block startup over a migration */ }
}

// Lazy import — historyLock.js lives in agent/v3/ and importing it eagerly
// here would create a core/ -> agent/ dependency at module-load time before
// either side is necessarily ready. A dynamic import resolves this once,
// on first real use, which is early enough in practice (first mission save).
let _lock = null;
async function lock() {
  if (!_lock) _lock = await import('../agent/v3/historyLock.js');
  return _lock;
}

function loadFor(storageKey) {
  if (_byUser.has(storageKey)) return _byUser.get(storageKey);
  let data = [];
  try {
    const raw = fs.readFileSync(storePath(storageKey), 'utf-8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) data = parsed;
  } catch { /* no stored missions yet for this user */ }
  _byUser.set(storageKey, data);
  return data;
}

export async function saveMission(mission) {
  const storageKey = mission.storageKey || localStorageKey();
  // Only store completed/failed/cancelled missions — not running ones.
  const summary = {
    id: mission.id,
    goal: mission.goal,
    state: mission.state,
    steps: (mission.steps || []).map((s) => ({
      step: s.step,
      tool: s.tool,
      args: s.args,
      status: s.status,
      verification: s.verification,
      evidence: s.evidence,
      error: s.error,
      durationMs: s.durationMs,
      // Carries research_topic's sources (title/url/host/freshness/date) so a
      // replayed conversation can show the same source list it showed live —
      // dropped before, which meant reopening Sammy lost every citation.
      result: s.uiResult || undefined,
    })),
    report: mission.report,
    startedAt: mission.startedAt,
    endedAt: mission.endedAt,
    modelCalls: mission.modelCalls,
  };

  const L = await lock();
  if (L.isEnabled(storageKey)) {
    try { L.appendMission(summary, storageKey); }
    catch (e) { console.error('[missionStore] locked — could not append:', e.message); }
    return;
  }

  try {
    let list = loadFor(storageKey).filter((m) => m.id !== mission.id);
    list.push(summary);
    if (list.length > MAX_STORED) list = list.slice(-MAX_STORED);
    _byUser.set(storageKey, list);

    const dir = resolveMemoryDir();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(storePath(storageKey), JSON.stringify(list, null, 2), 'utf-8');
  } catch (e) {
    console.error('[missionStore] failed to save:', e.message);
  }
}

/**
 * @param {string} [storageKey] whose history to read — defaults to this
 *        local install so existing local-only callers keep working unchanged.
 * @returns {Array|null} newest-first, or null when locked and not yet
 *          unlocked this run — callers must handle null explicitly rather
 *          than treating it as "no history" (a real, different fact).
 */
export function getStoredMissions(storageKey) {
  const key = storageKey || localStorageKey();
  // Synchronous by contract (existing callers do not await it), so this only
  // consults the lock module if it happens to already be loaded — the common
  // case, since saveMission() runs first for any mission that could exist.
  if (_lock?.isEnabled?.(key)) {
    if (!_lock.isUnlocked(key)) return null;
    return (_lock.readAll(key) || []).slice().reverse();
  }
  return loadFor(key).slice().reverse();
}

export function getStoredMission(id, storageKey) {
  const list = getStoredMissions(storageKey);
  return (list || []).find((m) => m.id === id) || null;
}

// Initialize on import
migrateLegacy();
