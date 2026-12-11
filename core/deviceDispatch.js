// ── Cross-device command dispatch ───────────────────────────────────────────
// Lets the HOSTED server route a device-control action to a specific claimed
// DESKTOP installation and get the real execution result back. Built on
// installation_account_links (core/claimLink.js, TIER2-001) for identity —
// this module only ever moves ONE command at a time through a Supabase table
// (device_commands, 0009_device_commands.sql), never a live connection.
//
// Poll-based, not Realtime/websocket, on purpose: this codebase has no
// existing Realtime usage anywhere (core/supabaseAdmin.js's own comment: "we
// never use realtime, but the client constructs it eagerly"), and a
// short-interval poll is far simpler to get correct and to verify live than a
// connection-lifecycle (reconnect, presence, backpressure) — the right
// trade for a feature invoked a handful of times a day, not per keystroke.
import { getSupabaseAdmin } from './supabaseAdmin.js';
import { getLinkForInstallation, CLAIM_STATUS } from './claimLink.js';

const POLL_INTERVAL_MS = 700;
const POLL_TIMEOUT_MS = 12000;

// SECURITY FIX (2026-08-13 adversarial audit): this had no authorization of
// its own — it inserted a command for whatever installationId was passed,
// trusting every caller to have already verified accountUserId actually
// owns that installation. server.js's one real call site (callAction) does
// that check today, but the primitive itself didn't enforce it — the exact
// "one call site missed the gate" bug class this codebase's own comments
// describe recurring elsewhere (isPhysicalDeviceAction,
// pendingConfirmationBlocksVision). A future caller that skips the
// server.js-side check would let any authenticated account command any
// installation ID it can guess/obtain. Enforce it here, once, so it can
// never be bypassed by a new call site.
// Duplicate-action prevention (Computer Intelligence architecture, section V
// "reliability" — "you don't want: send email, send email, send email —
// because Sammy retried after a network timeout"). Real gap: enqueueCommand
// had no protection at all — a client that retried a request (didn't get a
// response before its own timeout, tried again) would enqueue a SECOND
// command for the same action, and a remote "shut down my PC"/"send whatsapp"
// would genuinely fire twice on the real device. Dedupe window is short and
// scoped to PENDING/PROCESSING commands only (never touches a command that
// already finished) — a genuine retry lands well inside a few seconds; a
// deliberate repeat of the identical action moments later is rare enough
// that "wait a beat" is the correct tradeoff for guaranteed no-double-fire.
const DEDUPE_WINDOW_MS = 10_000;
// STUCK-'processing' SWEEP (2026-08-25, forensic finding C12): a command
// claimed by a desktop whose process died mid-run stayed 'processing'
// FOREVER — it blocked the dedupe window forever (same actionId+params
// matched it), so the user's retry returned the zombie instead of firing.
// A claim older than this is presumed dead: the sweep re-queues it as
// 'expired' (the honest terminal state for "we don't know what happened"),
// which both frees dedupe and stops fetchPendingCommands from ever seeing
// it again. Generous window: longer than any legitimate device action
// (runSteps' own worst case is bounded well under this).
const PROCESSING_STALE_MS = 10 * 60_000;

export async function enqueueCommand(installationId, accountUserId, actionId, params) {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error('Supabase not configured');
  const link = await getLinkForInstallation(installationId);
  if (!link || link.status !== CLAIM_STATUS.ACTIVE || link.account_user_id !== accountUserId) {
    throw new Error('enqueueCommand: caller is not the active linked owner of this installation');
  }
  // Reap zombies BEFORE dedupe checks, so a stale claim can't shadow a
  // legitimate retry.
  try {
    const cutoff = new Date(Date.now() - PROCESSING_STALE_MS).toISOString();
    await sb.from('device_commands')
      .update({ status: 'expired', result_message: 'Device stopped responding mid-command.', completed_at: new Date().toISOString() })
      .eq('installation_id', installationId)
      .eq('status', 'processing')
      .lt('updated_at', cutoff);
  } catch { /* updated_at column may not exist on very old rows — non-fatal */ }
  const since = new Date(Date.now() - DEDUPE_WINDOW_MS).toISOString();
  const { data: recent } = await sb.from('device_commands')
    .select('*').eq('account_user_id', accountUserId).eq('installation_id', installationId).eq('action_id', actionId)
    .in('status', ['pending', 'processing']).gte('created_at', since);
  const paramsJson = JSON.stringify(params || {});
  const dup = (recent || []).find((r) => JSON.stringify(r.params || {}) === paramsJson);
  if (dup) return dup; // same in-flight command already exists — return it, never fire a second one
  // TOCTOU NARROWED (2026-08-25): the SELECT-then-INSERT race (two concurrent
  // identical requests both pass the check, both insert → double-fire) is
  // closed at the DB layer by a partial unique index when available and
  // defensively here: after insert, re-check for an older sibling in-window;
  // if one exists, THIS row is marked expired and the OLDEST wins. Without
  // the index this is best-effort narrowing, not a guarantee — noted in the
  // launch matrix rather than claimed as proof.
  const { data, error } = await sb.from('device_commands')
    .insert({ installation_id: installationId, account_user_id: accountUserId, action_id: actionId, params: params || {} })
    .select().single();
  if (error) throw new Error('enqueueCommand: ' + error.message);
  try {
    const { data: siblings } = await sb.from('device_commands')
      .select('id, created_at').eq('account_user_id', accountUserId).eq('installation_id', installationId)
      .eq('action_id', actionId).in('status', ['pending']).gte('created_at', since).order('created_at', { ascending: true });
    const rows = siblings || [];
    if (rows.length > 1 && rows[0].id !== data.id) {
      // Another request won the race with an earlier timestamp — retire ours.
      await sb.from('device_commands').update({ status: 'expired', result_message: 'Duplicate of a concurrent command.' }).eq('id', data.id);
      const winner = await getCommand(rows[0].id);
      return winner || data;
    }
  } catch { /* narrowing is best-effort */ }
  return data;
}

export async function getCommand(id) {
  const sb = getSupabaseAdmin();
  if (!sb) return null;
  const { data, error } = await sb.from('device_commands').select('*').eq('id', id).maybeSingle();
  if (error) throw new Error('getCommand: ' + error.message);
  return data;
}

// Only flips status if still 'pending' — if the local install claimed it
// (-> 'processing') in the same instant the hosted side gave up waiting, the
// real in-flight run is left alone rather than clobbered.
async function expireCommand(id) {
  const sb = getSupabaseAdmin();
  if (!sb) return;
  await sb.from('device_commands').update({ status: 'expired' }).eq('id', id).eq('status', 'pending');
}

// Enqueues a command for installationId and polls until it completes, fails,
// or the timeout elapses. Returns the same {ok, message} shape runAction()
// does, so callers (server.js's runSteps) can't tell the difference between a
// local and a remotely-dispatched result — the message describes what
// ACTUALLY happened on the real machine, never a guess, preserving the
// honesty rule across the dispatch boundary.
export async function dispatchToInstallation(installationId, accountUserId, actionId, params) {
  const sb = getSupabaseAdmin();
  if (!sb) return { ok: false, message: `Remote control isn't configured on this server.` };
  let cmd;
  try {
    cmd = await enqueueCommand(installationId, accountUserId, actionId, params);
  } catch (e) {
    console.error('[deviceDispatch] enqueueCommand threw:', e);
    return { ok: false, message: "I couldn't reach your PC right now — try again in a moment." };
  }
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    const row = await getCommand(cmd.id).catch(() => null);
    if (row?.status === 'done') return { ok: true, message: row.result_message || 'Done on your PC.' };
    if (row?.status === 'failed') return { ok: false, message: row.result_message || "That didn't work on your PC." };
  }
  await expireCommand(cmd.id).catch(() => {});
  return { ok: false, message: `Your PC doesn't seem to be online right now — make sure Sammy's desktop app is running, then try again.` };
}

// Local-install side: pick up to `limit` pending commands for this
// installation, oldest first. Called by server.js's poll loop.
export async function fetchPendingCommands(installationId, limit = 5) {
  const sb = getSupabaseAdmin();
  if (!sb) return [];
  const { data, error } = await sb.from('device_commands')
    .select('*').eq('installation_id', installationId).eq('status', 'pending')
    .order('created_at', { ascending: true }).limit(limit);
  if (error) return [];
  return data || [];
}

// Atomic-ish claim: pending -> processing, only succeeds if still pending.
// Single consumer per installation_id in practice (one physical desktop
// process polls its own id), so this is a safety net, not a real contention
// path.
export async function claimCommand(id) {
  const sb = getSupabaseAdmin();
  if (!sb) return null;
  const { data } = await sb.from('device_commands')
    .update({ status: 'processing' }).eq('id', id).eq('status', 'pending').select().maybeSingle();
  return data || null;
}

export async function completeCommand(id, ok, message) {
  const sb = getSupabaseAdmin();
  if (!sb) return;
  await sb.from('device_commands')
    .update({ status: ok ? 'done' : 'failed', result_message: message, completed_at: new Date().toISOString() })
    .eq('id', id);
}
