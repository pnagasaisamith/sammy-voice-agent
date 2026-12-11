// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/skills.js — SAMMY ALREADY KNOWS HOW SITES AND APPS WORK (Blueprint Phase 10).
//
// A big model "knows" how a video site or a mail client works; a small free model does not. This module gives it that
// knowledge as short PLAYBOOKS: markdown files in skills/ (data, not code). Nothing in this file names a site, an app or an
// example phrase — site knowledge belongs in the playbook, and words that mean the same thing belong in skills/_concepts.json.
//
// Retrieval is by MEANING, cheapest signals first, no model call:
//   1. the page the user is on (URL host matches a playbook's `sites`) or the app in front (`apps`)
//   2. the site/app being NAMED in the request, even misspelt or split ("jio hostor")  — fuzzy match against the playbook's own names
//   3. words in the request that match the playbook's triggers/name/body — directly, through a concept family, or fuzzily (typos)
//   4. an optional embedder (Lane E's local embedder) adds cosine similarity when one is passed
// Total returned is capped (default 800 tokens, 400 each). A request that matches nothing well gets NOTHING: no playbook is
// forced in. Learned drafts (skills/learned/, status: draft) are NEVER used until the user keeps them.
//
// Wiring (Lane A / head — not done here): in runMission, after the recipes are recalled,
//   const skills = await retrieveSkills({ goal, url: <active tab url>, app: <foreground exe> });
//   emit('skills', skillsEvent(skills)); system += skillsPrompt(skills);   // the Thinker/Doer split can use skillsSteps(skills)
// ─────────────────────────────────────────────────────────────────────────────

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
export const SKILLS_DIR = () => process.env.SAMMY_SKILLS_DIR || path.join(ROOT, 'skills');
export const LEARNED_DIR = () => process.env.SAMMY_SKILLS_LEARNED_DIR || path.join(SKILLS_DIR(), 'learned');

export const TOKEN_CAP_TOTAL = 800;
export const TOKEN_CAP_EACH = 400;
export const estimateTokens = (s) => Math.ceil(String(s || '').length / 3.6);

// ── Text helpers ─────────────────────────────────────────────────────────────
const STOP = new Set(('a an the to of in on at for and or but is are was be it its this that these those my me i you your please can could would ' +
  'will just now then also with from by as into onto up out some any all do does did sammy hey hi ok okay bro yaar here there what whats how ' +
  'when where why who whom which if so than too very about over under again once more most other such only own same not no nor').split(' '));
const stem = (w) => (w.length > 4 ? w.replace(/(ing|ed|es|s)$/, '') : w.length > 3 ? w.replace(/s$/, '') : w);
export function tokenize(s) {
  const out = [];
  for (const w of String(s || '').toLowerCase().match(/[a-z0-9][a-z0-9_.+#-]*/g) || []) {
    const t = w.replace(/[.+#_-]+$/g, '');
    if (t.length > 1 && !STOP.has(t)) out.push(stem(t));
  }
  return out;
}
/** Edit distance, bailing out early once it exceeds `max`. */
function lev(a, b, max) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]; let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}
/** Are two words the same word allowing for typing mistakes? Short words must match exactly. */
export function near(a, b) {
  if (a === b) return true;
  const n = Math.min(a.length, b.length);
  if (a.length === 4 && b.length === 4) {                  // a four-letter word: only a swapped neighbouring pair counts as a typo
    for (let i = 0; i < 3; i++) if (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(0, i) === b.slice(0, i) && a.slice(i + 2) === b.slice(i + 2)) return true;
    return false;
  }
  if (n < 5) return false;
  const max = n >= 8 ? 2 : 1;
  return lev(a, b, max) <= max;
}

// ── Concept families (data: skills/_concepts.json) ───────────────────────────
let conceptCache = null;
function concepts() {
  const f = path.join(SKILLS_DIR(), '_concepts.json');
  let mtime = 0; try { mtime = fs.statSync(f).mtimeMs; } catch { /* none */ }
  if (conceptCache && conceptCache.f === f && conceptCache.mtime === mtime) return conceptCache.map;
  const map = new Map();                                    // stemmed word -> Set of family ids
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    (j.families || []).forEach((fam, i) => {
      for (const phrase of fam) for (const t of tokenize(phrase)) { if (!map.has(t)) map.set(t, new Set()); map.get(t).add(`c${i}`); }
    });
  } catch { /* no concept file: lexical matching only */ }
  conceptCache = { f, mtime, map };
  return map;
}
export const familiesOf = (tokens) => { const m = concepts(); const out = new Set(); for (const t of tokens) for (const c of m.get(t) || []) out.add(c); return out; };

// ── Parsing a playbook ───────────────────────────────────────────────────────
function parseList(v) {
  const m = String(v || '').trim().match(/^\[(.*)\]$/s);
  return (m ? m[1] : v || '').split(',').map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
}
/** Parse a playbook: `---` frontmatter (name, sites[], apps[], triggers[], status) then the body. Pure. */
export function parseSkill(text, file = '') {
  const src = String(text || '').replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const m = src.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return null;
  const meta = {};
  for (const line of m[1].split('\n')) { const i = line.indexOf(':'); if (i > 0) meta[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim(); }
  const name = String(meta.name || path.basename(file, '.md')).trim();
  if (!name) return null;
  const body = m[2].trim();
  const sec = (label) => { const r = body.match(new RegExp(`${label}:\\s*([\\s\\S]*?)(?=\\n(?:How it works|Steps that work|Traps):|$)`, 'i')); return r ? r[1].trim() : ''; };
  return {
    name, sites: parseList(meta.sites).map((s) => s.toLowerCase()), apps: parseList(meta.apps).map((s) => s.toLowerCase()),
    triggers: parseList(meta.triggers).map((s) => s.toLowerCase()), status: String(meta.status || 'kept').toLowerCase(),
    body, how: sec('How it works'), steps: sec('Steps that work'), traps: sec('Traps'), file, tokens: estimateTokens(body),
  };
}

let skillCache = null;
/** All usable playbooks: the seeded ones plus learned ones the user KEPT. Drafts are never returned. */
export function loadSkills({ dir = SKILLS_DIR(), learnedDir = LEARNED_DIR(), includeDrafts = false } = {}) {
  const key = `${dir}|${learnedDir}|${includeDrafts}`;
  const sig = (d) => { try { return fs.readdirSync(d).map((f) => { try { return f + fs.statSync(path.join(d, f)).mtimeMs; } catch { return f; } }).join(','); } catch { return ''; } };
  const signature = sig(dir) + '#' + sig(learnedDir);
  if (skillCache && skillCache.key === key && skillCache.signature === signature) return skillCache.list;
  const read = (d, learned) => { try { return fs.readdirSync(d).filter((f) => f.endsWith('.md') && !f.startsWith('_')).map((f) => { try { const s = parseSkill(fs.readFileSync(path.join(d, f), 'utf8'), path.join(d, f)); if (s) s.learned = learned; return s; } catch { return null; } }).filter(Boolean); } catch { return []; } };
  const list = [...read(dir, false), ...read(learnedDir, true)].filter((s) => includeDrafts || s.status !== 'draft');
  skillCache = { key, signature, list };
  return list;
}

// ── Retrieval ────────────────────────────────────────────────────────────────
const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };
const brandOf = (site) => { const parts = String(site).toLowerCase().replace(/^www\./, '').split('.'); return (parts.length > 1 ? parts[parts.length - 2] : parts[0]).replace(/[^a-z0-9]/g, ''); };
const MIN_SCORE = 1.9;                                     // below this a playbook is not relevant enough to be shown at all

function cosine(a, b) { let d = 0, na = 0, nb = 0; for (let i = 0; i < Math.min(a.length, b.length); i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; } return na && nb ? d / Math.sqrt(na * nb) : 0; }

/**
 * Score every playbook for a request and return the best, trimmed to the token cap. Pure apart from reading skills/.
 * @param {object} o { goal, url, app, limitTokens, k, dir, learnedDir, embedder?: async (text)=>number[] }
 * @returns {Promise<Array<{name, body, steps, tokens, score, why}>>}
 */
export async function retrieveSkills({ goal = '', url = '', app = '', limitTokens = TOKEN_CAP_TOTAL, k = 2, dir, learnedDir, embedder } = {}) {
  const skills = loadSkills({ dir, learnedDir });
  if (!skills.length) return [];
  const gTokens = tokenize(goal);
  const joined = []; const raw = String(goal || '').toLowerCase().match(/[a-z0-9]+/g) || [];
  for (let i = 0; i < raw.length; i++) { joined.push(raw[i]); if (i + 1 < raw.length) joined.push(raw[i] + raw[i + 1]); if (i + 2 < raw.length) joined.push(raw[i] + raw[i + 1] + raw[i + 2]); }
  const host = hostOf(url); const appName = String(app || '').toLowerCase().replace(/\.exe$/, '');
  const qFamilies = familiesOf(gTokens);

  // idf over the playbooks' own vocabulary: a word in every playbook says little, a word in one says a lot.
  const docs = skills.map((s) => {
    const w = new Map();
    const add = (tokens, weight) => { for (const t of tokens) w.set(t, Math.max(w.get(t) || 0, weight)); };
    add(tokenize(s.triggers.join(' ')), 1.0); add(tokenize(s.name.replace(/-/g, ' ')), 1.0);
    add(tokenize(s.how), 0.35); add(tokenize(s.steps), 0.25);
    return { s, w, fam: familiesOf([...w.keys()].filter((t) => w.get(t) >= 1)) };
  });
  const df = new Map(); for (const d of docs) for (const t of d.w.keys()) df.set(t, (df.get(t) || 0) + 1);
  const idf = (t) => Math.log(1 + docs.length / (df.get(t) || 1));
  const famDf = new Map(); for (const d of docs) for (const c of d.fam) famDf.set(c, (famDf.get(c) || 0) + 1);
  const famIdf = (c) => Math.log(1 + docs.length / (famDf.get(c) || 1));

  const brandsOf = (s) => [...s.sites.map(brandOf), ...s.apps.map((a) => a.replace(/\.exe$/, '').replace(/[^a-z0-9]/g, ''))].filter((n) => n.length >= 4);
  const brandDf = new Map(); for (const s of skills) for (const n of new Set(brandsOf(s))) brandDf.set(n, (brandDf.get(n) || 0) + 1);

  const scored = [];
  for (const d of docs) {
    const s = d.s; let score = 0; const why = [];
    // 1. where the user IS
    if (host && s.sites.some((x) => host === x || host.endsWith('.' + x))) { score += 10; why.push(`page ${host}`); }
    if (appName && s.apps.some((x) => x.replace(/\.exe$/, '') === appName)) { score += 8; why.push(`app ${appName}`); }
    // 2. a site or app NAMED in the request, even misspelt or split into two words
    const names = new Set(brandsOf(s));
    // A brand shared by several playbooks (one company, many products) does not say WHICH product was meant: split the bonus between them.
    for (const n of names) { if (joined.some((j) => near(j, n))) { score += 6 / (brandDf.get(n) || 1); why.push(`names ${n}`); break; } }
    // 3. what the words MEAN
    let lex = 0; const hits = [];
    for (const t of new Set(gTokens)) {
      let best = 0;
      if (d.w.has(t)) best = d.w.get(t);
      else { for (const [dt, wt] of d.w) { if (near(t, dt)) { best = Math.max(best, wt * 0.85); break; } } }
      let viaFam = 0; for (const c of familiesOf([t])) if (d.fam.has(c)) viaFam = Math.max(viaFam, 0.8 * famIdf(c) / Math.max(1, Math.log(1 + docs.length)));
      // The user's own word found in the playbook (even typo-corrected) is stronger evidence than a word that only means the same.
      const val = best ? (best * idf(t) / Math.log(1 + docs.length)) * 1.4 : viaFam;
      if (val > 0) { lex += val; hits.push(t); }
    }
    score += lex * 2.2; if (hits.length) why.push(`words ${hits.slice(0, 4).join('/')}`);
    // 4. an embedder, when one is available
    if (embedder) { try { const [a, b] = await Promise.all([embedder(goal), embedder(`${s.name}. ${s.triggers.join(' ')}. ${s.how}`)]); score += Math.max(0, cosine(a, b)) * 4; } catch { /* embedder is optional */ } }
    // A playbook that matched ONLY on one weak word is noise. With no page/app/name evidence, one shared word counts only when it is
    // a real part of a short request ("reel", "paly veera veera"), not one word lost in a longer one (live: "what have i been doing
    // on my laptop today" pulled the shopping playbook through its "laptop" trigger).
    const placed = why.some((w) => /^(page|app|names) /.test(w));
    const coverage = hits.length / Math.max(1, new Set(gTokens.filter((t) => !/^\d+$/.test(t))).size);   // numbers ("17", "15000") are not topic words
    if (score >= MIN_SCORE && (placed || embedder || hits.length >= 2 || coverage >= 0.3)) scored.push({ s, score, why: why.join('; ') });
  }
  scored.sort((a, b) => b.score - a.score);

  // Keep only playbooks close to the best one: a clear winner should not drag in a loose second.
  const out = []; let used = 0;
  for (const x of scored.slice(0, k)) {
    if (out.length && x.score < scored[0].score * 0.45) break;
    const shaped = fit(x.s, TOKEN_CAP_EACH);
    if (used + shaped.tokens > limitTokens) { if (out.length) break; }
    used += shaped.tokens;
    out.push({ ...shaped, score: Number(x.score.toFixed(2)), why: x.why, learned: Boolean(x.s.learned) });
  }
  return out;
}

/** Trim one playbook to a token cap: drop "How it works" first, then shorten the rest; "Steps that work" and "Traps" survive longest. */
export function fit(skill, cap = TOKEN_CAP_EACH) {
  const full = [skill.how && `How it works: ${skill.how}`, skill.steps && `Steps that work: ${skill.steps}`, skill.traps && `Traps: ${skill.traps}`].filter(Boolean);
  let body = full.join('\n');
  if (estimateTokens(body) > cap) body = full.slice(1).join('\n');
  if (estimateTokens(body) > cap) body = body.slice(0, Math.floor(cap * 3.6) - 1).replace(/\s+\S*$/, '') + '…';
  return { name: skill.name, body, steps: skill.steps || '', tokens: estimateTokens(body) };
}

// ── What the planner sees ────────────────────────────────────────────────────
/** The planner-facing block, like recipePrompt. Empty when nothing is relevant. */
export function skillsPrompt(skills) {
  if (!skills?.length) return '';
  return `\n\nHOW THESE SITES AND APPS WORK (short playbooks; follow them unless the user's own rules say otherwise)\n${skills.map((s) => `[${s.name}]\n${s.body}`).join('\n\n')}`;
}
/** Just the "Steps that work" lines, for the fast Doer model once a Thinker has planned. */
export function skillsSteps(skills) {
  return (skills || []).filter((s) => s.steps).map((s) => `[${s.name}] ${s.steps}`).join('\n');
}
/** Payload for the mission event log, e.g. `skills: <playbook name>`. */
export const skillsEvent = (skills) => ({ skills: (skills || []).map((s) => s.name), score: (skills || []).map((s) => s.score) });

// ── Learned playbooks: drafts first, used only after the user keeps them ─────
const SECRET_PATTERNS = [
  /\b(?:sk|pk|gsk|ghp|gho|xox[abp]|AIza)[-_A-Za-z0-9]{12,}/g,                         // API-key shapes
  /\b[A-Za-z0-9+/_-]{32,}={0,2}/g,                                                    // long opaque strings
  /\b(?:password|passwd|pwd|otp|pin|cvv|token|secret|api[ _-]?key)\b\s*(?:is|=|:)\s*\S+/gi,       // "password is hunter2", "otp: 123"
  /\b(?:password|passwd|pwd)\b\s+\S+/gi,                                                          // "password hunter2"
  /\b(?:otp|pin|cvv|code)\b\s+\S*\d\S*/gi,                                                         // "otp 123456"
  /\b\d{4}[ -]?\d{4}[ -]?\d{4}[ -]?\d{4}\b/g,                                         // card-like numbers
  /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,                                      // email addresses
];
/** Remove anything that looks like a credential or personal identifier. Applied to every draft before it is written. */
export function redactSecrets(text) { let t = String(text ?? ''); for (const re of SECRET_PATTERNS) t = t.replace(re, '[redacted]'); return t; }

const SKIP_ARG = /^(text|content|value|password|pass|pwd|otp|pin|code|body|message|token|secret|key)$/i;
const compact = (args = {}) => Object.entries(args || {}).filter(([k, v]) => v != null && typeof v !== 'object' && !SKIP_ARG.test(k) && String(v).length <= 80).slice(0, 3).map(([k, v]) => `${k}=${redactSecrets(v)}`).join(', ');
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'site';

/** Does this finished mission deserve a draft playbook? Pure. Returns a reason string, or null. */
export function shouldDraft({ succeeded, steps = [], url = '', existing = [] } = {}) {
  if (!succeeded) return null;
  const host = hostOf(url);
  const ok = steps.filter((s) => s.status === 'ok');
  if (!ok.length) return null;
  if (host && !existing.some((s) => s.sites.some((x) => host === x || host.endsWith('.' + x)))) return 'new-site';
  const firstFail = steps.findIndex((s) => s.status === 'failed' || s.status === 'unverified');
  if (firstFail >= 0 && steps.slice(firstFail + 1).some((s) => s.status === 'ok')) return 'recovered';
  return null;
}

/** Build a draft playbook from a finished mission, with NO model call. Pure. */
export function buildDraft({ goal = '', url = '', app = '', steps = [], reason = 'new-site' } = {}) {
  const host = hostOf(url);
  const name = slug(host ? brandOf(host) : app || tokenize(goal).slice(0, 2).join('-'));
  const ok = steps.filter((s) => s.status === 'ok' && s.tool !== 'finish');
  const bad = steps.filter((s) => s.status === 'failed' || s.status === 'unverified').slice(0, 3);
  const stepsText = ok.slice(0, 8).map((s) => `${s.tool}${compact(s.args) ? `(${compact(s.args)})` : ''}`).join(' → ');
  const traps = bad.map((s) => `${s.tool} did not work${s.error || s.evidence ? ': ' + redactSecrets(String(s.error || s.evidence)).slice(0, 100) : ''}`).join('; ');
  const triggers = [...new Set(tokenize(redactSecrets(goal)))].slice(0, 8);
  return {
    name: `${name}-learned`, sites: host ? [host] : [], apps: app ? [String(app).toLowerCase()] : [], triggers, status: 'draft', reason,
    body: [`How it works: learned from a task like "${redactSecrets(goal).slice(0, 120)}".`, stepsText && `Steps that work: ${stepsText}`, traps && `Traps: ${traps}`].filter(Boolean).join('\n'),
  };
}
const serialize = (d) => `---\nname: ${d.name}\nsites: [${d.sites.join(', ')}]\napps: [${d.apps.join(', ')}]\ntriggers: [${d.triggers.join(', ')}]\nstatus: ${d.status}\n---\n${d.body}\n`;

export function writeLearnedDraft(draft, { learnedDir = LEARNED_DIR() } = {}) {
  fs.mkdirSync(learnedDir, { recursive: true });
  const file = path.join(learnedDir, `${slug(draft.name)}.md`);
  const prior = fs.existsSync(file) ? parseSkill(fs.readFileSync(file, 'utf8'), file) : null;
  if (prior && prior.status === 'kept') return { ok: false, reason: 'already kept', file };   // never overwrite what the user kept
  fs.writeFileSync(file, serialize({ ...draft, status: 'draft' }), 'utf8');
  skillCache = null;
  return { ok: true, file, name: draft.name };
}
export function listDrafts({ learnedDir = LEARNED_DIR() } = {}) {
  return loadSkills({ dir: path.join(learnedDir, '__none__'), learnedDir, includeDrafts: true }).filter((s) => s.learned).map((s) => ({ name: s.name, status: s.status, sites: s.sites, body: s.body }));
}
const draftFile = (name, learnedDir) => path.join(learnedDir, `${slug(name)}.md`);
export function keepDraft(name, { learnedDir = LEARNED_DIR() } = {}) {
  const f = draftFile(name, learnedDir); if (!fs.existsSync(f)) return { ok: false, reason: 'no such draft' };
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/^status:\s*\w+/m, 'status: kept'), 'utf8'); skillCache = null; return { ok: true };
}
export function deleteDraft(name, { learnedDir = LEARNED_DIR() } = {}) {
  const f = draftFile(name, learnedDir); if (!fs.existsSync(f)) return { ok: false, reason: 'no such draft' };
  fs.unlinkSync(f); skillCache = null; return { ok: true };
}
