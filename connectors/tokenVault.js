// ── Connector OAuth/token vault ──────────────────────────────────────────────
// Same storageKey branching as core/permissions.js and memory/memoryManager.js
// (local file for `installation:<id>`, Supabase table for `account:<uuid>`) —
// deliberately reusing the exact pattern rather than inventing a new identity
// model. See docs/sammy-build/16-CONNECTOR-SDK-ARCHITECTURE.md §3.
import fs from 'fs';
import path from 'path';
import { getSupabaseAdmin, isCloudKey, accountIdFrom } from '../core/supabaseAdmin.js';
import { resolveMemoryDir } from '../core/dataDir.js';
import { encryptToken, decryptToken, cryptoConfigured } from '../core/connectorCrypto.js';
import { getInstallationId } from '../core/installation.js';
import { atomicWriteJsonSync } from '../core/atomicFile.js';

function sanitizeForFilename(storageKey) {
  return String(storageKey).replace(/[^a-zA-Z0-9_-]/g, '_');
}

// Real bug (found 2026-08-13 adversarial pass): local tokens used to live in
// ONE shared connector_tokens.json regardless of storageKey, keyed only by
// connectorId — a second device/browser hitting this same running install
// (storageKey `device:<id>`, per server.js's storageKeyForCtx) would silently
// overwrite the primary install's OAuth tokens for any connector both
// connected, and vice versa. Fixed with the exact same per-device subfolder
// pattern memory/memoryManager.js already uses: primary install keeps its
// original path (no migration needed), every other local storageKey gets its
// own subfolder.
function p(name, storageKey) {
  const isPrimary = storageKey === `installation:${getInstallationId()}`;
  if (isPrimary || !storageKey) return path.join(resolveMemoryDir(), name);
  return path.join(resolveMemoryDir(), 'devices', sanitizeForFilename(storageKey), name);
}

function loadLocal(storageKey) {
  try { return JSON.parse(fs.readFileSync(p('connector_tokens.json', storageKey), 'utf8')); } catch { return []; }
}
function saveLocal(rows, storageKey) {
  const full = p('connector_tokens.json', storageKey);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  atomicWriteJsonSync(full, rows);
}

// ── TEST SEAM: an injectable Supabase client ────────────────────────────────
// Found by the 2026-08-25 forensic audit. scripts/connector-tokens.test.mjs
// proved encryption-at-rest and cross-account isolation against
// core/connectorTokens.js — a module the live runtime never imports. THIS file
// is where real users' OAuth tokens actually live, and it had no coverage of
// those properties at all, because it reached getSupabaseAdmin() directly and
// so could not be exercised without a live database.
//
// The seam is a parameter, not a mode: it is reachable only by an in-process
// caller passing it explicitly, never from a request, and the default is
// unchanged. It exists so the isolation guarantees are tested where they
// matter rather than on a dead twin.
function client(opts) { return opts?.sb || getSupabaseAdmin(); }

// { accessToken, refreshToken?, scopes?, expiresAt? } | null
export async function getConnectorToken(storageKey, connectorId, opts = {}) {
  if (!cryptoConfigured()) return null; // fail closed, never return a token we can't have safely stored
  if (isCloudKey(storageKey)) {
    const sb = client(opts);
    if (!sb) return null;
    const { data, error } = await sb.from('sammy_connector_tokens').select('*')
      .eq('account_user_id', accountIdFrom(storageKey)).eq('connector_id', connectorId).maybeSingle();
    if (error || !data) return null;
    try { return { ...JSON.parse(decryptToken(data.encrypted_blob)), scopes: data.scopes, expiresAt: data.expires_at }; }
    catch { return null; }
  }
  const row = loadLocal(storageKey).find((r) => r.connectorId === connectorId);
  if (!row) return null;
  try { return { ...JSON.parse(decryptToken(row.encryptedBlob)), scopes: row.scopes, expiresAt: row.expiresAt }; }
  catch { return null; }
}

export async function setConnectorToken(storageKey, connectorId, { accessToken, refreshToken = null, scopes = [], expiresAt = null }, opts = {}) {
  const blob = encryptToken(JSON.stringify({ accessToken, refreshToken }));
  if (isCloudKey(storageKey)) {
    const sb = client(opts);
    if (!sb) throw new Error('connectors: SUPABASE_SERVICE_ROLE_KEY not configured');
    const { error } = await sb.from('sammy_connector_tokens').upsert({
      account_user_id: accountIdFrom(storageKey), connector_id: connectorId,
      encrypted_blob: blob, scopes, expires_at: expiresAt, updated_at: new Date().toISOString(),
    }, { onConflict: 'account_user_id,connector_id' });
    if (error) throw new Error('connectors.setToken: ' + error.message);
    return { persisted: true };
  }
  const rows = loadLocal(storageKey);
  const existing = rows.find((r) => r.connectorId === connectorId);
  const now = new Date().toISOString();
  if (existing) Object.assign(existing, { encryptedBlob: blob, scopes, expiresAt, updatedAt: now });
  else rows.push({ connectorId, encryptedBlob: blob, scopes, expiresAt, createdAt: now, updatedAt: now });
  saveLocal(rows, storageKey);
  return { persisted: true };
}

export async function deleteConnectorToken(storageKey, connectorId, opts = {}) {
  if (isCloudKey(storageKey)) {
    const sb = client(opts);
    if (!sb) return { ok: false };
    const { error } = await sb.from('sammy_connector_tokens').delete()
      .eq('account_user_id', accountIdFrom(storageKey)).eq('connector_id', connectorId);
    return { ok: !error };
  }
  saveLocal(loadLocal(storageKey).filter((r) => r.connectorId !== connectorId), storageKey);
  return { ok: true };
}

export async function isConnected(storageKey, connectorId, opts = {}) {
  const t = await getConnectorToken(storageKey, connectorId, opts);
  if (!t?.accessToken) return false;
  if (t.expiresAt && new Date(t.expiresAt) <= new Date() && !t.refreshToken) return false;
  return true;
}
