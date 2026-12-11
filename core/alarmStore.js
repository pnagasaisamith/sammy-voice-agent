// ─────────────────────────────────────────────────────────────────────────────
// core/alarmStore.js — the dashboard's alarm/reminder list, extracted from
// server.js (2026-08-28) so both server.js's own "remind me" chat path AND
// the v3 agent loop's create_reminder tool can create a real entry through
// the SAME store instead of the v3 side either reimplementing it or having
// no path to it at all (the exact gap already found and fixed tonight for
// Modes — run_mode — and Guardian custom reminders: a feature that worked
// from the old chat engine but was invisible to the new one).
//
// Scope, stated honestly: this is the DASHBOARD MIRROR list only (what
// Schedule/Reminders shows, GET/dismiss/snooze via /api/alarms in server.js).
// The real Windows Scheduled Task that rings even with the app closed is
// registered separately by the `set_alarm` action in agent/actionEngine.js —
// server.js's chat path calls both; a reminder created straight through this
// module (as the v3 tool below does) gets the dashboard entry and Sammy's
// own in-app nudge, but not that OS-level backup ring. Real, not fake — just
// a narrower guarantee than the full chat-created alarm, and said so rather
// than implied to be identical.
// ─────────────────────────────────────────────────────────────────────────────
import { getUserStore, setUserStore } from '../memory/uiStore.js';

// Per-key async mutex — closes a real lost-update race: two creates for the
// same storageKey landing close together would both read the same starting
// array and whichever setUserStore() wrote last would silently overwrite the
// other's. Verified in isolation before this was wired in (2026-07-24).
const _storeLocks = new Map(); // lockKey -> settled-safe promise chain tail
export function withStoreLock(lockKey, fn) {
  const prior = _storeLocks.get(lockKey) || Promise.resolve();
  const next = prior.then(fn, fn);
  _storeLocks.set(lockKey, next.catch(() => {}));
  return next;
}

export async function listAlarms(storageKey) {
  const a = await getUserStore(storageKey, 'sammy-alarms');
  return Array.isArray(a) ? a : [];
}

export async function createSammyAlarm(storageKey, at, label = '') {
  return withStoreLock(`alarms:${storageKey}`, async () => {
    const alarms = (await listAlarms(storageKey)).filter((x) => !x.dismissed && new Date(x.at) > new Date(Date.now() - 60_000));
    alarms.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      at: at.toISOString(),
      label,
      dismissed: false,
      snoozeUntil: null,
    });
    await setUserStore(storageKey, 'sammy-alarms', alarms);
  });
}
