// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/toolRegistry.js — THE CANONICAL ACTION REGISTRY (directive §28).
//
// ONE source of truth for everything Sammy can do in the v3 loop. Every tool
// declares, in one place:
//
//   id            stable machine name the model calls
//   description   what the MODEL is told it does
//   schema        JSON Schema for arguments — validated before execution
//   effect        maps to core/risk.js EFFECT, which the policy engine reads
//   confirm       does a human have to say yes first
//   handler       what actually runs
//   verify        how we know it WORKED (not that it returned)
//   timeoutMs / retries / recovery
//
// ── WHY A REGISTRY AND NOT A SWITCH STATEMENT ───────────────────────────────
//
// Because the model must be shown ONLY the tools it may legitimately use, and
// that filtering has to happen somewhere deterministic. toolsFor() applies the
// policy engine BEFORE the schemas are serialised into the request, so a tool
// the user is not allowed to run is not merely refused after the fact — it is
// never offered. A model cannot call what it cannot see.
//
// ── VERIFICATION IS PART OF THE TOOL, NOT AN AFTERTHOUGHT ───────────────────
//
// Directive §9: "the click API returned successfully" is NOT "the click caused
// the intended state change". Every tool that changes the world carries a
// verify() that re-observes and compares against intent. A tool with no honest
// way to verify says so (verify: null) and its result is reported UNKNOWN
// rather than SUCCESS — never the other way round.
// ─────────────────────────────────────────────────────────────────────────────

import * as B from './browser.js';
import * as C from './computer.js';
import * as R from './research.js';
import { httpSearch } from './researchFast.js';
import * as LD from './liveData.js';
import { cachedLive, cachedResearch } from './learn/answerCache.js';   // LRU+TTL answer cache (agent/v3/learn)
import { BROWSER_CATALOG } from './browserDetect.js';
import { EFFECT } from '../../core/risk.js';
import { EXTRA_TOOLS } from './toolsExtra.js';
import { LANE_D_TOOLS } from './tools/laneD.js'; // Lane D: numbered desktop snapshot + typed system actions (shadows 4 ids from EXTRA_TOOLS)
import { UIA_TOOLS } from './tools/uiaTool.js'; // app_ui: generic Windows UI Automation for any native app
import { GATEWAY_TOOLS } from './gateways.js';
import { slimTool } from './compact.js';
import { MEDIA_TOOLS } from './media.js';
import { SEE_TOOLS } from './see.js';
import { LANE_A_TOOLS } from './tools/laneA.js';
import { verifyFromEffect } from './effect.js';
import { LANE_C_TOOLS } from './tools/laneC.js';
import { LANE_E_TOOLS } from './tools/laneE.js';
import { LANE_L_TOOLS } from './tools/laneL.js';
import { LANE_N_TOOLS } from './tools/laneN.js';
import { LANE_F_TOOLS } from './tools/laneF.js';
import { PROACTIVE_TOOLS } from './tools/proactive.js'; // Lane M / Phase 31: suggest-only next-step chip + weekly review
import { COMPANION_TOOLS } from './tools/companion.js'; // Phase 17: real Chrome/Edge via the Sammy Companion extension

// ── Argument validation ─────────────────────────────────────────────────────
// Deliberately small: JSON Schema's full surface is not needed and a large
// dependency here would be a liability. What IS needed is that a malformed or
// hostile argument object can never reach a handler.
export function validateArgs(schema, args) {
  const errors = [];
  const props = schema?.properties || {};
  const required = schema?.required || [];
  const out = {};

  for (const key of required) {
    if (args?.[key] === undefined || args?.[key] === null || args?.[key] === '') {
      errors.push(`missing required argument: ${key}`);
    }
  }
  for (const [key, spec] of Object.entries(props)) {
    if (args?.[key] === undefined) continue;
    const v = args[key];
    const t = spec.type;
    if (t === 'string' && typeof v !== 'string') { errors.push(`${key} must be a string`); continue; }
    if (t === 'integer' && !Number.isInteger(v)) {
      // Models routinely emit "2" for an integer. Coerce a clean numeric
      // string rather than failing a turn over a type nicety.
      const n = Number(v);
      if (Number.isInteger(n)) { out[key] = n; continue; }
      errors.push(`${key} must be an integer`); continue;
    }
    if (t === 'boolean' && typeof v !== 'boolean') { errors.push(`${key} must be a boolean`); continue; }
    if (spec.enum && !spec.enum.includes(v)) { errors.push(`${key} must be one of ${spec.enum.join(', ')}`); continue; }
    if (t === 'string' && spec.maxLength && String(v).length > spec.maxLength) {
      out[key] = String(v).slice(0, spec.maxLength); continue;
    }
    out[key] = v;
  }
  // Unknown keys are dropped, not passed through — a handler must only ever
  // see arguments its own schema declared.
  return { ok: errors.length === 0, errors, args: { ...out } };
}

/**
 * Do two URLs name the same destination?
 *
 * A NAIVE STRING COMPARE PRODUCES FALSE FAILURES, and a false "unverified" is
 * expensive: it makes Sammy doubt work it actually did correctly. Observed live
 * in the acceptance suite — Sammy opened exactly the right page and reported it
 * unverified because the browser had normalised the URL on the way:
 *
 *   intended  .../artificial-intelligence:-foundations-and-algorithms/
 *   landed    .../artificial-intelligence%3A-foundations-and-algorithms
 *
 * Same page. Percent-encoding and a trailing slash are not a different
 * destination. We compare decoded origin + path, ignoring a trailing slash,
 * and stay strict about everything that genuinely identifies a page.
 */
export function sameDestination(a, b) {
  if (!a || !b) return false;
  const norm = (raw) => {
    try {
      const u = new URL(raw);
      let p;
      try { p = decodeURIComponent(u.pathname); } catch { p = u.pathname; }
      p = p.replace(/\/+$/, '');
      return (u.origin + p).toLowerCase();
    } catch { return String(raw).toLowerCase().replace(/\/+$/, ''); }
  };
  const na = norm(a);
  const nb = norm(b);
  if (na === nb) return true;
  // A site that redirects to a sub-path of the requested URL (a canonical
  // permalink, a locale prefix) is still the destination we asked for.
  if (nb.startsWith(na) || na.startsWith(nb)) return true;

  // SAME HOST, REARRANGED PATH. Observed live on NPTEL:
  //   asked for  onlinecourses.nptel.ac.in/noc25_ee156/preview
  //   landed on  onlinecourses.nptel.ac.in/e-learning/preview/noc25_ee156
  // That is one page, reached through the site's own redirect — reporting it
  // as a verification failure teaches the model to distrust a correct action
  // and go looking for another route. We accept it only when the host matches
  // AND a DISTINCTIVE path token survives the redirect, so a redirect to an
  // unrelated page on the same host is still caught.
  try {
    const ua = new URL(a); const ub = new URL(b);
    if (ua.hostname !== ub.hostname) return false;
    // Compare PATH SEGMENTS, not alphanumeric runs. Splitting on every
    // non-alphanumeric char tore the identifying slug "noc25_ee156" into two
    // 5-character fragments, both of which the length filter then discarded —
    // so the very case this exists for matched nothing.
    const tokens = (u) => decodeURIComponent(u.pathname).toLowerCase()
      .split('/')
      // Short or generic segments ("preview", "courses", "en") identify a
      // section, not a page, and would match almost anything.
      .filter((t) => t.length >= 6 && !['preview', 'courses', 'course', 'index', 'default'].includes(t));
    const ta = tokens(ua); const tb = new Set(tokens(ub));
    return ta.length > 0 && ta.some((t) => tb.has(t));
  } catch { return false; }
}

// ── The tools ───────────────────────────────────────────────────────────────

/** @type {Record<string, object>} */
export const TOOLS = {

  browser_open: {
    id: 'browser_open',
    description: "Open Sammy's own browser window WITHOUT going anywhere. You rarely need this: browser_navigate and browser_search open the browser themselves, so do not call this before them. Use it only when the user asks to just open the browser, or names a specific browser. "
      + "By default this honours the user's saved browser priority (Settings → Browsers) — "
      + "omit `browser` unless the user names a specific one in THIS request (e.g. \"open it in Edge\"), "
      + "in which case pass its id to use that browser for this call only.",
    schema: {
      type: 'object',
      properties: {
        browser: {
          type: 'string',
          enum: BROWSER_CATALOG.map((b) => b.id),
          description: 'Only when the user explicitly names a browser for this request. Otherwise omit — the saved priority order applies.',
        },
      },
      required: [],
    },
    effect: EFFECT.LOCAL_REVERSIBLE,
    confirm: false,
    timeoutMs: 25_000,
    retries: 1,
    // storageKey selects the browser via this user's saved priority order —
    // "user 1 has Chrome+JioSphere, user 2 doesn't have Chrome" is exactly why
    // this is a per-user preference and not a single hardcoded winner. `browser`
    // (from args) is a one-off override for a request that names one explicitly.
    handler: (a, ctx) => B.openBrowser({ storageKey: ctx?.storageKey, preferId: a?.browser || null }),
    // Evidence: the browser answers on its debugging port. A spawn that
    // returned is not a browser that opened.
    verify: async (_a, result) => {
      const up = await B.isOpen();
      return {
        verified: up,
        evidence: up ? `CDP endpoint responding${result?.browser ? ` (${result.browser})` : ''}` : 'no CDP endpoint',
      };
    },
  },

  browser_search: {
    id: 'browser_search',
    description: 'Search the web in Sammy\'s browser. Returns ranked results with advertisements already removed.',
    schema: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 400, description: 'What to search for' },
        engine: { type: 'string', enum: ['duckduckgo', 'bing', 'google'], description: 'Optional; duckduckgo by default' },
      },
      required: ['query'],
    },
    effect: EFFECT.INFORMATIONAL,
    confirm: false,
    timeoutMs: 30_000,
    retries: 2,
    // A search that fails on one engine is retried on another before it is
    // called a failure — that is recovery by ALTERNATE STRATEGY (§10), not a
    // blind retry of the thing that just failed.
    recovery: (attempt) => ({ engine: ['duckduckgo', 'bing', 'google'][attempt] || 'duckduckgo' }),
    // Opens (or attaches to) the browser itself — a separate browser_open
    // step cost a whole extra model round trip plus ~2.7s on every browsing
    // mission (measured 2026-09-17). Same priority/foreground rules apply.
    handler: async (a, ctx) => {
      // Fast path (~1 s): plain HTTP search, no browser page load (5-13 s). Falls back to the browser when HTTP gets nothing.
      const h = await httpSearch(a.query, { signal: ctx?.signal });
      if (h.ok) { B.noteHttpResults(h.results); return { ok: true, query: h.query, engine: h.engine, resultCount: h.resultCount, sponsoredFiltered: 0, totalSeen: h.resultCount, results: h.results.slice(0, 10).map((r) => ({ rank: r.rank, title: r.title, url: r.url, host: r.host, snippet: r.snippet })) }; }
      const o = await B.openBrowser({ storageKey: ctx?.storageKey, front: false });
      if (!o.ok) return o;
      const r = await B.search(a.query, { engine: a.engine || 'duckduckgo' });
      // Surface AFTER the page loads, so the user sees results, not a blank tab.
      if (r) r.broughtForward = await B.showBrowser(ctx?.storageKey);
      return r;
    },
    verify: async (_a, result) => {
      const n = result?.resultCount || 0;
      return { verified: n > 0, evidence: `${n} usable results (${result?.sponsoredFiltered || 0} adverts filtered)` };
    },
  },

  browser_open_result: {
    id: 'browser_open_result',
    description: 'Open the Nth useful search result (1 = the first real result, adverts excluded).',
    schema: {
      type: 'object',
      properties: { index: { type: 'integer', description: '1-based rank among useful results' } },
      required: ['index'],
    },
    effect: EFFECT.INFORMATIONAL,
    confirm: false,
    timeoutMs: 30_000,
    retries: 1,
    // ctx.world.lastResults lets a reference outlive the page it came from.
    handler: (a, ctx) => B.openResult(a.index, ctx?.world?.lastResults || null),
    // THE strongest verification in the product: did we land where we meant to?
    verify: async (_a, result) => {
      if (!result?.ok) return { verified: false, evidence: result?.error || 'no result' };
      const want = String(result?.intended?.url || '');
      const got = String(result?.landed?.url || '');
      const same = sameDestination(want, got);
      return {
        verified: same,
        evidence: same ? `landed on intended URL ${got}` : `intended ${want} but landed ${got}`,
      };
    },
  },

  browser_navigate: {
    id: 'browser_navigate',
    description: 'Go to a specific URL in Sammy\'s browser.',
    schema: {
      type: 'object',
      properties: { url: { type: 'string', maxLength: 2000 } },
      required: ['url'],
    },
    effect: EFFECT.INFORMATIONAL,
    confirm: false,
    timeoutMs: 30_000,
    retries: 1,
    handler: async (a, ctx) => {
      const o = await B.openBrowser({ storageKey: ctx?.storageKey, front: false });
      if (!o.ok) return o;
      const r = await B.navigate(a.url);
      if (r?.ok) r.broughtForward = await B.showBrowser(ctx?.storageKey);
      return r;
    },
    verify: async (a, result) => {
      const got = String(result?.url || '');
      let sameHost = false;
      try { sameHost = new URL(got).hostname === new URL(a.url).hostname; } catch { /* bad url */ }
      return { verified: Boolean(got) && sameHost, evidence: got ? `now on ${got}` : 'no page' };
    },
  },

  browser_read_page: {
    id: 'browser_read_page',
    description: 'Read the page: headings, links, text, and numbered controls ("#3").',
    schema: { type: 'object', properties: {}, required: [] },
    effect: EFFECT.INFORMATIONAL,
    confirm: false,
    timeoutMs: 20_000,
    retries: 1,
    handler: () => B.readPage(),
    // Evidence names the page and says how much was read. `read ""` — which is
    // what an empty document.title produced — told the reader nothing and sent
    // the model back to re-navigate.
    verify: async (_a, result) => ({
      verified: Boolean(result?.ok && (result.text || result.headings?.length)),
      evidence: result?.ok
        ? `read "${String(result.pageName || 'untitled').slice(0, 70)}" — ${String(result.text || '').length} chars`
        : 'page unreadable',
    }),
  },

  browser_click: {
    id: 'browser_click',
    description: 'Click by visible text, CSS selector, or "#n" (numbered controls from browser_read_page).',
    schema: {
      type: 'object',
      properties: { target: { type: 'string', maxLength: 300, description: 'Visible text or CSS selector' } },
      required: ['target'],
    },
    effect: EFFECT.LOCAL_REVERSIBLE,
    confirm: false,
    timeoutMs: 20_000,
    retries: 1,
    handler: (a) => B.click(a.target),
    // Phase 4: the click reads the page before and after. A visible change is verified, with the effect as evidence; no visible
    // change is UNKNOWN ("no visible change"), never SUCCESS — a click can legitimately change nothing observable.
    verify: async (_a, r) => verifyFromEffect(r),
  },

  browser_type: {
    id: 'browser_type',
    description: 'Type text into a field on the page, optionally submitting it.',
    schema: {
      type: 'object',
      properties: {
        target: { type: 'string', maxLength: 300 },
        text: { type: 'string', maxLength: 2000 },
        submit: { type: 'boolean' },
      },
      required: ['target', 'text'],
    },
    effect: EFFECT.LOCAL_REVERSIBLE,
    confirm: false,
    timeoutMs: 35_000,
    retries: 1,
    handler: (a) => B.type(a.target, a.text, Boolean(a.submit)),
    // A submit that goes nowhere is the failure worth catching: it used to be
    // reported "ok / unknown" while the browser sat on the same page.
    verify: async (a, r) => {
      if (!a.submit) return { verified: Boolean(r?.ok), evidence: `text entered in the "${r?.into || a.target}" field` };
      return r?.navigated
        ? { verified: true, evidence: `submitted — now on ${r.url}` }
        : r?.changed
          ? { verified: true, evidence: `submitted — ${r.effect}` }
          : { verified: false, evidence: `typed into "${r?.into || a.target}" but the page did not change after submitting (still ${r?.url})` };
    },
  },

  browser_back: {
    id: 'browser_back',
    description: 'Go back to the previous page.',
    schema: { type: 'object', properties: {}, required: [] },
    effect: EFFECT.INFORMATIONAL,
    confirm: false,
    timeoutMs: 15_000,
    retries: 1,
    handler: () => B.back(),
    verify: async (_a, r) => ({ verified: Boolean(r?.url), evidence: r?.url ? `back on ${r.url}` : 'no page' }),
  },

  browser_extract: {
    id: 'browser_extract',
    description: 'Extract the text of a specific part of the page using a CSS selector.',
    schema: {
      type: 'object',
      properties: { selector: { type: 'string', maxLength: 300 } },
      required: ['selector'],
    },
    effect: EFFECT.INFORMATIONAL,
    confirm: false,
    timeoutMs: 20_000,
    retries: 1,
    handler: (a) => B.extract(a.selector),
    verify: async (_a, r) => ({ verified: Boolean(r?.chars), evidence: `${r?.chars || 0} characters` }),
  },

  browser_tabs: {
    id: 'browser_tabs',
    description: 'List the tabs currently open in Sammy\'s browser.',
    schema: { type: 'object', properties: {}, required: [] },
    effect: EFFECT.INFORMATIONAL,
    confirm: false,
    timeoutMs: 15_000,
    retries: 1,
    handler: () => B.tabs(),
    verify: null,
  },

  // ── Live data — direct APIs, not a web search ─────────────────────────────
  // Weather, location, live sports, crypto/stock/forex prices, headlines.
  // These are REAL cached API calls (Open-Meteo, ip-api, SportMonks, CoinGecko),
  // not a browser search — faster, and the reason a live cricket score is
  // reachable at all instead of falling back to "I don't have that tool".
  live_data: {
    id: 'live_data',
    description: 'Get real live data directly: weather, your (or a named place\'s) location, live cricket/sports scores, crypto/stock/forex prices, or news headlines. Use this INSTEAD of searching the web for anything in this list — it is a direct, faster, more reliable source.',
    schema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['location', 'weather', 'cricket', 'sports', 'crypto', 'stock', 'forex', 'news'] },
        place: { type: 'string', maxLength: 100, description: 'A named place, if the user asked about somewhere other than where they are' },
        query: { type: 'string', maxLength: 100, description: 'Symbol/company for stock, coin ids comma-separated for crypto, "BASE/QUOTE" for forex' },
        category: { type: 'string', maxLength: 40, description: 'For news only, when the user names a topic — e.g. "technology", "sports", "business", "politics", "science", "world", "entertainment". Omit for a general headline feed.' },
      },
      required: ['kind'],
    },
    effect: EFFECT.INFORMATIONAL,
    confirm: false,
    timeoutMs: 15_000,
    retries: 1,
    handler: (a, ctx) => cachedLive(a, (x) => LD.getLiveData({ ...x, ip: ctx?.requestIp })),
    verify: async (_a, r) => ({
      verified: Boolean(r?.ok),
      evidence: r?.ok ? (r.note || 'live data returned') : (r?.error || 'no data'),
    }),
  },

  // ── Modes (§ user-created automations) ────────────────────────────────────
  //
  // BUG FOUND (2026-08-28): agent/scenes.js has get/set/list/delete for saved
  // "modes" (Settings → Modes), and the UI's "Run" button has sent "Run my X
  // mode" as a goal since the feature shipped — but getScene()/sceneNames()
  // were never called anywhere outside a comment. There was no tool that
  // could look a mode up, so "running" one meant asking a model to guess at
  // steps it had never been shown. This tool closes that gap: it returns the
  // mode's real, saved steps; the model then carries each one out with its
  // OWN tools (computer_open_app, browser_open, ...), the same way it would
  // for any other multi-step goal — no bespoke free-text executor needed.
  run_mode: {
    id: 'run_mode',
    description: 'Look up a saved "mode" (a named sequence of steps the user configured in Settings → Modes) by name. Returns its real steps — then carry out EACH ONE using your other tools, in order, exactly as if the user had asked for each step directly. Do not just report the steps back; actually do them.',
    schema: {
      type: 'object',
      properties: { name: { type: 'string', maxLength: 80, description: 'The mode name, as the user said it' } },
      required: ['name'],
    },
    effect: EFFECT.INFORMATIONAL,
    confirm: false,
    timeoutMs: 5_000,
    retries: 1,
    handler: async (a) => {
      const { getScene, sceneNames } = await import('../scenes.js');
      const s = getScene(a.name);
      if (!s) return { ok: false, error: `no mode named "${a.name}"`, knownModes: sceneNames() };
      const steps = [];
      if (Array.isArray(s.steps)) steps.push(...s.steps);
      if (s.apps?.length) steps.push(...s.apps.map((app) => `open ${app}`));
      if (s.volume != null) steps.push(`set system volume to ${s.volume}%`);
      if (s.music) steps.push(`play "${s.music}"${s.musicService ? ' on ' + s.musicService : ''}`);
      if (!steps.length) return { ok: false, error: `mode "${a.name}" has no steps configured yet` };
      return { ok: true, name: a.name, steps };
    },
    verify: async (_a, r) => ({
      verified: Boolean(r?.ok),
      evidence: r?.ok ? `mode "${r.name}" has ${r.steps.length} step(s) to carry out` : (r?.error || 'mode not found'),
    }),
  },

  // ── Research (§11) — the freshness-aware one ──────────────────────────────
  research_topic: {
    id: 'research_topic',
    description: 'Research ONE topic across several real web sources at once. Returns each source with its PUBLICATION DATE, whether it is current, and a list of EVERY link the search turned up (read or not) for the user to open later. Call this ONCE PER THING being researched — for "compare X and Y", call it once for X and once for Y (each with its own focused question), never with a single combined query, then write the comparison yourself from both results. Ask for more sources (up to 12) when the user wants real depth ("full"/"deep"/"thorough" research), not the default.',
    schema: {
      type: 'object',
      properties: {
        question: { type: 'string', maxLength: 400, description: "The research question, about ONE subject, in the user's own terms — never a combined 'X vs Y' query" },
        sources: { type: 'integer', description: 'How many sources to actually open and read, 1-12. Default 3 for a quick fact; use 8-12 for "deep"/"full"/"thorough" research. More is slower — each source is a real page load.' },
      },
      required: ['question'],
    },
    effect: EFFECT.INFORMATIONAL,
    confirm: false,
    timeoutMs: 240_000,
    retries: 1,
    // Ceiling raised 3 -> 12 live, 2026-08-27: the model's own requested depth
    // now actually reaches research.js instead of being silently flattened to
    // 3 — that flattening is exactly why "full deep research" always came back
    // as three search-result snippets no matter how the request was phrased.
    handler: (a, ctx) => cachedResearch(a.question, {
      sources: Math.min(12, Math.max(1, Number(a.sources) || 3)),
      signal: ctx?.signal,
      storageKey: ctx?.storageKey,
      noBrowser: Boolean(ctx?.noBrowser),   // answer-only question: plain HTTP, never Sammy Browser (agent/v3/answerIntent.js)
    }, (q, o) => R.researchTopic(q, o)),
    // Verified on EVIDENCE GATHERED, not on "the function returned". A research
    // call that opened nothing has failed, however cleanly it exited.
    verify: async (_a, r) => {
      const n = r?.sourcesRead || 0;
      const cur = r?.sourcesCurrent || 0;
      const found = r?.totalFound || n;
      return {
        verified: n > 0,
        evidence: n
          ? `read ${n} of ${found} found source(s), ${cur} confirmed current (today is ${r.today})`
          : 'no readable sources',
      };
    },
  },

  // ── Computer control (capability groups B, D, G) ──────────────────────────
  // These wrap the proven Windows automation in agent/actionEngine.js. What is
  // new is that each one OBSERVES afterwards: "I opened Notepad" has to mean a
  // Notepad window was subsequently seen to exist.
  computer_open_app: {
    id: 'computer_open_app',
    description: 'Open an application on the user\'s computer (e.g. Notepad, VS Code, Explorer, Calculator).',
    schema: {
      type: 'object',
      properties: { name: { type: 'string', maxLength: 100, description: 'The application name, as a person would say it' } },
      required: ['name'],
    },
    effect: EFFECT.LOCAL_REVERSIBLE,
    confirm: false,
    timeoutMs: 30_000,
    retries: 1,
    handler: (a, ctx) => C.openApp(a.name, { storageKey: ctx?.storageKey || 'local' }),
    // Evidence is a WINDOW, not an exit code. A launcher that returns without
    // throwing has proved nothing — the app can still crash on startup.
    verify: async (a, result) => ({
      verified: Boolean(result?.windowFound),
      evidence: result?.windowFound
        ? `window observed: "${result.window?.title}" (${result.window?.process})`
        : `launched "${a.name}" but no matching window appeared`,
    }),
  },

  computer_list_windows: {
    id: 'computer_list_windows',
    description: 'List the windows currently open on the user\'s computer.',
    schema: { type: 'object', properties: {}, required: [] },
    effect: EFFECT.OBSERVE_PRIVATE,
    confirm: false,
    timeoutMs: 20_000,
    retries: 1,
    handler: () => C.windows(),
    verify: async (_a, r) => ({ verified: Boolean(r?.ok), evidence: `${r?.count || 0} windows open` }),
  },

  computer_focus_window: {
    id: 'computer_focus_window',
    description: 'Bring a window to the front by (part of) its title.',
    schema: {
      type: 'object',
      properties: { title: { type: 'string', maxLength: 200 } },
      required: ['title'],
    },
    effect: EFFECT.LOCAL_REVERSIBLE,
    confirm: false,
    timeoutMs: 20_000,
    retries: 1,
    handler: (a) => C.focusWindow(a.title),
    verify: async (a, r) => {
      const want = String(a.title || '').toLowerCase();
      const got = String(r?.foreground || '').toLowerCase();
      const ok = Boolean(got) && got.includes(want);
      return { verified: ok, evidence: ok ? `foreground is now "${r.foreground}"` : `foreground is "${r?.foreground}"` };
    },
  },

  computer_look_at_screen: {
    id: 'computer_look_at_screen',
    description: 'Look at the screen and describe what is visible. Use ONLY when structured state (a web page or a window list) cannot answer the question — for example a canvas, a video, or an image-only dialog.',
    schema: {
      type: 'object',
      properties: { question: { type: 'string', maxLength: 300, description: 'What you want to know about the screen' } },
      required: [],
    },
    effect: EFFECT.OBSERVE_PRIVATE,
    confirm: false,
    timeoutMs: 45_000,
    retries: 1,
    handler: (a) => C.describe(a.question),
    // Vision output is a model's DESCRIPTION of pixels. There is no second
    // source to check it against, so it is reported UNKNOWN by design rather
    // than dressed up as verified fact.
    verify: null,
  },

  // ── Reminders / schedule ──────────────────────────────────────────────────
  //
  // GAP FOUND (2026-08-29): "remind me to call Rahul at 6pm" worked through the
  // OLD /api/chat engine (its set_alarm action mirrors into the dashboard list
  // via createSammyAlarm) but the v3 loop — which the UI now actually routes
  // through — had no reminder tool at all. So the panel's own empty state told
  // users to "Ask Sammy in chat", and asking did nothing: the model had no way
  // to write a reminder, so it either said it had (a fabricated success) or
  // said it couldn't. Same class as run_mode and the guardian gap: a real
  // feature the new engine simply could not see. Now it writes through the
  // SAME core/alarmStore.js the old path uses, so both engines produce one
  // list, not two.
  //
  // HONEST SCOPE (mirrored in core/alarmStore.js's header): this creates the
  // in-app reminder — Schedule/Reminders shows it and Sammy rings it while the
  // app is open. It does NOT register the Windows Scheduled Task that also
  // beeps with the app closed; that lives in the old set_alarm action and is
  // not reachable from here yet. The description below says so plainly rather
  // than letting the model imply a guarantee this path cannot make.
  create_reminder: {
    id: 'create_reminder',
    description: "Create a reminder or scheduled item for the user — use this whenever they ask to be reminded of something, or to put something on their schedule (\"remind me to call Rahul at 6pm\", \"wake me at 7am\", \"put gym at 6\"). It appears in their Schedule and Reminders panels. `at` MUST be a full local date-time you compute yourself from today's date (given at the top of these instructions) — never a relative phrase. Works while Sammy is open; it does not set an operating-system alarm that rings with Sammy closed, so do not promise that.",
    schema: {
      type: 'object',
      properties: {
        at: {
          type: 'string',
          maxLength: 40,
          description: 'Local date-time, "YYYY-MM-DDTHH:MM" (24-hour, NO timezone suffix — it is the user\'s own clock). Compute it from today\'s date: "6pm" today, "tomorrow 7am", etc.',
        },
        label: { type: 'string', maxLength: 200, description: 'What the reminder is for, in the user\'s own words' },
      },
      required: ['at', 'label'],
    },
    effect: EFFECT.LOCAL_REVERSIBLE,
    confirm: false,
    timeoutMs: 10_000,
    retries: 1,
    handler: async (a, ctx) => {
      const { createSammyAlarm } = await import('../../core/alarmStore.js');
      const raw = String(a.at || '').trim();
      // Reject a timezone-suffixed value rather than silently shifting the
      // user's 6pm into UTC — a reminder that fires 5.5h early is worse than
      // one that honestly refused.
      if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(raw)) {
        return { ok: false, error: 'give the time on the user\'s own clock, with no timezone suffix (e.g. 2026-08-29T18:00)' };
      }
      const at = new Date(raw);
      if (!Number.isFinite(at.getTime())) return { ok: false, error: `could not read "${raw}" as a date-time` };
      // A reminder in the past never fires; saying so beats saving a dud.
      if (at.getTime() < Date.now() - 60_000) {
        return { ok: false, error: `${at.toLocaleString()} is in the past — ask the user which day they meant` };
      }
      await createSammyAlarm(ctx?.storageKey, at, String(a.label || '').trim());
      return { ok: true, at: at.toISOString(), when: at.toLocaleString(), label: a.label };
    },
    // Verified by READING THE LIST BACK — "createSammyAlarm resolved" is not
    // the same fact as "the reminder is in the store the panel reads".
    verify: async (_a, r, ctx) => {
      if (!r?.ok) return { verified: false, evidence: r?.error || 'not created' };
      const { listAlarms } = await import('../../core/alarmStore.js');
      const list = await listAlarms(ctx?.storageKey).catch(() => []);
      const hit = list.find((x) => x.at === r.at && !x.dismissed);
      return {
        verified: Boolean(hit),
        evidence: hit ? `reminder saved and read back: "${hit.label || '(no label)'}" at ${r.when}` : 'not found in the reminder list after saving',
      };
    },
  },

  // ── Memory (§11) ──────────────────────────────────────────────────────────
  // Every call is scoped by storageKey, which is what keeps one user's memory
  // out of another user's context. The key comes from ctx (the authenticated
  // actor), never from the model — a model-supplied storage key would be a
  // cross-user read waiting to happen.
  memory_remember: {
    id: 'memory_remember',
    description: 'Remember a durable fact about the user or their work, so it is available in later conversations.',
    schema: {
      type: 'object',
      properties: { fact: { type: 'string', maxLength: 500, description: 'The fact, in plain language' } },
      required: ['fact'],
    },
    effect: EFFECT.LOCAL_REVERSIBLE,
    confirm: false,
    timeoutMs: 10_000,
    retries: 1,
    handler: async (a, ctx) => {
      const { saveFact } = await import('../../memory/memoryManager.js');
      await saveFact(ctx?.storageKey || 'local', a.fact, { source: 'v3_mission', confidence: 1.0 });
      return { ok: true, remembered: a.fact };
    },
    // Verified by READING IT BACK. "saveFact() returned" is not "the fact is
    // retrievable", and §9 is explicit that those are different claims.
    //
    // BUT NOT BY EXACT STRING. saveFact() deliberately does not always append
    // the literal text: an exact repeat REINFORCES the existing fact, a
    // semantic match of the same polarity reinforces THAT one, and a correction
    // SUPERSEDES it with new text. All three are successful saves in which the
    // verbatim string is absent by design. Looking only for the literal text
    // reported "fact not found after save" for memory that had worked perfectly
    // — a false failure, which teaches the user to distrust a working feature.
    //
    // So the question asked here is the honest one: is this knowledge now in
    // memory? Exact match, or evidence recorded for it, or a stored fact that
    // shares this one's distinctive words.
    verify: async (a, _r, ctx) => {
      const key = ctx?.storageKey;
      try {
        const { getLearnedFacts, getFactEvidence } = await import('../../memory/memoryManager.js');
        const facts = await getLearnedFacts(key);
        const list = (Array.isArray(facts) ? facts : []).map((f) => String(f?.text || f));
        const fact = String(a.fact || '');

        if (list.some((t) => t.includes(fact.slice(0, 40)))) {
          return { verified: true, evidence: 'fact read back from storage' };
        }
        const ev = await getFactEvidence(key, fact).catch(() => null);
        if (ev) return { verified: true, evidence: `stored with evidence (confidence ${ev.confidence ?? '?'})` };

        // Content overlap: short/common words carry no identity, so they are
        // dropped before comparing.
        const STOP = new Set(['the', 'and', 'that', 'this', 'with', 'user', 'their', 'from', 'have', 'about', 'prefers', 'preference']);
        const words = (s) => new Set(String(s).toLowerCase().match(/[a-z][a-z']{3,}/g)?.filter((w) => !STOP.has(w)) || []);
        const want = words(fact);
        if (want.size) {
          const hit = list.find((t) => {
            const got = words(t);
            let shared = 0;
            for (const w of want) if (got.has(w)) shared++;
            return shared >= Math.min(2, want.size);
          });
          if (hit) return { verified: true, evidence: `already known, stored as “${hit.slice(0, 60)}”` };
        }
        return { verified: false, evidence: 'nothing matching this was in memory afterwards' };
      } catch (e) {
        return { verified: false, evidence: 'could not read memory back: ' + String(e?.message || e) };
      }
    },
  },

  memory_recall: {
    id: 'memory_recall',
    description: 'Recall what Sammy already knows about the user.',
    schema: { type: 'object', properties: {}, required: [] },
    effect: EFFECT.INFORMATIONAL,
    confirm: false,
    timeoutMs: 10_000,
    retries: 1,
    handler: async (_a, ctx) => {
      const { getLearnedFacts } = await import('../../memory/memoryManager.js');
      const facts = await getLearnedFacts(ctx?.storageKey || 'local');
      const list = (Array.isArray(facts) ? facts : []).map((f) => String(f?.text || f)).slice(0, 40);
      return { ok: true, count: list.length, facts: list };
    },
    verify: null,
  },

  // ── Files, documents, desktop input, browser tabs, shell ──────────────────
  // Defined in toolsExtra.js; same contract, same registry.
  ...EXTRA_TOOLS,
  ...LANE_D_TOOLS,
  ...UIA_TOOLS,
  ...GATEWAY_TOOLS,
  ...MEDIA_TOOLS,
  ...SEE_TOOLS,
  ...LANE_A_TOOLS,
  ...LANE_C_TOOLS,
  ...LANE_E_TOOLS,
  ...LANE_L_TOOLS,
  ...LANE_N_TOOLS,
  ...LANE_F_TOOLS,
  ...COMPANION_TOOLS,
  ...PROACTIVE_TOOLS,

  // ── The reporting tool ────────────────────────────────────────────────────
  // The loop ends when the model calls this. Making the final answer a TOOL
  // rather than "whatever prose came back" means completion is an explicit,
  // observable decision instead of an inference about the absence of tool calls.
  finish: {
    id: 'finish',
    description: 'Finish the mission and report to the user. Call this when the goal is achieved OR when you cannot proceed. Be honest about anything that failed.',
    schema: {
      type: 'object',
      properties: {
        summary: { type: 'string', maxLength: 4000, description: 'What you did and what you found, in plain language' },
        succeeded: { type: 'boolean', description: 'true only if the goal was genuinely achieved' },
      },
      required: ['summary', 'succeeded'],
    },
    effect: EFFECT.INFORMATIONAL,
    confirm: false,
    timeoutMs: 5_000,
    retries: 0,
    terminal: true,
    handler: (a) => ({ ok: true, summary: a.summary, succeeded: Boolean(a.succeeded) }),
    verify: null,
  },
};

/** OpenAI-shape schema for one tool. */
function toolSchema(t) {
  return {
    type: 'function',
    function: { name: t.id, description: t.description, parameters: t.schema },
  };
}
// What the MODEL is shown is a slimmer copy (Phase 3); TOOLS[id].schema stays whole and still does the validating.
const modelSchema = (t) => slimTool(toolSchema(t));

/**
 * The tools the model is allowed to see this turn.
 *
 * `denied` is returned rather than silently dropped so the mission log can show
 * WHY a capability was unavailable — a tool missing without explanation is
 * indistinguishable from a tool that is broken.
 */
export function toolsFor({ allow = null, deny = [] } = {}) {
  const offered = [];
  const denied = [];
  for (const t of Object.values(TOOLS)) {
    if (deny.includes(t.id)) { denied.push({ id: t.id, why: 'denied_by_policy' }); continue; }
    if (allow && !allow.includes(t.id)) { denied.push({ id: t.id, why: 'not_in_allowlist' }); continue; }
    offered.push(modelSchema(t));
  }
  return { tools: offered, denied };
}

export function getTool(id) { return TOOLS[id] || null; }
export function toolIds() { return Object.keys(TOOLS); }
