// ── Installation claim/link ─────────────────────────────────────────────────
// Lets an authenticated account claim ownership of a local installation so
// the same Sammy can be reached from web/PWA/Windows under one identity.
// Deliberately NOT a sync engine: claiming writes exactly one row
// (installation_account_links) and moves zero bytes of memory. Selective
// sync of actual data is a separate, later, explicit action per category
// (see memory/dataResidency.js) — this module only ever answers "who owns
// this installation," never "what data should move."
//
// Security model (possession proof): the installation being claimed is ALWAYS
// req.ctx.installationId — the server's own resolved identity for the request
// that's physically running on that install. There is no code path that
// claims an installation_id supplied by a request body; you cannot claim an
// installation you are not currently running.
import { getSupabaseAdmin } from './supabaseAdmin.js';

export const CLAIM_STATUS = { ACTIVE: 'active', UNLINKED: 'unlinked' };

function requireAdmin() {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error('claimLink: SUPABASE_SERVICE_ROLE_KEY not configured');
  return sb;
}

// What (if anything) owns this installation right now. Returns null if never
// claimed, or the active/unlinked link row.
export async function getLinkForInstallation(installationId) {
  const sb = requireAdmin();
  const { data, error } = await sb.from('installation_account_links')
    .select('*').eq('installation_id', installationId).maybeSingle();
  if (error) throw new Error('claimLink.getLinkForInstallation: ' + error.message);
  return data;
}

// All installations an account has ever linked (active or unlinked). Wired to
// GET /api/account/claimed-installations (server.js) — comment corrected
// 2026-07-15 (multi-user foundation audit); it previously said "not exposed
// by any route yet," which was stale.
export async function getLinksForAccount(accountUserId) {
  const sb = requireAdmin();
  const { data, error } = await sb.from('installation_account_links')
    .select('*').eq('account_user_id', accountUserId).order('linked_at', { ascending: false });
  if (error) throw new Error('claimLink.getLinksForAccount: ' + error.message);
  return data || [];
}

// Claim installationId for accountUserId. Fails clearly (does not silently
// no-op) if:
//   - it's already actively claimed by ANY account (including this one)
//   - the insert violates the primary key some other way (race)
// Re-claiming after an explicit unlink is allowed (a fresh row, since the
// unlinked row's PK still exists — see unlink()/reclaim() below).
export async function claimInstallation(installationId, accountUserId) {
  if (!installationId || !accountUserId) {
    throw new Error('claimLink.claimInstallation: installationId and accountUserId are both required');
  }
  const sb = requireAdmin();
  const existing = await getLinkForInstallation(installationId);
  if (existing && existing.status === CLAIM_STATUS.ACTIVE) {
    if (existing.account_user_id === accountUserId) {
      return { ok: true, alreadyClaimed: true, link: existing };
    }
    return { ok: false, reason: 'already_claimed_by_another_account' };
  }
  if (existing && existing.status === CLAIM_STATUS.UNLINKED) {
    // Re-claim: flip the same row active again under the (possibly new) owner.
    const { data, error } = await sb.from('installation_account_links')
      .update({ account_user_id: accountUserId, status: CLAIM_STATUS.ACTIVE, linked_at: new Date().toISOString() })
      .eq('installation_id', installationId).select().single();
    if (error) return { ok: false, reason: 'db_error', detail: error.message };
    return { ok: true, alreadyClaimed: false, link: data };
  }
  const { data, error } = await sb.from('installation_account_links')
    .insert({ installation_id: installationId, account_user_id: accountUserId, status: CLAIM_STATUS.ACTIVE })
    .select().single();
  if (error) {
    // Unique-violation race: someone else claimed it between our check and insert.
    return { ok: false, reason: 'already_claimed_by_another_account', detail: error.message };
  }
  return { ok: true, alreadyClaimed: false, link: data };
}

// ── Heartbeat / online state (2026-08-14, Computer Intelligence architecture,
// section L) ─────────────────────────────────────────────────────────────
// Real gap: a claimed installation showed as "linked" forever, even for a
// laptop that had been powered off for months — no way to tell "reachable
// right now" from "was claimed once." Piggybacks on the EXISTING remote-
// dispatch poll loop (server.js, every 3s) rather than a second interval/
// mechanism — one extra column write on a tick that's already happening.
// A single conditional UPDATE (no read-then-write) — 0 rows affected is the
// correct, cheap no-op for an unclaimed/never-linked installation, matching
// this codebase's established "no-ops cheaply" discipline for this exact
// poll loop (see server.js's own comment on it).
export async function touchHeartbeat(installationId) {
  const sb = getSupabaseAdmin();
  if (!sb || !installationId) return; // no Supabase configured, or nothing to touch — silent no-op, never blocks the poll loop
  try {
    await sb.from('installation_account_links')
      .update({ last_seen: new Date().toISOString() })
      .eq('installation_id', installationId).eq('status', CLAIM_STATUS.ACTIVE);
  } catch { /* heartbeat is a bonus signal — never break the actual poll loop over it */ }
}

// Online state is DERIVED from last_seen freshness, never a separately
// stored boolean (a cached "online" flag can silently drift from reality;
// re-deriving it from the real timestamp every read cannot). Threshold is
// ~3x the 3s poll interval — generous enough that a single missed tick
// (a slow query, a GC pause) doesn't flip a genuinely-online device to
// "offline" and back, per real interval math, not a guessed constant.
const ONLINE_THRESHOLD_MS = 10_000;
export function isOnline(lastSeenIso) {
  if (!lastSeenIso) return false;
  const age = Date.now() - new Date(lastSeenIso).getTime();
  return Number.isFinite(age) && age >= 0 && age < ONLINE_THRESHOLD_MS;
}

// Unlink — a status flip, never a delete. History/audit trail survives;
// re-claiming later goes through claimInstallation() again (explicit consent
// each time, no automatic re-attach).
export async function unlinkInstallation(installationId, accountUserId) {
  const sb = requireAdmin();
  const existing = await getLinkForInstallation(installationId);
  if (!existing || existing.status !== CLAIM_STATUS.ACTIVE) {
    return { ok: false, reason: 'not_actively_linked' };
  }
  if (existing.account_user_id !== accountUserId) {
    return { ok: false, reason: 'not_owner' };
  }
  const { data, error } = await sb.from('installation_account_links')
    .update({ status: CLAIM_STATUS.UNLINKED }).eq('installation_id', installationId).select().single();
  if (error) return { ok: false, reason: 'db_error', detail: error.message };
  return { ok: true, link: data };
}
