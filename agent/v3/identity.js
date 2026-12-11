// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/identity.js — WHO IS THIS MISSION ACTING FOR?
//
// ── WHY THIS FILE EXISTS ────────────────────────────────────────────────────
//
// The v3 loop originally defaulted its actor to the string 'local'. That looked
// harmless and was not. core/permissions.js refuses it outright:
//
//   permissions: "local" is not this local install's own key and not a cloud
//   account — refusing rather than sharing real permission state across
//   unrelated identities.
//
// That refusal is a FEATURE, added after a live bug where granting a permission
// under a made-up storage key changed the real account's real settings. The
// correct local key is `installation:<id>`, and every subsystem that stores
// anything per-user (memory, permissions, ui store) keys on it.
//
// So: one place decides what a storage key is, and it is never a literal.
// ─────────────────────────────────────────────────────────────────────────────

import { getInstallationId } from '../../core/installation.js';

/** This install's own storage key. */
export function localStorageKey() {
  return `installation:${getInstallationId()}`;
}

/**
 * Normalise whatever a caller passed as an actor into one we can safely hand to
 * permissions and memory.
 *
 * A cloud key (`account:…`) is passed through untouched — that is a real,
 * verified identity. Anything else, including the old 'local' literal and
 * `undefined`, resolves to THIS INSTALL. A model-supplied value never reaches
 * here: routes.js builds the actor from the authenticated request context.
 */
export function resolveActor(actor) {
  const key = String(actor?.storageKey || '');
  const isCloud = key.startsWith('account:');
  const isThisInstall = key.startsWith('installation:');
  return {
    storageKey: (isCloud || isThisInstall) ? key : localStorageKey(),
    authMode: actor?.authMode || 'local',
  };
}
