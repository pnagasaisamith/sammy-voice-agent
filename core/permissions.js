// ── Permission & Action Policy Engine ───────────────────────────────────────
// Formalizes "ask once, allow going forward" on top of agent/actionEngine.js's
// existing risk tiers (READ / ACT / FORBIDDEN). This module can ONLY ever
// affect the confirm step of TIER 1 ("ACT", medium-risk) actions — there is
// no function here that a forbidden-tier (high-risk: delete/format/accounts/
// passwords/money) action check ever calls. A broad "always allow" can never
// remove protection from a high-risk action, because high-risk actions never
// consult this module at all (actionEngine.js hard-blocks them unconditionally,
// before this file is ever reached).
//
// Scopes:
//   'once'    — not persisted at all; the caller already ran the one action.
//   'session' — persisted only in-memory, for this running process's lifetime.
//   'always'  — persisted (local file or cloud table, matching storageKey).
import fs from 'fs';
import path from 'path';
import { getSupabaseAdmin, isCloudKey, accountIdFrom } from './supabaseAdmin.js';
import { getUserSupabase, userScoped } from './supabaseUser.js';
import { resolveMemoryDir } from './dataDir.js';
import { getInstallationId } from './installation.js';
import { atomicWriteJsonSync } from './atomicFile.js';

const p = (name) => path.join(resolveMemoryDir(), name);

// Resolve the Supabase client for a user-data operation. Hosted callers pass
// their JWT (accessToken) so RLS applies; otherwise fall back to the platform
// admin client (local single-user install — no multi-tenant risk).
function _clientFor(accessToken) {
  if (accessToken) {
    const u = getUserSupabase(accessToken);
    if (u) return u;
  }
  return getSupabaseAdmin();
}

// Real bug found live (2026-07-21, "test as a new user" pass — the same
// class already found and fixed in memory/uiStore.js and
// memory/memoryManager.js): the local (non-cloud) path below is one shared
// flat file (permission_grants.json), not scoped per storageKey at all.
// Verified live: granting 'whatsapp_confirm_send' under a totally fake,
// unrelated storageKey made the REAL local account's hasGrant() also return
// true — a fake identity could grant/revoke standing permissions that
// affect the real account's real, consequential settings (e.g. "always
// send WhatsApp without asking"). Same fix as the sibling modules: refuse
// loudly for any non-cloud key that isn't this exact local install, rather
// than silently sharing state across unrelated identities.
function assertLocalStorageKey(storageKey) {
  if (!isCloudKey(storageKey) && storageKey !== `installation:${getInstallationId()}`) {
    throw new Error(
      `permissions: "${storageKey}" is not this local install's own key and not a cloud account — ` +
      `refusing rather than sharing real permission state across unrelated identities.`
    );
  }
}

function load(file, fallback) {
  try { return JSON.parse(fs.readFileSync(p(file), 'utf8')); } catch { return fallback; }
}
function save(file, data) {
  const full = p(file);
  atomicWriteJsonSync(full, data);
}

// Session-scope grants are process-lifetime, in-memory, never written to disk
// or the database — restarting the process clears them, matching "session".
const _sessionGrants = new Map(); // storageKey -> Set<actionId>

function auditLocal(storageKey, event) {
  if (isCloudKey(storageKey)) return; // hosted-mode audit trail: not yet built (documented limitation)
  try {
    const log = load('permission_audit.json', []);
    log.push({ ...event, at: new Date().toISOString() });
    if (log.length > 500) log.splice(0, log.length - 500);
    save('permission_audit.json', log);
  } catch { /* audit is best-effort, never blocks the actual permission check */ }
}

function notExpired(g) {
  return !g.expiresAt || new Date(g.expiresAt) > new Date();
}

export async function hasGrant(storageKey, actionId) {
  assertLocalStorageKey(storageKey);
  if (_sessionGrants.get(storageKey)?.has(actionId)) return true;

  if (isCloudKey(storageKey)) {
    const sb = getSupabaseAdmin();
    if (!sb) return false;
    const { data, error } = await sb.from('sammy_permission_grants').select('*')
      .eq('account_user_id', accountIdFrom(storageKey)).eq('action_id', actionId).maybeSingle();
    if (error || !data || data.revoked) return false;
    return notExpired({ expiresAt: data.expires_at });
  }
  const grants = load('permission_grants.json', []);
  const g = grants.find((x) => x.actionId === actionId);
  return !!g && !g.revoked && notExpired(g);
}

export async function grantPermission(storageKey, actionId, scope = 'always', opts = {}) {
  assertLocalStorageKey(storageKey);
  if (!['once', 'session', 'always'].includes(scope)) throw new Error('permissions: invalid scope');
  auditLocal(storageKey, { type: 'grant', actionId, scope });
  if (scope === 'once') return { persisted: false };

  if (scope === 'session') {
    if (!_sessionGrants.has(storageKey)) _sessionGrants.set(storageKey, new Set());
    _sessionGrants.get(storageKey).add(actionId);
    return { persisted: false, sessionOnly: true };
  }

  // scope === 'always'
  const expiresAt = opts.expiresAt || null;
  if (isCloudKey(storageKey)) {
    const sb = _clientFor(opts.accessToken);
    if (!sb) throw new Error('permissions: SUPABASE not configured');
    // account_user_id is taken from the storageKey (the account), and RLS
    // (with check auth.uid() = account_user_id) rejects any mismatch when the
    // caller's JWT is used — so a token can never grant another account.
    const { error } = await sb.from('sammy_permission_grants').upsert({
      account_user_id: accountIdFrom(storageKey), action_id: actionId, scope: 'always',
      expires_at: expiresAt, revoked: false, granted_at: new Date().toISOString(),
    }, { onConflict: 'account_user_id,action_id' });
    if (error) throw new Error('permissions.grant: ' + error.message);
    return { persisted: true };
  }
  const grants = load('permission_grants.json', []);
  const existing = grants.find((x) => x.actionId === actionId);
  const now = new Date().toISOString();
  if (existing) { Object.assign(existing, { scope: 'always', revoked: false, expiresAt, grantedAt: now }); }
  else { grants.push({ actionId, scope: 'always', grantedAt: now, expiresAt, revoked: false }); }
  save('permission_grants.json', grants);
  return { persisted: true };
}

export async function revokePermission(storageKey, actionId, opts = {}) {
  assertLocalStorageKey(storageKey);
  auditLocal(storageKey, { type: 'revoke', actionId });
  _sessionGrants.get(storageKey)?.delete(actionId);

  if (isCloudKey(storageKey)) {
    const sb = _clientFor(opts.accessToken);
    if (!sb) return { ok: false };
    const { error } = await userScoped(sb, 'sammy_permission_grants', accountIdFrom(storageKey))
      .update({ revoked: true }).eq('action_id', actionId);
    return { ok: !error };
  }
  const grants = load('permission_grants.json', []);
  const g = grants.find((x) => x.actionId === actionId);
  if (g) { g.revoked = true; save('permission_grants.json', grants); }
  return { ok: true };
}

// Rule Zero fix (2026-07-28 honesty sweep): this used to return `[]` both when
// Supabase wasn't configured AND on a genuine query error (the `error` field
// wasn't even being checked) — silently rendering as "you have zero standing
// permissions" when the true state was "this couldn't be checked." Every
// sibling write in this same file (grantPermission's cloud path) already
// throws on the identical missing-config case; this was the one inconsistent,
// silently-swallowed read. hasGrant()'s existing fail-CLOSED behavior on
// error (deny, so Sammy re-asks for confirmation) is deliberately left
// unchanged — that's the safe direction for a security gate, unlike this
// read-only listing, which has no safety reason to hide a failure as "empty."
// server.js's GET /api/permissions route already has a try/catch that turns a
// thrown error into an honest 500 — no caller-side change needed for this fix.
export async function listGrants(storageKey, opts = {}) {
  assertLocalStorageKey(storageKey);
  if (isCloudKey(storageKey)) {
    const sb = _clientFor(opts.accessToken);
    if (!sb) throw new Error('permissions.listGrants: SUPABASE not configured');
    const { data, error } = await userScoped(sb, 'sammy_permission_grants', accountIdFrom(storageKey))
      .select('*').eq('revoked', false);
    if (error) throw new Error('permissions.listGrants: ' + error.message);
    return data || [];
  }
  return load('permission_grants.json', []).filter((g) => !g.revoked);
}
