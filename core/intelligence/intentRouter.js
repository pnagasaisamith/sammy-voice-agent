// ─────────────────────────────────────────────────────────────────────────────
// core/intelligence/intentRouter.js — IntentRouter (per
// 17-LOCAL-INTELLIGENCE-ARCHITECTURE.md). DETERMINISTIC classification
// (regex/keyword-tier, NO LLM call — that's the entire point: avoid the
// reasoning model for confident local cases) into the founder's intent
// taxonomy, generalizing the SPIRIT of core/reason.js's fastUnderstand()
// (read that file first) beyond app/site names to the full intent set.
//
// Per the founder's own explicit rule: "The large model should only handle
// complex planning, ambiguous requests, deep reasoning, coding, research,
// long conversations." So REASONING_INTENTS (code/research/explain/compare/
// automate/summarize/memory) ALWAYS escalate to specialist:'llm' regardless
// of how cleanly the pattern matched — a clean match on "explain how vision
// works" still needs a real generated explanation, not a mechanical local
// action. MECHANICAL_INTENTS (open/play/close/search/create/delete/move/
// copy/rename/execute/schedule/reminder/settings/connectors) route local
// when the match is clean AND unambiguous (single clause, no question mark,
// a non-empty extracted entity), llm otherwise.
// ─────────────────────────────────────────────────────────────────────────────

// matchRe confirms the intent (may look ahead into the whole message, e.g.
// execute's extension check); stripRe (defaults to matchRe when omitted) is
// what's removed to extract the entity query. Kept SEPARATE because a
// confirmation regex that scans the whole message (like execute's `.*\.py\b`
// extension check) would otherwise consume the entity itself when reused for
// stripping — found live via this file's own verification (execute build.py
// was losing "build.py" as the entity because the same greedy regex did both
// jobs; 0.4 confidence + specialist:llm instead of the correct local match).
const INTENT_PATTERNS = [
  ['open', /^(open|launch|start|run|pull up|bring up|fire up|boot up)\b/i],
  ['play', /^(play|put on|listen to)\b/i],
  ['close', /^(close|quit|exit)\b/i],
  ['search', /^(search|find|look for|look up|google)\b/i],
  ['create', /^(create|make a?\s*new|new)\b/i],
  ['delete', /^(delete|remove|trash|erase)\b/i],
  ['move', /^move\b/i],
  ['copy', /^copy\b/i],
  ['rename', /^rename\b/i],
  ['execute', /^(execute|run)\b.*\.(exe|py|sh|bat|ps1)\b/i, /^(execute|run)\s+/i],
  ['summarize', /^(summarize|summarise|sum up|tldr)\b/i],
  ['research', /^research\b/i],
  ['explain', /^(explain|what is|how does|how do)\b/i],
  ['compare', /^compare\b/i],
  ['code', /^(code|write\s+(a|me)?\s*(script|function|program)|debug|fix\s+(this|the)?\s*bug)\b/i],
  ['automate', /^automat\w*\b/i],
  ['schedule', /^(schedule|add\b.*\bto my schedule\b|book)\b/i],
  ['reminder', /^(remind|set\b.*\breminder\b)\b/i],
  ['memory', /^(remember|recall|what did i)\b/i],
  ['settings', /^(settings|preferences|configure)\b/i],
  ['connectors', /^connector/i],
];

const REASONING_INTENTS = new Set(['research', 'explain', 'compare', 'code', 'automate', 'summarize', 'memory']);
// Correctness fix (2026-07-15, integration hardening pass): these intents
// have ZERO real backing capability in agent/actionEngine.js today — no
// create_file/delete_file/move_file/copy_file/rename_file/execute_script
// action exists anywhere in the registry (verified by reading it directly).
// Marking these specialist:'local' with high confidence — as an earlier
// draft of this file did — would be actively misleading: a caller trusting
// that verdict to skip the LLM and "go local" would find nothing to run.
// Honesty here matches this whole session's established pattern (core/
// reason.js's UNSUPPORTED_RE, core/prompt.js's "WHAT YOU CANNOT DO") —
// always escalate to the reasoning model, which explains the real
// capability boundary instead of silently failing. If file CRUD actions are
// ever added to the registry, move the relevant intent OUT of this set.
const NO_REAL_CAPABILITY_INTENTS = new Set(['create', 'delete', 'move', 'copy', 'rename', 'execute']);
const QUESTION_RE = /\?\s*$/;
const MULTI_CLAUSE_RE = /\b(and then|and also|,\s*then|;)\b/i;

// Strip using stripRe (entity extraction) even though matchRe (intent
// confirmation) is what decided this pattern applies — see comment above.
function extractEntityQuery(message, stripRe) {
  const rest = message.replace(stripRe, '').trim();
  return rest || null;
}

// Deliberately SYNCHRONOUS, not async — pure regex classification, no
// network/fs/LLM call, by design ("NO LLM call... avoid the reasoning model").
// Was originally declared async to match this file's own interface-contract
// doc literally; corrected during integration hardening (2026-07-15) so
// core/reason.js's fastUnderstand() — a hard-constrained SYNCHRONOUS function
// every existing caller depends on — can call this directly. Backward
// compatible: `await route(...)` on a plain return value still works fine.
export function route(message) {
  const msg = String(message || '').trim();
  if (!msg) return { intent: null, entityQuery: null, confidence: 0, specialist: 'llm' };

  for (const [intent, matchRe, stripRe] of INTENT_PATTERNS) {
    if (!matchRe.test(msg)) continue;
    const entityQuery = extractEntityQuery(msg, stripRe || matchRe);
    const isQuestion = QUESTION_RE.test(msg);
    const isMultiClause = MULTI_CLAUSE_RE.test(msg);

    if (REASONING_INTENTS.has(intent)) {
      // Always the reasoning model, per the founder's explicit rule — even a
      // clean, unambiguous match here needs real reasoning, not a mechanical action.
      return { intent, entityQuery, confidence: entityQuery ? 0.8 : 0.5, specialist: 'llm' };
    }
    if (NO_REAL_CAPABILITY_INTENTS.has(intent)) {
      // No backing action exists — always escalate so the reasoning model
      // can honestly explain the boundary, never claim "local, confident"
      // for something Sammy can't actually execute.
      return { intent, entityQuery, confidence: 0.3, specialist: 'llm' };
    }

    // Mechanical intent: local only when clean AND unambiguous.
    const clean = !isQuestion && !isMultiClause && !!entityQuery;
    const confidence = clean ? 0.95 : 0.4;
    return { intent, entityQuery, confidence, specialist: clean ? 'local' : 'llm' };
  }

  // No pattern matched at all — genuinely ambiguous, always escalate.
  return { intent: null, entityQuery: null, confidence: 0, specialist: 'llm' };
}
