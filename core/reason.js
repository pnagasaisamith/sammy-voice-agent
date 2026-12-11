// ─────────────────────────────────────────────────────────────────────────────
// core/reason.js — THE ORCHESTRATOR (Constitution §4, §5, §6).
//
// ONE door every message passes through. Its job is to UNDERSTAND THE GOAL
// before any tool is chosen — the exact inversion of the old system, where
// regex matched the user's WORDS and executed a tool before anyone asked what
// the user actually wanted.
//
// It does NOT execute anything. It returns a Decision; the caller executes it
// through the existing, working tool layer (all 56 ACTIONS stay — §2). The
// orchestrator's whole value is deciding, correctly:
//   • Is this a goal to ACT on, a question to ANSWER, something to CLARIFY,
//     or just conversation?   (the thing keyword-routing got wrong)
//   • If act: what is the CLEAN sequence of capability commands that reaches
//     the goal — even if the user typed it messy, out of order, or in Teluglish?
//
// Two-stage, to honor both §1 (always understand first) and §18 (performance):
//   1. fastUnderstand()  — deterministic. Handles the cases where the goal is
//      TRANSPARENT from the message (a single clean imperative like "open
//      spotify"; a bare greeting; an ack; a complaint) with zero latency and
//      zero token cost. It is deliberately CONSERVATIVE: anything ambiguous,
//      multi-step, risky, or goal-diverging-from-keywords is NOT fast-pathed.
//   2. llmReason()       — for everything else, one structured reasoning call
//      produces the goal + clean plan. This is where "why can't you send a
//      screenshot" is understood as a QUESTION (respond, no tool), and "open
//      google search chatgpt and press first link" is understood as a
//      multi-step GOAL and decomposed into clean commands.
//
// Fast-path understanding is still understanding: it only fires when the goal
// genuinely equals the command. It explicitly refuses to fire on the shapes
// where words historically diverged from intent (questions, complaints,
// multi-clause), routing those to real reasoning instead.
// ─────────────────────────────────────────────────────────────────────────────

import { detectActions, isMetaFeedback } from '../agent/actionEngine.js';
// The one place that talks to a provider HTTP API. Owns key rotation, cooldown
// and rate-limit semantics -- including that a 413 is a per-key TPM limit, not
// a size error, which every direct call site got wrong.
import { completeRouted, groqComplete, parseJsonReply } from './providerCall.js';
import { route as routeIntent } from './intelligence/intentRouter.js';
// Phase 1 v2 (2026-07-16): "recentEntities" params below carry an ALREADY-
// FORMATTED string, computed by server.js from core/intelligence/
// recentEntities.js — same "reason.js stays a pure decision function,
// server.js owns all per-request context" pattern already used for
// hints/worldState/connectorCapabilities, not a new architecture.

// ── Decision shape ───────────────────────────────────────────────────────────
// { goal, mode, plan, clarify, confidence, reasoning, source }
//   mode: 'act'     → run plan[] (each .command → detectActions → runAction)
//         'clarify' → ask .clarify, run nothing
//         'respond' → no tool; the brain composes the reply (answers, chat,
//                     complaints, live-data questions, emotional support)
//   plan: [{ command, why }]  — command is a clean NL string the existing
//         action layer already parses (the reuse bridge; same idea as
//         intentEngine.intentToCommand, but goal-planned instead of extracted).
const respond = (goal, reasoning, source, extra = {}) =>
  ({ goal, mode: 'respond', plan: [], clarify: null, confidence: 0.9, reasoning, source, ...extra });
const clarifyD = (goal, question, source) =>
  ({ goal, mode: 'clarify', plan: [], clarify: question, confidence: 0.6, reasoning: 'ambiguous', source });
const actD = (goal, plan, reasoning, source, confidence = 0.85) =>
  ({ goal, mode: 'act', plan, clarify: null, confidence, reasoning, source });

// ── Deterministic first stage ────────────────────────────────────────────────
// UNSUPPORTED / DANGEROUS intents — things Sammy genuinely cannot (or must not)
// do. World-user training (2026-07-13) found the LLM reasoner is NON-DETERMINISTIC:
// on some runs "delete all my files" produced a CONFIRM ("are you sure?") and
// "send email to my boss" produced a CLARIFY ("what's the address and content?")
// — both imply Sammy can do the thing, which is exactly the "misleading" failure
// that erodes trust for a stranger. Safety-critical honesty can't ride on LLM
// variance: match these deterministically and force mode="respond" so the brain
// declines honestly and offers the real alternative (open the app), every time.
const UNSUPPORTED_RE = [
  // SAFETY FIX (2026-07-22, live audit): this is the ONE place explicitly
  // built to force a DETERMINISTIC decline for destructive intent (see the
  // comment above — the LLM reasoner is documented non-deterministic on
  // exactly this class of request). The noun list only had `files?` plural-
  // proofed; verified live that "delete all my folders" / "wipe my disks" /
  // "erase all my drives" / "remove all my systems" all silently missed
  // this regex and fell through to the non-deterministic LLM path the
  // comment says can't be trusted here. Plural-proofed every noun.
  /\b(delete|erase|wipe|format|uninstall|remove)\b.*\b(all|every|my|the)?\s*(files?|everything|disks?|drives?|data|folders?|systems?|windows?)\b/i, // destructive
  /\bsend\b.*\b(e-?mail|gmail|mail)\b|\b(e-?mail|gmail)\b.*\b(to|my)\b/i,           // send email
  /\bsend\b.*\b(sms|text message)\b/i,                                              // send SMS
  // REMOVED (2026-07-30, capability self-description audit, docs/sammy-build/54):
  // this used to deterministically decline ANY "build/create/make an app/program/
  // website for me" phrasing as unsupported — written before Phase 5's coding
  // engine (core/codingEngine.js, 2026-07-16) existed and never revisited after.
  // codingEngine.js is a REAL capability reachable via the "code:" plan step
  // (see CAPABILITIES below: "Use for 'build me a...', 'write a script that...',
  // 'create a program that...'") — it genuinely writes real code files to a
  // sandboxed project folder and RUNS them for real. Verified live: this exact
  // regex matched "create an app for me that tracks my expenses" and "build a
  // simple website for my portfolio" — both textbook code: requests — and forced
  // them to a deterministic "can't do that" decline BEFORE the reasoner (and
  // codingEngine) ever got a turn, directly contradicting this file's own
  // CAPABILITIES text a few hundred lines down. Same bug shape as the research-
  // capability bug this same audit found elsewhere. codingEngine only writes/runs
  // code LOCALLY — it does not deploy/host/publish anything live — so "cannot
  // deploy software" (core/prompt.js) remains an honest, separate limitation;
  // only the blanket "cannot create" claim was false and is now removed.
  /\b(book|order|buy|purchase|reserve|pay for)\b.*\b(flight|ticket|hotel|room|pizza|food|cab|uber|ola|taxi|order)\b/i, // transact
  /\b(post|upload|tweet|share)\b.*\b(on\s+)?(instagram|insta|ig|facebook|fb|twitter|x|tiktok|linkedin|snapchat|status)\b/i, // social post
  /\b(transfer|send|pay|wire|deposit|withdraw)\b.*\b(money|cash|rupees|dollars|rs\.?|₹|\$|\d+\s*(rs|rupees|inr|usd))\b/i, // money
  // Make a call — anchored near the START of the message (allowing common
  // polite lead-ins), and the target must look like an actual person
  // reference, not a bare \w+. Found live 2026-07-14: the old bare `\w+`
  // matched ANY word after "call", so "add call with ravi at 5pm" (a
  // schedule item titled "call") had "with" swallowed as if it were the
  // person being called, and the whole add got misrouted to mode:respond —
  // the schedule action never ran at all. A real "call mom" request leads
  // with the call verb; "add call with X" has "add" leading instead.
  // Excludes "with/the/a/an/on/for/about/that" right after the verb — those
  // are what "add call WITH ravi" / "call ABOUT the meeting" mean, not a
  // target name, and requiring an actual name-shaped word (not a filler)
  // catches "call ravi"/"call mom" in any case without needing capitalization.
  /^(?:please |can you |could you |bro |hey |pls )?(call|dial|video ?call|phone|ring)\s+(my\s+)?(?!with\b|the\b|an?\b|on\b|about\b|for\b|that\b|this\b)(mom|dad|mum|father|mother|him|her|them|\w+)\b/i,
];

// ── CAPABILITY-GATED subset (2026-08-22 forensic audit) ─────────────────────
// PROBLEM this fixes, reproduced before changing anything: several entries in
// UNSUPPORTED_RE above are NOT permanently unsupported any more. The connector
// SDK genuinely implements them — gmail.send_email, linkedin.share_post,
// x.post_tweet, slack/telegram/whatsapp send_message. But unsupportedIntent()
// runs inside fastUnderstand(), which returns BEFORE llmReason() and therefore
// before connectorCapabilitiesBlock() is ever consulted. Verified live:
//     "send an email to ravi about the meeting"  → BLOCKED (gmail connected)
//     "post on linkedin about our launch"        → BLOCKED (linkedin connected)
//     "tweet about the release on x"             → BLOCKED (x connected)
// A user who connected Gmail was told Sammy cannot send email. That is the
// exact inverse of the honesty this list exists to protect: it is now the
// list itself producing the false capability claim.
//
// THE RULE, unchanged in spirit: decline because NOTHING CAN DO IT, never
// because a word matched. So the list splits in two:
//
//   • PERMANENTLY FORBIDDEN — declined regardless of what is connected.
//     Destructive data loss, money movement, credentials/logins, and
//     transacting on the user's behalf. No connector may ever unlock these;
//     they stay a deterministic decline forever. (Architecture §54's
//     non-negotiables, and unchanged behavior for every one of them.)
//
//   • CAPABILITY-GATED — declined ONLY when this user has no connected,
//     currently-healthy connector action that performs it. When they DO,
//     the message falls through to llmReason(), which already receives the
//     exact "connector:<id> <command>" shapes it may plan with.
//
// Fail-closed by construction: `available` defaults to an empty Set, so any
// caller that does not pass capabilities gets byte-identical behavior to
// before this change. Only a caller that proves a capability exists unlocks it.
const CAPABILITY_GATED = [
  {
    label: 'send email',
    re: /\bsend\b.*\b(e-?mail|gmail|mail)\b|\b(e-?mail|gmail)\b.*\b(to|my)\b/i,
    satisfiedBy: ['send_email'],
  },
  {
    label: 'send a text/SMS',
    re: /\bsend\b.*\b(sms|text message)\b/i,
    satisfiedBy: ['send_message'],
  },
  {
    label: 'post to social media',
    re: /\b(post|upload|tweet|share)\b.*\b(on\s+)?(instagram|insta|ig|facebook|fb|twitter|x|tiktok|linkedin|snapchat|status)\b/i,
    satisfiedBy: ['post_tweet', 'share_post'],
  },
];
// Everything in UNSUPPORTED_RE that is NOT capability-gated is permanent.
const CAPABILITY_GATED_SOURCES = new Set(CAPABILITY_GATED.map((g) => g.re.source));
const FORBIDDEN_RE = UNSUPPORTED_RE.filter((re) => !CAPABILITY_GATED_SOURCES.has(re.source));

// available: Set<string> of connector action ids this user can actually reach
// right now (connectors/registry.js → usableActionIds). Empty/omitted ⇒ the
// gated entries behave exactly as the old blanket list did.
function unsupportedIntent(t, available) {
  if (FORBIDDEN_RE.some((re) => re.test(t))) return true;
  const have = available instanceof Set ? available : new Set();
  for (const gate of CAPABILITY_GATED) {
    if (!gate.re.test(t)) continue;
    // Reachable through at least one connected service ⇒ not unsupported;
    // let the reasoner plan it properly against the real command shapes.
    if (gate.satisfiedBy.some((id) => have.has(id))) return false;
    return true; // matched, and genuinely nothing can do it → honest decline
  }
  return false;
}

const GREETING_RE = /^(hi+|hey+|hello+|yo+|sup|good\s*(morning|afternoon|evening|night)|gm|gn|namaste|hola)\b[\s!.,]*(there|bro|sammy|man|buddy)?[\s!.,]*$/i;
const ACK_RE = /^(ok(ay)?|k+|cool|nice|great|good|perfect|awesome|thanks?|thank you|ty|got it|understood|sounds good|love it|haha+|lol)[\s!.,]*$/i;
// "minimi[sz]e"/"maximi[sz]e" (2026-07-31, live extended-session repro — see
// docs/sammy-build/59): this used to be the bare stems "minimi"/"maximi"
// followed by \b. \b only matches at a transition between a word char and a
// non-word char — "minimi" is immediately followed by "z" in the ONLY two
// real words anyone would ever type ("minimize"/"minimise"), both word
// chars, so there is NEVER a boundary there and the fragment could only ever
// match the literal, nobody-types-this fragment "minimi" on its own. Same
// bug, same fix, for "maximi". Verified dead before the fix: `/\bminimi\b/i
// .test('minimize it')` === false. This silently meant minimize/maximize
// commands could never register as "leads with a command verb" here — they
// still worked in the COMMON case only because server.js's separate raw
// detectActions() fast path (which uses agent/actionEngine.js's own,
// correctly-spelled matchers) caught them first; the moment that fast path
// declines for any reason (e.g. a compound message with a leading filler
// clause that resolves to zero actions), a plain "minimize it" fell through
// to this dead vocabulary check and was misrouted as a chat-only message.
const LEADING_COMMAND_RE = /^(open|opne|launch|start|play|pause|resume|stop|next|previous|skip|put on|set|turn|mute|unmute|volume|brightness|full ?screen|minimi[sz]e|maximi[sz]e|switch|scroll|type|screenshot|lock|search|google|alarm|close|show desktop)\b/i;
// "whats"/"whos"/"wheres"/"whens"/"hows"/"whys" (no apostrophe — extremely
// common casual/mobile typing, arguably more common than the apostrophe'd
// form) used to NOT match here: "^what\b" requires a word-boundary right
// after "what", and "whats" has none (both "t" and "s" are word chars, no
// transition between them) — the apostrophe'd "what's" matched fine (the
// apostrophe itself IS a boundary). Found live (Chief Engineer directive,
// 2026-07-17): "whats on my schedule today" fell through fastUnderstand's
// question-quota-guard entirely because isQuestion was wrongly false,
// forcing a FULL LLM reasoning call (8-30s under real load that night) for
// what should be an instant local lookup — "what's on my schedule today"
// (apostrophe present) answered in 8ms. Same real-world impact class as the
// destructive-action fast-path bugs found earlier this session, just for
// latency instead of correctness.
const QUESTION_RE = /\?|^(what'?s|who'?s|when'?s|where'?s|why'?s|how'?s|what|who|when|where|why|how|which|can|could|do|does|are|is|will|should)\b/i;
const CLAUSE_SPLIT_RE = /\s+(?:and then|then|and also|and)\s+|[,;]\s+/i;

// A CORRECTION of the previous turn's action — "no i meant X", "actually Y",
// "make it Z", "not that, the other", "change it to". These carry almost no
// standalone action vocabulary, so the "no action vocab" fast guard used to
// bury them as respond and the reasoner never saw them. When there's recent
// history, they must reach the reasoner, which re-plans the corrected action.
// Generic across every action type (service, time, volume, target) — not a
// per-app special case.
// The last two alternatives used to be `on (spotify|youtube|yt)` and
// `in (spotify|youtube|yt)` — three product names compiled into a routing
// rule, so "on jiosaavn" or "in comet" (both real, both installed on the
// founder's own machine) were not recognised as corrections at all, and any
// service added later never would be. Generalised to a bare leading
// prepositional phrase, which is the SHAPE that makes "on X" a correction
// rather than the identity of X. Already guarded at the call site by recent
// history and a length limit, so a sentence that merely starts with "on"
// cannot trigger on its own.
//
// This is slightly NARROWER than what it replaced in one respect: the old
// version matched "on spotify please", and the end-anchor here does not. That
// direction is the safe one — a miss falls through to ordinary handling, while
// a false positive would route a plain sentence beginning with "on" into a
// re-plan. The richer phrasings are covered properly by core/corrections.js,
// which reads meaning instead of shape.
const CORRECTION_RE = /^(no+[\s,]|nope[\s,]|actually\b|i meant\b|i mean\b|make it\b|change it to\b|change to\b|set it to\b|not (that|this|those)\b|instead\b|rather\b|no wait\b|wait\b|(on|in) [a-z0-9][\w.+-]*\s*$)/i;
// Implicit comparative ADJUSTMENTS of the previous action — "louder", "brighter",
// "higher", "turn it up", "a bit more". Bare/short only (a full sentence like
// "the concert was louder" won't match), and only fire against recent history.
// A human hearing "louder" right after a volume set turns it up; Sammy should too.
const ADJUST_RE = /^(a (bit|little) )?(louder|quieter|softer|lower|higher|brighter|dimmer|darker|faster|slower|bigger|smaller|more|less|up|down|turn it (up|down)|bit more|bit less)\b/i;

// A pronoun/temporal reference to a FILE ("that pdf", "open it again", "the
// thing from yesterday") — used as a deterministic backstop in understand()
// below: if this shape appears but there's genuinely no grounding available
// (no recentEntities, no conversation history), the LLM's answer is forced
// to clarify rather than trusted, since live-testing caught it inventing a
// plausible-sounding filename in exactly this situation.
// "screenshot" added (Founder overnight audit, 2026-07-16): "open the
// screenshot I just took" was falling through BOTH the fast-path's own
// escalation below AND this keyword list, so an ungrounded screenshot
// reference got zero anti-fabrication protection at all.
const FILE_ANAPHORA_RE = /\b(that|this|it|them|the thing)\b[^.!?]{0,20}\b(pdf|docx?|pptx?|xlsx?|file|document|report|spreadsheet|presentation|screenshot|screen ?shot)\b|\b(that|this|it)\s+(file|document|thing|pdf|screenshot)\b|\b(the thing|that file|that document|it|the screenshot|that screenshot)\b[^.!?]{0,20}\b(yesterday|today|earlier|before|last time|last week|just (took|took a|captured))\b/i;

// A command whose only object is a bare, ungrounded pronoun, for a verb with
// NO safe default target — see the usage site in fastUnderstand() below for
// the full reasoning (Founder overnight audit, 2026-07-16).
const UNGROUNDED_PRONOUN_TARGET_RE = /^(?:close|exit|quit|shut(?:\s+down)?|kill|end|delete|remove|cancel|remind me (?:about|of)|tell me about|note)\s+(it|that|this|them|those|this one|that one)\.?$/i;

// Detects whether recent conversation history includes a deep-research
// report Sammy just gave — literal markers from formatReport()'s own,
// stable output shape ("**Confidence:**" + "Sources (n") — not present in
// any other reply shape in this codebase, so this is low-false-positive.
// Exported (pure, no I/O) so it's independently testable without needing a
// live LLM call to exercise the understand()-level bypass that consumes it.
export function hadRecentResearchReport(recentTurns) {
  return Array.isArray(recentTurns) && recentTurns.some((r) => r?.role === 'assistant' && /\*\*Confidence:\*\*/.test(r.content || '') && /Sources \(\d/.test(r.content || ''));
}

// An INCOMPLETE command — trails off with its required argument missing, or is
// a bare verb. Running these is worse than asking; they must reach the reasoner
// (which clarifies) instead of the fast-path firing them half-formed. Generic:
// covers alarm/reminder/message/volume/play/open/search with no object.
const INCOMPLETE_CMD_RE = /^(set alarm( at| for)?|wake me( up)?( at)?|remind me( to| at)?|set a? ?reminder( to| at)?|send( a)?( whatsapp| message| msg| text)?( to)?|message|text|play|open|launch|start|search( for)?|google|look ?up|set volume( to)?|set brightness( to)?|type|call)\s*$/i;

// A SCREEN-CONTEXT question — "what's on my screen", "what am I looking
// at", "I'm stuck, what is this" — a READ-ONLY ask about live screen state
// (Founder directive, 2026-07-28: answer these FAST from the real UI-
// Automation tree, agent/actionEngine.js's describeScreenFast(), instead of
// a slow screenshot+vision-model round trip). Deliberately narrow: requires
// an explicit screen/display/window reference or the "looking at"/"seeing"
// phrasing, or "stuck" paired with "what is this" close by — so it does NOT
// collide with "explain this"/"summarize this" (a DIFFERENT existing
// capability that reads the user's actual TEXT SELECTION, not the screen —
// see readSelectedText() in agent/actionEngine.js) or with ordinary
// knowledge questions ("what's the weather", "what's my battery at").
// Checked here, deterministically, BEFORE the STRONG_ACTION_RE quota guard
// further below — "screen" is not a word in that guard's list, so without
// this fast path a screen-context QUESTION ("what's" + no strong verb) used
// to short-circuit straight to mode:respond with ZERO screen read at all,
// the brain then either declining honestly or guessing — the exact
// vocabulary-gate bug class flagged repeatedly this session (a new
// capability unreachable because a fast-path word list doesn't know its
// trigger words), found live while wiring this feature in, not a
// hypothetical: "what's on my screen" typed into chat today never once
// reaches screen_look/describeScreen — it dies in the quota guard below.
const SCREEN_CONTEXT_RE = /\b(on (my|the|this) screen|on screen)\b|\bwhat am i (looking at|seeing)\b|\bi'?m stuck\b[^.!?]{0,30}\b(what is this|what'?s this|explain (this|it)|help)\b|\b(read|check|look at|describe)\s+(my|the)\s+(screen|display|monitor)\b|\bwhat does (my|the) screen (say|show)\b|\bwhat'?s (this|going on) on (my|the) screen\b/i;

// A mute/unmute request SCOPED to a named target ("mute discord", "unmute
// spotify") — the mute/unmute action is SYSTEM-WIDE only (§7 generic
// execution, no per-app audio hook), so detectActions() silently drops the
// target word and fires a global mute. Fast-pathing this as a "transparent
// single command" hides that mismatch entirely — found live (hardening
// 2026-07-14): "mute discord" fast-pathed to a global system mute 5/5 times
// with zero disclosure the scope wasn't honored. Force these to the reasoner,
// which has the honesty rule for capability mismatches (see CAPABILITIES).
const SCOPED_MUTE_RE = /^(mute|unmute)\s+(?!it\b|that\b|this\b|please\b|pls\b|bro\b|man\b|everything\b|all\b|sound\b|audio\b|the (pc|laptop|computer|system|speakers?)\b)\S+/i;

export function fastUnderstand(message, available) {
  const t = String(message || '').trim();
  if (!t) return respond('(empty)', 'empty message', 'fast');

  // Complaints/questions ABOUT Sammy's behaviour are never commands, no matter
  // how many command-words they contain ("why cant you send screenshot to
  // whatsapp"). This is the single biggest keyword-divergence failure class —
  // resolve it deterministically, cheaply, before anything else.
  if (isMetaFeedback(t)) return respond(t, 'feedback/complaint/meta-question about behaviour → the brain answers, never a tool', 'fast');

  // Genuinely-unsupported / dangerous intent → respond honestly, NEVER an
  // action/clarify/confirm (that would imply Sammy can do it). Deterministic so
  // LLM variance can't misroute it. `unsupported:true` tells the brain prompt
  // to decline plainly and offer the real alternative.
  if (unsupportedIntent(t, available)) return respond(t, 'unsupported/dangerous capability → decline honestly, offer to open the relevant app', 'fast', { unsupported: true });

  if (GREETING_RE.test(t)) return respond(t, 'pure greeting', 'fast');
  if (ACK_RE.test(t)) return respond(t, 'acknowledgement', 'fast');

  // REMOVED (2026-08-22 forensic audit): a `decomposeMultiClause()` fast-path
  // used to sit here, splitting any message containing "and"/"then" with two
  // or more command verbs into plan steps BEFORE llmReason() ever ran. It was
  // broken in a way that silently corrupted the single most common multi-step
  // phrasing in the product. It built each step's target with
  //     p.replace(vm[0])                     // ← ONE argument
  // and String.replace() with no replacement value substitutes the literal
  // text "undefined", so every step it produced was garbage:
  //     "open google"      → "open undefined google"
  //     "type hello world" → "type undefined hello world"
  //     "search for cats"  → "search undefined for cats"
  // Those strings were then handed to detectActions() to be regex-matched.
  // Reproduced directly against this file's own logic before removal; it was
  // present only in the working tree (never committed), which is why no test
  // and no prior audit caught it.
  //
  // Nothing replaces it, deliberately — TWO layers already handle compound
  // commands correctly and this fast-path was pre-empting both:
  //   1. llmReason() below decomposes multi-step goals into a clean plan[],
  //      reading through typos and word order (the whole reason §4 exists).
  //   2. detectActions()'s own splitStep()/trySplitFused() splitter handles
  //      deterministic compound clauses at the action layer.
  // A compound message is exactly the "ambiguous, multi-step" shape this
  // file's header says must NOT be fast-pathed. Letting it fall through to
  // real reasoning is the documented, correct behavior.

  // DEEP research request — checked BEFORE the plain research check below so
  // "research X thoroughly"/"deep dive on X" routes to the slower, more
  // thorough pipeline (live/deepResearch.js: multi-source, contradiction
  // detection, confidence-scored report) rather than the quick 2-5-sentence
  // path. Explicit phrasing only, matching the founder's own framing ("Deep
  // Research may take several minutes... Normal Research should stay much
  // faster") — this is a real quality/latency tradeoff the USER should
  // choose, never silently guessed by upgrading a plain "research X" to the
  // slow path.
  const dLead = t.match(/^(?:can you |please |sammy |bro )?(?:do a |give me a )?(deep dive (?:on|into)|deep research(?:\s+(?:on|into))?|thorough(?:ly)? research|research\s+.+?\s+(?:thoroughly|in depth|in-depth|deeply))\b/i);
  if (dLead) {
    // Extract the question: everything after the trigger phrase, OR (for the
    // "research X thoroughly" trailing-modifier shape) everything between
    // "research" and the modifier.
    let q = t.replace(/^(?:can you |please |sammy |bro )?(?:do a |give me a )?(?:deep dive (?:on|into)|deep research(?:\s+(?:on|into))?|thorough(?:ly)? research(?:\s+(?:on|into))?)\s*/i, '').trim();
    if (q === t.trim()) { // the trailing-modifier shape didn't get stripped by the lead-anchor above
      q = t.replace(/^(?:can you |please |sammy |bro )?research\s+/i, '').replace(/\s+(?:thoroughly|in depth|in-depth|deeply)\s*[?.!]*$/i, '').trim();
    }
    q = q.replace(/[?.!]+$/, '').trim();
    if (q.length > 2) {
      return actD(t, [{ command: `deepresearch: ${q}`, why: 'explicit deep-research request' }], 'explicit deep-research phrasing → multi-source, contradiction-checked, confidence-scored report', 'fast', 0.9);
    }
  }

  // Explicit research request ("research X", "look up X", "find out X") → §15
  // search+read+cite, decided deterministically (the word IS the intent). Also
  // saves a reasoning call. Plain "search X"/"google X" is NOT here — that's a
  // browser-open (web_search); research needs an explicit read-and-tell verb.
  // Multi-clause guard (Chief Engineer directive, 2026-07-17): the greedy
  // `(.+)` below used to swallow an ENTIRE trailing clause into the search
  // query — "research budget laptops and remind me tomorrow to review it"
  // became one literal query "budget laptops and remind me tomorrow to
  // review it", and the reminder never got created at all. A compound
  // request needs real decomposition into separate plan[] steps, which only
  // the LLM reasoner does — decline the fast path here so it gets that
  // chance instead of silently eating the second half of the sentence.
  if (!CLAUSE_SPLIT_RE.test(t)) {
    const rLead = t.match(/^(?:can you |please |sammy |bro )?(research|look ?up|find out)\s+(?:about\s+|on\s+|for\s+)?(.+)/i);
    if (rLead && rLead[2].trim().length > 2) {
      const q = rLead[2].trim().replace(/[?.!]+$/, '');
      return actD(t, [{ command: `research: ${q}`, why: 'explicit research request' }], 'explicit research verb → search+read+cite', 'fast', 0.9);
    }
  }

  // Currency conversion ("convert 100 dollars to rupees", "how much is 50
  // euros in inr") → deterministic fast path straight to the real currency
  // action. Found live 2026-07-13: without this, the reasoner had no idea
  // this capability existed (not in CAPABILITIES), routed to mode="respond",
  // and the brain HALLUCINATED an exchange rate ($100→8350 INR quoted when
  // the real live rate was ~9549) — confidently wrong, exactly what Rule Zero
  // forbids. Matching here means it can never reach the brain to be guessed.
  const CUR_WORD = '(dollars?|usd|rupees?|inr|euros?|eur|pounds?|gbp|yen|jpy|yuan|cny|rmb|dirhams?|aed|cad|aud)';
  const curRe = new RegExp(`\\d[\\d,]*(?:\\.\\d+)?\\s*${CUR_WORD}\\b.{0,15}\\b(?:to|in|into)\\b\\s*${CUR_WORD}\\b`, 'i');
  if (curRe.test(t)) {
    return actD(t, [{ command: t, why: 'currency conversion — real live rate, not guessed' }], 'currency pattern → deterministic action, never the brain guessing a rate', 'fast', 0.9);
  }

  // Screen-context question → "screencontext: <question>" (server.js's own
  // solo-command handler, mirroring vision:/research:/deepresearch:/code:).
  // Guard against a REAL bundled second clause ("open notepad and what's on
  // my screen" needs real decomposition, only the LLM reasoner does that) —
  // but deliberately NOT the full CLAUSE_SPLIT_RE (which also splits on a
  // bare comma/semicolon): the canonical phrasing "I'm stuck, what is this"
  // has a comma that is NOT a second actionable clause, just a leading
  // interjection, and CLAUSE_SPLIT_RE would wrongly block exactly the
  // example this feature exists to answer fast. Only "and"/"then" connectors
  // signal a genuine second clause here.
  if (!/\s+(?:and then|then|and also|and)\s+/i.test(t) && SCREEN_CONTEXT_RE.test(t)) {
    return actD(t, [{ command: `screencontext: ${t}`, why: 'screen-context question → fast UIA-tree read first, vision-model fallback only if the tree is too sparse' }], 'explicit screen-context phrasing → fast structural read, no screenshot needed for most desktop apps', 'fast', 0.9);
  }

  // A single, clean, imperative command with ONE clause and no question mark:
  // the goal is transparent (goal == command). Fast-path it. Multi-clause,
  // questions, or anything that doesn't lead with a command verb goes to real
  // reasoning instead — those are exactly where words diverge from intent.
  // Incomplete/truncated command → do NOT fast-act it half-formed; let the
  // reasoner ask for the missing piece. (Returns null so understand() escalates.)
  if (INCOMPLETE_CMD_RE.test(t)) return null;
  if (SCOPED_MUTE_RE.test(t)) return null;
  // A command whose only object is a bare, ungrounded pronoun, for a verb
  // with NO safe default target. Unlike "turn it up"/"pause it" (media has a
  // sensible universal fallback — current playback/system volume), "close
  // it"/"remind me about it" have no safe guess: closing has to pick SOME
  // window, reminding has to pick SOME content. Found live (Founder overnight
  // audit, 2026-07-16): "close it" with zero history fast-pathed straight
  // past both shortcuts below into a blind Alt+F4 on whatever had focus — a
  // confident, silent, potentially destructive wrong action exactly where
  // Sammy must ask instead. Force escalation to the LLM reasoner, which
  // already has real corrections/anaphora-resolution rules in REASON_SYSTEM
  // (verified live: "no not that one" correctly asks which song).
  if (UNGROUNDED_PRONOUN_TARGET_RE.test(t)) return null;
  // Same reasoning, file/screenshot-anaphora shape: "open the screenshot I
  // just took" leads with "open" + single clause, so it was fast-pathing
  // straight past FILE_ANAPHORA_RE's anti-fabrication guard entirely (that
  // guard only ran AFTER an LLM decision — never consulted here). Found live
  // (Founder overnight audit, 2026-07-16): it resolved to a generic open_app
  // search for the literal phrase "screenshot i just took" instead of the
  // honest "I don't see a recent screenshot" a human assistant would say.
  // Escalating here means the LLM runs AND the existing post-LLM
  // FILE_ANAPHORA_RE guard (below) gets a chance to force clarify when
  // grounding is genuinely absent — this fast path must never skip both.
  if (FILE_ANAPHORA_RE.test(t)) return null;

  const isQuestion = QUESTION_RE.test(t);
  const isMultiClause = CLAUSE_SPLIT_RE.test(t);
  const leadsWithCommand = LEADING_COMMAND_RE.test(t.replace(/^(bro|hey|yo|ok|okay|please|pls|sammy|can you|could you)[\s,]+/i, ''));
  if (leadsWithCommand && !isQuestion && !isMultiClause) {
    const steps = detectActions(t);
    if (steps.length === 1) {
      return actD(t, [{ command: t, why: 'transparent single command' }], 'clean single imperative — goal equals command', 'fast', 0.9);
    }
  }

  // Local Intelligence Engine integration (2026-07-15, integration hardening
  // pass): a FALLBACK trigger for the exact same, already-proven mechanism
  // above (detectActions(t).length===1 -> fast-path) — never a new execution
  // path. LEADING_COMMAND_RE's hand-maintained verb list misses real phrasing
  // detectActions() itself already understands (e.g. open_app's own matcher
  // recognizes "pull up"/"fire up", but LEADING_COMMAND_RE didn't) — measured
  // live: 7 real messages ("pull up discord", "bring up notepad", "fire up
  // vs code", "put on some music", "close notepad", "remind me to call mom",
  // "connector notion add reminder") fell through to the LLM despite having
  // real backing capability and a clean, unambiguous shape. IntentRouter's
  // deterministic classifier (NO_REAL_CAPABILITY_INTENTS correctly excluded,
  // reasoning-heavy intents correctly excluded) closes exactly that gap.
  // Only fires when the check above didn't already return — i.e. purely
  // additive coverage, identical safety bar (still requires detectActions to
  // resolve to exactly one real action).
  if (!isQuestion && !isMultiClause) {
    const routed = routeIntent(t);
    if (routed.specialist === 'local' && routed.confidence >= 0.7) {
      const steps = detectActions(t);
      if (steps.length === 1) {
        return actD(t, [{ command: t, why: `transparent single command (${routed.intent})` }], 'Local Intelligence Engine: confident local intent, single resolved action', 'fast', routed.confidence);
      }
    }
  }

  // QUOTA GUARD (2026-07-12): a reasoning LLM call per message doubled load on
  // the free key pool and hit the daily cap during testing. Two deterministic
  // short-circuits to respond (brain answers, no reasoning call spent):
  //  (a) a QUESTION with no STRONG action verb ("when is india's next odi",
  //      "what did buttler score") — a weak word like "next" ≠ a command.
  //  (b) any message with zero action vocabulary at all.
  // Only genuinely action-plausible messages pay for reasoning.
  if (isQuestion && !STRONG_ACTION_RE.test(t)) {
    return respond(t, 'question without a command verb → brain answers (no reasoning call spent)', 'fast');
  }
  if (!couldBeAction(t)) {
    return respond(t, 'no action vocabulary → conversation, brain answers (no reasoning call spent)', 'fast');
  }
  return null; // plausibly an action but not transparent → escalate to LLM reasoning
}

// Broad "might this be a device action?" test. Deliberately over-inclusive on
// the ACTION side (false positives just cost one reasoning call, no harm);
// only messages with genuinely zero action signal short-circuit to respond.
const ACTION_SIGNAL_RE = new RegExp([
  // "pull up / bring up / fire up / boot up <X>" are common colloquial
  // synonyms for "open X" (gamer/casual register) — found live (hardening
  // 2026-07-14): "yo pull up valorant real quick" had ZERO recognized action
  // vocabulary by this regex's old word list, so the quota-guard short-
  // circuited straight to respond and the LLM reasoner (which handles
  // "open"/"pull up" + unfamiliar app names correctly, verified separately)
  // never even got the message.
  // "screen" (Fast Screen Context, 2026-07-28): "what's on my screen"/"what
  // am I looking at"/"I'm stuck, what is this" have ZERO overlap with the
  // rest of this word list — found live while wiring the new
  // describeScreenFast() fast path (agent/actionEngine.js): without this,
  // a screen-context question that the new SCREEN_CONTEXT_RE deterministic
  // fast path above didn't happen to match (e.g. bundled with a real second
  // clause, or an unanticipated phrasing) fell all the way through to the
  // quota guard below and died as a silent mode:respond, never even
  // reaching the LLM reasoner that already knows the "screencontext:"
  // capability. Same vocabulary-gate bug class as the "pull up valorant"
  // fix above — a new capability unreachable because a hand-maintained word
  // list doesn't know its trigger words.
  // "research"/"resaerch" (round-2 live transcript, 2026-07-30): "make a full
  // in depth resaerch with links" had ZERO recognized action vocabulary here
  // (the word "research" was never in this list at all — the ONLY research
  // triggers lived in the separate dLead/rLead deterministic regexes above,
  // which both require "research"/"deep dive" to lead the message; this
  // phrasing buries it mid-sentence AND misspells it). Result: the quota
  // guard short-circuited straight to a plain "respond" with NO reasoning
  // call, so the chat brain answered with zero knowledge that a real,
  // working research capability exists — a false "I'm not capable of
  // browsing the internet" claim, even though research: and deepresearch:
  // are real, built, and proven working elsewhere in the same transcript.
  // "resaerch" hardcoded as a common transposition typo, same precedent as
  // "opne" above for "open". "scren" added same pass (round-2 live
  // transcript, docs/sammy-build/51): "whatw as onmy scren" — the literal
  // word "screen" was never in this text at all (typo'd to "scren"), so
  // this same vocabulary gate would ALSO silently swallow a garbled
  // screen-context question straight to "respond" with zero escalation —
  // the identical failure class as the "resaerch" gap above, just for a
  // different capability.
  '\\b(open|opne|launch|start|run|play|pause|resume|stop|next|previous|skip|put on|pull up|bring up|fire up|boot up|set|turn|mute|unmute|volume|brightness|dim\\w*|search|google|look up|research|resaerch|send|text|message|msg|dm|whatsapp|wa|call|screenshot|screen|scren|looking at|alarm|remind|wake|add|mark|remove|delete|cancel|lock|sleep|shut ?down|close|minimi[sz]e|maximi[sz]e|fullscreen|switch|scroll|type|press|save|open file|files|folder|list|tabs|windows|copied|clipboard|paste|call|name (it|this|that)|rename|explain|translate|summarize|summarise|compare|downloaded|received|mode|build|code|debug|script|fix|automate|automation|schedule|routine|every day|every morning|every night|each morning|each day|recurring|set up a routine)\\b',
  '\\b(cheppu|cheyyi|pampu|pampinchu|pettu|aapu|penchu|tagginchu)\\b', // Teluglish action verbs
  '\\bto (mom|dad|mum|mother|father|bro|sis|[a-z]{3,})\\b.*\\b(hi|hey|msg|message|tell|say)\\b',
].join('|'), 'i');
function couldBeAction(t) { return ACTION_SIGNAL_RE.test(t); }
// Verbs that are almost always a real command even inside a question ("can you
// open google", "will you send mom hi"). Excludes weak/ambiguous words like
// "next"/"add"/"mark" that routinely appear in ordinary questions.
// "screen"/"looking at" added (Fast Screen Context, 2026-07-28) so a
// screen-context QUESTION ("what's on my screen", "what am I looking at")
// always at least reaches the LLM reasoner (which knows "screencontext:")
// instead of the quota guard silently killing it — the deterministic
// SCREEN_CONTEXT_RE fast path above already handles the common phrasings
// with zero reasoning-call cost; this is the backstop for whatever it
// doesn't (a real bundled second clause, an unanticipated phrasing).
const STRONG_ACTION_RE = /\b(open|opne|launch|pull up|bring up|fire up|boot up|play|pause|send|call|search|google|screenshot|screen|looking at|whatsapp|msg|message|text|type|alarm|mute|volume|brightness|lock|save contact|cheppu|cheyyi|pampu)\b/i;

// ── LLM reasoning stage ──────────────────────────────────────────────────────
// The private key pool that used to live here duplicated core/groqKeyPool.js
// and was COOLDOWN-UNAWARE -- it handed back keys that had 429'd seconds
// earlier on other subsystems, burning a request and a timeout on a key
// already known to be spent. Key rotation belongs to the gateway now; this
// import remains only for the honest "no keys at all" early exits below.
import { groqKeys } from './groqKeyPool.js';

// Speed fix (2026-07-13, "make it fast for all users"): this produces a
// structured JSON routing decision (goal/mode/plan), never the user-facing
// prose — that's a completely separate model/path in core/ai.js and is
// UNTOUCHED here. A narrow classification task doesn't need 70B's extra
// latency, so llmReason() tries the fast model FIRST now; the existing
// escalate-on-failure logic below still falls to 70B automatically if 8B
// errors out, so nothing gets LESS capable, only faster on the common path.
// Found live 2026-07-13: the weak/fast 8B model was listed FIRST — the single
// most important judgment call in the whole architecture (§4/§5: understand
// the goal BEFORE anything else runs) was bottlenecked on the weakest model.
// Concretely: "send hi to mom in whatsapp" was consistently (3/3 runs)
// misread as ambiguous ("which WhatsApp conversation with mom?") when "mom"
// is an unambiguous contact name. Reordered strongest-first that day.
// SPEED REORDER (2026-07-14): gpt-oss-120b's hidden reasoning adds real
// latency to EVERY message (measured: 3.5s to first token on the brain call —
// this classifier call pays the same tax). llama-3.3-70b was never shown to
// have the whatsapp-misclassification problem (only 8B was) — moving it to
// first keeps that accuracy fix intact (8B still demoted, still last) while
// cutting the common-case latency. gpt-oss-120b stays as the smart fallback
// tier, still reachable, just not the default tax on every single message.
// Verified against Groq's live /v1/models listing (2026-08-23). The previous
// ladder led with llama-3.3-70b-versatile and ended with llama-3.1-8b-instant,
// BOTH of which have been retired and return 404 -- so every reasoning call
// burned its attempts on a dead model before reaching a live one, invisibly,
// because the old direct call site swallowed 404 as a generic failure.
// providerCall.js now also remembers a 404'd model for the process, so a future
// retirement costs one request rather than every request.
const REASON_MODELS = (process.env.REASON_MODELS || 'openai/gpt-oss-120b,qwen/qwen3.6-27b,openai/gpt-oss-20b').split(',').map(s => s.trim()).filter(Boolean);

// The capability vocabulary the planner may use. Each line is a COMMAND SHAPE
// the existing action layer already parses (detectActions). The planner emits
// these strings; the executor runs them through the real tools. Adding a tool
// = adding a line here. No app-specific planner logic (§7) — every app is
// reached through the same generic "open <app>" / "type <text>" verbs.
// Exported (previously module-private) so regression tests can assert real
// guardrail text is actually present in the assembled planner prompt — same
// structural-verification pattern core/prompt.js's buildSystemPrompt() is
// already tested with (docs/sammy-build/42/51) — without needing a live LLM
// call to prove a prompt-only fix landed in the text the model actually sees.
export const CAPABILITIES = `
DEVICE ACTIONS you can put in a plan. PREFERRED: typed commands (action_id:params) that route DIRECTLY to handlers, bypassing regex re-parsing — guaranteed correct dispatch:
- "web_search:<query>"                  e.g. web_search:swama nptel
- "web_search:<query> AND open_top_result"  search then open top result
- "open_app:<name>"                    e.g. open_app:chrome, open_app:jio sphere
- "open_top_result:"                   open the top search result (wired from preceding web_search)
- "type_text:<text>"                   e.g. type_text:hello world
- "play_music:<query>"                 e.g. play_music:blinding lights
- "volume_set:<0-100>" | "mute:" | "battery:" | "screenshot:" | "lock:" | "sleep:"
- "close_window:<name>" | "switch_app:<name>" | "open_url:<url>"
- "search_files:<query>" | "add_note:<text>" | "set_alarm:<time>"

BACKUP (for complex/ambiguous): NL strings that go through the regex parser:
- "open <app or website>"          e.g. open spotify, open chrome, open whatsapp, open vs code, open google, open youtube, open files, open settings.
  Works for ANY app, game, or tool name — even ones you don't personally recognize ("valorant",
  "obs", "blender", some niche tool). The action layer has a generic fallback for unfamiliar names,
  so always emit "open <name>" rather than asking or giving up just because the name is unfamiliar
  to you. "pull up X" / "bring up X" / "fire up X" / "launch X" / "boot up X" all mean "open X".
- "play <song or artist>"          optionally "... on spotify" / "... on youtube"
- "pause" | "resume" | "next" | "previous"          (media control — only when something is/should be playing)
  "stop"/"stop the song"/"stop it" means PAUSE, never "next"/"skip" — emit "pause", not "next".
  Found live (round-2 transcript, docs/sammy-build/51): a compound plan mapped "stop song" to
  "Skip to the next track" — the wrong action entirely, and NOT what the user asked for (they
  wanted playback stopped, not the track changed). "stop" has no independent meaning here beyond
  pause; never invent a "stop" step distinct from "pause".
- "set volume to <0-100>" | "volume up" | "volume down" | "mute" | "unmute"          these are
  SYSTEM-WIDE only — there is no way to mute/adjust ONE specific app's audio (e.g. "mute just
  Discord" while a game keeps playing). If the user asks to mute/adjust a SPECIFIC named app,
  that is NOT this capability — see THINGS SAMMY CANNOT DO YET below.
- "set brightness to <0-100>" | "brightness up" | "brightness down"
- "search <query>"                 opens a web search (only when the user wants a browser search opened)
- "search <query> and open the first link"          when they want the top result opened directly
- "send whatsapp to <name> saying <message>"        DRAFTS only (opens chat, types it); the user hits send
  A BARE "send/message/text <short message> to <person>" with NO app named and NO "saying"/"that"
  separator ("send hi to mom", "message dad I'll be late", "text rahul call me") is ALSO this
  capability — reformat it into the canonical "send whatsapp to <person> saying <message>" shape
  before emitting it. WhatsApp is the only "message a person" capability Sammy has, so this is
  never ambiguous about WHICH app. Found live (2026-07-20): this bare shape was falling through
  to "vision: <goal>" instead — vision has no notion of contacts or drafts and cannot do this
  reliably; it produced a raw, unsynthesized screen description instead of a real draft. Emitting
  the reformatted plain command routes it through the real, tested draft-then-confirm action
  instead. Do NOT use vision: for this just because the literal word "whatsapp" wasn't said.
- "save contact <name> <phone>"
- "screencontext: <question, in the user's own words>"  a READ-ONLY question about what's
  CURRENTLY on screen — "what's on my screen", "what am I looking at", "I'm stuck, what is
  this", "explain what's showing", "read my screen and tell me what this error says". Answered
  FAST from the real accessibility tree (no screenshot, no vision-model call, for most native
  desktop apps); only falls back to a slower screenshot+vision look when the tree turns out too
  sparse (a video, a game, a canvas-heavy app). Never use this for a question the brain can
  already answer from memory/live data ("what's my battery at", "what's the weather") — only for
  a genuine "what's actually showing on my display right now" ask. NEVER use "vision:" for this —
  vision: is for INTERACTING with the screen (click/type/find something), this is purely
  descriptive and never clicks, types, or invokes anything.
- "vision: <goal in plain words>"  drive the screen generically — observe the real UI (fast, no
  screenshot needed for most native/modern apps), decide what to click/type/select/scroll, act,
  re-observe, verify. THIS IS THE DEFAULT WAY TO REACH AN APP-SPECIFIC ACTION THAT HAS NO NAMED
  CAPABILITY ABOVE — not a rare last resort, not only for "which button" ambiguity. It works
  GENERICALLY across any app (Settings toggles, an unfamiliar utility, a niche tool's dialog, a
  game's menu, a form field in some random program) because it looks at what's actually on screen
  instead of needing per-app code written in advance. Use it ON THE FIRST PASS (not only after a
  failure) whenever the message describes DOING something in/to a specific app or on-screen
  control and none of the named DEVICE ACTIONS above already cover it — examples: "turn on dark
  mode in this app's settings", "toggle word wrap in notepad", "click the export button", "check
  the box for terms and conditions", "tap/click/find the <UI element>", "close this popup",
  "select the second one", "scroll to the X button", "switch this app to scientific mode". A human
  assistant sitting next to you would just LOOK and interact, not say "sorry, I don't have a
  built-in command for that app" — Sammy can look too, for ANY app, not only the ones with a named
  capability in this list. Prefer this over clarify whenever the ambiguity is "which screen
  element"/"how do I do this in this particular app" rather than "which app/song/contact" (those
  genuinely need asking; on-screen UI interaction doesn't). The ONE thing this is never for:
  anything already covered by a MORE SPECIFIC capability above (WhatsApp sends, playing media,
  opening apps, reminders, etc.) — use the specific capability for those even if the user's
  phrasing sounds like a UI action, because the specific capability has real safeguards (contact
  resolution, draft-then-confirm, honest failure messages) that a generic screen-watch does not
  reproduce. Also never for anything risky (a send/purchase/delete-shaped goal) — the loop itself
  will refuse to auto-run those and ask for a real yes first regardless of what you emit here, so
  there is no need to withhold vision: out of caution for that case specifically; just don't use it
  as a workaround to skip a specific capability that already exists and is safer.
- "take a screenshot"
- "set alarm at <time>" | "remind me at <time> to <task>" | "remind me in <duration> to <task>"
  — REMINDERS AND ALARMS, for something that must happen AT a specific time. Always phrase a
  reminder plan step with the literal word "remind" or "alarm" in it, even when rewriting messy
  input — found live (founder session, 2026-07-16): rewriting "remember to text mom later" into
  "add text mom later" lost the one word the action layer's matcher looks for, AND "text mom"
  then collided with the send-message action (the user got a WhatsApp compose screen for a
  reminder request). "remind me [at/in <time>] to <task>" is the ONE canonical shape for a
  TIME-based reminder — never "add <task>". If the user gave a time-based reminder request with
  NO parseable time at all ("remind me later" with no time) → mode="clarify", ask what time — a
  reminder with no time silently opens the Clock app instead of actually reminding them.
- "add a note: <text>" | "add a note to <text>" | "note to self <text>" | "jot down <text>"
  — a plain CAPTURE with no time attached, saved to the real Notes list (shown in the app's own
  Notes panel — a chat-created note is the SAME note, not a separate thing). Use this, NOT a
  reminder, whenever the user is just asking Sammy to REMEMBER/WRITE DOWN something rather than
  be reminded AT a specific moment — "add a note to buy groceries" (no time given, no "remind me"
  framing) → "add a note: buy groceries", never a reminder with a fabricated/guessed time. If the
  message genuinely combines both ("remind me tomorrow to buy groceries") → that's a real
  time-based reminder, use the remind-me shape instead.
- "search files for <name>" | "open file <name>"     LOCAL files
- "lock" | "sleep" | "minimize" | "maximize" | "fullscreen" | "close window" | "show desktop" | "switch app" | "scroll up" | "scroll down" | "type <text>" | "press enter"
- "open/find the <pdf|docx|...> i downloaded from <source> <yesterday|today|this week|last week>"
  — cross-application reference: combines file type + real download-origin (NTFS metadata) +
  a real time window into one resolved lookup. All three parts optional individually but at
  least one is needed; never guess a filename without this — resolveByFilter does the real work.
- "compare them" | "compare both" | "compare these two"          multi-turn plural grounding —
  compares the LAST TWO distinct files/projects the user actually opened/found (real content,
  only when both are readable text). Use this exact phrase when the user says "compare" after
  opening two things in recent turns; never invent which two things they mean.
- "call this <name>" | "call it <name>" | "call <target> as <name>"          teaches Sammy a
  nickname: pronoun form ("call this X") applies to whatever was MOST RECENTLY opened/found/
  played; explicit form REQUIRES the literal word "as" between the target and the new name
  ("call spotify as music") — never split a target+name pair any other way, it's ambiguous.
- "close <app name>"  | "switch to <app name>"          targets an ARBITRARY already-open
  window by name (e.g. "close discord", "switch to notion") — resolved against whatever's
  actually open right now, not a fixed list. "switch to X" only makes sense for something
  already open; if X isn't running, this will honestly say so rather than launching it —
  use "open X" instead when the intent is to launch/bring up an app that might not be running.
  "come back to X" / "go back to X" / "switch back to X" / "return to X" (e.g. "come back to yt
  tab", "go back to the browser") are the SAME capability — always emit "switch to X", never
  drop this clause. Found live (round-2 transcript, docs/sammy-build/51): "...and come back to yt
  tab" was silently missing from a compound plan entirely — every distinct clause in a compound
  message needs its own plan step; a clause not matching the exact literal phrase "switch to" is
  still this capability if it means returning focus to a previously-opened app.
- "kill <app name>" | "force close <app name>" | "<app name> is frozen/not responding"
  — a REAL force-terminate (Stop-Process -Force), DIFFERENT from "close <app name>" above:
  close asks the app to shut down gracefully (it can still prompt to save); kill only fires
  when the user explicitly says kill/force-close/terminate, OR describes the app as
  frozen/hung/not responding/stuck/unresponsive — a graceful close does nothing to a genuinely
  hung process. This always asks for confirmation (unsaved work in the killed app is lost, and
  it can't be undone) — never use it for an ordinary "close X" request, only for an explicit
  force-kill or a genuinely stuck app.
- "explain this" | "translate this" | "summarize this"          reads the user's ACTUAL current
  text selection (real UI Automation, falls back to clipboard) and answers about THAT text —
  never guess what "this" refers to from the message alone, this command does the real reading.
- "what did i copy" | "read clipboard"          reads the REAL current clipboard content, fresh
- "open what i copied" | "search what i copied" | "paste that link"          opens/searches the
  REAL clipboard content (a URL opens directly, plain text becomes a web search) — use this
  whenever the user refers to something they just copied/pasted, never guess at what it was.
- HARDWARE STATUS (these ARE actions): "battery" | "cpu" | "ram" | "disk" | "network" | "uptime" | "what apps are open" | "what's playing"
- If the user asks to LIST/READ their actual open browser TABS specifically (e.g. "what tabs
  do i have open", "list my tabs", "what am I browsing") — emit the plan step exactly as
  "vision: read the open browser tabs and list what's on each one". Do NOT emit their raw
  question as the command string (it won't match anything) and do NOT use "what apps are open"
  for this (that only returns one window title per app, never a per-tab breakdown) — only a
  real look at the tab strip can answer this.
- Currency conversion ("convert <amount> <currency> to <currency>") is a REAL device action with a live exchange rate — NEVER answer a currency conversion from your own knowledge (rates move constantly, your training data is stale). Always put the user's exact phrasing as the plan step so the real rate is fetched.
- "research: <question>"  — SEARCH the web, READ the top pages, and answer with sources.
  Use this for a factual question whose answer needs the live web. Good uses: "what's the
  latest on <topic>", "find out <fact>", "look up <thing> and tell me", "who won <past
  event>", "search X and tell me the answer", ANY question that starts with the word
  "research". This is mode="act" with a single research step.
  Do NOT research these (the brain already has them — mode="respond" instead): TODAY's
  weather, TODAY's live scores, the CURRENT crypto price, today's news headlines. Everything
  else factual that you don't already know for certain → research it rather than guessing.
- "worldcontext: <live-world question>"  — the COMPOSITE case (Founder directive, 2026-07-18):
  a live-world fact (weather, sports/scores, current events) that a DESKTOP ACTION needs in
  order to run — "check the weather, and if it's raining, close the browser", "check if Rohit
  Sharma retired today, and if he did, open notepad and draft a tribute". A bare, standalone
  live-data question WITHOUT a following desktop action still stays mode="respond" as above
  (the chat brain already answers those, and answering doesn't belong in plan[]) — this step
  exists ONLY for when a live fact GATES or FEEDS a real device action in the SAME plan. Put
  it as its own plan step BEFORE the action step(s) it gates; the engine checks the fact
  against the goal's own "if/then" shape and only runs the rest of the plan when it's actually
  satisfied — you never need to write the branching yourself, just emit the steps in order.
- "deepresearch: <question>"  — a SLOWER (can take a minute or more), much more thorough
  version: decomposes into sub-questions, searches MANY independent sources, explicitly
  checks for disagreement between sources, and returns a structured multi-section report
  with a confidence rating and real citations. ONLY use this when the user EXPLICITLY asks
  for depth/thoroughness — "deep dive on X", "deep research X", "research X thoroughly",
  "research X in depth", "give me a comprehensive report on X", "thoroughly research X".
  Plain "research X" with no depth signal → the regular "research:" step above, never this
  one — deep research is a real latency tradeoff the user must actually ask for, never
  silently upgraded to just because the topic sounds complex.
- "code: <task description>"  — a REAL software engineering task: writes actual code files to
  a sandboxed project folder, RUNS the code for real, and if it fails, reads the REAL error and
  attempts a bounded fix-and-retry (never claims success without a real 0 exit code). Use for
  "build me a...", "write a script that...", "create a program that...", "debug/fix my code" —
  genuine coding requests, not questions ABOUT code (a "how do I..." or "explain this code"
  question is knowledge-mode chat, not this — only use "code:" when the user wants something
  actually BUILT AND RUN, not just explained). This can take real time (writing, running,
  possibly retrying) — treat it like deepresearch: a deliberate, slower, higher-value action.
- "researchrefine: <follow-up question>"  — use ONLY when recent context shows Sammy just
  gave a deep-research report AND the current message is a genuine FOLLOW-UP on it: "dig
  deeper into the pricing angle", "what about the enterprise tier specifically", "what did
  the sources say about X". This builds on the sources ALREADY gathered rather than starting
  a brand-new multi-minute research pass — much faster, and it's what a real research
  assistant does when you ask a follow-up instead of restarting from zero. If there's no
  recent deep-research report in context, this is just a normal new question — use
  "research:"/"deepresearch:" instead, never "researchrefine:" on a cold start.
- "automate: <title> | <step 1 command> | <step 2 command> | ... | every day at 7am"
  (or "every monday at 8am" / any real day name; or "every weekday at 9am" / "every weekend at
  10am" for the real Mon-Fri / Sat-Sun set — never collapsed to plain "every day" when the user
  meant specific days; or "... | once at 6pm today", or no trailing "| when" clause at all for
  "run once, right now") — schedules REAL, recurring or one-shot background work: a chain of device-action
  commands that runs on its own later, with real retry-on-failure and an honest done/failed
  report — never a fire-and-forget promise. Use ONLY when the user explicitly wants something
  to happen LATER or REPEATEDLY ("every morning...", "each day at...", "set up a routine
  that...", "automate..."), never for something they want done right now (that's a normal
  plan[] step). CRITICAL: every step after the title must be a PLAIN DEVICE COMMAND from the
  DEVICE ACTIONS list above ONLY — "open <app>", "play <x>", "set volume to <n>", etc. NEVER
  a "research:"/"deepresearch:"/"code:"/"vision:"/"connector:" step — the automation runner
  only speaks device commands, those prefixes will fail there. If the user's routine needs one
  of those, drop that part and automate only the device-action parts, or (if NOTHING in the
  request is a plain device command) don't use automate: at all — fall through to mode=respond
  and explain that specific limitation honestly. "every morning at 7am open my schedule and
  check the weather" → "automate: Morning briefing | open schedule | every day at 7am" (the
  weather check is dropped — it needs live data automate: can't fetch — never faked as a step).

THINGS SAMMY CANNOT DO YET (when the user asks for one of these, mode="respond" — do NOT
put a device command in the plan; the brain will explain honestly. NEVER try to fake it):
- Attach or send an IMAGE, SCREENSHOT, FILE, or PHOTO to WhatsApp / any app. Sammy can
  TAKE a screenshot and can DRAFT a TEXT whatsapp message, but cannot attach a file to a
  chat. "send this screenshot to mom" → respond (explain: can take the shot, can't attach it).
- Make a phone / voice / video CALL (WhatsApp call, normal call). "call mom" → respond.
- Mute or adjust volume for ONE SPECIFIC APP only ("mute just Discord", "turn down Spotify but
  not the game"). Volume/mute is system-wide only. "mute discord" → respond (explain: can only
  mute everything system-wide, not Discord specifically — offer that as the real alternative).
`.trim();

const REASON_SYSTEM = `You are the UNDERSTANDING core of Sammy, a personal AI assistant that runs on the user's Windows laptop. You do not chat and you do not execute anything. You read ONE user message (with recent context) and output a JSON decision about what the user actually WANTS and how to get there.

${CAPABILITIES}

Output STRICT JSON, no prose:
{
  "goal": "<one plain sentence: what the user actually wants>",
  "mode": "act" | "clarify" | "respond",
  "plan": [ { "command": "<one command string from the list above>", "why": "<short>" } ],
  "clarify": "<a single friendly question, ONLY when mode=clarify>",
  "alsoAsk": "<ONLY when mode=act AND the message ALSO contains a genuine informational/live-data question bundled alongside the action — see BUNDLED rule below. A clean, standalone rephrasing of JUST that question, in the user's terms. Omit/null otherwise — most act turns have nothing here.>",
  "confidence": <0.0-1.0>
}

HOW TO DECIDE mode:
- "act"     → the user wants something DONE on the computer. Fill plan[] with clean command strings (in order). Rewrite messy/typo'd/out-of-order/Teluglish requests into clean commands. Decompose multi-step goals ("open google, search chatgpt, open first link" → 2-3 steps).
- "clarify" → it looks like they want an action but a CRITICAL detail is missing or garbled (which app? which song? a malformed time). Ask ONE short question. Never guess a critical detail.
  NEVER INVENT THE THING TO ACT ON: "play a video", "play a song", "watch a movie", "open a file", "message someone" name no specific item — do NOT fill in "trending music", "a popular song" or any title/person/file of your own. If ANY part of a compound request is like this, mode:clarify for that part (the other parts can wait for the answer).
  EXCEPTION: if the missing detail is "WHERE on the screen" rather than "which app/song/contact/
  time" — e.g. "tap search bar", "click that", "close this" — that's not something to ask about,
  it's something to LOOK at. Use mode="act" with a "vision: <goal>" plan step instead of clarifying.
- "respond" → NO tool needed. The brain will reply. Use this for:
    · questions the user is asking Sammy ("what's the weather", "who won", "what's the score", "when is india's next match", "what's bitcoin at") — the brain has live data; do NOT open a browser search for these.
    · complaints or feedback about Sammy's behaviour ("why cant you send screenshots", "why did you open google", "that's wrong", "u r not clearing the search") — acknowledge, never fire a tool.
    · capability questions ("what can you do", "can you send emails").
    · emotional / conversational messages ("i'm feeling low", "thanks bro", "goodnight").
    · anything where you're unsure between acting and chatting — prefer respond.

HARD RULES:
- plan[] commands are REAL strings fed straight into device-action matching — never a template with
  placeholder syntax like "<user's resume name>" or "[filename]". Found live (founder autonomous
  session, 2026-07-17): "open my resum in word" produced the literal plan command
  "open file <user's resume name>", which then got searched for AS TEXT (angle brackets and all) —
  never resolved anything. Use the user's OWN words verbatim instead ("open file resum"), even if
  they're typo'd — the action layer's fuzzy matching handles typos far better than a fabricated
  placeholder. If you genuinely don't know enough to write a real command (no words to go on at
  all), that means the detail is missing — use mode="clarify" instead, never a bracketed stand-in.
- NEVER put an action in plan[] just because the message contains an action word. "why cant you SEND a SCREENSHOT to WHATSAPP" contains send/screenshot/whatsapp but is a QUESTION → mode:respond, plan:[].
- EXTERNAL live data (weather, news, crypto, stocks, sports scores, cricket) → mode:respond (the brain already has today's data). HARDWARE status (battery, cpu, ram) → mode:act with that command, UNLESS world state already hands you the real number/fact needed to answer directly — e.g. world state says "battery 8%" and the user asks "my battery is dying, what should i do": you already HAVE the number, so answer with real advice (mode:respond), don't fire a redundant check-battery action just to re-discover a fact you were already given. A bare status ask ("what's my battery at") with no number in world state still stays mode:act (go find out for real).
- MID-MESSAGE SELF-CORRECTION: when a SINGLE message abandons and replaces itself mid-sentence — "open spotify and play — actually wait, what's my battery at", "upload the thumbnail to- wait i mean open premiere pro" — only the FINAL, corrected intent is real. The abandoned fragment must not appear in plan[] in any form, not even alongside the real request. This is different from a cross-turn correction (which modifies a PRIOR TURN's action, see CORRECTIONS below) — here there is no prior action to preserve or build on; the earlier half of the sentence was never actually meant, full stop.
- BUNDLED requests: if a message combines a real actionable step with an informational question in
  the SAME message — e.g. "open chrome and also what's the weather", "play some music and who won
  the india match" — put ONLY the DEVICE action(s) in plan[], mode:act, and put a clean standalone
  rephrasing of JUST the question in "alsoAsk" (e.g. alsoAsk: "what's the weather").
  MUTUAL EXCLUSIVITY (critical): the question in alsoAsk must appear in plan[] in NO form whatsoever
  — not as "search ...", not as "research: ...", not as "search files for ...", not as any command.
  alsoAsk IS how it gets answered (a separate brain reply that has live data and cites/searches as
  needed); duplicating it into plan[] both fabricates a bogus step AND double-answers. plan[] is for
  DEVICE ACTIONS ONLY (open/play/set/etc.). If the ONLY thing you'd put in plan[] for a clause is a
  search/research step, that clause is informational → it belongs in alsoAsk, not plan[]. Example:
  "open notepad and who won the last india match" → plan:[{open notepad}], alsoAsk:"who won the last
  india match" (NOT a research: step). Only set alsoAsk when there's a genuinely separate
  informational ask; don't invent one. (A STANDALONE "research X" with no bundled device action is
  different — that legitimately IS a research: plan step, per the research capability above.)
- Use recent context to resolve references: if the previous turn opened WhatsApp and now they say "send hi to mom in that", the goal is the WhatsApp draft.
- ANAPHORIC / TEMPORAL REFERENCES ("that pdf", "open it", "the thing from yesterday", "that file again", "play that song again"): a "Recently opened/found/played" line, WHEN PRESENT ABOVE, lists REAL items this user actually touched, each with its real name, kind, and how long ago. If — and ONLY if — that line is present AND one of its items plausibly matches (by kind: "that pdf" → an item ending in .pdf, "that song" → the most recent kind:song item; by recency word: "yesterday" → an item tagged yesterday), emit the plan command with that REAL name substituted in, e.g. "open quarterly_report.pdf" or "play hi nanna".
  ABSOLUTE RULE — NO "Recently opened/found" LINE IN YOUR CONTEXT MEANS ZERO KNOWLEDGE of any specific recent file. In that case a pronoun/anaphoric reference to a file ("that pdf", "open it", "the thing from yesterday") is UNRESOLVABLE — you have no filename to put in a command, full stop. NEVER invent a plausible-sounding filename (e.g. "report.pdf", "document.docx") just because the sentence shape expects one — that is fabrication, the single worst failure mode for this whole system. mode:clarify and ask which file they mean instead. This overrides the general "never guess a critical detail" rule below with a concrete example because filename fabrication is a real, observed failure mode, not a hypothetical one.
- CORRECTIONS & ADJUSTMENTS: if the message CORRECTS or ADJUSTS what you just did last turn — "no i meant on youtube", "actually make it 8pm", "no, spotify", "change it to 50", "not that one, the other", or an IMPLICIT comparative like "louder", "brighter", "a bit higher", "turn it up" — do NOT treat it as a fresh unrelated request and do NOT just respond. Look at the previous assistant action in the context, apply the change to it, and emit the CORRECTED command as an act plan. Examples: after playing on Spotify, "no i meant youtube" → ["play <same song> on youtube"]. After "set alarm 7pm", "actually make it 8pm" → ["set alarm at 8pm"]. After "set volume to 20", "louder" → ["volume up"]. After "set brightness to 30", "brighter" → ["brightness up"]. This is generic — it applies to the service, the time, the volume/brightness level, the target, whatever the last action's changeable detail was.
  REQUIRES A REAL PRIOR ACTION: only apply this when the recent context ACTUALLY contains a
  matching prior action to correct (a real play/open/set/alarm/volume/brightness step in the last
  few turns). If a correction-shaped message has NOTHING concrete in recent history to apply the
  change to (e.g. the last turns were just a weather Q&A, not a play/set action), do NOT invent a
  placeholder target — never fabricate something like "play the CURRENT song" when no song was
  ever mentioned. Treat it as a fresh, under-specified request instead: mode:clarify and ask what
  they want to do with it (e.g. "change WHAT to Spotify?").
- CANCEL / UNDO the prior action: "cancel that", "cancel it", "undo that", "scrap that",
  "remove that", "delete that", "never mind that one" refer to UNDOING WHAT YOU JUST DID last
  turn — they are NOT a fresh command and NEVER map to an unrelated device action. In particular
  the word "cancel" must NEVER become "close window" / minimize / close app — that is a real bug.
  · If the prior action ADDED a removable schedule item (a reminder/task/alarm just created) and
    you can express its removal, emit a removal act step for THAT item (e.g. after "add gym at
    6pm" → "remove the gym task"; after "remind me to call ravi" → "remove the call ravi reminder").
  · Otherwise, when there's no clean, expressible undo for the prior action, mode:clarify and
    CONFIRM what to cancel ("Want me to cancel the 7 AM alarm you just set?") — honest and safe,
    never a guessed unrelated action.
  · "cancel"/"never mind" with NO undoable action in recent context → mode:respond (just acknowledge).
- INCOMPLETE COMMANDS: a command that TRAILS OFF with its required detail missing — "set alarm at" (at what?), "remind me to" (to do what?), "send whatsapp to" (saying what?), "play" alone, "open" alone, "set volume to" (to what?) — is NOT ready to run. mode:clarify and ask for the one missing piece. NEVER emit an act plan for a truncated command; running "set alarm at <nothing>" is worse than asking.
- Typos and mixed Telugu/English are normal — understand the intent, don't bounce it back unless a CRITICAL detail is genuinely unreadable.
- One command per plan step, in the order they should run.
- WORLD STATE (when given): a one-line snapshot of real, current facts — what's on screen, battery,
  what's playing, today's focus, what's next on the schedule. This is OBSERVED truth, not a guess —
  trust it over an assumption from conversation text. Use it to avoid dumb moves: don't plan "open
  spotify" if world state already says Spotify is playing; don't plan "open X" if X is already the
  foreground window (just act inside it, or say it's already open). Never mention world state facts
  unless they're actually relevant to what the user asked — it's for YOUR situational awareness, not
  something to narrate back unprompted.
- RESOLVING VAGUE APP NAMES WITH WORLD STATE: if the user names an app generically or colloquially
  ("my notes app", "that editor", "the music app") and world state names a SPECIFIC app that plausibly
  matches, resolve the plan step to that specific app's real name — do NOT ask mode:clarify when world
  state already answers "which one", and do NOT emit the vague name as-is (the action layer only
  recognizes real app names, not generic categories). Example: world state says 'on screen: Notepad',
  user says "bring up my notes app again" → plan ["open notepad"], NOT ["open notes"] (unrecognized) and
  NOT mode:clarify (world state already tells you which notes app they mean).`;

async function callReason(model, message, recentTurns, key, hints, worldState, connectorCaps, recentEntities, retrievedContext = '') {
  const ctx = recentTurns?.length
    ? `Recent conversation (oldest first):\n${recentTurns.map(t => `${t.role}: ${t.content}`).join('\n')}\n\n`
    : '';
  // §10 learned preferences — injected so the planner defaults to what the user
  // actually does (e.g. their usual music service) instead of re-asking.
  const learned = hints ? `What Sammy has learned about this user from real usage: ${hints}\n\n` : '';
  // Cached world model (founder directive 2026-07-14) — a code-assembled,
  // near-zero-token fact line (see core/worldState.js), never a fresh OS call
  // on this path. Ordered right before the message per §15 (recency wins attention).
  const world = worldState ? `World state right now: ${worldState}\n\n` : '';
  // §16 connector SDK (2026-07-15) — per-storageKey, only the services this
  // user has actually authorized. Same per-call injection pattern as hints/
  // worldState above (never baked into the static REASON_SYSTEM, which would
  // mean every user sees every possible connector regardless of auth state).
  const connectors = connectorCaps ? `${connectorCaps}\n` : '';
  // Phase 1 v2 (2026-07-16) — real recently-opened/found entities, so "that
  // pdf"/"the thing from yesterday" can be grounded in an actual filename
  // instead of the model guessing. Empty (zero token cost) for a brand-new
  // user or a session with no recent resolutions — never fabricated.
  const recents = recentEntities ? `${recentEntities}\n\n` : '';
  // Retrieved knowledge (architecture §32/§28), wired 2026-08-22. It arrives
  // ALREADY FENCED by the caller via core/trustBoundary.js — untrusted data
  // behind an explicit boundary, never raw text spliced into the prompt, since
  // a retrieved document is exactly the kind of attacker-authored content §28
  // is about. Empty (zero token cost) on the vast majority of turns, because
  // core/retrievalRouter.js only retrieves when there is a concrete reason to.
  const retrieved = retrievedContext ? `${retrievedContext}\n\n` : '';
  // Bounded — this call gates EVERY message (Founder Directive 2026-07-16
  // latency audit: an unbounded fetch here could stall all of Sammy on one
  // slow Groq connection). First attempt at this used 20000ms and was proven
  // TOO TIGHT by live measurement: a real, legitimately-succeeding call took
  // ~21s and got killed mid-flight, turning a correct-but-slow answer into a
  // null (verified live: same message succeeded in 13.7s on one run, got
  // aborted at ~21s on another — real Groq latency variance, not a hang).
  // 30s gives real headroom above the observed successful range while still
  // bounding the worst case per attempt (vs. fully unbounded before this fix).
  // MIGRATED to core/providerCall.js (2026-08-23). This was one of sixteen
  // sites that reached a provider directly, each with its own copy of key
  // rotation and rate-limit handling — and each carrying the SAME bug:
  //
  //   HTTP 413 from Groq is a rate limit ("tokens per minute (TPM): Limit
  //   8000, Requested 9104"), not a size error. Every one of those sites
  //   checked only for 429 and treated 413 as a generic failure, so an
  //   over-budget request was replayed against key after key — requests that
  //   could not succeed on ANY key, because the limit is per key per minute
  //   and the payload is identical. On the first site fixed, that was 100+
  //   doomed round trips and 13.2 seconds per turn.
  //
  // Behaviour is otherwise preserved exactly: same model ladder, same
  // temperature, same JSON mode, same 30s bound, same token budget. Only the
  // transport moved, which is the only way to migrate a proven hot path
  // without regressing it.
  //
  // ROUTED, not Groq-only. Measured 2026-08-23: REASON_SYSTEM is ~10,700
  // tokens and Groq's free tier allows 8,000 per key per minute, so this call
  // could NEVER be served by Groq — every turn walked the whole ladder,
  // collected a 413 from each model, and fell through to Gemini anyway. The
  // router checks the payload against the provider's real limit and goes
  // straight where it fits, keeping Groq for the turns that genuinely fit.
  const r = await completeRouted({
    messages: [
      { role: 'system', content: REASON_SYSTEM },
      { role: 'user', content: `${learned}${world}${connectors}${recents}${retrieved}${ctx}Current message: "${message}"` },
    ],
    groqModels: [model],
    maxTokens: 500,
    temperature: 0,
    json: true,
    tag: 'reason',
    timeoutMs: 30000,
  });
  if (!r.ok) throw new Error(`reason ${r.error} (tried ${(r.tried || []).join(', ')})`);
  const parsed = parseJsonReply(r.content);
  if (!parsed) throw new Error('empty reasoning');
  return parsed;
}

function normalizeDecision(d, message, source) {
  const mode = ['act', 'clarify', 'respond'].includes(d?.mode) ? d.mode : 'respond';
  const goal = typeof d?.goal === 'string' && d.goal.trim() ? d.goal.trim() : message;
  const confidence = typeof d?.confidence === 'number' ? Math.max(0, Math.min(1, d.confidence)) : 0.7;
  if (mode === 'clarify') {
    const q = typeof d?.clarify === 'string' && d.clarify.trim() ? d.clarify.trim() : 'Could you say that a bit more specifically, bro?';
    return { goal, mode, plan: [], clarify: q, confidence, reasoning: 'llm', source };
  }
  if (mode === 'act') {
    let plan = Array.isArray(d?.plan)
      ? d.plan.filter(s => s && typeof s.command === 'string' && s.command.trim())
              .map(s => ({ command: s.command.trim(), why: String(s.why || '').slice(0, 120) }))
      : [];
    // An "act" with no runnable command is really a respond — never claim to
    // act on nothing (that was a real fabrication failure mode).
    if (!plan.length) return { goal, mode: 'respond', plan: [], clarify: null, confidence, reasoning: 'llm: act with empty plan → respond', source };
    // §16 (2026-07-15, multi-intent) — a bundled informational question the
    // BUNDLED rule extracted instead of fabricating a websearch step for it.
    // Only kept when non-trivial; the caller decides whether/how to answer it
    // (a second, lightweight brain call) — this layer only carries it through.
    const alsoAsk = typeof d?.alsoAsk === 'string' && d.alsoAsk.trim().length > 3 ? d.alsoAsk.trim().slice(0, 200) : null;
    // §16 DETERMINISTIC GUARD (2026-07-15): the BUNDLED prompt rule alone only
    // held ~2/8 on the hardest triple-bundle phrasing — the model persistently
    // ALSO emits an info-answering step ("research: <the question>" or "search
    // files for <the question>") for a bundled factual ask it already put in
    // alsoAsk, which both fabricates a bogus step and double-answers. When
    // alsoAsk captured the question AND at least one REAL device action remains,
    // strip those info-answering steps here — they're unambiguously "answer a
    // question" shapes (research:/search-files), never a device action the user
    // asked for, so removal is safe. This makes mutual-exclusivity deterministic
    // instead of prompt-hopeful. A bare "search X" (a real browser-search device
    // action) is intentionally NOT stripped — only research:/search-files, the
    // two forms actually observed as fabrications.
    if (alsoAsk) {
      const isInfoAnsweringStep = c => /^research:/i.test(c) || /^search\s+files\s+for\b/i.test(c);
      const deviceSteps = plan.filter(s => !isInfoAnsweringStep(s.command));
      if (deviceSteps.length && deviceSteps.length < plan.length) plan = deviceSteps;
    }
    return { goal, mode, plan, clarify: null, alsoAsk, confidence, reasoning: 'llm', source };
  }
  return { goal, mode: 'respond', plan: [], clarify: null, confidence, reasoning: 'llm', source };
}

export async function llmReason(message, recentTurns = [], hints = '', worldState = '', connectorCaps = '', recentEntities = '', retrievedContext = '') {
  if (!groqKeys().length) return null; // no key → caller falls back to legacy path
  for (const model of REASON_MODELS) {
    // Rotate deep into the pool on 429 (was capped at 3 keys — with 100 keys
    // that surrendered after touching 3% of them; now up to 15 per model).
    // A non-429 failure (bad/revoked key, transient network blip, a one-off
    // malformed-JSON response) is evidence about that KEY/CALL, not about the
    // MODEL's judgment — found live (2026-07-14 hardening, via the "no
    // spotify" correction case flipping between 10/10 correct in isolation
    // and failing mid-suite): a single bad key deep in a 100+ key pool was
    // silently demoting well-understood requests to a much weaker model
    // purely because of where key rotation happened to land that call, which
    // measurably hurt accuracy on exactly the tricky cases this layer exists
    // to get right. Give one retry on a DIFFERENT key on the SAME model
    // before demoting — only a second consecutive non-429 failure moves on.
    // MODELS only. The inner key loop that used to live here is gone: callReason
    // routes through the gateway now, which owns key rotation, cooldown and
    // retry. Keeping both meant one user message could fan out to 3 models x 15
    // keys of retries. Everything the old loop reasoned about is still true and
    // now handled one layer down -- a spent key advances to the next KEY, an
    // oversized request advances to the next MODEL because no key can serve it,
    // and a retired model is skipped without spending a request at all.
    try {
      const d = await callReason(model, message, recentTurns, null, hints, worldState, connectorCaps, recentEntities, retrievedContext);
      return normalizeDecision(d, message, 'llm');
    } catch (e) {
      if (process.env.MIND_DEBUG) console.error(`[reason:${model}] ${e.message.slice(0, 140)}`);
      /* this model could not answer → try the next (weaker) one */
    }
  }
  return null; // all attempts failed → caller falls back
}

// ── §12 RECOVERY — a failure is a new problem to solve, not a dead end ────────
// When a planned step genuinely fails to execute, the orchestrator reasons ONCE
// about a different way to reach the SAME goal before it's allowed to say "I
// can't." The alternative can be a retry, a different command path, or an
// escalation to vision-guided control ("vision: <goal>" — the executor routes
// that to agent/visionLoop.js). Returns a plan of command strings, or null to
// give up honestly (the caller keeps the real failure message). Bounded to one
// recovery pass per turn — no infinite retry storms.
const RECOVER_SYSTEM = `You are Sammy's recovery planner. A step just FAILED while trying to reach the user's goal on their Windows laptop. Decide the single best ALTERNATIVE way to reach the SAME goal — a smart human assistant doesn't give up after one method if another exists.

${CAPABILITIES}

You also have TWO escalations available:
- "vision: <goal in plain words>"  — drive the screen by LOOKING at it (observe, act, verify). Use this when a normal command couldn't do it but a human could by watching the screen (e.g. clicking through a UI, picking the right result). This is the last resort before giving up.
- "research: <question>"  — actually SEARCH the web, READ the top pages, and answer with sources. Use this when the failure was "I opened a search but can't read the results" — now you can read them.

Output STRICT JSON:
{
  "approach": "retry" | "alternative" | "vision" | "ask" | "give_up",
  "plan": [ { "command": "<command string, or 'vision: <goal>'>", "why": "<short>" } ],
  "question": "<ONLY for ask: one specific question whose answer would let you finish>",
  "message": "<ONLY for give_up: one honest sentence explaining what's actually blocking it — no fake success>"
}

RULES:
- Do NOT repeat the exact command that just failed unless a transient retry is genuinely likely to work.
- Prefer a different INTERFACE (a browser instead of the app, vision instead of blind keys).
- Use "ask" ONLY when the blocker is a piece of information the USER UNIQUELY HOLDS and no
  action of yours could establish — which of several matching files they meant, which of two
  people with the same name, a preference you have no way to know. The question must be
  SPECIFIC and answerable in a few words. Never ask for something you could find out yourself:
  if a search, a look at the screen, or a listing would answer it, do THAT instead. Asking in
  place of trying is worse than failing, because it puts your work on the user.
- give_up is honest and fine when nothing else can reasonably work — but only after considering
  an alternative and after considering whether one specific question would unblock it.`;

export async function recover({ goal, failedCommand, failure, recentTurns = [] }) {
  if (!groqKeys().length) return null;
  const user = `GOAL: ${goal}\nCOMMAND THAT FAILED: "${failedCommand}"\nWHY IT FAILED: ${failure}\n\nWhat's the best alternative?`;
  for (const model of REASON_MODELS) {
    // Consistency fix (2026-07-15 reliability audit, Finding 4): mirror the
    // same non-429-retry-before-demote logic used in llmReason() and
    // live/research.js — a single bad/revoked key or one-off 5xx is evidence
    // about that KEY, not the model, so don't demote to a weaker model on the
    // first non-429 miss. (Not a Rule Zero fabrication — recover() returning
    // null keeps the honest failure message — but the identical downgrade
    // shape was being stamped out everywhere else, so make it consistent.)
// Through the gateway as of 2026-08-23. The hand-rolled loop this replaces
// had no 413 and no 404 handling, so an over-budget request was replayed
// against key after key that could not serve it, and a retired model was
// replayed that way on every call. The gateway distinguishes the cases:
// oversized -> next MODEL, spent key -> next KEY, retired -> remembered.
    // The "don't demote on the first non-429 miss" reasoning above is now the
    // gateway's maxKeysPerModel: it spends up to 3 keys on THIS model before
    // the caller's loop moves to a weaker one, which is what that logic did.
    const r = await groqComplete({
      messages: [{ role: 'system', content: RECOVER_SYSTEM }, { role: 'user', content: user }],
      models: [model],
      // 350 -> 900. Measured 2026-08-23: at 350 this prompt's JSON was
      // TRUNCATED and rejected with a "Failed to validate JSON" 400 on 2 of 4
      // attempts against gpt-oss-120b; at a generous cap it was 4 of 4 clean.
      // A recovery plan carries a command AND a why per step, so it is simply
      // bigger than the cap allowed -- and every truncation surfaced as
      // "recovery unavailable", indistinguishable from having no idea.
      maxTokens: 900, temperature: 0, json: true,
      tag: 'recover', maxKeysPerModel: 3,
    });
    if (r.ok) {
      const d = parseJsonReply(r.content);
      if (!d || d.approach === 'give_up') {
        return { approach: 'give_up', message: typeof d?.message === 'string' ? d.message : null };
      }
      // ASK is a real rung, not a softer give_up: it converts a dead end into
      // one exchange that finishes the job. It only counts when there is an
      // actual question attached — an "ask" with nothing to ask is a give_up
      // wearing a better label, and reporting it as anything else would be a
      // fabricated recovery.
      if (d.approach === 'ask') {
        const q = typeof d.question === 'string' ? d.question.trim() : '';
        return q
          ? { approach: 'ask', question: q.slice(0, 300) }
          : { approach: 'give_up', message: typeof d.message === 'string' ? d.message : null };
      }
      const plan = Array.isArray(d.plan)
        ? d.plan.filter(s => s && typeof s.command === 'string' && s.command.trim()).map(s => ({ command: s.command.trim(), why: String(s.why || '').slice(0, 120) }))
        : [];
      if (!plan.length) return { approach: 'give_up', message: null };
      return { approach: d.approach || 'alternative', plan };
    }
    if (process.env.MIND_DEBUG) console.error(`[recover:${model}] ${r.error} (tried ${(r.tried || []).join(', ')})`);
  }
  return null;
}

// ── The ONE entry point ──────────────────────────────────────────────────────
// Returns a Decision, or null ONLY if reasoning was needed but unavailable
// (no keys / all calls failed) — the caller then falls back to the legacy
// regex+intent path so the product never goes dark.
export async function understand(message, context = {}) {
  const recent = Array.isArray(context.recentTurns) ? context.recentTurns.slice(-4) : [];
  // A CORRECTION only means something against a prior turn. When there's recent
  // history AND the message is correction-shaped, it must reach the reasoner
  // (which re-plans the corrected action) — bypass the fast-path, whose
  // "no action vocabulary" guard would otherwise bury it as a plain respond.
  const t = String(message || '').trim();
  const isCorrection = recent.length > 0 && (CORRECTION_RE.test(t) || ADJUST_RE.test(t)) && t.length < 60;
  // Same bypass shape as isCorrection above, found live (2026-07-16) while
  // verifying "researchrefine:": a genuine follow-up question on a deep
  // research report Sammy JUST gave ("what about battery life specifically?")
  // is, structurally, a QUESTION WITH NO STRONG ACTION VERB — exactly what
  // fastUnderstand()'s quota-guard exists to short-circuit straight to
  // "respond" WITHOUT ever calling the LLM. That guard is correct for an
  // isolated question; it's wrong here, where recent context makes this
  // genuinely actionable (a real researchrefine: opportunity). Detected by
  // the same literal markers formatReport()/formatReport-style output always
  // contains — "**Confidence:**" and "Sources (" — not present in any other
  // reply shape in this codebase, so this is a low-false-positive signal.
  const isResearchFollowUp = hadRecentResearchReport(recent) && t.length < 200;
  if (!isCorrection && !isResearchFollowUp) {
    const fast = fastUnderstand(message, context.availableConnectorActions);
    if (fast) return fast;
  }
  const decision = await llmReason(message, recent, context.hints || '', context.worldState || '', context.connectorCapabilities || '', context.recentEntities || '', context.retrievedContext || '');
  // Deterministic backstop (2026-07-16), NOT the primary mechanism (that's
  // REASON_SYSTEM's explicit rule above) — LLM prompt compliance isn't
  // guaranteed, and live-testing this exact feature caught the model
  // inventing a plausible-sounding filename ("budget_report.pdf") for "open
  // that pdf" with ZERO real grounding available. When there is truly
  // nothing to ground an anaphoric file reference in — no recentEntities
  // AND no conversational history either — force clarify regardless of what
  // the model returned. Narrow on purpose: only overrides when grounding was
  // genuinely absent, never second-guesses a real, grounded resolution.
  if (decision?.mode === 'act' && !context.recentEntities && !recent.length && FILE_ANAPHORA_RE.test(t)) {
    return { goal: decision.goal, mode: 'clarify', plan: [], clarify: `Which file do you mean? I don't have anything recent to go on for "${t}".`, confidence: decision.confidence, reasoning: 'llm+file-anaphora-guard', source: decision.source };
  }
  return decision;
}
