// ─────────────────────────────────────────────────────────────────────────────
// brain/curator.js — PHASE 27: decides what to remember about the user, and what to forget.
//
// Flow per user message (only when the `memory` source is ON):
//   1. cheapCandidate(): a regex gate. No cue words → no model call at all (most messages are "play this song").
//   2. ONE small-model call extracts facts; its answer is CHECKED in validateFacts(): the source sentence must really be in the user's
//      message, sensitive items are blocked, and score = stable × useful (× said by the user × not sensitive) must pass the threshold.
//   3. upsert(): duplicates merge; a changed fact replaces the old one ("moved to Bangalore" replaces "lives in Mangaluru").
//   4. sweep(): facts unused for 90 days fade; time-bound facts (exam, deadline) vanish after their date.
// Never stored, even if the user asks: passwords, OTPs, card / Aadhaar / PAN numbers, keys. Health details only after an explicit
// "remember this". Other people's private details are skipped (a person is kept only as name + relationship).
// Everything is listable with its source sentence and date, and deletable (listFacts / deleteFact / clearFacts) — that is the data behind
// the "What Sammy knows about you" page. Stored in the brain folder as facts.json. memory/memoryManager.js is NOT reused: its API is
// per-user cloud-style preference/people records without source sentences or expiry, which this phase requires.
// ─────────────────────────────────────────────────────────────────────────────

import crypto from 'crypto';
import { isOn, readJson, writeJson, clip, DAY } from './personal.js';
import { smallComplete, parseJson } from './llm.js';
import { redactSecrets } from '../agent/v3/skills.js';

const FILE = 'facts.json';
export const FADE_DAYS = 90;
export const THRESHOLD = 0.45;
export const MAX_FACTS = 300;
export const KINDS = ['name', 'college', 'course', 'city', 'occupation', 'language', 'favourite', 'routine', 'person', 'project', 'preference', 'commitment', 'other'];
const SINGLE = new Set(['name', 'college', 'course', 'city', 'occupation']);          // one value at a time: a new one replaces the old
const DEFAULT_TTL = { commitment: 30 * DAY };

// ── 1. cheap gate ───────────────────────────────────────────────────────────
const CUE = [
  /\b(i am|i'm|im)\s+(a|an|from|in|studying|doing|working|learning)\b/i, /\b(my name is|call me|naa peru|mera naam|nenu)\b/i,
  /\b(i (?:live|stay|study|work|moved|shifted|speak|know|learn|code|play|use|usually|always|never|prefer|like|love|hate|watch|listen))\b/i,
  /\bmy\s+(college|university|school|course|branch|major|city|town|hometown|job|company|project|startup|exam|interview|birthday|fav\w*|brother|sister|mom|dad|mother|father|friend|roommate|girlfriend|boyfriend|professor)\b/i,
  /\b(exam|test|interview|deadline|submission|due)\b.{0,40}\b(on|by|at|tomorrow|next|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,2}(st|nd|rd|th)?)\b/i,
  /\b(remember (this|that)|don'?t forget|note that|save this)\b/i, /\bevery\s+(day|night|morning|evening|weekend|sunday|monday)\b/i,
];
export const EXPLICIT = /\b(remember (this|that)|save this|note that|yaad rakh|gurthu pettuko)\b/i;
export const cheapCandidate = (text) => { const t = String(text || ''); return t.length >= 8 && t.length <= 1200 && CUE.some((re) => re.test(t)); };

// ── sensitivity ─────────────────────────────────────────────────────────────
const SECRETISH = /\b(otp|one[- ]time|password|passcode|pin\b|cvv|cvc|secret|api[- ]?key|token|passphrase|seed phrase|recovery phrase)\b/i;
const ID_NUMBERS = /\b\d{4}[ -]?\d{4}[ -]?\d{4}\b|\b(?:\d[ -]?){13,19}\b|\b[A-Z]{5}\d{4}[A-Z]\b|\b[A-Z]{4}0[A-Z0-9]{6}\b/;      // aadhaar-like, card-like, PAN, IFSC
const HEALTH = /\b(diagnos\w*|disease|illness|cancer|diabet\w*|asthma|depress\w*|anxiety|therapy|therapist|medicine|medication|tablet|pregnan\w*|surgery|hiv|std|period|allerg\w*|disorder|mental health|blood (?:pressure|sugar|group))\b/i;
/** 'secret' (never stored), 'health' (only with "remember this"), or null. */
export function sensitivityOf(text) {
  const t = String(text || '');
  if (SECRETISH.test(t) || ID_NUMBERS.test(t) || redactSecrets(t) !== t) return 'secret';
  if (HEALTH.test(t)) return 'health';
  return null;
}

// ── 2. extraction (model) and its check ─────────────────────────────────────
const SYSTEM = `You pick out lasting facts about the USER from one message they sent to their computer assistant. Reply with STRICT JSON only:
{"facts":[{"kind":"name|college|course|city|occupation|language|favourite|routine|person|project|preference|commitment|other","value":"<short fact, e.g. 'Mangaluru'>","sentence":"<the exact words from the message that say it>","stable":0.0-1.0,"useful":0.0-1.0,"about":"user|other","expires":"YYYY-MM-DD or null"}]}
- Keep only things that stay true for weeks and help later: name, college, city, languages, favourite artists/shows, routines, people they mention (name + relationship only), projects, preferences, commitments with a date (exam, deadline).
- stable: how long it stays true (a one-off request = 0). useful: would knowing it help later requests.
- Skip chatter, one-off requests ("play this song"), moods, and other people's private details (about:"other").
- Never include passwords, codes, card/ID numbers. Never invent: the sentence must be copied from the message. Most messages hold nothing: {"facts":[]}`;

const words = (s) => String(s || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
const norm = (s) => words(s).join(' ');
const FILLER = new Set(['i', 'im', 'am', 'in', 'at', 'on', 'my', 'is', 'a', 'an', 'the', 'to', 'of', 'and', 'it', 'me', 'we', 'so', 'now', 'also']);
// The model's quoted sentence must really be in the message: its CONTENT words (not "I / in / my") must be there, so "I live in Paris" is
// refused when the user said "I live in Mangaluru".
const inMessage = (sentence, text) => {
  const w = words(sentence).filter((x) => !FILLER.has(x)); if (!w.length) return false;
  const have = new Set(words(text)); return w.filter((x) => have.has(x)).length / w.length >= 0.75;
};

/** Pure: validate and score the model's facts against the real message. Returns { keep:[], skip:[{why, value}] }. */
export function validateFacts(raw, userText, { now = Date.now() } = {}) {
  const keep = [], skip = [];
  const explicit = EXPLICIT.test(userText);
  for (const f of (Array.isArray(raw?.facts) ? raw.facts : [])) {
    const value = clip(f?.value, 120), sentence = clip(f?.sentence, 240), kind = KINDS.includes(f?.kind) ? f.kind : 'other';
    if (!value || !sentence) { skip.push({ why: 'empty', value }); continue; }
    if (!inMessage(sentence, userText)) { skip.push({ why: 'not in your message', value }); continue; }
    const sens = sensitivityOf(`${value} ${sentence}`);
    if (sens === 'secret') { skip.push({ why: 'sensitive (never stored)', value: '[hidden]' }); continue; }
    if (sens === 'health' && !explicit) { skip.push({ why: 'health detail (only stored if you say "remember this")', value: '[hidden]' }); continue; }
    if (f?.about === 'other' && kind !== 'person') { skip.push({ why: "someone else's detail", value }); continue; }
    const stable = Math.max(0, Math.min(1, Number(f?.stable) || 0)), useful = Math.max(0, Math.min(1, Number(f?.useful) || 0));
    const score = Math.round(stable * useful * 100) / 100;
    if (score < THRESHOLD && !explicit) { skip.push({ why: `low value (score ${score})`, value }); continue; }
    let expires = null;
    if (f?.expires) { const t = Date.parse(f.expires); if (!Number.isNaN(t)) expires = t + DAY; }          // gone the day after its date
    if (!expires && DEFAULT_TTL[kind]) expires = now + DEFAULT_TTL[kind];
    if (expires && expires < now) { skip.push({ why: 'already past', value }); continue; }
    keep.push({ kind, value, source: sentence, score, expires });
  }
  return { keep: keep.slice(0, 5), skip };
}

// ── 3. store: merge / update / fade ─────────────────────────────────────────
const load = () => { const j = readJson(FILE, []); return Array.isArray(j) ? j : []; };
const save = (rows) => writeJson(FILE, rows.slice(0, MAX_FACTS));
const slotOf = (kind, value) => (SINGLE.has(kind) ? kind : `${kind}:${norm(value).slice(0, 60)}`);

export function upsert(facts, { now = Date.now() } = {}) {
  const rows = load(); const out = [];
  for (const f of facts) {
    const slot = slotOf(f.kind, f.value);
    const i = rows.findIndex((r) => r.slot === slot);
    if (i >= 0) {
      const r = rows[i];
      if (norm(r.value) === norm(f.value)) { r.count = (r.count || 1) + 1; r.updatedAt = now; r.expires = f.expires ?? r.expires; out.push({ action: 'merged', fact: r }); }
      else { r.prev = [...(r.prev || []), { value: r.value, until: now }].slice(-3); r.value = f.value; r.source = f.source; r.updatedAt = now; r.expires = f.expires ?? null; r.count = 1; out.push({ action: 'updated', fact: r }); }
    } else {
      const r = { id: crypto.randomUUID().slice(0, 8), slot, kind: f.kind, value: f.value, source: f.source, at: now, updatedAt: now, lastUsed: null, count: 1, expires: f.expires ?? null };
      rows.unshift(r); out.push({ action: 'added', fact: r });
    }
  }
  save(rows); return out;
}
/** Fade facts unused for 90 days and drop time-bound ones after their date. Returns what was dropped (never silently). */
export function sweep({ now = Date.now() } = {}) {
  const rows = load(); const gone = [];
  const keep = rows.filter((r) => {
    if (r.expires && r.expires < now) { gone.push({ id: r.id, value: r.value, why: 'date passed' }); return false; }
    if (now - Math.max(r.lastUsed || 0, r.updatedAt || r.at || 0) > FADE_DAYS * DAY) { gone.push({ id: r.id, value: r.value, why: `unused for ${FADE_DAYS} days` }); return false; }
    return true;
  });
  if (gone.length) save(keep); return gone;
}
export function touchFacts(ids, now = Date.now()) { const rows = load(); let n = 0; for (const r of rows) if (ids.includes(r.id)) { r.lastUsed = now; n++; } if (n) save(rows); return n; }
export const listFacts = ({ now = Date.now() } = {}) => (isOn('memory') ? load().filter((r) => !(r.expires && r.expires < now)) : []);
export function deleteFact(id) { const rows = load(); const k = rows.filter((r) => r.id !== id); if (k.length === rows.length) return { ok: false, error: 'no such fact' }; save(k); return { ok: true, deleted: id }; }
export function deleteFactByText(text) {
  const q = norm(text); if (!q) return { ok: false, error: 'say which fact' };
  const rows = load(); const hit = rows.filter((r) => norm(`${r.value} ${r.kind}`).includes(q) || q.includes(norm(r.value)));
  if (!hit.length) return { ok: false, error: `I don't have anything stored matching "${text}".` };
  save(rows.filter((r) => !hit.includes(r))); return { ok: true, deleted: hit.map((r) => ({ id: r.id, value: r.value })) };
}
export function clearFacts() { const n = load().length; save([]); return { ok: true, removed: n }; }

// ── the whole turn ──────────────────────────────────────────────────────────
/**
 * After a user message: maybe learn something. Cheap and silent when nothing is worth keeping.
 * @returns {Promise<{ok, stored:[], skipped:[], modelCalled:boolean, reason?:string}>}
 */
export async function curateTurn(userText, { complete = (p) => smallComplete({ ...p, tag: 'memory-curate' }), now = Date.now() } = {}) {
  if (!isOn('memory')) return { ok: true, stored: [], skipped: [], modelCalled: false, reason: 'memory is off' };
  const text = String(userText || '');
  sweep({ now });
  if (!cheapCandidate(text)) return { ok: true, stored: [], skipped: [], modelCalled: false, reason: 'nothing worth remembering' };
  if (sensitivityOf(text) === 'secret' && !/\b(my name|i live|i study)\b/i.test(text)) return { ok: true, stored: [], skipped: [{ why: 'sensitive (never stored)' }], modelCalled: false };
  let reply = null;
  try { reply = await complete({ system: SYSTEM, user: `MESSAGE: "${redactSecrets(text).slice(0, 700)}"` }); } catch { reply = null; }
  if (reply == null) return { ok: false, stored: [], skipped: [], modelCalled: true, reason: 'no model reachable — nothing was judged' };
  const { keep, skip } = validateFacts(parseJson(reply), text, { now });
  const done = keep.length ? upsert(keep, { now }) : [];
  return { ok: true, stored: done.map((d) => ({ action: d.action, id: d.fact.id, kind: d.fact.kind, value: d.fact.value })), skipped: skip, modelCalled: true };
}
