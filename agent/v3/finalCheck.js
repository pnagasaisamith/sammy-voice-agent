// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/finalCheck.js — LOOK AGAIN BEFORE SAYING "DONE".
//
// Found live (20-task paraphrase audit): four times Sammy said "done" while the screen did not show the goal, and once it said
// "failed" after a daily brief that had actually been produced. Step-by-step verification is not enough: a later step can undo an
// earlier one, the model can finish on the wrong page, and an answer-only task has nothing on screen to point at.
//
// This runs once, when the mission finishes (mission.js, right after claimCheck.auditFinish):
//
//   1. EXPECTATIONS — what the end state should show, from the request (understand.js rulesPass: open_site, search, media_play,
//      type_text…) and from the steps that actually ran (the page navigated to, the app opened, the text typed, the file written).
//   2. RE-OBSERVE — the real end state, through injectable probes: the active page URL/title (CDP), the open windows and the
//      foreground title, a window's text, a file on disk, whether media is playing.
//   3. DECIDE —  every expectation seen          → success stands ("verified")
//               a probe read the state and it disagrees → not done, with the reason
//               a probe could not read the state  → "Partly done", with what could not be confirmed
//               nothing on screen to check        → the earlier evidence-based decision stands
//      An ANSWER task (daily brief, recall, research…) is judged by its answer: a verified answer tool that returned content plus a
//      real summary is a success, even if the model under-claimed it or a checklist/critic could not match its wording.
//
// Pure except for the probes; every probe is time-bounded and its failure is "unreadable", never a crash or a fake pass.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'node:fs';
import { isAbsolute } from 'node:path';
import { rulesPass } from './understand.js';

const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const low = (s) => String(s ?? '').toLowerCase();
const CORE = new Set(['finish', 'plan', 'wait']);

// Tools whose RESULT is the deliverable: text for the user, nothing changed on screen. Data: extend it, never special-case a phrase.
export const ANSWER_TOOLS = new Set(['daily_brief', 'memory_recall', 'research_topic', 'live_data', 'file_read', 'read_document', 'browser_extract',
  'schedule_list', 'routine_list', 'rules_list', 'brain_find_files', 'brain_folder_overview', 'gateway_ask', 'companion_tabs', 'companion_read_page',
  'activity_summary', 'browsing_search', 'recall_personal', 'personal_facts', 'personal_status', 'file_search', 'file_list', 'file_info', 'media_status']);
// Tools that only look; they neither deliver an answer by themselves nor change anything.
export const LOOK_TOOLS = new Set(['browser_read_page', 'browser_tabs', 'browser_screenshot', 'browser_see', 'browser_controls', 'computer_read_window',
  'computer_look_at_screen', 'computer_list_windows', 'companion_status', 'gateway_status', 'gateway_models']);

/** The text a finished answer tool produced, clipped (stored on the step by mission.js). Empty when it found nothing. */
export function answerTextOf(result) {
  if (!result || typeof result !== 'object') return '';
  const t = result.text || result.answer || result.summary || result.content || result.snapshot
    || (Array.isArray(result.facts) && result.facts.join('; ')) || (Array.isArray(result.results) && result.results.length && JSON.stringify(result.results.slice(0, 3)))
    || (Array.isArray(result.files) && result.files.length && JSON.stringify(result.files.slice(0, 3))) || (Array.isArray(result.items) && result.items.length && JSON.stringify(result.items.slice(0, 3))) || '';
  return clip(t, 400);
}

// A summary that says the answer was NOT found / NOT possible is not an answer, whatever the tools returned.
const NOT_ANSWERED = /\b(?:can(?:'|’)?t|cannot|couldn(?:'|’)?t|could not|unable|not able|don(?:'|’)?t (?:know|have|see)|do not (?:know|have|see)|no (?:record|information|info|data|result|match|mention)|not (?:found|stored|saved|sure|certain|confirmed|mentioned)|(?:haven|hasn|didn)(?:'|’)?t (?:told|tell|saved|found|mention)|did not (?:tell|mention)|never (?:told|mentioned|said)|nothing (?:found|saved|stored)|failed|error|i (?:have |had )?(?:attempted|tried))\b/i;

/** A success the critic or the checklist gate turned into "partly done" (as opposed to the model's own honest "I couldn't"). */
export const wasDowngraded = (report = {}) => Boolean(report.partial) || /\n\nNot everything was done\. Still open: /.test(String(report.summary || ''));

/**
 * Pure: an answer-only mission that produced its answer. Every non-core step is an answer/look tool, at least one answer tool ran
 * without failing and returned content, nothing after it failed, and the summary is a real answer (not "I couldn't find …").
 */
export function answerProduced(steps = [], report = {}) {
  const ran = steps.filter((s) => !CORE.has(s.tool));
  if (!ran.length || ran.some((s) => !ANSWER_TOOLS.has(s.tool) && !LOOK_TOOLS.has(s.tool) && s.status === 'ok')) return false;
  const answers = ran.filter((s) => ANSWER_TOOLS.has(s.tool) && s.status === 'ok' && s.verification !== 'unverified' && (typeof s.answerText === 'string' ? s.answerText.length > 0 : s.verification === 'verified'));
  if (!answers.length) return false;
  const lastAnswer = ran.lastIndexOf(answers.at(-1));
  if (ran.slice(lastAnswer + 1).some((s) => s.status === 'failed')) return false;
  const summary = String(report.summary || '').trim();
  return summary.length >= 20 && !NOT_ANSWERED.test(summary);
}

// ── expectations ─────────────────────────────────────────────────────────────────────────────────────────────────────────
// Where a site's pages live (a host fragment or a URL fragment). Data: unknown sites fall back to "<name>." in the host.
const SITE_HOSTS = {
  gmail: ['mail.google.com'], maps: ['google.com/maps', 'maps.google', 'maps.app.goo.gl'], twitter: ['twitter.com', 'x.com'], whatsapp: ['web.whatsapp.com', 'whatsapp.com'],
  instagram: ['instagram.com'], youtube: ['youtube.com', 'youtu.be', 'music.youtube.com'], wikipedia: ['wikipedia.org'], hotstar: ['hotstar.com'], jiosaavn: ['jiosaavn.com'],
  chatgpt: ['chatgpt.com', 'chat.openai.com'], telegram: ['web.telegram.org', 'telegram.org'], amazon: ['amazon.'], flipkart: ['flipkart.com'], google: ['google.'],
};
const DESKTOP_APPS = new Set(['notepad', 'wordpad']);
export const hostsFor = (site) => SITE_HOSTS[site] || [`${site}.`];
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const termsOf = (q) => low(q).split(/[^a-z0-9ऀ-෿]+/).filter((w) => w.length > 2);

/** The request's own line when the planner input carries "[the user's exact words: …]" and notes after it. */
export function requestOf(goal) {
  const g = String(goal || '').split('\n\n[Sammy\'s shared memory')[0];
  return g.split('\n')[0].trim();
}

const WEB_CHANGERS = new Set(['browser_navigate', 'browser_search', 'browser_open_result', 'browser_click', 'browser_back', 'browser_new_tab', 'browser_switch_tab',
  'browser_close_tab', 'browser_act', 'browser_click_control', 'browser_point_click', 'browser_type']);

/** Pure: what the end state should show. Each item: { kind:'page'|'window'|'file'|'media', from:'goal'|'steps', … }. */
export function expectationsFor({ goal = '', steps = [] } = {}) {
  const out = [];
  let u = null; try { u = rulesPass(requestOf(goal)); } catch { u = null; }
  const s = u?.slots || {};
  // Did the mission go through a desktop app for this site (Spotify, WhatsApp, Telegram exist as both)? Then the browser and its
  // <video> are the wrong place to look: the app's window is checked instead, and its playback cannot be read from here.
  const openedApp = (name) => steps.some((x) => x.tool === 'computer_open_app' && x.status === 'ok' && name && low(x.args?.name).includes(low(name)));
  const usedBrowser = steps.some((x) => /^(?:browser_|media_|feed_step)/.test(x.tool) && x.status === 'ok');
  if (u && !u.unresolved) {
    if (u.intent === 'open_site' && s.site && !s.extra) {
      if (DESKTOP_APPS.has(s.site) || openedApp(s.site)) out.push({ kind: 'window', app: s.site, from: 'goal' });
      else out.push({ kind: 'page', hosts: hostsFor(s.site), from: 'goal', what: `${s.site} open` });
    }
    if (u.intent === 'search' && s.query && !openedApp(s.site)) out.push({ kind: 'page', terms: termsOf(s.query), hosts: s.site && !DESKTOP_APPS.has(s.site) ? hostsFor(s.site) : null, from: 'goal', what: `results for "${s.query}"` });
    const inBrowser = usedBrowser && !steps.some((x) => x.tool === 'computer_open_app' && x.status === 'ok');
    if (u.intent === 'media_play' && (s.query || s.site) && inBrowser) out.push({ kind: 'media', playing: true, from: 'goal', what: 'media playing' });
    if (u.intent === 'media_control' && s.action === 'pause' && inBrowser) out.push({ kind: 'media', playing: false, from: 'goal', what: 'media paused' });
    if (u.intent === 'type_text' && s.app) out.push({ kind: 'window', app: s.app, text: s.text || '', from: 'goal' });
  }
  const ok = steps.filter((x) => x.status === 'ok');
  // A Windows Settings page the user asked for ("change my bluetooth settings"): the Settings window must be on screen. It counts
  // as the goal's own outcome when the request talks about settings, so a correct result the critic could not tick is restored.
  if (ok.some((x) => x.tool === 'system_control' && /settings/i.test(`${x.args?.action || ''} ${x.args?.page || ''}`)) || ok.some((x) => x.tool === 'computer_open_app' && /^ms-settings:|^settings$/i.test(String(x.args?.name || '')))) {
    out.push({ kind: 'window', app: 'Settings', from: /\bsettings?\b|\bsetting\b/i.test(goal) ? 'goal' : 'steps' });
  }
  // the page: only the LAST page-changing step says where the browser should be
  const lastWeb = [...steps].reverse().find((x) => WEB_CHANGERS.has(x.tool) && x.status !== 'failed' && x.status !== 'denied');
  if (lastWeb?.status === 'ok' && !out.some((e) => e.kind === 'page')) {
    if ((lastWeb.tool === 'browser_navigate' || lastWeb.tool === 'browser_new_tab') && hostOf(lastWeb.args?.url)) out.push({ kind: 'page', hosts: [hostOf(lastWeb.args.url)], from: 'steps', what: `${hostOf(lastWeb.args.url)} open` });
    else if (lastWeb.tool === 'browser_search' && lastWeb.args?.query) out.push({ kind: 'page', terms: termsOf(lastWeb.args.query), from: 'steps', what: `results for "${clip(lastWeb.args.query, 60)}"` });
  }
  for (const x of ok) {
    if (x.tool === 'computer_open_app' && x.args?.name) out.push({ kind: 'window', app: String(x.args.name), from: 'steps' });
    if (x.tool === 'computer_type' && x.args?.window && x.args?.text) out.push({ kind: 'window', app: String(x.args.window), text: String(x.args.text), from: 'steps' });
    // the real path comes from the tool's result (a relative path in the args lives in Sammy's workspace, not in this process's cwd)
    const argPath = x.args?.to || x.args?.path;
    const p = x.outPath || (isAbsolute(String(argPath || '')) ? argPath : null);
    if (['file_write', 'create_document', 'file_copy', 'file_move', 'file_make_folder'].includes(x.tool) && p) out.push({ kind: 'file', path: String(p), content: x.tool === 'file_write' ? String(x.args?.content || '') : '', from: 'steps' });
    if (x.tool === 'file_delete' && p) out.push({ kind: 'file', path: String(p), gone: true, from: 'steps' });
  }
  // one window check per app: the goal's wording wins, typed text from the steps fills a gap
  const merged = [];
  for (const e of out) {
    if (e.kind !== 'window') { merged.push(e); continue; }
    const same = merged.find((m) => m.kind === 'window' && (low(m.app).includes(low(e.app)) || low(e.app).includes(low(m.app))));
    if (!same) merged.push({ ...e });
    else if (!same.text && e.text) same.text = e.text;
  }
  // a later file step on the same path replaces an earlier one (write then delete = gone)
  const files = new Map(); const rest = [];
  for (const e of merged) { if (e.kind === 'file') files.set(low(e.path), e); else rest.push(e); }
  // typed text that the typing step itself read back from the window (computer.typeInto): recorded evidence for when the live
  // window text cannot be read at the end (another window, e.g. Sammy's own, has the focus)
  for (const e of rest) {
    if (e.kind !== 'window' || !e.text) continue;
    const want = low(clip(e.text, 40));
    const typed = ok.find((x) => x.tool === 'computer_type' && x.verification === 'verified' && low(x.args?.text).includes(want)
      && (low(x.args?.window).includes(low(e.app)) || low(e.app).includes(low(x.args?.window))));
    if (typed) e.readBack = clip(typed.evidence || `step ${typed.step} read the text back`, 120);
  }
  return [...rest, ...files.values()];
}

// ── checks ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
async function bounded(fn, ms) {
  let t = null;
  try { return await Promise.race([Promise.resolve().then(fn), new Promise((r) => { t = setTimeout(() => r({ readable: false, why: 'timed out' }), ms); })]); }
  catch (e) { return { readable: false, why: clip(e?.message || e, 80) }; }
  finally { if (t) clearTimeout(t); }
}
const probeHint = (text) => clip(text, 40).split(/\r?\n/)[0].slice(0, 30);

/** Run one expectation against the probes → { ok:true } | { ok:false, why } | { unreadable:true, why }. */
export async function checkOne(e, probes = {}, cache = {}) {
  if (e.kind === 'page') {
    const pg = cache.page ||= await bounded(() => (probes.page ? probes.page() : { readable: false, why: 'no page probe' }), 6000);
    if (!pg?.readable) return { unreadable: true, why: `could not read the browser page${pg?.why ? ` (${pg.why})` : ''}` };
    const url = low(pg.url); const host = hostOf(pg.url);
    if (e.hosts?.length && !e.hosts.some((h) => host.includes(low(h).replace(/\.$/, '')) || url.includes(low(h)))) return { ok: false, why: `the browser is on ${host || pg.url || 'a blank page'}, not ${e.hosts[0].replace(/\.$/, '')}` };
    if (e.terms?.length) {
      let dec = url; try { dec = low(decodeURIComponent(pg.url)); } catch { /* keep raw */ }
      const hay = `${dec} ${low(pg.title)} ${low(pg.text).slice(0, 3000)}`;
      const hit = e.terms.filter((w) => hay.includes(w));
      if (hit.length < Math.ceil(e.terms.length * 0.6)) return { ok: false, why: `the page on screen ("${clip(pg.title || host, 60)}") does not show ${e.what || 'the results'}` };
    }
    return { ok: true, detail: `page: ${clip(pg.title, 60)} (${host})` };
  }
  if (e.kind === 'media') {
    const m = cache.media ||= await bounded(() => (probes.media ? probes.media() : { readable: false }), 6000);
    if (!m?.readable) return { unreadable: true, why: 'could not read whether anything is playing' };
    if (Boolean(m.playing) !== e.playing) return { ok: false, why: e.playing ? 'nothing is playing on the page' : 'it is still playing' };
    return { ok: true, detail: e.playing ? 'media is playing' : 'media is paused' };
  }
  if (e.kind === 'window') {
    const w = cache.windows ||= await bounded(() => (probes.windows ? probes.windows() : { readable: false }), 8000);
    if (!w?.readable) return { unreadable: true, why: 'could not list the open windows' };
    const app = low(e.app);
    const hit = (w.windows || []).find((x) => low(x.title).includes(app) || low(x.process).includes(app));
    if (!hit) return { ok: false, why: `no ${e.app} window is open${w.foreground ? ` (in front: "${clip(w.foreground, 50)}")` : ''}` };
    if (!e.text) return { ok: true, detail: `${e.app} window: ${clip(hit.title, 50)}` };
    const want = probeHint(e.text).toLowerCase();
    if (want && low(hit.title).includes(want)) return { ok: true, detail: `typed text shows in the ${e.app} title` };
    const t = await bounded(() => (probes.windowText ? probes.windowText(e.app) : { readable: false }), 10000);
    // the window is there (seen just now); its text was read back when it was typed: that recorded read-back stands
    if (!t?.readable && e.readBack) return { ok: true, detail: `${e.app} window open; text read back when typed (${e.readBack})` };
    if (!t?.readable) return { unreadable: true, why: `could not read the text in ${e.app}` };
    if (!low(t.text).includes(low(clip(e.text, 40)))) return { ok: false, why: `${e.app} is open but the text "${clip(e.text, 40)}" is not in it` };
    return { ok: true, detail: `text found in ${e.app}` };
  }
  if (e.kind === 'file') {
    const f = await bounded(() => (probes.file ? probes.file(e.path) : { readable: false }), 4000);
    if (!f?.readable) return { unreadable: true, why: `could not check ${e.path}` };
    if (e.gone) return f.exists ? { ok: false, why: `${e.path} is still on disk` } : { ok: true, detail: `${e.path} is gone` };
    if (!f.exists) return { ok: false, why: `${e.path} is not on disk` };
    if (e.content && typeof f.text === 'string' && !f.text.includes(e.content.slice(0, 200))) return { ok: false, why: `${e.path} does not contain what was written` };
    return { ok: true, detail: `${e.path} exists` };
  }
  return { unreadable: true, why: `unknown check ${e.kind}` };
}

/**
 * The final verification. Returns the report to keep, plus what was checked.
 * @param {{report:object, goal:string, steps:object[], probes?:object, blocker?:string}} o
 * @returns {Promise<{report:object, verdict:'verified'|'failed'|'unsure'|'answer'|'none', checks:object[]}>}
 */
export async function finalVerify({ report, goal = '', steps = [], probes = {} } = {}) {
  if (!report || report.cancelled || report.awaitingConfirmation || report.blocker || !probes) return { report, verdict: 'none', checks: [] };
  const exps = expectationsFor({ goal, steps });
  const answered = answerProduced(steps, { ...report, summary: stripDowngrade(report.summary) });   // judge the model's words, not the downgrade note

  // answer tasks: the produced answer decides (nothing on screen to point at). A downgrade by the critic/checklist is undone; the
  // model's OWN "I couldn't" is never overruled.
  if (!exps.length) {
    if (answered && !report.succeeded && wasDowngraded(report)) return { report: { ...report, succeeded: true, partial: undefined, finalCheck: 'answer', summary: stripDowngrade(report.summary) }, verdict: 'answer', checks: [] };
    return { report: answered ? { ...report, finalCheck: 'answer' } : report, verdict: answered ? 'answer' : 'none', checks: [] };
  }

  const cache = {}; const checks = [];
  for (const e of exps) checks.push({ ...e, result: await checkOne(e, probes, cache) });
  const bad = checks.filter((c) => c.result.ok === false);
  const unsure = checks.filter((c) => c.result.unreadable);
  const fromGoal = checks.some((c) => c.from === 'goal');

  if (bad.length) {
    const why = bad.map((c) => c.result.why).join('; ');
    if (!report.succeeded) return { report: { ...report, finalCheck: 'failed', finalCheckWhy: why }, verdict: 'failed', checks };
    return { report: { ...report, succeeded: false, partial: undefined, finalCheck: 'failed', finalCheckWhy: why, summary: `${String(report.summary || '').trim()}\n\nI checked the screen afterwards and it is not done: ${why}.` }, verdict: 'failed', checks };
  }
  if (unsure.length) {
    const why = unsure.map((c) => c.result.why).join('; ');
    if (!report.succeeded) return { report: { ...report, finalCheck: 'unsure', finalCheckWhy: why }, verdict: 'unsure', checks };
    return { report: { ...report, succeeded: false, partial: true, finalCheck: 'unsure', finalCheckWhy: why, summary: `Partly done. ${String(report.summary || '').trim()}\n\nI could not confirm the end state myself: ${why}.` }, verdict: 'unsure', checks };
  }
  // every expectation is visibly met
  const seen = checks.map((c) => c.result.detail).filter(Boolean).join('; ');
  if (report.succeeded) return { report: { ...report, finalCheck: 'verified', finalCheckSeen: seen }, verdict: 'verified', checks };
  // under-claimed: the request's own outcome is on screen. Only when the goal itself named it (not just a step), so a half-done
  // multi-part task is never promoted by one part that worked.
  if (fromGoal && (wasDowngraded(report) || !NOT_ANSWERED.test(stripDowngrade(report.summary)))) {
    return { report: { ...report, succeeded: true, partial: undefined, finalCheck: 'verified', finalCheckSeen: seen, summary: `${stripDowngrade(report.summary)}\n\nI checked the screen afterwards: it is done (${seen}).` }, verdict: 'verified', checks };
  }
  return { report: { ...report, finalCheck: 'verified', finalCheckSeen: seen }, verdict: 'verified', checks };
}

/** Drop the "Partly done." / "Not confirmed:" / "Not everything was done." wrappers a downgrade added, keeping the model's own words. */
function stripDowngrade(summary) {
  return String(summary || '').replace(/^Partly done\.\s*/, '').replace(/\n\n(?:Not confirmed:\n(?:- .*\n?)+|Not everything was done\. Still open: .*)$/s, '').trim();
}

// ── default probes (the real machine) ────────────────────────────────────────────────────────────────────────────────────
/**
 * Probes for the live end state. `deps` lets mission.js hand over what it already imported (browser open check, CDP evaluate,
 * media probe). Desktop helpers are imported lazily so a browser-only mission never starts PowerShell.
 */
export function defaultProbes(deps = {}) {
  // Under the test runner there is no real machine to look at: no probes, so the final check is skipped (tests inject their own).
  if (process.env.NODE_TEST_CONTEXT && !deps.force) return null;
  return {
    page: async () => {
      if (deps.browserIsOpen && !(await deps.browserIsOpen().catch(() => false))) return { readable: false, why: 'Sammy Browser is not open' };
      const r = await deps.cdpEvaluate?.(`() => ({ url: location.href, title: document.title, text: (document.body && document.body.innerText || '').slice(0, 3000) })`);
      return r && typeof r.url === 'string' ? { readable: true, ...r } : { readable: false, why: 'no page answered' };
    },
    media: async () => (deps.probeMedia ? deps.probeMedia() : { readable: false }),
    windows: async () => {
      const C = await import('./computer.js');
      const w = await C.windows();
      if (!w?.ok) return { readable: false, why: w?.error || 'window list unavailable' };
      const fg = await C.foreground().catch(() => ({ foreground: '' }));
      return { readable: true, windows: w.windows || [], foreground: fg?.foreground || '' };
    },
    windowText: async (app) => {
      // Read only what is already in front: the check must not move the user's windows around.
      const C = await import('./computer.js');
      const fg = String((await C.foreground().catch(() => ({})))?.foreground || '');
      if (!low(fg).includes(low(app))) return { readable: false, why: `${app} is not in front` };
      const { readFocusedDocumentText } = await import('../actionEngine.js');
      const text = await readFocusedDocumentText(4000, 8000).catch(() => '');
      return text ? { readable: true, text, title: fg } : { readable: false, why: 'the window exposes no text' };
    },
    file: async (p) => {
      try {
        const st = await fs.promises.stat(p);
        let text;
        if (st.isFile() && st.size <= 512 * 1024 && /\.(?:txt|md|csv|json|html?|js|mjs|ts|py|css|xml|log)$/i.test(p)) text = await fs.promises.readFile(p, 'utf8');
        return { readable: true, exists: true, size: st.size, text };
      } catch (e) {
        return e?.code === 'ENOENT' ? { readable: true, exists: false } : { readable: false, why: clip(e?.message || e, 80) };
      }
    },
  };
}
