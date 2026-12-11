// ─────────────────────────────────────────────────────────────────────────────
// brain/lessons.js — PHASE 26: learns from mistakes without being told.
//
// Call observeTurn(turn) once when each task ENDS (turn = {id, goal, status, summary, at, url, tools?, criticDowngrade?}). It watches for
// IMPLICIT failure signals relative to the previous turn:
//   rephrase    the same request again within 3 minutes
//   correction  "no / wrong / not that / again / galat …"
//   cancel      the user stopped the previous task, then asked something related (an unrelated cancel is NOT a signal)
//   critic      the critic downgraded this run
//   tool        the same tool failed the same way in two different missions
//   manual      noteManualFix(): the user did it by hand right after (a click Sammy missed, a different site opened)
// A signal opens a CANDIDATE. When a later related turn succeeds (or the user fixes it by hand), one small-model call compares the wrong
// attempt with what worked and writes a lesson {situation, wrong, right, site, confidence, evidence[taskIds]}. The model's answer is
// checked; with no model nothing is written (never a success-shaped guess).
// A lesson is used automatically only when confidence ≥ 0.7 AND it has 2+ pieces of evidence (distinct failed tasks) — max 3 per request.
// Anything else stays PENDING for the weekly review (Phase 31), where approveLesson()/deleteLesson() decide. Off by default; off = wiped.
// ─────────────────────────────────────────────────────────────────────────────

import crypto from 'crypto';
import { isOn, readJson, writeJson, clip } from './personal.js';
import { smallComplete, parseJson } from './llm.js';
import { redactSecrets, estimateTokens } from '../agent/v3/skills.js';

const LFILE = 'lessons.json', SFILE = 'lessons-state.json';
export const REPHRASE_MS = 3 * 60_000, FIX_WINDOW_MS = 10 * 60_000;
export const AUTO_CONFIDENCE = 0.7, AUTO_EVIDENCE = 2, MAX_PER_REQUEST = 3, MAX_LESSON_TOKENS = 160;

const STOP = new Set(['the', 'a', 'an', 'to', 'of', 'on', 'in', 'it', 'is', 'me', 'my', 'please', 'plz', 'bro', 'and', 'for', 'this', 'that', 'now', 'again', 'do', 'can', 'you', 'i', 'pls', 'one']);
const toks = (s) => (String(s || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter((w) => w.length > 1 && !STOP.has(w));
export function similarity(a, b) { const x = new Set(toks(a)), y = new Set(toks(b)); if (!x.size || !y.size) return 0; let n = 0; for (const w of x) if (y.has(w)) n++; return n / (x.size + y.size - n); }
const CORRECTION = /^\s*(no+|nope|nah|wrong|not that|that'?s not|that is not|galat|kaadu|kadu|nahi|nahin|i said|i meant|try again|again)\b|\b(not that|wrong one|that'?s wrong|wrong thing|galat hai|i said)\b/i;
export const isCorrection = (text) => CORRECTION.test(String(text || ''));
export const siteOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return null; } };

const loadL = () => { const j = readJson(LFILE, []); return Array.isArray(j) ? j : []; };
const saveL = (x) => writeJson(LFILE, x.slice(0, 200));
const loadS = () => { const j = readJson(SFILE, {}); return { recent: j.recent || [], open: j.open || [], toolFails: j.toolFails || {} }; };
const saveS = (s) => writeJson(SFILE, { recent: s.recent.slice(-12), open: s.open.slice(-8), toolFails: s.toolFails });

// ── signal detection (pure) ─────────────────────────────────────────────────
/** What does `turn` say about `prev`? → [{signal, ...}] — empty when there is nothing to learn. */
export function detectSignals(turn, prev) {
  const out = [];
  if (turn.criticDowngrade) out.push({ signal: 'critic', wrong: turn });
  if (!prev) return out;
  const dt = (turn.at || 0) - (prev.at || 0), sim = similarity(turn.goal, prev.goal);
  if (isCorrection(turn.goal) && dt <= FIX_WINDOW_MS) out.push({ signal: 'correction', wrong: prev });
  else if (dt <= REPHRASE_MS && sim >= 0.5) out.push({ signal: 'rephrase', wrong: prev });
  else if (prev.status === 'cancelled' && dt <= REPHRASE_MS && sim >= 0.25) out.push({ signal: 'cancel', wrong: prev });
  return out;
}

// ── writing a lesson ────────────────────────────────────────────────────────
const SYSTEM = `A computer assistant got something wrong, the user corrected it, and a later attempt worked. Write ONE reusable lesson. Reply STRICT JSON only:
{"lesson":{"situation":"<when this applies, generic, e.g. 'user says like on a reels page'>","wrong":"<what the assistant did wrong>","right":"<what to do instead, one clear sentence>","site":"<host like instagram.com>"|null,"confidence":0.0-1.0}} or {"lesson":null}
- Only a lesson that would help a FUTURE, similar request. If the two attempts are unrelated or you cannot tell what changed, reply {"lesson":null}.
- Generic wording: no names, no personal details, no passwords. Do not invent facts that are not in the attempts.`;

export function validateLesson(raw) {
  const l = raw?.lesson; if (!l || typeof l !== 'object') return null;
  const situation = clip(l.situation, 160), wrong = clip(l.wrong, 200), right = clip(l.right, 220);
  if (situation.length < 6 || wrong.length < 3 || right.length < 6) return null;
  if ([situation, wrong, right].some((x) => redactSecrets(x) !== x)) return null;
  let site = typeof l.site === 'string' ? l.site.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '') : null;
  if (site && !/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(site)) site = null;
  const confidence = Math.max(0, Math.min(0.85, Number(l.confidence) || 0));       // a model alone never reaches certainty; evidence raises it
  return confidence >= 0.4 ? { situation, wrong, right, site: site || null, confidence } : null;
}

/** Merge a new lesson into the store: same situation (+site) adds evidence and raises confidence; otherwise it is new (pending). */
export function mergeLesson(lesson, { wrongId, fixedBy, now = Date.now() }) {
  const all = loadL();
  const hit = all.find((x) => (x.site || null) === (lesson.site || null) && similarity(x.situation, lesson.situation) >= 0.5 && similarity(x.right, lesson.right) >= 0.3);
  if (hit) {
    if (!hit.evidence.includes(wrongId)) { hit.evidence.push(wrongId); hit.confidence = Math.min(0.95, Math.max(hit.confidence, lesson.confidence) + 0.1); }
    hit.fixedBy = [...new Set([...(hit.fixedBy || []), fixedBy].filter(Boolean))].slice(-6); hit.updatedAt = now; saveL(all); return { action: 'strengthened', lesson: hit };
  }
  const row = { id: crypto.randomUUID().slice(0, 8), ...lesson, evidence: [wrongId].filter(Boolean), fixedBy: [fixedBy].filter(Boolean), at: now, updatedAt: now, approved: false };
  all.unshift(row); saveL(all); return { action: 'created', lesson: row };
}

async function resolve(cand, right, { complete, now }) {
  const user = [`FIRST ATTEMPT (went wrong): asked "${clip(cand.wrong.goal, 200)}" → ${clip(cand.wrong.status, 20)}: ${clip(cand.wrong.summary, 260)}${cand.wrong.url ? ' [page ' + siteOf(cand.wrong.url) + ']' : ''}`,
    cand.userSaid ? `THE USER THEN SAID: "${clip(cand.userSaid, 200)}"` : '', right.manual ? `THE USER FIXED IT BY HAND: ${clip(right.manual, 240)}` : `LATER ATTEMPT (worked): asked "${clip(right.goal, 200)}" → ${clip(right.summary, 260)}`].filter(Boolean).join('\n');
  let reply = null; try { reply = await complete({ system: SYSTEM, user: redactSecrets(user) }); } catch { reply = null; }
  if (reply == null) return { ok: false, reason: 'no model reachable — lesson not written' };
  const lesson = validateLesson(parseJson(reply));
  if (!lesson) return { ok: true, lesson: null, reason: 'nothing reusable to learn' };
  if (!lesson.site) lesson.site = siteOf(cand.wrong.url);
  return { ok: true, ...mergeLesson(lesson, { wrongId: cand.wrong.id, fixedBy: right.id || 'manual', now }) };
}

/** taskLog uses done | failed | needs_you | cancelled | interrupted; mission reports use succeeded:true/false. All map to success | failed | cancelled. */
export function normaliseStatus(turn) {
  const s = String(turn?.status ?? '').toLowerCase();
  if (turn?.succeeded === true || /^(done|success|succeeded|ok|completed)$/.test(s)) return 'success';
  if (/^(cancel+ed|stopped|interrupted)$/.test(s)) return 'cancelled';
  return s ? 'failed' : (turn?.succeeded === false ? 'failed' : 'unknown');
}

/**
 * Call at the end of every task. Cheap: no model call unless a signal AND a successful fix are both present.
 * @returns {Promise<{signals:string[], written:object[], opened:number}>}
 */
export async function observeTurn(turn, { complete = (p) => smallComplete({ ...p, tag: 'lesson', maxTokens: 450 }), now = Date.now() } = {}) {
  const res = { signals: [], written: [], opened: 0 };
  if (!isOn('lessons') || !turn?.goal) return res;
  const st = loadS(); const prev = st.recent[st.recent.length - 1] || null;
  const t = { id: turn.id, goal: clip(turn.goal, 300), status: normaliseStatus(turn), summary: clip(turn.summary, 300), at: turn.at || now, url: turn.url || '', criticDowngrade: !!turn.criticDowngrade };

  // tool failing the same way in two DIFFERENT missions
  for (const tl of turn.tools || []) {
    if (tl.ok !== false) continue;
    const key = `${tl.id}|${clip(tl.error, 40).toLowerCase().replace(/\d+/g, '#')}|${siteOf(t.url) || ''}`;
    const seen = st.toolFails[key] || []; if (!seen.includes(t.id)) seen.push(t.id); st.toolFails[key] = seen.slice(-5);
    if (seen.length === 2) {
      res.signals.push('tool');
      const site = siteOf(t.url);
      res.written.push(mergeLesson({ situation: `${tl.id} on ${site || 'a page'}`, wrong: `${tl.id} failed: ${clip(tl.error, 80)}`, right: '', site, confidence: 0.5 }, { wrongId: seen[0], fixedBy: null, now }));   // no "right" yet → pending only
    }
  }
  for (const s of detectSignals(t, prev)) {
    res.signals.push(s.signal);
    if (!st.open.some((o) => o.wrong.id === s.wrong.id)) { st.open.push({ id: crypto.randomUUID().slice(0, 6), signal: s.signal, wrong: { id: s.wrong.id, goal: s.wrong.goal, status: s.wrong.status, summary: s.wrong.summary, url: s.wrong.url }, userSaid: s.signal === 'correction' ? t.goal : '', at: now }); res.opened++; }
  }
  st.open = st.open.filter((o) => now - o.at <= FIX_WINDOW_MS);
  if (t.status === 'success') {
    const keep = [];
    for (const o of st.open) {
      const related = o.wrong.id !== t.id && (similarity(o.wrong.goal, t.goal) >= 0.2 || (siteOf(o.wrong.url) && siteOf(o.wrong.url) === siteOf(t.url)) || o.signal === 'correction');
      if (!related) { keep.push(o); continue; }
      const r = await resolve(o, t, { complete, now });
      if (r.ok && r.action) res.written.push(r);
      else { res.notWritten = [...(res.notWritten || []), r.reason || 'nothing reusable to learn']; if (!r.ok) keep.push(o); }       // no model → stays open and is retried on the next success
    }
    st.open = keep;
  }
  st.recent.push(t); saveS(st);
  return res;
}

/** The user did it by hand right after Sammy got it wrong (a click Sammy missed, a different site opened). */
export async function noteManualFix({ what, url = '', at = Date.now() } = {}, { complete = (p) => smallComplete({ ...p, tag: 'lesson', maxTokens: 450 }), now = Date.now() } = {}) {
  if (!isOn('lessons')) return { ok: false, reason: 'lessons are off' };
  const st = loadS(); const o = [...st.open].reverse().find((c) => now - c.at <= FIX_WINDOW_MS) || (() => { const p = st.recent[st.recent.length - 1]; return p && now - p.at <= FIX_WINDOW_MS && p.status !== 'success' ? { id: 'm', signal: 'manual', wrong: p, userSaid: '', at: p.at } : null; })();
  if (!o) return { ok: true, written: [], reason: 'no recent failed task to attach this to' };
  const r = await resolve(o, { manual: `${what}${url ? ' on ' + siteOf(url) : ''}`, id: null }, { complete, now });
  if (r.ok) { st.open = st.open.filter((c) => c.id !== o.id); saveS(st); }
  return r;
}

// ── using lessons ───────────────────────────────────────────────────────────
export const isActive = (l) => l.right && (l.approved || (l.confidence >= AUTO_CONFIDENCE && l.evidence.length >= AUTO_EVIDENCE));
/** ≤3 active lessons that match this request (by words, or by site). Empty when the source is off. */
export function lessonsFor({ goal = '', url = '', max = MAX_PER_REQUEST } = {}) {
  if (!isOn('lessons')) return [];
  const site = siteOf(url), g = String(goal);
  return loadL().filter(isActive).map((l) => {
    const rel = Math.max(similarity(g, l.situation), similarity(g, l.wrong) * 0.9, similarity(g, `${l.situation} ${l.wrong}`) * 1.4);
    return { l, score: rel + (site && l.site === site ? 0.25 : 0) - (l.site && site && l.site !== site ? 1 : 0) };
  }).filter((x) => x.score >= 0.2).sort((a, b) => b.score - a.score).slice(0, Math.min(max, MAX_PER_REQUEST)).map((x) => x.l);
}
export function lessonsPrompt(lessons) {
  if (!lessons?.length) return '';
  let out = 'LESSONS FROM PAST MISTAKES (apply when they match):';
  for (const l of lessons) { const line = `\n- When ${l.situation}${l.site ? ' (' + l.site + ')' : ''}: not "${clip(l.wrong, 80)}" — ${clip(l.right, 120)}`; if (estimateTokens(out + line) > MAX_LESSON_TOKENS) break; out += line; }
  return out;
}
export const lessonsEvent = (lessons) => ({ lessons: (lessons || []).map((l) => l.id), count: (lessons || []).length });

// ── review / delete (Phase 31 weekly review + the "what Sammy knows" page) ──
export const listLessons = ({ status } = {}) => (isOn('lessons') ? loadL().map((l) => ({ ...l, status: isActive(l) ? 'active' : 'pending' })).filter((l) => !status || l.status === status) : []);
export function approveLesson(id) { const a = loadL(); const l = a.find((x) => x.id === id); if (!l) return { ok: false, error: 'no such lesson' }; if (!l.right) return { ok: false, error: 'this lesson has no fix yet' }; l.approved = true; saveL(a); return { ok: true, lesson: l }; }
export function deleteLesson(id) { const a = loadL(); const k = a.filter((x) => x.id !== id); if (k.length === a.length) return { ok: false, error: 'no such lesson' }; saveL(k); return { ok: true, deleted: id }; }
