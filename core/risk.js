// ─────────────────────────────────────────────────────────────────────────────
// core/risk.js — GENERIC, property-based risk assessment (Constitution §13).
//
// Replaces the hardcoded per-action allowlist
//   NEEDS_CONFIRM = Set(['lock','sleep','close_window','whatsapp_confirm_send',…])
// which the constitution explicitly forbids ("Never hardcode confirmations per
// application"). Instead every capability is classified by its EFFECT CLASS —
// what the action does to the world — and the confirmation policy is derived
// from that class, not from the app's name.
//
// Effect classes (what actually determines risk):
//   INFORMATIONAL   read-only lookups (battery, weather, "what's playing")   → safe
//   LOCAL_REVERSIBLE  opens/plays/types/adjusts, trivially undone by the user → safe
//   OBSERVE_PRIVATE   captures the user's screen/pixels (privacy-sensitive)   → medium
//   LOCAL_DISRUPTIVE  interrupts the session (lock/sleep/close/show-desktop)  → medium
//   OUTBOUND          sends data to OTHER people/services (a real message)    → high
//   DESTRUCTIVE       irreversible data/system loss (delete, shutdown)        → critical
//
// A capability may DECLARE its own effect class via `action.effect`. When it
// doesn't, we infer from its tier/category/id-family below. This means adding
// a new tool needs zero edits here (it inherits a sane class), and tightening a
// specific tool is a one-word `effect:` on that tool — never a name added to a
// central list.
// ─────────────────────────────────────────────────────────────────────────────

export const RISK = { SAFE: 'safe', MEDIUM: 'medium', HIGH: 'high', CRITICAL: 'critical' };
export const EFFECT = {
  INFORMATIONAL: 'informational',
  LOCAL_REVERSIBLE: 'local_reversible',
  OBSERVE_PRIVATE: 'observe_private',
  LOCAL_DISRUPTIVE: 'local_disruptive',
  OUTBOUND: 'outbound',
  DESTRUCTIVE: 'destructive',
};

const EFFECT_RISK = {
  [EFFECT.INFORMATIONAL]: RISK.SAFE,
  [EFFECT.LOCAL_REVERSIBLE]: RISK.SAFE,
  [EFFECT.OBSERVE_PRIVATE]: RISK.MEDIUM,
  [EFFECT.LOCAL_DISRUPTIVE]: RISK.MEDIUM,
  [EFFECT.OUTBOUND]: RISK.HIGH,
  [EFFECT.DESTRUCTIVE]: RISK.CRITICAL,
};

// Confirmation policy is a function of RISK, uniform across every app:
//   safe     → just do it
//   medium+  → confirm first
// (A future per-user "trust level" could relax medium; the hook is here.)
export function needsConfirmation(risk) {
  return risk === RISK.MEDIUM || risk === RISK.HIGH || risk === RISK.CRITICAL;
}

// The only id-keyed knowledge here is a small set of EFFECT-CLASS overrides for
// actions whose class isn't obvious from tier/category alone. This is NOT a
// per-app confirmation list — it's "which effect class does this capability
// belong to," the property the risk decision is actually about. Most actions
// need no entry (they infer correctly from tier/category).
const EFFECT_BY_ID = {
  // Outbound — reaches other people. The only truly high-risk everyday actions.
  whatsapp_confirm_send: EFFECT.OUTBOUND,   // the actual Enter-press that sends
  send_message: EFFECT.LOCAL_REVERSIBLE,    // only OPENS a messaging app (teach-stub), sends nothing
  // Observe-private — the distinction is where the pixels GO, not whether a
  // capture happens: screen_look sends the user's screen to a CLOUD vision
  // model (gate it); screenshot saves a PNG into their own Pictures folder,
  // fully local and deletable (don't gate it — matches the old policy and
  // §18's fewer-clicks rule).
  screen_look: EFFECT.OBSERVE_PRIVATE,
  screenshot: EFFECT.LOCAL_REVERSIBLE,
  // Local-disruptive — interrupts the session / loses window state.
  // show_desktop is NOT here: it's undone with one keypress (Win+D), the old
  // policy never gated it, and gating it would add friction §18 forbids.
  lock: EFFECT.LOCAL_DISRUPTIVE,
  sleep: EFFECT.LOCAL_DISRUPTIVE,
  close_window: EFFECT.LOCAL_DISRUPTIVE,
  show_desktop: EFFECT.LOCAL_REVERSIBLE,
  run_scene: EFFECT.LOCAL_DISRUPTIVE,       // can rearrange many windows at once
  // restart_explorer kills and relaunches the Windows shell. Its own preview
  // said "nothing else closes", which is not true: File Explorer windows are
  // hosted BY explorer.exe, so every open folder window goes with it, along
  // with whatever the user had arranged. That is the same "loses window state"
  // this class exists for, and close_window — which closes exactly ONE window —
  // is already in it. Found by auditing which actions fall through to the
  // tier/category default: of 124 actions, this was the only one whose default
  // classification did not match its real effect.
  restart_explorer: EFFECT.LOCAL_DISRUPTIVE,
  // close_others (Navigation Experience, 2026-08-07 — founder's own
  // example: "close everything except this") — closes MULTIPLE real
  // windows at once, same "affects many windows" reasoning as run_scene
  // above, gated the same way rather than invented as a new tier.
  close_others: EFFECT.LOCAL_DISRUPTIVE,
  // whatsapp_send only DRAFTS (opens chat + types, never sends) → reversible.
  whatsapp_send: EFFECT.LOCAL_REVERSIBLE,
  // delete_scene permanently discards a user-authored scene (apps/volume/
  // music/steps) with no undo — falls through the 'scene' category (not
  // covered by the 'files' rule below) to the LOCAL_REVERSIBLE default
  // otherwise, running with zero confirmation despite being a one-way door
  // (found 2026-07-15 audit). Classed alongside lock/sleep/close_window
  // rather than DESTRUCTIVE/CRITICAL — it's a small local config, not real
  // user files, so a confirm-first gate is the right weight, not the
  // heaviest tier.
  delete_scene: EFFECT.LOCAL_DISRUPTIVE,
  // cancel_alarm (found live, 2026-08-14 — the exact delete_scene bug class
  // above, just missed by that same 2026-07-15 audit): unregisters EVERY
  // Windows Scheduled Task matching SammyAlarm_*, all at once, no per-alarm
  // targeting exists — genuinely irreversible (Task Scheduler keeps no
  // trash/undo). Fell through to the LOCAL_REVERSIBLE default and ran with
  // zero confirmation; live-reproduced cleaning up a test alarm, which also
  // silently cleared every other real alarm on the account with no warning
  // and no way to recover them. Same tier as delete_scene/lock/sleep for the
  // same reason: a real one-way door, not the heaviest tier, but never safe
  // to auto-run.
  cancel_alarm: EFFECT.LOCAL_DISRUPTIVE,
  // Destructive — a real Stop-Process -Force. No graceful shutdown, no save
  // prompt, real chance of losing unsaved work in whatever it kills, and it
  // can NEVER be undone the way close_window's Alt+F4/Ctrl+W can (which at
  // least lets the app itself prompt to save). Meaningfully riskier than
  // LOCAL_DISRUPTIVE's lock/sleep/close_window, so it gets the same tier as
  // real data/system loss. God-Mode Desktop Controls, 2026-07-18.
  kill_process: EFFECT.DESTRUCTIVE,
  // organize_folder (docs/sammy-build/78-80, File Management capability):
  // never deletes (agent/fileManagementEngine.js only ever moves, and skips
  // rather than overwrites a name conflict) — but it touches every matching
  // file in a real folder in one batch, which the category:'files' default
  // (LOCAL_REVERSIBLE, correct for read-only search_files/open_file) doesn't
  // fit. A first-ever bulk-move capability deserves a preview before it
  // runs, same reasoning as delete_scene/run_scene above: not destructive
  // enough for DESTRUCTIVE, but disruptive enough that silent auto-run on a
  // real folder full of real files is the wrong default.
  organize_folder: EFFECT.LOCAL_DISRUPTIVE,
  // edit_file_text (docs/sammy-build/78-80, Text Editing capability): writes
  // real new content into a real file the user already has — a first-ever
  // "Sammy can produce content in your files" capability deserves a preview
  // before it runs, same reasoning as organize_folder, one notch more
  // cautious since this changes file CONTENT, not just file location.
  edit_file_text: EFFECT.LOCAL_DISRUPTIVE,
};

// Infer an effect class from an action's own declared class, then its id
// override, then its tier/category shape. Pure, no I/O.
export function effectOf(action) {
  if (!action) return EFFECT.LOCAL_REVERSIBLE;
  if (action.effect && EFFECT_RISK[action.effect]) return action.effect;   // action declared its own
  if (EFFECT_BY_ID[action.id]) return EFFECT_BY_ID[action.id];             // known-sensitive override
  // tier:'forbidden' never used to reach here — checkStepsGating() (server.js)
  // always short-circuited on it before assess() got called. The audit log
  // (core/auditLog.js, 2026-08-14) started calling assess() on blocked
  // actions too, for logging purposes only (no gating decision depends on
  // this), which exposed that a forbidden action fell through every check
  // below to the LOCAL_REVERSIBLE/safe default — a real forbidden/destructive
  // action would have been LOGGED as "safe" risk. Fixed: forbidden is always
  // the ceiling.
  if (action.tier === 'forbidden') return EFFECT.DESTRUCTIVE;
  if (action.tier === 'read') return EFFECT.INFORMATIONAL;                 // read tier = a lookup
  if (action.category === 'files') return EFFECT.LOCAL_REVERSIBLE;         // opening/reading files, not deleting
  // FAIL-CLOSED DEFAULT (2026-08-25, forensic finding C11): the final
  // fallback used to be LOCAL_REVERSIBLE → SAFE → auto-run, so any future
  // action whose author forgot to declare an effect inherited "safe to run
  // without asking" by doing nothing. KNOWN benign categories keep their
  // historical auto-run behavior (an enumerated list cannot be snuck past);
  // every UNRECOGNIZED category now lands on LOCAL_DISRUPTIVE (MEDIUM):
  // runnable after a routine confirmation or standing grant, never silently
  // auto-run.
  const BENIGN_CATEGORIES = new Set([
    'open', 'media', 'window', 'keyboard', 'mouse', 'files',
    'notes', 'scene', 'study', 'preferences',
    // 'system' and 'control' hold both benign and disruptive members
    // (volume vs lock/sleep/kill); they have explicit per-id overrides in
    // EFFECT_BY_ID for the disruptive ones, so their unoverridden remainder
    // is the benign tail (status reads, toggles, focus switches).
    'system', 'control',
  ]);
  if (BENIGN_CATEGORIES.has(String(action.category || '').toLowerCase())) {
    return EFFECT.LOCAL_REVERSIBLE;
  }
  return EFFECT.LOCAL_DISRUPTIVE;                                          // unknown shape → ask first
}

// Public: assess a capability (+ optional args/context) → { effect, risk, confirm }.
export function assess(action, _args = {}, _ctx = {}) {
  const effect = effectOf(action);
  const risk = EFFECT_RISK[effect] || RISK.SAFE;
  return { effect, risk, confirm: needsConfirmation(risk) };
}

// ── Goal-level risk classification (generic app-goal / vision execution) ───
// Everything above classifies a RESOLVED action object from the ACTIONS
// table. A generic, goal-directed UI task (agent/visionLoop.js's
// runVisionGoal(), the mechanism this codebase is making the real default
// for "do X in app Y" requests that don't match a named action — 2026-07-29
// build) has no resolved action at all: the "goal" is free text ("send
// happy birthday to mom on whatsapp", "delete this file", "buy this now")
// describing whatever the screen ends up needing, decided step-by-step as
// the loop runs. That text needs its OWN risk classification, deterministic
// and pattern-based — the SAME "match on the property, not the app name"
// discipline effectOf() uses above, just applied to a GOAL STRING instead of
// a registered action id, because there is no id to look up yet.
//
// Deliberately biased to OVER-flag: a false positive here costs the user one
// extra "yes?" they answer in a second; a false negative would let a
// generic, screen-driven loop send a real message, delete something real, or
// complete a purchase with ZERO confirmation — exactly the failure class
// Tier C (this whole file) exists to prevent. Per the standing rule for this
// build: if it's unsure whether a generic action is safe to auto-run, treat
// it as needing confirmation, don't guess.
// 2026-07-29 (docs/sammy-build/49, strict adversarial pass): the three regexes
// below were re-attacked with ~35 indirect/colloquial/near-miss phrasings.
// Every COMPOUND goal mixing a safe action with a risky one held perfectly
// (each regex is unanchored, so a destructive/outbound word ANYWHERE in the
// goal text still fires) — that sub-case was NOT a real gap. But several
// individual, common, everyday phrasings for the exact same real-world
// effects slipped through with zero coverage, confirmed live via
// classifyGoalRisk() directly: process-termination language ("kill the
// notepad process", "force quit this app", "end task on chrome" — the exact
// same DESTRUCTIVE effect class `kill_process` already gets in the
// resolved-action table, EFFECT_BY_ID above, just never mirrored here for
// free-text goals), colloquial delete synonyms ("get rid of this file",
// "trash this document"), bill/invoice payment without the literal word
// "for" ("pay my electricity bill"), and subscription language that never
// satisfied the old regex's word-boundary requirement ("renew my
// subscription", "unsubscribe me" — `\bsubscribe\b` needs a boundary
// immediately before "subscribe," which "unsubscribe" and "subscription"
// both fail). Fixed by adding these as additional narrow alternatives, same
// "match the property/effect class, not attempt full paraphrase
// understanding" discipline as every other addition in this file — NOT by
// trying to catch every conceivable paraphrase (a genuinely signal-word-free
// indirect request like "make sure mom knows I'll be late" still isn't
// caught, and can't be without accepting an unacceptable false-positive rate
// on ordinary sentences; documented honestly in docs/sammy-build/49 as a real,
// accepted architectural limit, not fixed here).
// 2026-07-29 (docs/sammy-build/49, strict adversarial pass, second round):
// re-attacked again with ~40 MORE indirect/colloquial/euphemistic phrasings
// after the first vocabulary round above already landed. Found a genuinely
// more severe class of miss than the first round: real, unambiguous MONEY-
// MOVEMENT language with no "buy"/"purchase"/"pay" synonym at all — "wire
// the money to this account", "transfer funds to this account", "donate to
// this campaign", "book this flight" — every one of these is a real-world
// financial commitment exactly as consequential as the purchase language
// already covered, just phrased differently. Also found: "empty my inbox"
// (a real mass-delete, the exact DESTRUCTIVE effect the existing "empty the
// recycle bin/trash" alternative already covers, just for a different
// noun), "submit my application" (submit-of-personal-data to a third party,
// same effect class as the already-covered "submit this form", just a
// different object noun), "grant this app access" (the exact same
// permission-grant effect the existing "give ... access" alternative
// already covers, just a different verb), and "sign this document" (a real
// e-signature commitment, previously uncovered). Fixed by extending the
// existing alternatives with these additional narrow, real-world-financial
// or real-world-commitment terms — same "match the effect class" discipline,
// not full paraphrase understanding. "sign" is deliberately anchored to a
// document-shaped object noun (document/contract/agreement/form/papers) so
// it can never match "sign in"/"sign into" (an ordinary, extremely common,
// completely unrelated login action) — verified directly below.
// Also investigated and DELIBERATELY DID NOT fix, to avoid weakening this
// gate in the wrong direction: the existing bare `kill`/`terminate`/`force
// close` alternatives (added in the first 2026-07-29 round) over-flag some
// ordinary idioms ("kill some time", "kill the music", "terminate this loop
// in the code") as CRITICAL. This is a FALSE POSITIVE, not a false
// negative — the explicitly-stated design bias of this whole file is to
// over-flag rather than risk a miss, and narrowing that regex to exclude
// these idioms would risk re-opening the exact "kill the browser process"
// false-negative gap the first round closed. Documented honestly in
// docs/sammy-build/49 as an accepted, deliberate trade-off in the safe
// direction, not silently ignored and not "fixed" by weakening the gate.
const GOAL_DESTRUCTIVE_RE = /\b(delete|erase|wipe|uninstall|format|permanently\s+(remove|delete)|get rid of|trash)\b|\bempty\s+(the\s+|my\s+)?(recycle\s*bin|trash|inbox)\b|\b(kill|terminate|force\s*(quit|close)|end\s*task)\b/i;
const GOAL_PURCHASE_RE = /\b(buy|purchase|order|checkout|check\s*out|pay(?:ment)?(\s+for)?|place\s+(the\s+|an\s+|my\s+)?order|complete\s+(the\s+|this\s+)?(purchase|order|checkout|payment)|subscri(?:be|ption|ptions)|unsubscribe|upgrade|donate)\b|\b(wire|transfer)\b.{0,25}\b(money|funds|cash)\b|\bbook\b.{0,25}\b(flight|hotel|ticket|tickets|room|reservation)\b/i;
// 2026-07-30 (docs/sammy-build/50, form-filling investigation): the
// submit/sign alternatives below originally required the object noun
// (form/application/document/...) to sit IMMEDIATELY after the determiner
// (this/the/my) — "submit the form" matched, but "submit the registration
// form" or "submit the contact form" did not, because "registration"/
// "contact" sat between "the" and "form". Real form-filling goals almost
// always name the form ("submit the signup form", "submit the job
// application form"), so the original pattern would have let the exact
// scenario this whole file exists to gate — a goal that fills fields AND
// submits, on an unknown real site, with a real third-party effect — run
// with zero confirmation for any but the most generic phrasing. Widened to
// allow up to 25 chars between the determiner and the noun (the SAME
// `.{0,25}` tolerance the wire/transfer-money and book-flight/hotel
// alternatives already use above), verified this does NOT loosen the
// determiner requirement itself — "submit my homework tomorrow" still
// correctly does not match (no "form"/"application" anywhere in it), and
// "sign in to my account"/"sign into the app" still correctly do not match
// (neither has "this/the/my" immediately after "sign").
const GOAL_OUTBOUND_RE = /\bsend\b|\bdm\b|\be-?mail\b|\b(message|text|msg)\b.{0,25}\b(to|saying|that says)\b|\b(post|tweet|publish|share|upload)\b.{0,25}\b(on|to|with)\b|\bpost\s+(this|a|my)\s+comment\b|\bsubmit\s+(this|the|my)\b.{0,25}\b(form|application)\b|\breply\s+(to|with)\b|\binvite\b.{0,25}\bto\b|\b(give|grant)\b.{0,25}\baccess\b|\bsign\s+(this|the|my)\b.{0,25}\b(document|contract|agreement|form|papers)\b/i;

// Pure, no I/O. Given a free-text GOAL (not a resolved action), returns the
// same { effect, risk } shape assess() returns for a resolved action, so
// callers can reuse needsConfirmation(risk) unchanged.
export function classifyGoalRisk(goalText) {
  const t = String(goalText || '');
  if (GOAL_DESTRUCTIVE_RE.test(t)) return { effect: EFFECT.DESTRUCTIVE, risk: RISK.CRITICAL, matched: 'destructive' };
  if (GOAL_PURCHASE_RE.test(t) || GOAL_OUTBOUND_RE.test(t)) return { effect: EFFECT.OUTBOUND, risk: RISK.HIGH, matched: 'outbound' };
  return { effect: EFFECT.LOCAL_REVERSIBLE, risk: RISK.SAFE, matched: null };
}

// Convenience — mirrors needsConfirmation(risk) above but takes goal text
// directly, for a caller that just wants a yes/no without the detail.
export function goalNeedsConfirmation(goalText) {
  return needsConfirmation(classifyGoalRisk(goalText).risk);
}

// Convenience for the orchestrator: given resolved plan steps
// [{ action, params }], return the highest risk + whether ANY step needs a
// confirm, plus the human-readable list of what will happen.
export function assessPlan(steps = []) {
  let top = RISK.SAFE;
  const order = [RISK.SAFE, RISK.MEDIUM, RISK.HIGH, RISK.CRITICAL];
  const confirmSteps = [];
  for (const s of steps) {
    const a = s.action || s;
    const { risk, confirm } = assess(a, s.params);
    if (order.indexOf(risk) > order.indexOf(top)) top = risk;
    if (confirm) confirmSteps.push(s);
  }
  return { risk: top, confirm: confirmSteps.length > 0, confirmSteps };
}
