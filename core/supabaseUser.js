// ── User-scoped Supabase access (RLS-enforcing) ─────────────────────────────
// The shared service-role client in supabaseAdmin.js BYPASSES row-level security.
// It must ONLY be used for platform operations (session verification, auth
// admin, installation linking). Ordinary per-account data (memory, connectors,
// devices, missions, permissions, ui-store, audit events) MUST go through a
// client built from the END USER's JWT so Postgres RLS (auth.uid() = account_user_id)
// is actually enforced. This module provides that path plus a code-level guard
// (userScoped) that forces the owner filter even if RLS is somehow off.
import { createClient } from '@supabase/supabase-js';
import WebSocket from 'ws';
import { getSupabaseAdmin, isCloudKey } from './supabaseAdmin.js';

function _url() {
  return process.env.SUPABASE_URL || '';
}

// Build a Supabase client authenticated as the END USER (their JWT). RLS then
// applies. Returns null when unconfigured or no token — callers MUST fall back
// to an explicit deny / local path, never silently to the service-role client.
export function getUserSupabase(accessToken) {
  const u = _url();
  if (!u || !accessToken) return null;
  return createClient(u, accessToken, {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { transport: WebSocket },
  });
}

// Resolve the correct client for a request context. Hosted + caller JWT ⇒
// user-scoped (RLS enforced). Otherwise the platform admin client (used only
// for local single-user installs where there is no multi-tenant risk).
export function supabaseForCtx(ctx) {
  if (ctx && ctx.accessToken) {
    const u = getUserSupabase(ctx.accessToken);
    if (u) return u;
  }
  return getSupabaseAdmin();
}

// Code-level defense-in-depth. Returns a PostgREST query builder already
// scoped to the owner column, so a forgotten filter can NEVER return another
// account's rows. Throws if no accountUserId is supplied (no anonymous scans).
export function userScoped(sb, table, accountUserId, column = 'account_user_id') {
  if (!accountUserId) throw new Error('userScoped: accountUserId is required');
  return sb.from(table).eq(column, accountUserId);
}

// Hosted requests without a caller JWT must NOT reach user data — a service-role
// fallback there would bypass RLS and leak. Local (non-cloud) installs are
// single-user and safe.
export function assertUserContext(ctx) {
  if (ctx && isCloudKey(ctx.storageKey) && !ctx.accessToken) {
    throw new Error('user-scoped access requires the caller JWT in hosted mode');
  }
  return true;
}
