// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/mission.js — THE CORE AGENT LOOP.
//
//   UNDERSTAND → PLAN → ACT → OBSERVE → VERIFY → RECOVER → REPORT
//
// This is the loop the build directive asks for, and the thing that makes Sammy
// an agent rather than a chat window with a command parser.
//
// ── WHAT MAKES IT DIFFERENT FROM THE OLD PATH ───────────────────────────────
//
// The previous architecture was: model emits English → regex matches English →
// action runs. Three things were wrong with that and all three are fixed here:
//
//   1. The model now emits a TYPED TOOL CALL. There is no English to parse.
//   2. Every call is VALIDATED against a schema and then passed through the
//      deterministic policy engine before anything executes. The model proposes;
//      core/policyEngine.js disposes. The model is never the authority.
//   3. A tool that returns is not a tool that WORKED. Each step re-observes and
//      verifies against intent, and an unverifiable outcome is reported UNKNOWN.
//
// ── WORLD STATE (§8) ────────────────────────────────────────────────────────
//
// The mission carries explicit state — goal, plan, steps, current URL, entities
// seen, evidence, failures. This is what makes "open the second one" and
// "go back" mean something without a single regex.
//
// ── CANCELLATION (§23) ──────────────────────────────────────────────────────
//
// One AbortController per mission, checked before every model call, before every
// tool execution and inside every fetch. A cancelled mission stops before its
// next side effect, not after it.
//
// ── HONESTY (§0) ────────────────────────────────────────────────────────────
//
// Nothing here fabricates. A step that could not be verified is UNKNOWN. A
// mission that ran out of steps says so. A model outage is reported as an
// outage. The report is assembled from recorded evidence, not from the model's
// own claim that it succeeded.
// ─────────────────────────────────────────────────────────────────────────────

import { randomUUID } from 'crypto';
import { structuredTurn, toolResultMessage, structuredAvailableFor, MODELS, premiumModelFor } from './llm.js';
import { compactForMission, estimateTokens } from './compact.js';
import { finishGate, openItems, autoTick } from './plan.js';
import { TOOLS, getTool, toolsFor, validateArgs } from './toolRegistry.js';
import { buildContext, rememberTurn } from './convo.js';
import { selectTools, everydayToolNames } from './toolSelect.js';
import { answerPrompt } from './answerIntent.js';
import { predictIntent } from './learn/intentModel.js';
import { composePrompt } from './prompt.js';
import { decide as policyDecide, DECISION } from '../../core/policyEngine.js';
import { EFFECT } from '../../core/risk.js';
import { observe as observeUntrusted, SOURCE } from '../../core/trustBoundary.js';
import { hasGrant } from '../../core/permissions.js';
import { resolveActor } from './identity.js';
import { todayContext, freshnessIntent, pageDates, assessSource, freshnessNote } from './temporal.js';
import { saveMission } from '../../core/missionStore.js';
import { knownFolders, workspaceDir } from './files.js';
import { getMode, withheldIn, blockedInObserve, autonomousAllows, MODE_PROMPT } from './modes.js';
import { userAskedFor } from './systemActions.js';
import { resolveTarget as resolveDocTarget } from './artifacts.js';
import { recallRecipes, recipePrompt, learnFromMission } from './recipes.js';
import { retrieveSkills, skillsPrompt, skillsEvent, shouldDraft, buildDraft, writeLearnedDraft, loadSkills } from './skills.js';
import { rulesFor, rulesPrompt, rulesEvent } from './userRules.js';
import { auditFinish, MEDIA_PROBE } from './claimCheck.js';
import { finalVerify, defaultProbes as endStateProbes, answerProduced, answerTextOf, ANSWER_TOOLS } from './finalCheck.js';
import { runThinker, thinkingBlock, shouldRethink, steerCall, MAX_THINKER_CALLS } from './thinker.js';
import { criticReview } from './critic.js';
import { nextStepChip } from '../../brain/proactive.js';
import { isOpen as browserIsOpen } from './browser.js';
import { cdpEvaluate } from '../computer/cdpAutomation.js';
import { checkLoginWall, LOGIN_CHECK_AFTER } from './loginWall.js';
import { runUnstuck, cdpPage, isStuckStep, UNSTUCK_AFTER, MAX_LADDER_RUNS, DEFAULT_BUDGET as UNSTUCK_BUDGET } from './unstuck.js';
import { moneyCallCheck, moneyPageCheck, paymentCard, PAGE_ACTING, MONEY_CHECK_AFTER } from './moneyGate.js';
const LOGIN_WAIT_MS = Number(process.env.SAMMY_LOGIN_WAIT_MS) || 15 * 60_000;   // how long a parked mission waits for a login

// Sammy's own browser only; poll briefly because players start a beat after the click.
async function probeMedia() {
  if (!(await browserIsOpen().catch(() => false))) return { readable: false };
  let m = null;
  for (let i = 0; i < 4; i++) {
    m = await cdpEvaluate(MEDIA_PROBE);
    if (m?.playing) return m;
    await new Promise((r) => setTimeout(r, 750));
  }
  return m || { readable: false };
}

export const STATE = Object.freeze({
  UNDERSTANDING: 'understanding',
  PLANNING: 'planning',
  ACTING: 'acting',
  OBSERVING: 'observing',
  VERIFYING: 'verifying',
  RECOVERING: 'recovering',
  AWAITING_CONFIRMATION: 'awaiting_confirmation',
  AWAITING_USER: 'awaiting_user',     // Phase 9: parked until the user logs in and presses Continue
  PAUSED: 'paused',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
});

// A mission that never ends is worse than one that fails. 14 steps is generous
// for the multi-step missions we actually run (search → read → compare → open
// → verify is five) while still being a real ceiling.
// Raised 14 → 24 (2026-11-12): a cross-application mission — research, write a
// document, open it, check it — is legitimately a dozen-plus tool calls.
const MAX_STEPS = Number(process.env.SAMMY_MAX_MISSION_STEPS) || 30;

// How many blank model replies in a row before a mission gives up. Two, because
// one blank is noise (measured: the identical goal succeeded on the next run)
// and three in a row is a real outage worth reporting.
const MAX_EMPTY_TURNS = 2;

const _missions = new Map(); // id -> mission (mission ids are UUIDs — globally unique is fine;
                              // WHO may ask for one back is the part that needs scoping)

// PER-USER ISOLATION (2026-08-27, cross-tenant leak fix): mission ids are
// unguessable UUIDs, but "hard to guess" is not the same as "access
// controlled" — every other read/write in this codebase that touches
// per-user state checks storageKey, and these three did not, which is a real
// leak (read another account's mission, cancel it) the moment this process
// serves more than one account (HOSTED_MODE). storageKey is optional and
// defaults to "don't filter" ONLY for internal callers that already know
// what they're doing (there are none left after this fix — routes.js always
// passes the caller's real storageKey now).
export function getMission(id, storageKey) {
  const m = _missions.get(id);
  if (!m) return null;
  if (storageKey && m.storageKey !== storageKey) return null;
  return m;
}
export function listMissions(storageKey) {
  return [...(_missions.values())]
    .filter((m) => !storageKey || m.storageKey === storageKey)
    .map((m) => ({
      id: m.id, goal: m.goal, state: m.state, steps: m.steps.length,
      startedAt: m.startedAt, endedAt: m.endedAt,
    }));
}

/** Stop a running mission. Propagates to model calls and tool execution. */
export function cancelMission(id, reason = 'user_requested', storageKey) {
  const m = _missions.get(id);
  if (!m) return { ok: false, error: 'unknown_mission' };
  if (storageKey && m.storageKey !== storageKey) return { ok: false, error: 'unknown_mission' }; // not "forbidden" — don't confirm the id exists to a non-owner
  if (m.state === STATE.COMPLETED || m.state === STATE.FAILED) {
    return { ok: false, error: 'already_finished', state: m.state };
  }
  m.cancelReason = reason;
  m.abort.abort();
  return { ok: true, id, state: STATE.CANCELLED };
}

// ── Pause, resume, and answering an approval — WITHOUT restarting ───────────
//
// A mission that needs a yes used to END (state awaiting_confirmation), and the
// UI re-sent the whole goal with confirm:true. Two things were wrong with that:
// every step already done was done AGAIN (a second search, a second file), and
// the yes covered EVERY later action in the rerun, not the one that was asked
// about. An interactive mission now WAITS at the step in question; the answer
// applies to that one call, and the mission carries on from where it stood.
//
// Waiting is in-process (a promise the HTTP routes resolve), so it does not
// survive a server restart — an interrupted mission is reported as interrupted,
// never silently resumed into actions nobody is watching.
const owned = (id, storageKey) => {
  const m = _missions.get(id);
  return m && (!storageKey || m.storageKey === storageKey) ? m : null;
};
const isLive = (m) => !m.endedAt && !m.abort.signal.aborted;

export function pauseMission(id, storageKey) {
  const m = owned(id, storageKey);
  if (!m) return { ok: false, error: 'unknown_mission' };
  if (!isLive(m)) return { ok: false, error: 'not_running', state: m.state };
  m.pauseRequested = true; // honoured at the next safe point, between actions
  return { ok: true, id, pausing: true };
}

export function resumeMission(id, storageKey) {
  const m = owned(id, storageKey);
  if (!m) return { ok: false, error: 'unknown_mission' };
  m.pauseRequested = false;
  if (m._resume) { const r = m._resume; m._resume = null; r(); return { ok: true, id, resumed: true }; }
  return { ok: true, id, resumed: false };
}

/** The user's answer to the approval a mission is waiting on. */
export function decideMission(id, approve, storageKey) {
  const m = owned(id, storageKey);
  if (!m) return { ok: false, error: 'unknown_mission' };
  if (!m._decide) return { ok: false, error: 'nothing_awaiting_approval' };
  const d = m._decide; m._decide = null;
  d(Boolean(approve));
  return { ok: true, id, approved: Boolean(approve) };
}

/** Park until `arm` hands back a resolver that gets called, or the mission is stopped. */
function park(mission, arm, timeoutMs = 0) {
  return new Promise((resolve, reject) => {
    let timer = null;
    const done = (v) => { if (timer) clearTimeout(timer); mission.abort.signal.removeEventListener('abort', onAbort); resolve(v); };
    const onAbort = () => { if (timer) clearTimeout(timer); reject(new CancelledError()); };
    if (mission.abort.signal.aborted) return onAbort();
    mission.abort.signal.addEventListener('abort', onAbort, { once: true });
    arm(done);
    if (timeoutMs > 0) timer = setTimeout(() => done(undefined), timeoutMs);
  });
}

async function pausePoint(mission, emit) {
  if (!mission.pauseRequested) return;
  const before = mission.state;
  mission.state = STATE.PAUSED;
  emit('paused', { step: mission.steps.length });
  await park(mission, (done) => { mission._resume = done; });
  mission.state = before;
  emit('resumed', { step: mission.steps.length });
}

// The system prompt is BUILT per mission, not a constant, because two things in
// it change per run and both matter:
//
//   TODAY'S DATE — a model with no date in context assumes its training cutoff
//   is the present. That is precisely how a 2024 article gets presented as
//   current in 2026, and no amount of tooling fixes it if the model believes
//   2024 IS now.
//
//   FRESHNESS REQUIREMENT — computed deterministically from the goal, so the
//   instruction to check dates is present exactly when it applies, rather than
//   being generic advice the model can reasonably ignore.
/**
 * Pure: a mission going round in circles. Found live (Audit 2): "find my resume pdf" spent 30 steps alternating file_search and
 * file_list; "who won the last IPL final" spent 28 scrolling and re-reading one page. When the last REPEAT_WINDOW steps use at most
 * 3 different tools, tell the model once (and again only after another full window) to stop and either answer or change approach.
 */
export const REPEAT_WINDOW = 12;
export function repeatNudge(steps = [], lastNudgeAt = 0) {
  if (steps.length < REPEAT_WINDOW || steps.length - lastNudgeAt < REPEAT_WINDOW) return null;
  const win = steps.slice(-REPEAT_WINDOW).map((s) => s.tool);
  const kinds = new Set(win);
  if (kinds.size > 3 || kinds.has('finish') || kinds.has('wait') || kinds.has('plan')) return null;   // waiting / re-planning is deliberate
  return `[Sammy] Your last ${REPEAT_WINDOW} steps only used ${[...kinds].join(', ')}, so you are going round in circles. Do not call them again the same way. ` +
    'Either finish now with what you already found (say honestly what is missing, e.g. "I could not find a file named like that"), or try a clearly different approach.';
}

/** Pure: after a nudge, REPEAT_AFTER more steps using only the same tools = still circling → the mission should stop. */
export const REPEAT_AFTER = 6;
export function repeatStop(steps = [], lastNudgeAt = 0, kinds = null) {
  if (!lastNudgeAt || !kinds?.size || steps.length - lastNudgeAt < REPEAT_AFTER) return false;
  return steps.slice(lastNudgeAt).every((s) => kinds.has(s.tool));
}

/** Pure: which site a request is about (for playbooks and taught rules). Exported for tests. */
export function siteForGoal(goal, context = '') {
  const URL_RE = /https?:\/\/[^\s"'<>)\]]+/;
  const own = String(goal || '').match(URL_RE); if (own) return own[0];
  if (!/\b(this|it|here|that|these|current|the page|this page|on screen)\b/i.test(String(goal || ''))) return '';
  const showing = String(context || '').match(/The browser is showing: .*? — (https?:\/\/[^\s"'<>)\]]+)/);
  return showing ? showing[1] : '';
}

/**
 * Does this request need the visible browser? Only when it names a site/URL, asks to open/show/watch/buy/book, or works on what
 * the browser is already showing. Otherwise any facts it needs come from research_topic/live_data over plain HTTP. Pure.
 */
const SITE_NAMES = 'amazon|flipkart|youtube|google|gmail|instagram|insta|facebook|twitter|linkedin|github|netflix|hotstar|spotify|swiggy|zomato|myntra|irctc|makemytrip|bookmyshow|dominos|wikipedia|maps|whatsapp web|reddit|chatgpt';
const WANTS_BROWSER_RE = new RegExp(`\\b(?:open|show|visit|go ?to|browse|watch|play|stream|website|site|web ?page|page|tab|book (?:an? |the |my |me |tickets?|flights?|trains?|cabs?|hotels?|tables?|rooms?|seats?)|buy|order|cart|checkout|login|log ?in|sign ?in|sign ?up|download|upload|click|fill|form|scroll|screenshot|${SITE_NAMES})\\b|https?:|www\\.|\\.(?:com|in|org|net|io)\\b`, 'i');
export function wantsBrowser(goal, context = '') {
  return WANTS_BROWSER_RE.test(String(goal || '')) || /The browser is showing:/.test(String(context || ''));
}

function buildSystemPrompt(goal, mode = 'assist', context = '', wide = false) {
  const today = todayContext();
  const intent = freshnessIntent(goal);
  const freshBlock = intent.needsFresh ? `

THIS QUESTION NEEDS CURRENT INFORMATION (${intent.level}: ${intent.why})
- Today is ${today.human}. Your training data is NOT current — the web is.
- Use research_topic. It returns each source's PUBLICATION DATE.
- Before you state a fact as current, check the date of the source it came from.
- If a source is from a previous year, SAY SO. Never present an old article's
  recommendations as today's. An honest "the most recent source I found is from
  ${today.year - 1}" is a good answer; a confident stale one is a failure.` : '';

  // "For small things it opens Google, it feels very bad": facts a task needs are fetched silently unless the user asked to SEE a site.
  const quiet = wantsBrowser(goal, context) ? '' :'\n- Facts this task needs: research_topic / live_data (silent, no window). Do not open the browser just to look something up.';
  const kf = knownFolders();
  const places = `Workspace (where you save things by default): ${workspaceDir()}
Desktop: ${kf.desktop}
Documents: ${kf.documents}
Downloads: ${kf.downloads}`;
  return composePrompt({ goal, context, wide, today: `${today.human} (${today.iso}), local time ${today.time}`, places, freshBlock: freshBlock + quiet, modePrompt: MODE_PROMPT[mode] || '' });
}

// (the planner instructions now live in prompt.js, composed in sections per request)

/**
 * Run a mission to completion.
 *
 * @param {object} o
 * @param {string} o.goal            the user's request, in their words
 * @param {function} [o.onEvent]     (event) => void — streams progress to the UI
 * @param {object} [o.actor]         { storageKey, authMode } for policy decisions
 * @param {boolean} [o.confirmed]    a real human yes already happened this turn
 * @param {string[]} [o.allowTools]
 */
export async function runMission(o = {}) {
  const goal = String(o.goal || '').trim();
  // One canonical identity for the whole mission. Never a bare 'local'.
  const actor = resolveActor(o.actor);
  const mission = {
    id: randomUUID(),
    goal,
    storageKey: actor.storageKey, // whose mission this is — see getMission/listMissions/cancelMission
    state: STATE.UNDERSTANDING,
    steps: [],
    startedAt: Date.now(),
    endedAt: null,
    abort: new AbortController(),
    cancelReason: null,
    // ── WORLD STATE (§8) ──
    requestIp: o.requestIp || '',
    world: {
      browserOpen: false,
      currentUrl: null,
      currentTitle: null,
      lastResults: [],       // entities the user can refer to ("the second one")
      titleByUrl: {},        // url -> human name, so an untitled page still has one
      evidence: [],
      failures: [],
      injectionSignals: [],
      plan: null,            // checklist [{text, done}] set by the `plan` tool for multi-part requests (agent/v3/plan.js)
    },
    report: null,
    modelCalls: 0,
    // An information question (agent/v3/answerIntent.js): answered in words, nothing opened. The route also narrows the tools.
    answerOnly: Boolean(o.answerOnly),
    voice: Boolean(o.voice),
  };
  _missions.set(mission.id, mission);

  const emit = (type, data = {}) => {
    const ev = { type, missionId: mission.id, at: Date.now(), ...data };
    try { o.onEvent?.(ev); } catch { /* a broken listener must not kill a mission */ }
    return ev;
  };

  if (!goal) {
    mission.state = STATE.FAILED;
    mission.report = { succeeded: false, summary: 'No goal was given.' };
    mission.endedAt = Date.now();
    return finalize(mission, emit);
  }
  if (!(await structuredAvailableFor(actor.storageKey))) {     // counts the user's OWN keys (BYOK), not just this machine's environment
    // Honest degraded mode (§30) — no key means no structured planning, and we
    // say that rather than silently falling back to guessing.
    mission.state = STATE.FAILED;
    mission.report = {
      succeeded: false,
      summary: 'I need an AI key before I can plan tasks. Open Settings → Your own API keys and add a free one (Groq, Google Gemini or OpenRouter all have free tiers). It takes about two minutes.',
      blocker: 'no_model',
    };
    mission.endedAt = Date.now();
    return finalize(mission, emit);
  }

  emit('mission_started', { goal, state: mission.state });

  // The user's autonomy mode (Settings). Read once per mission: changing it
  // mid-run applies to the next mission, not to one already under way.
  const mode = o.mode || await getMode(actor.storageKey).catch(() => 'assist');
  mission.mode = mode;
  const { tools, denied } = toolsFor({ allow: o.allowTools || null, deny: withheldIn(mode, TOOLS) });
  if (denied.length) emit('tools_withheld', { denied });
  // An allow-list is enforced where tools RUN, not only in what is offered: found live, answer-only questions still ran
  // browser_search/browser_navigate because the model named tools it remembered and the executor accepted any registered tool.
  if (o.allowTools) mission.permitted = new Set(tools.map((t) => t.function?.name).filter(Boolean));

  // What Sammy learned from doing similar things before (agent/v3/recipes.js).
  const recalled = await recallRecipes(actor.storageKey, goal.split('\n\n[Sammy\'s shared memory')[0]).catch(() => []);
  if (recalled.length) emit('recalled', { recipes: recalled.map((r) => ({ goal: r.goal, score: r.score, steps: r.steps.length })) });
  mission.recalled = recalled.map((r) => r.id);

  // Short-term memory + what the browser is showing right now, so "go back", "do it again", "the next one" mean something.
  const convoContext = await buildContext(actor.storageKey).catch(() => '');
  // Phase 10 + 13: playbooks for the site/app (data in skills/, retrieved by meaning) and the user's taught rules (rules win).
  const userGoal = goal.split('\n\n[Sammy\'s shared memory')[0];
  // The site this request is about: a URL in the request itself, else the page on screen ONLY when the request points at it
  // ("like this", "close it", "what's here"). Never an old URL from earlier turns: that pinned unrelated requests to a stale site.
  const siteUrl = siteForGoal(userGoal, convoContext);
  const skills = await retrieveSkills({ goal: userGoal, url: siteUrl }).catch(() => []);
  if (skills.length) emit('skills', skillsEvent(skills));
  let rules = []; try { rules = rulesFor(actor.storageKey, { goal: userGoal, url: siteUrl }); } catch { rules = []; }
  if (rules.length) emit('rules', rulesEvent(rules));
  mission.world.siteUrl = siteUrl;
  // Phases 25/26/28 (personal brain): the profile brief, recall for questions about the user's own past, and lessons from past
  // mistakes. Each source is OFF unless the user switched it on, adds nothing when empty, and can never block or slow a mission.
  const personalBlock = await withTimeout(personalContext(userGoal, siteUrl, actor.storageKey, emit), 4000).catch(() => '');

  // Phase 11/12: the Thinker (strongest free model) plans ONCE; the Doer below follows its plan. Off with o.thinker === false or SAMMY_THINKER=0.
  const thinkerOn = o.thinker !== false && process.env.SAMMY_THINKER !== '0';
  const toolIds = tools.map((t) => t.function?.name).filter(Boolean);
  let thinking = null; let thinkBlock = ''; let thinkerCalls = 0;
  const think = async (extra = {}) => {
    thinkerCalls += 1;
    const t0 = Date.now();
    const r = await runThinker({ goal: userGoal, context: convoContext, rules: rulesPrompt(rules), toolIds, today: (() => { const t = todayContext(); return `${t.human}, local time ${t.time}`; })(), signal: mission.abort.signal, storageKey: actor.storageKey, ask: o.thinkerAsk, ...extra });
    if (!r.ok) { emit('thinker_failed', { round: thinkerCalls, error: r.error, ms: Date.now() - t0, fallback: 'single_loop' }); return null; }
    emit('thinking', { round: thinkerCalls, model: r.model, ms: r.ms, understanding: r.thinking.understanding, assumptions: r.thinking.assumptions, plan: r.thinking.plan, successCriteria: r.thinking.successCriteria, risks: r.thinking.risks, tools: r.thinking.tools, askUser: r.thinking.askUser });
    return r.thinking;
  };
  if (thinkerOn) {
    thinking = await think();
    if (mission.abort.signal.aborted) { mission.state = STATE.CANCELLED; mission.report = { succeeded: false, cancelled: true, summary: 'Stopped.' }; mission.endedAt = Date.now(); return finalize(mission, emit); }
    if (thinking?.askUser) {                      // only reachable for risky requests (thinker.parseThinking demotes the rest to assumptions)
      mission.state = STATE.FAILED;
      mission.report = { succeeded: false, blocker: 'needs_answer', needsUser: { kind: 'question', question: thinking.askUser }, summary: thinking.askUser };
      mission.endedAt = Date.now();
      return finalize(mission, emit);
    }
    thinkBlock = thinkingBlock(thinking);
    mission.world.thinking = thinking;
  }
  thinkBlock += answerPrompt({ answerOnly: mission.answerOnly, voice: mission.voice, goal: mission.goal });   // answer-only / spoken-reply rules ('' for a typed action)
  const sysPrompt = (wide = false) => buildSystemPrompt(userGoal, mode, convoContext, wide) + recipePrompt(recalled) + (wide ? '' : skillsPrompt(skills) + rulesPrompt(rules) + personalBlock) + thinkBlock + convoContext;
  const messages = [
    { role: 'system', content: sysPrompt() },
    { role: 'user', content: goal },
  ];

  let emptyTurns = 0;
  let forceLadderWalk = false;
  let wideTools = false;
  let midTools = false;

  try {
    for (let stepNo = 1; stepNo <= MAX_STEPS; stepNo++) {
      if (mission.abort.signal.aborted) throw new CancelledError();
      await pausePoint(mission, emit);

      // ── PLAN ──────────────────────────────────────────────────────────────
      mission.state = stepNo === 1 ? STATE.PLANNING : STATE.ACTING;
      emit('state', { state: mission.state, step: stepNo });

      // A user's own OpenAI/Anthropic/DeepSeek key means "use a real brain for
      // this" — that intent matters most on step 1, the step that decides
      // what the mission actually understood the goal to be. Checked only
      // here, not every step: it still LEADS the free-pool ladder rather than
      // replacing it (structuredTurn's model: param), so a bad/rate-limited
      // premium key falls straight through to the free pool, never stalls
      // the mission — and later steps stay on the fast/free tier, which
      // already handles mechanical tool dispatch fine and keeps the parts of
      // a mission that don't need deep reasoning cheap and quick.
      const stepOnePreferred = (stepNo === 1 && !forceLadderWalk)
        ? (await premiumModelFor(actor.storageKey).catch(() => null)) || MODELS.PLANNER
        : undefined;
      // Offer only the tools this request could need (about a third of the payload): it fits the fast models' per-minute limits and is
      // quicker to read. Everything is offered again once the model is struggling, so a wrong guess here can never strand a task.
      // Lane R: widening is staged. Step one adds the everyday groups (about half the payload); only after more trouble is EVERY tool sent
      // (all 60+ schemas alone were ~7.8k tokens, which tipped late-mission requests over Groq's 8k/min limit: Audit 3 "request_too_large").
      // A plain question never widens into browser/desktop tools: that is how "convert 100 dollars" turned into 30 Google steps.
      if (!mission.answerOnly && !midTools && !wideTools && (emptyTurns > 0 || mission.world.failures.length >= 2)) {
        midTools = true; emit('tools_widened', { step: stepNo, level: 1 });
        messages[0].content = sysPrompt(true);   // every rule again, too
      }
      if (!mission.answerOnly && !wideTools && (emptyTurns > 1 || mission.world.failures.length >= 4)) { wideTools = true; mission.wideTools = true; emit('tools_widened', { step: stepNo, level: 2 }); }
      // Phase 3: what is SENT is a compacted copy (system + goal + a short PROGRESS note + the last two tool rounds); `messages` keeps everything.
      // Learned hints: tools that similar past requests actually succeeded with (kNN over mission history, agent/v3/learn).
      mission.learnedTools ??= (predictIntent(userGoal)?.tools || []).filter((t) => t.score >= 0.3).slice(0, 4).map((t) => t.tool);
      let stepTools = wideTools ? tools : selectTools(userGoal, tools, convoContext, [...(thinking?.tools || []), ...mission.learnedTools, ...(midTools ? everydayToolNames() : [])]);
      // A task that never asked to see a site gets no browser tools (facts come from research_topic/live_data silently) — until it
      // is clearly stuck (wideTools), when everything is offered again so a wrong guess here can never strand a task.
      mission.quietWeb ??= !mission.answerOnly && !wantsBrowser(userGoal, convoContext);
      if (mission.quietWeb && !wideTools) {
        const quietTools = stepTools.filter((t) => !/^browser_/.test(t.function?.name || ''));
        if (quietTools.length >= 4) stepTools = quietTools;
      }
      const sent = compactForMission(messages, mission);
      const estTokens = estimateTokens(sent) + estimateTokens(stepTools);
      const askModel = () => structuredTurn({
        messages: sent,
        tools: stepTools,
        signal: mission.abort.signal,
        storageKey: actor.storageKey,
        model: stepOnePreferred,
      });
      let turn = await askModel();
      // Several tabs can run tasks at once, and the free model tiers rate-limit bursts. When EVERY rung fails, wait a few
      // seconds (jittered so parallel tasks do not retry in lockstep) and walk the ladder again before calling it an outage.
      // Overload spikes ("high demand", 503, rate limits) on the free tiers last tens of seconds, so those get a longer, growing
      // back-off (measured: a mission died after three 3-6 s retries while every rung reported "high demand").
      const transient = (e) => /high demand|overload|unavailable|503|429|rate.?limit|exhausted|cooldown|timeout|timed out|try again/i.test(String(e || ''));
      for (let retry = 1; !turn.ok && turn.error !== 'cancelled' && !mission.abort.signal.aborted && retry <= (transient(turn.error) ? 4 : 2); retry++) {
        emit('model_retry', { step: stepNo, attempt: retry, error: turn.error });
        const waitMs = transient(turn.error) ? [4000, 10000, 20000, 30000][retry - 1] : 3000;
        await new Promise((r) => setTimeout(r, waitMs + Math.random() * 3000));
        if (mission.abort.signal.aborted) break;
        turn = await askModel();
      }
      forceLadderWalk = false;
      mission.modelCalls += 1;

      if (!turn.ok) {
        if (turn.error === 'cancelled') throw new CancelledError();
        // A model outage is a mission failure, reported as an outage — never a
        // fabricated success and never a silent stop.
        mission.world.failures.push({ step: stepNo, kind: 'model', error: turn.error });
        emit('model_failed', { step: stepNo, error: turn.error, tried: turn.tried });
        mission.state = STATE.FAILED;
        // Say what DID get done before the models gave out (a saved file, an opened app), so real work is never reported as nothing.
        const doneSteps = mission.steps.filter((s) => s.status === 'ok' && !['plan', 'wait', 'finish'].includes(s.tool));
        const files = [...new Set(doneSteps.map((s) => s.outPath).filter(Boolean))];
        const doneText = doneSteps.length
          ? ` Before that I finished ${doneSteps.length} step(s)${files.length ? `, including saving ${files.join(', ')}` : ` (${[...new Set(doneSteps.map((s) => s.tool))].slice(0, 4).join(', ')})`}. Ask me again to finish the rest.`
          : '';
        mission.report = {
          succeeded: false,
          summary: `Partly done: my free AI models stopped answering (${turn.error}).${doneText}`,
          blocker: 'model_unavailable',
          ...(files.length ? { files } : {}),
        };
        break;
      }

      emit('model_turn', { step: stepNo, model: turn.model, ms: turn.ms, calls: turn.toolCalls?.length || 0, estTokens, fullHistoryTokens: estimateTokens(messages) + estimateTokens(stepTools) });

      const calls = turn.toolCalls || [];
      // Normalise before anything is recorded, so history and results agree.
      for (const c of calls) {
        if (typeof c.name === 'string' && c.name.startsWith('functions.')) c.name = c.name.slice('functions.'.length);
      }

      // A turn with content but no tool call is the model TALKING instead of
      // ACTING — nudge it back to tools with context about what it should try.
      if (!calls.length && turn.content) {
        emptyTurns = 0;
        messages.push({ role: 'assistant', content: turn.content });
        const failCount = mission.world.failures.length;
        const planTools = (thinking?.tools || []).filter((t) => t !== 'finish' && !mission.steps.some((s) => s.tool === t));
        const nudge = failCount === 0 && planTools.length
          ? `Do not answer in prose. Your plan says to use ${planTools.slice(0, 3).join(' or ')}: call it now, then finish with what it returned.`
          : failCount > 0
          ? `Do not answer in prose. ${failCount} approach(es) already failed. Try a DIFFERENT strategy: if browser tools failed, try browser_see then browser_act. If a click did not work, try computer_do. Call a tool to make progress, or call finish with your result.`
          : 'Do not answer in prose. Either call a tool to make progress, or call finish with your result.';
        messages.push({ role: 'user', content: nudge });
        continue;
      }

      // A turn with NEITHER a tool call nor content is an empty model response
      // (§22). Observed live: one empty reply killed an entire mission before it
      // took a single step, and the same goal worked perfectly on the next run.
      // A transient blank is not a reason to abandon a mission — retry it, on a
      // DIFFERENT rung of the ladder, and only give up if it keeps happening.
      if (!calls.length) {
        emptyTurns += 1;
        emit('empty_model_turn', { step: stepNo, attempt: emptyTurns, model: turn.model });
        if (emptyTurns <= MAX_EMPTY_TURNS) {
          mission.state = STATE.RECOVERING;
          forceLadderWalk = true; // don't pin the planner model that just blanked
          continue;
        }
        mission.state = STATE.FAILED;
        mission.report = {
          succeeded: false,
          summary: `The model returned nothing I could act on, ${emptyTurns} times in a row.`,
          blocker: 'empty_model_output',
        };
        break;
      }
      emptyTurns = 0;

      // Record the assistant turn verbatim — the tool protocol requires the
      // tool_calls it is replying to be present in history.
      messages.push({
        role: 'assistant',
        content: turn.content || null,
        tool_calls: calls.map((c) => ({
          id: c.id, type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.args || {}) },
        })),
      });

      let finished = false;
      let criticNote = null;           // Phase 14: told to the model after this turn's tool results
      let loginNote = null;            // Phase 9: told to the model after this turn's tool results (keeps the tool protocol intact)
      let unstuckNote = null;          // Blueprint V3 C: what the unstuck ladder did / suggests, told after this turn's tool results

      for (const call of calls) {
        if (mission.abort.signal.aborted) throw new CancelledError();
        await pausePoint(mission, emit);

        const steer = steerCall({ call, thinking, steps: mission.steps, available: new Set(toolIds), state: (mission.world.steer ||= {}) });
        if (steer) {
          emit('steered', { step: mission.steps.length + 1, tool: call.name, hinted: thinking.tools });
          messages.push(await toolResultMessage(call.id, call.name, { ok: false, error: steer.message }));
          continue;
        }
        // ── Blueprint V3 D1, money gate (no off switch): a click/act/type that would commit a payment is NEVER run, whatever was
        // approved. Checked on the call's own words, and for page-acting browser calls also on the page (covers "#n" / vague targets).
        {
          let mg = moneyCallCheck(call);
          let facts = null;
          if (mg.money || PAGE_ACTING.has(call.name)) {
            facts = await readFactsSafe(await pageForMission(o, mission).catch(() => null), mission.abort.signal);
            if (!mg.money) { const pg = moneyPageCheck(facts); if (pg.money) mg = { money: true, why: `${pg.why}; I stop before pressing anything on the payment step` }; }
          }
          if (mg.money) {
            mission.steps.push({ step: mission.steps.length + 1, tool: call.name, args: redact(call.args), status: 'denied', error: 'money_gate', startedAt: Date.now(), endedAt: Date.now() });
            endAtPayment(mission, emit, paymentCard(facts || { url: mission.world.currentUrl, title: mission.world.currentTitle }, mg.why));
            finished = true; break;
          }
        }
        const outcome = await executeCall({ mission, call, actor, confirmed: o.confirmed, emit, stepNo, interactive: Boolean(o.interactive) });
        messages.push(await toolResultMessage(call.id, call.name, outcome.forModel));

        // ── Phase 9: a login wall pauses the mission (never types a password) ──
        if (!outcome.terminal && !outcome.awaitingConfirmation && (o.loginCheckAfter || LOGIN_CHECK_AFTER).has(call.name)) {
          const check = () => (o.loginCheck ? o.loginCheck() : checkLoginWall(cdpEvaluate)).catch(() => ({ wall: false }));
          const lw = await check();
          const seen = (mission.world.loginWalls ||= {});
          if (lw.wall && !seen[lw.site || lw.url]) {
            seen[lw.site || lw.url] = true;
            const site = lw.site || 'This site';
            if (!o.interactive) {
              mission.state = STATE.FAILED;
              mission.report = { succeeded: false, blocker: 'login', needsUser: { kind: 'login', site, url: lw.url },
                summary: `${site} is asking you to log in (${lw.why}). I never type passwords. Log in to ${site} in Sammy Browser, then ask me again and I'll carry on.` };
              finished = true; break;
            }
            const before = mission.state;
            mission.state = STATE.AWAITING_USER;
            emit('needs_user', { kind: 'login', site, url: lw.url, why: lw.why, message: `${site} needs you to log in. Log in in Sammy Browser, then press Continue.` });
            await park(mission, (done) => { mission._resume = done; }, LOGIN_WAIT_MS);
            const again = await check();
            mission.state = before;
            emit('resumed', { step: mission.steps.length, kind: 'login', loggedIn: !again.wall });
            loginNote = again.wall
              ? `[Sammy] The user was asked to log in to ${site}, but a sign-in form is still showing (${again.why}). Never type passwords. If the task can be done without logging in, do it; otherwise finish with succeeded=false and say exactly what blocked you.`
              : `[Sammy] The user has logged in to ${site}. Carry on with the task from where you were: read the page again first.`;
          }
        }

        // ── Blueprint V3 D1 + C: stop at a payment page; a failed / no-change browser step climbs the unstuck ladder ──
        if (!outcome.terminal && !outcome.awaitingConfirmation) {
          const after = await afterBrowserStep({ o, mission, call, emit, goal: userGoal, skipLadder: Boolean(loginNote) });
          if (after?.stop) { finished = true; break; }
          if (after?.note) unstuckNote = after.note;
        }

        if (outcome.terminal) {
          // Phase 14 critic: the model's "done" is checked against the recorded evidence first (one extra Doer round, then a downgrade).
          mission.world.critic ||= {};
          const verdict = await criticReview({ report: outcome.report, steps: mission.steps, world: mission.world, thinking, state: mission.world.critic, ask: o.criticAsk, signal: mission.abort.signal, storageKey: actor.storageKey })
            .catch(() => ({ action: 'accept', report: outcome.report }));
          if (verdict.action === 'retry') {
            emit('critic', { action: 'retry', unconfirmed: verdict.unconfirmed, step: mission.steps.length });
            criticNote = verdict.message;
            break;
          }
          if (verdict.downgraded) mission.world.criticDowngraded = true;   // Phase 26 lessons treat a downgrade as a mistake signal
          if (verdict.downgraded || verdict.checked) emit('critic', { action: verdict.downgraded ? 'downgraded' : 'accepted', checked: verdict.checked, step: mission.steps.length });
          outcome.report = verdict.report;
          // The summary is the model's claim; check it against the evidence.
          mission.report = await auditFinish(outcome.report, mission.steps, { media: probeMedia });
          // Final verification: look at the real end state (page, windows, files, playback) and compare it with the request
          // before anything is called "done". Verified → success; disagrees → not done, with why; unreadable → "Partly done".
          try {
            const fv = await finalVerify({ report: mission.report, goal: userGoal, steps: mission.steps,
              probes: o.endStateProbes || endStateProbes({ browserIsOpen, cdpEvaluate, probeMedia }) });
            if (fv.report?.succeeded && !mission.report?.succeeded) mission.world.criticDowngraded = false;   // the downgrade was wrong: not a lesson
            mission.report = fv.report;
            if (fv.verdict !== 'none') emit('final_check', { verdict: fv.verdict, succeeded: Boolean(fv.report?.succeeded), checks: fv.checks.map((c) => ({ kind: c.kind, from: c.from, ok: c.result.ok === true, unreadable: Boolean(c.result.unreadable), why: c.result.why || c.result.detail || '' })) });
          } catch (e) { emit('final_check', { verdict: 'error', error: String(e?.message || e).slice(0, 160) }); }
          mission.state = mission.report?.succeeded ? STATE.COMPLETED : STATE.FAILED;
          finished = true;
          break;
        }
        if (outcome.awaitingConfirmation) {
          mission.state = STATE.AWAITING_CONFIRMATION;
          mission.report = {
            succeeded: false,
            summary: outcome.confirmPrompt,
            awaitingConfirmation: true,
            pending: { tool: call.name, args: call.args },
          };
          finished = true;
          break;
        }
      }

      if (finished) break;
      if (loginNote) messages.push({ role: 'user', content: loginNote });
      if (unstuckNote) messages.push({ role: 'user', content: unstuckNote });
      if (criticNote) messages.push({ role: 'user', content: criticNote });
      // Phase 11: stuck (2 failures in a row, or 3 actions that changed nothing) → ask the Thinker again, at most once more.
      if (thinking && thinkerCalls < MAX_THINKER_CALLS) {
        const why = shouldRethink(mission.steps, mission._lastRethinkAt || 0);
        if (why) {
          mission._lastRethinkAt = mission.steps.length;
          const again = await think({ progress: summariseProgress(mission), stuck: why });
          if (again && !again.askUser) {
            thinking = again; thinkBlock = thinkingBlock(again) + answerPrompt({ answerOnly: mission.answerOnly, voice: mission.voice, goal: mission.goal }); mission.world.thinking = again;
            messages[0].content = sysPrompt(wideTools);
            messages.push({ role: 'user', content: `[Sammy] The first approach got stuck (${why}). Your instructions now hold an updated plan; follow it and try a different way.` });
          }
        }
      }
      {
        const nudge = repeatNudge(mission.steps, mission._lastNudgeAt || 0);
        if (nudge) { mission._lastNudgeAt = mission.steps.length; mission._nudgeKinds = new Set(mission.steps.slice(-REPEAT_WINDOW).map((s) => s.tool)); messages.push({ role: 'user', content: nudge }); emit('nudge', { kind: 'repeating', step: mission.steps.length }); }
        else if (repeatStop(mission.steps, mission._lastNudgeAt || 0, mission._nudgeKinds)) {
          // Told, and still circling: stop now and say so, instead of burning every remaining step (and the user's wait).
          mission.state = STATE.FAILED;
          mission.report = {
            succeeded: false,
            summary: `I kept repeating the same ${[...mission._nudgeKinds].join(' / ')} steps without getting closer, so I stopped. ` + summariseProgress(mission),
            blocker: 'repeating',
          };
          break;
        }
      }

      if (stepNo === MAX_STEPS) {
        mission.state = STATE.FAILED;
        mission.report = {
          succeeded: false,
          summary: `I stopped after ${MAX_STEPS} steps without reaching the goal. Here is how far I got: ` +
                   summariseProgress(mission),
          blocker: 'step_limit',
        };
      }
    }
  } catch (e) {
    if (e instanceof CancelledError || mission.abort.signal.aborted) {
      mission.state = STATE.CANCELLED;
      mission.report = {
        succeeded: false,
        cancelled: true,
        summary: `Stopped. ${summariseProgress(mission)}`,
      };
    } else {
      mission.state = STATE.FAILED;
      mission.report = { succeeded: false, summary: `The mission hit an unexpected error: ${String(e?.message || e)}` };
    }
  }

  mission.endedAt = Date.now();
  return finalize(mission, emit);
}

class CancelledError extends Error { constructor() { super('cancelled'); this.name = 'CancelledError'; } }

// ── Blueprint V3 C + D1 helpers: the page the ladder / money gate look at, and how a mission ends at the payment step ──
/** The page adapter: injected in tests (o.unstuckPage); otherwise Sammy Browser over CDP, and ONLY when it is already open. */
async function pageForMission(o, mission) {
  if (o.unstuckPage) return o.unstuckPage;
  return mission.world.browserOpen ? cdpPage() : null;     // never wake or launch a browser just to look
}
async function readFactsSafe(page, signal) {
  if (!page) return null;
  try { return await withTimeout(Promise.resolve().then(() => page.facts()), 5000, signal); }
  catch (e) { if (e instanceof CancelledError) throw e; return null; }
}
/** The mission ends at the payment step with a confirmation card. Never a success: nothing is paid until the user pays. */
function endAtPayment(mission, emit, card) {
  mission.world.payment = card;
  emit('needs_user', { kind: 'payment', site: card.site, url: card.url, card, message: card.message });
  mission.state = STATE.FAILED;
  mission.report = { succeeded: false, blocker: 'payment', needsUser: { kind: 'payment', site: card.site, url: card.url, card }, card, summary: card.message };
}
/**
 * After a browser step: (1) a page that IS the payment step ends the mission at the money gate; (2) a step that failed or changed
 * nothing climbs the unstuck ladder (unstuck.js). @returns {null | {stop:true} | {note:string}}
 */
async function afterBrowserStep({ o, mission, call, emit, goal, skipLadder = false }) {
  const step = mission.steps[mission.steps.length - 1];
  const moneyOn = (o.moneyCheckAfter || MONEY_CHECK_AFTER).has(call.name);
  const ladderOn = !skipLadder && o.unstuck !== false && (o.unstuckAfter || UNSTUCK_AFTER).has(call.name)
    && step?.tool === call.name && isStuckStep(step) && (mission.world.unstuckRuns || 0) < MAX_LADDER_RUNS;
  if (!moneyOn && !ladderOn) return null;
  const page = await pageForMission(o, mission).catch(() => null);
  if (!page) return null;
  if (moneyOn) {
    const facts = await readFactsSafe(page, mission.abort.signal);
    const pay = moneyPageCheck(facts);
    if (pay.money) { endAtPayment(mission, emit, paymentCard(facts, pay.why)); return { stop: true }; }
  }
  if (!ladderOn) return null;
  mission.world.unstuckRuns = (mission.world.unstuckRuns || 0) + 1;
  const a = call.args || {};
  const target = String(a.target || a.name || a.description || '').slice(0, 120);
  let r;
  try {
    r = await withTimeout(runUnstuck({ page, goal, target, tried: (mission.world.unstuckTried ||= {}), onRung: (e) => emit('unstuck', { step: step.step, ...e }) }),
      UNSTUCK_BUDGET.maxMs + 10_000, mission.abort.signal);
  } catch (e) { if (e instanceof CancelledError) throw e; return null; }
  mission.world.unstuck = [...(mission.world.unstuck || []), { step: step.step, outcome: r.outcome, rung: r.rung, log: r.log }].slice(-10);
  if (r.outcome === 'payment') { endAtPayment(mission, emit, r.card); return { stop: true }; }
  if (r.outcome === 'handover') {
    if (!o.interactive) {
      mission.state = STATE.FAILED;
      mission.report = { succeeded: false, blocker: r.kind, needsUser: { kind: r.kind, site: r.site, why: r.why || '' }, summary: r.message };
      return { stop: true };
    }
    const before = mission.state;
    mission.state = STATE.AWAITING_USER;
    emit('needs_user', { kind: r.kind, site: r.site, why: r.why || '', message: r.message });
    await park(mission, (done) => { mission._resume = done; }, LOGIN_WAIT_MS);
    mission.state = before;
    emit('resumed', { step: mission.steps.length, kind: r.kind });
    return { note: `[Sammy] The user was asked to help on ${r.site} ("${r.message}") and pressed Continue (or the wait ran out). Read the page again first, then carry on. Never type passwords or codes, never solve captchas, never press pay.` };
  }
  return { note: r.note };
}

// ── One tool call: validate → authorise → act → observe → verify → recover ──

// How long an interactive mission waits for a yes/no before treating silence
// as "no". Long enough to read and think; not so long a forgotten tab holds a
// half-finished mission open all night.
const APPROVAL_WAIT_MS = Number(process.env.SAMMY_APPROVAL_WAIT_MS) || 10 * 60_000;

/**
 * Why this tool may not run in this mission, or '' if it may. Pure (tested).
 *  - an allow-listed mission (an answer-only question) runs only the tools it was offered;
 *  - a task that never asked to see a site (quietWeb) runs no browser tool until it is clearly stuck (wideTools).
 */
export function toolBlocked(mission, name) {
  if (mission?.permitted && !mission.permitted.has(name)) {
    return `"${name}" is not available for this request: it is a question, answered in words with nothing opened. Use one of: ${[...mission.permitted].join(', ')}.`;
  }
  if (mission?.quietWeb && !mission.wideTools && /^browser_/.test(name)) {
    return `Do not open the browser for this: the user did not ask to see a website. Get the facts silently with research_topic or live_data.`;
  }
  return '';
}

async function executeCall({ mission, call, actor, confirmed, emit, stepNo, interactive = false }) {
  // Groq's gpt-oss models sometimes namespace a tool as "functions.finish".
  // Rejecting that as an unknown tool cost a whole extra model round trip
  // (measured 2026-09-17); it is unambiguously the same tool.
  if (typeof call.name === 'string' && call.name.startsWith('functions.')) {
    call.name = call.name.slice('functions.'.length);
  }
  const step = {
    step: mission.steps.length + 1,
    tool: call.name,
    args: redact(call.args),
    startedAt: Date.now(),
    endedAt: null,
    status: 'pending',
    verification: null,
    evidence: null,
    error: null,
    attempts: 0,
  };
  mission.steps.push(step);
  emit('step_started', { step: step.step, tool: call.name, args: step.args });

  const finishStep = (patch) => {
    Object.assign(step, patch, { endedAt: Date.now() });
    step.durationMs = step.endedAt - step.startedAt;
    emit('step_finished', {
      step: step.step, tool: step.tool, status: step.status,
      verification: step.verification, evidence: step.evidence,
      error: step.error, durationMs: step.durationMs,
      // A SMALL, EXPLICIT slice of the result for the UI to render — currently
      // just research sources, so the freshness of each source can be shown
      // next to the answer instead of buried in a step log. Deliberately opt-in
      // per tool: streaming every tool result verbatim would put page text and
      // screenshot payloads on the wire for no one to read.
      result: step.uiResult || null,
    });
    return step;
  };

  // ── 0. Did the model even emit parseable arguments? ──
  if (call.parseError) {
    finishStep({ status: 'failed', error: call.parseError });
    return { forModel: { ok: false, error: 'Your arguments were not valid JSON. Send the call again with valid JSON.' } };
  }

  const tool = getTool(call.name);
  if (!tool) {
    // Hallucinated tool (§22). Told plainly, so the model can correct itself.
    finishStep({ status: 'failed', error: 'unknown_tool' });
    return { forModel: { ok: false, error: `There is no tool called "${call.name}". Available: ${[...(mission.permitted || Object.keys(TOOLS))].join(', ')}` } };
  }
  const blocked = toolBlocked(mission, call.name);
  if (blocked) {
    finishStep({ status: 'failed', error: 'not_offered' });
    return { forModel: { ok: false, error: blocked } };
  }

  // ── 1. Schema validation ──
  const v = validateArgs(tool.schema, call.args);
  if (!v.ok) {
    finishStep({ status: 'failed', error: 'invalid_args: ' + v.errors.join('; ') });
    return { forModel: { ok: false, error: `Invalid arguments: ${v.errors.join('; ')}` } };
  }

  // ── 2. Deterministic policy gate — OUTSIDE the model (§12) ──
  //
  // STANDING GRANTS. Observing the screen or the window list is genuinely
  // privacy-sensitive (window titles leak filenames, video titles, private
  // documents), and the policy engine is right to gate it. But asking on every
  // single step makes multi-step missions stall halfway. The answer is the
  // permissions system that already exists — a user who has granted a
  // capability once is not asked again — NOT a weaker effect class, and
  // certainly not letting the model decide it has permission.
  // Observe mode: a state-changing tool is not offered to the model at all;
  // this refuses it anyway if one is somehow called.
  if (mission.mode === 'observe') {
    let r0 = { effect: tool.effect };
    try { if (typeof tool.effectFor === 'function') r0 = { ...r0, ...(tool.effectFor(v.args) || {}) }; } catch { /* treated as blocked below */ }
    if (blockedInObserve(tool, r0)) {
      finishStep({ status: 'denied', error: 'observe_mode' });
      return { forModel: { ok: false, error: 'Observe mode is on: you may not change anything. Report what you would do instead.' } };
    }
  }

  let hasStandingGrant = false;
  try {
    hasStandingGrant = await hasGrant(actor.storageKey, tool.id);
  } catch { hasStandingGrant = false; } // fail closed

  // A tool may judge THIS call by its arguments (toolsExtra.js: a new file in
  // the workspace is not the same risk as replacing one on the Desktop). A
  // tool whose effectFor throws is treated as the riskier of its two cases.
  let risk = { effect: tool.effect, confirm: tool.confirm };
  if (typeof tool.effectFor === 'function') {
    try { risk = { ...risk, ...(tool.effectFor(v.args) || {}) }; }
    catch { risk = { effect: EFFECT.LOCAL_DISRUPTIVE, confirm: true }; }
  }

  const decision = policyDecide({
    actor,
    action: { id: tool.id, label: tool.id, tier: risk.confirm ? 'disruptive' : 'read', category: 'v3', effect: risk.effect },
    params: v.args,
    context: {
      confirmed: Boolean(confirmed),
      hasStandingGrant,
      hostedMode: false,
      injectionSignals: mission.world.injectionSignals,
    },
  });

  if (decision.decision === DECISION.DENY) {
    finishStep({ status: 'denied', error: decision.reason });
    emit('policy_denied', { step: step.step, tool: tool.id, reason: decision.reason });
    return { forModel: { ok: false, error: `Refused by policy: ${decision.explain || decision.reason}` } };
  }
  // Autonomous mode may skip the question for a narrow, reversible set of
  // calls (a NEW file in the user's own folders; reading a window it is
  // working in). Recorded on the step so the history shows it was not asked.
  let autoReason = null;
  if (decision.decision === DECISION.CONFIRM && mission.mode === 'autonomous' && decision.reason !== 'injection_suspected') {
    autoReason = await autonomousAllows(tool, v.args, resolveDocTarget).catch(() => null);
    if (autoReason) { step.autoApproved = autoReason; emit('auto_approved', { step: step.step, tool: tool.id, reason: autoReason }); }
  }

  // The user's own words already asked for exactly this ("notepad band karo"): no second yes (the user's rule).
  if (!autoReason && decision.decision === DECISION.CONFIRM && decision.reason !== 'injection_suspected' && tool.id === 'system_control'
    && !mission.world.injectionSignals?.length && userAskedFor(v.args?.action, v.args, mission.goal)) {
    autoReason = 'you asked for exactly this';
    step.autoApproved = autoReason; emit('auto_approved', { step: step.step, tool: tool.id, reason: autoReason });
  }

  if (autoReason) {
    // fall through to ACT
  } else if (decision.decision === DECISION.CONFIRM && interactive) {
    // Wait HERE for the user's answer about THIS call. The yes is not stored
    // anywhere reusable: the next gated call asks again.
    const own = safeConfirmText(tool, v.args);
    // When a page tried to steer Sammy, the user must be told THAT is why they
    // are being asked — the tool's own sentence alone would hide it.
    const prompt = decision.reason === 'injection_suspected'
      ? [decision.explain, own].filter(Boolean).join(' ')
      : (own || decision.explain || `${tool.id} needs your confirmation before I run it.`);
    const before = mission.state;
    mission.state = STATE.AWAITING_CONFIRMATION;
    emit('confirmation_required', { step: step.step, tool: tool.id, args: step.args, explain: prompt, interactive: true });
    const answer = await park(mission, (done) => { mission._decide = done; }, APPROVAL_WAIT_MS);
    mission._decide = null;
    mission.state = before;
    if (answer !== true) {
      const why = answer === false ? 'declined_by_user' : 'approval_timed_out';
      finishStep({ status: 'denied', error: why });
      emit('confirmation_resolved', { step: step.step, tool: tool.id, approved: false, reason: why });
      return { forModel: { ok: false, error: answer === false
        ? 'The user said NO to this action. Do not attempt it again or work around it. Carry on with anything else they asked for, or finish and say this part was not done because they declined.'
        : 'The user did not answer the approval request in time. Do not retry it. Finish and say this part is waiting on their approval.' } };
    }
    emit('confirmation_resolved', { step: step.step, tool: tool.id, approved: true });
    // Approved by a real yes — but the gate decides again, so an approval can
    // never unlock something the policy forbids outright.
    const again = policyDecide({
      actor,
      action: { id: tool.id, label: tool.id, tier: risk.confirm ? 'disruptive' : 'read', category: 'v3', effect: risk.effect },
      params: v.args,
      context: { confirmed: true, hasStandingGrant, hostedMode: false, injectionSignals: [] },
    });
    if (again.decision !== DECISION.ALLOW) {
      finishStep({ status: 'denied', error: again.reason });
      return { forModel: { ok: false, error: `Refused by policy: ${again.explain || again.reason}` } };
    }
  } else if (decision.decision === DECISION.CONFIRM) {
    finishStep({ status: 'awaiting_confirmation', error: null });
    emit('confirmation_required', { step: step.step, tool: tool.id, explain: decision.explain });
    return {
      awaitingConfirmation: true,
      // The tool's own sentence about THIS call ("Replace report.docx on your
      // Desktop?") beats the policy engine's generic one, which was written
      // for device actions and told users a file write "will interrupt what
      // you're doing".
      confirmPrompt: safeConfirmText(tool, v.args) || decision.explain || `${tool.id} needs your confirmation before I run it.`,
      forModel: { ok: false, error: 'This action needs the user to confirm it first. Stop and wait.' },
    };
  }

  // ── 3. ACT, with timeout + retry + alternate strategy (§10) ──
  let result = null;
  let lastError = null;
  const maxAttempts = 1 + (tool.retries || 0);

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (mission.abort.signal.aborted) throw new CancelledError();
    step.attempts = attempt + 1;
    if (attempt > 0) {
      mission.state = STATE.RECOVERING;
      emit('recovering', { step: step.step, tool: tool.id, attempt: attempt + 1, after: lastError });
    }

    // Recovery changes the STRATEGY rather than repeating the same call —
    // e.g. a different search engine, not the same one again.
    const args = attempt > 0 && tool.recovery
      ? { ...v.args, ...(tool.recovery(attempt) || {}) }
      : v.args;

    try {
      // progress(): a long tool (computer_do, research) narrates what it is
      // doing as it does it, instead of going silent for a minute.
      const progress = (line) => emit('step_progress', { step: step.step, tool: tool.id, line: String(line || '').slice(0, 200) });
      result = await withTimeout(tool.handler(args, { ...toolCtx(mission, actor), progress, emit }), tool.timeoutMs || 20_000, mission.abort.signal);
      if (result?.ok === false) { lastError = result.error || 'tool_reported_failure'; result = null; continue; }
      lastError = null;
      break;
    } catch (e) {
      if (e instanceof CancelledError) throw e;
      lastError = String(e?.message || e);
      result = null;
    }
  }

  if (!result) {
    mission.world.failures.push({ step: step.step, tool: tool.id, error: lastError });
    finishStep({ status: 'failed', error: lastError });
    return { forModel: { ok: false, error: `${tool.id} failed after ${step.attempts} attempt(s): ${lastError}` } };
  }

  // ── 4. OBSERVE — fold the result into world state ──
  mission.state = STATE.OBSERVING;
  updateWorld(mission, tool.id, result);

  // Untrusted content passes the trust boundary (§12/§29). A page telling
  // Sammy to ignore its rules is recorded as a SIGNAL, never obeyed.
  scanUntrusted(mission, tool.id, result, emit);

  // ── 4.5. FRESHNESS (§18/§35) ──
  // When a browser tool returns page content, assess the source's publication
  // date against the mission's freshness intent. This catches stale answers
  // like "best laptops under ₹1 lakh" from a 2024 article presented as current.
  const FRESHNESS_TOOLS = new Set(['browser_extract', 'browser_read_page', 'browser_navigate', 'browser_open_top_result']);
  if (FRESHNESS_TOOLS.has(tool.id) && freshnessIntent(mission.goal).needsFresh) {
    try {
      const dates = await pageDates();
      const intent = freshnessIntent(mission.goal);
      const assessment = assessSource(dates, intent);
      const note = freshnessNote(assessment, intent);
      step.freshness = { dates, assessment, note };
      if (evidence) {
        evidence += ` | Source freshness: ${assessment.label}`;
      } else {
        evidence = `Source freshness: ${assessment.label}`;
      }
      if (note) {
        mission.world.freshnessNotes = mission.world.freshnessNotes || [];
        mission.world.freshnessNotes.push({ step: step.step, url: mission.world.currentUrl, note, verdict: assessment.verdict });
        emit('freshness_assessed', { step: step.step, tool: tool.id, verdict: assessment.verdict, label: assessment.label, note });
      }
    } catch { /* freshness assessment must never break a mission */ }
  }

  // ── 5. VERIFY (§9) ──
  mission.state = STATE.VERIFYING;
  emit('state', { state: mission.state, step: mission.steps.length + 1 });
  let verification = 'unknown';
  let evidence = null;
  if (tool.verify) {
    try {
      const ver = await withTimeout(tool.verify(v.args, result, toolCtx(mission, actor)), 12_000, mission.abort.signal);
      // verified:'unknown' = the tool looked and could not tell (e.g. a click that visibly changed nothing): UNKNOWN, never success.
      verification = ver?.verified === 'unknown' ? 'unknown' : ver?.verified ? 'verified' : 'unverified';
      evidence = ver?.evidence || null;
    } catch (e) {
      verification = 'unknown';
      evidence = 'verification failed: ' + String(e?.message || e);
    }
  } else {
    evidence = 'this action has no reliable way to be verified';
  }
  if (evidence) mission.world.evidence.push({ step: step.step, tool: tool.id, verification, evidence });
  // Kept on the step for the final check (finalCheck.js): what an answer tool actually returned, and where a file tool really wrote.
  if (ANSWER_TOOLS.has(tool.id)) step.answerText = answerTextOf(result);
  if (/^file_|^create_document$/.test(tool.id)) { const p = result?.to || result?.path || result?.deleted; if (typeof p === 'string') step.outPath = p; }

  // ── 5.5. RECOVERY TRIGGER (§10) ──
  // When verification fails, the model needs to know explicitly so it can
  // diagnose and select an alternative strategy rather than blindly continuing.
  if (verification === 'unverified' && !tool.terminal) {
    mission.world.failures.push({ step: step.step, tool: tool.id, error: 'verification_failed', evidence });
    emit('recovery_needed', {
      step: step.step,
      tool: tool.id,
      verification,
      evidence,
      goal: mission.goal,
      hint: verificationHint(tool, result),
    });
  }

  // Surface just enough of a research result for the UI to render its sources
  // and their freshness. Trimmed hard: the extracts are for the MODEL, not for
  // the wire.
  if (tool.id === 'research_topic' && Array.isArray(result?.sources)) {
    step.uiResult = {
      today: result.today,
      sources: result.sources.map((x) => ({
        title: x.title, url: x.url, host: x.host,
        freshness: x.freshness, publishedDate: x.publishedDate,
      })),
    };
  }

  // Phase 5 finish gate: with a checklist and open parts, "succeeded" is refused ONCE; after that the claim is downgraded, never looped on.
  if (tool.terminal) {
    mission.world.planGate = mission.world.planGate || {};
    if (result.succeeded && mission.world.plan?.length) {
      // An answer task that produced its answer (daily brief, recall…) has done every part of its checklist: the parts are pieces of
      // that one answer, and their wording rarely matches the tool's short evidence line (found live: a real brief marked "failed").
      const answered = answerProduced(mission.steps.slice(0, -1), result);
      const ticked = autoTick(mission.world.plan, mission.steps.slice(0, -1), { answered });   // the finish step itself is not evidence
      if (ticked) emit('plan_auto_ticked', { step: step.step, ticked });
    }
    const gate = finishGate(mission.world.plan, { succeeded: Boolean(result.succeeded), summary: result.summary }, mission.world.planGate);
    if (gate.action === 'refuse') {
      emit('plan_gate', { step: step.step, action: 'refused', open: openItems(mission.world.plan).length });
      finishStep({ status: 'denied', error: 'plan_incomplete', verification, evidence });
      return { forModel: { ok: false, error: gate.message } };
    }
    if (gate.downgraded) {
      emit('plan_gate', { step: step.step, action: 'downgraded', open: openItems(mission.world.plan).length });
      result = { ...result, succeeded: false, summary: gate.report.summary };
    }
  }

  finishStep({ status: verification === 'unverified' ? 'unverified' : 'ok', verification, evidence });

  if (tool.terminal) {
    return { terminal: true, report: { succeeded: Boolean(result.succeeded), summary: result.summary }, forModel: { ok: true } };
  }

  // What the MODEL sees. Structured JSON — which is both the right
  // representation and the shape Headroom actually compresses (56% measured).
  return { forModel: { ok: true, verification, evidence, ...stripHeavy(result) } };
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/**
 * What a tool handler and its verifier are allowed to see.
 *
 * storageKey comes from the AUTHENTICATED ACTOR, never from the model's
 * arguments — a model-supplied storage key would be a cross-user memory read
 * dressed up as a tool call (§11: one user's memory must not reach another's
 * context).
 */
function toolCtx(mission, actor) {
  return {
    world: mission.world,
    missionId: mission.id,
    signal: mission.abort.signal,
    storageKey: actor.storageKey,
    requestIp: mission.requestIp || '',
    userGoal: mission.goal, // what the user actually asked ? tools may check their scope against it
    noBrowser: Boolean(mission.answerOnly || mission.quietWeb),   // a question, or a task that never asked to see a site, never drives Sammy Browser
  };
}

function safeConfirmText(tool, args) {
  if (typeof tool.confirmText !== 'function') return null;
  try { const t = tool.confirmText(args); return typeof t === 'string' && t.trim() ? t.trim().slice(0, 400) : null; }
  catch { return null; }
}

/** Personal-brain context for the planner (Lane L modules). Exported for tests. '' when every source is off or empty. */
export async function personalContext(userGoal, siteUrl, storageKey, emit = () => {}) {
  const [B, Rc, L] = await Promise.all([import('../../brain/profile.js'), import('../../brain/recall.js'), import('../../brain/lessons.js')]);
  const [brief, rec] = await Promise.all([
    B.profileBriefPrompt({ storageKey }).catch(() => ''),
    Rc.recallFor(userGoal, { storageKey, url: siteUrl }).catch(() => null),
  ]);
  let les = []; try { les = L.lessonsFor({ goal: userGoal, url: siteUrl }); } catch { les = []; }
  if (rec?.snippets?.length) emit('recall', rec.event.recall);
  if (les.length) emit('lessons', L.lessonsEvent(les));
  return (brief || '') + (rec?.prompt || '') + (les.length ? '\n\n' + L.lessonsPrompt(les) : '');
}

function withTimeout(promise, ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout after ' + ms + 'ms')), ms);
    const onAbort = () => { clearTimeout(timer); reject(new CancelledError()); };
    signal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (v) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

function updateWorld(mission, toolId, result) {
  const w = mission.world;
  if (toolId === 'browser_open') w.browserOpen = true;

  // Referents: what "the second one" can point at next turn.
  if (Array.isArray(result?.results) && result.results.length) {
    w.lastResults = result.results;
    // Remember every URL's human name. Some real pages have an empty
    // document.title (nptel.ac.in), and the search result's title is then the
    // ONLY name that page will ever have. Losing it makes Sammy re-navigate to
    // work out where it already is.
    for (const r of result.results) if (r?.url && r?.title) w.titleByUrl[r.url] = r.title;
  }

  if (result?.url) { w.currentUrl = result.url; w.browserOpen = true; }
  if (result?.landed?.url) w.currentUrl = result.landed.url;

  const name = result?.landed?.title || result?.landed?.pageName
    || result?.title || result?.pageName;
  w.currentTitle = name || w.titleByUrl[w.currentUrl] || w.currentTitle;
}

/**
 * Screenshots and base64 blobs must never enter the model transcript — they
 * are enormous and the model cannot use them here. Stripped explicitly rather
 * than hoping no tool ever returns one.
 */
function stripHeavy(result) {
  const { b64, ...rest } = result || {};
  return rest;
}

function scanUntrusted(mission, toolId, result, emit) {
  const text = [result?.text, result?.title, ...(result?.results || []).map((r) => r.title)]
    .filter(Boolean).join('\n').slice(0, 8000);
  if (!text) return;
  try {
    const obs = observeUntrusted(text, SOURCE.WEB);
    const signals = obs?.signals || [];
    if (signals.length) {
      mission.world.injectionSignals.push(...signals);
      emit('injection_detected', { tool: toolId, signals });
    }
  } catch { /* the scanner must never break a mission */ }
}

function redact(args) {
  const out = { ...(args || {}) };
  for (const k of Object.keys(out)) {
    if (/pass|token|secret|key|otp/i.test(k)) out[k] = '[redacted]';
  }
  return out;
}

function summariseProgress(mission) {
  const done = mission.steps.filter((s) => s.status === 'ok').length;
  const failed = mission.steps.filter((s) => s.status === 'failed').length;
  const where = mission.world.currentUrl ? ` I was last on ${mission.world.currentUrl}.` : '';
  return `${done} step(s) completed, ${failed} failed.${where}`;
}

/**
 * Dry run: what would Sammy do FIRST for this request? Plans exactly one step with the real instructions, the real tool list and
 * (optionally) a simulated conversation context, and executes NOTHING. Used to check that Sammy understands requests.
 */
export async function planFirstStep(goal, { context = '', mode = 'assist', model } = {}) {
  const { tools } = toolsFor({ allow: null, deny: withheldIn(mode, TOOLS) });
  const messages = [{ role: 'system', content: buildSystemPrompt(goal, mode, context) + context }, { role: 'user', content: String(goal) }];
  const offered = selectTools(goal, tools, context);                 // exactly what a real mission would offer
  const turn = await structuredTurn({ messages, tools: offered, model: model || MODELS.PLANNER });
  return turn.ok ? { ok: true, model: turn.model, ms: turn.ms, offered: offered.length, calls: (turn.toolCalls || []).map((c) => ({ name: c.name, args: c.args })), content: turn.content || '' } : { ok: false, error: turn.error };
}

/** Internal tool names are never shown or spoken. A planner once asked '"computer_look_at_screen" means looking at your screen.
 *  Okay?', then read its own question back from memory and asked it again for every "yes". Pure; tested. */
export function plainWords(summary, ids = Object.keys(TOOLS)) {
  const s = String(summary || '');
  const named = ids.filter((id) => id.includes('_') && new RegExp(`\\b${id}\\b`).test(s));
  if (!named.length) return s;
  if (named.some((id) => new RegExp(`^\\s*["'\`]${id}["'\`]\\s+means\\b`).test(s))) return 'I am not sure what you want. Tell me in a few words what to do.';
  return named.reduce((out, id) => out.replace(new RegExp(`["'\`]?\\b${id}\\b["'\`]?`, 'g'), id.replace(/_/g, ' ')), s);
}

function finalize(mission, emit) {
  if (mission.report?.summary) mission.report.summary = plainWords(mission.report.summary);
  if (mission.report?.needsUser?.question) mission.report.needsUser.question = plainWords(mission.report.needsUser.question);
  try {                                                     // remember it, so the NEXT request can refer to this one
    rememberTurn(mission.storageKey, { goal: mission.goal, summary: mission.report?.summary, ok: Boolean(mission.report?.succeeded), url: mission.world?.currentUrl, title: mission.world?.currentTitle, tools: [...new Set((mission.steps || []).map((s) => s.tool).filter(Boolean))] });
  } catch { /* memory must never break a mission */ }
  const out = {
    id: mission.id,
    goal: mission.goal,
    state: mission.state,
    succeeded: Boolean(mission.report?.succeeded),
    report: mission.report,
    steps: mission.steps.map((s) => ({
      step: s.step, tool: s.tool, args: s.args, status: s.status,
      verification: s.verification, evidence: s.evidence, error: s.error,
      attempts: s.attempts, durationMs: s.durationMs,
      ...(s.autoApproved ? { autoApproved: s.autoApproved } : {}),
      ...(s.freshness ? { freshness: s.freshness } : {}),
    })),
    mode: mission.mode || 'assist',
    world: mission.world,
    modelCalls: mission.modelCalls,
    durationMs: (mission.endedAt || Date.now()) - mission.startedAt,
    ...(mission.world.freshnessNotes ? { freshnessNotes: mission.world.freshnessNotes } : {}),
  };
  // Phase 31: at most one suggest-only next step after a success ("Open it?", "Deploy it?"). Never runs anything by itself.
  if (out.succeeded && mission.mode !== 'observe') {
    try {
      const chip = nextStepChip({ goal: String(mission.goal || '').split('\n\n[Sammy\'s shared memory')[0], succeeded: true, summary: mission.report?.summary, steps: mission.steps, url: mission.world?.currentUrl || '' }, { record: !process.env.NODE_TEST_CONTEXT });
      if (chip) { out.nextStep = chip; emit('next_step', { chip }); }
    } catch { /* a suggestion is optional */ }
  }
  emit('mission_finished', { state: mission.state, succeeded: out.succeeded, report: mission.report, ...(out.nextStep ? { nextStep: out.nextStep } : {}) });
  // Fire-and-forget: persistence must never add latency to the user-visible
  // finish, and saveMission is now async (it may consult the history lock).
  Promise.resolve(saveMission(mission)).catch(() => { /* persistence is best-effort */ });
  // Phases 26/27: learn from mistakes and keep what is worth remembering. Both no-op unless switched on; never block the finish.
  // Skipped under `node --test` (NODE_TEST_CONTEXT) so test missions never write into the user's real brain store.
  if (mission.mode !== 'observe' && !process.env.SAMMY_NO_PERSONAL_LEARN && !process.env.NODE_TEST_CONTEXT) {
    const userText = String(mission.goal || '').split('\n\n[Sammy\'s shared memory')[0];
    import('../../brain/lessons.js').then((L) => L.observeTurn({
      id: mission.id, goal: userText, status: mission.report?.cancelled ? 'cancelled' : (out.succeeded ? 'done' : 'failed'), summary: mission.report?.summary,
      at: mission.endedAt || Date.now(), url: mission.world?.siteUrl || '', criticDowngrade: !!mission.world?.criticDowngraded,
      tools: mission.steps.map((s) => ({ id: s.tool, ok: s.status !== 'failed', error: s.error })),
    })).catch(() => { /* best-effort */ });
    import('../../brain/curator.js').then((C) => C.curateTurn(userText)).catch(() => { /* best-effort */ });
  }
  // Learn from success: the steps that worked become a recipe for next time.
  if (out.succeeded && mission.mode !== 'observe') {
    Promise.resolve(learnFromMission(mission.storageKey, { ...out, steps: out.steps }))
      .then((r) => { if (r) emit('learned', { goal: r.goal, steps: r.steps.length, uses: r.uses }); })
      .catch(() => { /* learning is best-effort */ });
    // Phase 10: a success on a site with no playbook writes a DRAFT to skills/learned/ (unused until the user keeps it).
    try {
      const url = mission.world?.siteUrl || '';
      const why = shouldDraft({ succeeded: true, steps: mission.steps, url, existing: loadSkills() });
      if (why) writeLearnedDraft(buildDraft({ goal: String(mission.goal || '').split('\n\n[Sammy\'s shared memory')[0], url, steps: mission.steps, reason: why }));
    } catch { /* drafting is best-effort */ }
  }
  return out;
}

/**
 * Produce a hint for the model about what might have gone wrong and what
 * alternative strategy to try, based on the tool and its result.
 */
function verificationHint(tool, result) {
  const id = tool.id;
  const r = result || {};
  if (id === 'browser_click' || id === 'computer_clickElement') {
    return 'The click may not have landed on the intended element. Try browser_extract to see what is actually on the page, or use a different selector/target.';
  }
  if (id === 'browser_type') {
    return 'The text may not have been entered or the submit may not have navigated. Try a different target or check if the page changed.';
  }
  if (id === 'browser_extract' || id === 'browser_read_page') {
    return 'The page content could not be extracted. The page may still be loading or may block extraction. Try browser_navigate again or wait and retry.';
  }
  if (id === 'browser_navigate' || id === 'browser_open_top_result') {
    return 'Navigation may not have landed on the expected page. Check the current URL and title, then try opening the result again.';
  }
  if (id.startsWith('file_') || id === 'create_document') {
    return 'The file operation may not have completed. Check if the file exists at the expected path before retrying.';
  }
  if (id === 'execute_command') {
    return 'The command may have failed or timed out. Check the error output and try a different command or working directory.';
  }
  return 'The action could not be verified. Observe the current state and try an alternative approach.';
}
