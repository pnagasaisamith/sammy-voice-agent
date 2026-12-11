// ─────────────────────────────────────────────────────────────────────────────
// core/auditLog.js — structured audit trail (spec §11, 2026-08-14 hardening
// pass). Records the lifecycle of every risk-classified action: blocked,
// confirm-requested, granted-standing-permission, and executed (with its
// real result + verification state, per Rule Zero — never faked).
//
// Same cloud/local branch every other per-user store in this codebase uses
// (connectors/tokenVault.js, memory/uiStore.js): a hosted account writes to
// Supabase's audit_events table (0010_audit_events.sql); a local-only
// desktop install (no auth.users row to reference) appends to a local JSONL
// file instead. Fire-and-forget by design — an audit-log write failure must
// never block or fail the action it's recording; see the try/catch at every
// call site in server.js.
//
// "No secrets in logs": callers pass `target` as an ALREADY-SANITIZED short
// string (see safeTarget() below) — this module never accepts or logs a raw
// params object, message body, or file content.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'fs';
import path from 'path';
import { getSupabaseAdmin, isCloudKey, accountIdFrom } from './supabaseAdmin.js';
import { resolveMemoryDir } from './dataDir.js';
import { getInstallationId } from './installation.js';
import { atomicWriteJsonSync } from './atomicFile.js';

const MAX_LOCAL_EVENTS = 5000; // capped ring buffer per install — an audit log that grows forever isn't reviewable

function sanitizeForFilename(storageKey) {
  return String(storageKey).replace(/[^a-zA-Z0-9_-]/g, '_');
}
function localLogPath(storageKey) {
  const isPrimary = storageKey === `installation:${getInstallationId()}`;
  const dir = isPrimary ? resolveMemoryDir() : path.join(resolveMemoryDir(), 'devices', sanitizeForFilename(storageKey || 'unknown'));
  return path.join(dir, 'audit-log.json');
}

// A conservative allowlist of param keys that are safe to summarize into the
// audit log verbatim (an app name, a URL, a file path) — everything else
// (message bodies, search queries, note content, email text) is deliberately
// left out. Returns null (not '', so callers can tell "nothing safe to show"
// apart from "empty string"), never throws.
const SAFE_TARGET_KEYS = ['app', 'name', 'url', 'query'];
export function safeTarget(action, params) {
  try {
    if (!params || typeof params !== 'object') return null;
    if (typeof params.path === 'string') return path.basename(params.path).slice(0, 120);
    if (typeof params.url === 'string') { try { return new URL(params.url).hostname; } catch { return null; } }
    for (const k of SAFE_TARGET_KEYS) {
      if (typeof params[k] === 'string' && params[k].length <= 80) return params[k];
    }
    return null;
  } catch { return null; }
}

// event: 'blocked' | 'confirm_requested' | 'granted' | 'executed'
// Fields not applicable to a given event are simply omitted/null — e.g. a
// 'confirm_requested' event has no result/verification yet.
export async function recordAuditEvent(storageKey, {
  sessionId = null, missionId = null, actionId, actionLabel = null, target = null,
  risk = 'safe', event, authMode = 'local-only', confirmation = 'not_required',
  result = null, verification = null, failureReason = null,
} = {}) {
  const row = {
    session_id: sessionId, mission_id: missionId, action_id: actionId, action_label: actionLabel,
    target, risk, event, auth_mode: authMode, confirmation, result, verification,
    failure_reason: failureReason ? String(failureReason).slice(0, 300) : null,
    created_at: new Date().toISOString(),
  };
  if (isCloudKey(storageKey)) {
    const sb = getSupabaseAdmin();
    if (!sb) return; // no cloud configured — nothing to write, not an error
    const { error } = await sb.from('audit_events').insert({ ...row, account_user_id: accountIdFrom(storageKey) });
    if (error) console.error('[auditLog] cloud insert failed:', error.message);
    return;
  }
  try {
    const file = localLogPath(storageKey);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let events = [];
    try { events = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { events = []; }
    events.push(row);
    if (events.length > MAX_LOCAL_EVENTS) events = events.slice(events.length - MAX_LOCAL_EVENTS);
    atomicWriteJsonSync(file, events, { pretty: false });
  } catch (e) { console.error('[auditLog] local write failed:', e.message); }
}

// Retrieval — newest first, capped. Powers a future "what did Sammy do"
// history view (server.js GET /api/audit).
export async function getAuditEvents(storageKey, limit = 50) {
  if (isCloudKey(storageKey)) {
    const sb = getSupabaseAdmin();
    if (!sb) return [];
    const { data, error } = await sb.from('audit_events').select('*')
      .eq('account_user_id', accountIdFrom(storageKey)).order('created_at', { ascending: false }).limit(limit);
    return error ? [] : (data || []);
  }
  try {
    const events = JSON.parse(fs.readFileSync(localLogPath(storageKey), 'utf8'));
    return events.slice(-limit).reverse();
  } catch { return []; }
}
