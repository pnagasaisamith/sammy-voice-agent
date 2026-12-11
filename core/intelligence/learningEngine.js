// ─────────────────────────────────────────────────────────────────────────────
// core/intelligence/learningEngine.js — LearningEngine (per
// 17-LOCAL-INTELLIGENCE-ARCHITECTURE.md). "Yes, Cursor" -> permanently maps
// "cursor" -> the Cursor entity. Deliberately thin: AliasStore.learn()
// already overwrites rather than duplicates on a repeat alias (verified in
// aliasStore's own tests — "relearning overwrites, single mapping"), so a
// correction is simply a second learn() call with the right entity. No
// separate correction-tracking state needed — Rule Zero: don't build
// machinery the underlying store already provides.
// ─────────────────────────────────────────────────────────────────────────────
import * as aliasStore from './aliasStore.js';

// The user confirmed a resolution ("Yes, Cursor") — teach it for next time.
export async function recordConfirmation(storageKey, userSaid, resolvedEntity) {
  if (!userSaid || !resolvedEntity) throw new Error('learningEngine.recordConfirmation: userSaid and resolvedEntity are required');
  return aliasStore.learn(storageKey, userSaid, resolvedEntity);
}

// The user corrected a WRONG resolution — relearn with the right entity.
// wrongEntity is accepted for caller-side logging/telemetry clarity; it has
// no effect on AliasStore's state (a single learn() call already replaces
// whatever was there, per AliasStore's own verified overwrite semantics).
export async function recordCorrection(storageKey, userSaid, wrongEntity, rightEntity) {
  if (!userSaid || !rightEntity) throw new Error('learningEngine.recordCorrection: userSaid and rightEntity are required');
  return aliasStore.learn(storageKey, userSaid, rightEntity);
}

export async function recordForget(storageKey, userSaid) {
  return aliasStore.forget(storageKey, userSaid);
}
