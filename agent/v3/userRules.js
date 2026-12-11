// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/userRules.js — TELL SAMMY ONCE (Blueprint Phase 13).
//
// The user's real task log shows the same lesson taught again and again (a phrase of theirs that means one specific action). A rule is { when, means, site? }: what the user says (or means) and what Sammy should do. It is saved only
// after the user says YES, stored on this PC, matched to later requests by MEANING (not wording), and given to the planner where it
// overrides playbooks.
//
// Detection, cheapest first:
//   1. looksLikeTeaching(): cue words from skills/_teaching-cues.json (data, several languages). No cue → no model call at all.
//   2. extractRules(): ONE small-model call turns the message into { when, means, site }. The model's answer is CHECKED, not trusted.
//   3. proposeRule(): nothing is saved; the user is asked "remember that X means Y?" and answers with answerPending().
// Nothing that looks like a password, OTP, card number or key is ever sent to a model or stored.
//
// Wiring (head / Lane F — not done here):
//   - before the planner runs: const p = await proposeRule(key, userText, { url, lastTurn }); if (p) show p.question with Yes/No
//     (POST answerPending(key, p.id, yes)); per request: rulesPrompt(await rulesFor(key, { goal, url })) appended after skillsPrompt().
//   - Settings → Memory: listRules / deleteRule / clearRules. "forget that": the rules_forget tool (agent/v3/tools/laneC.js).
// ─────────────────────────────────────────────────────────────────────────────

import fs from 'fs';
import os from 'os';
import path from 'path';
import { tokenize, near, familiesOf, redactSecrets, estimateTokens, SKILLS_DIR } from './skills.js';

export const MAX_RULES = 100;
export const MAX_APPLIED = 5;
export const MAX_RULE_TOKENS = 300;
const PENDING_TTL_MS = 10 * 60_000;

const file = () => process.env.SAMMY_RULES_FILE || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Sammy', 'rules.json');

// ── Storage (per user, on this PC) ───────────────────────────────────────────
function readAll() { try { const j = JSON.parse(fs.readFileSync(file(), 'utf8')); return j && typeof j === 'object' && j.users ? j : { version: 1, users: {} }; } catch { return { version: 1, users: {} }; } }
function writeAll(db) {
  const f = file(); fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = f + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(db), { mode: 0o600 }); fs.renameSync(tmp, f);
}
const keyOf = (k) => String(k || 'local');
export const listRules = (storageKey) => (readAll().users[keyOf(storageKey)] || []).slice().sort((a, b) => b.at - a.at);

// ── Detection: is the user teaching? ─────────────────────────────────────────
let cues = null;
function loadCues() {
  const f = path.join(SKILLS_DIR(), '_teaching-cues.json');
  let m = 0; try { m = fs.statSync(f).mtimeMs; } catch { /* none */ }
  if (cues && cues.f === f && cues.m === m) return cues.v;
  let v = { defines: [], when: [], standing: [], correction: [] };
  try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); v = { defines: j.defines || [], when: j.when || [], standing: j.standing || [], correction: j.correction || [] }; } catch { /* no cue file: nothing is detected */ }
  cues = { f, m, v }; return v;
}
const norm = (s) => ` ${String(s || '').toLowerCase().replace(/[^\p{L}\p{N}'\s]/gu, ' ').replace(/\s+/g, ' ').trim()} `;
// A cue matches as typed OR with a typing mistake in it ("remeber"), word by word; short words must be exact.
function hasCue(padded, list) {
  const words = padded.trim().split(' ');
  return list.some((c) => {
    if (padded.includes(` ${c} `)) return true;
    const cw = c.split(' ');
    for (let i = 0; i + cw.length <= words.length; i++) if (cw.every((w, j) => near(words[i + j], w))) return true;
    return false;
  });
}

/**
 * Cheap gate. `ctx.lastTurn` (what Sammy just did) is needed for corrections: a bare "no" with nothing to correct is not teaching.
 * @returns {{hit:boolean, kinds:string[]}}
 */
export function looksLikeTeaching(text, ctx = {}) {
  const t = String(text || '').trim();
  if (!t || t.length > 600) return { hit: false, kinds: [] };
  const c = loadCues(); const p = norm(t); const kinds = [];
  if (hasCue(p, c.defines)) kinds.push('defines');
  if (hasCue(p, c.when)) kinds.push('when');
  if (hasCue(p, c.standing)) kinds.push('standing');
  const head = ` ${p.trim().split(' ').slice(0, 4).join(' ')} `;               // a correction STARTS the sentence
  if (ctx.lastTurn && t.length <= 160 && hasCue(head, c.correction)) kinds.push('correction');
  return { hit: kinds.length > 0, kinds };
}

/** Anything that looks like a credential or personal identifier is never sent to a model or stored. */
export const looksSensitive = (text) => redactSecrets(text) !== String(text || '');

// ── Extraction: one small model call, answer CHECKED ─────────────────────────
const EXTRACT_SYSTEM = `You turn a short message from a user into rules for their computer assistant, or decide it teaches nothing.
The user writes casually, with typos, and may mix English with Hindi or Telugu. Read for the MEANING.
Reply with STRICT JSON only: {"rules":[{"when":"<what the user says or means, short>","means":"<what the assistant should do, one clear sentence>","site":"<website host like example.com>"|null,"confidence":0.0-1.0}]}
- A rule is something the user wants applied from now on: a word or phrase that means a specific action, a preference ("always / never ..."), or a correction of what the assistant just did together with what is right.
- Use "when":"*" for a standing preference that applies to everything the assistant does, not to one phrase.
- One message may hold up to 3 separate rules; keep each separate. Do not merge two different distinctions into one.
- "site" only if the user clearly means one website or the current page's site; otherwise null.
- If the message is a normal request, a question, small talk, or a correction with nothing clear to learn, reply {"rules":[]}. Most messages teach nothing.
- Never invent details. Never include passwords, codes or personal numbers.`;

async function defaultComplete({ system, user }) {
  const { groqComplete } = await import('../../core/providerCall.js');
  const r = await groqComplete({ messages: [{ role: 'system', content: system }, { role: 'user', content: user }], models: ['openai/gpt-oss-20b', 'openai/gpt-oss-120b'], maxTokens: 500, temperature: 0, json: true, tag: 'rule-extract', maxKeysPerModel: 3, timeoutMs: 12000 });
  return r.ok ? r.content : null;
}
const parseJson = (s) => { try { const m = String(s || '').replace(/^```(?:json)?|```$/gim, '').trim(); return JSON.parse(m.slice(m.indexOf('{'), m.lastIndexOf('}') + 1)); } catch { return null; } };
const HOST_RE = /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i;

/** Validate the model's rules. Pure: everything the model says is checked here. */
export function validateRules(raw) {
  const out = [];
  for (const r of (Array.isArray(raw?.rules) ? raw.rules : [])) {
    if (out.length >= 3) break;                                                // at most 3 GOOD rules, whatever junk came first
    const when = String(r?.when ?? '').trim().toLowerCase().slice(0, 80);
    const means = String(r?.means ?? '').trim().slice(0, 240);
    const conf = typeof r?.confidence === 'number' ? r.confidence : 0;
    if (!when || means.length < 3 || conf < 0.6) continue;
    if (when !== '*' && tokenize(when).length === 0) continue;               // nothing to match on
    if (looksSensitive(when) || looksSensitive(means)) continue;
    let site = typeof r?.site === 'string' ? r.site.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '') : null;
    if (site && !HOST_RE.test(site)) site = null;
    out.push({ when, means, site: site || null });
  }
  return out;
}

/**
 * @param {string} text
 * @param {object} o { complete?: async ({system,user}) => string|null, url?, lastTurn?: {goal, summary} }
 * @returns {Promise<{rules:Array, unavailable?:boolean}>}  rules is [] when nothing was taught
 */
export async function extractRules(text, { complete = defaultComplete, url = '', lastTurn = null } = {}) {
  if (looksSensitive(text)) return { rules: [], refused: 'sensitive' };
  const host = (() => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } })();
  const user = [
    lastTurn ? `WHAT THE ASSISTANT JUST DID: ${String(lastTurn.goal || '').slice(0, 160)} -> ${String(lastTurn.summary || '').slice(0, 200)}` : '',
    host ? `THE PAGE THE USER IS ON: ${host}` : '',
    `USER SAID: "${String(text).slice(0, 500)}"`,
  ].filter(Boolean).join('\n');
  let reply = null;
  try { reply = await complete({ system: EXTRACT_SYSTEM, user }); } catch { reply = null; }
  if (reply == null) return { rules: [], unavailable: true };                  // "could not check" is not "nothing taught"
  return { rules: validateRules(parseJson(reply)) };
}

// ── Proposing, confirming, saving ────────────────────────────────────────────
const pending = new Map();                                                    // storageKey -> Map(id -> { rules, at })
const newId = () => Math.random().toString(36).slice(2, 10);

/**
 * The whole detection flow. Returns null when nothing was taught; otherwise a PROPOSAL (nothing is saved yet).
 * @returns {Promise<null|{proposed:true,id,rules,question}|{unavailable:true,message}>}
 */
export async function proposeRule(storageKey, text, ctx = {}) {
  const gate = looksLikeTeaching(text, ctx);
  if (!gate.hit) return null;
  const r = await extractRules(text, ctx);
  if (r.unavailable) return { unavailable: true, message: "I couldn't check that just now — say it again and I'll remember it." };
  if (!r.rules.length) return null;
  const id = newId(); const k = keyOf(storageKey);
  if (!pending.has(k)) pending.set(k, new Map());
  pending.get(k).set(id, { rules: r.rules, at: Date.now() });
  const say = (x) => (x.when === '*' ? `${x.means}${x.site ? ` (on ${x.site})` : ''}` : `"${x.when}" means: ${x.means}${x.site ? ` (on ${x.site})` : ''}`);
  return { proposed: true, id, rules: r.rules, question: `Got it — remember that ${r.rules.map(say).join(' · ')}?` };
}

/** The user's answer. Only a YES saves anything. */
export function answerPending(storageKey, id, yes) {
  const k = keyOf(storageKey); const p = pending.get(k)?.get(id);
  if (!p || Date.now() - p.at > PENDING_TTL_MS) { pending.get(k)?.delete(id); return { ok: false, reason: 'expired' }; }
  pending.get(k).delete(id);
  if (!yes) return { ok: true, saved: 0 };
  const saved = p.rules.map((r) => saveRule(storageKey, r));
  return { ok: true, saved: saved.length, replaced: saved.filter((s) => s.replaced).length, rules: saved.map((s) => s.rule) };
}

const setOf = (when) => new Set(tokenize(when));
const jaccard = (a, b) => { const i = [...a].filter((x) => b.has(x)).length; const u = new Set([...a, ...b]).size || 1; return i / u; };
const sameSite = (a, b) => (a || null) === (b || null);

/** Save a rule. A newer rule for the same trigger on the same site REPLACES the older one (it never piles up beside it). */
export function saveRule(storageKey, { when, means, site = null, text = '' }) {
  if (looksSensitive(when) || looksSensitive(means)) return { ok: false, reason: 'sensitive' };
  const db = readAll(); const k = keyOf(storageKey); const list = db.users[k] || [];
  const w = String(when).trim().toLowerCase();
  const ws = setOf(w);
  const clash = (r) => sameSite(r.site, site) && (w === '*' ? (r.when === '*' && r.means.toLowerCase() === String(means).trim().toLowerCase()) : (r.when !== '*' && jaccard(setOf(r.when), ws) >= 0.8));
  const replaced = list.filter(clash);
  const rule = { id: newId(), when: w, means: String(means).trim().slice(0, 240), site: site || null, at: Date.now(), uses: 0, source: redactSecrets(text).slice(0, 200) };
  let next = [rule, ...list.filter((r) => !clash(r))];
  if (next.length > MAX_RULES) next = next.sort((a, b) => b.at - a.at).slice(0, MAX_RULES);
  db.users[k] = next; writeAll(db);
  return { ok: true, rule, replaced: replaced.length > 0 };
}

export function deleteRule(storageKey, id) {
  const db = readAll(); const k = keyOf(storageKey); const list = db.users[k] || [];
  const next = list.filter((r) => r.id !== id); db.users[k] = next; writeAll(db);
  return { ok: true, removed: list.length - next.length };
}
/** "forget that": removes the most recently saved rule. */
export function forgetLast(storageKey) {
  const list = listRules(storageKey); if (!list.length) return { ok: false, reason: 'nothing to forget' };
  deleteRule(storageKey, list[0].id); return { ok: true, forgot: list[0] };
}
export function clearRules(storageKey) { const db = readAll(); const n = (db.users[keyOf(storageKey)] || []).length; db.users[keyOf(storageKey)] = []; writeAll(db); return { ok: true, removed: n }; }

// ── Matching a rule to a later request, by meaning ───────────────────────────
const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };
/**
 * The rules that apply to this request: up to 5, ≤ 300 tokens. A rule's `when` matches if the request's words are the same words,
 * typo-variants of them, or members of the same concept family (a request worded differently still meets the rule that was taught).
 */
export function rulesFor(storageKey, { goal = '', url = '', limit = MAX_APPLIED, maxTokens = MAX_RULE_TOKENS } = {}) {
  const host = hostOf(url); const g = tokenize(goal); const gFam = familiesOf(g);
  const scored = [];
  for (const r of listRules(storageKey)) {
    if (r.site && host && !(host === r.site || host.endsWith('.' + r.site))) continue;       // taught for another site
    let score = 0;
    if (r.when === '*') score = 0.5;                                                           // a standing preference: always relevant, least specific
    else {
      const wt = tokenize(r.when); if (!wt.length) continue;
      let got = 0;
      for (const t of wt) {
        if (g.includes(t)) got += 1;
        else if (g.some((x) => near(x, t))) got += 0.85;
        else { const f = familiesOf([t]); if ([...f].some((c) => gFam.has(c))) got += 0.8; }
      }
      const cover = got / wt.length;
      // On the very page a rule was taught for, one strong word is enough (a short, differently worded request still meets the rule); elsewhere, half the words.
      const onItsSite = Boolean(r.site && host);
      if (cover < (onItsSite ? 0.3 : 0.5) || got < 0.8) continue;
      score = cover * 3 + (onItsSite ? 2 : 0);
    }
    scored.push({ r, score });
  }
  scored.sort((a, b) => b.score - a.score || b.r.at - a.r.at);
  const out = []; let used = 0;
  for (const { r, score } of scored.slice(0, limit)) {
    const t = estimateTokens(`${r.when} ${r.means}`) + 6; if (used + t > maxTokens) break;
    used += t; out.push({ ...r, score: Number(score.toFixed(2)) });
  }
  return out;
}

/** Planner-facing block. Empty when no rule applies. Rules OVERRIDE playbooks. */
export function rulesPrompt(rules) {
  if (!rules?.length) return '';
  const line = (r) => (r.when === '*' ? `- ${r.means}${r.site ? ` (on ${r.site})` : ''}` : `- When the user says "${r.when}"${r.site ? ` (on ${r.site})` : ''}: ${r.means}`);
  return `\n\nTHE USER TAUGHT YOU THESE (they override any playbook; follow them without asking again). Apply a rule only when the request means the same thing as its trigger; ignore it otherwise.\n${rules.map(line).join('\n')}`;
}
export const rulesEvent = (rules) => ({ rules: (rules || []).map((r) => r.id), count: (rules || []).length });
