// ─────────────────────────────────────────────────────────────────────────────
// agent/slotFillingEngine.js — GENERAL cross-turn slot-filling / missing-
// information mechanism (founder directive, 2026-08-18: "the same mechanism
// must work for ANY capability that has required parameters... NOT a
// WhatsApp-special-case"). Real gap this closes: agent/actionEngine.js's
// deterministic match() functions previously either matched a COMPLETE
// command in one message, or matched nothing at all — a fragmented, natural,
// multi-sentence command ("New person. Save contact. Mom, nine eight
// seven...", each sentence its own turn — real, live-reported, 2026-08-18)
// silently failed on every single fragment, with zero acknowledgment.
//
// ARCHITECTURE (per the founder's explicit "do not build a separate memory
// system" instruction): this is a thin layer ON TOP of agent/
// conversationState.js's EXISTING pendingTask/slots primitive — the exact
// same mechanism server.js already uses for compound_task_disambiguation,
// file_disambiguation, and goal_discovery_clarify (grep server.js for
// `allPendingList.find`). A slot-fill in progress is just another pending
// task, marked actionId:'slot_fill', found the same way, expiring on the
// same TTL (agent/conversationState.js's PENDING_MAX_AGE_MS) — so it is
// explicitly TEMPORARY state, never promoted to durable memory just because
// a name was mentioned (the founder's own "separate temporary slot state
// from durable memory" requirement). Only the FINAL, complete action result
// (e.g. whatsapp_contact's real save) touches durable storage, exactly as it
// already did before this module existed.
//
// SCOPE, stated honestly: this is deterministic, regex/heuristic extraction
// per slot (phone numbers, short names, message text) — NOT a second LLM
// reasoning layer. That is a deliberate choice, not an oversight: forcing
// every "what's the phone number?" follow-up through a reasoning call would
// burn scarce Groq/Gemini free-tier quota (already rate-limited once this
// session) on work a regex does correctly and instantly. Genuinely
// open-ended slots (a full multi-line message body) simply take the raw
// text verbatim — no extraction needed for those.
// ─────────────────────────────────────────────────────────────────────────────

import { upsertPendingTask, getPendingTasks, clearPendingTask } from './conversationState.js';
import { getActionById, detectActions } from './actionEngine.js';

// ── Per-action slot schemas ──────────────────────────────────────────────────
// `order`: which slot to ask for first when multiple are missing.
// Each slot: { ask(known) -> question string, extract(rawText, known) -> value|null }.
// `extract` returning null means "this reply doesn't look like an answer to
// THIS slot" — the caller uses that to distinguish a real answer from a
// derailment (a brand-new, unrelated command) rather than guessing wrong.
// ── Non-answers (2026-08-22) ────────────────────────────────────────────────
// Hesitation, confusion and refusals are NOT values. Any slot whose value
// becomes durable state must reject them, because the failure is silent and
// permanent: the value is saved, and Sammy later repeats it back as fact with
// no way for anything downstream to know it was never really an answer.
//
// Deliberately narrow — only shapes that are non-answers on their own, whole.
// "Mo" is a plausible name; "no" alone is a refusal. Anchored to the entire
// string so a real name that merely CONTAINS one of these ("Noor", "Ideal
// Motors") is never rejected.
const NON_ANSWER_RE = /^(uh+|um+|hm+|er+|ah+|uhh?\s*what|idk|dunno|i (don'?t|dont) know|not sure|no ?idea|nothing|none|n\/?a|null|undefined|what|what\?|huh|who|who\?|which|why|how|nope?|nah|no|yes|yeah|yep|ok(ay)?|maybe|whatever|skip|cancel|stop|nevermind|never mind|\?+|\.+)$/i;

function isNonAnswer(text) {
  return NON_ANSWER_RE.test(String(text || '').trim().replace(/[!.,]+$/, ''));
}

const SLOT_SCHEMAS = {
  whatsapp_contact: {
    order: ['name', 'digits'],
    slots: {
      name: {
        ask: () => `Who's this contact for? (just the name)`,
        extract: (raw) => {
          const t = raw.trim();
          if (!t || /\d{4,}/.test(t) || t.split(/\s+/).length > 3) return null;
          // REJECT HESITATION AND NON-ANSWERS (2026-08-22). The original check
          // was purely structural — no long digit runs, at most three words —
          // so "uhh what", "idk", "hmm", "not sure" and "who?" all sailed
          // through as a person's NAME. A slot fill that accepts confusion as
          // an answer is worse than one that fails: the name reaches
          // whatsapp_contact's real save and becomes DURABLE memory, and Sammy
          // then confidently repeats it back later as if the user had said it.
          //
          // Re-asking costs one turn. Storing a fabricated fact about a real
          // person costs trust, and there is no path that corrects it because
          // nothing downstream knows it was never really an answer.
          if (isNonAnswer(t)) return null;
          // A name has to contain letters. Pure punctuation or emoji is not a
          // failed guess to store, it is a non-answer.
          if (!/[a-zÀ-￿]/i.test(t)) return null;
          return t;
        },
      },
      digits: {
        ask: (known) => `Got it — what's ${known.name}'s number?`,
        extract: (raw) => {
          const digits = raw.replace(/\D/g, '');
          return (digits.length >= 8 && digits.length <= 15) ? digits : null;
        },
      },
    },
  },
  whatsapp_send: {
    order: ['to', 'text'],
    slots: {
      to: {
        ask: () => `Who's this message for?`,
        extract: (raw) => {
          const t = raw.trim();
          if (!t || t.split(/\s+/).length > 4) return null;
          // Same non-answer rejection as whatsapp_contact.name, and it matters
          // MORE here: this slot names the RECIPIENT of an outbound message.
          // Accepting "idk" as a recipient means the confirmation prompt reads
          // "send to idk", and a user skimming a yes/no could plausibly approve
          // it. An outbound action is the one class the risk model treats as
          // high by default; its target must be a real answer, not hesitation.
          if (isNonAnswer(t)) return null;
          if (!/[a-zÀ-￿]/i.test(t)) return null;
          return t;
        },
      },
      text: {
        ask: (known) => `Got it — what should I say to ${known.to}?`,
        // A message body is open-ended free text — anything non-empty counts,
        // as long as it doesn't look like a brand-new unrelated command
        // (checked separately by the caller before extraction even runs).
        extract: (raw) => (raw.trim() ? raw.trim().slice(0, 800) : null),
      },
    },
  },
  add_note: {
    order: ['text'],
    slots: {
      text: {
        ask: () => `What should the note say?`,
        extract: (raw) => (raw.trim() ? raw.trim() : null),
      },
    },
  },
};

export function getSlotSchema(actionId) { return SLOT_SCHEMAS[actionId] || null; }

// True if `params` (whatever an action's match() returned) is missing a
// required slot per its schema — the single check server.js needs to decide
// "execute now" vs "ask for the rest."
export function findMissingSlot(actionId, params) {
  const schema = SLOT_SCHEMAS[actionId];
  if (!schema) return null;
  for (const slotName of schema.order) {
    if (params?.[slotName] == null || params[slotName] === '') return slotName;
  }
  return null;
}

// Start (or update) a slot-fill gate. `known` holds whatever slots are
// already filled; the question asked is for the FIRST missing one in
// schema order. Returns the question text, or null if the schema is
// unknown or already complete (caller bug, not a user-facing case).
export function beginSlotFill(key, actionId, known = {}) {
  const schema = SLOT_SCHEMAS[actionId];
  if (!schema || !key) return null;
  const missing = findMissingSlot(actionId, known);
  if (!missing) return null;
  const question = schema.slots[missing].ask(known);
  upsertPendingTask(key, {
    actionId: 'slot_fill',
    steps: [],
    summary: question,
    slots: { targetActionId: actionId, known, askedFor: missing },
  });
  return question;
}

// A message "looks like a brand-new independent command" rather than an
// answer to the pending slot — same guard shape already used by server.js's
// other pending-gate resumes (fileDisambigTask/clarifyTask), reused here for
// consistency rather than a fourth slightly-different heuristic.
function looksLikeNewCommand(message) {
  try {
    const steps = detectActions(message);
    // tier:'forbidden' is a SAFETY CLASSIFICATION (a flagged keyword like
    // "buy"), not a real actionable command — found live via the test
    // battery: "buy milk tomorrow" as a perfectly ordinary note answer
    // matched actionEngine.js's purchase-intent guard and was wrongly read
    // as "the user is issuing a different command," abandoning a valid
    // free-text answer. Only a REAL, executable match counts as a genuine
    // derailment.
    return steps.some((s) => s.action?.tier !== 'forbidden');
  } catch { return false; }
}

// Resume a slot-fill in progress. Returns:
//   null                                    — no slot-fill pending for this key
//   { done: true, actionId, params }        — all slots filled, ready to execute
//   { done: false, question }               — still missing slot(s), re-ask
//   { abandoned: true }                     — message was a new command; gate cleared
export function continueSlotFill(key, message) {
  if (!key) return null;
  const pending = (getPendingTasks(key) || []).find((t) => t.actionId === 'slot_fill');
  if (!pending) return null;

  const { targetActionId, known, askedFor } = pending.slots || {};
  const schema = SLOT_SCHEMAS[targetActionId];
  if (!schema) { clearPendingTask(key, pending.id); return null; }

  // A genuinely new, unrelated command derails the gate rather than being
  // force-fit as an answer (LAW 9's "never revive/hijack unrelated work,"
  // applied here to the mirror case — never let stale gate state HIJACK a
  // new command either). The gate is cleared so it can't also swallow the
  // turn after this one.
  if (looksLikeNewCommand(message)) {
    clearPendingTask(key, pending.id);
    return { abandoned: true };
  }

  const slotDef = schema.slots[askedFor];
  const value = slotDef.extract(message, known);
  if (value == null) {
    // Didn't parse as an answer to THIS slot — re-ask the SAME question
    // rather than silently dropping the gate (an honest "I didn't catch
    // that" beats losing the whole in-progress command over one garbled
    // reply — same recoverability principle as the rest of this session's
    // fixes).
    return { done: false, question: `Didn't catch that — ${slotDef.ask(known)}` };
  }

  const mergedKnown = { ...known, [askedFor]: value };
  const stillMissing = findMissingSlot(targetActionId, mergedKnown);
  if (stillMissing) {
    const nextQuestion = schema.slots[stillMissing].ask(mergedKnown);
    upsertPendingTask(key, {
      actionId: 'slot_fill',
      steps: [],
      summary: nextQuestion,
      slots: { targetActionId, known: mergedKnown, askedFor: stillMissing },
    });
    return { done: false, question: nextQuestion };
  }

  clearPendingTask(key, pending.id);
  return { done: true, actionId: targetActionId, params: mergedKnown };
}

// Convenience for server.js: given a resolved action+params from
// detectActions(), decide whether to execute now or start a slot-fill.
// Returns null when the action has no schema or is already complete
// (execute as normal); otherwise the question to ask.
export function maybeBeginSlotFill(key, action, params) {
  if (!action?.id || !SLOT_SCHEMAS[action.id]) return null;
  const missing = findMissingSlot(action.id, params);
  if (!missing) return null;
  return beginSlotFill(key, action.id, params);
}

export { SLOT_SCHEMAS as __SLOT_SCHEMAS_FOR_TESTS };
