// agent/v3/hud.js: what the voice HUD shows (public/hud.html, drawn by electron/glow.mjs, read via GET /api/v3/hud).
// One voice turn at a time (voice/wakeDaemon.js runs commands one by one), so this is a single small state, never a queue.
// Phases: idle -> listening (wake phrase heard) -> thinking (command transcribed) -> result (card + reply) -> idle.
// Nothing here can block or fail a command: every function is a plain assignment.
import { ensureGlowOverlay } from './glow.js';

let s = { seq: 0, turn: 0, phase: 'idle', heard: '', reply: '', card: null, ok: true, ms: null, long: false };
let at = Date.now();
let idleTimer = null;

function set(patch) {
  clearTimeout(idleTimer); idleTimer = null;
  s = { ...s, ...patch, seq: s.seq + 1 };
  at = Date.now();
}

// A phase nobody closed (an engine that died mid-turn) must not stay on screen.
const STALE_MS = { listening: 25_000, thinking: 6 * 60_000, result: 30_000 };

export function hudState() {
  if (s.phase !== 'idle' && Date.now() - at > (STALE_MS[s.phase] || 30_000)) set({ phase: 'idle' });
  if (s.phase === 'thinking' && !s.long && Date.now() - at > 8000) s = { ...s, long: true, seq: s.seq + 1 };
  return s;
}

/** The wake phrase was heard; the command is being recorded. */
export function hudListening() { ensureGlowOverlay(); set({ turn: s.turn + 1, phase: 'listening', heard: '', reply: '', card: null, ok: true, ms: null, long: false }); }

/** The command as transcribed; Sammy is deciding and doing. */
export function hudHeard(text) { set({ phase: 'thinking', heard: String(text || '').slice(0, 200), long: false }); }

/** The answer: the spoken reply, the card that lays it out, and how long it took from the end of speech. */
export function hudResult({ reply = '', card = null, ok = true, ms = null } = {}) {
  set({ phase: 'result', reply: String(reply || '').slice(0, 400), card: card || null, ok: Boolean(ok), ms: ms == null ? null : Math.round(ms) });
}

/** Fresh data for the card already on screen (a song's position). Leaves the turn and its closing timer alone. */
export function hudUpdate(card) {
  if (s.phase !== 'result' || !card) return;
  if (JSON.stringify(card) === JSON.stringify(s.card)) return;
  s = { ...s, card, seq: s.seq + 1 };
}

/** How long a finished card stays up after Sammy stops speaking: numbers and lists need reading time, a "done" does not. */
export function holdFor(card) {
  const t = card?.type;
  // An answer stays up long enough to READ all of it (about 16 characters a second, plus the HUD's scroll), not a fixed 7 s.
  if (t === 'answer') return Math.min(45000, Math.max(7000, 3000 + String(card.text || '').length * 62));
  return t === 'weather' || t === 'quote' || t === 'list' ? 9000 : t === 'ask' || t === 'steps' ? 7000 : t === 'media' ? 12000 : 3500;
}

/** Close the turn after `ms` (or now). A new wake before then takes over the HUD. */
export function hudDone(ms = 0) {
  const { turn, phase } = s;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (s.turn === turn && s.phase === phase) set({ phase: 'idle' }); }, Math.max(0, ms));
  idleTimer.unref?.();
}
