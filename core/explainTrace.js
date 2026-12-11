// ─────────────────────────────────────────────────────────────────────────────
// core/explainTrace.js — "why did you say that?" gets a REAL answer (Phase 3).
//
// Founder overnight audit (2026-07-17) named this the highest-impact Phase 3
// gap: there was no code path for explaining a reply — the LLM would have to
// RECONSTRUCT an explanation from conversation history, which is closer to
// guessing than an honest audit trail. This module records, per turn, what
// actually shaped the decision (which real context blocks were loaded and
// non-empty, what the understood goal was, whether the fast path or the LLM
// decided) so "why did you say that" can be answered from the record, not
// re-imagined. Per-storageKey via uiStore — same isolation as everything else.
// ─────────────────────────────────────────────────────────────────────────────
import { getUserStore, setUserStore } from '../memory/uiStore.js';

const STORE_KEY = 'explain-trace';
const MAX_TRACES = 5;

// Deterministic detector for "explain yourself" asks — past-tense, about a
// thing Sammy already did/said. Deliberately does NOT match capability
// questions ("why can't you send screenshots") or complaints about behavior
// in progress ("why are you opening google") — those stay with the brain,
// which handles them well from conversation history. This path is for
// "what was that based on?", where only a real trace is an honest answer.
export const WHY_ASK_RE = /^\s*(?:bro |hey |sammy |ok |okay )*(?:why(?:'d|\s+did|\s+do)\s+(?:you|u)\s+(?:say|do|open|reply|answer|think|pick|choose|decide|suggest)|what\s+(?:were|was)\s+(?:you|u)\s+bas(?:e|ing)|what\s+made\s+(?:you|u)\s+(?:say|think|decide)|how\s+did\s+(?:you|u)\s+(?:know|decide|figure))\b/i;

export function isWhyAsk(message) {
  return WHY_ASK_RE.test(String(message || ''));
}

// Record what THIS turn's decision was actually built from. `context` fields
// are the same strings server.js already assembles — we only store presence +
// a short summary, never the full prompt (traces are small and readable).
export async function recordTurnTrace(storageKey, { message, goal, mode, source, context = {} }) {
  if (!storageKey) return;
  const trace = {
    ts: new Date().toISOString(),
    message: String(message || '').slice(0, 200),
    goal: String(goal || '').slice(0, 200),
    mode: mode || 'respond',
    source: source || 'unknown',
    used: {
      learnedPreferences: !!context.hints,
      preferenceHints: String(context.hints || '').slice(0, 200),
      worldState: !!context.worldState,
      worldStateLine: String(context.worldState || '').slice(0, 200),
      recentEntities: !!context.recentEntities,
      recentEntitiesLine: String(context.recentEntities || '').slice(0, 200),
      connectors: !!context.connectorCapabilities,
      conversationTurns: Number(context.historyLength) || 0,
    },
  };
  const prev = (await getUserStore(storageKey, STORE_KEY).catch(() => null)) || [];
  const next = [trace, ...(Array.isArray(prev) ? prev : [])].slice(0, MAX_TRACES);
  await setUserStore(storageKey, STORE_KEY, next).catch(() => {});
}

export async function lastTraces(storageKey, n = 2) {
  const v = (await getUserStore(storageKey, STORE_KEY).catch(() => null)) || [];
  return Array.isArray(v) ? v.slice(0, n) : [];
}

// Compose the honest answer. The user asking "why did you say that" means the
// PREVIOUS turn — traces[0] is usually this very question's own (not yet
// recorded) or the previous turn depending on call order; server.js calls this
// BEFORE recording the current turn, so traces[0] IS the turn being asked about.
export function formatWhyReply(traces) {
  if (!traces?.length) {
    return "Honest answer: I don't have a recorded decision trace yet this session — traces only started being kept from your last message onward. Ask me again after my next reply and I can show you exactly what it was based on.";
  }
  const t = traces[0];
  const parts = [];
  parts.push(`Here's exactly what my last reply was based on — from the actual record, not a reconstruction:`);
  parts.push(`• Your message: "${t.message}"`);
  parts.push(`• What I understood you wanted: ${t.goal || '(conversation, no action)'}`);
  parts.push(`• How I decided: ${t.source === 'fast' ? 'instant pattern understanding (no AI call needed — the request was unambiguous)' : t.source === 'llm' ? 'full reasoning (the AI weighed your recent conversation and context)' : t.source}`);
  const used = [];
  if (t.used?.learnedPreferences) used.push(`your learned preferences (${t.used.preferenceHints})`);
  if (t.used?.worldState) used.push(`live device/world state (${t.used.worldStateLine})`);
  if (t.used?.recentEntities) used.push(`your recent files/apps (${t.used.recentEntitiesLine})`);
  if (t.used?.connectors) used.push('your connected services');
  if (t.used?.conversationTurns) used.push(`the last ${t.used.conversationTurns} conversation turns`);
  parts.push(used.length ? `• Real context that was loaded: ${used.join('; ')}` : `• No personal context was loaded for that turn — it was answered on the message alone.`);
  return parts.join('\n');
}
