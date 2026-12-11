// ─────────────────────────────────────────────────────────────────────────────
// core/retrievalRouter.js — DECIDES WHETHER TO RETRIEVE (architecture §32).
//
// THE QUESTION THIS ANSWERS, before any other RAG question: does this turn
// actually need retrieval at all?
//
// Getting that wrong is expensive in three separate ways, and every one of them
// is a real product problem rather than a theoretical one:
//   • COST — retrieval on every turn multiplies embedding and rerank calls for
//     the large majority of messages that are conversation, acknowledgement, or
//     a direct device command ("open chrome" needs no documents).
//   • QUALITY — irrelevant retrieved text crowds the prompt and measurably
//     degrades reasoning. This codebase has already been bitten by exactly that
//     (the connector-capabilities primer degraded an unrelated planning case
//     5/5 → 3/5 purely by sitting in the prompt when it was not needed).
//   • SECURITY — every retrieved document is untrusted content and a fresh
//     injection surface. Retrieving when there is no need is taking on risk for
//     no benefit.
//
// So this module is deliberately CONSERVATIVE and deterministic: it retrieves
// when there is a concrete reason to, and otherwise does not. It is not an LLM
// call — spending a model call to decide whether to spend model calls is the
// wrong trade at this layer, and a non-deterministic gate would make cost
// unpredictable.
//
// ── SCOPE SELECTION ─────────────────────────────────────────────────────────
// core/ragContract.js enforces three strict knowledge boundaries. This module
// only ever decides WHICH to ask for; the contract enforces that a USER-scoped
// request carries a real identity, and never mixes one user's knowledge into
// another's context.
//   GLOBAL — shared, licensable knowledge
//   USER   — this account's own private documents and memories
//   LIVE   — current information from the web
// ─────────────────────────────────────────────────────────────────────────────
import { RAG_SCOPES } from './ragContract.js';

/**
 * @typedef {Object} RetrievalDecision
 * @property {boolean}  retrieve
 * @property {string[]} scopes   which RAG_SCOPES to query, in priority order
 * @property {string}   reason   machine-readable, for traces and audits
 * @property {string}   [query]  the reformulated retrieval query
 * @property {number}   topK
 */

const no = (reason) => ({ retrieve: false, scopes: [], reason, topK: 0 });
const yes = (scopes, reason, query, topK = 8) => ({ retrieve: true, scopes, reason, query, topK });

// Shapes that NEVER need retrieval. Each is here because it is both very common
// and definitively answerable without documents.
const NEVER_RETRIEVE = [
  // Pure conversation and social turns.
  //
  // ANCHORED TO END OF MESSAGE, and that anchor is load-bearing. Written first
  // as a prefix match, it classified "hey sammy can you research the latest on
  // rust async runtimes" as a GREETING — because the message merely STARTS with
  // "hey" — and silently killed retrieval for one of the most common phrasings
  // there is. A greeting is a whole turn, not a lead-in. Same shape as
  // core/reason.js's own GREETING_RE, which anchors for exactly this reason.
  { re: /^(hi+|hey+|hello+|yo+|sup|good\s*(morning|afternoon|evening|night)|gm|gn|namaste|hola)\b[\s!.,]*(there|bro|sammy|man|buddy)?[\s!.,]*$/i, reason: 'greeting' },
  { re: /^(ok(ay)?|k+|cool|nice|great|good|perfect|awesome|thanks?|thank you|ty|got it|understood|sounds good|yes|no|yep|nope|sure)\b[\s!.,]*$/i, reason: 'acknowledgement' },
  // Device commands — the answer is an action, not a document.
  { re: /^(open|launch|start|close|quit|play|pause|stop|resume|next|previous|skip|mute|unmute|lock|sleep|shutdown|restart|switch|minimize|maximize|scroll|click|type|press)\b/i, reason: 'device_command' },
  { re: /\b(set|turn|raise|lower|increase|decrease)\b.*\b(volume|brightness|alarm|timer|reminder)\b/i, reason: 'device_command' },
  // Questions about Sammy itself, or about the user's own stored profile —
  // answered from memory and the capability registry, never from RAG.
  { re: /\b(what can you do|who are you|what are you|your name|can you (help|do)|how do you work)\b/i, reason: 'self_description' },
  { re: /\b(what('?s| is) my name|where do i live|what city am i in|who is my|remind me who)\b/i, reason: 'personal_memory' },
  // Live-data questions already served by dedicated, cheaper adapters.
  { re: /\b(weather|temperature|forecast|rain)\b/i, reason: 'live_data_adapter' },
  { re: /\b(crypto|bitcoin|ethereum|stock price|share price|exchange rate)\b/i, reason: 'live_data_adapter' },
  { re: /\b(score|match|cricket|football|fixture)\b/i, reason: 'live_data_adapter' },
];

// Shapes that DO warrant retrieval, with the scope each implies.
const RETRIEVE_WHEN = [
  // Explicit research intent → current information from the web.
  { re: /\b(research|deep dive|look up|find out about|latest on|news about|what'?s new (in|with))\b/i,
    scopes: [RAG_SCOPES.LIVE, RAG_SCOPES.GLOBAL], reason: 'explicit_research' },
  // The user's own documents.
  { re: /\b(my|our)\b.*\b(document|doc|file|pdf|notes?|report|paper|assignment|spec|contract|invoice)\b/i,
    scopes: [RAG_SCOPES.USER], reason: 'user_documents' },
  { re: /\b(according to|based on|from|in)\b.*\b(the (doc|document|pdf|report|paper|notes?|spec))\b/i,
    scopes: [RAG_SCOPES.USER], reason: 'user_documents' },
  // "What did we decide / discuss" — episodic, private.
  { re: /\b(what did (we|i)|we (discussed|decided|agreed)|earlier (we|i) (said|talked))\b/i,
    scopes: [RAG_SCOPES.USER], reason: 'prior_context' },
  // Substantive knowledge questions — the classic RAG case.
  { re: /\b(how does|how do|why does|why do|what is|what are|explain|compare|difference between)\b/i,
    scopes: [RAG_SCOPES.GLOBAL, RAG_SCOPES.LIVE], reason: 'knowledge_question' },
];

/**
 * Decide whether this turn needs retrieval.
 *
 * @param {string} message
 * @param {object} [ctx]
 * @param {boolean} [ctx.hasAccount]      a USER scope needs a real identity
 * @param {boolean} [ctx.backendAvailable] short-circuit when RAG is not wired
 * @param {boolean} [ctx.forceRetrieve]   caller knows retrieval is wanted
 * @returns {RetrievalDecision}
 */
export function decideRetrieval(message, ctx = {}) {
  const text = String(message || '').trim();
  if (!text) return no('empty_message');

  // No backend means no retrieval — and saying so explicitly is better than
  // building a query nothing will answer.
  if (ctx.backendAvailable === false) return no('rag_backend_not_configured');

  if (ctx.forceRetrieve) {
    return yes(scopesFor([RAG_SCOPES.USER, RAG_SCOPES.GLOBAL, RAG_SCOPES.LIVE], ctx), 'caller_forced', text);
  }

  // Specific reasons are resolved BEFORE the length heuristic, so a short
  // message reports WHY it needs nothing ("greeting", "device_command") rather
  // than the far less useful "too_short". The outcome is identical either way;
  // the difference is whether a trace can explain the decision, which §26
  // requires and which the length-first ordering silently destroyed.
  for (const { re, reason } of NEVER_RETRIEVE) {
    if (re.test(text)) return no(reason);
  }

  // Remaining very short messages are chatter or an unrecognised command —
  // never a research question worth embedding.
  if (text.length < 12) return no('too_short');

  for (const { re, scopes, reason } of RETRIEVE_WHEN) {
    if (!re.test(text)) continue;
    const allowed = scopesFor(scopes, ctx);
    // A USER-only match with no account cannot be served. Say so rather than
    // silently widening to GLOBAL, which would answer a question about the
    // user's own documents with someone else's knowledge.
    if (!allowed.length) return no('scope_unavailable:' + reason);
    return yes(allowed, reason, buildQuery(text));
  }

  return no('no_retrieval_signal');
}

// USER scope requires a real identity — core/ragContract.js enforces this too,
// but filtering here means the decision itself never even asks for a scope it
// cannot legitimately use.
function scopesFor(scopes, ctx) {
  return scopes.filter((s) => (s === RAG_SCOPES.USER ? ctx.hasAccount === true : true));
}

// Strip conversational framing so the retrieval query is about the SUBJECT
// rather than about how the question was asked. Deliberately light-touch:
// aggressive rewriting loses the specifics that make retrieval work.
function buildQuery(text) {
  return text
    .replace(/^(hey |hi |sammy |bro |please |can you |could you |could u |plz |pls )+/gi, '')
    .replace(/\b(for me|please|thanks|thank you)\b/gi, '')
    .replace(/[?!]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
}

/** Exposed for traces and the honest capability matrix. */
export function retrievalPolicy() {
  return {
    neverRetrieve: NEVER_RETRIEVE.map((r) => r.reason),
    retrieveWhen: RETRIEVE_WHEN.map((r) => ({ reason: r.reason, scopes: r.scopes })),
    note: 'Deterministic by design — a non-deterministic gate would make retrieval cost unpredictable.',
  };
}
