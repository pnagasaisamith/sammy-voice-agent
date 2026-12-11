// ─────────────────────────────────────────────────────────────────────────────
// core/dataLifecycle.js — real data deletion (spec §24, 2026-08-14 hardening
// pass). Composes the substrate-level primitives that already exist
// (memory/memoryManager.js's deleteAllMemory, memory/uiStore.js's key
// deletion) rather than reinventing storage access — this module is
// orchestration only, no new storage format.
//
// Every function here VERIFIES the deletion actually happened (re-reads
// after deleting) rather than trusting the delete call's own success flag —
// the same "don't claim success without evidence" discipline Rule Zero
// applies to device actions applies here to data deletion too.
// ─────────────────────────────────────────────────────────────────────────────
import { deleteAllMemory, loadAllMemory } from '../memory/memoryManager.js';
import { deleteUserStoreKeysByPrefix, deleteAllUserStore, getUserStore } from '../memory/uiStore.js';
import { listConnectors } from '../connectors/registry.js';
import { deleteConnectorToken, getConnectorToken } from '../connectors/tokenVault.js';
import { getSupabaseAdmin, isCloudKey, accountIdFrom } from './supabaseAdmin.js';
import { resolveMemoryDir } from './dataDir.js';
import { getInstallationId } from './installation.js';
import fs from 'node:fs';
import path from 'node:path';

const RECALL_KEY = 'recall-index'; // memory/recall.js — kept in sync manually since recall.js doesn't export it

export async function deleteMemories(storageKey) {
  const deletedCount = await deleteAllMemory(storageKey);
  const after = await loadAllMemory(storageKey);
  const stillPresent = (after.facts?._learned?.length || 0) + Object.keys(after.people || {}).length + (after.goals_current?.length || 0);
  return { deletedCount, verified: stillPresent === 0, remaining: stillPresent };
}

export async function deleteConversations(storageKey) {
  const deletedCount = await deleteUserStoreKeysByPrefix(storageKey, 'session-log-');
  // Verify: today's key specifically must be gone (the one certain to have
  // existed if any conversation ever happened today).
  const todayKey = `session-log-${new Date().toISOString().slice(0, 10)}`;
  const stillThere = await getUserStore(storageKey, todayKey);
  return { deletedCount, verified: !stillThere };
}

export async function deleteMissionRecords(storageKey) {
  const deletedCount = await deleteUserStoreKeysByPrefix(storageKey, 'mission-records');
  const stillThere = await getUserStore(storageKey, 'mission-records');
  return { deletedCount, verified: !stillThere };
}

export async function deleteVectorMemory(storageKey) {
  const deletedCount = await deleteUserStoreKeysByPrefix(storageKey, RECALL_KEY);
  const stillThere = await getUserStore(storageKey, RECALL_KEY);
  return { deletedCount, verified: !stillThere };
}

export async function deleteAllIntegrations(storageKey) {
  const list = await listConnectors();
  let count = 0;
  const skipped = [];
  for (const m of list) {
    // DELETE WHAT EXISTS, NOT WHAT IS HEALTHY (2026-08-25, forensic finding):
    // the old isConnectorUsable() gate meant a BROKEN or EXPIRED connector's
    // stored token survived "delete all my integrations" — deletion skipping
    // data because the data was stale is exactly backwards. Existence is the
    // criterion; health is irrelevant.
    const existing = await getConnectorToken(storageKey, m.id).catch(() => null);
    if (!existing) continue;
    try {
      await deleteConnectorToken(storageKey, m.id);
      count++;
    } catch { skipped.push(m.id); }
  }
  // VERIFY (Rule Zero): every previously-stored token must now be gone.
  let stillPresent = 0;
  for (const m of list) {
    const after = await getConnectorToken(storageKey, m.id).catch(() => null);
    if (after) stillPresent++;
  }
  return { deletedCount: count, verified: stillPresent === 0, remaining: stillPresent, ...(skipped.length ? { deleteErrors: skipped } : {}) };
}

// ── PERSONAL ARTIFACTS (2026-08-25, deletion-residual closure) ──────────────
// "Delete everything" used to leave the most personal files on disk:
//   profile.json          — the user's name/about/onboarding answers
//   voice_ref.wav         — their BIOMETRIC VOICE PRINT
//   audit-log.json        — full action history
//   permission_grants.json / permission_audit.json
//   proactive_state.json(+.bak), scenes.json, insights_latest.json,
//   session_state.json, ui_store.json (legacy global), recall_index.json,
//   sessions/*.jsonl      — day-by-day conversation transcripts
// For the PRIMARY installation these live in memory/ root; for secondary
// identities in memory/devices/<key>/. Same placement rule as auditLog.js.
const PERSONAL_ARTIFACT_FILES = [
  'profile.json', 'voice_ref.wav', 'audit-log.json',
  'permission_grants.json', 'permission_audit.json',
  'proactive_state.json', 'proactive_state.json.bak',
  'scenes.json', 'insights_latest.json', 'session_state.json',
  'ui_store.json', 'recall_index.json',
];
function artifactDirFor(storageKey) {
  const primary = `installation:${getInstallationId()}`;
  if (!storageKey || storageKey === primary) return resolveMemoryDir();
  const sanitized = String(storageKey).replace(/[^a-z0-9._-]/gi, '_').slice(0, 80);
  return path.join(resolveMemoryDir(), 'devices', sanitized);
}

export async function deletePersonalArtifacts(storageKey) {
  const dir = artifactDirFor(storageKey);
  const removed = [], missing = [];
  for (const name of PERSONAL_ARTIFACT_FILES) {
    const full = path.join(dir, name);
    try {
      fs.rmSync(full, { force: true });
      removed.push(name);
    } catch { /* rmSync with force rarely throws; keep going */ }
    if (fs.existsSync(full)) missing.push(name);
  }
  // Conversation transcripts: sessions/*.jsonl (primary layout).
  const sessionsDir = path.join(dir, 'sessions');
  try {
    if (fs.existsSync(sessionsDir)) fs.rmSync(sessionsDir, { recursive: true, force: true });
  } catch { /* best effort */ }
  const verified = !fs.existsSync(sessionsDir)
    && PERSONAL_ARTIFACT_FILES.every((n) => !fs.existsSync(path.join(dir, n)));
  return { deletedCount: removed.length, verified, ...(missing.length ? { notRemoved: missing } : {}) };
}

// Full account wipe — every category above, PLUS the remaining uiStore keys
// this module doesn't have a named category for (alarms, BYOK keys, etc —
// deleteAllUserStore() takes the whole per-user store, superseding the
// individual deleteConversations/deleteMissionRecords/deleteVectorMemory
// calls, which is why this doesn't call them separately), plus (hosted only)
// the auth.users row itself — every sammy_* table's `on delete cascade` FK
// to auth.users(id) means deleting that ONE row cleans up sammy_backups,
// sammy_connector_tokens, installation_account_links, device_commands, and
// audit_events automatically; deleteAllMemory() + deleteAllUserStore() above
// cover the tables that don't hang off auth.users this directly (they do,
// via account_user_id, but are deleted explicitly here for the LOCAL-install
// case too, which has no auth.users row to cascade from at all).
export async function deleteEverything(storageKey, { alsoDeleteAccount = false } = {}) {
  const memResult = await deleteMemories(storageKey);
  const storeDeletedCount = await deleteAllUserStore(storageKey);
  const integrations = await deleteAllIntegrations(storageKey);
  // PERSONAL ARTIFACTS now part of "everything" (2026-08-25): profile, voice
  // print, audit history, permissions, transcripts — the files a stranger
  // must never find after a wipe.
  const artifacts = await deletePersonalArtifacts(storageKey);

  let accountDeleted = false;
  if (alsoDeleteAccount && isCloudKey(storageKey)) {
    const sb = getSupabaseAdmin();
    if (sb) {
      const { error } = await sb.auth.admin.deleteUser(accountIdFrom(storageKey));
      accountDeleted = !error;
    }
  }

  const afterMem = await loadAllMemory(storageKey).catch(() => null);
  const memVerified = !afterMem || ((afterMem.facts?._learned?.length || 0) + Object.keys(afterMem.people || {}).length + (afterMem.goals_current?.length || 0)) === 0;

  return {
    memory: memResult, uiStoreKeysDeleted: storeDeletedCount, integrations,
    artifacts,
    accountDeleted,
    // Conservative rollup: every category must independently verify.
    verified: memResult.verified && integrations.verified && artifacts.verified && memVerified,
  };
}
