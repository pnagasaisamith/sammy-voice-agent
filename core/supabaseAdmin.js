// ── Shared server-side Supabase client (service role) ───────────────────────
// One client, lazily created, used by anything that needs to verify sessions
// or read/write hosted per-account data. Returns null when unconfigured so a
// local-only install never even attempts a network client — that path must
// stay fully offline-capable.
import { createClient } from '@supabase/supabase-js';
import WebSocket from 'ws'; // Node 20 has no native WebSocket; supabase-js v2 needs one at client init

let _client = null;
let _attempted = false;

export function getSupabaseAdmin() {
  if (_attempted) return _client;
  _attempted = true;
  const url = process.env.SUPABASE_URL || '';
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!url || !key) return null;
  _client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { transport: WebSocket }, // we never use realtime, but the client constructs it eagerly
  });
  return _client;
}

// storageKey helpers shared by every module that reads/writes per-user data.
export const LOCAL_PREFIX = 'installation:';
export const CLOUD_PREFIX = 'account:';

export function isCloudKey(storageKey) {
  return typeof storageKey === 'string' && storageKey.startsWith(CLOUD_PREFIX);
}

export function accountIdFrom(storageKey) {
  return isCloudKey(storageKey) ? storageKey.slice(CLOUD_PREFIX.length) : null;
}
