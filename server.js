// ─────────────────────────────────────────────────────────────────────────────
// server.js  —  SAMMY API  (Express, runs on the user's own machine)
//
// Connects the React dashboard to the REAL terminal-Sammy brain/hands/memory —
// no mocks. Six endpoints from the V1 plan, all wired to the existing modules so
// the web app behaves exactly like the terminal:
//
//   GET  /api/health          → liveness + brain state
//   POST /api/chat            → Sammy reply (SSE stream OR JSON); runs hands first
//   GET  /api/briefing        → morning data (greeting, weather, news, goals, recap)
//   GET  /api/live-data       → weather · news · AI news · cricket · github
//   POST /api/action          → run a laptop command (safe auto-runs; disruptive confirm)
//   GET  /api/memory          → what Sammy knows about the user
//   POST /api/session/update  → save project + next step + minutes (Continue Yesterday)
//   GET  /api/session         → today's state + the "Continue Yesterday" recap
//
// Rule Zero holds: actions return REAL results; nothing live is invented. Supabase
// isn't wired yet — this runs on the local file memory so V1 works TODAY; the data
// layer can be swapped to Supabase later without changing these routes.
// ─────────────────────────────────────────────────────────────────────────────
import 'dotenv/config';
import './agent/computer/browserCdp.js'; // PROMOTE orphaned CDP into live capability registry (gated by SAMMY_ENABLE_CDP)
import { mountCompanionRoutes } from './agent/v3/companionRoutes.js';
import { mountManualFixRoutes } from './agent/v3/manualFixRoutes.js';
import { mountFirstRunRoutes } from './agent/v3/firstRunRoutes.js';
import { mountBriefRoutes } from './brain/briefRoutes.js';
import { useLocalServer } from './agent/v3/remote.js';
import { mountV3Routes } from './agent/v3/routes.js'; // structured agent loop — /api/v3/*
import { structuredAvailable } from './agent/v3/llm.js'; // V3 agent routing check
import express from 'express';
import cors from 'cors';
import path from 'path';
import os from 'os';
import fs from 'fs';
import { spawn, execFileSync } from 'child_process';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';

import { streamSammy, askSammy, completeModel, wasRateLimited, setUserApiKeys, getUserKeyCounts } from './core/ai.js';
import { detectLocationMove } from './core/config.js';
import { WHISPER_MODELS } from './core/providerCall.js';
import { isGarbage as sttIsGarbage, tooUncertain as sttTooUncertain } from './voice/stt.js';
import { correctAsrMishears } from './voice/asrCorrections.js';
// Constitution §4/§5/§6/§13 — the understand-first orchestrator + generic risk.
// Gated behind SAMMY_MIND=1 so the proven legacy path stays the safety net
// until this is validated in the wild.
import { understand, recover } from './core/reason.js';
import { verifyStep } from './agent/verifyStep.js';
// Recovery ladder (architecture 14). Pure, deterministic, app-agnostic; wired
// into runSteps() 2026-08-22 so the linear execution path stops giving up on
// the first transient failure.
import { decideRecoveryStage, RECOVERY_STAGE } from './agent/recoveryEngine.js';
// The ALTERNATIVE rung: the same intent re-attempted through a different
// modality. Generic by construction - maps an action's category/effect to the
// primitive verb describing what it was trying to do, never to a substitute app.
import { tryAlternateMethod, alternateAllowed, verbForAction } from './core/alternateMethod.js';
import { assessPlan, classifyGoalRisk, needsConfirmation as riskNeedsConfirmation, effectOf, EFFECT } from './core/risk.js';
import { runVisionGoal } from './agent/visionLoop.js';
import { getWorldState, formatWorldState, startWorldStateHeartbeat } from './core/worldState.js';
import { startBackgroundRefresh } from './core/intelligence/backgroundRefresh.js';
import { research } from './live/research.js';
import { deepResearch, refineResearch } from './live/deepResearch.js';
import { getPersonalizationProfile, setPermission, hasPermission, PERMISSION_CAPABILITIES } from './core/personalization.js';
import { warmAll as warmAllIndexers, setExcludedDirs, rescanWithExclusions, getEntitiesByKind } from './core/intelligence/entityResolver.js';
import { runShadowGoal } from './core/shadowTest.js';
import { oneDriveRoot } from './core/intelligence/indexers/fileIndexer.js';
import { enumerateVolumes } from './core/intelligence/indexers/driveIndexer.js';
import { recent as recentEntitiesList, formatRecentEntities } from './core/intelligence/recentEntities.js';
import { isWhyAsk, recordTurnTrace, lastTraces, formatWhyReply } from './core/explainTrace.js';
import { recordExec, preferenceHints, getRecentExec } from './memory/execHistory.js';
// Reference resolution — see the block above the primitive check in /api/chat.
import { looksLikeReference, resolveReference, recordSelection, currentFrame } from './core/referents.js';
// Capability references — "my usual browser", "whatever I use for PDF". See the
// CAPABILITY REFERENCE block in /api/chat for the measured failures it removes.
import { looksLikeCapabilityReference, resolveCapabilityReference, rewriteWithProvider } from './core/capabilityRef.js';
import { chooseProvider, warmProviderDiscovery } from './core/providers.js';
// STATED preferences, as distinct from the observed habits above — see the
// hints assembly in /api/chat for why both are needed.
import { preferenceSummary } from './core/preferences.js';
import { connectorCapabilitiesBlock, getConnector, listConnectors, isConnectorUsable, usableActionIds } from './connectors/registry.js';
import { executeConnectorAction } from './connectors/dispatch.js';
import { setConnectorToken, deleteConnectorToken } from './connectors/tokenVault.js';
import {
  generatePKCE, signState, verifyState, resolveOAuthConfig, oauthConfigured,
  buildAuthorizeUrl, exchangeCodeForToken,
} from './connectors/oauth.js';
import { randomUUID as oauthNonce } from 'crypto';
import { getSupabaseAdmin, isCloudKey, accountIdFrom } from './core/supabaseAdmin.js';
import { getInstallationId } from './core/installation.js';
// Per-account rate limiting (architecture 29/50). Second layer on top of the
// per-IP limiter, keyed by verified identity rather than by network address.
import { checkAccountBudget } from './core/accountRateLimit.js';
import {
  PHASE as LAT, startTurn as latStart, endTurn as latEnd, runInTurn as latRun,
  measureHere as latMeasure, summary as latSummary, recentTurns as latRecent,
} from './core/latency.js';
// Data lifecycle (architecture 25/39) - real, VERIFIED deletion plus residency
// reporting. Every deletion re-reads afterwards rather than trusting the
// delete call's own success flag.
import { deleteMemories, deleteConversations, deleteMissionRecords, deleteAllIntegrations, deletePersonalArtifacts, deleteEverything } from './core/dataLifecycle.js';
import { residencyOf } from './memory/dataResidency.js';
import { isTestEnv } from './core/dataDir.js';
import { getLinkForInstallation, claimInstallation, unlinkInstallation, getLinksForAccount } from './core/claimLink.js';
import { dispatchToInstallation, fetchPendingCommands, claimCommand, completeCommand } from './core/deviceDispatch.js';
import { getDeviceProfile } from './core/deviceProfile.js';
import { currentPlatform, resolvedRegistry } from './core/capabilities.js';
import { hasGrant, grantPermission, revokePermission, listGrants } from './core/permissions.js';
import { createTask, getTask, listTasks, transitionTask, cancelTask } from './core/taskRuntime.js';
import { classify as classifyMessage, route as routeMessage, ROUTES } from './core/orchestrator.js';
import { scoreIntervention, VERDICT } from './core/proactiveScore.js';
// Deterministic policy decision point + audit trail (architecture 19/26/47),
// wired into callAction() 2026-08-22. policyEngine contains no model call and
// cannot be reached by one - authorization stays outside the model.
import { decide as policyDecide, DECISION as POLICY } from './core/policyEngine.js';
// Semantic capability dispatch (architecture 7), wired 2026-08-22. The second
// path to a capability, taken only when the deterministic regex table resolved
// nothing -- so a request has to be UNDERSTANDABLE, not pattern-matched.
import { resolveCapability, executeCapabilityCall, capabilityInventory } from './core/capabilityGateway.js';
// Universal primitives registered INTO the existing capability registry - no
// second brain. A hosted deployment gets no screen modalities: the only screen
// a server could observe is its own, which is a cross-tenant leak.
import { registerPrimitiveCapabilities, primitiveEnvironment } from './core/primitiveCapabilities.js';
// Precedence: a primitive wins over a regex match when it can address the
// target exactly (structured modality live) and the goal is non-destructive.
import { shouldPreferPrimitive } from './core/primitivePreference.js';
// Environment discovery: what this machine can genuinely do, established by
// real checks rather than assumed from configuration.
import { discoverCapabilities, formatCapabilityReport } from './core/environmentDiscovery.js';
import { runPrimitive } from './core/primitives.js';
import { makeDeps } from './core/primitiveAdapters.js';
// Knowledge layer (architecture 32). The router decides WHETHER to retrieve
// -- deterministic and cheap, because the useful answer is usually no. The
// contract enforces the global/user/live scope boundaries and marks every
// result untrusted.
import { decideRetrieval } from './core/retrievalRouter.js';
// VUOR (architecture 37) - Verified User Outcome Rate. False-success rate is a
// critical safety metric; runSteps() feeds this on every real run.
import { recordRunOutcome, computeVUOR, getMissionRecords } from './agent/vuor.js';
// Durable mission record. A STATE RECORD the loop writes to -- not a second
// engine. Effect class per step is what makes evidence-gated resume possible.
import {
  createMission, updateMission, setStatus, recordStep, recordObservation,
  recordRecovery, finishMission, listMissions, getMission, planResume,
  findResumable, pendingResumeNotice, MISSION_STATUS,
} from './core/mission.js';
import { retrieve as ragRetrieve, hasRagBackend, setRagBackendFromEnv } from './core/ragContract.js';
import { observe as observeUntrusted, SOURCE as UNTRUSTED_SOURCE } from './core/trustBoundary.js';
import { noteInjectionSignals, getInjectionSignals, clearInjectionSignals } from './core/turnSignals.js';
import { estimateMessages, recordUsage, getUsage, inputBudgetFor, fitToBudget } from './core/tokenizer.js';
import { recordAuditEvent, safeTarget, getAuditEvents } from './core/auditLog.js';
import { buildSystemPrompt } from './core/prompt.js';
import { loadProfile, saveProfile, needsOnboarding } from './core/profile.js';
import { loadAllMemory, getActiveGoals, getLearnedFacts, getPendingPromises, saveFact, addGoal } from './memory/memoryManager.js';
import { detectMood, analyzeMessage } from './core/analyzer.js';
import { logTurn, getSessionLogs } from './memory/sessionLogger.js';
import { extractAndSave } from './memory/autoMemory.js';
import { updateToday, getDay, getYesterday } from './memory/sessionState.js';
import { getStore, setStore, getUserStore, setUserStore } from './memory/uiStore.js';
import { listScenes, upsertScene, deleteScene } from './agent/scenes.js';
import { listAlarms, createSammyAlarm, withStoreLock } from './core/alarmStore.js';
import { sendTelegramAlert, telegramAlertsConfigured } from './core/telegramAlerts.js';
import {
  detectActions, runAction, isSafe, tierOf, describeAction, agentCapabilities, buildAgentContext, warmUp, getActionById, isMetaFeedback,
  describeScreen, describeScreenFast, isPhysicalDeviceAction, countRawClauses,
} from './agent/actionEngine.js';
import { mayServe } from './core/capabilityOutcome.js';
import { extractIntents, intentToCommand } from './agent/intentEngine.js';
import { looksLikeAction } from './agent/planner.js';
import { nextOnboardingStep } from './agent/onboardingEngine.js';
// General cross-turn slot filling (architecture: ask when a required parameter
// is missing, never guess). A thin layer over the existing pendingTask/slots
// primitive - not a second memory system.
import { continueSlotFill, maybeBeginSlotFill } from './agent/slotFillingEngine.js';
import { checkGuardian, guardianResponse } from './guardian/protector.js';
import { getRecoveryState, activateRecoveryMode, deactivateRecoveryMode } from './guardian/recoveryMode.js';
import {
  setTopic, getTopic, getTopicMeta, pushEntity, getLastEntity, resolveOrdinal, matchOrdinalReference,
  substitutePronoun, upsertPendingTask, getPendingTasks, clearPendingTask, clearAllPendingTasks,
  isConfirmationPhrase, isCancelPhrase,
} from './agent/conversationState.js';
import { planCompoundTask, executeCompoundTask, resolveTaskSelection, resumeTaskWithSelection, matchCandidateSelection } from './agent/taskPlanner.js';
import { checkMicSanity } from './voice/recorder.js';

import { getWeather } from './live/weather.js';
import { getTopNews } from './live/news.js';
import { getAINews } from './live/ai_news.js';
import { getIndiaMatches } from './live/cricket.js';
import { getGitHubStats } from './live/github.js';
import { getDailyQuote } from './live/quotes.js';
import { getOnThisDay } from './live/wikipedia.js';
import { locationFromIP, getWeather as getWeatherByCoords, getForecastTomorrow, getWeatherHistory, getAirQuality, getCrypto, getCryptoHistory, getNews as getNewsCached, getSports, getCricket, geocodeCity, getStock, getStockHistory, detectStockQuery, detectCoinQueries, wantsHistory, historyRangeDays, getForex, getForexHistory, detectForexQuery, detectPastSportsDate } from './live/liveData.js';
import { detectSportQuery, getTeamSport, getMMA, formatTeamGames, formatMMA, getF1Note } from './live/sports.js';

// Semantic recall + growth/proactive signals are optional — wrap every use so a
// missing model or a cold module never breaks an API call.
let recall = async () => [];
let initRecall = async () => {};
let indexTurn = async () => {};
let ensureCuratedIndexed = async () => {};
let buildGrowthContext = () => '';
let buildProactiveContext = () => '';
let getProactiveNudge = () => null;
let ensureFocus = () => null;
let completeFocus = () => null;
let setFocus = () => null;
let eveningReflection = () => '';
let setProactiveMode = async () => { throw new Error('unavailable'); };
// 2026-07-28: matches insights/proactiveEngine.js's own getProactiveMode()
// default fix — 'quiet' (off unless explicitly enabled), not 'balanced'.
// This stub only runs if the dynamic import below fails entirely.
let getProactiveMode = () => 'quiet';
try { ({ recall, initRecall, indexTurn, ensureCuratedIndexed } = await import('./memory/recall.js')); } catch { /* recall optional */ }
try { ({ buildGrowthContext } = await import('./insights/growthEngine.js')); } catch { /* optional */ }
try {
  ({ buildProactiveContext, getProactiveNudge, ensureFocus, completeFocus, setFocus, eveningReflection, setProactiveMode, getProactiveMode } =
    await import('./insights/proactiveEngine.js'));
} catch { /* optional */ }

// This process's own local install identity — independent of any account.
// Every authenticated request instead resolves ITS OWN storageKey/profile
// fresh (see resolveUserContext + profileFor below); this local one exists
// only for the single-tenant desktop path, where "one process, one user" is
// actually true.
const INSTALLATION_ID = getInstallationId();
const LOCAL_STORAGE_KEY = `installation:${INSTALLATION_ID}`;

// Cached ONLY for the local install (mutated in place by onboarding so
// personalization takes effect live, no restart needed — exactly today's
// behavior). Authenticated/hosted requests never read or write this; they
// always load their own profile fresh via profileFor(ctx).
let LOCAL_PROFILE = await loadProfile(LOCAL_STORAGE_KEY);

// ── Where a request's data lives — THE one-continuous-Sammy rule ────────────
// LOGIN ALONE NEVER SWITCHES THE DATA STORE. A person who uses this local
// install and later logs in keeps their existing local Sammy — memory moves to
// the cloud only through the explicit Tier 2 claim/link flow (consent +
// migration + rollback), never as a side effect of authenticating.
//
// SAMMY_MODE=hosted is for a future getsammy.in server deployment, where there
// is no local installation to serve: every verified session (authenticated OR
// guest — Supabase anonymous sessions carry a real auth.uid) keys by its own
// account namespace, and an unverified request must never fall back to a
// shared local bucket.
const HOSTED_MODE = process.env.SAMMY_MODE === 'hosted';
// Universal primitives are registered HERE, not at the import block, because
// the modality set depends on HOSTED_MODE and a const cannot be read before
// its declaration (temporal dead zone). Caught at boot.
registerPrimitiveCapabilities({ dom: true, uia: !HOSTED_MODE, vision: !HOSTED_MODE });
function storageKeyForCtx(ctx) {
  if (HOSTED_MODE) {
    if (ctx?.accountUserId) return `account:${ctx.accountUserId}`;
    // Middleware 401s unverified hosted requests before any route runs; if we
    // ever get here without a session, refuse rather than share a namespace.
    throw new Error('hosted mode: no verified session to key storage by');
  }
  return LOCAL_STORAGE_KEY;
}
async function profileFor(ctx) {
  const key = storageKeyForCtx(ctx);
  if (key !== LOCAL_STORAGE_KEY) return loadProfile(key);
  return LOCAL_PROFILE;
}

// The USER'S OWN onboarded values win — env is only a dev fallback, never baked in
// for shipped copies (each install is blank until its user onboards themselves).
// These remain LOCAL-install-only display defaults (greeting text, weather city) —
// full per-account personalization of live-data/location is a later phase; see
// docs/sammy-build/03-REQUIREMENTS-REGISTRY.md (WEB-001).
let USER_NAME = LOCAL_PROFILE.name && LOCAL_PROFILE.name !== 'friend' ? LOCAL_PROFILE.name : (process.env.USER_NAME || 'friend');
let USER_CITY = LOCAL_PROFILE.city || process.env.USER_CITY || '';

// THIS user's live location {lat,long,city,country}. Set from browser geolocation
// (client POSTs /api/location) or IP fallback. Weather/news key off this, so each
// user gets THEIR data — and it auto-updates when they move (no confirm prompt).
let USER_LOC = getStore('user-location') || null;
// Layered trust (fixes the "Tenali, BELARUS" bug — IP geolocation resolved to
// the wrong country and got cached forever):
//   1. Browser geolocation (source:'browser') or a city the user SAID in chat
//      (source:'chat') — real signal from the user, never second-guessed.
//   2. The onboarded profile city, geocoded. When the IP's country contradicts
//      the profile city's country, the PROFILE wins (IPs lie; onboarding doesn't).
//   3. Raw IP lookup, last resort only.
// A stored location with no source tag predates this fix and is re-verified.
function setUserLoc(loc, source) {
  USER_LOC = { ...loc, source };
  try { setStore('user-location', USER_LOC); } catch { /* noop */ }
  if (loc.city) USER_CITY = loc.city;
  return USER_LOC;
}
async function ensureLocation(ip) {
  if (USER_LOC?.lat != null && (USER_LOC.source === 'browser' || USER_LOC.source === 'chat')) return USER_LOC;
  const ipLoc = await locationFromIP(ip).catch(() => null);
  const profileCity = (LOCAL_PROFILE.city || '').trim();
  if (profileCity) {
    // Geocode the profile city, using the IP's country only as a disambiguation
    // hint (geocodeCity falls back to unfiltered if the hint finds nothing).
    const geo = await geocodeCity(profileCity, ipLoc?.countryCode ? { countryCode: ipLoc.countryCode } : {}).catch(() => null);
    if (geo?.lat != null) {
      if (ipLoc?.countryCode && geo.countryCode && ipLoc.countryCode !== geo.countryCode) {
        console.log(`[location] IP claims ${ipLoc.city}, ${ipLoc.country} but onboarded city "${geo.city}" is in ${geo.country} — trusting the profile`);
      }
      // Only overwrite if this actually changes something (avoid store churn).
      if (USER_LOC?.lat !== geo.lat || USER_LOC?.long !== geo.long || USER_LOC?.source !== 'profile') setUserLoc(geo, 'profile');
      return USER_LOC;
    }
  }
  if (USER_LOC?.lat != null) return USER_LOC; // keep whatever we had over nothing
  if (ipLoc?.lat != null) setUserLoc(ipLoc, 'ip');
  return USER_LOC;
}
// Legacy helper kept for callers that only need a city string.
async function detectCity() { const l = await locationFromIP('').catch(() => null); return l?.city || ''; }

// ── Per-request user display context — the ONE place that decides whether to
// read the local-install global (single user per process, correct there) or
// this account's own stored location/profile (hosted mode, many concurrent
// accounts per process). Every request-handling path that needs "this user's
// name/city/location" must go through this, not read USER_NAME/USER_CITY/
// USER_LOC directly. See docs/sammy-build/03-REQUIREMENTS-REGISTRY.md MEM-008.
async function resolveUserLocation(ctx, profile) {
  const storageKey = storageKeyForCtx(ctx);
  if (storageKey === LOCAL_STORAGE_KEY) {
    return { name: USER_NAME, city: USER_CITY, loc: USER_LOC, storageKey };
  }
  const loc = await getUserStore(storageKey, 'user-location').catch(() => null);
  return {
    name: profile?.name || 'friend',
    city: loc?.city || profile?.city || '',
    loc,
    storageKey,
  };
}

// Persist a location for THIS account (hosted) or the local-install global —
// mirrors setUserLoc's trust rules but writes to the right place either way.
async function setUserLocFor(ctx, loc, source) {
  const storageKey = storageKeyForCtx(ctx);
  const val = { ...loc, source };
  if (storageKey === LOCAL_STORAGE_KEY) return setUserLoc(loc, source);
  await setUserStore(storageKey, 'user-location', val).catch(() => {});
  return val;
}
const GITHUB_USER = process.env.GITHUB_USERNAME || LOCAL_PROFILE.github || '';
const PORT = Number(process.env.PORT) || 8787;

// Test servers must never silently share a production port — that's how a
// test run could start hammering a real, currently-running local install.
if (isTestEnv() && (PORT === 8787 || PORT === 8788)) {
  console.error(`FATAL: SAMMY_ENV=test refuses to bind port ${PORT} (a production default). Set an explicit non-default PORT.`);
  process.exit(1);
}

// CRASH POLICY (rewritten 2026-08-25, forensic finding A3): the "TEMPORARY
// DIAGNOSTIC" installed 2026-07-28 logged and SWALLOWED both process-level
// failure classes, permanently overriding Node's crash semantics — an
// uncaught exception left a possibly-corrupt server accepting requests with
// no way to restart it. The diagnostic's real goal (visibility) is kept:
// every failure is logged in full. The swallow is not: after a short grace
// period to flush the log lines, the process EXITS with a nonzero code so
// the supervisor (Electron relaunch / NSSM / the user) sees a death instead
// of serving from undefined state.
const _crashExit = (code) => setTimeout(() => process.exit(code), 250).unref?.();
process.on('unhandledRejection', (reason) => {
  console.error('\n\n🔴 UNHANDLED REJECTION — crashing deliberately (state can no longer be trusted)');
  console.error('Reason:', reason);
  if (reason && reason.stack) console.error('Stack:', reason.stack);
  console.error('🔴 end\n\n');
  _crashExit(1);
});
process.on('uncaughtException', (err) => {
  console.error('\n\n🔴 UNCAUGHT EXCEPTION — crashing deliberately (state can no longer be trusted)');
  console.error('Error:', err);
  if (err && err.stack) console.error('Stack:', err.stack);
  console.error('🔴 end\n\n');
  _crashExit(1);
});

const app = express();
// ─────────────────────────────────────────────────────────────────────────────
// SECURITY — layered, from entry to exit:
//   1. Strict CORS (only origins we name — no wildcard once hosted)
//   2. Hardened response headers
//   3. Per-IP rate limits with strike-based lockout (bots get banned, not served)
//   4. Optional login gate: Supabase-verified Google session + email allowlist
//      (REQUIRE_AUTH=true in production; localhost dev stays frictionless)
// No secrets ever leave the server; the frontend holds only the public anon key.
// ─────────────────────────────────────────────────────────────────────────────
app.disable('x-powered-by'); // don't advertise the stack
// Only trust a proxy's X-Forwarded-For when actually hosted behind one. The app
// normally runs locally per-user with NO proxy — trusting it there would let a
// caller spoof X-Forwarded-For and dodge the per-IP rate limit / lockout.
app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : false);

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'http://localhost:5173,http://localhost:5174')
  .split(',').map((s) => s.trim()).filter(Boolean);
app.use(cors({
  origin: (origin, cb) => cb(null, !origin || ALLOWED_ORIGINS.includes(origin)),
  methods: ['GET', 'POST', 'DELETE'],
  maxAge: 600,
}));

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // microphone=(self) — NOT camera/geolocation's blanket disable. Found live
  // (2026-07-22, founder report + screenshot): voice input was fully broken
  // ("Mic blocked — allow microphone access.") in the founder's OWN real
  // browser, not just this sandbox — root cause was THIS header. `()` means
  // "no origin may request this permission, not even the page itself," so
  // getUserMedia({audio:true}) was being killed by the browser before any
  // real permission prompt could ever appear, no matter what the user
  // clicked. Sammy's own mic button (public/app.js's recordOnce()) is a real,
  // intentional, same-origin use of the microphone — `(self)` allows exactly
  // that while still blocking any embedded third-party content from using
  // it, which was the actual security intent here. Camera/geolocation stay
  // fully disabled — nothing in this app uses either browser API.
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=()');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  // Supabase origins for the CSP allowlist, derived from the SAME env var the
  // server authenticates against. Returns [] when unconfigured (a purely local
  // install needs no Supabase origin, and allowlisting one it never contacts
  // would be a pointless widening of the policy).
  // eslint-disable-next-line no-inner-declarations
  function supabaseCspOrigins() {
    const url = process.env.SUPABASE_URL || '';
    if (!url) return [];
    try {
      const { origin, host } = new URL(url);
      return [origin, `wss://${host}`]; // REST/auth over https, realtime over wss
    } catch { return []; } // malformed env value: allowlist nothing rather than a broken token
  }

  // Content-Security-Policy (2026-07-22 security pass) — the one meaningful
  // header that was missing here; everything else (frame/sniff/referrer/
  // permissions) was already in place. Scoped by actually reading what the
  // frontend loads, not guessed: Google Fonts (style/font-src), the Supabase
  // JS client loaded from esm.sh for cloud backup/auth (script-src) talking
  // to this project's own Supabase REST + realtime endpoints (connect-src),
  // BigDataCloud's keyless reverse-geocoder the client calls directly
  // (connect-src), the inline data: SVG noise texture in app.css and the
  // TTS <audio> element's blob: URL (img-src/media-src). script-src has no
  // 'unsafe-inline' — nothing here uses inline <script> tags; style-src
  // needs it only for the handful of inline style="" attributes already in
  // index.html, a far smaller XSS surface than inline script.
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self' https://esm.sh",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    // https: added 2026-09-17: the dashboard's news cards show each article's
    // own thumbnail from its publisher, and 'self' alone blocked every one of
    // them. Images cannot execute script, so this does not widen XSS surface.
    "img-src 'self' data: https:",
    "media-src 'self' blob:",
    // CSP connect-src is DERIVED from the configured Supabase project, never
    // hardcoded (2026-08-22 forensic audit, second pass).
    //
    // THE BUG THIS FIXES — and it was a live, product-breaking one. This line
    // hardcoded a specific Supabase project host — one that no longer
    // exists. The real configured project is different. Because a CSP
    // connect-src is an ALLOWLIST, the browser was silently blocking every
    // request the dashboard made to the real Supabase host: sign-in, session
    // refresh, cloud memory sync, realtime — all of it, with no server-side
    // error to notice, only a console CSP violation in the user's browser.
    //
    // Deriving it from the same env var the server itself uses makes the two
    // impossible to drift apart again. Falls back to no Supabase origin at all
    // when unconfigured, which is correct for a purely local install.
    ['connect-src', "'self'", 'https://api.bigdatacloud.net', ...supabaseCspOrigins()].join(' '),
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; '));
  next();
});

// GET /config.js — the browser's public config, SERVED FROM ENV (2026-08-22).
//
// public/config.js was a checked-in static file with the Supabase project host
// and publishable key hardcoded, and it pointed at a project that no longer
// exists — so the dashboard's sign-in and cloud sync were aimed at a dead host
// even when the server itself was correctly configured. Two copies of the same
// fact (server env vs. a committed file) will always drift; this removes one.
//
// Registered BEFORE express.static so it wins over the file on disk. Only
// PUBLIC values are ever emitted here: the Supabase publishable key is public
// by design (Row-Level Security protects the data, not the key). The service
// role key and every model API key are read from env server-side and are
// deliberately not referenced in this handler at all.
app.get('/config.js', (_req, res) => {
  const cfg = {
    SUPABASE_URL: process.env.SUPABASE_URL || '',
    SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY || '',
  };
  res.type('application/javascript');
  res.setHeader('Cache-Control', 'no-store'); // must never be cached across a reconfiguration
  res.send(
    '// Generated by server.js from environment — do not edit, and do not\n' +
    '// re-add a committed copy of this file (it drifts from the server).\n' +
    'window.SAMMY_CONFIG = ' + JSON.stringify(cfg, null, 2) + ';\n',
  );
});

app.use(express.json({ limit: '6mb' })); // STT sends up to ~30s of base64 audio

// Serve the built dashboard UI (if present) so the installed app is ONE process:
// drop the dashboard's build output into ./public and it's served at http://localhost:PORT.
// If ./public has no index.html, the JSON '/' route below answers instead (dev mode).
// The app shell (html/js/css) must NEVER be cached stale — a locally-updated app
// should always load its newest UI. Force revalidation on those; let real assets cache.
try {
  app.use(express.static(path.join(process.cwd(), 'public'), {
    // The built dashboard is sammy.html. index.html is a stale 5 KB page from
    // before the UI swap (no wake word, no alarm popup fix, no panels), and it
    // was what http://localhost:PORT — the launcher and the desktop app — loaded.
    index: 'sammy.html',
    setHeaders: (res, p) => {
      if (/\.(html|js|css)$/i.test(p)) res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    },
  }));
} catch { /* no public dir yet */ }

// ── 3. Rate limits + lockout ──────────────────────────────────────────────
// Per-minute budgets per IP. Blowing a budget = a strike; 8 strikes in 10 min
// = 30-minute IP lockout. Failed logins count double.
const rl = { counts: new Map(), strikes: new Map(), blocked: new Map() };
const RL_RULES = [
  { re: /^\/(chat|action)/, perMin: 20 },
  { re: /^\/(tts|stt|voice)/, perMin: 40 },
  { re: /.*/, perMin: 150 },
];
function strike(ip, weight = 1) {
  const now = Date.now();
  const s = (rl.strikes.get(ip) || []).filter((t) => now - t < 10 * 60_000);
  for (let i = 0; i < weight; i++) s.push(now);
  rl.strikes.set(ip, s);
  if (s.length >= 8) {
    rl.blocked.set(ip, now + 30 * 60_000);
    console.log(`[security] locked out ${ip} for 30 min (${s.length} strikes)`);
  }
}
setInterval(() => { rl.counts.clear(); }, 60_000);          // fresh minute windows
setInterval(() => {                                          // purge expired blocks
  const now = Date.now();
  for (const [ip, until] of rl.blocked) if (until < now) rl.blocked.delete(ip);
}, 5 * 60_000);

app.use('/api', (req, res, next) => {
  // Benchmark mode + health check: skip rate limiting
  const isBenchmark = req.query?.benchmark === '1' || req.headers['x-benchmark'] === '1';
  // /listen/*: 5 s mic-light heartbeat from each page; /v3/glow: the working-glow overlay's 4-per-second poll (240/min, over the
  // 150/min budget — counting it locked the whole API out for 30 min). Both are cheap reads that must never lock the UI out.
  const isHealth = req.path === '/health' || req.path === '/api/health' || req.path.startsWith('/listen/') || req.path === '/v3/glow';
  const ip = req.ip || req.socket.remoteAddress || '?';
  // The owner's own desktop (this server binds to loopback only). Its UI, voice daemon and overlays poll many routes; a burst
  // here once locked the user out of their own assistant for 30 min, so every voice command failed (2026-12-03). Never limit it.
  const isOwner = /^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(ip);
  if (isOwner) return next();
  if (!isBenchmark && !isHealth) {
    const until = rl.blocked.get(ip);
    if (until && Date.now() < until) {
      return res.status(429).json({ error: 'locked_out', retryAfterSec: Math.ceil((until - Date.now()) / 1000) });
    }
  }
  const rule = RL_RULES.find((r) => r.re.test(req.path));
  const key = `${ip}|${rule.perMin}`;
  const n = (rl.counts.get(key) || 0) + 1;
  rl.counts.set(key, n);
  if (!isBenchmark && !isHealth && n > rule.perMin) {
    strike(ip);
    if (n === rule.perMin + 1) console.log(`[security] rate limit hit by ${ip} on ${req.path}`);
    return res.status(429).json({ error: 'rate_limited', retryAfterSec: 60 });
  }
  next();
});

// ── 4. Identity: UserContext resolved ONCE per request ──────────────────────
// Every /api request gets exactly one server-resolved identity (req.ctx).
// Nothing downstream ever re-derives identity or trusts a user_id/email from
// the request body — that is the whole point (SEC-001).
//
// Opportunistic auth: a bearer token is ALWAYS verified when present, even
// with REQUIRE_AUTH=false — so a local install's owner can log in later and
// become `authenticated` without flipping any server mode. REQUIRE_AUTH only
// decides what happens when NO valid token is presented:
//   REQUIRE_AUTH=false (desktop default) → authMode 'local-only', identity is
//     this install's permanent installation_id. Exactly today's behavior.
//   REQUIRE_AUTH=true (hosted gate)      → 401, as before.
// 'guest' authMode is reserved for Tier 2 (Supabase anonymous sessions).
const REQUIRE_AUTH = process.env.REQUIRE_AUTH === 'true';
const ALLOWED_EMAILS = (process.env.ALLOWED_EMAILS || '')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
// NO hardcoded project fallback (2026-08-22 forensic audit). This used to
// default to a Supabase project that no longer exists, so any deployment that
// forgot SUPABASE_URL silently pointed every auth call at a dead host and
// failed with a confusing network error instead of a clear misconfiguration.
// Empty string means "cloud not configured", which every call site below
// already handles as offline/local-only — an honest, loud default.
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
// INSTALLATION_ID already resolved above (near LOCAL_STORAGE_KEY).
const authCache = new Map(); // token → { accountUserId, email, isAnonymous, exp }

// Server-side Supabase client (service role) — the ONE shared client from
// core/supabaseAdmin.js (also used by the memory/profile cloud adapters).
// Returns null when unconfigured, so a keyless local install stays offline.
const supabaseAdmin = getSupabaseAdmin;

async function verifySession(token) {
  const hit = authCache.get(token);
  if (hit && hit.exp > Date.now()) return hit;
  let user = null;
  let providerError = null; // network/provider failure — distinct from an invalid token
  let timedOut = false;
  const admin = supabaseAdmin();
  if (admin) {
    // AUTH PROVIDER TIMEOUT (2026-08-25, finding C4 companion): the admin
    // lookup had no deadline — one stalled Supabase connection hung EVERY
    // /api request behind it. Bounded at 8s; a timeout is a provider error,
    // not proof of a bad token.
    const started = Date.now();
    try {
      const { data, error } = await admin.auth.getUser(token);
      if (!error) user = data?.user || null;
      else providerError = error;
    } catch (e) {
      providerError = e;
      timedOut = Date.now() - started >= 7500;
    }
  } else {
    // No service-role key configured — fall back to the anon-key user lookup
    // (same verification guarantee: Supabase itself validates the JWT).
    const anonKey = process.env.SUPABASE_ANON_KEY || '';
    // Both are required for this path. SUPABASE_URL no longer carries a
    // hardcoded project fallback (see its declaration above), so guard it
    // here rather than issuing a fetch against "/auth/v1/user" with no host.
    if (!anonKey || !SUPABASE_URL) return { __unavailable: true };
    try {
      const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
        headers: { Authorization: `Bearer ${token}`, apikey: anonKey },
        signal: AbortSignal.timeout(6000),
      });
      if (r.ok) user = await r.json();
      else if (r.status >= 500) providerError = new Error(`auth_provider_${r.status}`);
    } catch (e) {
      providerError = e;
      timedOut = e?.name === 'TimeoutError' || e?.code === 'ABORT_ERR';
    }
  }
  // PROVIDER OUTAGE ≠ INVALID TOKEN (2026-08-25, forensic finding C4): this
  // used to return null for both, and resolveUserContext mapped null to
  // invalid_session → strike(ip, 2). A real user retrying during a Supabase
  // hiccup locked themselves out in ~4 tries (8 strikes → 30-minute ban).
  // The sentinel distinguishes "we could not ask" from "the answer was no":
  // callers treat __unavailable as a 503 with NO strike.
  if (providerError && !user) return { __unavailable: true, timedOut };
  if (!user?.id) return null;
  const session = {
    accountUserId: user.id,
    email: (user.email || '').toLowerCase() || undefined,
    isAnonymous: !!user.is_anonymous,
  };
  if (authCache.size > 500) authCache.clear();
  authCache.set(token, { ...session, exp: Date.now() + 60_000 });
  return session;
}

// The ONE place identity is decided. Attaches req.ctx (UserContext):
//   { accountUserId?, deviceId?, installationId, authMode, email? }
async function resolveUserContext(req) {
  const deviceId = typeof req.headers['x-sammy-device'] === 'string'
    ? req.headers['x-sammy-device'].slice(0, 64) : undefined;
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (token) {
    const session = await verifySession(token).catch(() => null);
    if (session?.__unavailable) return { error: 'auth_unavailable' };
    if (!session) return { error: 'invalid_session' };
    // ALLOWLIST COVERS ANONYMOUS SESSIONS TOO (2026-08-25, finding C5): the
    // email check used to be skipped for any session without an email — and
    // Supabase anonymous users have none — so on a hosted deploy with an
    // allowlist configured, anonymous sign-ins sailed past it as 'guest'.
    // When an allowlist exists it is the rule; a guest identity is only
    // acceptable when the operator asked for open guest access by leaving
    // the list empty.
    if (ALLOWED_EMAILS.length) {
      const identifiedBy = session.email
        || (session.isAnonymous ? `anon:${session.accountUserId}` : '');
      if (!identifiedBy || !ALLOWED_EMAILS.includes(identifiedBy)) {
        return { error: 'not_allowed' };
      }
    }
    return {
      ctx: {
        accountUserId: session.accountUserId,
        deviceId,
        installationId: INSTALLATION_ID,
        authMode: session.isAnonymous ? 'guest' : 'authenticated',
        email: session.email,
      },
    };
  }
  // HOSTED_MODE has no local install to fall back to — 'local-only' isn't a
  // coherent identity there, so a hosted deployment always requires a
  // verified token, regardless of REQUIRE_AUTH (a local-desktop-only knob).
  if (!REQUIRE_AUTH && !HOSTED_MODE) {
    return { ctx: { deviceId, installationId: INSTALLATION_ID, authMode: 'local-only' } };
  }
  return { error: 'login_required' };
}

app.use('/api', async (req, res, next) => {
  if (req.path === '/health') return next();
  const ip = req.ip || req.socket.remoteAddress || '?';
  const { ctx, error } = await resolveUserContext(req);
  if (error) {
    // OUTAGE ≠ HOSTILITY (2026-08-25, finding C4): 'auth_unavailable' means
    // the identity provider could not be reached — the caller may be a
    // perfectly valid user mid-outage. It earns NO strike and returns 503 so
    // clients can retry-with-backoff instead of re-authenticating.
    const isProviderOutage = error === 'auth_unavailable';
    if (error !== 'login_required' && !isProviderOutage) strike(ip, 2);
    return res.status(isProviderOutage ? 503 : error === 'not_allowed' ? 403 : 401).json({ error });
  }
  req.ctx = ctx;
  req.userEmail = ctx.email; // backward compat for existing log lines

  // ── PER-ACCOUNT RATE LIMIT (architecture §29/§50, wired 2026-08-22) ──────
  // core/accountRateLimit.js was complete, correct and called by NOTHING — its
  // own header describes precisely this call site ("runs after identity
  // resolution, when a verified accountUserId is actually available") and that
  // wiring was never done, so the second layer it describes did not exist.
  //
  // The per-IP limiter above is still the first line and is untouched, but it
  // cannot see WHICH authenticated account is asking: every account behind one
  // NAT shares a bucket, and one account rotating IPs is bounded by nothing.
  // That gap is real the moment Sammy serves strangers.
  //
  // Deliberately does NOT apply to 'local-only' — a desktop install is
  // single-user by construction, so "one account exhausting shared resources
  // for others" is not a coherent threat there, and the IP layer already
  // covers a local install's own abuse case.
  if (ctx.accountUserId && (ctx.authMode === 'guest' || ctx.authMode === 'authenticated')) {
    // BYOK accounts draw on their own provider keys rather than the shared
    // pool, so they get a materially looser budget — the tier the module
    // already anticipates.
    let tier = ctx.authMode === 'guest' ? 'guest' : 'authenticated';
    try {
      const counts = getUserKeyCounts?.(storageKeyForCtx(ctx));
      if (counts && (counts.groq > 0 || counts.gemini > 0)) tier = 'byok';
    } catch { /* unknown BYOK state falls back to the tighter tier, never the looser */ }

    const bucket = /\/(tts|stt|voice)/.test(req.path) ? 'voice' : 'chat';
    const limited = checkAccountBudget(ctx.accountUserId, tier, bucket);
    if (limited) {
      return res.status(429).json({
        error: 'account_rate_limited',
        bucket: limited.bucket,
        retryAfterSec: limited.retryAfterSec,
        message: "You're going faster than your plan allows right now — give it a minute and try again.",
      });
    }
  }
  next();
});

// ── LATENCY TURN BOUNDARY (2026-08-25 forensic audit) ───────────────────────
// The directive asks which phase of a request dominates; the audit found the
// repository could not answer, because it measured nothing. This is the one
// place a turn opens and closes.
//
// WHY A MIDDLEWARE AND NOT TIMERS IN THE HANDLER. /api/chat has 67 separate
// exit points. A timer written at the end of the handler would miss 66 of
// them, and — worse — would miss exactly the interesting ones: the refusals,
// the confirmation prompts, the early returns that ARE the slow paths when
// something is wrong. `res.on('finish')` fires once for every response the
// route can possibly produce, including thrown errors handled upstream.
//
// The turn is made AMBIENT (AsyncLocalStorage) rather than attached to `req`,
// so that a model call inside core/ai.js or a verification inside
// agent/verifyStep.js can record against it without every signature between
// here and there growing a parameter that a future call site will forget.
app.use('/api', (req, res, next) => {
  if (req.path === '/health' || req.path === '/latency') return next();
  const turn = latStart(req.path === '/chat' ? 'chat' : req.path.replace(/^\//, '').slice(0, 24));
  // Register BEFORE handing off, so a handler that responds synchronously is
  // still closed. 'finish' fires on the response completing; 'close' covers a
  // client that hung up mid-stream, which would otherwise leak an open turn.
  let closed = false;
  const done = () => { if (!closed) { closed = true; latEnd(turn); } };
  res.on('finish', done);
  res.on('close', done);
  latRun(turn, () => next());
});

// GET /api/latency — where the time actually goes, measured, for this process.
// Deliberately carries phase names and durations only: no message text, no
// parameters, no targets. That record belongs to /api/audit, which has its own
// redaction rules; timing must not quietly become a second copy of it.
app.get('/api/latency', (req, res) => {
  const detail = req.query?.detail === '1';
  res.json({
    ...latSummary(),
    ...(detail ? { recent: latRecent(20) } : {}),
  });
});

// Fast identity round-trip check (also used by Step A verification). Note:
// storageKey stays 'installation:*' even when authenticated — login never
// switches the store (see storageKeyForCtx / the one-continuous-Sammy rule).
app.get('/api/whoami', (req, res) => {
  res.json({ ...req.ctx, hostedMode: HOSTED_MODE, storageKey: storageKeyForCtx(req.ctx) });
});

// GET /api/capabilities — "what can THIS device actually do?" (WEB-004). The
// future frontend asks instead of assuming; a hosted/web session never shows
// Windows-only device-control affordances.
app.get('/api/capabilities', (_req, res) => {
  res.json({ platform: currentPlatform(HOSTED_MODE), capabilities: resolvedRegistry(HOSTED_MODE) });
});

// GET /api/orchestrate?m=... — inspect how the orchestrator would route a
// message WITHOUT running it (deterministic, no LLM, no side effects). Lets
// the future UI and tests see the "top thing" decision directly.
app.get('/api/orchestrate', (req, res) => {
  res.json(routeMessage((req.query.m || '').toString()));
});

// GET /api/live-data/status — Rule Zero for live data: report each source's
// real freshness and failure state, never imply data is fresh when it isn't.
// Derived from THIS request's own cache entry in _liveCache (per-location,
// not a shared global — MEM-008), not fabricated. A source with null data =
// it genuinely failed or has no key; the UI must show that honestly, not a
// stale/fake value.
app.get('/api/live-data/status', async (req, res) => {
  const profile = await profileFor(req.ctx).catch(() => null);
  const { city, loc } = await resolveUserLocation(req.ctx, profile).catch(() => ({ city: '', loc: null }));
  const cacheKey = loc?.lat != null ? `${Math.round(loc.lat * 10) / 10},${Math.round(loc.long * 10) / 10}` : (city || 'default');
  const hit = _liveCache.get(cacheKey);
  const at = hit?.at || 0;
  const ageMs = at ? Date.now() - at : null;
  const fresh = at ? ageMs < 15 * 60_000 : false;
  const d = hit?.data || {};
  const KEYED = {
    news: !!process.env.CURRENTS_API_KEY || !!process.env.NEWSAPI_KEY,
    aiNews: !!process.env.NEWSAPI_KEY,
    cricket: !!process.env.SPORTMONKS_API_KEY || !!process.env.CRICKET_API_KEY,
    github: !!GITHUB_USER,
  };
  const sourceState = (key, sourceName, keyless) => {
    const value = d[key];
    const present = Array.isArray(value) ? value.length > 0 : value != null;
    return {
      source: sourceName,
      keyless: keyless !== false,
      keyed: KEYED[key] ?? null,
      lastFetchAt: at ? new Date(at).toISOString() : null,
      ageSeconds: ageMs != null ? Math.round(ageMs / 1000) : null,
      fresh,
      // Honest failure state: no data + (keyless OR keyed) = it genuinely
      // failed this cycle; no data + not keyed = needs setup, not a failure.
      status: present ? 'ok' : (KEYED[key] === false ? 'needs_key' : 'unavailable'),
    };
  };
  res.json({
    fetchedAt: at ? new Date(at).toISOString() : null,
    fresh,
    sources: {
      weather: sourceState('weather', 'Open-Meteo', true),
      news: sourceState('news', 'Currents/NewsAPI', false),
      aiNews: sourceState('aiNews', 'NewsAPI', false),
      crypto: sourceState('crypto', 'CoinGecko', true),
      markets: sourceState('markets', 'Yahoo Finance', true),
      cricket: sourceState('cricket', 'SportMonks/CricAPI', false),
      football: sourceState('football', 'TheSportsDB', true),
      tech: sourceState('tech', 'HackerNews', true),
      github: sourceState('github', 'GitHub API', false),
    },
  });
});

// ── Installation claim/link (Tier 2) — permission record only, moves zero
// bytes of memory. installationId is ALWAYS req.ctx's own resolved value,
// never client-supplied — you can only claim the installation you are
// physically running. Requires a verified account (not local-only/guest).
app.get('/api/installation/link', async (req, res) => {
  try {
    const link = await getLinkForInstallation(req.ctx.installationId);
    res.json({ installationId: req.ctx.installationId, link: link || null });
  } catch (e) { res.status(500).json({ error: 'link_lookup_failed', detail: e.message }); }
});

app.post('/api/installation/claim', async (req, res) => {
  if (req.ctx?.authMode !== 'authenticated') {
    return res.status(403).json({ error: 'must_be_authenticated' });
  }
  try {
    const result = await claimInstallation(req.ctx.installationId, req.ctx.accountUserId);
    if (!result.ok) return res.status(409).json(result);
    res.json(result);
  } catch (e) { res.status(500).json({ error: 'claim_failed', detail: e.message }); }
});

app.delete('/api/installation/claim', async (req, res) => {
  if (req.ctx?.authMode !== 'authenticated') {
    return res.status(403).json({ error: 'must_be_authenticated' });
  }
  try {
    const result = await unlinkInstallation(req.ctx.installationId, req.ctx.accountUserId);
    if (!result.ok) return res.status(409).json(result);
    res.json(result);
  } catch (e) { res.status(500).json({ error: 'unlink_failed', detail: e.message }); }
});

// ── Device profile + claimed-installation lookup (Phase G) — NOT a general
// device registry. Audited and corrected 2026-07-08 after a naming accuracy
// check: `installation_account_links` (core/claimLink.js, TIER2-001) was
// designed for exactly one thing — an authenticated account explicitly
// claiming ownership of a local DESKTOP Sammy installation, identified by the
// installation_id core/installation.js generates on that install's first
// boot. It has no concept of a browser tab, a hosted/web session, or a mobile
// app (none of those have an installation_id at all — hosted mode's req.ctx
// is built from accountUserId alone). It also does not include an UNCLAIMED
// local installation, even one actively running right now. So: this table
// answers "which desktop installations has this account explicitly linked,"
// not "every device this account has ever used Sammy from." The endpoint
// below is named and shaped to say exactly that, not "devices" — renamed from
// an earlier, overclaiming `/api/account/devices` name+shape before this was
// caught. Real cross-device dispatch (routing an action to a claimed
// installation that ISN'T the one answering the current request) still does
// not exist — that needs a live connection layer (websocket/long-poll)
// between the hosted server and each running desktop install, which nothing
// in this codebase has ever implemented.
app.get('/api/device/profile', async (req, res) => {
  try {
    const profile = await getDeviceProfile();
    res.json({
      installationId: req.ctx.installationId,
      isThisDevice: true, // the device answering THIS request — always true, never someone else's
      hostedMode: HOSTED_MODE,
      ...profile,
    });
  } catch (e) { res.status(500).json({ error: 'device_profile_failed', detail: e.message }); }
});

// GET /api/account/claimed-installations — every DESKTOP installation this
// account has explicitly claimed via TIER2-001 (active or unlinked). This is
// NOT the current browser/hosted session (which has no installation_id), NOT
// a mobile device (no such app exists), and NOT an installation that's
// running but was never claimed. Only installation identity + link status/
// timestamps — no capability data for any installation other than the one
// currently answering (no live channel to ask a different one). Authenticated
// accounts only (installations aren't linkable without one — TIER2-001).
app.get('/api/account/claimed-installations', async (req, res) => {
  if (req.ctx?.authMode !== 'authenticated') {
    return res.status(403).json({ error: 'must_be_authenticated' });
  }
  try {
    const links = await getLinksForAccount(req.ctx.accountUserId);
    res.json({
      note: 'Claimed desktop Sammy installations only — not browser sessions, not mobile, not unclaimed installs.',
      claimedInstallations: links.map((l) => ({
        installationId: l.installation_id,
        status: l.status,
        linkedAt: l.linked_at,
        isThisRequest: l.installation_id === req.ctx.installationId,
      })),
    });
  } catch (e) { res.status(500).json({ error: 'lookup_failed', detail: e.message }); }
});

// ── Connector platform routes (generic, manifest-driven — zero per-connector
// logic; adding an OAuth connector never touches these). See
// docs/sammy-build/16-CONNECTOR-SDK-ARCHITECTURE.md §3. ────────────────────────

// Short-lived server-side store for the PKCE verifier between authorize and
// callback, keyed by the state nonce. In-memory is correct for the single
// desktop server; a multi-instance hosted deployment would move this to a
// shared TTL store (documented, not needed today). Entries self-expire.
const _oauthPending = new Map(); // nonce -> { verifier, storageKey, connectorId, at }
const OAUTH_PENDING_TTL_MS = 10 * 60 * 1000;
function sweepOAuthPending() {
  const now = Date.now();
  for (const [k, v] of _oauthPending) if (now - v.at > OAUTH_PENDING_TTL_MS) _oauthPending.delete(k);
}

// The redirect_uri MUST be byte-identical in authorize and callback AND match
// what's registered in the provider's OAuth app. Prefer an explicit public base
// URL (set once the founder registers the app) so proxies/ports can't drift it.
function connectorRedirectUri(req, id) {
  const base = (process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
  return `${base}/api/connectors/${id}/callback`;
}

// List every connector + whether THIS caller has it connected — drives a future
// "connections" settings surface. Honest: reports auth type and configured-ness.
app.get('/api/connectors', async (req, res) => {
  try {
    const storageKey = storageKeyForCtx(req.ctx);
    const list = await listConnectors();
    const out = [];
    for (const m of list) {
      out.push({
        id: m.id, name: m.name, version: m.version, authType: m.authType,
        capabilities: m.capabilities || [], resources: m.resources || [],
        connected: await isConnectorUsable(m, storageKey).catch(() => false),
        configuredOnServer: m.authType === 'oauth2' ? oauthConfigured(m) : true,
      });
    }
    res.json({ connectors: out });
  } catch (e) { res.status(500).json({ error: 'connector_list_failed', detail: e.message }); }
});

// Begin an OAuth2 authorization: resolve identity HERE (the callback can't — it's
// a bare provider redirect with no auth header), sign it into the state, redirect
// to the provider's consent screen.
app.get('/api/connectors/:id/authorize', async (req, res) => {
  try {
    const id = req.params.id;
    const manifest = await getConnector(id);
    if (!manifest) return res.status(404).json({ error: 'unknown_connector' });
    if (manifest.authType !== 'oauth2') return res.status(400).json({ error: 'not_oauth2', detail: `${manifest.name} does not use OAuth.` });
    if (!oauthConfigured(manifest)) {
      return res.status(503).json({ error: 'oauth_not_configured', detail: `${manifest.name}'s OAuth app isn't set up on this server yet (missing client id/secret or encryption key).` });
    }
    const storageKey = storageKeyForCtx(req.ctx); // captured now, trusted (signed) at callback
    const cfg = resolveOAuthConfig(manifest);
    const { verifier, challenge } = generatePKCE();
    const nonce = oauthNonce();
    sweepOAuthPending();
    _oauthPending.set(nonce, { verifier, storageKey, connectorId: id, at: Date.now() });
    const state = signState({ connectorId: id, storageKey, nonce });
    const url = buildAuthorizeUrl(cfg, { redirectUri: connectorRedirectUri(req, id), state, codeChallenge: challenge });
    res.redirect(url);
  } catch (e) { res.status(500).json({ error: 'authorize_failed', detail: e.message }); }
});

// OAuth2 redirect target: verify state, exchange the code, encrypt+store the
// token. Trust the storageKey from the SIGNED state (the browser redirect has no
// auth header). Never persist anything on a failed/forged/expired callback.
app.get('/api/connectors/:id/callback', async (req, res) => {
  const id = req.params.id;
  // HTML-ESCAPED RESPONSES (2026-08-25, forensic finding C6): `id` comes from
  // the URL path and provider `error` from the query string — both attacker-
  // controllable, both previously interpolated into this HTML raw. CSP blocks
  // script execution, but arbitrary injected markup on a "you can close this
  // tab" page is ready-made phishing content. Every dynamic value is now
  // entity-encoded before it touches the document.
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fail = (msg) => res.status(400).send(`<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;padding:2rem"><h3>Couldn't connect ${esc(id)}</h3><p>${esc(msg)}</p><p>You can close this tab and try again.</p></body>`);
  try {
    const { code, state, error } = req.query;
    if (error) return fail(`The provider returned "${String(error).slice(0, 80)}" (you may have declined access).`);
    if (!code || !state) return fail('Missing authorization code or state.');
    const payload = verifyState(String(state));
    if (!payload || payload.connectorId !== id) return fail('This authorization link is invalid or expired. Start again from Sammy.');
    const pending = _oauthPending.get(payload.nonce);
    if (!pending) return fail('This authorization expired (took longer than 10 minutes). Start again from Sammy.');
    _oauthPending.delete(payload.nonce); // single-use, whatever happens next

    const manifest = await getConnector(id);
    const cfg = manifest && resolveOAuthConfig(manifest);
    if (!cfg) return fail('This connector is no longer configured on the server.');
    const token = await exchangeCodeForToken(cfg, {
      code: String(code), redirectUri: connectorRedirectUri(req, id), codeVerifier: pending.verifier,
    });
    await setConnectorToken(pending.storageKey, id, token);
    res.send(`<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;padding:2rem"><h3>✅ ${esc(manifest.name)} connected</h3><p>Sammy can now use ${esc(manifest.name)} for you. You can close this tab.</p></body>`);
  } catch (e) { fail(String(e.message || e).slice(0, 160)); }
});

// Disconnect a connector for THIS caller — deletes the stored token honestly.
app.delete('/api/connectors/:id', async (req, res) => {
  try {
    const storageKey = storageKeyForCtx(req.ctx);
    const r = await deleteConnectorToken(storageKey, req.params.id);
    res.json({ ok: !!r.ok, disconnected: req.params.id });
  } catch (e) { res.status(500).json({ error: 'disconnect_failed', detail: e.message }); }
});

// ── Live data, cached 15 min (don't re-fetch on every chat turn) ─────────────
// Cached PER LOCATION, not in one shared slot — two users in different cities
// must never see each other's weather/news. The cache key is the resolved
// location's coordinates (or city string), never a mutable global pointer, so
// sharing a cache entry across users who happen to be in the same city stays
// correct and free-tier-friendly, while different cities never collide.
// See docs/sammy-build/03-REQUIREMENTS-REGISTRY.md MEM-008.
const _liveCache = new Map(); // cacheKey -> { at, data }

// Keyless live fetchers (Yahoo / TheSportsDB / HackerNews) — real or null.
async function fetchMarkets() {
  const quote = async (sym) => {
    const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&range=1d`,
      { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) });
    const m = (await r.json())?.chart?.result?.[0]?.meta;
    if (!m?.regularMarketPrice) return null;
    const pct = (((m.regularMarketPrice - (m.chartPreviousClose || m.regularMarketPrice)) / (m.chartPreviousClose || 1)) * 100).toFixed(2);
    return { price: Math.round(m.regularMarketPrice), pct: Number(pct) };
  };
  const [nifty, sensex] = await Promise.all([quote('^NSEI'), quote('^BSESN')]);
  return nifty || sensex ? { nifty, sensex } : null;
}
async function fetchFootball() {
  const r = await fetch('https://www.thesportsdb.com/api/v1/json/3/eventspastleague.php?id=4328', { signal: AbortSignal.timeout(8000) });
  const e = (await r.json())?.events?.[0];
  return e ? { line: `${e.strHomeTeam} ${e.intHomeScore}-${e.intAwayScore} ${e.strAwayTeam}`, league: 'Premier League' } : null;
}
async function fetchTech() {
  const ids = await (await fetch('https://hacker-news.firebaseio.com/v0/topstories.json', { signal: AbortSignal.timeout(8000) })).json();
  const top = await Promise.all(ids.slice(0, 3).map((id) =>
    fetch(`https://hacker-news.firebaseio.com/v0/item/${id}.json`, { signal: AbortSignal.timeout(8000) }).then((r) => r.json()).catch(() => null)));
  const list = top.filter(Boolean).map((t) => ({ title: t.title, score: t.score }));
  return list.length ? list : null;
}

// `locOverride`/`cityOverride`: THIS request's user's own location, resolved
// by the caller (resolveUserLocation) from their own profile/stored location —
// never the shared USER_LOC/USER_CITY globals when running for a hosted
// account. Local-install callers that don't pass an override keep the exact
// previous behavior (falls back to the single-install global).
async function getLiveData(force = false, locOverride = null, cityOverride = null) {
  const loc = locOverride || (!HOSTED_MODE ? USER_LOC : null);
  const city = cityOverride || (!HOSTED_MODE ? USER_CITY : '');
  const cacheKey = loc?.lat != null
    ? `${Math.round(loc.lat * 10) / 10},${Math.round(loc.long * 10) / 10}`
    : (city || 'default');

  const hit = _liveCache.get(cacheKey);
  if (!force && hit?.data && Date.now() - hit.at < 15 * 60_000) return hit.data;

  if (!locOverride && !HOSTED_MODE) await ensureLocation(null); // local install: make sure the global has coords
  const effLoc = locOverride || (!HOSTED_MODE ? USER_LOC : null);
  const effCity = cityOverride || (!HOSTED_MODE ? USER_CITY : '');

  // Weather now comes from Open-Meteo by the USER'S coords (shared cache); news from
  // Currents by country when a key exists, else the old keyless source. Crypto too.
  const [weatherLL, currentsNews, aiNews, cricket, github, markets, football, tech, crypto, airQuality] = await Promise.all([
    effLoc?.lat != null ? getWeatherByCoords(effLoc).catch(() => null) : getWeather(effCity).catch(() => null),
    getNewsCached(effLoc?.countryCode || 'IN').catch(() => null),
    getAINews(3).catch(() => []),
    getCricket().catch(() => null).then((c) => c || getIndiaMatches().catch(() => null)),
    GITHUB_USER ? getGitHubStats(GITHUB_USER).catch(() => null) : Promise.resolve(null),
    fetchMarkets().catch(() => null),
    fetchFootball().catch(() => null),
    fetchTech().catch(() => null),
    getCrypto().catch(() => null),
    // Air quality only makes sense with real coordinates (AQI is hyper-local);
    // no coords → no AQI, never a guess from the city name alone. Same cache/
    // catch discipline as every other source here.
    effLoc?.lat != null ? getAirQuality(effLoc).catch(() => null) : Promise.resolve(null),
  ]);
  const news = (currentsNews && currentsNews.length) ? currentsNews : await getTopNews(5).catch(() => []);
  const data = { weather: weatherLL, news, aiNews, cricket, github, markets, football, tech, crypto, airQuality, location: effLoc };
  _liveCache.set(cacheKey, { at: Date.now(), data });
  // Bound the map — same reasoning as agent/conversationState.js's session cap.
  if (_liveCache.size > 2000) {
    let oldestKey = null, oldestAt = Infinity;
    for (const [k, v] of _liveCache) if (v.at < oldestAt) { oldestAt = v.at; oldestKey = k; }
    if (oldestKey != null) _liveCache.delete(oldestKey);
  }
  return data;
}

// ── Clothes recommendation — deterministic, from REAL weather only ───────────
// No LLM, no guessing: temp bands + rain/snow/wind/sun straight off Open-Meteo.
// Returns null when there's no weather (Rule Zero: no weather → no advice).
function clothesRec(w) {
  if (!w || w.temp == null) return null;
  const t = Number(w.temp), desc = String(w.desc || '').toLowerCase(), wind = Number(w.wind) || 0;
  const parts = [];
  if (t >= 35)      parts.push('scorcher today — lightest cottons you own, light colours, keep water on you');
  else if (t >= 28) parts.push('hot one — breathable cotton/linen, half sleeves');
  else if (t >= 22) parts.push('pleasant — regular tee/shirt weather');
  else if (t >= 15) parts.push('on the cool side — full sleeves or a light jacket');
  else if (t >= 8)  parts.push('cold — proper jacket or sweater');
  else              parts.push('freezing — heavy layers, thermals if you have them');
  if (/rain|drizzle|shower|thunder/.test(desc)) parts.push('rain about — take an umbrella, skip the good shoes');
  else if (/snow/.test(desc))                   parts.push('snow — waterproof shoes');
  if (wind >= 25) parts.push(`windy (${wind} km/h) — a windbreaker beats a cap`);
  else if (/clear|sunny/.test(desc) && t >= 28) parts.push('strong sun — sunglasses or a cap');
  return parts.join('; ');
}

// ── Briefing preferences — the USER controls what's in it and in what order ──
// Stored at ui-store key 'briefing-prefs' (dashboard can edit via /api/store/…).
// { order: [...section ids], interests: { news, sports, crypto, clothes, quote } }
const BRIEFING_DEFAULT_ORDER = ['weather', 'clothes', 'schedule', 'focus', 'news', 'sports', 'crypto', 'quote'];
async function briefingPrefs(storageKey) {
  const p = (await getUserStore(storageKey, 'briefing-prefs').catch(() => null)) || {};
  // Same staleness class as the guardian-checks bug found live (2026-07-21):
  // a user with an already-saved custom `order` from before a new section
  // existed would never see that section — a stored array silently WON,
  // entirely, over the current defaults, rather than being merged with them.
  // Real, saved custom order is respected AND kept, but any section id in
  // BRIEFING_DEFAULT_ORDER not already present gets appended, so a feature
  // added after someone customized their order still actually reaches them.
  const savedOrder = Array.isArray(p.order) && p.order.length ? p.order : [];
  const order = [...savedOrder, ...BRIEFING_DEFAULT_ORDER.filter((id) => !savedOrder.includes(id))];
  // Anything not mentioned in interests defaults to ON — new sections appear
  // automatically; the user switches off what they don't care about.
  const interests = { ...(p.interests || {}) };
  return { order, on: (id) => interests[id] !== false };
}

// ── "Continue Yesterday" — the core product moment, from REAL data only ──────
async function buildContinueYesterday(storageKey) {
  const y = await getYesterday(storageKey);       // saved project/next-step state
  const logs = await getSessionLogs(storageKey, 3); // recent turns (for activity/wins)
  const ydayDate = y?.date || null;
  const ydayLogs = ydayDate ? logs.filter(l => (l.date === ydayDate)) : [];

  // Estimate active minutes from turn timestamps (gaps < 12 min count as active).
  let activeMin = y?.work_minutes ?? 0;
  if (!activeMin && ydayLogs.length > 1) {
    const ts = ydayLogs.map(l => +new Date(l.ts)).filter(Boolean).sort((a, b) => a - b);
    for (let i = 1; i < ts.length; i++) {
      const gap = (ts[i] - ts[i - 1]) / 60000;
      if (gap > 0 && gap < 12) activeMin += gap;
    }
    activeMin = Math.round(activeMin);
  }
  const wins = ydayLogs.filter(l => l.win).length;

  if (!y && !ydayLogs.length) {
    return { hasData: false, summary: `No log from yesterday yet, bro — I'll start tracking from today.` };
  }
  const bits = [];
  if (y?.current_project) bits.push(`${activeMin ? `~${activeMin}m on ` : 'on '}${y.current_project}`);
  else if (activeMin) bits.push(`~${activeMin}m active`);
  if (wins) bits.push(`${wins} win${wins > 1 ? 's' : ''}`);
  const recap = bits.length ? `Yesterday: ${bits.join(', ')}.` : `Yesterday: we talked but nothing logged as a project.`;
  const next = y?.next_step ? ` Next: ${y.next_step}.` : '';
  return {
    hasData: true,
    project: y?.current_project || null,
    nextStep: y?.next_step || null,
    workMinutes: activeMin || null,
    wins,
    summary: `${recap}${next}${y?.next_step ? ' Continue?' : ''}`.trim(),
  };
}

// ── Build the full system prompt exactly like the terminal does ──────────────
async function buildPrompt(userInput, storageKey, profile, history = [], userLoc = null) {
  // Fallback for any caller that hasn't been migrated to pass userLoc yet —
  // matches the exact previous (local-install-only) behavior.
  userLoc = userLoc || { name: USER_NAME, city: USER_CITY, loc: USER_LOC, storageKey };
  // LATENCY (Engineer A, 2026-07-15): loadAllMemory and getWorldState are
  // independent I/O — neither's result feeds the other's call — so both are
  // started here, together, instead of paying their latency twice in
  // sequence (the old code awaited loadAllMemory fully before even STARTING
  // getWorldState). Call-order only: loadAllMemory keeps its original
  // (pre-existing, unguarded) error behavior exactly, and getWorldState's
  // result is still consumed inside the SAME try/catch as before — the only
  // change is that its fetch begins earlier. Measured real (not simulated)
  // win in scripts/latency-eval.mjs; zero output/text difference.
  const worldPromise = getWorldState(storageKey);
  // Terminology corrections (2026-07-16, founder vision audit round 2):
  // "never call VS Code 'Visual Studio'" — fetched in parallel with
  // loadAllMemory (same overlap-latency discipline as worldPromise above,
  // not a new blocking call), merged onto mem so buildSystemPrompt can stay
  // synchronous (see core/prompt.js's own documented reason for staying
  // sync — many call sites, no forced async plumbing for one new field).
  const terminologyPromise = getUserStore(storageKey, 'terminology-corrections').catch(() => []);
  // Explicit context mode (2026-07-16, founder vision audit round 2):
  // "switch to work mode" — same parallel-fetch, merge-onto-mem pattern as
  // terminology corrections just above.
  const modePromise = getUserStore(storageKey, 'sammy-context-mode').catch(() => null);
  // Normal/minimum chat mode (2026-07-21) — same parallel-fetch, merge-onto-
  // mem pattern as contextMode just above, but its OWN key: orthogonal to
  // freeform context mode, see agent/actionEngine.js's switch_chat_mode.
  const chatModePromise = getUserStore(storageKey, 'sammy-chat-mode').catch(() => null);
  // Connector honesty fix (2026-07-30, docs/sammy-build/53-CONNECTOR-HONESTY-
  // AUDIT.md): this BRAIN-fallback prompt used to be the one place in the
  // whole chat pipeline that never heard about real per-user connector state
  // — core/reason.js's understand() already gets this same string (see the
  // SAMMY_MIND block below), but a message that falls through to plain chat
  // (buildPrompt's caller) got a system prompt whose "WHAT YOU CANNOT DO"
  // list was 100% static regardless of what's actually connected. Same
  // parallel-fetch, additive pattern as every other connector-state read on
  // this hot path; empty string (byte-identical prompt) when nothing's
  // connected, which is every install today.
  const connectorCapsPromise = connectorCapabilitiesBlock(storageKey).catch(() => '');
  const mem = await loadAllMemory(storageKey);
  mem.terminologyCorrections = await terminologyPromise;
  mem.contextMode = (await modePromise)?.mode || null;
  mem.chatMode = (await chatModePromise)?.mode || 'normal';
  let prompt = buildSystemPrompt(mem, profile, await connectorCapsPromise);
  // Set when this turn resolved a reference (ordinal/follow-up/pronoun) against
  // conversation state — repeated right next to the user's actual message (see
  // call site) because a system-prompt-only fact can lose out to more recent
  // conversation history in the model's own attention, even when explicit.
  let groundingNote = null;

  const now = new Date();
  const nowStr = now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });
  const h = now.getHours();
  const partOfDay = h < 6 ? 'late night / early morning' : h < 12 ? 'morning' : h < 14 ? 'lunchtime' : h < 17 ? 'afternoon' : h < 21 ? 'evening' : 'night';
  prompt += `\n\n━━━ RIGHT NOW ━━━\nTime: ${nowStr} (${partOfDay}). Be time-aware.`;
  // Cached world model (founder directive 2026-07-14) — instant cache read,
  // never a fresh OS call on this path (see core/worldState.js). Situational
  // awareness for natural conversation: only mention when actually relevant
  // to what's being discussed, never narrate it unprompted.
  try {
    const world = await worldPromise;
    const worldLine = formatWorldState(world);
    if (worldLine) prompt += `\nSituational awareness (only mention if relevant to what they're asking — never narrate unprompted): ${worldLine}`;
  } catch { /* world state is a nice-to-have, never blocks the reply */ }

  try {
    const live = await getLiveData(false, userLoc.loc, userLoc.city);
    const ctx = [];
    if (live.weather) {
      // Richer weather context (2026-07-23) — live/weather.js now extracts
      // UV index, wind direction, today's high/low, sunrise/sunset, and a
      // rain-chance figure from the SAME wttr.in response (zero extra cost);
      // surface it here so the brain can actually answer "will it rain
      // today"/"what's the high"/"is it windy" instead of only ever knowing
      // the current instant's temp/feels/description.
      const w = live.weather;
      const extras = [];
      if (w.high != null && w.low != null) extras.push(`high ${w.high}°C / low ${w.low}°C`);
      if (w.rainChancePct != null) extras.push(`${w.rainChancePct}% chance of rain today`);
      if (w.uvIndex != null) extras.push(`UV index ${w.uvIndex}`);
      if (w.windDir) extras.push(`wind ${w.wind}km/h ${w.windDir}`);
      if (w.sunrise && w.sunset) extras.push(`sunrise ${w.sunrise}, sunset ${w.sunset}`);
      ctx.push(`Weather in ${userLoc.city || 'your area'}: ${w.temp}°C, feels ${w.feels}°C, ${w.desc}${extras.length ? ' — ' + extras.join(', ') : ''}`);
      const cr = clothesRec(live.weather);
      if (cr) ctx.push(`Clothing read for this weather (use when asked what to wear): ${cr}`);
    }
    // Air quality (2026-07-24) — real, hyper-local AQI from Open-Meteo's
    // keyless air-quality API, only present when we have coordinates. High
    // value in India especially; lets the brain answer "is the air okay to go
    // running / open the windows / do I need a mask" from real numbers, not a
    // guess. The band label (Good/Moderate/Unhealthy…) is computed from the
    // US AQI, so the brain can speak it plainly.
    if (live.airQuality?.usAqi != null) {
      const aq = live.airQuality;
      ctx.push(`Air quality in ${userLoc.city || 'your area'}: US AQI ${aq.usAqi} (${aq.band})${aq.pm25 != null ? `, PM2.5 ${aq.pm25}µg/m³` : ''}${aq.pm10 != null ? `, PM10 ${aq.pm10}µg/m³` : ''}`);
    }
    // Customizable news preferences (2026-07-22): "don't show me X news"
    // filters the SHARED, cross-user live-data result down to what THIS
    // user actually wants — applied here, per-request, rather than inside
    // getLiveData() itself, since that function's cache is deliberately
    // shared across every user (keyed by location/country, not account) and
    // must stay that way. A headline clearing the importance override
    // (breaking/urgent/major) is shown regardless of an exclusion, per the
    // founder's own "unless it was needed" spec.
    let userNews = live.news;
    if (userNews?.length) {
      try {
        const prefs = await getUserStore(storageKey, 'news-preferences');
        const exclude = Array.isArray(prefs?.excludeKeywords) ? prefs.excludeKeywords : [];
        if (exclude.length) {
          userNews = userNews.filter((n) => {
            const title = (n.title || '').toLowerCase();
            // "major" was dropped from this list (2026-07-23): it's an
            // extremely common adjective in ordinary headlines ("major
            // crypto mining firm", "major update") and isn't a real
            // breaking-news signal — found live via a direct filter-logic
            // test, it was letting mundane excluded-topic articles bypass
            // the user's own preference just for containing that one word.
            const isImportant = /\b(breaking|urgent|emergency)\b/i.test(title);
            if (isImportant) return true;
            return !exclude.some((kw) => title.includes(String(kw).toLowerCase()));
          });
        }
      } catch { /* preference lookup never blocks the reply */ }
    }
    if (userNews?.length) ctx.push(`Top news:\n${userNews.slice(0, 3).map(n => `  - ${n.title}`).join('\n')}`);
    // Everything getLiveData() already fetches (crypto/cricket/sports/football) MUST
    // reach the brain too, or Sammy honestly (but wrongly) says "no live data" even
    // though the data exists — this was a real bug, caught 2026-07-06.
    if (live.crypto?.length) ctx.push(`Crypto prices (USD):\n${live.crypto.map(c => `  - ${c.id}: $${c.usd}`).join('\n')}`);
    if (Array.isArray(live.cricket) && live.cricket.length) {
      // m.note carries the actual result ("England won by 4 wkts") — this was
      // fetched but never surfaced into context (caught live 2026-07-08: "what
      // was yesterday's match score" got an honest-but-wrong "I don't track
      // that" even though the result was sitting in the live-data cache).
      ctx.push(`Cricket:\n${live.cricket.slice(0, 5).map(m => `  - ${m.match} [${m.status}]${m.live ? ' 🔴 LIVE' : ''}${m.note ? ` — ${m.note}` : ''}`).join('\n')}`);
    } else if (live.cricket?.summary) {
      ctx.push(`Cricket: ${live.cricket.summary}`);
    }
    if (live.football?.line) ctx.push(`Football: ${live.football.line} (${live.football.league || ''})`);
    // PAST-DATA (2026-07-22): "yesterday's scores" gets yesterday's real
    // fixtures instead of silently showing today's (which may have nothing
    // yet, or different games entirely) relabeled as if it answered the ask.
    const pastSportsDate = detectPastSportsDate(userInput);
    let sportsExtra = null; try { sportsExtra = await getSports(pastSportsDate || undefined); } catch { /* optional */ }
    if (sportsExtra?.length) ctx.push(`${pastSportsDate ? `Yesterday's (${pastSportsDate}) scores` : 'Other live scores'}:\n${sportsExtra.slice(0, 5).map(s => `  - ${s.home} ${s.homeGoals}-${s.awayGoals} ${s.away} [${s.status}] ${s.league}`).join('\n')}`);

    // ── Weather reference resolution — ONE general mechanism (agent/conversationState.js)
    // instead of a per-phrase regex. Handles: named city ask ("weather in guntur"),
    // bare follow-up city ("in tenali" / "tenali"), ordinal back-reference ("first
    // place", "the other one" — resolved against this session's location history,
    // not just the last one), and "tomorrow?" forecast follow-ups. Every new
    // reference type from here on is a conversationState addition, not a new regex.
    // TIME_TAIL stops the city capture before a trailing time-phrase — found
    // live (2026-07-22) while wiring past-weather: "weather in varanasi last
    // week" captured "varanasi last week" as the CITY NAME (the non-greedy
    // group still had to reach the end-of-string terminator, so it swallowed
    // everything). Same bug independently breaks "weather in delhi tomorrow"
    // — verified both fail identically without this stop.
    const TIME_TAIL = '(?:tomorrow|today|now|currently|right\\s+now|at\\s+the\\s+moment|yesterday|last\\s+week|past\\s+week|this\\s+week|last\\s+month|past\\s+month|this\\s+month|last\\s+year|history|historical)\\b';
    let cityAsk = userInput.match(new RegExp(`\\bweather\\b(?:.{0,15}?)\\b(?:in|at|for)\\s+([a-z][a-z\\s]{1,30}?)(?:[?.!]|\\s+${TIME_TAIL}|$)`, 'i'));
    let resolvedGeo = null;
    let resolvedVia = 'named'; // 'named' | 'ordinal' | 'follow-up' — shapes how explicit the context line needs to be
    const wantsWeather = !!cityAsk || getTopic(storageKey) === 'weather';

    if (!cityAsk && wantsWeather) {
      const ordWord = matchOrdinalReference(userInput);
      if (ordWord) {
        const ent = resolveOrdinal(storageKey, 'location', ordWord);
        if (ent?.geo) { resolvedGeo = ent.geo; resolvedVia = 'ordinal'; }
      }
    }
    if (!cityAsk && !resolvedGeo && wantsWeather) {
      const bareLocation = userInput.match(new RegExp(`^(?:in|at|for)?\\s*([a-z][a-z\\s]{1,25}?)(?:\\s+${TIME_TAIL})?[?.!]*$`, 'i'));
      if (bareLocation && !/^(yes|no|ok|okay|thanks|thank you|sure|nothing|nope|yeah|nah|tomorrow|today|now)$/i.test(bareLocation[1].trim())) {
        cityAsk = bareLocation;
        resolvedVia = 'follow-up';
      }
    }
    if (cityAsk?.[1] && !resolvedGeo) {
      try {
        // Disambiguate by the country THIS user is in ("Tenali" must hit the
        // Indian one when he's in India, never Belarus).
        const hint = userLoc.loc?.countryCode || '';
        resolvedGeo = await geocodeCity(cityAsk[1].trim(), hint ? { countryCode: hint } : {});
      } catch { /* best-effort only */ }
    }
    const explicitTomorrow = /\btomorrow\b/i.test(userInput);
    const explicitToday = /\b(today|now|currently|right now|at the moment)\b/i.test(userInput);
    // A follow-up that only corrects the CITY ("first place" / "in tenali")
    // shouldn't silently reset the DAY the conversation was already on — if
    // the last question was about tomorrow and this message doesn't say
    // "today", stay on tomorrow for the newly-resolved city. This is what
    // makes the numbers actually match whichever day gets reported, instead
    // of relying on the model to keep two independently-tracked slots straight.
    const priorMeta = (resolvedVia !== 'named') ? getTopicMeta(storageKey) : null;
    const wantsTomorrow = explicitTomorrow || (!explicitToday && !!priorMeta?.forecast);
    if (resolvedGeo?.lat != null) {
      pushEntity(storageKey, 'location', resolvedGeo.city, { geo: resolvedGeo });
      setTopic(storageKey, 'weather', { forecast: wantsTomorrow });
      // Ordinal/follow-up resolutions are ambiguous to a model reading raw
      // history text ("first place" doesn't name the city) — spell out exactly
      // what's being answered so it doesn't blend in stale framing (e.g. a
      // "tomorrow" forecast from an earlier turn) instead of THIS question.
      const label = resolvedVia === 'ordinal'
        ? `The user just referred back to an earlier place in this chat, which is ${resolvedGeo.city}. Answer THIS question about ${resolvedGeo.city} specifically`
        : `Weather in ${resolvedGeo.city} (asked by name)`;
      // PAST weather (2026-07-22): "how was the weather last week" needs real
      // daily history, not today's number re-labeled — mutually exclusive
      // with wantsTomorrow (past vs. future), checked first since a past ask
      // never also says "tomorrow".
      const wantsPastWeather = wantsHistory(userInput) && !wantsTomorrow;
      try {
        if (wantsPastWeather) {
          const days = historyRangeDays(userInput);
          const hist = await getWeatherHistory(resolvedGeo, days);
          if (hist?.length) {
            const line = `${label} — PAST weather, ${hist[0].date} to ${hist[hist.length - 1].date}:\n` +
              hist.map(d => `  ${d.date}: ${d.min}-${d.max}°C, ${d.desc}`).join('\n');
            ctx.push(line);
          }
        } else if (wantsTomorrow) {
          const fc = await getForecastTomorrow(resolvedGeo);
          if (fc) {
            const line = `${label} — TOMORROW's forecast: ${fc.min}-${fc.max}°C, ${fc.desc}`;
            ctx.push(line);
            if (resolvedVia !== 'named') groundingNote = `Reminder for the message you're about to answer: ${line}.`;
          }
        } else {
          const w = await getWeatherByCoords(resolvedGeo);
          if (w) {
            const line = `${label} — TODAY's current weather (not a forecast, not a different city): ${w.temp}°C, feels ${w.feels}°C, ${w.desc}`;
            ctx.push(line);
            if (resolvedVia !== 'named') groundingNote = `Reminder for the message you're about to answer: ${line}.`;
          }
        }
      } catch { /* best-effort only */ }
    } else if (wantsWeather && wantsTomorrow) {
      // "Tomorrow?" alone, no new city in this message — use the last one asked about.
      const last = getLastEntity(storageKey, 'location');
      if (last?.geo) {
        setTopic(storageKey, 'weather', { forecast: true }); // sticky: a later city-only correction stays on "tomorrow"
        try {
          const fc = await getForecastTomorrow(last.geo);
          if (fc) {
            const line = `Tomorrow's forecast in ${last.geo.city}: ${fc.min}-${fc.max}°C, ${fc.desc}`;
            ctx.push(line);
            groundingNote = `Reminder for the message you're about to answer: ${line}.`;
          }
        } catch { /* best-effort only */ }
      }
    }

    // Individual STOCK asked ("yesterday's tata motors close", "INFY.NS price")
    // → fetch that ticker's REAL numbers from Yahoo (keyless, shared cache) and
    // put them in front of the brain. No detection hit = no fetch = no noise.
    const stockSym = detectStockQuery(userInput);
    const historyAsked = wantsHistory(userInput);
    if (stockSym) {
      try {
        // PAST-DATA (2026-07-22): "how has TCS done this month" needs the
        // actual daily closes over the period, not just today's spot price —
        // same demand-driven pattern as everything else in this block, just
        // gated on wantsHistory() instead of always fetching both.
        if (historyAsked) {
          const days = historyRangeDays(userInput);
          // Yahoo range strings are coarse buckets (1mo/3mo/6mo/1y) — fetch
          // the smallest one that comfortably covers `days`, THEN slice the
          // returned points down to the actual requested window. Found live
          // (2026-07-22): the old `days > 20 ? '3mo' : '1mo'` threshold sent
          // a 30-day "this month" ask straight into the 3mo bucket and
          // reported that WHOLE 3-month span as "this month" — the fetch
          // range and the reported range must never diverge like that.
          const fetchRange = days > 200 ? '1y' : days > 80 ? '6mo' : days > 25 ? '3mo' : '1mo';
          const hRaw = await getStockHistory(stockSym, fetchRange);
          const cutoff = Date.now() - days * 86400000;
          const h = hRaw?.points?.length ? { ...hRaw, points: hRaw.points.filter((p) => new Date(p.date).getTime() >= cutoff) } : hRaw;
          if (h?.points?.length) {
            const first = h.points[0], last = h.points[h.points.length - 1];
            const pct = first.close ? +(((last.close - first.close) / first.close) * 100).toFixed(2) : null;
            const hi = Math.max(...h.points.map(p => p.close)), lo = Math.min(...h.points.map(p => p.close));
            ctx.push(`Stock history ${h.name} (${h.symbol}) over ${first.date} to ${last.date}: opened ${first.close} ${h.currency}, now ${last.close} ${h.currency}` +
              (pct != null ? ` (${pct >= 0 ? '+' : ''}${pct}% over the period)` : '') + `, range ${lo}–${hi} ${h.currency}.`);
          }
        } else {
          const s = await getStock(stockSym);
          if (s) {
            const y = s.yesterday;
            ctx.push(`Stock ${s.name} (${s.symbol}, ${s.exchange}): ${s.price} ${s.currency}` +
              (s.prevClose != null ? ` (prev close ${s.prevClose}, ${s.changePct >= 0 ? '+' : ''}${s.changePct}%)` : '') +
              (y ? `\n  Previous trading day ${y.date}: open ${y.open}, high ${y.high}, low ${y.low}, close ${y.close}` : ''));
          }
        }
      } catch { /* stock fetch never blocks chat */ }
    }

    // Coins asked BEYOND the default top-3 ("what's doge at", "pepe price") →
    // pull those exact ids from the shared CoinGecko cache into context.
    const extraCoins = detectCoinQueries(userInput);
    // HISTORY FIX (2026-07-22, live regression find): detectCoinQueries()
    // deliberately DROPS bitcoin/ethereum/solana since the LIVE branch below
    // already gets them from the default top-3 bundle elsewhere — but that
    // meant "how has bitcoin done this week" silently got NOTHING injected
    // at all (extraCoins was empty, so this whole block was skipped),
    // verified live: the brain honestly said it had no data for Bitcoin.
    // History needs its own explicit-mention check since the default-top-3
    // exclusion doesn't apply to "what happened over the last week", only to
    // "what's it worth right now".
    const defaultCoinHistoryAsk = [];
    if (historyAsked) {
      if (/\b(btc|bitcoin)\b/i.test(userInput)) defaultCoinHistoryAsk.push('bitcoin');
      if (/\b(eth|ethereum)\b/i.test(userInput)) defaultCoinHistoryAsk.push('ethereum');
      if (/\b(sol|solana)\b/i.test(userInput)) defaultCoinHistoryAsk.push('solana');
    }
    const coinsForHistory = [...new Set([...extraCoins, ...defaultCoinHistoryAsk])];
    if (historyAsked && coinsForHistory.length) {
      try {
        const days = historyRangeDays(userInput);
        const histories = await Promise.all(coinsForHistory.slice(0, 3).map(async (id) => ({ id, pts: await getCryptoHistory(id, days) })));
        const lines = histories.filter(h => h.pts?.length).map(({ id, pts }) => {
          const first = pts[0], last = pts[pts.length - 1];
          const pct = first.usd ? +(((last.usd - first.usd) / first.usd) * 100).toFixed(2) : null;
          return `  - ${id}: $${first.usd} (${first.date}) → $${last.usd} (${last.date})${pct != null ? ` (${pct >= 0 ? '+' : ''}${pct}%)` : ''}`;
        });
        if (lines.length) ctx.push(`Crypto history (asked by name):\n${lines.join('\n')}`);
      } catch { /* never blocks chat */ }
    } else if (extraCoins.length) {
      try {
        const more = await getCrypto(extraCoins.slice(0, 5).join(','));
        if (more?.length) ctx.push(`Crypto (asked by name):\n${more.map(c => `  - ${c.id}: $${c.usd}${c.inr != null ? ` / ₹${c.inr}` : ''}${c.change24h != null ? ` (${c.change24h >= 0 ? '+' : ''}${c.change24h}% 24h)` : ''}`).join('\n')}`);
      } catch { /* never blocks chat */ }
    }

    // FOREX (2026-07-22) — "dollar to rupee", "USD/INR", "what's the euro at"
    // → real ECB-backed rates (keyless, Frankfurter), live or historical on
    // the same wantsHistory() signal every other data type here already uses.
    const fx = detectForexQuery(userInput);
    if (fx) {
      try {
        if (historyAsked) {
          const days = historyRangeDays(userInput);
          const h = await getForexHistory(fx.base, fx.quote, days);
          if (h?.points?.length) {
            const first = h.points[0], last = h.points[h.points.length - 1];
            const pct = first.rate ? +(((last.rate - first.rate) / first.rate) * 100).toFixed(2) : null;
            ctx.push(`Forex history ${fx.base}/${fx.quote} over ${first.date} to ${last.date}: ${first.rate} -> ${last.rate}${pct != null ? ` (${pct >= 0 ? '+' : ''}${pct}%)` : ''}. (Weekends/holidays have no published rate — gaps are normal, not missing data.)`);
          }
        } else {
          const f = await getForex(fx.base, [fx.quote]);
          const rate = f?.rates?.[fx.quote];
          if (rate != null) ctx.push(`Forex: 1 ${fx.base} = ${rate} ${fx.quote} (as of ${f.date}, ECB reference rate).`);
        }
      } catch { /* never blocks chat */ }
    }

    // A SPECIFIC sport asked ("nba scores", "any hockey today", "ufc results",
    // "baseball yesterday") → fetch THAT sport on demand and put real games in
    // front of the brain. Demand-driven so the free 100-req/day API-Sports quota
    // is only ever spent on the sport actually asked about (never a blind sweep
    // of all 10). Football/cricket already come through getLiveData above; this
    // covers the rest (basketball/NBA, hockey, baseball, AFL, handball, rugby,
    // volleyball, MMA/UFC) — the gap the user hit ("no sports data, missing").
    const sportQ = detectSportQuery(userInput);
    if (sportQ) {
      try {
        if (sportQ.sportKey === 'mma') {
          const fights = await getMMA(sportQ.when);
          const line = formatMMA(fights);
          if (line) ctx.push(`MMA/UFC (${sportQ.when}):\n${line}`);
        } else if (/formula|f1|grand prix/i.test(userInput)) {
          ctx.push(getF1Note());
        } else {
          const games = await getTeamSport(sportQ.sportKey, sportQ.when);
          const line = formatTeamGames(sportQ.sportKey, games);
          if (line) {
            // REAL BUG, live-reported (2026-07-22): "nba scores today" got
            // real WNBA games back (API-Sports groups them under basketball,
            // league field literally "NBA W" — it's genuine NBA off-season
            // in July, so every real game returned WAS women's league) — but
            // the model relayed them as plain "NBA scores" anyway, dropping
            // the "(Women's league)" annotation formatTeamGames already
            // attaches per-game. A per-game parenthetical wasn't forceful
            // enough for the model to actually preserve in its summary — an
            // explicit, unmissable instruction right next to the data is.
            const hasWomens = /\(Women's league\)/.test(line);
            ctx.push(`${sportQ.sportKey} (${sportQ.when}):\n${line}` +
              (hasWomens ? `\n⚠️ Some of these are marked "(Women's league)" — that's the WOMEN'S league (e.g. WNBA), NOT the men's league. You MUST say so explicitly (e.g. "WNBA") when relaying any game marked this way — never call it just "NBA"/etc. without the distinction.` : ''));
          }
        }
      } catch { /* sports fetch never blocks chat */ }
    } else if (/\bf1\b|formula\s*1|grand prix/i.test(userInput)) {
      ctx.push(getF1Note()); // asked about F1 by name but no team-sport alias hit
    }

    if (process.env.CONV_DEBUG) console.error('[ctx]', JSON.stringify(ctx));
    if (ctx.length) prompt += `\n\n━━━ LIVE DATA (fetched THIS turn, for THIS exact message — this IS real-time, use it confidently) ━━━\n${ctx.join('\n\n')}\nIf a number here conflicts with something said earlier in the conversation history, THIS is correct — the user just asked again and this was fetched fresh for their current question. Never mix an old number from history with a new city/day from here.`;
  } catch { /* live data never blocks chat */ }

  try {
    await ensureCuratedIndexed(storageKey); // lazy per-account seed (boot only indexes the local install's own key)
    const past = await recall(storageKey, userInput, 3);
    if (past?.length) {
      prompt += `\n\n━━━ RELEVANT PAST MEMORIES (recalled by meaning) ━━━\n` +
        past.map(p => `  - [${(p.d || '').slice(0, 10)}] He said: "${p.t}"`).join('\n') +
        `\nWeave in ONLY if relevant.`;
    }
  } catch { /* recall optional */ }

  // The brain SEES the dashboard's real schedule + notes — so "what's my
  // schedule" gets answered from actual data, never "isn't set up" lies.
  try {
    const todayKey = `schedule-${new Date().toLocaleDateString('en-CA')}`;
    // LATENCY (Engineer A): two independent uiStore reads (different keys) —
    // same Promise.all treatment, same all-or-nothing catch as before (if
    // either rejects, this whole block is skipped exactly like the old
    // sequential awaits did), just started together instead of back-to-back.
    const [sched, notes] = await Promise.all([
      getUserStore(storageKey, todayKey),
      getUserStore(storageKey, 'notes'),
    ]);
    if (Array.isArray(sched) && sched.length) {
      prompt += `\n\n━━━ TODAY'S SCHEDULE (his REAL dashboard schedule — answer from this) ━━━\n` +
        sched.map(t => `  - ${t.time} · ${t.title} [${t.status}]${t.priority ? ' 🔥priority' : ''}`).join('\n') +
        `\nHe can add tasks by just telling you (e.g. "add gym at 6pm").`;
    } else {
      prompt += `\n\n━━━ TODAY'S SCHEDULE ━━━\nEmpty so far — he hasn't added tasks today. He can add one by telling you (e.g. "add gym at 6pm").`;
    }
    if (Array.isArray(notes) && notes.length) {
      prompt += `\n\n━━━ HIS QUICK NOTES ━━━\n` + notes.slice(0, 8).map(n => `  - ${n.text}`).join('\n');
    }
  } catch { /* store never blocks chat */ }

  // PROACTIVE INTERVIEW — a new user (few learned facts) gets a Sammy that
  // actively gets to know them, one natural question per reply. This is how
  // "dedicated, not same for all" starts: earn the data conversationally.
  try {
    // LATENCY (Engineer A): independent reads, same fallback-to-[] semantics
    // as before, just started together instead of one after the other.
    const [factsRaw, goalsRaw] = await Promise.all([getLearnedFacts?.(storageKey), getActiveGoals?.(storageKey)]);
    const facts = factsRaw || [];
    const goals = goalsRaw || [];
    if (facts.length + goals.length < 5) {
      prompt += `\n\n━━━ NEW-FRIEND MODE (he's still new — learn him) ━━━
You barely know this person yet. In EVERY reply, after answering, ask exactly ONE
short, natural get-to-know question — like a curious new friend, never like a form.
Priority order: what to call them → what they're building/studying → one big goal
→ people who matter → daily routine (wake/sleep) → what music/passions they love.
NEVER ask something already in your memory. One question max. Keep it casual.`;
    }
  } catch { /* interview mode is optional */ }

  // LATENCY FIX (2026-07-22 audit): these two take only storageKey, have no
  // dependency on each other, and were awaited back-to-back — each is
  // genuinely expensive in hosted mode (multiple Supabase round trips
  // apiece), so running them in parallel roughly halves their combined
  // contribution to every single chat message's latency.
  const [growthCtx, proactiveCtx] = await Promise.all([
    buildGrowthContext(storageKey).catch(() => ''),
    buildProactiveContext(storageKey).catch(() => ''),
  ]);
  prompt += growthCtx + proactiveCtx;
  try { prompt += buildAgentContext(HOSTED_MODE); } catch { /* optional */ }

  // A direct identity/location question ("what city am I in", "where do I
  // live") must answer from the CURRENT confirmed location, not from whatever
  // city name shows up most in raw conversation history — found live: after
  // several location-change turns accumulated in history, "what city am I
  // in" sometimes echoed an older city instead of the just-confirmed one.
  // Same groundingNote reinforcement pattern already used for weather
  // follow-ups (see comment above), generalized to identity questions.
  if (!groundingNote && userLoc?.city && /\b(what|which)\s+city\b|\bwhere\s+(do i|am i)\b/i.test(userInput)) {
    groundingNote = `Reminder for the message you're about to answer: the user's CURRENT confirmed location is ${userLoc.city} — use this, not an older city mentioned earlier in the conversation.`;
  }
  return { prompt, groundingNote };
}

// ── Schedule intents — the brain edits the REAL dashboard schedule ────────────
const todayScheduleKey = () => `schedule-${new Date().toLocaleDateString('en-CA')}`;

// "6pm" / "10:30" / "18:45" / "6" → { label:"6:00 PM", mins } or null.
function parseTimeRaw(raw) {
  const m = String(raw || '').trim().match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?$/i);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const mm = m[2] ? parseInt(m[2], 10) : 0;
  const ap = (m[3] || '').toLowerCase();
  if (ap === 'pm' && h < 12) h += 12;
  if (ap === 'am' && h === 12) h = 0;
  if (!ap) {
    // No am/pm: pick the next future occurrence today ("add gym at 6" at 2pm → 6pm).
    const nowMins = new Date().getHours() * 60 + new Date().getMinutes();
    if (h < 12 && h * 60 + mm <= nowMins && (h + 12) * 60 + mm > nowMins) h += 12;
  }
  if (h > 23 || mm > 59) return null;
  let hh = h % 12; if (hh === 0) hh = 12;
  return { label: `${hh}:${String(mm).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`, mins: h * 60 + mm };
}

async function handleScheduleIntent(intent, storageKey) {
  const key = todayScheduleKey();
  const existing = await getUserStore(storageKey, key);
  const list = Array.isArray(existing) ? [...existing] : [];

  if (intent.fn === 'add_schedule_task') {
    const title = (intent.args.title || '').trim();
    // Reject junk titles ("schedule", "task", "my schedule") from vague phrasings
    // like "put on my schedule" — the object never got named. Ask instead of
    // saving garbage.
    if (!title || /^(schedule|shedule|my schedule|the schedule|task|a task|it|this|that)$/i.test(title)) {
      return { ok: false, message: 'Add what to your schedule, bro? Tell me like "add gym at 6pm".' };
    }
    const t = parseTimeRaw(intent.args.time_raw);
    // CONFLICT DETECTION — Constitution §11's own example ("calendar
    // conflict") named but never actually built. No task carries a duration,
    // so a conflict is a REAL heuristic: another pending, timed task sits
    // within CONFLICT_WINDOW_MIN of this one. Informational, never blocking
    // (§1: "never ask unnecessary questions" — a back-to-back pair might be
    // intentional) — just an honest heads-up appended to the normal success
    // message, same pattern as the auto-alarm note below it.
    const CONFLICT_WINDOW_MIN = 30;
    let conflictNote = '';
    if (t && t.mins < 9999) {
      const clash = list.find(x => x.status === 'pending' && x.mins < 9999 && Math.abs(x.mins - t.mins) < CONFLICT_WINDOW_MIN);
      if (clash) {
        const gap = Math.abs(clash.mins - t.mins);
        conflictNote = ` ⚠️ Heads up — that's only ${gap}min from "${clash.title}" at ${clash.time}, might be tight.`;
      }
    }
    const item = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      time: t?.label || 'Anytime',
      title,
      status: 'pending',
      mins: t?.mins ?? 9999,
    };
    list.push(item);
    list.sort((a, b) => (a.mins ?? 9999) - (b.mins ?? 9999));
    await setUserStore(storageKey, key, list);
    let msg = `Added "${title}"${t ? ` at ${t.label}` : ''} to today's schedule. 📋${conflictNote}`;
    // SCHEDULE BRIDGE HONESTY (2026-08-25, finding B5): this function now
    // returns { ok, message } so the callers can record/report what actually
    // happened instead of hard-coding ok:true over refusal strings.
    // Auto-alarm: every timed future task gets a REAL alarm — no bell-tapping.
    if (t && t.mins > new Date().getHours() * 60 + new Date().getMinutes()) {
      try {
        const alarmSteps = detectActions(`set alarm at ${t.label}`);
        if (alarmSteps.length) {
          const r = await runSteps(alarmSteps, false, storageKey);
          if (r.ok) msg += ` Alarm set for ${t.label} too. ⏰`;
        }
      } catch { /* alarm failure never blocks the add */ }
    }
    return { ok: true, message: msg };
  }

  if (intent.fn === 'update_schedule_task') {
    const needle = (intent.args.title || '').toLowerCase().trim();
    if (!needle) return null;
    const idx = list.findIndex(x =>
      x.title.toLowerCase().includes(needle) ||
      needle.includes(x.title.toLowerCase()) ||
      (x.time || '').toLowerCase().replace(/\s/g, '').includes(needle.replace(/\s/g, '')));
    if (idx < 0) return { ok: false, message: `Couldn't find a task matching "${intent.args.title}" on today's schedule, bro.` };
    const task = list[idx];
    if (intent.args.op === 'remove') {
      list.splice(idx, 1);
      await setUserStore(storageKey, key, list);
      return { ok: true, message: `Removed "${task.title}" from today's schedule. 🗑️` };
    }
    list[idx] = { ...task, status: 'done' };
    await setUserStore(storageKey, key, list);
    return { ok: true, message: `Marked "${task.title}" done. ✅` };
  }
  return null;
}

// ── Run a detected action chain with the same safety gates as the terminal ───
// confirm=true allows disruptive steps (lock/sleep/close) to actually run.
// storageKey (optional) lets a previously granted "always allow" (see
// core/permissions.js) skip re-confirming a MEDIUM-risk (tier 1 "ACT")
// action — this can NEVER apply to forbidden-tier actions, which are
// hard-blocked above, before storageKey/grants are ever consulted.
// A single message producing more than this many detected steps is itself an
// anomaly signal, not a legitimate compound command — found live (2026-07-08):
// a long, capability-absent multi-clause request ("find my assignment PDF,
// tell me what I need to do, remind me tomorrow evening, then open it") got
// mis-split by the compound-sentence splitter into unrelated fragments that
// independently matched real, unrelated actions (disk check, screen look, an
// alarm attempt, and a scene that opened multiple apps + started music) with
// no confirmation at all, since each one individually looked "safe". A real
// user asking for 2, occasionally 3, genuine chained actions is normal;
// beyond that is far more likely spurious pattern-matching than intent, so
// the WHOLE batch requires an explicit yes rather than running silently.
const MAX_UNCONFIRMED_BATCH = 3;

// ── Earned-confirmation ledger (ported from dist-sammy 2026-08-22) ──────────
// A confirmation is only real if THIS server issued the prompt for THESE exact
// steps. See the long note at the gate in runSteps() for the vulnerability
// this closes and why the mechanism lived only in the build artifact.
//
// In-memory and short-lived by design: a pending confirmation is a property of
// the conversation happening right now, not durable user data, and persisting
// it would create a replay window across restarts rather than closing one.
const _pendingConfirmByKey = new Map(); // storageKey -> { sig, expiresAt }
const CONFIRM_PENDING_TTL_MS = 5 * 60_000; // long enough to read and answer, short enough not to linger
const CONFIRM_PENDING_MAX = 500;           // bounded; oldest evicted first

// A stable fingerprint of exactly what was offered. Sorted so step ORDER can't
// be permuted to reuse a confirmation for a different sequence, and params are
// included so "delete a.txt" can never consume a yes given for "delete b.txt".
function stepsSignature(steps) {
  return steps.map((s) => `${s.action.id}:${JSON.stringify(s.params || {})}`).sort().join('|');
}

function recordPendingConfirm(storageKey, sig) {
  if (!storageKey) return;
  if (!_pendingConfirmByKey.has(storageKey) && _pendingConfirmByKey.size >= CONFIRM_PENDING_MAX) {
    _pendingConfirmByKey.delete(_pendingConfirmByKey.keys().next().value); // oldest first
  }
  _pendingConfirmByKey.set(storageKey, { sig, expiresAt: Date.now() + CONFIRM_PENDING_TTL_MS });
}

function consumeMatchingPendingConfirm(storageKey, sig) {
  if (!storageKey) return false;
  const pending = _pendingConfirmByKey.get(storageKey);
  if (!pending || pending.sig !== sig || pending.expiresAt <= Date.now()) return false;
  _pendingConfirmByKey.delete(storageKey); // single-use — a real "yes" is spent once, never replayable
  return true;
}

// §13 SAFETY GATE for the vision loop (found in a 2026-07-15 hardening
// security audit): runVisionGoal() drives the screen generically — it can
// type text and press ANY key, including Enter, which is functionally
// identical to the explicit, deliberately-gated whatsapp_confirm_send action
// (the actual Enter-press that SENDS a drafted message). Vision itself has no
// concept of risk tiers, so a vision goal — reached either directly ("press
// send in whatsapp") or via a recovery escalation after a failed step — could
// silently complete an OUTBOUND/high-risk action that's sitting in "awaiting
// the user's yes" state, bypassing the two-stage draft/confirm design
// entirely. Block vision from running while ANY pending task for this user
// still needs confirmation; surface that instead so the user resolves the
// real gate first. Generic (uses the existing risk.js tiering, not a
// WhatsApp-specific special case) so it protects any future OUTBOUND action.
function pendingConfirmationBlocksVision(storageKey) {
  if (!storageKey) return null;
  for (const t of getPendingTasks(storageKey) || []) {
    // A risky GENERIC vision goal awaiting its own yes/no (registered below,
    // see visionGoalNeedsConfirm/runVisionGoalGated) has no ACTIONS-table
    // entry to look up via getActionById — it must still block any OTHER
    // vision call the same way a pending whatsapp_confirm_send already does,
    // so check this shape by actionId directly rather than through
    // getActionById (which would return null and silently skip it).
    if (t.actionId === 'vision_confirm_goal') return t;
    const action = getActionById(t.actionId);
    if (action && !isSafe(action)) return t;
  }
  return null;
}

// GOAL-LEVEL RISK GATE, entry point (2026-07-29, generic app-goal execution
// build, docs/sammy-build/43): core/risk.js's classifyGoalRisk() is the SAME
// "match on the effect class, not the app name" rule assess()/effectOf()
// already use for resolved ACTIONS-table entries, applied to a free-text
// GOAL instead (a generic vision goal has no resolved action to classify).
// Returns null when it's safe to proceed without asking, or a pending-task
// summary string when a real "yes" is needed first — registering the
// pending task is the CALLER's job (see runVisionGoalGated below), so every
// vision call site in this file (solo streaming, solo non-streaming, a
// mixed-plan vision step, the §12 recovery path) shares ONE gate instead of
// four separate copies of this same logic. storageKey is required to check
// a standing "don't ask me again" grant — with no storageKey, always asks
// (never silently risk it just because there's nowhere to remember a grant).
async function visionGoalNeedsConfirm(goal, storageKey) {
  if (storageKey) {
    const granted = await hasGrant(storageKey, 'vision_confirm_goal').catch(() => false);
    if (granted) return null;
  }
  const { risk, effect } = classifyGoalRisk(goal);
  if (!riskNeedsConfirmation(risk)) return null;
  return { risk, effect, summary: `This needs a yes: let me watch the screen and do this — ${goal}` };
}

// Single choke point for every runVisionGoal() call site in this file
// (docs/sammy-build/43): checks the existing pending-task blocker
// (pendingConfirmationBlocksVision, unchanged from the 2026-07-15/28
// hardening), THEN the new goal-level risk gate above, and only THEN calls
// the real loop with opts.confirmed:true — the ONLY place in this whole
// codebase that ever sets that flag to true from live request-handling code,
// and only after either (a) classifyGoalRisk() found nothing risky, or (b) a
// real standing grant already exists. A caller that gets back
// { type:'confirm', ... } must surface that to the user exactly like any
// other confirm-gated action — never swallow it and press on.
// ── LOCAL PERCEPTION GATE (2026-08-22) ──────────────────────────────────────
// THE RULE: screen perception always observes THE MACHINE THIS PROCESS RUNS ON.
// On a desktop install that is the user's own machine, which is exactly right.
// On a hosted deployment it is the SERVER — so a hosted user asking "what's on
// my screen" would be shown the server's screen, and a hosted vision goal would
// drive the server's desktop. That is a cross-tenant information leak and a
// remote-control hole in one, and it is why the whole hosted orchestrator used
// to be bypassed wholesale rather than gated precisely.
//
// This is that precise gate. Every entry point that reads or drives the local
// screen (runVisionGoal, describeScreen, describeScreenFast) goes through it,
// so the rest of the canonical loop can run identically for hosted and local
// users — device-affecting ACTIONS already route to the user's own linked PC
// via callAction()'s policy DISPATCH, and now perception is honest too.
//
// Returns null when local perception is legitimate, or a ready-to-return
// refusal when it is not. Never guesses; never silently observes the wrong
// machine.
function localPerceptionBlocked() {
  if (!HOSTED_MODE) return null;
  return {
    ok: false,
    type: 'chat',
    message: "I can't see your screen from here — this is Sammy in the cloud, and the only screen I could look at is the server's, not yours. Open Sammy on your PC and ask there, and I'll look properly.",
    source: 'hosted-no-local-screen',
  };
}


// Hosted-safe wrappers around the raw perception primitives (2026-08-22).
// Imported names are shadowed deliberately: every call site in this file now
// gets the gated version, so a NEW call site added later inherits the gate
// instead of silently observing the server's screen. This is the same
// 'invert the default so a missed call site fails safe' discipline applied to
// verification in runSteps().
const _rawDescribeScreen = describeScreen;
const _rawDescribeScreenFast = describeScreenFast;
const _rawRunVisionGoal = runVisionGoal;
async function describeScreenGated(q) {
  const notHere = localPerceptionBlocked();
  if (notHere) return { ok: false, message: notHere.message };
  return _rawDescribeScreen(q);
}
async function describeScreenFastGated(q) {
  const notHere = localPerceptionBlocked();
  if (notHere) return { ok: false, usedFastPath: false, sparseTree: true, reason: 'hosted', message: notHere.message };
  return _rawDescribeScreenFast(q);
}
async function runVisionGoalRaw(goal, opts) {
  const notHere = localPerceptionBlocked();
  if (notHere) return notHere;
  return _rawRunVisionGoal(goal, opts);
}

async function runVisionGoalGated(goal, storageKey, opts = {}) {
  const notHere = localPerceptionBlocked();
  if (notHere) return notHere;
  const blocker = pendingConfirmationBlocksVision(storageKey);
  if (blocker) {
    return { ok: false, message: `I can't look at the screen for that yet — ${blocker.summary || 'a pending action'} still needs your yes/no first.` };
  }
  const needsConfirm = await visionGoalNeedsConfirm(goal, storageKey);
  if (needsConfirm) {
    if (storageKey) upsertPendingTask(storageKey, { actionId: 'vision_confirm_goal', steps: [], summary: needsConfirm.summary, slots: { visionGoal: goal } });
    return { ok: false, type: 'confirm', message: needsConfirm.summary };
  }
  return await runVisionGoalRaw(goal, { ...opts, confirmed: true, storageKey }).catch((e) => ({ ok: false, message: `Vision control hit an error (${String(e.message).slice(0, 60)}).` }));
}

// §12 recovery executor — runs an alternative plan produced by reason.recover()
// after a primary plan failed. Each recovery command is either a "vision: <goal>"
// (driven by the observe/act/verify loop) or an ordinary tool command (parsed by
// the same detectActions the normal path uses). Returns a runSteps-shaped result
// ({ ok, message, type }) or null if nothing ran. Bounded: the caller only ever
// invokes this once per turn, so there is no retry storm.
async function executeRecoveryPlan(plan, storageKey, confirm, goal, _rawMessage) {
  const msgs = [];
  let anyOk = false;
  for (const step of plan) {
    const cmd = step.command;
    if (/^vision:/i.test(cmd)) {
      const vgoal = cmd.replace(/^vision:\s*/i, '').trim() || goal;
      const vr = await runVisionGoalGated(vgoal, storageKey);
      if (vr.type === 'confirm') return vr; // a risky recovery-vision step needs a real yes — surface it, same as runSteps' own confirm surfacing below
      msgs.push(vr.message); anyOk = anyOk || vr.ok;
      if (!vr.ok) break; // a failed recovery step stops the chain — report honestly
      continue;
    }
    if (/^research:/i.test(cmd)) {
      const q = cmd.replace(/^research:\s*/i, '').trim() || goal;
      const rr = await research(q).catch(() => ({ ok: false, answer: null }));
      if (rr.answer) msgs.push(rr.answer);
      anyOk = anyOk || rr.ok;
      if (!rr.ok) break;
      continue;
    }
    let steps = [];
    try { steps = detectActions(cmd); } catch { /* unparseable → skip */ }
    if (!steps.length) continue;
    const out = await runSteps(steps, confirm, storageKey);
    if (out.type === 'confirm') return out; // recovery needs a yes → surface it
    msgs.push(out.message); anyOk = anyOk || out.ok;
    if (!out.ok) break;
  }
  if (!msgs.length) return null;
  return { ok: anyOk, type: 'action', message: msgs.filter(Boolean).join(' ') };
}

// ── Single choke point for every action execution in this file ─────────────
// Every "await runAction(...)" call site in server.js was replaced with this
// wrapper (2026-07-23) rather than patching runSteps() alone: this file has
// several OTHER direct runAction() calls outside runSteps (file-open offers,
// the WhatsApp send-confirm follow-up, web-search fallback, the morning
// battery check) — gating only runSteps would have left those running
// device-control actions on the wrong machine in HOSTED_MODE, the exact
// "one call site missed" bug class this whole session kept finding
// (switch_window, isMetaAboutPending). isPhysicalDeviceAction() returns
// false for pure data/API actions, so this is a no-op passthrough for the
// overwhelming majority of calls — only device-control actions from a CLOUD
// (hosted/account:*) storageKey are ever redirected.
// Per-turn security signals live in core/turnSignals.js so that observation
// channels (agent/visionLoop.js and friends) can record what they saw without
// importing this HTTP server. See that module for why they expire.

async function callAction(action, params, storageKey = null, opts = {}) {
  // ── POLICY DECISION POINT (architecture §19/§47, wired 2026-08-22) ───────
  // Every action execution in this file already funnels through here — that
  // choke point was built in 2026-07-23 and is the reason this wiring is one
  // place rather than fifteen. What was missing is that the choke point only
  // decided WHERE to run (local vs the user's linked PC) and never decided
  // WHETHER it was allowed at all; confirmation lived only in runSteps(), so
  // the direct-callAction() paths around it (file-open offers, the WhatsApp
  // send-confirm follow-up, web-search fallback, the morning battery check)
  // had no authorization step of their own.
  //
  // core/policyEngine.js is deterministic and composes the checks that were
  // already correct individually (risk tier, standing grants, platform
  // reachability, forbidden tiers) plus the new injection-aware escalation.
  // A model cannot reach it, which is the point (§0).
  const actor = { storageKey, authMode: HOSTED_MODE ? 'authenticated' : 'local-only' };
  let deviceLinked = false;
  let activeInstallation = null;
  if (HOSTED_MODE && isCloudKey(storageKey)) {
    try {
      const links = await getLinksForAccount(accountIdFrom(storageKey));
      const active = (links || []).find((l) => l.status === 'active');
      if (active) { deviceLinked = true; activeInstallation = active.installation_id; }
    } catch { /* treated as "no linked device" — fail closed, never fail open */ }
  }
  const hasStandingGrant = storageKey
    ? await hasGrant(storageKey, action?.id).catch(() => false)
    : false;

  const verdict = policyDecide({
    actor,
    action,
    params,
    context: {
      hostedMode: HOSTED_MODE,
      confirmed: opts.confirmed === true,
      hasStandingGrant,
      deviceLinked,
      injectionSignals: getInjectionSignals(storageKey),
      batchSize: opts.batchSize,
    },
  });

  // Audit EVERY decision, not only the ones that ran (§26). A blocked or
  // escalated action is exactly what a security investigation needs to see.
  // Fire-and-forget: an audit write must never fail the action it records.
  const auditBase = {
    actionId: action?.id, actionLabel: action?.label || null,
    target: safeTarget(action, params), risk: verdict.risk || 'safe',
    authMode: actor.authMode, missionId: opts.missionId || null,
  };
  const audit = (event, extra = {}) =>
    recordAuditEvent(storageKey, { ...auditBase, event, ...extra }).catch(() => {});

  if (verdict.decision === POLICY.DENY) {
    audit('blocked', { failureReason: verdict.reason });
    return { ok: false, message: verdict.explain, policy: verdict.reason };
  }
  if (verdict.decision === POLICY.CONFIRM) {
    audit('confirm_requested', { confirmation: 'required', failureReason: verdict.reason });
    return { ok: false, needsConfirmation: true, message: verdict.explain, policy: verdict.reason };
  }
  if (verdict.decision === POLICY.DISPATCH) {
    if (!activeInstallation) {
      audit('blocked', { failureReason: 'hosted_no_device' });
      return { ok: false, message: verdict.explain, policy: 'hosted_no_device' };
    }
    const r = await dispatchToInstallation(activeInstallation, accountIdFrom(storageKey), action.id, params);
    audit('executed', { result: r?.ok ? 'ok' : 'failed', verification: 'dispatched', confirmation: opts.confirmed ? 'given' : 'not_required' });
    return r;
  }

  // preAuthorized: policyDecide() ran above, on this exact action, with the
  // full hosted-mode context this file alone has. Deciding again inside
  // runAction would ask the user twice for the same yes.
  const r = await latMeasure(LAT.TOOL, () => runAction(action, params, storageKey, { preAuthorized: true }), action?.id);
  audit('executed', {
    result: r?.ok ? 'ok' : 'failed',
    confirmation: opts.confirmed ? 'given' : (hasStandingGrant ? 'standing_grant' : 'not_required'),
    failureReason: r?.ok ? null : (r?.message || null),
  });
  return r;
}

// VERIFICATION IS NOW THE DEFAULT (2026-08-22 forensic audit).
//
// It used to be opt-in via opts.verify, and of the fifteen runSteps() call
// sites in this file exactly ONE passed it — the mind/act path. Every other
// path (pending-task resume, confirmation follow-through, the service
// correction replay, device dispatch, the public /api/action endpoint, the
// legacy fallback) reported success straight from the action's own return
// value. That contradicts the project's own first principle: "a successful
// function return is not proof that the user's goal happened."
//
// Inverted here rather than by editing fourteen call sites, so a NEW call
// site added later inherits verification instead of silently opting out of
// it — the "one call site missed" bug class this file keeps rediscovering.
// Callers that genuinely must not observe pass { verify: false } explicitly.
//
// Cost is real but bounded: verifyStep() only performs an independent
// observation for actions it can actually check (filesystem existence,
// running processes, window focus). For everything else it returns
// method:'self-report' immediately and changes nothing, so the added latency
// is zero on the majority of actions and one cheap OS read on the rest.
// Which effect classes may be retried automatically (architecture 14/54).
// INFORMATIONAL and LOCAL_REVERSIBLE only: a read or an undoable local action
// can be repeated with no new consequence. OUTBOUND must never auto-retry (a
// 'failed' send may already have reached the recipient - retrying sends two),
// DESTRUCTIVE must never auto-retry at all, and OBSERVE_PRIVATE/LOCAL_DISRUPTIVE
// are user-visible enough that silently repeating them is its own surprise.
function isRetryableEffect(action) {
  try {
    const e = effectOf(action);
    return e === EFFECT.INFORMATIONAL || e === EFFECT.LOCAL_REVERSIBLE;
  } catch { return false; } // unknown effect: never auto-retry
}

function verifyEnabled(opts) {
  return !opts || opts.verify !== false;
}

// ── VUOR LEDGER WRAPPER (architecture §37, 2026-08-22) ─────────────────────
// EVERY return from the execution loop is recorded, by wrapping it rather than
// by placing a recorder at each exit. That distinction is the whole point:
// runStepsInner has several early returns (a forbidden action, a confirmation
// prompt, an oversized batch), and the first attempt at this instrumented only
// the final one — so refusals were invisible to the metric entirely, which is
// exactly the signal the DECLINED bucket exists to carry. Found by running
// VUOR end to end rather than by reading the code.
//
// Same discipline used for verification in this file: invert the default so a
// path added later inherits the behaviour instead of silently opting out.
// Fire-and-forget — instrumentation must never break the run it measures.

// ── ONE RESPONSE SHAPE FOR AN EXECUTED RUN (2026-08-22) ─────────────────────
// runSteps() computes a three-state VERIFIED / FAILED / UNKNOWN outcome, and
// eight separate response sites were hand-building { type, ok, message, source }
// and dropping it. So the honesty contract existed internally and never reached
// the client: a caller could not tell "we checked and it worked" from "nobody
// could check", which is the entire distinction those three states exist to
// carry. Found by running real requests against a live server and seeing
// verification come back absent on every single one.
//
// Building the response through ONE function means a site added later carries
// the contract by construction rather than having to remember it — the same
// invert-the-default discipline already used for verification inside runSteps
// and for the VUOR ledger wrapper.
function runResponse(out, extra = {}) {
  return {
    type: out?.type || 'action',
    ok: !!out?.ok,
    message: out?.message ?? '',
    ...(out?.verification ? { verification: out.verification } : {}),
    ...(Array.isArray(out?.results) && out.results.length ? { results: out.results } : {}),
    ...(out?.aborted ? { aborted: true, failedAt: out.failedAt ?? null } : {}),
    ...(out?.previews ? { previews: out.previews } : {}),
    ...(out?.grantable ? { grantable: out.grantable } : {}),
    ...extra,
  };
}

// ── CANCELLATION REGISTRY (2026-08-25, §13 STOP must stop) ──────────────────
// A user saying STOP/cancel — via the chat phrases or POST /api/tasks/:id/
// cancel — used to clear PENDING tasks only; a runSteps loop already in
// flight ran to completion regardless. This registry gives every in-flight
// mission a token that the step loop consults BEFORE each step: cancellation
// now propagates to the actual executor. Tokens are per storageKey (the
// caller's identity, server-resolved), so one user's STOP cannot touch
// another's missions. Bounded: entries self-expire; the map cannot grow.
const _cancelTokens = new Map(); // storageKey -> { aborted, reason, at }
function cancelActiveMission(storageKey, reason = 'user_cancelled') {
  const tok = _cancelTokens.get(storageKey);
  if (tok) { tok.aborted = true; tok.reason = reason; return true; }
  return false;
}
function missionCancelToken(storageKey) {
  if (!storageKey) return null;
  let tok = _cancelTokens.get(storageKey);
  if (!tok) { tok = { aborted: false, reason: null, at: Date.now() }; _cancelTokens.set(storageKey, tok); }
  return tok;
}
setInterval(() => { // sweep stale tokens (missions older than 30 min can't be running)
  const cutoff = Date.now() - 30 * 60_000;
  for (const [k, t] of _cancelTokens) if (t.at < cutoff && !t.aborted) _cancelTokens.delete(k);
}, 5 * 60_000).unref?.();

// Per-step orchestrator timeout (2026-08-25): PowerShell calls carry their own
// 10s bound, but an action's await chain is free to hang elsewhere (a network
// fetch inside an action, a stuck UIA read reached through a helper). The race
// below bounds EVERY step; on timeout the step reports FAILED with a clear
// reason instead of stalling the whole mission forever. Generous ceiling:
// long desktop actions legitimately take tens of seconds.
const STEP_ORCHESTATOR_TIMEOUT_MS = Number(process.env.SAMMY_STEP_TIMEOUT_MS) || 120_000;

async function runSteps(steps, confirm = false, storageKey = null, opts = {}) {
  // ── DURABLE MISSION RECORD (2026-08-23) ─────────────────────────────────
  // Missions were per-request state: nothing survived a restart, a device
  // reconnect or a crash, so an interrupted mission simply vanished and there
  // was no record of what had already happened — which meant there was also no
  // way to resume safely even in principle.
  //
  // core/mission.js is a STATE RECORD, not an engine. Nothing there executes
  // anything; this existing loop writes to it. Adding a second thing that
  // drives execution would be the duplicate-orchestrator problem this codebase
  // spent a long time removing.
  //
  // The EFFECT CLASS recorded per step is what makes safe resume possible at
  // all: after a restart, a step recorded as started may or may not have run,
  // and only its effect class says whether re-running it is harmless.
  let mission = null;
  if (storageKey && steps.length) {
    mission = await createMission(storageKey, {
      missionId: opts?.missionId || undefined,
      goal: opts?.goalText || steps.map((s) => describeAction(s.action, s.params)).join(' → '),
      plan: steps.map((s, i) => ({
        index: i,
        description: describeAction(s.action, s.params),
        actionId: s.action?.id,
        effect: safeEffectOf(s.action),
      })),
      requiredCapabilities: [...new Set(steps.map((s) => s.action?.category).filter(Boolean))],
    }).catch(() => null);
    if (mission) await setStatus(storageKey, mission.missionId, MISSION_STATUS.EXECUTING).catch(() => {});
  }

  const out = await runStepsInner(steps, confirm, storageKey, { ...opts, missionId: mission?.missionId || opts?.missionId });

  if (mission) {
    try {
      for (const [i, r] of (out.results || []).entries()) {
        await recordStep(storageKey, mission.missionId, {
          index: i,
          description: mission.plan[i]?.description || r.id,
          effect: mission.plan[i]?.effect || null,
          ok: !!r.ok, verification: r.verification || 'unknown',
          evidence: r.evidence || null, message: r.message || '',
        });
      }
      // A run that stopped for a human is WAITING_FOR_USER, not failed — that
      // distinction is what lets a restart resume the conversation rather than
      // treating a pending question as a dead mission.
      const status = (out.type === 'confirm' || out.needsConfirmation)
        ? MISSION_STATUS.WAITING_FOR_USER
        : (out.type === 'blocked' ? MISSION_STATUS.ABORTED : null);
      if (status === MISSION_STATUS.WAITING_FOR_USER) {
        await updateMission(storageKey, mission.missionId, {
          status, pendingConfirmation: { summary: out.message, at: new Date().toISOString() },
        });
      } else {
        await finishMission(storageKey, mission.missionId, status || undefined);
      }
    } catch { /* mission bookkeeping must never change the answer */ }
  }

  try {
    recordRunOutcome(storageKey, {
      mission: steps.map((s) => describeAction(s.action, s.params)).join(' → '),
      result: out,
      sessionId: mission?.missionId || opts?.missionId || null,
    }).catch(() => {});
  } catch { /* never let the ledger affect the answer */ }
  return out;
}

// Effect class for the mission record. Never throws and never guesses: an
// action whose effect cannot be determined records null, and planResume() then
// treats it as irreversible and refuses to re-run it after a restart. Failing
// closed here is the whole point.
function safeEffectOf(action) {
  try { return effectOf(action) || null; } catch { return null; }
}

// Position words → a number, nothing else. Deliberately NOT a phrase table: it
// carries no intent and cannot grow into one. -1 means "the last", which only
// the live option count can resolve, so the primitive layer fills it in.
function extractOrdinal(text) {
  const t = String(text || '');
  const n = t.match(/\b(\d{1,2})(?:st|nd|rd|th)?\b/);
  if (n) { const v = Number(n[1]); if (v >= 1 && v <= 50) return v; }
  const words = [
    [/\bfirst\b/i, 1], [/\bsecond\b/i, 2], [/\bthird\b/i, 3], [/\bfourth\b/i, 4], [/\bfifth\b/i, 5],
    [/\bsixth\b/i, 6], [/\bseventh\b/i, 7], [/\beighth\b/i, 8], [/\bninth\b/i, 9], [/\btenth\b/i, 10],
  ];
  for (const [re, v] of words) if (re.test(t)) return v;
  if (/\blast\b/i.test(t)) return -1;
  return null;
}

async function runStepsInner(steps, confirm = false, storageKey = null, opts = {}) {
  const blocked = steps.find(s => tierOf(s.action) === 'forbidden');
  if (blocked) {
    // The refusal is generated from the capability's PURE refuse() — never
    // by invoking run() through callAction (forensic finding B11, fixed
    // 2026-08-25: a refusal must not exist because the blocked action's
    // execution path happened to be side-effect-free). A forbidden-tier
    // capability without refuse() gets a generic static refusal, still
    // without executing anything.
    let msg = "I can't do that.";
    try {
      const r = typeof blocked.action.refuse === 'function'
        ? blocked.action.refuse(blocked.params)
        : null;
      if (r && r.message) msg = r.message;
    } catch { /* static fallback stands */ }
    // AUDIT THE REFUSAL (regression: security-integration gate): the old
    // path emitted its 'blocked' audit event as a side effect of calling
    // callAction on the blocked step; removing that call removed the trail
    // with it. A refusal that leaves no record is half a refusal — emit it
    // explicitly, same shape policyEngine refusals use.
    try {
      const { actionId: _ignored, ...restParams } = blocked.params || {};
      recordAuditEvent(storageKey, {
        event: 'blocked',
        actionId: blocked.action.id,
        target: safeTarget(blocked.action.id, restParams),
        failureReason: 'forbidden_tier_refusal',
      });
    } catch { /* audit must never block a safety response */ }
    return { type: 'blocked', ok: false, message: msg };
  }
  const unsafeSteps = steps.filter(s => !isSafe(s.action));
  let stepsNeedingConfirm = unsafeSteps;
  if (storageKey && unsafeSteps.length) {
    const granted = await Promise.all(unsafeSteps.map(s => hasGrant(storageKey, s.action.id).catch(() => false)));
    stepsNeedingConfirm = unsafeSteps.filter((_, i) => !granted[i]);
  }
  // Oversized batch from one message → treat the whole thing as needing a yes,
  // even if every individual step is otherwise tier-safe (see comment above).
  if (steps.length > MAX_UNCONFIRMED_BATCH && stepsNeedingConfirm.length < steps.length) {
    stepsNeedingConfirm = steps;
  }
  if (stepsNeedingConfirm.length) {
    // ── A CONFIRMATION MUST BE EARNED, NOT ASSERTED (ported 2026-08-22) ────
    //
    // THE VULNERABILITY THIS CLOSES, reproduced live before fixing:
    //   POST /api/action {"command":"lock my screen"}                 → asks
    //   POST /api/action {"command":"lock my screen","confirm":true}  → RAN IT
    // `confirm` arrives straight from req.body. The old check was
    // `if (stepsNeedingConfirm.length && !confirm)`, so ANY caller asserting
    // confirm:true skipped every confirmation gate in the product with no
    // prior prompt having existed — reachable by a malicious page hitting
    // localhost, by XSS in the dashboard, or by any client bug. It also
    // propagated: callAction() passes `confirmed` into the policy engine, so
    // the deterministic policy layer trusted the same unverified boolean.
    //
    // The fix: a confirmation is only valid against a REAL prompt this server
    // actually issued, for THESE EXACT steps. Issuing a prompt records a
    // signature; confirm:true is honoured only if it consumes a matching,
    // unexpired one. Single-use, so a captured "yes" cannot be replayed.
    //
    // PROVENANCE: this mechanism existed only in dist-sammy/server.js — the
    // hand-edited build artifact — and never in source. `git log --all -S` for
    // every one of its functions returns zero commits against server.js. It
    // was found while resetting dist-sammy to a generated artifact, and is
    // ported here rather than discarded. See .archive/dist-sammy-unique/.
    const sig = stepsSignature(steps);
    const earned = confirm && consumeMatchingPendingConfirm(storageKey, sig);
    if (!earned) {
      recordPendingConfirm(storageKey, sig);
      return {
        type: 'confirm',
        ok: false,
        message: `This needs a yes: ${steps.map(s => describeAction(s.action, s.params)).join(' → ')}`,
        previews: steps.map(s => describeAction(s.action, s.params)),
        grantable: stepsNeedingConfirm.map(s => s.action.id),
      };
    }
    // A genuine confirmation was consumed — downstream policy may trust it.
    confirm = true;
  }
  const results = [];
  for (const { action, params } of steps) {
    // `confirmed` is threaded through so the policy engine inside callAction()
    // sees the SAME confirmation runSteps() just enforced. Without it the two
    // layers would double-gate: runSteps asks, the user says yes, and then
    // policy — which has no way to know that happened — asks again forever.
    // batchSize likewise, so policy's oversized-batch rule and runSteps' own
    // agree instead of each having a private notion of "too many".
    const callOpts = {
      confirmed: confirm === true,
      batchSize: steps.length,
      missionId: opts.missionId || null,
    };
    // ── CANCELLATION GATE (§13) ─────────────────────────────────────────────
    // NOTE: the post-loop rollup derives `aborted` from results.length <
    // steps.length, so pushing the cancelled step and breaking is sufficient
    // — no out-of-scope flag writes here (an earlier draft assigned the const
    // declared after the loop, which would have thrown at runtime on first
    // real cancellation; caught in PASS-2 self-review before any user did).
    const cancelTok = opts.cancelToken || (storageKey ? _cancelTokens.get(storageKey) : null);
    if (cancelTok?.aborted) {
      results.push({
        id: action.id, ok: false,
        message: `Stopped before running — you cancelled. (${cancelTok.reason || 'cancelled'})`,
        verification: 'unknown', cancelled: true,
      });
      break;
    }
    // ── ORCHESTRATOR TIMEOUT (bounded steps) ────────────────────────────────
    let stepTimer = null;
    let r = await Promise.race([
      callAction(action, params, storageKey, callOpts),
      new Promise((resolve) => {
        stepTimer = setTimeout(() => resolve({
          ok: false,
          message: `Timed out after ${Math.round(STEP_ORCHESTATOR_TIMEOUT_MS / 1000)}s — the step never came back.`,
          verification: 'failed', timedOut: true,
        }), STEP_ORCHESTATOR_TIMEOUT_MS);
      }),
    ]);
    if (stepTimer) clearTimeout(stepTimer); // no timer leak per step (PASS-2 fix)
    // A timed-out step must not be retried or alternate-dispatched: the
    // original callAction may STILL be running underneath (we only stopped
    // waiting). Re-firing it could double-execute an OUTBOUND/DESTRUCTIVE
    // action. Treat timeout as terminal for this step.
    if (r?.timedOut) {
      results.push({ id: action.id, ok: false, message: r.message, verification: 'failed', timedOut: true });
      break;
    }

    // ── RECOVERY LADDER, STAGE 1: RETRY (architecture §14, added 2026-08-22) ──
    // The audit found this path had NO recovery at all: runSteps() failed and
    // immediately `break`-ed, with no retry, no alternate method, no replan.
    // agent/recoveryEngine.js implements the ladder and was imported only by
    // visionLoop and codingEngine, so every non-vision multi-step task gave up
    // on the first transient hiccup — a PowerShell host stall, a window not
    // focused yet, a file lock held for another 200ms.
    //
    // Only the RETRY rung is implemented here, and that is deliberate:
    //   ALTERNATIVE — there is no alternate-method registry for arbitrary
    //     actions at this layer. Inventing one would be guessing.
    //   REPLAN — genuinely exists, one layer up: the mind path already calls
    //     reason.recover() with the real failure. Duplicating it here would
    //     mean two replanners disagreeing.
    //   ASK / ABORT — the confirm mechanism and the existing break.
    // Claiming rungs that don't exist would be exactly the "call a mock a real
    // capability" failure the project's own rules forbid.
    //
    // SAFETY — this is the part §14 and §54 are emphatic about ("never make
    // destructive actions silently retryable"). A retry is only ever attempted
    // when the action's effect class is genuinely repeatable. An OUTBOUND
    // action that "failed" may well have reached the recipient before the
    // error; retrying it would send a stranger two messages. A DESTRUCTIVE
    // action must never be re-run automatically at all.
    if (!r.ok && verifyEnabled(opts) && !r.needsConfirmation && !r.policy && isRetryableEffect(action)) {
      // The ALTERNATIVE rung is now real (2026-08-23). It used to be omitted
      // with an honest note that no alternate mechanism existed to fall back
      // to — retrying the same action through the same code path is not an
      // alternative, and per-application fallbacks ("if this app fails try that
      // one") would be the workflow-as-capability mistake the architecture
      // forbids.
      //
      // The universal primitive layer supplies a genuine one: the same INTENT
      // re-attempted through a DIFFERENT MODALITY of the same environment. A
      // click that failed as a regex-matched desktop action becomes a CLICK
      // primitive resolving through UIA, or failing that vision. The mapping is
      // from the action's own category/effect to the verb describing what it
      // was trying to do, so an action nobody has written yet still maps.
      const hasAlternative = alternateAllowed(action) && !!verbForAction(action);
      let attempt = 1;

      // RETRY
      let stage = decideRecoveryStage({ attempt, hasAlternative, canReplan: false, canAsk: false });
      if (stage === RECOVERY_STAGE.RETRY) {
        await new Promise((res) => setTimeout(res, 350)); // brief settle; transient stalls clear fast
        const retry = await callAction(action, params, storageKey, callOpts);
        if (retry.ok) {
          retry.message = (retry.message || '') + ' (succeeded on retry)';
          r = retry;
        }
        // A failed retry deliberately keeps the ORIGINAL error message: the
        // first failure is the informative one, and replacing it with an
        // identical second failure just hides that a retry happened.
        attempt += 1;
      }

      // ALTERNATE METHOD — only if the retry did not already resolve it.
      if (!r.ok && hasAlternative) {
        stage = decideRecoveryStage({ attempt, hasAlternative, canReplan: false, canAsk: false });
        if (stage === RECOVERY_STAGE.ALTERNATIVE) {
          const alt = await tryAlternateMethod({
            action, params,
            goalText: opts.goalText || '',
            missionId: opts.missionId || null,
            // A hosted deployment must not reach for the SERVER's screen as an
            // alternative — that is a cross-tenant leak, not a fallback.
            modalities: { dom: true, uia: !HOSTED_MODE, vision: !HOSTED_MODE },
          }).catch(() => ({ attempted: false, ok: false }));
          if (alt.attempted && alt.ok) {
            r = {
              ok: true,
              message: alt.message,
              recoveredVia: alt.modality,
              // An alternate route that cannot independently confirm itself is
              // UNKNOWN, exactly like any other unverifiable success. Recovery
              // must not be a way to launder a weaker claim into a stronger one.
              verification: alt.verification || 'unknown',
            };
          }
        }
      }
    }
    // BUILD MODE: independent per-step observation. After a claimed success we
    // OBSERVE real state (filesystem/process/window) and, if it contradicts the
    // claim, downgrade to a real failure. On any real failure we STOP and skip
    // remaining dependents (below) - never a false overall ok.
    // VERIFICATION IS A THREE-STATE OUTCOME (architecture §13), not a boolean.
    // The states are authoritative and must never collapse into each other:
    //   VERIFIED — an INDEPENDENT observation confirmed the expected state.
    //   FAILED   — the action reported failure, OR an independent observation
    //              contradicted a claimed success (a real false-success catch).
    //   UNKNOWN  — the action claims success and nothing could independently
    //              check it. Honest uncertainty. NEVER upgraded to VERIFIED.
    // Previously only the FAILED downgrade was computed and the distinction
    // between "we checked and it worked" and "nobody could check" was thrown
    // away entirely, so callers and the UI could not tell them apart.
    let verification = r.ok ? 'unknown' : 'failed';
    let evidence = null;
    if (verifyEnabled(opts) && r.ok) {
      const v = await latMeasure(LAT.VERIFICATION, () => verifyStep(action, params, r, storageKey), action?.id).catch(() => null);
      if (v && v.method === 'observation') {
        evidence = v.observed || null;
        if (v.uncertain) {
          // The checker itself could not establish the state (observation
          // error, stale-pre-existing file with no recency proof). That is
          // UNKNOWN by definition — never a silent upgrade to either truth.
          verification = 'unknown';
        } else if (v.verified) {
          verification = 'verified';
        } else {
          verification = 'failed';
          r.ok = false;
          r.message = (r.message || '') + ' (verification failed: ' + (v.observed || 'unexpected state') + ')';
        }
      }
    }
    // search_files' candidates/ambiguous flag must survive into the response
    // so the caller can push a "file" reference entity or set up a resumable
    // disambiguation — previously dropped here, silently losing the ability
    // to resolve a later bare "summarize it"/"open it" follow-up.
    results.push({
      id: action.id, ok: r.ok, message: r.message,
      verification,
      ...(evidence ? { evidence } : {}),
      ...(r.candidates ? { candidates: r.candidates } : {}),
      ...(r.ambiguous ? { ambiguous: true } : {}),
    });
    // whatsapp_send (2026-07-11 rebuild) drafts a message but never sends —
    // when it succeeds it hands back needsSendConfirm describing the actual
    // Enter-press as a follow-up action. Register that as a real pending task
    // through the SAME mechanism every other confirm-gated action uses, so
    // the existing "yes"/"cancel" phrase handling picks it up on the next
    // turn with no separate code path to keep in sync.
    if (r.ok && r.needsSendConfirm && storageKey) {
      const followAction = getActionById(r.needsSendConfirm.actionId);
      if (followAction) {
        // Standing-permission check (2026-07-20): a grant from an earlier
        // "don't ask me again" must actually be honored on the NEXT send,
        // not just the one it was said on — otherwise "don't ask me again"
        // silently stops working after exactly one use. If the user already
        // granted this action, press send immediately instead of registering
        // another pending confirmation.
        const alreadyGranted = await hasGrant(storageKey, followAction.id).catch(() => false);
        if (alreadyGranted) {
          const sendResult = await callAction(followAction, r.needsSendConfirm.params, storageKey);
          results[results.length - 1] = { id: action.id, ok: sendResult.ok, message: sendResult.message };
        } else {
          upsertPendingTask(storageKey, {
            actionId: followAction.id,
            steps: [{ action: followAction, params: r.needsSendConfirm.params }],
            summary: r.needsSendConfirm.summary,
            slots: {},
          });
        }
      }
    }
    // Mirror every successful alarm into SAMMY ALARMS (mobile-style ring in the
    // dashboard) — the scheduled-task beep stays as the app-closed backup.
    if (action.id === 'set_alarm' && r.ok && params?.date && storageKey) {
      try { await createSammyAlarm(storageKey, new Date(params.date), params.label || ''); } catch { /* never blocks */ }
    }
    if (action.id === 'cancel_alarm' && r.ok && storageKey) {
      // Same lock as createSammyAlarm (2026-07-24) — without it, "cancel my
      // alarms" racing a near-simultaneous "set alarm" could clear the list
      // AFTER the new alarm's read-modify-write already started, silently
      // dropping the brand-new alarm the user just asked to keep.
      try { await withStoreLock(`alarms:${storageKey}`, () => setUserStore(storageKey, 'sammy-alarms', [])); } catch { /* never blocks */ }
    }
    if (verifyEnabled(opts) && !r.ok) break; // skip dependents on a real failure
  }
  // Mission-level rollup of the same three states, resolved conservatively:
  // any failed step ⇒ failed; otherwise any unverifiable step ⇒ unknown; only
  // when EVERY step was independently observed is the whole run 'verified'.
  // "Some steps proved, one unprovable" must never read as fully proved.
  const verification = results.some(x => x.verification === 'failed')
    ? 'failed'
    : (results.some(x => x.verification === 'unknown') ? 'unknown' : 'verified');
  // aborted: a real failure stopped the run and dependents were deliberately
  // skipped, so the caller can say "stopped at step N" instead of implying
  // every requested step was attempted.
  const aborted = results.length < steps.length;
  const out = {
    type: 'action',
    ok: results.every(r => r.ok),
    message: results.map(r => r.message).join('  '),
    results,
    verification,
    ...(aborted ? { aborted: true, failedAt: results[results.length - 1]?.id ?? null } : {}),
  };
  return out;
}

// ── SAMMY ALARMS — like a phone ───────────────────────────────────────────────
// Alarms live in the store; the dashboard polls /api/alarms/due and throws a
// full-screen ring (sound + snooze/dismiss). A Windows scheduled task backs
// every alarm up so it still beeps if the dashboard is closed. Rule Zero: an
// alarm only exists here AFTER the scheduled task registered for real.
// Per-key async mutex (2026-07-24) — closes a real lost-update race:
// createSammyAlarm does read-modify-write on the SAME 'sammy-alarms' array,
// no transaction underneath (getUserStore/setUserStore are plain KV gets/
// sets). Two set_alarm calls for the same storageKey landing close together
// (voice + text near-simultaneously, or a double-submit) would both read the
// same starting array, each push their own entry to their own in-memory
// copy, and whichever setUserStore() wrote LAST would silently overwrite the
// other's — the dashboard's alarm list would show only one alarm even though
// both runs returned ok:true. (The underlying Windows Scheduled Task for
// each alarm is independent and still fires regardless — this only affects
// the mirrored dashboard list's consistency with what was actually claimed.)
// Verified the serialization behavior in isolation before wiring it in.
// listAlarms/createSammyAlarm/withStoreLock moved to core/alarmStore.js
// (2026-08-28) so agent/v3/toolRegistry.js's create_reminder tool can create
// a real entry through the SAME store — see that file's header for the
// honest scope note on what does and doesn't carry over from this path.

// ─────────────────────────────────────────────────────────────────────────────
// ROUTES
// ─────────────────────────────────────────────────────────────────────────────

// Both routes are unauthenticated liveness/info probes (no req.ctx resolved
// here by design) — they must never disclose which user's Sammy this is.
app.get('/', (_req, res) => {
  res.json({
    name: 'Sammy V1 API',
    endpoints: ['/api/health', 'POST /api/chat', '/api/briefing', '/api/live-data',
      'POST /api/action', '/api/memory', 'POST /api/session/update', '/api/session'],
  });
});

app.get('/api/health', (_req, res) => {
  // No req.ctx here by design (unauthenticated liveness probe) — reports the
  // local install's own rate-limit state, which is the only coherent meaning
  // this field has without a resolved identity.
  // RUN STAMP (2026-08-25, stale-server lesson ×3): harnesses that spawn a
  // server pass SAMMY_RUN_STAMP; /api/health echoes it so the spawner can
  // PROVE the process it is talking to is the one it started — never an
  // orphan from an earlier run silently answering with old code.
  res.json({
    ok: true, name: 'Sammy', time: new Date().toISOString(),
    rateLimited: wasRateLimited(LOCAL_STORAGE_KEY),
    ...(process.env.SAMMY_RUN_STAMP ? { stamp: process.env.SAMMY_RUN_STAMP, pid: process.pid } : {}),
  });
});

// SSE idle-timeout keepalive (2026-07-29, docs/sammy-build/49, strict
// adversarial pass — real interaction-bug investigation). public/app.js's
// CHAT_IDLE_MS=20000 (docs/sammy-build/47) aborts a streamed chat request
// client-side if 20 real seconds pass with ZERO bytes received, reset on
// every chunk actually read. That's correct and necessary for catching a
// genuinely wedged connection — but deepResearch()/refineResearch()
// (live/deepResearch.js) have at least one internal stage that is a SINGLE
// opaque `await` with no onProgress() call inside it at all: the
// `Promise.all([multiSearch(plan), ...])` call (live/deepResearch.js
// ~line 1010) spans the ENTIRE multi-source web search across every
// sub-question, including DDG's own documented jittered-backoff retry loop
// (docs/sammy-build/44 §2d) — and report 44 measured a REAL, live case of
// that exact search layer taking 201 seconds under a genuine DDG
// degradation, over 10x the 20s idle window. Confirmed by reading the
// actual onProgress call sites in live/deepResearch.js: the next
// onProgress() after "🔍 Searching multiple independent sources..." only
// fires AFTER that whole Promise.all resolves — so a legitimate, real,
// still-working deep-research call can go idle-silent from the CLIENT's
// point of view for however long that single search stage actually takes,
// with no code change to live/deepResearch.js required to explain it (this
// is a genuine interaction bug BETWEEN report 47's new client timeout and
// deep research's own pre-existing, unrelated latency profile — neither
// side did anything wrong in isolation). Fix: a small, self-contained
// server-side SSE comment-heartbeat (`: keepalive\n\n` — a valid SSE
// comment line per the spec, which public/app.js's parser already silently
// ignores via its `if(!line.startsWith('data:')) continue` check, verified
// by reading that exact line) written on a fixed interval WHILE a long
// single-await research stage is in flight. This produces real bytes on
// the wire (satisfying the client's `resetIdle()`, which fires on ANY
// `reader.read()` returning data, not just a parsed token) without
// requiring any change to live/deepResearch.js's own internal stage
// structure. Scoped to exactly the two call sites that need it (deep
// research, research refine); does not touch the vision loop's own
// SSE branch (which already emits a real onStep line roughly once per
// ~800-960ms step per docs/sammy-build/32, so it doesn't have this gap).
function withSseKeepalive(res, promise, intervalMs = 12000) {
  const t = setInterval(() => { try { res.write(': keepalive\n\n'); } catch { /* connection already gone — next write will surface it naturally */ } }, intervalMs);
  return promise.finally(() => clearInterval(t));
}

// POST /api/chat  { message, history?: [{role,content}], stream?: bool }
// Runs the HANDS first (so "open chrome" really opens it), else streams the brain.
// SSE when ?stream=1 or Accept: text/event-stream; otherwise JSON.
app.post('/api/chat', async (req, res) => {
  // `let`, not `const`: reference resolution rewrites a request that contains
  // a hole ("open the second one") into a complete one before any interpreting
  // layer sees it. See the REFERENCE RESOLUTION block below for why that is a
  // rewrite rather than a separate execution path.
  let message = (req.body?.message || '').toString().trim();
  const history = Array.isArray(req.body?.history) ? req.body.history.slice(-20) : [];
  const confirm = !!req.body?.confirm;
  if (!message) return res.status(400).json({ error: 'message required' });
  // Found via overnight audit (2026-07-12): every other soft-dependency below
  // (live data, recall, schedule, growth/proactive context) degrades
  // gracefully on failure — these two lines were the one unguarded step on
  // the whole hot chat path. profileFor() deliberately THROWS on a hosted
  // Supabase error (correct — a failed load must never masquerade as "brand
  // new user"), but with no catch here that became a raw 500 instead of a
  // reply the user can actually see.
  let storageKey, profile;
  try {
    storageKey = storageKeyForCtx(req.ctx);
    profile = await profileFor(req.ctx);
  } catch (e) {
    return res.status(503).json({ error: 'profile_unavailable', ok: false, message: "Give me a sec, having trouble reaching your profile — try that again in a moment.", detail: String(e.message).slice(0, 200) });
  }
  // THIS request's own name/city/location — resolved from the local-install
  // global (single user per process, correct there) or this account's own
  // stored location (hosted, many concurrent accounts). Never read
  // USER_NAME/USER_CITY/USER_LOC directly from here down.
  let userLoc = await resolveUserLocation(req.ctx, profile);
  guardianFor(storageKey).activity.push(Date.now()); // burnout-streak signal (in-memory only), THIS account's own
  if (guardianFor(storageKey).activity.length > 500) guardianFor(storageKey).activity.splice(0, 250);


  // ══════════════════════════════════════════════════════════════════════════
  // V3 AGENT ROUTING — the NEW primary path for multi-step goals
  // ══════════════════════════════════════════════════════════════════════════
  // When a message is a GOAL (research, find, compare, multi-step task),
  // route it directly to the V3 structured agent loop instead of the legacy
  // regex/brain path. The V3 loop emits typed tool calls, verifies each
  // action, and produces an evidence-backed report.
  //
  // Detection: use the existing orchestrator classifier + additional patterns
  // that indicate multi-step intent. The regex in TASK_DELEGATION_RE already
  // catches "research", "find me", "compare", etc. We also catch compound
  // requests ("do X and Y") and browser-computer goals.
  // ────────────────────────────────────────────────────────────────────────
  {
    const v3Route = routeMessage(message);
    // V3 routing: rely primarily on the orchestrator's task_delegation route.
    // The orchestrator already classifies "research X", "find me Y", "compare Z"
    // as task_delegation. This is the MOST RELIABLE signal.
    //
    // Additional heuristics catch edge cases the orchestrator misses:
    // - Compound requests ("do X and then Y")
    // - Specific research patterns ("what is the best X")
    const isMultiStep = /\b(and then|and also|after that|then|afterwards)\b/i.test(message);
    const isSpecificResearch = /\b(what(?:'s| is) (?:the best|the cheapest|the latest|the top)|which (?:is|are) (?:the best|the cheapest|the latest|the top)|find (?:me |the )?(?:best|cheapest|latest|top|recommended))\b/i.test(message);
    // Route to V3 when orchestrator says task_delegation, OR when it's a specific research question
    const shouldV3 = v3Route.route === 'task_delegation' || isSpecificResearch;

    if (shouldV3 && structuredAvailable()) {
      console.log(`[v3-hook] routing to V3: shouldV3=${shouldV3}, route=${v3Route.route}, isMulti=${isMultiStep}, isResearch=${isSpecificResearch}`);
      // Stream V3 mission events through the same SSE interface.
      // The frontend receives the same SSE format but with V3 event types
      // prefixed so it can distinguish them from brain tokens.
      const wantsStream = req.query.stream === '1' || (req.headers.accept || '').includes('text/event-stream') || req.body?.stream === true;

      if (wantsStream) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();

        // Acknowledge we're entering V3 mode so the UI can render the mission panel
        res.write(`data: ${JSON.stringify({ type: 'v3_start', goal: message })}\n\n`);

        let missionId = null;
        let aborted = false;
        req.on('close', () => { aborted = true; });

        try {
          const { runMission, cancelMission } = await import('./agent/v3/mission.js');
          const { structuredTurn } = await import('./agent/v3/llm.js');
          const actor = { storageKey, authMode: req.ctx?.authMode || 'local' };

          const out = await runMission({
            goal: message,
            actor,
            confirmed: !!confirm,
            onEvent: (ev) => {
              if (aborted) return;
              if (!missionId && ev.missionId) missionId = ev.missionId;
              try { res.write(`data: ${JSON.stringify({ type: 'v3', ...ev })}\n\n`); } catch { /* client gone */ }
            },
          });

          if (!aborted) {
            // Send the final report as a token-like event so the frontend's
            // existing done handler picks it up
            const summary = out.report?.summary || 'Mission completed.';
            res.write(`data: ${JSON.stringify({ type: 'v3_done', succeeded: out.report?.succeeded, state: out.state, summary, missionId })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
            await logTurn(storageKey, message, summary, detectMood(message), !!out.report?.succeeded);
          }
          return;
        } catch (e) {
          if (!aborted) {
            res.write(`data: ${JSON.stringify({ type: 'v3_error', error: String(e?.message || e) })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
          }
          return;
        }
      } else {
        // Non-streaming: run V3 and return JSON
        try {
          const { runMission } = await import('./agent/v3/mission.js');
          const actor = { storageKey, authMode: req.ctx?.authMode || 'local' };
          const out = await runMission({ goal: message, actor, confirmed: !!confirm });
          return res.json({
            type: 'v3',
            ok: true,
            succeeded: out.report?.succeeded,
            state: out.state,
            summary: out.report?.summary,
            steps: out.steps,
            missionId: out.id,
          });
        } catch (e) {
          return res.status(500).json({ type: 'v3', ok: false, error: String(e?.message || e) });
        }
      }
    }
  }
  // ══════════════════════════════════════════════════════════════════════════
  // END V3 ROUTING — if we didn't return above, fall through to legacy path
  // ══════════════════════════════════════════════════════════════════════════

  // ── "Link this PC" — the chat-accessible front door to the existing
  // installation-claim flow (core/claimLink.js, TIER2-001). That flow already
  // had REST routes (/api/installation/claim) but ZERO client-facing way to
  // reach them (no button, no chat command) — so pairing was backend-ready
  // but practically unreachable. Only meaningful from THIS local desktop's
  // own browser tab (HOSTED_MODE session here would try to claim the shared
  // cloud server's own installationId, not the user's real PC — see
  // claimLink.js's "you cannot claim an installation you are not currently
  // running" security model). Enables remote dispatch (core/deviceDispatch.js):
  // once linked, device-control actions asked from the hosted/phone session
  // route to this exact PC instead of running on the wrong machine.
  if (!HOSTED_MODE) {
    const linkPcMatch = /^(?:link|pair|connect)\s+this\s+(?:pc|computer|laptop|desktop|machine)(?:\s+to\s+my\s+account)?\.?$/i.test(message);
    const unlinkPcMatch = /^(?:unlink|disconnect|remove)\s+this\s+(?:pc|computer|laptop|desktop|machine)(?:\s+from\s+my\s+account)?\.?$/i.test(message);
    const linkStatusMatch = /^(?:is\s+this\s+pc\s+linked|is\s+my\s+pc\s+linked|pc\s+link\s+status)\??$/i.test(message.trim());
    if (linkPcMatch || unlinkPcMatch) {
      if (req.ctx?.authMode !== 'authenticated') {
        const msg = `You'll need to be signed in to ${linkPcMatch ? 'link' : 'unlink'} this PC — sign in first, then say that again.`;
        await logTurn(storageKey, message, msg, detectMood(message), false);
        return res.json({ type: 'chat', ok: false, message: msg, reply: msg, source: 'hands' });
      }
      let msg, ok;
      if (linkPcMatch) {
        const result = await claimInstallation(req.ctx.installationId, req.ctx.accountUserId).catch((e) => ({ ok: false, reason: 'error', detail: e.message }));
        ok = !!result.ok;
        if (result.ok) {
          msg = result.alreadyClaimed
            ? `This PC's already linked to your account — you can control it remotely from your phone.`
            : `Done — this PC is now linked to your account. Try asking Sammy to open an app or control media from your phone.`;
        } else if (result.reason === 'already_claimed_by_another_account') {
          msg = `This PC's already linked to a different account — unlink it there first if you want to relink it here.`;
        } else {
          msg = `Couldn't link this PC right now (${result.detail || result.reason || 'unknown error'}).`;
        }
      } else {
        const result = await unlinkInstallation(req.ctx.installationId, req.ctx.accountUserId).catch((e) => ({ ok: false, reason: 'error', detail: e.message }));
        ok = !!result.ok;
        msg = result.ok ? `Unlinked — this PC won't respond to remote commands from your account anymore.` : `Couldn't unlink (${result.reason || 'unknown error'}).`;
      }
      await logTurn(storageKey, message, msg, detectMood(message), false);
      return res.json({ type: 'action', ok, message: msg, source: 'hands' });
    }
    if (linkStatusMatch) {
      const link = await getLinkForInstallation(req.ctx.installationId).catch(() => null);
      const msg = link?.status === 'active'
        ? `Yes — this PC is linked and can be controlled remotely from your phone.`
        : `No — this PC isn't linked yet. Say "link this PC" (while signed in) to enable remote control.`;
      await logTurn(storageKey, message, msg, detectMood(message), false);
      return res.json({ type: 'chat', ok: true, message: msg, reply: msg, source: 'hands' });
    }
  }

  // ── Founder-protection / collapse-language guardian (2026-07-21) — real,
  // already-written code (guardian/protector.js) that was wired into the old
  // CLI (index.js:1222) but never into this, the actual web app, meaning it
  // never once protected a real session here. Checked before EVERYTHING
  // else, for EVERY user regardless of local vs hosted — the trigger phrases
  // ("i give up", "pointless", "hopeless", "i'm done") are general collapse
  // language, not founder-specific, so this is universal by design, not a
  // local-install Easter egg. Uses userLoc.name (already resolved per-account
  // a few lines up) and the per-request `profile` object — NEVER the
  // LOCAL_PROFILE/USER_NAME globals, per this very file's own documented rule
  // just above ("Never read USER_NAME/USER_CITY/USER_LOC directly from here
  // down") — a hosted user must get their OWN name and profile here, not
  // whichever local install happens to be running this process.
  // guardianResponse() already degrades gracefully when profile.origin/
  // ship_date/dream are absent (a real, generic fallback line exists for
  // each), so a hosted user with none of the founder's specific story fields
  // still gets a real, meaningful response — never a broken or single-user-only one.
  try {
    if (checkGuardian(message)) {
      // Real Recovery Mode state (Sammy Book Part 3.4/C, 2026-07-21): before
      // tonight this ONLY ever fired guardianResponse's one static message —
      // there was no actual STATE afterward, so nothing about how Sammy
      // behaved actually changed once the message was sent. Now collapse
      // language also activates real, time-bounded Recovery Mode, which
      // guardianTickFor (below) respects by suppressing productivity nudges
      // — "collapse response: reduce pressure, focus on survival tasks" is
      // now a real behavior change, not just a one-time supportive reply.
      await activateRecoveryMode(storageKey, message.slice(0, 200)).catch(() => {});
      const guardMsg = guardianResponse(userLoc?.name, profile);
      await logTurn(storageKey, message, guardMsg, detectMood(message), false);
      return res.json({ type: 'guardian', ok: true, reply: guardMsg, message: guardMsg, source: 'guardian' });
    }
    // Explicit Recovery Mode trigger (Sammy Book Part 3.3): "I can't do
    // anything today" — distinct from the founder-protection guardian above
    // (which catches quit/delete-the-project language specifically). This is
    // a general life-collapse signal, not tied to the project at all, and
    // gets the Book's own specific response shape: reduce to a minimal
    // survival plan, soften tone, no guilt.
    if (/^(?:i\s+can(?:'t|not)\s+do\s+anything\s+today|i\s+can(?:'t|not)\s+today|today'?s\s+too\s+much|i\s+need\s+a\s+recovery\s+day)\.?$/i.test(message.trim())) {
      await activateRecoveryMode(storageKey, message.slice(0, 200));
      const msg = `Okay. Today's a survival day, not a productivity day — that's allowed.\n\nJust three things: sleep when you can, eat something real, and pick ONE tiny thing if you want to — not because you have to.\n\nNo guilt, no catching up to do later. I've eased off for a bit. Talk whenever you want, or don't — I'm here either way.`;
      await logTurn(storageKey, message, msg, detectMood(message), false);
      return res.json({ type: 'guardian', ok: true, reply: msg, message: msg, source: 'guardian' });
    }
    // Explicit exit — the user says they're through the worst of it. Handles
    // both contracted ("I'm ok now") and uncontracted ("I am ok now") forms —
    // found live (2026-07-21): "I am okay now" fell through to normal chat
    // because the regex only matched i'?m, same contraction-gap bug class as
    // the "what is/what's" fixes in show_study_risk/show_startup_tasks.
    if (/^(?:i(?:'m|\s+am)\s+(?:okay|ok|better|good)\s+now|i(?:'m|\s+am)\s+back|feeling\s+better\s+now|exit\s+recovery(?:\s+mode)?|end\s+recovery(?:\s+mode)?)\.?$/i.test(message.trim())) {
      const state = await getRecoveryState(storageKey);
      if (state.active) {
        await deactivateRecoveryMode(storageKey);
        const msg = `Good to hear. Easing back to normal pace — no rush, we pick up wherever feels right.`;
        await logTurn(storageKey, message, msg, detectMood(message), false);
        return res.json({ type: 'guardian', ok: true, reply: msg, message: msg, source: 'guardian' });
      }
    }
  } catch { /* founder-protection is a safety net, never a new failure mode */ }

  // ── Live location override — "I'm in Tenali now" / "I moved to Varanasi" ────
  // Silently updates weather/news location (per product spec: no confirmation
  // needed). Runs BEFORE the brain builds its prompt so the reply uses the new
  // city, not the stale one. A geocode miss fails quiet — never blocks chat.
  // REAL BUG found live (2026-07-29, founder session transcript): "I am living
  // in <city> man would you change my location to it" never matched this at
  // all, for TWO separate reasons — (1) "living in" / "staying in" / "based
  // in" / "located in" / the explicit "change my location to X" phrasing were
  // never in the lead-in alternation (only "i live in" — present SIMPLE
  // tense — was), and (2) the old pattern was anchored to require the city
  // name be the very LAST thing in the message (`(?:\s+now)?[.!?]?$`), so
  // ANY trailing words after the city (extremely common in real run-on
  // speech — "...<city> man would you change my location to it") broke the
  // match outright, no matter how the lead-in phrase looked. With zero match,
  // NO real location update ever happened — reason.js's fastUnderstand()
  // separately (and correctly, given nothing here caught it) classified the
  // message as mode:respond, so the chat brain narrated "<city> it is,
  // then. I'll update your location..." as pure conversation with nothing
  // backing it — the exact same false-completion-claim failure documented in
  // core/prompt.js's new DEVICE ACTIONS rule, just for a location update
  // instead of a media action. The very next "weather in <city>" ask
  // correctly said "I don't have the current weather for that city" — that
  // reply was honest; USER_LOC/weather were never stale-CACHED, they were
  // simply never updated in the first place. Fixed here at the true root:
  // widened lead-ins, and the city capture is now bounded to 1-3 words (real
  // city names are almost never longer) with a small stoplist of common
  // trailing filler/connector words, instead of demanding end-of-message.
  // Pulled out into core/config.js's detectLocationMove() so this regex has
  // a real, independent regression test (scripts/world-guard-test.mjs) —
  // this exact live failure had zero test coverage before.
  const locMoveCity = detectLocationMove(message);
  if (locMoveCity) {
    try {
      // Country context matters: "Tenali" exists in Belarus AND Andhra Pradesh.
      // Prefer the country we already believe THIS user is in (profile/current).
      const hint = userLoc.loc?.countryCode || '';
      const geo = await geocodeCity(locMoveCity, hint ? { countryCode: hint } : {});
      if (geo?.lat != null) {
        const updated = await setUserLocFor(req.ctx, geo, 'chat'); // user-stated — top-tier trust, survives restarts
        userLoc = { ...userLoc, city: updated.city || userLoc.city, loc: updated };
        await getLiveData(true, userLoc.loc, userLoc.city); // force-refresh weather/news for the new city right away
      }
    } catch { /* geocode miss never blocks chat */ }
  }

  // "Good morning" → the FULL spoken briefing — built section-by-section in the
  // USER'S OWN order (briefing-prefs), skipping sections they've switched off.
  if (/^(good\s*morning|gm|morning)(\s+(bro|sammy|ra|mama))?\s*[!.]*$/i.test(message)) {
    try {
      const live = await getLiveData(false, userLoc.loc, userLoc.city);
      const sched = await getUserStore(storageKey, `schedule-${new Date().toLocaleDateString('en-CA')}`);
      const goals = ((await getActiveGoals?.(storageKey)) || []).slice(0, 1);
      let focus = null; try { focus = await ensureFocus?.(storageKey); } catch { /* optional */ }
      const prefs = await briefingPrefs(storageKey);

      // Every section renders from REAL data or not at all.
      const sections = {
        weather: () => live.weather ? `${userLoc.city || 'Your city'} is ${live.weather.temp}°C, ${live.weather.desc}.` : null,
        clothes: () => { const c = clothesRec(live.weather); return c ? `Wear-wise: ${c}.` : null; },
        schedule: () => {
          if (Array.isArray(sched) && sched.length) {
            const pending = sched.filter(t => t.status !== 'done');
            return pending.length ? `Today you've got: ${pending.map(t => `${t.title}${t.mins < 9999 ? ` at ${t.time}` : ''}`).join(', ')}.` : null;
          }
          return `Schedule's empty — tell me what's on and I'll set it up.`;
        },
        focus: () => focus?.text ? `One thing that matters: ${focus.text}.` : (goals[0]?.text ? `One thing that matters: ${goals[0].text}.` : null),
        news: () => live.news?.[0]?.title ? `Headline: ${live.news[0].title}.` : null,
        sports: () => {
          const c = Array.isArray(live.cricket) && live.cricket[0];
          if (c) return `Cricket: ${c.match} — ${c.note || c.status}.`;
          return live.football?.line ? `Football: ${live.football.line}.` : null;
        },
        crypto: () => {
          const btc = (live.crypto || []).find(c => c.id === 'bitcoin');
          return btc ? `Bitcoin's at $${Math.round(btc.usd).toLocaleString()}${btc.change24h != null ? ` (${btc.change24h > 0 ? '+' : ''}${btc.change24h}% today)` : ''}.` : null;
        },
        quote: () => `"${getDailyQuote()}"`,
      };
      const parts = [`Morning ${userLoc.name}! ☀️`];
      for (const id of prefs.order) {
        if (!sections[id] || !prefs.on(id)) continue;
        const line = sections[id]();
        if (line) parts.push(line);
      }
      parts.push(`Let's make it count. 🔥`);
      const briefingReply = parts.join(' ');
      await logTurn(storageKey, message,briefingReply, null, false);
      return res.json({ type: 'briefing', ok: true, reply: briefingReply, message: briefingReply, source: 'briefing' });
    } catch { /* live data hiccup → normal brain flow below */ }
  }

  // 1) HANDS — device actions run before the brain (mirrors the terminal loop).
  // Fast regex first; if that catches nothing but the message SMELLS like a
  // command, the intent engine (LLM function calling) understands ANY phrasing —
  // "open yt play naatu naatu", "keep alaram for 1:05pm", typos, Teluglish, and
  // MULTIPLE commands in one message. No more trigger-only parsing.
  //
  // ── ONE LOOP, HOSTED AND LOCAL ALIKE (2026-08-22) ────────────────────────
  //
  // WHAT WAS HERE. `if (HOSTED_MODE) { /* fall through to brain */ } else` —
  // a blanket bypass that skipped the ENTIRE block below (~1,660 lines) for
  // every hosted request: the understand-first orchestrator, mission
  // construction, both vision paths, cross-turn confirmation state, the
  // recovery executor, and the only execution path that verifies its result.
  // A hosted user got a chat brain with no hands and no loop. It was written
  // as an honesty gate (better to refuse than fake a PowerShell spawn that
  // cannot work) and that reasoning was right at the time — but it predates
  // device dispatch, and it solved a precise problem with a total bypass.
  //
  // WHY IT CAN GO NOW. The two things that genuinely cannot work on a server
  // are handled precisely instead of wholesale:
  //
  //   1. DEVICE ACTIONS — callAction() is the single choke point every action
  //      execution in this file passes through, and its policy decision point
  //      (core/policyEngine.js) returns DISPATCH for any capability not
  //      reachable on this platform, routing it to the user's OWN linked PC.
  //      Unrecognised capabilities fail closed (DENY), so a new action cannot
  //      silently execute on the server.
  //
  //   2. SCREEN PERCEPTION — every entry point that reads or drives the local
  //      screen now goes through localPerceptionBlocked() (see the gated
  //      wrappers above), which refuses honestly on a hosted deployment rather
  //      than showing one user the server's desktop.
  //
  // Everything else in this block is per-user state (pending tasks, alarms,
  // memory, conversation) already keyed by storageKey, or reaches the machine
  // through callAction. Verified before removing this gate: no direct ps() /
  // psSafe() / spawn() / execFileSync() call exists anywhere inside it.
  //
  // The result is the property the whole architecture is for: hosted and local
  // users run the SAME canonical loop, and the difference is only WHERE a
  // capability executes — not whether Sammy is an agent at all.
  try {
    // ── Cross-turn action state (agent/conversationState.js) — ONE general
    // mechanism for confirm / cancel / amend of an action awaiting a yes,
    // instead of every action needing its own multi-turn handling. Covers the
    // "send hi to Mom" → "actually tell her..." → "on WhatsApp" → "do it" chain
    // — AND supports multiple independent pending tasks at once (e.g. a
    // WhatsApp send and a "lock my screen" both awaiting confirmation): "do it"
    // resolves unambiguously when exactly one is pending, and asks which when
    // more than one is, rather than guessing or silently mixing them.
    const allPendingList = getPendingTasks(storageKey);

    // ── SLOT FILLING (agent/slotFillingEngine.js, wired 2026-08-22) ────────
    // Checked FIRST among pending states, because a slot-fill in progress is
    // the most specific claim on this turn: the previous turn asked a direct
    // question and this message is most likely its answer.
    //
    // THE GAP THIS CLOSES. detectActions()'s matchers either match a COMPLETE
    // command in one message or match nothing at all. A naturally fragmented
    // command — "New person. Save contact." / "Mom" / "nine eight seven…",
    // each sentence its own turn, which is how people actually talk — failed
    // on every single fragment with zero acknowledgement. The engine was built
    // for exactly this and was wired to nothing.
    //
    // It is a thin layer over the EXISTING pendingTask/slots primitive, not a
    // second memory system: a slot-fill is just another pending task with the
    // same TTL, so it is explicitly temporary state and a half-finished
    // command is never promoted to durable memory merely because a name was
    // mentioned.
    const slotProgress = continueSlotFill(storageKey, message);
    if (slotProgress && !slotProgress.abandoned) {
      if (!slotProgress.done) {
        // Still missing something — ask for the next slot and stop here.
        await logTurn(storageKey, message, slotProgress.question, detectMood(message), false);
        return res.json({ type: 'clarify', ok: true, message: slotProgress.question, reply: slotProgress.question, source: 'slot-fill' });
      }
      // Every slot is filled — run the action for real, through the SAME
      // runSteps path (policy, verification, audit, VUOR) as any other
      // command. Never a second, weaker execution path for a completed
      // slot-fill.
      const filledAction = getActionById(slotProgress.actionId);
      if (filledAction) {
        const out = await runSteps([{ action: filledAction, params: slotProgress.params }], confirm, storageKey);
        await logTurn(storageKey, message, out.message, detectMood(message), false);
        return res.json({ ...out, source: 'slot-fill' });
      }
    }
    // A compound-task file-search ambiguity ("which file did you mean?") is a
    // DIFFERENT shape of pending state than a normal confirm/cancel action —
    // it carries the whole in-progress Task, not a flat step list, so it's
    // checked separately, before the generic confirm/cancel handling below
    // (which would otherwise try to runSteps() on the wrong shape entirely).
    const disambigTask = allPendingList.find(t => t.actionId === 'compound_task_disambiguation');
    if (disambigTask) {
      if (isCancelPhrase(message)) {
        clearPendingTask(storageKey, disambigTask.id);
        cancelActiveMission(storageKey, 'user_cancelled'); // propagate STOP to any in-flight mission (§13)
        const msg = 'Okay, cancelled — nothing opened or read.';
        await logTurn(storageKey, message, msg, detectMood(message), false);
        return res.json({ type: 'action', ok: true, message: msg, source: 'hands' });
      }
      const chosen = resolveTaskSelection(disambigTask.slots.compoundTask, message);
      if (chosen) {
        const out = await resumeTaskWithSelection(disambigTask.slots.compoundTask, chosen, storageKey, true);
        clearPendingTask(storageKey, disambigTask.id);
        await logTurn(storageKey, message, out.message, detectMood(message), false);
        return res.json({ type: out.pending ? 'confirm' : 'action', ok: out.ok, message: out.message, source: 'hands' });
      }
      // Didn't parse as a selection or cancel — fall through; the message
      // might be an unrelated new request, which is fine to answer normally.
    }
    // Standalone "find X" ambiguity (not part of a compound task) — resolve
    // the SAME way, then either carry out the original intent (if the first
    // message already said "open"/"summarize") or just confirm which file was
    // picked and remember it as the current "file" entity for a later bare
    // "summarize it"/"open it".
    const fileDisambigTask = allPendingList.find(t => t.actionId === 'file_disambiguation');
    if (fileDisambigTask) {
      if (isCancelPhrase(message)) {
        clearPendingTask(storageKey, fileDisambigTask.id);
        const msg = 'Okay, never mind.';
        await logTurn(storageKey, message, msg, detectMood(message), false);
        return res.json({ type: 'action', ok: true, message: msg, source: 'hands' });
      }
      const chosen = matchCandidateSelection(fileDisambigTask.slots.candidates, message);
      if (chosen) {
        pushEntity(storageKey, 'file', chosen.name, { path: chosen.path });
        clearPendingTask(storageKey, fileDisambigTask.id);
        const orig = fileDisambigTask.slots.originalMessage || '';
        let followMsg = `Got it — ${chosen.name}.`;
        let followAction = null, followParams = null;
        if (/\b(summarize|summary|tell me what|read)\b/i.test(orig)) {
          followAction = getActionById('read_file_summary');
          followParams = { path: chosen.path, name: chosen.name };
        } else if (/\bopen\b/i.test(orig)) {
          followAction = getActionById('open_file');
          followParams = { path: chosen.path, name: chosen.name };
        }
        if (followAction) {
          // Defense in depth (2026-07-28): read_file_summary/open_file are
          // always isSafe() today (tier:'read' / LOCAL_REVERSIBLE default),
          // so this has never actually gated anything in practice — but
          // every other direct callAction() site in this file (e.g. the
          // "same thing" WhatsApp fallback below) checks isSafe() first.
          // Mirror it here so a future unsafe action id can't silently
          // bypass confirmation through this resume path.
          if (!isSafe(followAction)) {
            const summary = `This needs a yes: ${describeAction(followAction, followParams)}`;
            upsertPendingTask(storageKey, { actionId: followAction.id, steps: [{ action: followAction, params: followParams }], summary, slots: {} });
            await logTurn(storageKey, message, summary, detectMood(message), false);
            return res.json({ type: 'confirm', ok: false, message: summary, source: 'hands' });
          }
          const r = await callAction(followAction, followParams, storageKey);
          followMsg = r.message;
        }
        await logTurn(storageKey, message, followMsg, detectMood(message), false);
        return res.json({ type: 'action', ok: true, message: followMsg, source: 'hands' });
      }
      // Didn't resolve to a specific file — if this doesn't look like a
      // brand-new independent command either, re-ask instead of silently
      // falling through to a generic, unrelated chat reply.
      if (!detectActions(message).length && message.trim().split(/\s+/).length <= 8) {
        await logTurn(storageKey, message, fileDisambigTask.summary, detectMood(message), false);
        return res.json({ type: 'confirm', ok: false, message: fileDisambigTask.summary, source: 'hands' });
      }
    }
    const pendingList = allPendingList.filter(t => t.actionId !== 'compound_task_disambiguation' && t.actionId !== 'file_disambiguation');
    const pending = pendingList.length === 1 ? pendingList[0] : null; // unambiguous case, back-compat shape
    // Live bug (2026-07-20): a pending whatsapp_confirm_send with a bare
    // "SEND" (no "it") didn't match isConfirmationPhrase, fell through to the
    // general reasoning layer, which reconstructed "send hi to mom" from
    // context and re-ran whatsapp_send FROM SCRATCH — redrafting the exact
    // same message instead of pressing the real pending send button. In this
    // one specific, unambiguous context (a real send button is the ONLY
    // thing pending), "send" alone always means "press it" — guarded against
    // "send X TO Y" phrasing, which is a genuinely new command, not a confirm.
    //
    // CRITICAL FIX (2026-07-31, docs/sammy-build/60 — see docs/sammy-build/59
    // for the real incident): this heuristic had ZERO negation awareness. A
    // real, live turn — "no dont send it, ill do it myself", an unambiguous
    // DECLINE — contains the bare word "send" and no "to", so it matched
    // `looksLikeSendConfirm` and was misread as a confirmation. A REAL
    // WhatsApp message was actually sent to the founder's real "mom" contact
    // as a direct result. Root cause: a bare-substring match with no concept
    // of negation at all — "don't send", "no send", "not send", "won't
    // send", "never send", "stop"/"cancel"/"wait" anywhere in the same
    // message must NEVER count as "send" meaning "press it," no matter where
    // the negation word sits relative to "send" (before it, after it,
    // several words away — this is intentionally unanchored/whole-message,
    // not just "does the message start with no"). "no problem, send it" is
    // the one deliberate exception (an idiom, not a negation — matches the
    // SAME "no problem" carve-out isConfirmationPhrase's own qualifier check
    // already makes in agent/conversationState.js), so that genuine
    // confirmation phrasing doesn't regress.
    const NEGATION_RE = /\b(?:don'?t|do\s+not|doesn'?t|didn'?t|won'?t|wouldn'?t|can'?t|cannot|shouldn'?t|no|not|never|nope|nah|stop|cancel|wait|hold\s*(?:on|off|up))\b/i;
    const sendConfirmNegationCheck = message.replace(/\bno\s+problem\b/gi, '');
    const looksLikeSendConfirm = pending?.actionId === 'whatsapp_confirm_send'
      && /\bsend\b/i.test(message) && !/\bto\b/i.test(message)
      && !NEGATION_RE.test(sendConfirmNegationCheck);
    if (pendingList.length && (isConfirmationPhrase(message) || looksLikeSendConfirm)) {
      if (pendingList.length > 1) {
        const list = pendingList.map((t, i) => `${i + 1}) ${t.summary.replace(/^This needs a yes:\s*/, '')}`).join('  ');
        const msg = `I've got ${pendingList.length} things waiting on you — which one? ${list}`;
        await logTurn(storageKey, message, msg, detectMood(message), false);
        return res.json({ type: 'confirm', ok: false, message: msg, source: 'hands' });
      }
      // Standing permission (founder-requested, 2026-07-20): "don't ask me
      // again" / "stop asking" bundled into the SAME confirmation message
      // ("send hi to mom and don't ask me, send it") previously did nothing —
      // the grant/hasGrant machinery already existed (runSteps already
      // checks hasGrant before gating on confirm, see above), it just had no
      // way to actually get set from a chat phrase. Grants by actionId, so
      // this covers future sends of the SAME kind (e.g. every
      // whatsapp_confirm_send), not just this one recipient — that's the
      // real thing "don't ask me again" means.
      const wantsStandingPermission = /\b(?:don'?t\s+ask\s+me(?:\s+again)?|stop\s+asking(?:\s+me)?|no\s+need\s+to\s+ask|always\s+(?:say\s+)?yes)\b/i.test(message);
      let grantNote = '';
      if (wantsStandingPermission && pending?.actionId) {
        try {
          await grantPermission(storageKey, pending.actionId, 'always');
          grantNote = " — and I won't ask again for this kind of action.";
        } catch { /* best-effort — the action itself still runs even if the grant write fails */ }
      }
      // A confirmed GENERIC vision goal (docs/sammy-build/43) has no
      // ACTIONS-table entry and no resolved {action,params} steps to hand to
      // runSteps() — it's a free-text goal that was refused earlier by
      // classifyGoalRisk()/runVisionGoal()'s own gate. Resume it directly,
      // with opts.confirmed:true, the ONLY way that flag is ever set from
      // live request-handling code, and only reachable via this exact path:
      // a real pending task existed AND the user's message just matched a
      // real confirmation phrase above — mirroring exactly how
      // whatsapp_confirm_send only ever fires after its own pending-task "yes".
      let out;
      if (pending.actionId === 'vision_confirm_goal') {
        const vr = await runVisionGoalRaw(pending.slots?.visionGoal || '', { confirmed: true, storageKey }).catch((e) => ({ ok: false, message: `Vision control hit an error (${String(e.message).slice(0, 60)}).` }));
        out = { type: 'action', ok: vr.ok, message: vr.message };
      } else {
        out = await runSteps(pending.steps, true, storageKey);
      }
      clearPendingTask(storageKey, pending.id);
      const finalMsg = out.message + grantNote;
      await logTurn(storageKey, message, finalMsg, detectMood(message), false);
      return res.json({ ...out, message: finalMsg, source: 'hands' });
    }
    if (pendingList.length && isCancelPhrase(message)) {
      if (pendingList.length > 1 && !/\b(all|everything|both)\b/i.test(message)) {
        const list = pendingList.map((t, i) => `${i + 1}) ${t.summary.replace(/^This needs a yes:\s*/, '')}`).join('  ');
        const msg = `Cancel which one — or say "cancel all"? ${list}`;
        await logTurn(storageKey, message, msg, detectMood(message), false);
        return res.json({ type: 'confirm', ok: false, message: msg, source: 'hands' });
      }
      clearAllPendingTasks(storageKey);
      cancelActiveMission(storageKey, 'user_cancelled'); // propagate STOP to any in-flight mission (§13)
      const msg = pendingList.length > 1 ? 'Okay, cancelled all of them — nothing sent.' : 'Okay, cancelled — nothing sent.';
      await logTurn(storageKey, message, msg, detectMood(message), false);
      return res.json({ type: 'action', ok: true, message: msg, source: 'hands' });
    }

    // Confirming a FREE-TEXT offer the BRAIN itself made last turn ("I'll
    // need to open WhatsApp for you. Want me to do that?" / "Want me to open
    // a search for it?") — distinct from the structured pendingTask confirms
    // above, because a conversational offer like this was never registered
    // as a real pendingTask at all. CRITICAL bug found live (2026-07-22,
    // reproduced twice in the same real transcript): a bare "yes"/"ys" here
    // used to fall straight through to the general chat brain, which has the
    // conversation history in its context but zero execution access — it
    // pattern-matched its OWN prior offer text and replied "Opened WhatsApp
    // for you" / "Opened a web search... 📊" with NOTHING actually opened,
    // confirmed seconds later both times by the user saying "NO NOT OPENED".
    // The chat brain must never be the one deciding "yes" means "done" — only
    // a real runAction() call earns that claim (its own documented "ONE
    // HONESTY RULE" in core/prompt.js). This deterministically recovers the
    // two offer shapes that actually broke: "I'll open <app>" and "want me
    // to search/look that up" — anything else falls through unchanged.
    if (!pendingList.length && isConfirmationPhrase(message)) {
      const lastAssistantMsg = [...history].reverse().find((h) => h.role === 'assistant')?.content || '';
      const openOfferMatch = lastAssistantMsg.match(/\bopen(?:ing)?\s+(?:a\s+|the\s+)?([a-z][a-z0-9 ]{1,24}?)(?:\s+for you\b|\s+for that\b|[.,!?]|$)/i);
      const isSearchOffer = !!openOfferMatch && /^(?:a\s+)?search/i.test(openOfferMatch[1].trim());
      const wantsSearch = isSearchOffer || /\bsearch (?:it|that|for it)\b|\blook (?:it|that) up\b/i.test(lastAssistantMsg);
      // FORGED-CONFIRMATION REMOVAL (2026-08-25, forensic finding B4):
      // this branch used to pass { confirmed: true } into callAction — a
      // confirmation DERIVED FROM REGEXING THE ASSISTANT'S OWN PRIOR PROSE,
      // not from any prompt this server ever issued. That made the LLM's last
      // message a standing confirmation channel: whatever an assistant message
      // happened to mention (including quoted page/chat content shaped like an
      // offer) became executable pre-confirmed by the next bare "yes", for
      // every caller, forever. Product rule §12 is absolute: a previous
      // assistant message NEVER becomes confirmation.
      //
      // The flag is simply gone. Both rescued shapes are SAFE-tier today
      // (policy auto-runs INFORMATIONAL/LOCAL_REVERSIBLE effects without a
      // confirmation), so the user-visible behavior is unchanged — but if
      // either is ever reclassified upward, this path correctly starts asking
      // instead of silently keeping its old bypass. Two further gates tighten
      // provenance: exactly ONE step (no compound surprise from prose), and
      // mayServe() so an informational capability can never be selected to
      // fulfill an "open ..." offer.
      if (openOfferMatch && !isSearchOffer) {
        const dets = detectActions(`open ${openOfferMatch[1].trim()}`);
        if (dets.length === 1) {
          const det = dets[0];
          const serve = mayServe(det.action, `open ${openOfferMatch[1].trim()}`);
          if (serve.ok) {
            const r = await callAction(det.action, det.params, storageKey, {});
            await logTurn(storageKey, message, r.message, detectMood(message), false);
            return res.json({ type: 'action', ok: r.ok, message: r.message, source: 'hands' });
          }
        }
      } else if (wantsSearch) {
        // The query is whatever was actually being discussed, not the bare
        // "yes" itself — walk back to the last real (non-confirm/cancel)
        // user turns and use those as the search query, same as a person
        // would reconstruct "it" from context.
        const recentUserMsgs = [];
        for (const h of [...history].reverse()) {
          if (h.role !== 'user') continue;
          if (isConfirmationPhrase(h.content) || isCancelPhrase(h.content)) continue;
          recentUserMsgs.unshift(h.content);
          if (recentUserMsgs.length >= 2) break;
        }
        const query = recentUserMsgs.join('. ').replace(/[?.!]+$/, '').slice(0, 200).trim();
        if (query) {
          const r = await callAction(getActionById('web_search'), { query }, storageKey, {});
          await logTurn(storageKey, message, r.message, detectMood(message), false);
          return res.json({ type: 'action', ok: r.ok, message: r.message, source: 'hands' });
        }
      }
      // Neither offer shape recognized in the assistant's last message — don't
      // guess; fall through exactly as before.
    }

    // Evolving-task AMENDMENT — a short correction to the ONE pending action
    // ("actually after 9", "make it 10 instead") must update that SAME task in
    // place, not get independently mis-classified as a brand-new unrelated
    // command. Found live: with a WhatsApp send pending, "actually after 9"
    // has no alarm/reminder word in it at all, but the LLM intent extractor —
    // which has no notion of "there's a pending task" — guessed set_alarm
    // anyway (a plausible-sounding but wrong generic reading of "after 9"),
    // creating a completely unrelated alarm instead of updating the pending
    // message. Only tried for short, verb-free-looking corrections so a
    // genuinely new independent command isn't swallowed by this.
    const AMENDMENT_RE = /^(actually|wait|no wait|make it|change it to|instead)\b/i;
    const looksLikeIndependentCommand = /\b(alarm|remind|reminder|volume|open|play|lock|sleep|screenshot|whatsapp|message|search|find|schedule)\b/i.test(message);
    // Meta-commentary ABOUT the pending task ("help me with the draft",
    // "let's work on it") is not new content to APPEND to the message — the
    // user wants to see/discuss it, not have that sentence become part of
    // what gets sent. Reaffirm instead of merging it in as text.
    // Guarded the same way AMENDMENT_RE below is: a "show me" (etc.) opener
    // is only meta-commentary about the pending task if it ISN'T ALSO a real,
    // more specific command. Found live: "show me crypto news again" (the
    // unexclude_news_topic action, agent/actionEngine.js) starts with "show
    // me" and was being swallowed here before detectActions() ever ran,
    // always reaffirming/denying a pending task instead of un-hiding the
    // topic — same swallow-pattern bug as switch_window's over-broad match
    // earlier this session, just one level up in the pipeline.
    const isMetaAboutPending = /^(help me with|let'?s (?:work on|look at|see)|can (?:you|we) (?:check|look at|see)|show me)\b/i.test(message.trim())
      && !detectActions(message).length;
    if (isMetaAboutPending) {
      // Go straight to reaffirming the pending task (or admitting there
      // isn't one) — skip the action/LLM engines entirely. Found live: even
      // with no real command in the message, the LLM intent extractor
      // sometimes hallucinates one of its OWN few-shot examples ("open
      // youtube, play X, open instagram, set volume") instead of recognizing
      // this as meta-commentary. This happens with OR without a pending task
      // — "help me with the draft" when nothing is actually pending must get
      // an honest "there's nothing pending" instead of the LLM inventing an
      // unrelated action to fill the gap.
      const msg = pending?.actionId
        ? `Still waiting on your go-ahead: ${(pending.summary || '').replace(/^This needs a yes:\s*/, '')} — say "do it" to send, or "cancel".`
        : "There's nothing pending right now — what do you want me to help with?";
      await logTurn(storageKey, message, msg, detectMood(message), false);
      return res.json({ type: pending?.actionId ? 'confirm' : 'chat', ok: true, message: msg, reply: msg, source: pending?.actionId ? 'hands' : 'brain' });
    }
    // Found live (dangerous near-miss): the old fallback treated ANY short
    // message (<=5 words) with no recognized command keyword as an amendment
    // to whatever was pending — so typing "SCORECARD" while a WhatsApp draft
    // to mom was pending literally appended the word "SCORECARD" onto the
    // message about to be sent to her. An amendment must say SOMETHING that
    // signals "I'm correcting the last thing" (actually/wait/make it/a bare
    // time pattern like "after 9"/"at 10") — a short unrelated word is NOT
    // that, and must fall through to being answered as its own new thing.
    const looksLikeTimeCorrection = /^(?:after|at|by)\s+\d{1,2}(?::\d{2})?\s*(am|pm)?\.?$/i.test(message.trim());
    // whatsapp_confirm_send is excluded from this merge (2026-07-11): its
    // pending params no longer drive what gets typed — the text is already
    // sitting in WhatsApp's real compose box, and this action just presses
    // Enter. Patching the pending params here would make the confirmation
    // summary claim different text than what actually gets sent — a Rule
    // Zero violation. Falls through to the reaffirm-only path below instead.
    if (pending?.actionId && pending.actionId !== 'whatsapp_confirm_send' && pending.steps?.[0]
        && !looksLikeIndependentCommand && !isMetaAboutPending
        && (AMENDMENT_RE.test(message.trim()) || looksLikeTimeCorrection)
        && !detectActions(message).length) {
      // Deterministic merge, not another LLM guess: we already KNOW which
      // action and params are pending, so a short correction phrase is
      // appended directly onto whichever text-bearing param that action has
      // (e.g. whatsapp_send's `text`). This is more reliable than asking the
      // model to re-derive a full new intent from scratch, which — with no
      // notion of "there's a pending task" to anchor on — can drift onto an
      // unrelated reading of the same words (see comment above: "after 9"
      // alone reads just as plausibly as an alarm request).
      const origStep = pending.steps[0];
      const textKey = ['text', 'message', 'query', 'label'].find(k => typeof origStep.params?.[k] === 'string');
      if (textKey) {
        const cleaned = message.trim().replace(/^(actually|wait|no wait|make it|change it to|instead)[,:]?\s*/i, '').trim();
        const amendedParams = { ...origStep.params, [textKey]: `${origStep.params[textKey]} — ${cleaned}` };
        const amendedStep = { action: origStep.action, params: amendedParams };
        const newSummary = `This needs a yes: ${describeAction(amendedStep.action, amendedStep.params)}`;
        upsertPendingTask(storageKey, {
          actionId: pending.actionId, steps: [amendedStep], summary: newSummary,
          slots: pending.slots,
        });
        await logTurn(storageKey, message, newSummary, detectMood(message), false);
        return res.json({ type: 'confirm', ok: false, message: newSummary, source: 'hands' });
      }
    }

    // General reference resolution: a bare pronoun ("her"/"him"/"them")
    // resolves against the most recently mentioned person before detection
    // runs, so "actually tell her I'll call tonight" resolves against "Mom"
    // from an earlier turn instead of failing or guessing wrong.
    const resolvedMessage = substitutePronoun(storageKey, message);

    // "Send X the same thing" / "tell X the same message" — reuses the text
    // from the most recently sent/drafted WhatsApp message with a NEW
    // recipient. Found live: this fell through to a generic teach-stub with
    // no understanding that "the same thing" refers to prior message content.
    const sameThingMatch = message.trim().match(/^(?:send|tell|message|whatsapp)\s+(.+?)\s+the\s+same\s+(?:thing|message|text)\b.*$/i);
    if (sameThingMatch) {
      const lastText = getLastEntity(storageKey, 'message_text');
      if (lastText?.value) {
        const recipient = sameThingMatch[1].trim();
        const action = getActionById('whatsapp_send');
        const params = { to: recipient, text: lastText.value };
        if (!isSafe(action)) {
          // Defensive fallback only — whatsapp_send isn't in NEEDS_CONFIRM as
          // of the 2026-07-11 rebuild (it only drafts, never sends), so this
          // branch shouldn't fire in practice, but stays honest if that ever
          // changes back.
          const summary = `This needs a yes: ${describeAction(action, params)}`;
          upsertPendingTask(storageKey, { actionId: 'whatsapp_send', steps: [{ action, params }], summary, slots: { rawText: message } });
          pushEntity(storageKey, 'person', recipient);
          await logTurn(storageKey, message, summary, detectMood(message), false);
          return res.json({ type: 'confirm', ok: false, message: summary, source: 'hands' });
        }
        // Safe (drafting only) — actually run it. runSteps' own needsSendConfirm
        // hook registers the follow-up "press send" pending task, same as the
        // normal detectActions path below.
        pushEntity(storageKey, 'person', recipient);
        const out = await runSteps([{ action, params }], true, storageKey);
        await logTurn(storageKey, message, out.message, detectMood(message), false);
        return res.json(runResponse(out, { source: 'hands' }));
      }
    }

    // A bare "summarize it" / "open it" / "read it" — with no fresh search in
    // the same message — resolves against the most recently found "file"
    // entity (same mechanism as person/location references). Handles the
    // natural two-turn pattern: "find the AI notes" ... (later) "summarize it".
    const bareFileRefMatch = message.trim().match(/^(?:can you |please )?(summarize|summary of|tell me what'?s in|read|open|show me)\s+(it|that|the file|this)\b.*$/i);
    if (bareFileRefMatch) {
      const fileEntity = getLastEntity(storageKey, 'file');
      if (fileEntity?.path) {
        const verb = bareFileRefMatch[1].toLowerCase();
        const wantsOpen = /^open|show me/.test(verb);
        const action = getActionById(wantsOpen ? 'open_file' : 'read_file_summary');
        const params = { path: fileEntity.path, name: fileEntity.value };
        // Defense in depth (2026-07-28): same rationale as the file_disambiguation
        // resume above — open_file/read_file_summary are always isSafe() today,
        // but gate explicitly so a future unsafe action id can't silently bypass
        // confirmation through this bare-reference shortcut.
        if (!isSafe(action)) {
          const summary = `This needs a yes: ${describeAction(action, params)}`;
          upsertPendingTask(storageKey, { actionId: action.id, steps: [{ action, params }], summary, slots: {} });
          await logTurn(storageKey, message, summary, detectMood(message), false);
          return res.json({ type: 'confirm', ok: false, message: summary, source: 'hands' });
        }
        const r = await callAction(action, params, storageKey);
        await logTurn(storageKey, message, r.message, detectMood(message), false);
        return res.json({ type: 'action', ok: r.ok, message: r.message, source: 'hands' });
      }
    }

    // Deterministic WhatsApp-send fast path (2026-07-20 — found live, TWICE:
    // "send hi to mom" reaching the LLM understand-first orchestrator below
    // is a PROBABILISTIC judgment call, not a guarantee. A documentation fix
    // to that prompt improved the odds of it correctly emitting a plain
    // whatsapp_send step, but the SAME exact phrasing was still seen live
    // emitting a "vision: send hi to mom" step instead — vision has no
    // notion of contacts or drafts, so it wandered the UI and reported an
    // honest but useless "couldn't confirm it finished". WhatsApp sending is
    // common and important enough to not depend on LLM routing luck. If
    // detectActions() ALREADY resolves this message cleanly and
    // unambiguously to whatsapp_send, run it directly here — the LLM
    // orchestrator never even sees this message, so there is no routing
    // judgment call left to get wrong.
    // ── CAPABILITY REFERENCE ──────────────────────────────────────────────
    // "My usual browser" is not the name of an application, and neither is
    // "whatever I normally use for PDF". Both name a CAPABILITY and a
    // PREFERENCE. The action table has no category for that, so measured on
    // the live machine it read each one as a literal entity and went looking:
    //
    //   "open my usual browser"      -> open_app("usual browser")
    //   "open my college browser"    -> open_app("college browser")
    //   "open my usual pdf reader"   -> open_app("usual pdf reader")
    //   "open my music app"          -> open_folder("music")   ← a FOLDER
    //   "open whatever I normally
    //    use for PDF"                -> nothing matched at all
    //
    // Five of seven confidently wrong, from one missing category. Resolved
    // here, ahead of every interpreting layer, into the application the
    // preference chain actually chooses — so "my COLLEGE browser" and "my
    // usual browser" differ only in which scope is consulted, and a file type
    // nobody anticipated resolves through the same artifact chain as
    // double-clicking it.
    //
    // Rewrites rather than executes, for the same reason reference resolution
    // does: one execution path, and the verb, risk class, confirmation and
    // verification all already work on complete requests.
    if (looksLikeCapabilityReference(message)) {
      const capRef = resolveCapabilityReference(message);
      if (capRef.ok) {
        try {
          const chosen = await chooseProvider(capRef.capability, storageKey, { context: capRef.context });
          if (chosen?.provider) {
            const concrete = rewriteWithProvider(message, chosen.provider);
            if (concrete && concrete !== message) {
              console.log(`  capability-ref: "${message}" -> ${capRef.capability}`
                + `${capRef.context ? ` @${capRef.context}` : ''} -> ${chosen.provider.id} (${chosen.source})`);
              message = concrete;
            }
          } else {
            // Nothing on this machine can do it, or nothing could be found out.
            // Both are honest answers and neither is "go looking for an
            // application named after the question".
            const msg = chosen?.unknown
              ? `I couldn't find out what on this machine handles that — want me to try again?`
              : `Nothing on this machine seems set up to handle that yet. Tell me which app to use and I'll remember it.`;
            await logTurn(storageKey, message, msg, detectMood(message), false);
            return res.json({ type: 'respond', ok: false, message: msg, source: 'capability-reference', reason: chosen?.unknown ? 'discovery_unknown' : 'no_provider' });
          }
        } catch { /* resolution unavailable — fall through to the ordinary path */ }
      }
    }

    // ── REFERENCE RESOLUTION ──────────────────────────────────────────────
    // Runs BEFORE the primitive check and before the action table, because a
    // reference is not a request yet — it is a request with a hole in it, and
    // every layer below this one is built to interpret complete requests.
    //
    // THE DEFECT THIS REPLACES. "Open the second one" reached the action table,
    // matched open_app, found no application called "second one", and ran a web
    // search for those words. "The one below it" span a vision loop until it
    // stalled. "Play that" lost the thread. Four different-looking bugs, one
    // cause: Sammy had no representation of AN ORDERED SET IT HAD JUST SHOWN,
    // so an ordinal had nothing to index into and the planner substituted the
    // most plausible thing it could find.
    //
    // WHY RECORDED STATE COMES FIRST. The primitive path below can resolve
    // "the second one" too — but only against a LIVE addressable DOM or
    // accessibility tree, which means only when the user happens to be running
    // a browser started with a debugging port. Ordinary browsers are not. What
    // Sammy itself produced and recorded is both more reliable and always
    // available, so it is consulted first; live observation remains the
    // fallback for things Sammy did not present but can see; vision is last.
    // That is the same evidence ladder used everywhere else in this codebase,
    // applied to references.
    //
    // WHY IT REWRITES RATHER THAN EXECUTES. Resolving "the second one" to a URL
    // and handing the ordinary pipeline "open <url>" keeps ONE execution path.
    // A reference-specific executor would be a fifth way to run an action, and
    // this session has already spent a commit removing the fourth.
    if (looksLikeReference(message)) {
      const ref = resolveReference(storageKey, message);
      if (ref.ok) {
        const concrete = rewriteWithReferent(message, ref.item);
        if (concrete && concrete !== message) {
          recordSelection(storageKey, { frameId: ref.frame.id, index: ref.index });
          console.log(`  reference: "${message}" -> ${ref.how} #${ref.index + 1} of ${ref.frame.items.length} -> ${concrete}`);
          message = concrete;              // the rest of the turn sees a complete request
        }
      } else if (ref.reason !== 'nothing_presented' && ref.reason !== 'not_a_reference') {
        // Resolvable in principle, not resolvable in fact: out of range, no
        // anchor for "below", or genuinely ambiguous. ASK. The one thing that
        // must never happen here is proceeding with a guess — that is the
        // behaviour being removed.
        const asks = {
          out_of_range: `I only have ${(currentFrame(storageKey)?.items.length) || 0} of those — which one did you mean?`,
          no_anchor: "I'm not sure what that's relative to — which one should I start from?",
          ambiguous: 'Which one did you mean?',
        };
        const question = asks[ref.reason] || 'Which one did you mean?';
        const frame = currentFrame(storageKey);
        const listed = frame ? frame.items.slice(0, 5).map((it, i) => `${i + 1}. ${it.label}`).join('\n') : '';
        const msg = listed ? `${question}\n${listed}` : question;
        await logTurn(storageKey, message, msg, detectMood(message), false);
        return res.json({ type: 'clarify', ok: false, message: msg, source: 'reference-resolution', reason: ref.reason });
      }
      // 'nothing_presented' falls through deliberately: there may still be a
      // live page to read this off, which is what the primitive path is for.
    }

    // ── PRIMITIVE PRECEDENCE (2026-08-23) ─────────────────────────────────
    // Checked HERE, before detectActions() gets the turn, because this is the
    // point at which the action table first commits to an interpretation.
    //
    // A first attempt placed this inside the mind path and it never ran: these
    // goals resolve earlier, at the direct-steps stage, so the table had
    // already acted. Observed live with a browser open and addressable:
    //   "open the second one"          → matched open_app, found no app by that
    //                                    name, ran a WEB SEARCH for the phrase
    //   "go back to the previous page" → fell to the brain, which told the user
    //                                    to press Alt+Left themselves
    //   "what links are on this page"  → asked for screenshot permission while
    //                                    the DOM was right there
    // The first is the worst: a confidently WRONG action, produced because a
    // regex matched and then substituted something plausible when its own
    // target did not resolve. The others ask the user to learn a phrasing or
    // reach for pixels while structure is available.
    //
    // The rule is about EVIDENCE: with a live DOM or accessibility tree a
    // primitive can name and verify its target, while the table is guessing
    // from words. Restricted to non-destructive shapes (observe, read, select,
    // scroll, back, switch) — anything that sends, deletes or changes settings
    // stays with the proven table and its risk model. Falls through to the
    // table whenever no structured modality is live, or the primitive cannot
    // serve it.
    {
      const preferred = await shouldPreferPrimitive(message, {
        dom: true, uia: !HOSTED_MODE, vision: false,
      }).catch(() => ({ prefer: false }));
      if (preferred.prefer) {
        const deps = makeDeps({ dom: true, uia: !HOSTED_MODE, vision: false });
        const pr = await runPrimitive(preferred.verb, {
          missionId: `turn-${storageKey}`,
          index: preferred.verb === 'SELECT' ? extractOrdinal(message) : null,
          direction: /\b(up|top)\b/i.test(message) ? (/\btop\b/i.test(message) ? 'top' : 'up')
            : (/\bbottom\b/i.test(message) ? 'bottom' : 'down'),
          timeoutMs: 9000,
        }, deps).catch(() => null);
        if (pr?.ok) {
          const obs = pr.observed || {};
          const summary = Array.isArray(obs.links)
            ? `${pr.message} ${obs.links.length} link(s) and ${obs.fields?.length || 0} field(s) — top: ${obs.links.slice(0, 3).map((l) => l.text).join(' · ')}`
            : (pr.message || 'Done.');
          recordExec(storageKey, { command: message, actionId: `primitive:${preferred.verb}`, ok: true, message: summary }).catch(() => {});
          await logTurn(storageKey, message, summary, detectMood(message), false);
          return res.json({
            type: 'action', ok: true, message: summary,
            verification: pr.verification || 'unknown',
            modality: pr.modality, source: 'primitive',
          });
        }
      }
    }

    const directSteps = detectActions(message);
    // Under-matched-compound guard for the fast path below (2026-07-29, live
    // end-to-end smoke test — see docs/sammy-build/46): this fast path used
    // to trust directSteps as COMPLETE just because every step it found was
    // individually safe, with no check for whether detectActions() actually
    // captured every clause. Live-reproduced: "semi mute the sound adn whats
    // on my screen and take a screenshto pls and tel me my volme" (4 real
    // clauses, 2 of them typo'd) resolved to only 2 steps — mute, and a
    // greedy screen_look whose free-text `question` silently swallowed BOTH
    // mistyped tail clauses ("take a screenshto", "tel me my volme") because
    // their misspelled leading verbs matched no STEP_VERB entry. Both
    // resolved steps were individually safe, so this fast path fired and
    // returned immediately — completely bypassing `looksUnderMatched`'s
    // smart `extractIntents()` LLM rescue (line ~3283 below), which exists
    // specifically to catch exactly this "compound message under-matched"
    // shape, but only runs in the orchestrator section this early return
    // skips entirely. Same root-cause CLASS as report 42's Bug 2 (a clause
    // silently vanishes into another action's free-text field), just
    // surfacing at a different point in the pipeline. Fix: compute the same
    // cheap clause-count heuristic here and require directSteps to have
    // resolved AT LEAST that many steps before trusting it as complete;
    // under-matched compounds now fall through to the smarter orchestrator
    // below instead of returning a silently-incomplete result.
    // 2026-07-29 (docs/sammy-build/49): this used to be a locally hand-rolled
    // regex (`/\s+(?:and then|then|and also|and)\s+|[,;]\s+/gi`) that only
    // covered connector-words and comma/semicolon — NOT the `.`/`!`/`?`
    // sentence-ending punctuation or `&` that detectActions()'s own
    // splitSteps() has always split on. That mismatch let the exact bug
    // class this guard exists to close slip back in via a different
    // separator: "Mute the sound. Take a screenshto pls. Tel me my volme."
    // (3 real clauses, period-separated, 2 typo'd) computed
    // earlyClauseCount=1 (no "and"/comma found), directSteps.length(1) >= 1,
    // and the fast path fired, silently dropping 2 clauses through the real
    // dispatch path — reproduced live. Now shares the exact split points
    // detectActions() itself uses (countRawClauses(), agent/actionEngine.js),
    // so this guard can never again silently under-count relative to the
    // real splitter.
    const earlyClauseCount = countRawClauses(message);
    const directStepsComplete = directSteps.length >= earlyClauseCount;

    // Solo "what's on my screen"-shaped question resolving to the legacy
    // screen_look action (2026-07-30, vision timing-race investigation,
    // docs/sammy-build/56). Real, measured finding: detectActions() resolves
    // essentially every canonical phrasing of this question ("what's on my
    // screen", "what am I looking at", "check/read/describe my screen", …)
    // to screen_look — and because THIS check runs before understand() is
    // ever called, screen_look always wins the dispatch race. That made
    // docs/sammy-build/35/45's faster, safer describeScreenFast() (a real
    // UIA-tree read, no screenshot needed for most apps) structurally
    // unreachable for ordinary usage: screen_look always took a real,
    // full-desktop screenshot, even when the foreground app's accessibility
    // tree was rich enough to answer instantly without one. Live-measured
    // this session: screen_look's own screenshot capture (agent/
    // actionEngine.js, a fresh GDI+ CopyFromScreen + PNG encode every call)
    // consistently takes ~1.0-1.8s end to end; describeScreenFast()'s UIA-tree
    // read is ~0.5-1.0s (matching docs/sammy-build/35's own live numbers) and
    // — critically — takes NO screenshot at all when the tree is rich enough
    // to answer from directly, which is the common case for native/WinUI3
    // apps. Trying the fast path first is strictly faster, reduces how often
    // a real screenshot is taken at all, and shrinks the ask-time-to-
    // capture-time window in the (now far more common) case where a
    // screenshot is avoided entirely. This intentionally does NOT touch
    // screen_look's own confirmation-gating question — that's a separate,
    // real, currently-live finding (documented in docs/sammy-build/56, not
    // fixed here) with its own genuine UX trade-off that deserves the
    // founder's own sign-off rather than a unilateral change made overnight.
    // Falls back to the EXACT SAME screen_look mechanism (same isSafe/
    // runSteps path as before this change) whenever the tree is too sparse
    // to answer from — this can never be less capable than what ran before.
    // Narrowly scoped to the SOLO case only (directSteps.length === 1) so a
    // compound message ("check my cpu and look at my screen") is completely
    // unaffected and keeps using the exact pre-existing dispatch below.
    if (directSteps.length === 1 && directStepsComplete && directSteps[0].action.id === 'screen_look') {
      const sq = directSteps[0].params?.question || message;
      const fast = await describeScreenFastGated(sq).catch((e) => ({ ok: false, usedFastPath: false, sparseTree: true, reason: String(e.message).slice(0, 80) }));
      let out;
      if (fast.ok) {
        out = { ok: true, message: `👁️ ${fast.message}` };
      } else {
        out = await runSteps(directSteps, true, storageKey);
      }
      await logTurn(storageKey, message, out.message, detectMood(message), false);
      return res.json(runResponse(out, { type: 'action', source: fast.ok ? 'hands-screencontext-fast' : 'hands' }));
    }

    // Deterministic READ-ONLY fast path (2026-07-21 — same root-cause class
    // as the WhatsApp fix above, found live testing: "check my cpu usage" is
    // a literal, exact match for the real `cpu` action's own regex (verified
    // directly against detectActions() in isolation, working perfectly) —
    // yet the LLM understand-first orchestrator below classified it as an
    // informational question to answer from its own "knowledge" instead of
    // running the real action, and, having no real CPU data, fabricated a
    // wrong "not available to me" limitation claim. Broadened (2026-07-21,
    // adding Study Guardian) beyond tier:'read' to any step isSafe() already
    // says needs no confirmation — the new add_subject/update_coverage/
    // log_study_hours actions are tier:'act' but genuinely safe (easily
    // corrected, no real-world side effect), and would otherwise depend on
    // the SAME LLM routing luck this fast path exists to remove. When EVERY
    // matched step is safe to run without asking, run them for real right
    // here instead of leaving it to the LLM's classification judgment call.
    if (directSteps.length && directStepsComplete && directSteps.every((s) => tierOf(s.action) === 'read' || isSafe(s.action))) {
      const out = await runSteps(directSteps, true, storageKey);
      await logTurn(storageKey, message, out.message, detectMood(message), false);
      return res.json(runResponse(out, { source: 'hands' }));
    }

    // Deterministic WhatsApp-send fast path (2026-07-20 — found live, TWICE:
    // "send hi to mom" reaching the LLM understand-first orchestrator below
    // is a PROBABILISTIC judgment call, not a guarantee. A documentation fix
    // to that prompt improved the odds of it correctly emitting a plain
    // whatsapp_send step, but the SAME exact phrasing was still seen live
    // emitting a "vision: send hi to mom" step instead — vision has no
    // notion of contacts or drafts, so it wandered the UI and reported an
    // honest but useless "couldn't confirm it finished". WhatsApp sending is
    // common and important enough to not depend on LLM routing luck. If
    // detectActions() ALREADY resolves this message cleanly and
    // unambiguously to whatsapp_send, run it directly here — the LLM
    // orchestrator never even sees this message, so there is no routing
    // judgment call left to get wrong.
    //
    // `&& directStepsComplete` added 2026-07-29 (docs/sammy-build/49, adversarial
    // pass): this fast path shared the EXACT same vulnerability report 46 found
    // and fixed in the read-only fast path below, just never patched here.
    // Live-reproduced: "send hi to mom and take a screenshto" resolved to a
    // SINGLE whatsapp_send step because the unrecognized-typo screenshot
    // clause glued straight into the recipient field —
    // `{to:"mom and take a screenshto", text:"hi"}` — and this path fired
    // immediately on that corrupted single step, silently dropping the
    // screenshot request AND handing WhatsApp's own contact search a garbage
    // recipient name, with zero disclosure either way. `directStepsComplete`
    // (computed above, shared via countRawClauses()) now gates this path too,
    // so an under-matched compound falls through to the smarter
    // extractIntents()/looksUnderMatched rescue instead of firing on a
    // corrupted single step.
    if (directSteps.length === 1 && directStepsComplete && directSteps[0].action.id === 'whatsapp_send') {
      const { action, params } = directSteps[0];
      pushEntity(storageKey, 'person', params.to);
      const out = await runSteps([{ action, params }], true, storageKey);
      await logTurn(storageKey, message, out.message, detectMood(message), false);
      return res.json(runResponse(out, { source: 'hands' }));
    }

    // Deterministic single-action CONFIRM fast path (2026-07-22 — the same
    // root-cause class as the two fast paths just above, one step further:
    // those only ever covered actions safe to auto-run. Anything detectActions()
    // resolves to a single, unambiguous step that instead NEEDS a yes
    // (lock/sleep/close_window/run_scene/etc) still fell through to the LLM
    // orchestrator below — which doesn't share detectActions()'s fuzzy-typo
    // tolerance and makes its own separate, probabilistic judgment call.
    // Found live: "lokc my screen" resolved correctly and CONSISTENTLY via
    // detectActions() (verified directly, repeatedly), yet the live endpoint
    // sometimes got an honest "didn't catch that one" from the orchestrator
    // (it didn't recognize the typo the way detectActions() now does) and
    // sometimes an unrelated rate-limit message — pure bad luck on an LLM
    // call that was never necessary in the first place. If detectActions()
    // already found exactly one real step, go straight to runSteps()'s own
    // real confirm-or-run logic (same function every other path already
    // funnels through) instead of leaving an already-solved case to a
    // second, less reliable guess.
    //
    // `&& directStepsComplete` added 2026-07-29 (docs/sammy-build/49,
    // adversarial pass): same vulnerability class as report 46's read-only
    // fast-path fix, never patched here. Live-reproduced: "lock my screen.
    // take a screenshto pls." resolved to a single `lock` step (the typo'd
    // screenshot clause matched no STEP_VERB and vanished entirely — not even
    // glued into another action's text this time), and this path fired
    // immediately on that single step, asking to confirm ONLY the lock with
    // zero mention the screenshot request was ever dropped. `directStepsComplete`
    // now gates this path the same way, so an under-matched compound falls
    // through to the smarter rescue instead of confirming a silently-incomplete
    // single action.
    if (directSteps.length === 1 && directStepsComplete && tierOf(directSteps[0].action) !== 'forbidden') {
      // ── ASK FOR WHAT'S MISSING, DON'T GUESS IT (wired 2026-08-22) ────────
      // A matched action whose required parameters are incomplete starts a
      // slot-fill instead of executing with holes in it. This is the "if
      // ambiguity materially affects a side effect: ASK" rule made structural
      // — before this, an action that matched with a missing required slot
      // either ran with an undefined parameter or failed opaquely.
      // maybeBeginSlotFill returns null for any action with no schema, so
      // every existing action is byte-identically unaffected.
      const slotQuestion = maybeBeginSlotFill(storageKey, directSteps[0].action, directSteps[0].params);
      if (slotQuestion) {
        await logTurn(storageKey, message, slotQuestion, detectMood(message), false);
        return res.json({ type: 'clarify', ok: true, message: slotQuestion, reply: slotQuestion, source: 'slot-fill' });
      }
      const out = await runSteps(directSteps, false, storageKey);
      if (out.type === 'confirm') {
        upsertPendingTask(storageKey, {
          actionId: directSteps[0].action.id, steps: directSteps, summary: out.message,
          slots: { rawText: message },
        });
      }
      await logTurn(storageKey, message, out.message, detectMood(message), false);
      return res.json(runResponse(out, { source: 'hands' }));
    }

    // ── CONSTITUTION §4/§5 — UNDERSTAND-FIRST ORCHESTRATOR ──────────────────
    // The ONE door: before any legacy regex/intent machinery runs, understand
    // the GOAL and decide act / clarify / respond. This is the layer that
    // fixes keyword-vs-goal divergence at the root (a complaint containing
    // "search" is understood as a complaint, not a web search). Gated by
    // SAMMY_MIND=1; when off, or when reasoning is unavailable (no keys / all
    // calls failed → understand() returns null), the legacy path below runs
    // unchanged as the safety net, so the product never goes dark.
    let mindForcesBrain = false; // set when the orchestrator says "just talk" (respond)
    // SERVICE CORRECTION (found live 2026-07-13, a real transcript): user
    // said "play hi nanna song" (played on YouTube), then corrected with just
    // "in spotify" — and got dead air. A bare "in/on <service>" right after a
    // play is a HUMAN correction of the previous action: replay the same song
    // on the service they actually meant. Deterministic, uses §9 exec history
    // (the last real play command), never a guess — if there's no recent play
    // to correct, it falls through to normal understanding.
    const svcFix = message.trim().match(/^(?:in|on|to|but (?:in|on)|no,? (?:in|on))\s+(spotify|youtube|yt)\s*(?:bro|please|pls|man)?\s*$/i);
    if (svcFix) {
      const recentExecs = await getRecentExec(storageKey, 8).catch(() => []);
      const lastPlay = [...recentExecs].reverse().find(e => /^play\b/i.test(e.command));
      if (lastPlay) {
        const q = lastPlay.command.replace(/^play\s+/i, '').replace(/\s+on\s+(spotify|youtube|yt|youtube music)\s*$/i, '').replace(/\s+song\s*$/i, '').trim();
        const svc = svcFix[1].toLowerCase() === 'yt' ? 'youtube' : svcFix[1].toLowerCase();
        const redoSteps = detectActions(`play ${q} on ${svc}`);
        if (q && redoSteps.length) {
          const out = await runSteps(redoSteps, true, storageKey);
          recordExec(storageKey, { command: `play ${q} on ${svc}`, actionId: redoSteps[0]?.action?.id, ok: out.ok, message: out.message }).catch(() => {});
          await logTurn(storageKey, message, out.message, detectMood(message), false);
          return res.json(runResponse(out, { source: 'hands' }));
        }
      }
    }
    // ══════════════════════════════════════════════════════════════════════════
    // DETERMINISTIC ORCHESTRATOR PRE-FILTER (core/orchestrator.js)
    // ══════════════════════════════════════════════════════════════════════════
    // classify() runs BEFORE the LLM reasoner to save expensive API calls on
    // messages where the intent is deterministic. This is ZERO latency, ZERO
    // token cost, and 100% deterministic. It classifies into 9 routes:
    //   GREETING, DEVICE_COMMAND, MEMORY_STATEMENT, PREFERENCE, CORRECTION,
    //   LIVE_QUESTION, TASK_DELEGATION, EMOTIONAL, CONVERSATION
    //
    // The key insight: many messages that currently reach the LLM reasoner
    // (costing 1-10s + tokens) have deterministic answers already available:
    //   - "hi" → greeting response (no LLM needed)
    //   - "open chrome" → device command (regex fast path handles it)
    //   - "what's the weather" → answer from injected live data
    //   - "my favorite color is blue" → memory extraction + ack
    //
    // This pre-filter does NOT replace the LLM reasoner — it SURROUNDS it,
    // handling the easy cases deterministically and letting the LLM focus on
    // genuinely ambiguous, multi-step, or reasoning-heavy requests.
    const orchestratorRoute = classifyMessage(message);
    console.log(`  [orchestrator] route=${orchestratorRoute.route} needsLLM=${orchestratorRoute.needsLLM} signals=${orchestratorRoute.signals.join(',')}`);
    
    // GREETING: respond deterministically without any LLM call.
    // The greeting is a social signal, not a task — no action detection,
    // no reasoning, no planning needed.
    if (orchestratorRoute.route === ROUTES.GREETING && !isWhyAsk(message)) {
      // Morning briefing takes priority over a simple greeting response
      // (the 'good morning' pattern in GREETING_RE also matches the
      // morning briefing trigger below)
      const isGmBriefing = /^(good\s*morning|gm|morning)(\s+(bro|sammy|ra|mama))?\s*[!.]*$/i.test(message);
      if (!isGmBriefing) {
        const greeting = userLoc.name ? `Hey ${userLoc.name}!` : 'Hey!';
        const timeGreeting = new Date().getHours() < 12 ? ' Good morning!' : new Date().getHours() < 17 ? ' Good afternoon!' : ' Good evening!';
        const msg = `${greeting}${timeGreeting} What can I help you with?`;
        await logTurn(storageKey, message, msg, detectMood(message), false);
        return res.json({ type: 'chat', ok: true, message: msg, reply: msg, source: 'orchestrator-greeting' });
      }
    }
    
    // DEVICE_COMMAND: deterministic fast path BEFORE the LLM reasoner.
    // If the regex table resolves ALL steps and they're safe to run,
    // execute immediately without an LLM call. This is the highest-value
    // optimization — device commands are the most common requests and the
    // most expensive to send through the reasoner.
    if (orchestratorRoute.route === ROUTES.DEVICE_COMMAND && !orchestratorRoute.needsLLM) {
      const steps = detectActions(message);
      if (steps.length && steps.every(s => tierOf(s.action) === 'read' || isSafe(s.action))) {
        const out = await runSteps(steps, true, storageKey);
        if (out.type !== 'confirm') {
          await logTurn(storageKey, message, out.message, detectMood(message), false);
          return res.json(runResponse(out, { source: 'orchestrator-device' }));
        }
        // Confirm needed → register pending and ask, skip LLM entirely
        upsertPendingTask(storageKey, {
          actionId: steps[0].action.id, steps, summary: out.message,
          slots: { rawText: message },
        });
        await logTurn(storageKey, message, out.message, detectMood(message), false);
        return res.json({ type: 'confirm', ok: false, message: out.message, source: 'orchestrator-device' });
      }
      // Regex missed but orchestrator says it IS a device command — let it
      // fall through to the LLM reasoner below. The orchestrator's routing
      // signal carries forward but doesn't block the deeper understanding.
    }
    
    // MEMORY_STATEMENT + PREFERENCE: deterministic extraction BEFORE the LLM.
    // "my favorite X is Y" / "I love Z" → extract + save preference, ack.
    // The LLM reasoner still runs for the conversational ack, but the
    // preference is saved deterministically so it's never lost to LLM variance.
    if (orchestratorRoute.route === ROUTES.MEMORY_STATEMENT || orchestratorRoute.route === ROUTES.PREFERENCE) {
      try {
        const { applyCorrection } = await import('./core/corrections.js');
        const { discoverProviders } = await import('./core/providers.js');
        const applied = await applyCorrection(storageKey, message, {
          lastAction: null, lastProvider: null,
          capability: orchestratorRoute.route === ROUTES.PREFERENCE ? 'preference' : 'memory',
          available: new Set(),
        }).catch(() => null);
        // Even if correction detection fails, the LLM still handles the
        // conversational ack. We don't return early here — let the LLM
        // reasoner compose a natural response. The key win is that the
        // preference/memory was already persisted deterministically.
      } catch { /* memory extraction never blocks chat */ }
    }
    
    // LIVE_QUESTION: answer from injected live data without a reasoning call.
    // The live data (weather, news, crypto, sports) is already in the prompt.
    // A live-data question is a factual lookup, not a reasoning task — the
    // LLM would just repeat what's already there, at 10x the latency.
    if (orchestratorRoute.route === ROUTES.LIVE_QUESTION) {
      // Still need to build the prompt for context, but skip the reasoner.
      // The brain call (streaming) below will answer from injected live data.
      // Set mindForcesBrain=true to route directly to the brain without
      // spending a reasoning call.
      mindForcesBrain = true;
    }
    
    // EMOTIONAL: flag for emotional-context handling in the brain prompt.
    // The LLM reasoner still processes these (needsLLM=true), but we flag
    // them so buildPrompt can inject emotional-context handling instructions.
    // This is a quality signal, not a routing bypass.
    if (orchestratorRoute.route === ROUTES.EMOTIONAL) {
      // The emotional flag is consumed by buildPrompt below — no early return
    }
    
    // CORRECTION: always reach the LLM reasoner (needsLLM=true).
    // Corrections need contextual understanding of what went wrong —
    // deterministic classification identifies them but cannot resolve them.
    
    // CONVERSATION + TASK_DELEGATION: proceed to normal LLM reasoning.
    // These are the LLM's real job — open-ended talk, research, multi-step.
    
    // ─── END ORCHESTRATOR PRE-FILTER ──────────────────────────────────────
    
    // DEFAULT-ON (2026-07-12): was gated behind SAMMY_MIND=1, but no launch
    // script sets it, so the understand-first orchestrator never actually ran
    // in real use — the user kept hitting the exact keyword-routing bugs it
    // fixes. The constitution (§4) requires everything to pass through it, so
    // it's now on by default; SAMMY_MIND=0 is the explicit kill switch back to
    // the legacy path if it ever misbehaves.
    // "Why did you say that?" — answered from the REAL per-turn decision
    // trace (core/explainTrace.js), never reconstructed by the LLM. Checked
    // BEFORE understand() so the ask itself can't be misrouted, and BEFORE
    // this turn records its own trace so traces[0] is the turn being asked
    // about. Deliberately narrow (past-tense "why did you X" shapes only) —
    // capability questions and live complaints still go to the brain.
    if (isWhyAsk(message)) {
      const whyReply = formatWhyReply(await lastTraces(storageKey, 1));
      await logTurn(storageKey, message, whyReply, detectMood(message), false);
      return res.json({ type: 'chat', ok: true, message: whyReply, reply: whyReply, source: 'explain-trace' });
    }
    if (process.env.SAMMY_MIND !== '0') {
      // LATENCY (founder directive 2026-07-17): these four context fetches are
      // fully independent I/O — none consumes another's result — but were
      // awaited one after another, paying each latency in sequence on EVERY
      // message. Same overlap-latency discipline already applied to
      // loadAllMemory/getWorldState in the respond path (2026-07-15 fix).
      // connectorCapabilitiesBlock especially matters: its health checks are
      // real network calls (see connectors/registry.js's cache+timeout fix,
      // same directive) — sequential awaits stacked ITS cost on top of the rest.
      // ── CONTEXT ASSEMBLY, MEASURED ───────────────────────────────────────
      // The first real measurement showed phases accounting for 11s of an 81s
      // run: the biggest contributor was outside every instrumented boundary.
      // This block is the largest unmeasured region on the chat path — five
      // context sources gathered before the reasoner is even called — so it
      // gets a span of its own rather than being guessed at. Promise.all means
      // the span is the SLOWEST member, which is exactly the number worth
      // knowing: it is what the user waits for.
      const [hints, world, connectorCapabilities, recentEntitiesRaw, availableConnectorActions] = await latMeasure(LAT.RETRIEVAL, () => Promise.all([
        // §10 learned prefs — OBSERVED habits (execHistory) and STATED ones
        // (core/preferences.js) are different things and were not both here.
        // Only the observed half reached the reasoner, so a preference the
        // user had explicitly stated, and which chooseProvider honoured
        // correctly, was still invisible to the part of Sammy that decides
        // whether to ask a question. It asked which app to use for something
        // they had already answered — the exact friction this is meant to
        // remove, and most galling right after a correction.
        Promise.all([
          preferenceHints(storageKey).catch(() => ''),
          Promise.resolve().then(() => preferenceSummary(storageKey)).catch(() => ''),
        ]).then((parts) => parts.filter(Boolean).join(' ')),
        // Cached world model (founder directive 2026-07-14) — an instant cache
        // read (never a fresh OS call on the message path; see core/worldState.js).
        latMeasure(LAT.OBSERVATION, () => getWorldState(storageKey), 'world-state').catch(() => null),
        // §16 connector SDK (2026-07-15) — only the services THIS user has
        // authorized get surfaced to the reasoner; empty string (zero token
        // cost) when none are connected. Computed here (not inside reason.js)
        // to match how hints/worldState are already assembled — reason.js stays
        // a pure decision function, server.js owns all per-request context.
        latMeasure(LAT.DISCOVERY, () => connectorCapabilitiesBlock(storageKey), 'connector-capabilities').catch(() => ''),
        // Phase 1 v2 (2026-07-16) — same per-request-context pattern as the
        // rest: a cheap, code-assembled fact string (never a fresh scan),
        // empty for a brand-new user. Grounds "that pdf"/"the thing from
        // yesterday" in what this user actually opened/found.
        latMeasure(LAT.RETRIEVAL, () => recentEntitiesList(storageKey, 8), 'recent-entities').catch(() => []),
        // Structured twin of connectorCapabilities above (2026-08-22 audit
        // fix). The prose block is for the REASONER's prompt; this Set is for
        // core/reason.js's DETERMINISTIC honesty gate, which runs in the fast
        // path before the prompt exists at all. Without it, the gate declined
        // "send an email to X" / "post on linkedin" / "tweet about Y" even for
        // users who had connected exactly those services. Same cached health
        // path as the prose block — no extra network calls. Fails to an empty
        // Set, which reproduces the old (fail-closed) behavior exactly.
        latMeasure(LAT.DISCOVERY, () => usableActionIds(storageKey), 'usable-actions').catch(() => new Set()),
      ]), 'context-assembly');
      const worldLine = world ? formatWorldState(world) : '';
      const recentEntities = formatRecentEntities(recentEntitiesRaw);

      // ── RETRIEVAL DECISION (architecture §32, wired 2026-08-22) ──────────
      // Asked on EVERY turn, deliberately, because the useful answer is
      // usually "no". Retrieving by default is wrong three ways at once: it
      // multiplies embedding/rerank cost for the majority of turns that are
      // conversation or a device command, it crowds the prompt with irrelevant
      // text (this codebase has already measured that degrading an unrelated
      // planning case 5/5 → 3/5), and every retrieved document is untrusted
      // content and a fresh injection surface.
      //
      // Deterministic and cheap — no model call, so asking costs effectively
      // nothing. It also refuses to request a scope it is not entitled to: a
      // question about "my documents" without an account does NOT widen to
      // GLOBAL, which would answer a question about the user's own files with
      // someone else's knowledge.
      //
      // Today the RAG backend is intentionally not connected (see
      // core/ragBackendHttp.js — the RAG service's own integration gate lists
      // live RLS enforcement as unverified), so this resolves to
      // `rag_backend_not_configured` and retrieves nothing. It is wired now
      // rather than later so the decision is REAL and visible in the turn
      // trace from day one, and connecting the backend changes behaviour
      // without touching this path.
      let retrievalDecision = null;
      let retrievedContext = '';
      try {
        retrievalDecision = decideRetrieval(message, {
          hasAccount: req.ctx?.authMode === 'authenticated',
          backendAvailable: hasRagBackend(),
        });
        if (retrievalDecision.retrieve) {
          const hits = [];
          for (const scope of retrievalDecision.scopes) {
            const r = await ragRetrieve(retrievalDecision.query, {
              scope, topK: retrievalDecision.topK, accountUserId: req.ctx?.accountUserId,
            }).catch(() => null);
            if (r?.ok) hits.push(...r.results);
          }
          if (hits.length) {
            // Every retrieved document is UNTRUSTED (§28) — fenced before it
            // can reach a prompt, and scanned so a poisoned document escalates
            // any side effect this turn to a real confirmation.
            const body = hits.map((h) => `[${h.citation || h.source}] ${h.text}`).join('\n\n');
            const obs = observeUntrusted(body, UNTRUSTED_SOURCE.RAG);
            if (obs.suspicious) noteInjectionSignals(storageKey, obs.signals, 'a retrieved document');
            retrievedContext = obs.fenced;
          }
        }
      } catch { /* the knowledge layer must never break a turn */ }

      // ── A CORRECTION IS AN INSTRUCTION, NOT A COMPLAINT ──────────────────
      // "No, use JioSphere." Sammy could already re-plan from that (reason.js
      // routes correction-shaped messages to the reasoner), but it LEARNED
      // nothing: the next request opened the wrong browser again, and being
      // told the same thing twice is what makes an assistant feel unusable.
      //
      // Applied BEFORE understand() deliberately. The preference has to be in
      // place before this turn re-plans, so the correction takes effect on the
      // request that prompted it — not merely on some future one.
      //
      // ── WHY ONLY WHEN A CAPABILITY WAS NEGOTIATED ────────────────────────
      // Gated on a recorded capability, which is set only when Sammy CHOSE a
      // provider ("open my browser"), never when the user named one ("open
      // chrome"). Asking for Chrome by name and then saying "use Firefox
      // instead" is a fresh instruction about this task, not a standing
      // preference — storing one there would silently change every future
      // request off a single offhand remark. The reasoner still handles it.
      // Interrupted work, mentioned once. See core/mission.js for why this is a
      // sentence rather than an action: a mission stops mid-step exactly when
      // nobody can say whether the step went through, and resuming on that
      // basis is how a recovery path repeats a side effect nobody asked for.
      let resumeNotice = '';
      try { resumeNotice = await pendingResumeNotice(storageKey); }
      catch { /* unfinished bookkeeping must never cost the user their turn */ }

      let correctionAck = '';
      try {
        const { lastUse } = await import('./core/lastUse.js');
        const recentUse = lastUse(storageKey);
        if (recentUse?.capability && message.length <= 240) {
          const { discoverProviders } = await import('./core/providers.js');
          const { applyCorrection } = await import('./core/corrections.js');
          const available = await discoverProviders(recentUse.capability);
          const applied = await applyCorrection(storageKey, message, {
            lastAction: recentUse.action,
            lastProvider: recentUse.provider,
            capability: recentUse.capability,
            available,
          });
          if (applied?.applied) {
            // Told to the reasoner rather than pasted onto the reply, so the
            // acknowledgement lands in Sammy's own voice alongside whatever it
            // does about the request itself, instead of arriving as a second
            // disconnected sentence.
            correctionAck = `\nThe user just told you which app to use, and you have SAVED that: ${applied.message} Acknowledge it briefly and carry out their request using that app.`;
          } else if (applied?.unavailable) {
            // UNKNOWN, and it stays UNKNOWN. We could not determine whether
            // this was even a correction, so claiming one was applied would be
            // a lie and announcing "I could not check that" on what is usually
            // an ordinary message would be noise on every turn of an outage.
            // Recorded where it can be seen, surfaced to nobody.
            console.warn(`  correction-detect unavailable: ${applied.reason}`);
          }
        }
      } catch { /* learning a preference must never cost the user their turn */ }

      const mind = await latMeasure(LAT.UNDERSTANDING, () => understand(message, { recentTurns: history, hints: hints + correctionAck + resumeNotice, worldState: worldLine, connectorCapabilities, recentEntities, availableConnectorActions, retrievedContext })).catch(() => null);
      // Phase 3 explainability (2026-07-17): record what THIS decision was
      // actually built from, so a later "why did you say that" is answered
      // from the record. Fire-and-forget — never blocks the reply.
      if (mind) {
        // NEW: Mission context propagation — carry forward mission state across turns
        const missionId = crypto.randomUUID();
        mind.plan = mind.plan.map((step, i) => ({ ...step, missionId, stepIndex: i }));
        const convState = getConversationState(storageKey);
        convState.lastMission = {
          id: missionId,
          steps: mind.plan.map(s => s.command),
          entities: mind.entities || {},
          results: convState.lastMission?.results || []
        };
        saveConversationState(storageKey, convState);
        recordTurnTrace(storageKey, {
          message, goal: mind.goal, mode: mind.mode, source: mind.source,
          context: {
            hints, worldState: worldLine, connectorCapabilities, recentEntities,
            historyLength: history.length, missionId,
            // The retrieval DECISION is traced even when it decided not to
            // retrieve — "why didn't you look that up?" is as real a question
            // as "why did you say that", and §26 requires the trace to answer
            // both. Records the reason and scopes, never the retrieved text
            // itself (which is untrusted content and does not belong in a log).
            retrieval: retrievalDecision
              ? { retrieve: retrievalDecision.retrieve, reason: retrievalDecision.reason, scopes: retrievalDecision.scopes }
              : null,
            retrievedChars: retrievedContext ? retrievedContext.length : 0,
          },
        }).catch(() => {});
      }
      if (mind) {
        if (mind.mode === 'clarify') {
          await logTurn(storageKey, message, mind.clarify, detectMood(message), false);
          return res.json({ type: 'clarify', ok: true, message: mind.clarify, reply: mind.clarify, source: 'mind' });
        }
        if (mind.mode === 'act') {
          // A single explicit vision goal ("vision: <goal>") → drive the screen
          // with the §8 observe/act/verify loop directly.
          const soloVision = mind.plan.length === 1 && /^vision:/i.test(mind.plan[0].command);
          if (soloVision) {
            const visionBlocker = pendingConfirmationBlocksVision(storageKey);
            if (visionBlocker) {
              const blockMsg = `Hold on — ${visionBlocker.summary || 'a pending action'} still needs a yes/no from you first. Say yes or no on that before I look at the screen for something else.`;
              await logTurn(storageKey, message, blockMsg, detectMood(message), false);
              return res.json({ type: 'confirm', ok: false, message: blockMsg, source: 'mind-vision-blocked' });
            }
            const vgoal = mind.plan[0].command.replace(/^vision:\s*/i, '').trim() || mind.goal;
            // GOAL-LEVEL RISK GATE (docs/sammy-build/43): checked BEFORE any
            // streaming even starts — a goal shaped like "send X to Y" /
            // "delete Z" / "buy W" must never open a live SSE loop before the
            // user has said yes. Asking is a single, quick JSON response, not
            // a multi-step stream, so this check happens up front regardless
            // of wantsStream below. Same runVisionGoalGated() gate every
            // other vision call site in this file shares.
            const visionNeedsConfirm = await visionGoalNeedsConfirm(vgoal, storageKey);
            if (visionNeedsConfirm) {
              if (storageKey) upsertPendingTask(storageKey, { actionId: 'vision_confirm_goal', steps: [], summary: visionNeedsConfirm.summary, slots: { visionGoal: vgoal } });
              await logTurn(storageKey, message, visionNeedsConfirm.summary, detectMood(message), false);
              return res.json({ type: 'confirm', ok: false, message: visionNeedsConfirm.summary, source: 'mind-vision-confirm' });
            }
            // LIVE PROGRESS (2026-07-13, founder feedback): the dashboard always
            // requests SSE (`?stream=1`) for chat, but this path used to return
            // one flat JSON blob after the ENTIRE multi-step vision loop finished
            // — 10-30s of total silence that read as "just a screenshot," not
            // Sammy actively watching. When the client wants streaming, forward
            // every observe/act step as its own SSE token in real time instead.
            const wantsStream = req.query.stream === '1' || (req.headers.accept || '').includes('text/event-stream') || req.body?.stream === true;
            if (wantsStream) {
              res.setHeader('Content-Type', 'text/event-stream');
              res.setHeader('Cache-Control', 'no-cache');
              res.setHeader('Connection', 'keep-alive');
              res.flushHeaders?.();
              const vr = await runVisionGoalRaw(vgoal, {
                confirmed: true, // already cleared by visionGoalNeedsConfirm above
                onStep: (line) => res.write(`data: ${JSON.stringify({ token: line + '\n' })}\n\n`),
              }).catch((e) => ({ ok: false, message: `Vision control hit an error (${String(e.message).slice(0, 60)}).` }));
              res.write(`data: ${JSON.stringify({ done: true, source: 'mind-vision' })}\n\n`);
              res.write('data: [DONE]\n\n');
              res.end();
              await logTurn(storageKey, message, vr.message, detectMood(message), false);
              return;
            }
            const vr = await runVisionGoalRaw(vgoal, { confirmed: true }).catch((e) => ({ ok: false, message: `Vision control hit an error (${String(e.message).slice(0, 60)}).` }));
            await logTurn(storageKey, message, vr.message, detectMood(message), false);
            return res.json({ type: 'action', ok: vr.ok, message: vr.message, source: 'mind-vision' });
          }
          // Screen-context question ("screencontext: <question>") — Fast
          // Screen Context (2026-07-28). READ-ONLY: describeScreenFast()
          // never types/clicks/invokes anything, it only reads the real UIA
          // tree + focused document text (agent/actionEngine.js) and phrases
          // an answer via one fast text-only LLM call. Tried FIRST, always —
          // only when the tree comes back genuinely too sparse to answer
          // from (a video, a game, a canvas-heavy app) does this fall back
          // to describeScreen(), the EXISTING one-shot screenshot+vision-
          // model mechanism (same function the onboarding Live Demo already
          // uses), completely unchanged — this only changes which one runs
          // FIRST, never how the fallback itself behaves. Solo only, same
          // shape as soloVision above; no SSE streaming needed here (the
          // fast path is a single sub-second read, not a multi-step loop).
          // NEW: Screen state query — "what can you see" / "describe screen" /
// Fast read-only UIA tree + focused document text, no typing/clicking.
const screenStateQuery = mind.plan.length === 1 && /^(what can you see|describe screen|screen state)/i.test(mind.plan[0].command);
if (screenStateQuery) {
  const sq = mind.plan[0].command.replace(/^(what can you see|describe screen)/i, '').trim() || "describe what's on screen";
  const fast = await describeScreenFastGated(sq).catch((e) => ({ ok: false, sparseTree: true, reason: String(e.message).slice(0, 80) }));
  await logTurn(storageKey, message, fast.message, detectMood(message), false);
  return res.json({ type: 'action', ok: fast.ok, message: fast.message, source: 'mind-screencontext-fast' });
}
const soloScreenContext = mind.plan.length === 1 && /^screencontext:/i.test(mind.plan[0].command);
          if (soloScreenContext) {
            const sq = mind.plan[0].command.replace(/^screencontext:\s*/i, '').trim() || mind.goal;
            const fast = await describeScreenFastGated(sq).catch((e) => ({ ok: false, usedFastPath: false, sparseTree: true, reason: String(e.message).slice(0, 80) }));
            let out;
            if (fast.ok) {
              out = { ok: true, message: fast.message, source: 'mind-screencontext-fast' };
            } else {
              // Sparse tree (or the phrasing call itself failed) → the one
              // existing fallback, unchanged: a real screenshot + cloud
              // vision model, exactly as describeScreen() already works for
              // the onboarding Live Demo button (agent/actionEngine.js).
              const dr = await describeScreenGated(sq).catch((e) => ({ ok: false, message: `Couldn't look at the screen (${String(e.message).slice(0, 60)}).` }));
              out = { ok: dr.ok, message: dr.message, source: 'mind-screencontext-vision-fallback' };
            }
            recordExec(storageKey, { command: `screencontext: ${sq}`, actionId: 'screencontext', ok: out.ok, message: out.message }).catch(() => {});
            await logTurn(storageKey, message, out.message, detectMood(message), false);
            return res.json(runResponse(out, { type: 'action', source: out.source }));
          }
          // Deep research ("deepresearch: <question>") — Phase 2 integration
          // (2026-07-15). A real, slower (can take a minute+), multi-source,
          // contradiction-checked, confidence-scored research mode — a
          // DIFFERENT, deliberate user choice from the quick research: step
          // below, never silently substituted for it. Solo only (like
          // soloVision below it structurally) — a message asking for two
          // simultaneous deep researches is a rare, expensive edge case not
          // worth the complexity; the reasoner should split multi-topic
          // asks into separate turns instead.
          

const soloDeepResearch = mind.plan.length === 1 && /^deepresearch:/i.test(mind.plan[0].command);
          if (soloDeepResearch) {
            const dq = mind.plan[0].command.replace(/^deepresearch:\s*/i, '').trim() || mind.goal;
            // Phase 3 integration (2026-07-15): a personalized research-depth
            // preference adjusts HOW MANY sources an ALREADY-explicit deep
            // research reads (5-11 instead of the 8 default) — deliberately
            // NOT whether quick/deep gets chosen at all (found live: a hint
            // aimed at that routing DECISION measured 0/4 effect, because
            // CAPABILITIES explicitly forbids silently upgrading to deep —
            // correctly so, since that's a real latency tradeoff the user
            // must choose, not have silently applied). This integration
            // point only fires once the user has ALREADY asked for depth, so
            // it can't cause a surprise slow response.
            let readTop = 8;
            try {
              const pProfile = await getPersonalizationProfile(storageKey);
              if (pProfile.researchDepth >= 0.5) readTop = 11;
              else if (pProfile.researchDepth <= -0.5) readTop = 5;
            } catch { /* personalization unavailable — default readTop, never blocks */ }
            // Same live-progress rationale as the vision loop above: a silent
            // 25s-several-minute wait reads as "Sammy is frozen," not
            // "Sammy is actually researching." Stream real stage progress
            // when the client supports SSE (same detection as vision).
            const wantsStream = req.query.stream === '1' || (req.headers.accept || '').includes('text/event-stream') || req.body?.stream === true;
            if (wantsStream) {
              res.setHeader('Content-Type', 'text/event-stream');
              res.setHeader('Cache-Control', 'no-cache');
              res.setHeader('Connection', 'keep-alive');
              res.flushHeaders?.();
              // withSseKeepalive (docs/sammy-build/49): protects against the
              // real, measured gap between onProgress() calls during
              // multiSearch()'s own single opaque await — see the function's
              // own comment above for the live-reproduced reasoning.
              const dr = await withSseKeepalive(res, deepResearch(storageKey, dq, {
                readTop,
                onProgress: (line) => res.write(`data: ${JSON.stringify({ token: line + '\n\n' })}\n\n`),
              })).catch((e) => ({ ok: false, message: `Deep research hit an error (${String(e.message).slice(0, 80)}).` }));
              const finalMsg = dr.ok ? dr.formatted : dr.message;
              res.write(`data: ${JSON.stringify({ token: finalMsg })}\n\n`);
              // Founder overnight audit (2026-07-16): evidenceGraph/confidenceBreakdown
              // were real, computed, per-request artifacts that never left the
              // server — "not a black box" wasn't actually true from the client's
              // side. Additive SSE event (existing clients that don't look for
              // it just ignore it) so a UI CAN render the real reasoning trace,
              // not a placeholder.
              if (dr.ok) res.write(`data: ${JSON.stringify({ evidenceGraph: dr.evidenceGraph, confidenceBreakdown: dr.confidenceBreakdown })}\n\n`);
              res.write(`data: ${JSON.stringify({ done: true, source: 'mind-deepresearch' })}\n\n`);
              res.write('data: [DONE]\n\n');
              res.end();
              recordExec(storageKey, { command: `deepresearch: ${dq}`, actionId: 'deepresearch', ok: dr.ok, message: finalMsg }).catch(() => {});
              await logTurn(storageKey, message, finalMsg, detectMood(message), false);
              return;
            }
            const dr = await deepResearch(storageKey, dq, { readTop }).catch((e) => ({ ok: false, message: `Deep research hit an error (${String(e.message).slice(0, 80)}).` }));
            const finalMsg = dr.ok ? dr.formatted : dr.message;
            recordExec(storageKey, { command: `deepresearch: ${dq}`, actionId: 'deepresearch', ok: dr.ok, message: finalMsg }).catch(() => {});
            await logTurn(storageKey, message, finalMsg, detectMood(message), false);
            return res.json({
              type: 'action', ok: dr.ok, message: finalMsg, source: 'mind-deepresearch',
              // Same "not a black box" fix as the streaming branch above — real
              // structured artifacts, additive fields, never a placeholder.
              ...(dr.ok ? { evidenceGraph: dr.evidenceGraph, confidenceBreakdown: dr.confidenceBreakdown } : {}),
            });
          }
          // Research refinement ("researchrefine: <follow-up>") — founder
          // vision audit (2026-07-16): "dig deeper into X" now builds on the
          // sources Sammy already gathered instead of restarting a fresh
          // multi-minute research pass, mirroring how Perplexity/Claude
          // Research handle a follow-up. Same solo-only, streaming-capable
          // structure as soloDeepResearch above. If there's genuinely no
          // prior full session to build on (refineResearch's honest
          // 'no_prior_research' case — e.g. the model guessed wrong about
          // recent context), fall through to a real fresh deepResearch()
          // rather than surfacing a dead end.
          const soloResearchRefine = mind.plan.length === 1 && /^researchrefine:/i.test(mind.plan[0].command);
          if (soloResearchRefine) {
            const fq = mind.plan[0].command.replace(/^researchrefine:\s*/i, '').trim() || mind.goal;
            const wantsStream = req.query.stream === '1' || (req.headers.accept || '').includes('text/event-stream') || req.body?.stream === true;
            const runRefine = async (onProgress) => {
              let r = await refineResearch(storageKey, fq, { onProgress }).catch((e) => ({ ok: false, message: `Refinement hit an error (${String(e.message).slice(0, 80)}).` }));
              if (!r.ok && r.error === 'no_prior_research') {
                onProgress?.('🔎 Nothing recent to build on — starting fresh research instead...');
                r = await deepResearch(storageKey, fq, { onProgress }).catch((e) => ({ ok: false, message: `Research hit an error (${String(e.message).slice(0, 80)}).` }));
              }
              return r;
            };
            if (wantsStream) {
              res.setHeader('Content-Type', 'text/event-stream');
              res.setHeader('Cache-Control', 'no-cache');
              res.setHeader('Connection', 'keep-alive');
              res.flushHeaders?.();
              // withSseKeepalive (docs/sammy-build/49): runRefine's own
              // no_prior_research fallback calls the SAME deepResearch()
              // that has the multiSearch()-gap risk documented above.
              const r = await withSseKeepalive(res, runRefine((line) => res.write(`data: ${JSON.stringify({ token: line + '\n\n' })}\n\n`)));
              const finalMsg = r.ok ? r.formatted : r.message;
              res.write(`data: ${JSON.stringify({ token: finalMsg })}\n\n`);
              res.write(`data: ${JSON.stringify({ done: true, source: 'mind-researchrefine' })}\n\n`);
              res.write('data: [DONE]\n\n');
              res.end();
              recordExec(storageKey, { command: `researchrefine: ${fq}`, actionId: 'researchrefine', ok: r.ok, message: finalMsg }).catch(() => {});
              await logTurn(storageKey, message, finalMsg, detectMood(message), false);
              return;
            }
            const r = await runRefine();
            const finalMsg = r.ok ? r.formatted : r.message;
            recordExec(storageKey, { command: `researchrefine: ${fq}`, actionId: 'researchrefine', ok: r.ok, message: finalMsg }).catch(() => {});
            await logTurn(storageKey, message, finalMsg, detectMood(message), false);
            return res.json({ type: 'action', ok: r.ok, message: finalMsg, source: 'mind-researchrefine' });
          }
          // Coding task ("code: <task>") — Phase 5 (2026-07-16): a real
          // understand→plan→create→run→debug→fix→verify loop, sandboxed to a
          // per-user "Sammy Projects" folder, real exit-code verification,
          // never claims success without one. Same solo-only, SSE-streaming
          // structure as soloDeepResearch/soloResearchRefine above — proven
          // pattern for a genuinely slow, high-value action, not a new
          // mechanism. Destructive commands are REFUSED outright in this
          // pass (no confirmDestructive callback wired yet) — the safe
          // default until a real interactive confirm-resume flow is built,
          // never "run it anyway."
          const soloCoding = mind.plan.length === 1 && /^code:/i.test(mind.plan[0].command);
          if (soloCoding) {
            const task = mind.plan[0].command.replace(/^code:\s*/i, '').trim() || mind.goal;
            const { runCodingTask } = await import('./core/codingEngine.js');
            // One project per distinct task, named from the task itself —
            // keeps unrelated builds from silently overwriting each other's
            // files. Bounded/sanitized inside codingEngine.js's own
            // writeProjectFile regardless of what's produced here.
            const projectName = task.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-+|-+$/g, '') || 'sammy-task';
            const wantsStream = req.query.stream === '1' || (req.headers.accept || '').includes('text/event-stream') || req.body?.stream === true;
            if (wantsStream) {
              res.setHeader('Content-Type', 'text/event-stream');
              res.setHeader('Cache-Control', 'no-cache');
              res.setHeader('Connection', 'keep-alive');
              res.flushHeaders?.();
              const cr = await runCodingTask(projectName, task, {
                onProgress: (line) => res.write(`data: ${JSON.stringify({ token: line + '\n\n' })}\n\n`),
              }).catch((e) => ({ ok: false, message: `Coding task hit an error (${String(e.message).slice(0, 120)}).` }));
              res.write(`data: ${JSON.stringify({ token: cr.message })}\n\n`);
              res.write(`data: ${JSON.stringify({ done: true, source: 'mind-coding' })}\n\n`);
              res.write('data: [DONE]\n\n');
              res.end();
              recordExec(storageKey, { command: `code: ${task}`, actionId: 'coding', ok: cr.ok, message: cr.message }).catch(() => {});
              await logTurn(storageKey, message, cr.message, detectMood(message), false);
              return;
            }
            const cr = await runCodingTask(projectName, task, {}).catch((e) => ({ ok: false, message: `Coding task hit an error (${String(e.message).slice(0, 120)}).` }));
            recordExec(storageKey, { command: `code: ${task}`, actionId: 'coding', ok: cr.ok, message: cr.message }).catch(() => {});
            await logTurn(storageKey, message, cr.message, detectMood(message), false);
            return res.json({ type: 'action', ok: cr.ok, message: cr.message, source: 'mind-coding' });
          }
          // Automation job ("automate: <title> | <step> | ... | <schedule>") —
          // Phase 6 (2026-07-17). Parses the pipe-shape from CAPABILITIES,
          // creates a REAL job via automation/orchestrator.js, and — for a
          // "run once, now" request with no schedule clause — runs it
          // immediately through the exact same runSteps() pipeline as a live
          // command, so the user sees real results, not just "scheduled."
          const soloAutomation = mind.plan.length === 1 && /^automate:/i.test(mind.plan[0].command);
          if (soloAutomation) {
            const spec = mind.plan[0].command.replace(/^automate:\s*/i, '').trim();
            const parts = spec.split('|').map((p) => p.trim()).filter(Boolean);
            // "every monday at <time>" / "every weekday at <time>" / "every
            // weekend at <time>" — real day-of-week-aware recurrence via
            // automation/orchestrator.js's nextDayOfWeekOccurrence (2026-07-17:
            // generalized from a single-day-only version — a fixed weekly
            // interval genuinely cannot express "weekdays only", the gap
            // alternates between 1 and 3 days; this used to silently collapse
            // ANY day-of-week request to "every day", a confidently wrong
            // schedule, not just an unsupported one).
            const DAYS_OF_WEEK_NAMES = { sunday: [0], monday: [1], tuesday: [2], wednesday: [3], thursday: [4], friday: [5], saturday: [6], weekday: [1, 2, 3, 4, 5], weekdays: [1, 2, 3, 4, 5], weekend: [0, 6], weekends: [0, 6] };
            const daysOfWeekRe = /^every\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday|weekdays?|weekends?)\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i;
            const scheduleRe = /^(?:every day|every morning|every night|each day|each morning|recurring)\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$|^once\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s+today)?$/i;
            let schedule = null, title = parts[0], stepParts = parts.slice(1);
            const lastClause = stepParts[stepParts.length - 1];
            const daysOfWeekMatch = lastClause && lastClause.match(daysOfWeekRe);
            if (daysOfWeekMatch) {
              stepParts.pop();
              let hour = Number(daysOfWeekMatch[2]), minute = Number(daysOfWeekMatch[3] ?? 0);
              const ampm = (daysOfWeekMatch[4] ?? '').toLowerCase();
              if (ampm === 'pm' && hour < 12) hour += 12;
              if (ampm === 'am' && hour === 12) hour = 0;
              schedule = { daysOfWeek: DAYS_OF_WEEK_NAMES[daysOfWeekMatch[1].toLowerCase()], hour, minute };
            } else if (stepParts.length && scheduleRe.test(lastClause)) {
              const clause = stepParts.pop();
              const m = clause.match(scheduleRe);
              const isRecurring = /every|each|recurring/i.test(clause);
              let hour = Number(m[1] ?? m[4]), min = Number(m[2] ?? m[5] ?? 0);
              const ampm = (m[3] ?? m[6] ?? '').toLowerCase();
              if (ampm === 'pm' && hour < 12) hour += 12;
              if (ampm === 'am' && hour === 12) hour = 0;
              if (isRecurring) {
                schedule = { everyMs: 24 * 3600_000 };
              } else {
                const at = new Date(); at.setHours(hour, min, 0, 0);
                if (at.getTime() <= Date.now()) at.setDate(at.getDate() + 1); // "once at 6pm" after 6pm today → tomorrow, never the past
                schedule = { at: at.toISOString() };
              }
            }
            if (!title || !stepParts.length) {
              const errMsg = "I couldn't make out a real automation from that — tell me the steps, like \"every morning at 7am open my schedule and check the weather.\"";
              await logTurn(storageKey, message, errMsg, detectMood(message), false);
              return res.json({ type: 'action', ok: false, message: errMsg, source: 'mind-automation' });
            }
            const { createJob, runJob, summarizeJob } = await import('./automation/orchestrator.js');
            const executor = async (cmd, sk) => {
              const steps = detectActions(cmd);
              if (!steps.length) return { ok: false, message: `Couldn't resolve "${cmd}" to a real action.` };
              const out = await runSteps(steps, false, sk);
              return { ok: !!out.ok, message: out.message || '' };
            };
            const job = await createJob(storageKey, { title, steps: stepParts.map((command) => ({ command })), schedule });
            let resultMsg;
            let runOk = true; // a scheduled (not run-now) job is created, not executed — creation succeeded
            if (!schedule) {
              // RUN-NOW HONESTY (2026-08-25, forensic finding B5): the result of
              // runJob() used to be discarded — ok:true was recorded and
              // returned even when the job had just failed. A failed run now
              // reports failed, with summarizeJob()'s own step detail intact.
              const r = await runJob(storageKey, job.id, executor).catch((e) => ({ job: job, ok: false, error: e?.message || 'run failed' }));
              runOk = r.ok !== false;
              resultMsg = summarizeJob(r.job || job);
              if (!runOk && r.error && !/step/i.test(resultMsg)) resultMsg += ` (run failed: ${String(r.error).slice(0, 80)})`;
            } else {
              resultMsg = `Set up: ${summarizeJob(job)}`;
            }
            recordExec(storageKey, { command: spec, actionId: 'automation', ok: runOk, message: resultMsg }).catch(() => {});
            await logTurn(storageKey, message, resultMsg, detectMood(message), false);
            return res.json({ type: 'action', ok: runOk, message: resultMsg, source: 'mind-automation' });
          }
          // Research steps ("research: <question>") → §15 search+read+cite.
          // §14 concurrency: when the plan is ALL research steps (2+ independent
          // web lookups, each ~several seconds), run them in PARALLEL and merge —
          // independent work must not block one another. A single research step
          // takes the same path with no overhead.
          
const researchSteps = mind.plan.filter(s => /^research:/i.test(s.command));
          // MIXED PLAN FIX (Chief Engineer directive, 2026-07-17): a research
          // step bundled with a real device step in the SAME message ("research
          // budget laptops and remind me tomorrow to review it") used to hit
          // this branch's `=== mind.plan.length` check, fail it, and fall
          // through to the device-steps loop below — which had NO awareness of
          // "research:"-prefixed commands at all (detectActions() matches
          // nothing for them), so the research half silently vanished with zero
          // message, zero error. Same MIXED PLAN pattern already proven correct
          // for connector: steps just below: run the research NOW, capture the
          // result, but only early-return when it's the WHOLE plan — otherwise
          // fall through so the device steps (the reminder) also run, merged
          // into one honest reply at the end.
          let researchMsg = null, researchOk = false;
          if (researchSteps.length && researchSteps.length < mind.plan.length) {
            const qs = researchSteps.map((s) => s.command.replace(/^research:\s*/i, '').trim() || message);
            const results = await Promise.all(qs.map((q) => research(q).catch(() => ({ ok: false, answer: null }))));
            researchMsg = results.map((r, i) => r.answer || `Couldn't find a clear answer for "${qs[i]}".`).join('\n\n');
            researchOk = results.some((r) => r.ok);
          }
          if (researchSteps.length && researchSteps.length === mind.plan.length) {
            const qs = researchSteps.map(s => s.command.replace(/^research:\s*/i, '').trim() || message);
            // LIVE PROGRESS (founder autonomy directive, 2026-07-17): this path
            // used to be a single blocking JSON response — a user waiting
            // several seconds saw nothing until the whole answer landed at
            // once, structurally indistinguishable from a slow normal chat
            // reply (the exact "research resembles a long normal answer"
            // complaint). Same wantsStream/onProgress pattern already used by
            // deep research/coding/vision above.
            const wantsStream = req.query.stream === '1' || (req.headers.accept || '').includes('text/event-stream') || req.body?.stream === true;
            if (wantsStream) {
              res.setHeader('Content-Type', 'text/event-stream');
              res.setHeader('Cache-Control', 'no-cache');
              res.setHeader('Connection', 'keep-alive');
              res.flushHeaders?.();
              const results = await Promise.all(qs.map((q) => research(q, {
                onProgress: (line) => res.write(`data: ${JSON.stringify({ token: (qs.length > 1 ? `[${q}] ` : '') + line + '\n' })}\n\n`),
              }).catch(() => ({ ok: false, answer: null }))));
              const parts = results.map((r, i) => r.answer || `Couldn't find a clear answer for "${qs[i]}".`);
              const merged = parts.join('\n\n');
              const anyOk = results.some(r => r.ok);
              res.write(`data: ${JSON.stringify({ token: '\n\n' + merged })}\n\n`);
              res.write(`data: ${JSON.stringify({ done: true, source: 'mind-research' })}\n\n`);
              res.write('data: [DONE]\n\n');
              res.end();
              recordExec(storageKey, { command: qs.map(q => `research: ${q}`).join(' + '), actionId: 'research', ok: anyOk, message: merged }).catch(() => {});
              await logTurn(storageKey, message, merged, detectMood(message), false);
              return;
            }
            const results = await Promise.all(qs.map(q => research(q).catch(() => ({ ok: false, answer: null }))));
            const parts = results.map((r, i) => r.answer || `Couldn't find a clear answer for "${qs[i]}".`);
            const merged = parts.join('\n\n');
            // OUTCOME HONESTY FOR IN-CHAT RESEARCH (2026-08-25, novel-task
            // gate): research() answers in-chat — it can produce
            // DATA_RETURNED and nothing else. When the user's words asked for
            // a PRESENTED outcome ("look up X on wikipedia" names the surface
            // they want to SEE), answering here must not be reported as an
            // accomplished action: the reply degrades to type:'chat' with an
            // explicit "nothing was opened" note, so the claim matches what
            // actually happened. The answer text is still delivered — it is
            // genuinely useful — it just stops wearing a success badge that
            // belongs to a different outcome.
            const researchServe = mayServe({ id: 'research', tier: 'read', category: 'research' }, message);
            if (researchServe.ok === false && researchServe.want === 'presented') {
              const honestMsg = `${merged}\n\n(Answered here from the web — I didn't open anything. Say "open wikipedia" if you want it on screen.)`;
              recordExec(storageKey, { command: qs.map(q => `research: ${q}`).join(' + '), actionId: 'research', ok: false, message: honestMsg }).catch(() => {});
              await logTurn(storageKey, message, honestMsg, detectMood(message), false);
              return res.json({ type: 'chat', ok: true, reply: honestMsg, message: honestMsg, source: 'mind-research' });
            }
            const anyOk = results.some(r => r.ok);
            recordExec(storageKey, { command: qs.map(q => `research: ${q}`).join(' + '), actionId: 'research', ok: anyOk, message: merged }).catch(() => {});
            await logTurn(storageKey, message, merged, detectMood(message), false);
            return res.json({ type: 'action', ok: anyOk, message: merged, source: 'mind-research' });
          }
          // Connector steps ("connector:<id> <command>") → §16 connector SDK.
          // Same simpler convention as the research branch above: when the
          // WHOLE plan is connector steps, run them in order (unlike research,
          // connector actions can have side effects, so no parallel merge).
          // KNOWN GAP: if a connector action needs confirmation (assess()
          // returns confirm:true), the generic "yes" resume path below
          // (runSteps(pending.steps,...)) only knows how to replay device-
          // action objects, not a connector command — it was never extended
          // for this shape. Not exploitable today (Notion's actions are both
          // safe/no-confirm-required, so this branch is unreachable in
          // practice) but flagged here, not silently shipped, for whoever
          // wires the first OUTBOUND-risk connector action.
          // MIXED PLAN FIX (2026-07-15, Engineer I reliability finding): a plan
          // combining connector: steps with real device-action steps in the SAME
          // message (e.g. "add a reminder to call mom in notion and open spotify")
          // used to hit the connector branch's `=== mind.plan.length` check, fail
          // it, and fall through to the device-steps loop below — which itself
          // explicitly SKIPS connector: steps (see the filter a few lines down) —
          // so the connector half silently never ran, with zero mention to the
          // user. Reproduced live via the real reasoner before this fix. Now:
          // connector steps always run (not only when they're the WHOLE plan);
          // the all-connector case still returns immediately exactly as before
          // (unchanged behavior); a MIXED plan instead falls through so the
          // device steps below also run, and both messages get merged into one
          // reply. A connector step needing confirmation still halts everything
          // immediately (never silently proceeds to run the device half too).
          const connectorSteps = mind.plan.filter(s => /^connector:/i.test(s.command));
          let connectorMsg = null, connectorOk = false;
          if (connectorSteps.length) {
            const msgs = [];
            let anyOk = false;
            for (const step of connectorSteps) {
              const m = step.command.match(/^connector:(\S+)\s+(.*)$/i);
              if (!m) { msgs.push("Couldn't parse that connector command."); continue; }
              const [, connectorId, rest] = m;
              const r = await executeConnectorAction(connectorId, rest, storageKey, confirm)
                .catch((e) => ({ ok: false, type: 'error', message: `Connector error: ${String(e.message).slice(0, 100)}` }));
              if (r.type === 'confirm') {
                await logTurn(storageKey, message, r.message, detectMood(message), false);
                return res.json({ type: 'confirm', ok: false, message: r.message, source: 'mind-connector', risk: r.risk });
              }
              msgs.push(r.message);
              anyOk = anyOk || r.ok;
            }
            connectorMsg = msgs.filter(Boolean).join(' ');
            connectorOk = anyOk;
            if (connectorSteps.length === mind.plan.length) {
              // Whole plan was connector steps — nothing else to run. Same
              // early-return as before this fix, unchanged.
              recordExec(storageKey, { command: mind.plan.map(s => s.command).join(' → '), actionId: 'connector', ok: connectorOk, message: connectorMsg }).catch(() => {});
              await logTurn(storageKey, message, connectorMsg, detectMood(message), false);
              return res.json({ type: 'action', ok: connectorOk, message: connectorMsg, source: 'mind-connector' });
            }
            // Mixed plan: fall through to also run the device steps; merged below.
          }
          // Vision steps ANYWHERE in the plan, not just when they're the WHOLE
          // plan (docs/sammy-build/43 — real bug fix): before this, a
          // vision: step mixed with real device steps ("open notepad and
          // vision: turn on word wrap") was silently DROPPED at the
          // mindSteps filter below with zero disclosure — soloVision above
          // only ever handled a plan that was vision: and NOTHING else.
          // This directly defeated the CAPABILITIES prompt's own instruction
          // to use vision: "whenever no other command shape fits" for
          // exactly the case that instruction exists to cover: a compound
          // goal mixing a normal command with a generic, no-named-action-
          // fits step. Runs through the SAME runVisionGoalGated() confirm
          // gate every other vision call in this file uses — a risky
          // mixed-in vision step still asks first, exactly like a solo one
          // would; it is never auto-executed just because it arrived
          // alongside other steps.
          const visionPlanSteps = mind.plan.filter(s => /^vision:/i.test(s.command));
          let visionMsg = null, visionOk = false;
          if (visionPlanSteps.length) {
            const vmsgs = [];
            for (const step of visionPlanSteps) {
              const vgoal = step.command.replace(/^vision:\s*/i, '').trim() || mind.goal;
              const vr = await runVisionGoalGated(vgoal, storageKey);
              if (vr.type === 'confirm') {
                await logTurn(storageKey, message, vr.message, detectMood(message), false);
                return res.json({ type: 'confirm', ok: false, message: vr.message, source: 'mind-vision-confirm' });
              }
              vmsgs.push(vr.message);
              visionOk = visionOk || vr.ok;
              if (!vr.ok) break; // a failed vision step stops the vision half; device steps below still run and report their own result
            }
            visionMsg = vmsgs.filter(Boolean).join(' ');
          }
          // Reuse the WHOLE working tool layer: each planned command string is
          // parsed by the same detectActions() the legacy path uses, so every
          // one of the 56 actions executes exactly as before — the orchestrator
          // only decided WHAT to run and in what order (§2 preserve tools).
          // Typed command routing: 'action_id:paramText' bypasses regex re-parsing.
          // Colon is mandatory — bare IDs fall through to detectActions().
          const TYPED_CMD_RE = /^(web_search|open_app|open_top_result|type_text|play_music|media_playpause|media_next|media_prev|volume_set|volume_dir|mute|battery|battery_health|cpu|ram|gpu|disk|screenshot|screen_look|lock|sleep|close_window|close_others|kill_process|switch_app|switch_window|reopen_tab|fullscreen|win_minimize|win_maximize|show_desktop|scroll|press_key|shortcut|brightness|brightness_status|volume_status|open_url|site_task|app_task|set_alarm|cancel_alarm|add_note|search_files|read_file_text|open_downloaded_file|read_clipboard|set_clipboard|open_folder|now_playing|browser_back|browser_forward|browser_refresh|browser_new_tab|browser_tab_next|browser_tab_prev|restart_explorer|theme_toggle|flush_dns|power_plan|notifications_toggle|network|uptime|sysinfo|connection_stability|wifi_bluetooth_toggle_unavailable|system_power_unavailable|whatsapp_send|whatsapp_contact|save_fav_music|get_weather|crypto|currency|stocks|football|tech_news|report_count|file_query|camera_mic_access|threat_scan|mouse_click):\s*(.+)/i;
          const typedSteps = [];
          const mindSteps = [];
          const unresolvedSteps = [];
          for (const step of mind.plan) {
            if (/^vision:/i.test(step.command) || /^connector:/i.test(step.command) || /^research:/i.test(step.command)) continue;
            const typedMatch = step.command.match(TYPED_CMD_RE);
            if (typedMatch) {
              const { getActionById } = await import('./agent/actionEngine.js');
              const action = getActionById(typedMatch[1].toLowerCase());
              if (action) {
                const paramText = typedMatch[2].trim();
                let params = {};
                try {
                  const detected = detectAction(paramText);
                  if (detected && detected.action.id === action.id) params = detected.params || {};
                  else params = { query: paramText, text: paramText, name: paramText };
                } catch { params = { query: paramText, text: paramText, name: paramText }; }
                if (mayServe(action, message).ok) { typedSteps.push({ action, params }); continue; }
              }
            }
            let resolved = [];
            try { resolved = detectActions(step.command); } catch { /* skip unparseable step */ }
            // OUTCOME GATE AT PLAN RESOLUTION (2026-08-25, novel-task evidence):
            // detectActions() already enforces mayServe() against the TEXT IT
            // IS GIVEN — but the reasoner rewrites goals, and its rewrite can
            // drop the verb ("open hacker news" → plan command "hacker news").
            // Against a noun there is no outcome class, the gate fails open,
            // and an informational capability (tech_news) answered a
            // presentation request with an in-chat list while the user looked
            // at an unchanged screen. Each resolved step is therefore also
            // graded against the USER'S ORIGINAL MESSAGE, where the verb
            // still exists; a mismatch is demoted to unresolved so the
            // semantic gateway gets a real second chance instead of the wrong
            // capability getting a free pass.
            const servedSteps = resolved.filter((det) => {
              const verdict = mayServe(det.action, message);
              return verdict.ok;
            });
            const rejectedCount = resolved.length - servedSteps.length;
            if (servedSteps.length) mindSteps.push(...servedSteps);
            else if (rejectedCount && !resolved.length) { /* nothing matched at all */ }
            if (!servedSteps.length && resolved.length) {
              unresolvedSteps.push(step.command); // every match was outcome-rejected
            }
            if (resolved.length === 0) {
              unresolvedSteps.push(step.command); // plain table miss (original behavior)
            }
          }
          // Merge typed steps back into mindSteps preserving plan order.
          if (typedSteps.length) {
            const merged = [];
            let ti = 0, mi = 0;
            for (const step of mind.plan) {
              if (/^vision:/i.test(step.command) || /^connector:/i.test(step.command) || /^research:/i.test(step.command)) continue;
              if (step.command.match(TYPED_CMD_RE) && ti < typedSteps.length) { merged.push(typedSteps[ti]); ti++; }
              else if (mi < mindSteps.length) { merged.push(mindSteps[mi]); mi++; }
            }
            mindSteps.length = 0;
            mindSteps.push(...merged);
          }
          // Wire web_search query into open_top_result across separate plan steps.
          if (mindSteps.length >= 2) {
            let lastSearchQuery = null;
            for (const ms of mindSteps) {
              if (ms.action.id === 'web_search' && ms.params?.query) lastSearchQuery = ms.params.query;
              else if (ms.action.id === 'open_top_result' && !ms.params.query && lastSearchQuery) ms.params.query = lastSearchQuery;
            }
          }
          // ── SEMANTIC FALLBACK (core/capabilityGateway.js) ─────────────────
          // Only ever runs when the deterministic path found NOTHING at all —
          // so a request that already resolves keeps its exact, proven,
          // regex-extracted parameters and pays zero extra latency. This is
          // strictly a second chance at a capability, never a reinterpretation
          // of a working one.
          //
          // It resolves by MEANING through the capability classes already
          // registered over the action table (application_control,
          // browser_navigation, media_control, …) — 17 of them, built and
          // registered but, until now, consulted by nothing in the request
          // path. It does NOT authorize: whatever it resolves still executes
          // through the same callAction() → policyEngine gate as everything
          // else, so a model picking a capability can never widen what is
          // allowed.
          let semanticOut = null;
          if (!mindSteps.length && unresolvedSteps.length) {
            // GRADE AGAINST THE USER'S WORDS, NOT THE REWRITTEN PLAN
            // (2026-08-25): goalText used to be unresolvedSteps.join() — the
            // reasoner's own command strings, which can be bare action ids or
            // noun phrases ("tech_news", "hacker news"). Without a verb the
            // outcome classifier fails OPEN everywhere, so the very capability
            // the deterministic table just rejected got re-selected here and
            // executed. The original message carries the verb; that is what
            // the capability layer must try to serve.
            const goalText = message;
            const resolution = await resolveCapability(goalText).catch(() => null);
            if (resolution?.resolved) {
              semanticOut = await executeCapabilityCall(resolution.call, {
                storageKey, confirmed: confirm === true,
              }).catch((e) => ({ ok: false, message: `That didn't work (${String(e.message).slice(0, 60)}).`, verification: 'failed' }));
              recordExec(storageKey, {
                command: goalText, actionId: `capability:${resolution.call.capability}`,
                ok: !!semanticOut.ok, message: semanticOut.message,
              }).catch(() => {});
              await logTurn(storageKey, message, semanticOut.message, detectMood(message), false);
              return res.json({
                type: 'action',
                ok: !!semanticOut.ok,
                message: semanticOut.message,
                verification: semanticOut.verification || 'unknown',
                capability: semanticOut.capability,
                source: 'capability-gateway',
              });
            }
          }
          if (mindSteps.length) {
            const { risk } = assessPlan(mindSteps); // §13 generic risk (currently advisory; runSteps still owns the gate)
            const _shadowStart = Date.now(); // Shadow Testing (2026-07-17) — real OLD-path timing for the side-by-side comparison logged below
            let out = await runSteps(mindSteps, confirm, storageKey, { verify: true });
            // ── NAMED-SURFACE CLAIM CHECK (2026-08-25, novel-task gate) ──────
            // "search for X on duckduckgo" names the surface the user wants
            // to SEE. When no executed step actually targeted that surface —
            // measured live: Chrome opened, the whole sentence was typed into
            // Google's omnibox, Enter pressed, and the reply claimed "The
            // DuckDuckGo search results" over a Google page — success is a
            // lie about WHERE. If nothing targeted the named surface, the
            // claim degrades to an honest failure that says so. Surfaces
            // Sammy CAN route to (site_task/open_url matched them) keep
            // their success untouched; tomorrow's site upgrades this
            // automatically the moment a capability can reach it.
            const _surf = message.match(/\b(?:on|in|via|using)\s+([a-z][a-z0-9 .'-]{1,23})\s*[.?!]?$/i);
            if (out.ok && _surf) {
              const surfaceToken = _surf[1].trim().toLowerCase();
              const LOCAL_TAIL = /^(?:my |the |all |this )?(?:downloads?|desktop|documents?|pictures?|photos?|music|videos?|drives?|disks?|pc|computer|laptop|folders?|files?|notes?|clipboard|history)\b/i;
              if (!LOCAL_TAIL.test(surfaceToken)) {
                const head = surfaceToken.split(' ')[0];
                const targeted = mindSteps.some((s) =>
                  ['site_task', 'open_url', 'open_top_result', 'open_and_return_to_tab'].includes(s.action.id) &&
                  JSON.stringify(s.params || {}).toLowerCase().includes(head));
                if (!targeted) {
                  out = {
                    ...out,
                    ok: false,
                    verification: out.verification === 'verified' ? 'unknown' : out.verification,
                    message: `${out.message}\n\n⚠️ To be straight with you: I couldn't route that search to ${_surf[1].trim()} directly — it ran in the browser's default engine instead.`,
                  };
                }
              }
            }
            if (out.type === 'confirm') {
              upsertPendingTask(storageKey, { actionId: mindSteps[0].action.id, steps: mindSteps, summary: out.message, slots: { rawText: message } });
              await logTurn(storageKey, message, out.message, detectMood(message), false);
              return res.json({ type: 'confirm', ok: out.ok, message: out.message, source: 'mind', risk });
            }
            // §12 RECOVERY — a genuine execution failure is a new problem to
            // solve, not a dead end. Reason ONCE about an alternative (a
            // different interface, or vision-guided control) before we're
            // allowed to report failure. Bounded to a single recovery pass.
            if (!out.ok) {
              const failedCmd = mind.plan.map(s => s.command).join(' → ');
              const rec = await recover({ goal: mind.goal, failedCommand: failedCmd, failure: out.message, recentTurns: history }).catch(() => null);
              if (rec && rec.approach === 'ask' && rec.question) {
                // The ASK rung. It existed in the recovery ladder's enum and in
                // the vision loop, but the main execution path passed
                // canAsk:false and reason.recover() had no way to express a
                // question at all — so a failure that ONE sentence from the
                // user would have resolved ("which of these three files?")
                // ended as "I couldn't do that."
                //
                // Deliberately narrow: recover() is instructed to ask only for
                // something the user uniquely holds and no action could
                // establish. Asking in place of trying is worse than failing,
                // because it moves the work onto the person who delegated it.
                await logTurn(storageKey, message, rec.question, detectMood(message), false);
                return res.json({ type: 'clarify', ok: true, message: rec.question, reply: rec.question, source: 'recovery' });
              }
              if (rec && rec.approach !== 'give_up' && rec.plan?.length) {
                out = await executeRecoveryPlan(rec.plan, storageKey, confirm, mind.goal, message) || out;
              } else if (rec && rec.approach === 'give_up' && rec.message) {
                out = { ...out, message: rec.message }; // honest, reasoned failure message
              }
            }
            // A planned step that resolved to nothing was NOT done. Saying "done"
            // over the steps that did run would hide it ("open youtube and play
            // a video" → opened YouTube, never played anything).
            if (out.ok && out.type !== 'confirm' && unresolvedSteps.length) {
              out = { ...out, ok: false, verification: 'unknown',
                message: `${out.message}\n\nNot done yet: ${unresolvedSteps.map((c) => `"${c}"`).join(', ')} — tell me exactly which one (a name or title) and I'll do it.` };
            }
            // §9 record what actually ran + whether it worked (fire-and-forget).
            // §16 MULTI-INTENT (2026-07-15 hardening): the message may have
            // bundled a genuine informational/live-data question alongside
            // the action ("open chrome and what's the weather") — reason.js's
            // BUNDLED rule extracts that into mind.alsoAsk instead of
            // fabricating a websearch step for it. Answer it now with a
            // SCOPED, lightweight brain call (just the extracted question,
            // not the whole original message, so the brain doesn't also try
            // to narrate the action) and append it to the action's own
            // reply. Only runs when alsoAsk is actually present and the
            // action itself succeeded — zero extra cost/latency on the
            // common (non-bundled) case, and never turns a real action
            // failure into a confusing double-message.
            if (out.ok && mind.alsoAsk) {
              try {
                const { prompt: askPrompt, groundingNote: askNote } = await buildPrompt(mind.alsoAsk, storageKey, profile, history, userLoc);
                const askMessages = [
                  { role: 'system', content: askPrompt },
                  ...history,
                  ...(askNote ? [{ role: 'system', content: askNote }] : []),
                  { role: 'user', content: mind.alsoAsk },
                ];
                const askReply = (await completeModel('FAST', askMessages, { onToken: () => {}, storageKey }).catch(() => '')).trim();
                if (askReply) out = { ...out, message: `${out.message} ${askReply}` };
              } catch { /* the action itself already succeeded — never let this break the reply */ }
            }
            // Merge in the connector/research half(ves) of a MIXED plan (see the
            // fixes above) — those steps already ran before this block; fold
            // their message(s) into the same reply instead of two, or three,
            // disjoint messages the user has to piece together themselves.
            if (connectorMsg) out = { ...out, message: `${connectorMsg} ${out.message}`, ok: out.ok && connectorOk };
            if (researchMsg) out = { ...out, message: `${out.message}\n\n${researchMsg}`, ok: out.ok && researchOk };
            if (visionMsg) out = { ...out, message: `${out.message}\n\n${visionMsg}`, ok: out.ok && visionOk };
            recordExec(storageKey, { command: mind.plan.map(s => s.command).join(' → '), actionId: mindSteps[0]?.action?.id, ok: out.ok, message: out.message }).catch(() => {});
            // Shadow Testing Verification (Founder Vision rebuild, 2026-07-17):
            // fire-and-forget, NOT awaited — runs strictly after `out` (the
            // REAL, already-decided user-facing outcome) exists, so this can
            // never add latency to the response below or change what the
            // user sees. Compares against core/executionEngine.js in
            // dry-run mode (see core/shadowTest.js — never double-executes a
            // real side effect) and logs to logs/shadow-eval.json. This is
            // the ONLY telemetry that may ever justify deleting this legacy
            // mindSteps dispatch path, per checkDeprecationGate()'s 3-day
            // 100%-match rule.
            runShadowGoal({ capability: 'mindSteps', storageKey, message, oldOutcome: out, oldMs: Date.now() - _shadowStart });
            await logTurn(storageKey, message, out.message, detectMood(message), false);
            return res.json(runResponse(out, { source: 'mind', risk }));
          }
          // Mixed plan where the connector/research step(s) ran but no device
          // steps resolved (e.g. research + an unparseable/vision-only
          // remainder) — still surface that result instead of silently falling
          // through to the schedule bridge / brain below, which would re-process
          // the raw message and either duplicate or lose it.
          if (connectorMsg || researchMsg || visionMsg) {
            const merged = [connectorMsg, researchMsg, visionMsg].filter(Boolean).join('\n\n');
            const mergedOk = (connectorMsg ? connectorOk : true) && (researchMsg ? researchOk : true) && (visionMsg ? visionOk : true);
            recordExec(storageKey, { command: mind.plan.map(s => s.command).join(' → '), actionId: connectorMsg ? 'connector' : (researchMsg ? 'research' : 'vision'), ok: mergedOk, message: merged }).catch(() => {});
            await logTurn(storageKey, message, merged, detectMood(message), false);
            return res.json({ type: 'action', ok: mergedOk, message: merged, source: connectorMsg ? 'mind-connector' : (researchMsg ? 'mind-research' : 'mind-vision') });
          }
          // SCHEDULE BRIDGE — found live 2026-07-14: mind.mode="act" correctly
          // recognizes "add call with ravi at 5pm" as a real command (the
          // orchestrator KNOWS it's actionable), but detectActions() has zero
          // schedule capability — that logic only ever lived in the legacy
          // extractIntents()→handleScheduleIntent() pipeline below, which
          // mindForcesBrain=true was about to skip entirely. Every schedule
          // add/update routed through the mind path (default-on since
          // 2026-07-12) was silently falling through to the brain just
          // chatting about it instead of ever saving anything — the exact
          // capability the founder's original spec calls "Guardian" depends
          // on. Try the proven schedule-intent extractor here before giving
          // up; only force the brain if this ALSO finds nothing.
          try {
            // Extract from the reasoner's REWRITTEN commands, not the raw
            // message. The mind step rewrites messy/typo'd/Teluglish requests
            // AND resolves references ("cancel that" after adding a task →
            // "remove the gym task"), so the plan text carries the title the
            // bare message lacks. Found 2026-07-15 (adversarial batch #5):
            // "cancel that" re-planned correctly to "remove the gym task" but
            // the bridge re-extracted from "cancel that" (no task named) and
            // silently did nothing. Falls back to message if the plan is empty.
            const bridgeText = (mind.plan || []).map(s => s.command).join('. ').trim() || message;
            const schedIntents = (await extractIntents(bridgeText).catch(() => []))
              .filter(i => i.fn === 'add_schedule_task' || i.fn === 'update_schedule_task');
            if (schedIntents.length) {
              const msgs = [];
              let allOk = true;
              for (const si of schedIntents) {
                const m = await handleScheduleIntent(si, storageKey).catch(() => null);
                if (m?.message) {
                  msgs.push(m.message);
                  if (m.ok === false) allOk = false;
                }
              }
              if (msgs.length) {
                // SCHEDULE BRIDGE HONESTY (2026-08-25, finding B5): ok used to
                // be hard-coded true over whatever string came back — including
                // "Add what to your schedule?" clarifications, recorded in exec
                // history as completed work.
                const combined = msgs.join(' ');
                recordExec(storageKey, { command: message, actionId: 'schedule', ok: allOk, message: combined }).catch(() => {});
                await logTurn(storageKey, message, combined, detectMood(message), false);
                return res.json({ type: 'action', ok: allOk, message: combined, source: 'mind-schedule' });
              }
            }
          } catch { /* fall through to the brain below, never a hard failure */ }
          // "act" but nothing parsed into a real tool → don't fake it; talk instead.
          mindForcesBrain = true;
        }
        if (mind.mode === 'respond') mindForcesBrain = true;
      }
      // mind === null → fall through to the legacy path untouched (safety net).
    }

    // Real compound multi-step tasks (a file search followed by clauses that
    // refer back to what it finds — "find my assignment PDF, tell me what I
    // need to do, remind me tomorrow evening, then open it") get a genuine
    // dependency-aware plan instead of the flat independent-step path below.
    // planCompoundTask() is conservative — it returns null for anything
    // without a real file-search→reference chain, so ordinary compound
    // messages ("open youtube and play X") are completely unaffected and
    // keep using the already-verified flat-step path.
    const compoundTask = mindForcesBrain ? null : planCompoundTask(resolvedMessage);
    if (compoundTask) {
      const result = await executeCompoundTask(compoundTask, storageKey, false);
      if (result.pending) {
        const ambiguousStep = compoundTask.steps.find(s => s.status === 'ambiguous');
        if (ambiguousStep) {
          upsertPendingTask(storageKey, {
            actionId: 'compound_task_disambiguation',
            steps: [], summary: result.message,
            slots: { compoundTask },
          });
        }
      }
      await logTurn(storageKey, message, result.message, detectMood(message), false);
      return res.json({ type: result.pending ? 'confirm' : 'action', ok: result.ok, message: result.message, source: 'hands' });
    }

    // Track a lightweight "sports" topic the same way weather already does,
    // so a later ambiguous follow-up ("last match") has real conversational
    // grounding to resolve against instead of falling to a keyword match.
    if (/\b(match|cricket|score|won|lost|game|tournament|series)\b/i.test(message)) setTopic(storageKey, 'sports');

    // A bare short phrase continuing an active non-action topic (e.g. "Delhi"
    // right after a weather question) must never reach the action/intent
    // engines — they have no notion of "topic" and will guess a device
    // command for a word they don't otherwise recognize. Found live: bare
    // "Delhi" got mis-classified by the LLM intent extractor as look_at_screen
    // (now behind a confirm gate, but still the wrong path entirely) instead
    // of resolving as the weather-follow-up it obviously was. If there's an
    // active topic and this message doesn't already match a real action AND
    // looks like a bare word/short phrase (no digits, no command verbs), skip
    // the action engines for this turn and let buildPrompt's own topic-
    // continuation logic (the SAME mechanism, just further down) answer it.
    const activeTopic = getTopic(storageKey);
    // CRITICAL fix (found live): the old regex only bounded CHARACTER count
    // (1-25), which a full sentence like "tell dad I will be late" (23 chars,
    // all letters+spaces, no digits/punctuation) satisfies just as easily as
    // a bare city name — with any topic active (e.g. after one weather
    // question), this silently swallowed a real WhatsApp request into dead
    // silence (no action, no LLM call, straight to generic chat). A real
    // place-name continuation is almost always 1-3 words ("Delhi", "New
    // York", "Los Angeles") — bounding WORD count, not just character count,
    // is what actually distinguishes "just a place" from "a whole sentence".
    const bareTopicContinuation = !!activeTopic
      && /^(?:in|at|for)?\s*[a-z][a-z\s]{1,25}[?.!]*$/i.test(message.trim())
      && message.trim().split(/\s+/).length <= 3
      && !detectActions(message).length;

    let steps = (mindForcesBrain || bareTopicContinuation) ? [] : detectActions(resolvedMessage);

    // Topic-conflict guard: an ambiguous transport word ("last", "next",
    // "previous") with NO explicit media vocabulary (song/track/spotify/
    // youtube/playlist/music) is genuinely ambiguous between "media control"
    // and "continue talking about the active topic" — found live: "last
    // match" right after a cricket conversation matched media_prev's regex
    // (which treats bare "last" as "previous track") instead of being
    // understood as asking about the cricket match. Reasoning from context
    // (what were we just talking about) beats a keyword match with no
    // grounding in what the user actually meant.
    const MEDIA_TRANSPORT_IDS = new Set(['media_prev', 'media_next', 'media_playpause']);
    const EXPLICIT_MEDIA_RE = /\b(song|track|spotify|youtube|playlist|music|video|tune|album)\b/i;
    let topicConflictDiscarded = false;
    if (steps.length === 1 && MEDIA_TRANSPORT_IDS.has(steps[0].action.id) && activeTopic && activeTopic !== 'media'
        && !EXPLICIT_MEDIA_RE.test(message)) {
      steps = [];
      topicConflictDiscarded = true;
    }

    // Record the recipient as a "person" entity even when the FAST regex path
    // matched whatsapp_send directly (not just the LLM intent path below) —
    // found live: "whatsapp Ravi saying X" matches the regex fast path and
    // skips the LLM branch entirely, so a later "tell him ok see you" had no
    // entity to resolve "him" against and silently fell through to plain chat.
    for (const st of steps) {
      if (st.action?.id === 'whatsapp_send' && st.params?.to) {
        pushEntity(storageKey, 'person', st.params.to);
        if (st.params.text) pushEntity(storageKey, 'message_text', st.params.text);
      }
    }
    const sideMsgs = []; // schedule-edit results, merged into the reply
    let sideOk = true; // false when a schedule edit was refused — the reply must not claim success (finding B5)
    // The regex `send_message` guard is a LAST-RESORT teacher (it fires on "message
    // mom …" shapes the fast patterns can't fully parse). When it's the ONLY thing
    // that matched, the LLM intent engine — which understands ANY word order,
    // "hi send message to mom", Teluglish, typos — must get first crack. Rule 1:
    // Sammy understands, it doesn't demand an exact template.
    const onlySoftGuard = steps.length === 1 && steps[0].action.id === 'send_message';
    // Found live (2026-07-11): "open whatsapp and search mom and send hi and
    // click enter" split into 4 clauses by the regex splitter, but only "open
    // whatsapp" matched a real action (open_app) — steps.length was 1, not 0,
    // so the smart LLM path below never ran at all, and the compound request
    // silently collapsed into just opening the app. A message with several
    // "and"/comma-separated clauses where the fast path matched FEWER real
    // steps than there are clauses is a strong signal of exactly this
    // under-matching, regardless of whether steps.length happens to be 0.
    // 2026-07-29 (docs/sammy-build/49): shares countRawClauses() with the
    // earlier fast-path guard above (same reasoning — this hand-rolled regex
    // never counted `.`/`!`/`?`/`&` separators, so a period/exclamation/&
    // separated under-matched compound could undercount its own true clause
    // number here too, same bug class as the fast-path guard, just this
    // check happened to still catch most real cases because it also runs
    // whenever steps.length===0 or onlySoftGuard). Kept the two heuristics
    // sharing one implementation so they can't drift apart from each other
    // again the way this exact regex already had.
    const clauseCount = countRawClauses(resolvedMessage);
    const looksUnderMatched = clauseCount > 1 && steps.length < clauseCount;
    // Bare acknowledgements ("okay good", "nice", "great thanks") are social
    // feedback, not commands — found live (2026-07-11): "OKAY GOOD" right
    // after a successful screen-look reached the LLM intent extractor, which
    // answered with the robotic "Did you mean to give a command or just had a
    // general statement?" stub. Nothing kills the feeling of talking to
    // SOMEONE faster than a compliment being met with a form. Skip the intent
    // engine and let the brain respond like a person. ("done" is deliberately
    // NOT in this list — it can mean completing a focus/task elsewhere.)
    const ACK_WORD = '(?:ok(?:ay)?|k+|yeah?|yes|fine|good|nice|great|cool|super|perfect|awesome|excellent|amazing|thanks?|thank you|ty|tq|got it|understood|love it)';
    // Fillers ride along with acks constantly ("okay good now", "nice bro",
    // "cool man sammy") — eval battery caught "okay good now" slipping past
    // because "now" wasn't an ack word. Fillers alone don't make an ack.
    const ACK_FILLER = '(?:now|bro|man|dude|buddy|sammy|then|only|ra|da|anna)';
    const isPureAck = new RegExp(`^${ACK_WORD}(?:[\\s,!.]+(?:${ACK_WORD}|${ACK_FILLER})){0,4}[\\s,!.\u{1F44D}\u{1F525}\u{2764}\u{FE0F}\u{1F60A}]*$`, 'iu').test(message.trim());
    let smartStepsFound = false;
    // isMetaFeedback: complaints/questions about behavior never reach the
    // intent engine — its grounding filter checks WORDS ("whatsapp",
    // "screenshot"), and a "why can't you send screenshots to whatsapp"
    // question contains exactly those words without being a command.
    if (!mindForcesBrain && !bareTopicContinuation && !topicConflictDiscarded && !isPureAck && !isMetaFeedback(resolvedMessage) && (!steps.length || onlySoftGuard || looksUnderMatched) && looksLikeAction(resolvedMessage) && !wasRateLimited(storageKey)) {
      const intents = await extractIntents(resolvedMessage).catch(() => []);

      // Ambiguity beats guessing: if the model flags the command as unclear,
      // Sammy ASKS — never a random "volume set to 50%". But ONLY for
      // command-shaped messages. Eval battery (2026-07-11, 30-msg run) showed
      // clarify swallowing 8/30 messages — "what can you do", "be honest what
      // can you NOT do", "how should i plan tomorrow", "do you actually
      // remember things about me" — every identity/capability/advice question
      // died in a "could you please specify…" template instead of reaching
      // the brain, which answers all of these well. A clarify is only earned
      // when the user was clearly COMMANDING and the command is ambiguous.
      const looksCommandShaped = /^(open|launch|start|play|put|pause|stop|set|turn|type|write|press|hit|send|search|google|show|close|switch|lock|mute|unmute|raise|lower|increase|decrease|scroll|click|save|cancel|create|run|find|look up)\b/i.test(resolvedMessage.trim());
      const cl = intents.find(i => i.fn === 'clarify' && i.args?.question);
      if (cl && looksCommandShaped) {
        await logTurn(storageKey, message,cl.args.question, detectMood(message), false);
        return res.json({ type: 'clarify', ok: true, message: cl.args.question, reply: cl.args.question, source: 'brain' });
      }

      const smartSteps = [];
      for (const intent of intents) {
        if (intent.fn === 'add_schedule_task' || intent.fn === 'update_schedule_task') {
          const m = await handleScheduleIntent(intent, storageKey).catch(() => null);
          // { ok, message } contract (2026-08-25): legacy path pushes the
          // message text; a refusal still surfaces its text but is NOT counted
          // as a completed side step by callers reading sideOk below.
          if (m?.message) sideMsgs.push(m.message);
          if (m && m.ok === false) sideOk = false;
          continue;
        }
        if (intent.fn === 'send_whatsapp' && intent.args?.to) {
          pushEntity(storageKey, 'person', intent.args.to);
          if (intent.args.message) pushEntity(storageKey, 'message_text', intent.args.message);
        }
        // A question ("when is India's next T20 match") is a request for an
        // ANSWER, not a browser tab — found live (2026-07-11): the intent
        // engine mapped it to search_web and Sammy literally opened Google
        // instead of answering from the live-data context or honestly saying
        // it doesn't have that data. Questions fall through to the brain,
        // which has both. Explicit "search/google for X" phrasing still
        // passes — the user asked for a search by name there.
        if (intent.fn === 'search_web'
            && /^(when|what|who|where|why|how|which|is|are|was|were|did|does|do|will|can|has|have)\b/i.test(resolvedMessage.trim())
            && !/\b(search|google|look ?up|browse)\b/i.test(resolvedMessage)) {
          continue;
        }
        const cmd = intentToCommand(intent);
        if (cmd) {
          const detected = detectActions(cmd);
          // OUTCOME GATE ON LLM-EXTRACTED STEPS (2026-08-25, novel-task
          // evidence): intentToCommand() can rewrite "open hacker news" into
          // the noun-only command "tech news"; against a noun the selection
          // gate fails open and an informational capability executed while
          // nothing appeared on screen — reported as success. Every
          // LLM-sourced step is graded against the USER'S ORIGINAL MESSAGE,
          // where the verb still exists; outcome-rejected steps are dropped
          // here exactly as the deterministic table would have rejected them.
          const gated = detected.filter((det) => mayServe(det.action, message).ok);
          smartSteps.push(...gated);
        }
      }
      // GROUNDING FILTER — an LLM-extracted action must be anchored in words
      // the user actually typed. Eval battery round 1 (2026-07-11): "good
      // evening sammy" became a screen_look confirm, "will it rain tomorrow"
      // became a screen_look confirm, "motivate me like a friend" became
      // type_text (would have TYPED INTO whatever window had focus). Round 2,
      // AFTER adding grounding for those specific ids, found the hole: "thanks
      // man that helps" — pure gratitude, zero messaging words — hallucinated
      // a REAL whatsapp_send. The per-id patch pattern was right, coverage was
      // wrong. This now covers every action with a real-world side effect
      // (state-changing "act" tier, or "read" tier that still writes data
      // like save_fav_music/whatsapp_contact) — read-only informational
      // lookups (crypto/battery/tech_news/etc.) are left ungated since a
      // stray fetch has zero blast radius. An id with no entry here passes
      // through unchanged, so this can never regress an id nobody's hit yet.
      const INTENT_GROUNDING = {
        whatsapp_send: /\b(whatsapp|wa|message|msg|text|tell|dm)\b/i,
        whatsapp_contact: /\b(save|contact|whatsapp|wa|number)\b/i,
        send_message: /\b(send|message|msg|text|tell|whatsapp|email|mail)\b/i,
        save_fav_music: /\b(favou?rite|fav)\b/i,
        set_alarm: /\b(alarm|timer|remind|wake)\b/i,
        cancel_alarm: /\b(alarm|timer|cancel)\b/i,
        play_music: /\b(play|put on|song|music|track)\b/i,
        media_playpause: /\b(play|pause|resume|music|song|track)\b/i,
        media_next: /\b(next|skip|forward)\b/i,
        media_prev: /\b(prev|previous|back|last)\b/i,
        mute: /\b(mute|unmute|volume|sound)\b/i,
        volume_set: /\b(volume|sound|loud)\b/i,
        volume_dir: /\b(volume|sound|loud|quiet)\b/i,
        brightness: /\b(bright|dim)\b/i,
        fullscreen: /\bfull ?screen\b/i,
        win_minimize: /\bminimi[sz]e\b/i,
        win_maximize: /\bmaximi[sz]e\b/i,
        switch_app: /\b(switch|alt.?tab|change (app|window))\b/i,
        reopen_tab: /\b(reopen|undo close|tab)\b/i,
        shortcut: /\b(shortcut|ctrl|alt|shift key|hotkey)\b/i,
        scroll: /\bscroll\b/i,
        create_scene: /\bscene\b/i,
        delete_scene: /\bscene\b/i,
        run_scene: /\bscene\b/i,
        stream_search: /\b(search|find|watch)\b/i,
        open_url: /\b(open|go to|visit)\b/i,
        web_search: /\b(search|google|look ?up|find|browse)\b/i,
        open_app: /\b(open|launch|start|run|pull up|fire up|go to|visit)\b/i,
        open_file: /\b(open|file)\b/i,
        open_folder: /\b(open|folder)\b/i,
        screen_look: /\b(screen|monitor|display|looking at|look at (this|my|it))\b/i,
        type_text: /\b(type|write|fill|enter\s+["'a-z0-9])\b/i,
        press_key: /\b(press|hit|tap|key|enter|escape|esc|tab|space|arrow)\b/i,
        mouse_click: /\b(click|double[- ]?click)\b/i,
        show_desktop: /\b(desktop|minimi[sz]e)\b/i,
        screenshot: /\b(screen ?shot|capture|snap)\b/i,
        lock: /\b(lock)\b/i,
        sleep: /\b(sleep|hibernate)\b/i,
        close_window: /\b(close|quit|exit|kill)\b/i,
      };
      for (let i = smartSteps.length - 1; i >= 0; i--) {
        const ground = INTENT_GROUNDING[smartSteps[i].action.id];
        if (ground && !ground.test(resolvedMessage)) smartSteps.splice(i, 1);
      }
      // Real LLM-understood actions WIN over the soft guard; if the LLM found
      // nothing and the guard was all we had, keep the guard so it can teach.
      if (smartSteps.length) {
        // REPLACE, don't append, when the fast path under-matched (found live
        // 2026-07-11): "open google and type CAHTGPT and press enter" —
        // the regex fragments (type CAHTGPT, press enter) and the LLM's own
        // full plan (type chatgpt, press enter) both ran, so Enter fired
        // TWICE and the typo text got typed alongside the corrected one. The
        // LLM saw the WHOLE message; when it produced at least as many steps
        // as the fragments did, its plan IS the message and the fragments are
        // partial duplicates of the same clauses. Only fall back to appending
        // when the LLM plan is SMALLER than the fast path's (it understood
        // less, so the fragments still carry real commands the plan lacks).
        let merged = (onlySoftGuard || (looksUnderMatched && smartSteps.length >= steps.length))
          ? smartSteps
          : [...steps, ...smartSteps];
        // whatsapp_send opens WhatsApp itself (Start Menu search) as part of
        // finding the contact — an earlier fast-path open_app(whatsapp) step,
        // or the send_message honesty-guard stub (which only teaches the
        // syntax the real action now satisfies), from the same under-matched
        // message would just be redundant noise once the real send exists.
        if (merged.some(s => s.action.id === 'whatsapp_send')) {
          merged = merged.filter(s =>
            !(s.action.id === 'open_app' && /whatsapp/i.test(s.params?.name || ''))
            && s.action.id !== 'send_message'
          );
        }
        steps = merged;
        smartStepsFound = true;
      }
      // One message = one execution of any given action+params, no matter how
      // many detection paths matched it (found live: "see the screen and tell
      // what was there and summarize it" captured and vision-analyzed the
      // screen TWICE back to back). Exact-duplicate steps collapse to one.
      const seenSteps = new Set();
      steps = steps.filter(s => {
        const k = `${s.action.id}|${JSON.stringify(s.params ?? {})}`;
        if (seenSteps.has(k)) return false;
        seenSteps.add(k);
        return true;
      });
    }

    // A pending action is open and this turn produced nothing but the weak
    // teach-stub (or nothing at all) — no real new command was understood.
    // Reaffirm the pending action instead of running the teach-stub (which
    // would silently reopen the app and drop the pending confirmation) or
    // falling through to a brain that has no idea anything is waiting.
    // A genuine QUESTION ("what's the weather like") must still be answered
    // normally while a task sits pending, not get redirected into "still
    // waiting on your go-ahead" — found live: with a lock-screen confirm
    // pending, asking about the weather got swallowed by the reaffirmation
    // nag instead of answered, even though it has nothing to do with the
    // pending action. The pending task is untouched either way (state lives
    // in conversationState, not in this response) — a later "do it"/"cancel"
    // still resolves it correctly.
    const looksLikeQuestion = /\?\s*$/.test(message.trim())
      // "whats"/"hows" (colloquial, no apostrophe) needs its own alternative —
      // \b won't match inside "whats" as one token the way it would for "what's".
      || /^(what'?s|who'?s|hows?|when'?s|where'?s|why'?s|how|what|who|when|where|why|is|are|can|could|do|does|did|will|would|should)\b/i.test(message.trim());
    const noRealNewCommand = (!steps.length || onlySoftGuard) && !smartStepsFound;
    // The reaffirm nag may ONLY fire on short, command-shaped messages that
    // plausibly were an attempt to deal with the pending action. Eval battery
    // (2026-07-11): with a stale screen_look confirm pending, "im feeling low
    // today bro, nothing went right" / "thanks man that helps" / "i moved to
    // hyderabad recently" all got "Still waiting on your go-ahead…" — the
    // user opened up emotionally and got nagged about a screenshot. Personal
    // statements and feelings route to the brain like any conversation; the
    // pending task stays pending silently and "do it"/"cancel" still work.
    const firstPersonStatement = /\b(i|i'?m|im|my|me)\b/i.test(message.trim()) && !/^(open|play|set|send|type|press|show|close|search)\b/i.test(message.trim());
    const shortCommandish = message.trim().split(/\s+/).length <= 5 && !firstPersonStatement;
    if (pendingList.length && noRealNewCommand && !looksLikeQuestion && !topicConflictDiscarded && shortCommandish && looksLikeAction(resolvedMessage)) {
      const msg = pendingList.length === 1
        ? `Still waiting on your go-ahead: ${(pendingList[0].summary || '').replace(/^This needs a yes:\s*/, '')} — say "do it" to send, or "cancel".`
        : `Still waiting on ${pendingList.length} things: ${pendingList.map((t, i) => `${i + 1}) ${(t.summary || '').replace(/^This needs a yes:\s*/, '')}`).join('  ')} — say which one, or "cancel all".`;
      await logTurn(storageKey, message, msg, detectMood(message), false);
      return res.json({ type: 'confirm', ok: false, message: msg, source: 'hands' });
    }

    if (steps.length || sideMsgs.length) {
      const out = steps.length ? await runSteps(steps, confirm, storageKey) : { type: 'action', ok: true, message: '' };

      // A standalone (non-compound) "find X" that resolved to exactly ONE
      // file must be remembered as a "file" entity so a LATER bare "summarize
      // it" / "open it" can resolve against it, the same way "person"/
      // "location" entities already work for pronouns/weather follow-ups.
      // An AMBIGUOUS standalone search gets its own resumable pendingTask
      // (distinct from compound_task_disambiguation, which carries a whole
      // Task) so "the math one" / "2" still resolves it on the next turn.
      const searchResult = out.results?.find(r => r.id === 'search_files');
      if (searchResult?.ok && !searchResult.ambiguous && searchResult.candidates?.[0]) {
        pushEntity(storageKey, 'file', searchResult.candidates[0].name, { path: searchResult.candidates[0].path });
      } else if (searchResult?.ambiguous && searchResult.candidates?.length) {
        upsertPendingTask(storageKey, {
          actionId: 'file_disambiguation', steps: [],
          summary: searchResult.message,
          slots: { candidates: searchResult.candidates, originalMessage: message },
        });
      }

      // Carry forward ANY action still awaiting confirmation (not just
      // WhatsApp) so a later "do it" can complete it; amends the existing
      // pending task of the SAME action type in place (evolving task), or
      // adds a second, independent pending task if it's a different action —
      // never mixes the two. Clears the matching one once a real outcome
      // (sent, failed, or run for real) has happened.
      const actionId = steps[0]?.action?.id || null;
      if (out.type === 'confirm' && steps.length) {
        upsertPendingTask(storageKey, { actionId, steps, summary: out.message, slots: { rawText: message } });
      } else if (out.type !== 'confirm' && actionId) {
        const existing = getPendingTasks(storageKey).find(t => t.actionId === actionId);
        if (existing) clearPendingTask(storageKey, existing.id);
      }
      const message_ = [...sideMsgs, out.message].filter(Boolean).join(' ');
      // SILENT-BUBBLE GUARD (world training 2026-07-13): if the hands ran but
      // produced NO text (empty step message + no side messages), returning
      // {message: ''} paints a blank Sammy bubble — the single worst reply a
      // user can get. Fall through to the brain instead, which is guaranteed
      // non-empty; it sees the conversation and answers like a person.
      if (message_.trim()) {
        await logTurn(storageKey, message, message_, detectMood(message), false);
        // A refused schedule side-step degrades the whole reply's ok — the
        // message text still shows what happened (finding B5).
        return res.json({ ...out, ok: out.ok && sideOk, message: message_, source: 'hands' });
      }
    }
  } catch (handsErr) {
    // Real logging (2026-07-21 — this silent catch was hiding the actual
    // cause of a live, confusing bug: "SEND" fell through to the LLM brain,
    // which fabricated "Sent to MOM ✅", then contradicted itself with "my
    // hands can't send" a message later — both fully improvised, because
    // whatever really threw here was invisible. A silent catch across ~1200
    // lines of hands/routing logic (including every fix made tonight) means
    // ANY runtime error anywhere in that block was indistinguishable from
    // "nothing matched, fall through as normal" — this is what makes that
    // distinguishable from now on, without changing the actual fallback
    // behavior (still falls through to the brain, exactly as before).
    console.error('[hands] fell through to brain due to an error:', handsErr?.stack || handsErr);
  }

  // 2) BRAIN
  const mood = detectMood(message);
  let winDetected = false;
  try { analyzeMessage(message, { onWin: () => { winDetected = true; } }, storageKey); } catch { /* noop */ }

  // [MOOD:x] is a blind single-message keyword guess (core/analyzer.js), not a
  // verified fact — it has zero awareness of what was said earlier in the
  // conversation. Found live (2026-07-12): it tagged "what should i focus on
  // tonight" as [MOOD:motivated] (matched the word "focus" alone) and the LLM
  // asserted "you're motivated tonight!" back at a user who'd said two
  // messages earlier they were feeling low. Label it as a hint, not fact, so
  // real conversation history — which the LLM can actually see — wins any
  // conflict instead of a decontextualized keyword match.
  const moodTag = mood ? ` [rough keyword-guess mood, IGNORE if it conflicts with what they actually said: ${mood}]` : '';
  // buildPrompt() assembles the whole system prompt: memory, goals, live data,
  // recall, schedule, world state. It is the last large block on the reply path
  // and, like the context assembly above, was entirely outside every measured
  // boundary — which is how 81s of real requests produced 11s of attributed
  // phases on the first honest measurement.
  const { prompt, groundingNote } = await latMeasure(LAT.RETRIEVAL, () => buildPrompt(message, storageKey, profile, history, userLoc), 'build-prompt');

  // ── CONTEXT BUDGET (architecture §50, wired 2026-08-23) ──────────────────
  // THE BUG THIS FIXES, measured on real requests rather than inferred: every
  // LLM turn was taking 9–13 seconds while the deterministic path took
  // 200–900ms, and the server log showed why — the Groq ladder was returning
  // `groq_413` (payload too large) on key after key before finally falling
  // through to Gemini. So the latency was not model slowness at all; it was
  // Sammy burning its whole key pool on requests that could never be accepted,
  // then paying a second provider's full round trip.
  //
  // core/tokenizer.js was built for exactly this and had never been wired to
  // the one place it mattered. fitToBudget drops WHOLE low-priority sections in
  // a defined order rather than truncating from one end, and history is trimmed
  // oldest-first rather than dropped, so what survives is coherent.
  //
  // SAFETY: `instructions` and `userMessage` are structurally undroppable —
  // the budget can never save tokens by removing the rules or the question.
  // That is enforced inside fitToBudget, not by convention here.
  // Budgeted against the PROVIDER's real per-request allowance, not the model's
  // context window. Groq's free tier binds at 8,000 tokens per minute per key;
  // the 128k window never rejected anything and never would have. Reply space
  // (1,400 = MAX_TOKENS in core/ai.js) comes out of the same allowance.
  const budget = inputBudgetFor(process.env.GROQ_MODEL || 'openai/gpt-oss-120b', 1400, 'groq');
  const fitted = fitToBudget({
    instructions: prompt,
    history,
    userMessage: message + moodTag,
    ...(groundingNote ? { worldState: groundingNote } : {}),
  }, budget);
  if (fitted.dropped.length || fitted.trimmed.length) {
    console.log(`[context] ~${fitted.estimated} tok (budget ${budget})`
      + (fitted.dropped.length ? ` · dropped: ${fitted.dropped.join(',')}` : '')
      + (fitted.trimmed.length ? ` · trimmed: ${fitted.trimmed.join(',')}` : ''));
  }
  const fittedHistory = Array.isArray(fitted.sections.history) ? fitted.sections.history : [];
  const fittedGrounding = fitted.sections.worldState || null;

  const messages = [
    { role: 'system', content: fitted.sections.instructions },
    ...fittedHistory,
    // A grounding reminder placed right next to the actual question outweighs
    // stale numbers sitting earlier in conversation history — a system-prompt
    // fact alone can lose to more recent (but outdated) history text.
    ...(fittedGrounding ? [{ role: 'system', content: fittedGrounding }] : []),
    { role: 'user', content: fitted.sections.userMessage },
  ];
  // Token accounting for §50, attributed to this user. Measured from what is
  // actually sent, not estimated from the message alone.
  try { recordUsage(storageKey, { inputTokens: estimateMessages(messages) }); } catch { /* never blocks a reply */ }

  const wantStream = req.query.stream === '1' || (req.headers.accept || '').includes('text/event-stream') || req.body?.stream === true;

  if (wantStream) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    let reply = '';
    let src = 'brain';
    let streamBroken = false; // iterator threw MID-stream: partial answer already delivered
    try {
      for await (const token of streamSammy(messages, (s) => { src = s; }, storageKey)) {
        reply += token;
        res.write(`data: ${JSON.stringify({ token })}\n\n`);
      }
    } catch {
      streamBroken = !!reply; // tokens already shipped = truncation, not silence
      try {
        if (!reply) { reply = await completeModel('FAST', messages, { onToken: (s) => { src = s; }, storageKey }); res.write(`data: ${JSON.stringify({ token: reply })}\n\n`); }
      } catch { /* both brain paths down — fallback text below still gets streamed */ }
    }
    // THE SILENT-REPLY BUG (reported live 2026-07-12: five messages in a row
    // got NO response at all during a rate-limit window): when the stream
    // yielded zero tokens, this fallback text was assigned to `reply` — which
    // only feeds logTurn below — but was never WRITTEN to the stream, so the
    // user saw dead air. If nothing was streamed, stream the fallback too.
    reply = reply.trim();
    let syntheticReply = false; // fallback/truncation text is NOT Sammy's real answer
    if (!reply) {
      reply = "Brain's catching its breath (too many messages too fast) — give me a few seconds and hit me again.";
      syntheticReply = true;
      res.write(`data: ${JSON.stringify({ token: reply })}\n\n`);
    }
    // TRUNCATION HONESTY (2026-08-25, forensic finding B7): a stream that died
    // halfway used to be terminated with a normal `done` event — the user
    // received a half-answer indistinguishable from a complete one, and the
    // fragment was then extracted into long-term memory as Sammy's actual
    // words. The client now gets an explicit cut-off marker, and synthetic /
    // broken replies never feed memory extraction.
    if (streamBroken) {
      const marker = '\n\n⚠️ Got cut off mid-reply — say "continue" and I\'ll pick it up.';
      res.write(`data: ${JSON.stringify({ token: marker })}\n\n`);
      reply += marker;
      syntheticReply = true;
    }
    res.write(`data: ${JSON.stringify({ done: true, win: winDetected, mood, source: src })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
    await logTurn(storageKey, message, reply, mood, winDetected);
    if (!syntheticReply && src !== 'ratelimited' && src !== 'error') {
      try { extractAndSave(storageKey, message, reply); } catch { /* never blocks chat */ }
      try { await indexTurn(storageKey, message, reply); } catch { /* recall optional */ }
    }
    return;
  }

  // JSON (non-streaming)
  let reply = '';
  let src = 'brain';
  try { reply = await completeModel('FAST', messages, { onToken: (s) => { src = s; }, storageKey }); } catch { reply = ''; }
  reply = (reply || '').trim();
  // Same honesty contract as the streaming branch above: a dead brain must not
  // have its apology stored as this account's latest wisdom (finding B7).
  const syntheticReply = !reply || src === 'ratelimited' || src === 'error';
  if (!reply) reply = "Brain's catching its breath (too many messages too fast) — give me a few seconds and hit me again.";
  await logTurn(storageKey, message, reply, mood, winDetected);
  // BUG FIX (found 2026-07-08 while wiring recall.js's per-user scoping): this
  // call was `extractAndSave(message, reply)` — missing storageKey entirely,
  // so every argument shifted over (storageKey became the user's message text,
  // sammyReply was undefined) and auto-memory extraction silently no-op'd/
  // misfired on every non-streaming chat reply. Unrelated to multi-user scoping
  // but found in the same code and just as real.
  if (!syntheticReply) {
    try { extractAndSave(storageKey, message, reply); } catch { /* never blocks chat */ }
    try { await indexTurn(storageKey, message, reply); } catch { /* recall optional */ }
  }
  res.json({ type: 'chat', reply, mood, win: winDetected, source: src });
});

// GET /api/briefing — everything the morning dashboard needs.
app.get('/api/briefing', async (req, res) => {
  try {
    const storageKey = storageKeyForCtx(req.ctx);
    const profile = await profileFor(req.ctx);
    const userLoc = await resolveUserLocation(req.ctx, profile);
    const live = await getLiveData(false, userLoc.loc, userLoc.city);
    const h = new Date().getHours();
    const greet = h < 12 ? 'Morning' : h < 17 ? 'Afternoon' : h < 21 ? 'Evening' : 'Hey';
    const goals = ((await getActiveGoals?.(storageKey)) || []).slice(0, 5);
    // Smart focus atom: overdue → due-today → due-soon → guardian alert → nearest
    // deadline → top goal. Far richer than "just the first goal" (Phase 4 engine).
    let focus = null; try { focus = await ensureFocus?.(storageKey); } catch { /* optional */ }
    // On-this-day (2026-07-24) — a real, citable "in history" line for the
    // briefing, straight from Wikipedia's keyless feed (never invented).
    // Best-effort: a slow/failed fetch just omits it, never blocks the briefing.
    let onThisDay = []; try { onThisDay = await getOnThisDay(3); } catch { /* optional */ }
    res.json({
      name: userLoc.name,
      city: userLoc.city,
      time: new Date().toISOString(),
      greeting: `${greet} ${userLoc.name}.`,
      weather: live.weather,
      airQuality: live.airQuality || null, // real AQI for the dashboard header, null when no coords
      clothes: clothesRec(live.weather),
      briefingPrefs: (await getUserStore(storageKey, 'briefing-prefs')) || { order: BRIEFING_DEFAULT_ORDER, interests: {} },
      news: live.news,
      aiNews: live.aiNews,
      onThisDay,
      goals,
      quote: getDailyQuote(),
      todaysFocus: focus?.text || goals[0]?.text || null,
      focusWhy: focus?.why || null,
      focusDone: !!focus?.done,
      continueYesterday: await buildContinueYesterday(storageKey),
    });
  } catch (e) {
    res.status(500).json({ error: 'briefing_failed', detail: e.message });
  }
});

// ── PROACTIVE — Sammy leads instead of only responding ───────────────────────
// GET /api/proactive/nudge — smart, time+pattern-aware nudge (focus prompt, guardian
// alert, peak-hour reminder, evening reflection invite). Dashboard polls this.
app.get('/api/proactive/nudge', async (req, res) => {
  let nudge = null; try { nudge = await getProactiveNudge?.(storageKeyForCtx(req.ctx)); } catch { /* never blocks */ }
  res.json({ nudge });
});
// GET/POST /api/proactive/mode — read/set the user's nudge preference
// ('quiet' mutes everything but urgent guardian alerts and is now the
// DEFAULT — 2026-07-28 fix, see insights/proactiveEngine.js's
// getProactiveMode() — 'balanced' surfaces occasional nudges, 'active' more).
// Found via audit: the scorer and nudge generator already read this
// preference, but nothing could ever WRITE it — there was no way for a user
// to actually mute proactive nudges. public/index.html's Settings > Trust
// panel now exposes this GET/POST pair directly (2026-07-28).
app.get('/api/proactive/mode', async (req, res) => {
  try { res.json({ mode: await getProactiveMode(storageKeyForCtx(req.ctx)) }); }
  catch (e) { res.status(500).json({ error: 'mode_read_failed', detail: String(e.message) }); }
});
app.post('/api/proactive/mode', async (req, res) => {
  const mode = (req.body?.mode || '').toString().trim();
  try { res.json({ ok: true, mode: await setProactiveMode(storageKeyForCtx(req.ctx), mode) }); }
  catch (e) { res.status(400).json({ error: 'invalid_mode', detail: String(e.message) }); }
});
// POST /api/focus  { text? }  — set today's ONE thing, or auto-pick if no text.
app.post('/api/focus', async (req, res) => {
  const text = (req.body?.text || '').toString().trim();
  const storageKey = storageKeyForCtx(req.ctx);
  try {
    const focus = text ? await setFocus?.(storageKey, text, 'manual', true) : await ensureFocus?.(storageKey);
    res.json({ ok: true, focus });
  } catch (e) { res.status(500).json({ error: 'focus_failed', detail: String(e.message) }); }
});
// POST /api/focus/done — mark today's focus complete.
app.post('/api/focus/done', async (req, res) => {
  try { res.json({ ok: true, focus: await completeFocus?.(storageKeyForCtx(req.ctx)) }); }
  catch (e) { res.status(500).json({ error: 'focus_done_failed', detail: String(e.message) }); }
});
// GET /api/reflection/evening — the honest end-of-day read (wins, mood, streak).
app.get('/api/reflection/evening', async (req, res) => {
  // Found live (guardian audit): missing storageKey arg AND missing await —
  // eveningReflection(storageKey, profile) is async, so this always returned
  // a stringified Promise instead of the actual reflection text, and always
  // read whatever the LOCAL install's default storageKey was regardless of
  // which account actually asked.
  try {
    const storageKey = storageKeyForCtx(req.ctx);
    const text = await eveningReflection?.(storageKey, await profileFor(req.ctx));
    res.json({ text: text || '' });
  }
  catch (e) { res.status(500).json({ error: 'reflection_failed', detail: String(e.message) }); }
});

// POST /api/location { lat, long, city?, country? } — the browser's precise
// geolocation. Overrides IP guess; weather/news re-key to it immediately. Auto-
// updates as the user moves (client re-posts on significant change) — no confirm.
app.post('/api/location', async (req, res) => {
  const b = req.body || {};
  if (typeof b.lat !== 'number' || typeof b.long !== 'number') return res.status(400).json({ error: 'lat/long required' });
  // Found live (2026-07-08 audit): this route used to mutate the process-global
  // USER_LOC directly regardless of caller — in hosted mode, Alice's browser
  // geolocation would silently overwrite Bob's location for every account on
  // the same process. Must go through the SAME per-storageKey resolve/write
  // path /api/chat already uses.
  const profile = await profileFor(req.ctx).catch(() => null);
  const current = await resolveUserLocation(req.ctx, profile).catch(() => ({ loc: null }));
  const updated = await setUserLocFor(req.ctx, {
    lat: b.lat, long: b.long,
    city: b.city || current.loc?.city || '',
    country: b.country || current.loc?.country || '',
    countryCode: b.countryCode || current.loc?.countryCode || '',
  }, 'browser');
  getLiveData(true, updated, updated.city).catch(() => {}); // refresh THIS location's cache entry in bg
  res.json({ ok: true, location: updated });
});

// GET /api/crypto  ·  GET /api/news  ·  GET /api/sports — all served from the
// SHARED cache (see live/liveData.js); no user request hits an API directly.
// GET /api/stock?q=tata+motors — real Yahoo quote (keyless), shared 3-min cache.
app.get('/api/stock', async (req, res) => {
  const q = (req.query.q || '').toString().trim();
  if (!q) return res.status(400).json({ error: 'q required (ticker or company name)' });
  try {
    const stock = await getStock(q);
    if (!stock) return res.status(404).json({ error: 'not_found', q });
    res.json({ stock });
  } catch (e) { res.status(500).json({ error: 'stock_failed', detail: e.message }); }
});
app.get('/api/crypto', async (req, res) => {
  try { res.json({ crypto: await getCrypto(req.query.ids || undefined) }); }
  catch (e) { res.status(500).json({ error: 'crypto_failed', detail: e.message }); }
});
app.get('/api/news', async (req, res) => {
  // Found live (2026-07-08 audit): read the global USER_LOC directly — in
  // hosted mode this served every account whichever country the global
  // happened to hold most recently (Alice updates location, Bob's next call
  // gets Alice's country). Resolve per-request like /api/chat does.
  try {
    const profile = await profileFor(req.ctx).catch(() => null);
    const userLoc = await resolveUserLocation(req.ctx, profile).catch(() => ({ loc: null }));
    const news = await getNewsCached(userLoc.loc?.countryCode || 'IN');
    res.json({ news: news || [], keyed: !!process.env.CURRENTS_API_KEY });
  } catch (e) { res.status(500).json({ error: 'news_failed', detail: e.message }); }
});
app.get('/api/sports', async (_req, res) => {
  try { const sports = await getSports(); res.json({ sports: sports || [], keyed: !!process.env.API_SPORTS_KEY }); }
  catch (e) { res.status(500).json({ error: 'sports_failed', detail: e.message }); }
});
app.get('/api/cricket', async (_req, res) => {
  try { const cricket = await getCricket(); res.json({ cricket: cricket || [], keyed: !!process.env.SPORTMONKS_API_KEY }); }
  catch (e) { res.status(500).json({ error: 'cricket_failed', detail: e.message }); }
});

// GET /api/live-data — weather, news, AI news, cricket, github (markets: honest null).
app.get('/api/live-data', async (req, res) => {
  try { res.json(await getLiveData(req.query.force === '1')); }
  catch (e) { res.status(500).json({ error: 'live_data_failed', detail: e.message }); }
});

// POST /api/action  { command, confirm?: bool } — explicit laptop control.
app.post('/api/action', async (req, res) => {
  const command = (req.body?.command || '').toString().trim();
  const confirm = !!req.body?.confirm;
  if (!command) return res.status(400).json({ error: 'command required' });
  const steps = detectActions(command);
  if (!steps.length) {
    return res.json({ type: 'none', ok: false, message: "That didn't parse as a laptop command. Try 'open chrome', 'set volume to 30', 'study mode'.", capabilities: agentCapabilities() });
  }
  try { res.json(await runSteps(steps, confirm, storageKeyForCtx(req.ctx))); }
  catch (e) { res.status(500).json({ error: 'action_failed', detail: e.message }); }
});

// POST /api/permissions/grant  { actionId, scope: 'once'|'session'|'always' }
app.post('/api/permissions/grant', async (req, res) => {
  const actionId = (req.body?.actionId || '').toString().trim();
  const scope = (req.body?.scope || 'always').toString();
  if (!actionId) return res.status(400).json({ error: 'actionId required' });
  try { res.json({ ok: true, ...(await grantPermission(storageKeyForCtx(req.ctx), actionId, scope)) }); }
  catch (e) { res.status(400).json({ error: 'grant_failed', detail: e.message }); }
});
app.post('/api/permissions/revoke', async (req, res) => {
  const actionId = (req.body?.actionId || '').toString().trim();
  if (!actionId) return res.status(400).json({ error: 'actionId required' });
  try { res.json(await revokePermission(storageKeyForCtx(req.ctx), actionId)); }
  catch (e) { res.status(500).json({ error: 'revoke_failed', detail: e.message }); }
});
app.get('/api/permissions', async (req, res) => {
  try { res.json({ grants: await listGrants(storageKeyForCtx(req.ctx)) }); }
  catch (e) { res.status(500).json({ error: 'list_failed', detail: e.message }); }
});

// ── Task runtime (scaffolding only — see core/taskRuntime.js for honest scope)
app.post('/api/tasks', async (req, res) => {
  const objective = (req.body?.objective || '').toString().trim();
  if (!objective) return res.status(400).json({ error: 'objective required' });
  try { res.json({ ok: true, task: await createTask(storageKeyForCtx(req.ctx), objective, req.body?.context || {}) }); }
  catch (e) { res.status(500).json({ error: 'task_create_failed', detail: e.message }); }
});
app.get('/api/tasks', async (req, res) => {
  try { res.json({ tasks: await listTasks(storageKeyForCtx(req.ctx), req.query.status || null) }); }
  catch (e) { res.status(500).json({ error: 'task_list_failed', detail: e.message }); }
});
app.get('/api/tasks/:id', async (req, res) => {
  try {
    const task = await getTask(storageKeyForCtx(req.ctx), req.params.id);
    if (!task) return res.status(404).json({ error: 'not_found' });
    res.json({ task });
  } catch (e) { res.status(500).json({ error: 'task_get_failed', detail: e.message }); }
});
app.post('/api/tasks/:id/transition', async (req, res) => {
  const status = (req.body?.status || '').toString();
  try {
    const result = await transitionTask(storageKeyForCtx(req.ctx), req.params.id, status, req.body || {});
    res.status(result.ok ? 200 : 409).json(result);
  } catch (e) { res.status(500).json({ error: 'task_transition_failed', detail: e.message }); }
});
app.post('/api/tasks/:id/cancel', async (req, res) => {
  try { const sk = storageKeyForCtx(req.ctx); cancelActiveMission(sk, req.body?.reason || 'task_cancelled'); res.json(await cancelTask(sk, req.params.id, req.body?.reason)); }
  catch (e) { res.status(500).json({ error: 'task_cancel_failed', detail: e.message }); }
});

// GET /api/memory — what Sammy knows (safe to show the user).
app.get('/api/memory', async (req, res) => {
  try {
    const storageKey = storageKeyForCtx(req.ctx);
    const profile = await profileFor(req.ctx);
    const mem = await loadAllMemory(storageKey);
    res.json({
      profile: {
        name: profile.name, city: storageKey === LOCAL_STORAGE_KEY ? USER_CITY : profile.city, age: profile.age,
        about: profile.about, dream: profile.dream, shipDate: profile.ship_date,
      },
      people: mem.people || {},
      goals: (await getActiveGoals?.(storageKey)) || [],
      facts: ((await getLearnedFacts?.(storageKey)) || []).slice(-50),
      promises: (await getPendingPromises?.(storageKey)) || [],
    });
  } catch (e) {
    res.status(500).json({ error: 'memory_failed', detail: e.message });
  }
});

// GET /api/trust/activity — Sammy Book Part T: "What Sammy did and why".
// Real turns from memory/sessionLogger.js's getSessionLogs, not a summary or
// a guess — the exact user message, Sammy's real reply, and when, for the
// last N days. Same storageKey-scoping rule as every other personal-data
// route in this file.
app.get('/api/trust/activity', async (req, res) => {
  try {
    const storageKey = storageKeyForCtx(req.ctx);
    const days = Math.max(1, Math.min(30, parseInt(req.query.days, 10) || 7));
    const logs = await getSessionLogs(storageKey, days);
    res.json({ entries: logs.slice(-200).reverse() }); // most recent first, capped
  } catch (e) {
    res.status(500).json({ error: 'activity_failed', detail: e.message });
  }
});

// GET /api/audit — the real audit trail (architecture §26, exposed 2026-08-22).
//
// core/auditLog.js was complete and correct but had ZERO call sites — its own
// header referred to "the try/catch at every call site in server.js" and there
// were none. It is now written from callAction()'s policy decision point, which
// records EVERY decision: blocked, confirm-requested, dispatched, executed —
// with the real result and verification state, never a fabricated one.
//
// This endpoint is what makes it useful rather than merely present: §26 and §40
// both require that a user can see what Sammy actually did and why. Strictly
// scoped to the CALLER's own storage key — an audit log that can be read across
// tenants is a data-leak surface, not a security feature.
app.get('/api/audit', async (req, res) => {
  try {
    const storageKey = storageKeyForCtx(req.ctx);
    const limit = Math.max(1, Math.min(200, parseInt(req.query.limit, 10) || 50));
    const events = await getAuditEvents(storageKey, limit);
    res.json({ events, count: events.length });
  } catch (e) {
    res.status(500).json({ error: 'audit_failed', detail: String(e.message) });
  }
});

// GET /api/capability-inventory — what Sammy can ACTUALLY do, from the
// registry itself (architecture §7/§40, added 2026-08-22).
//
// Distinct from /api/capabilities, which answers "what can this PLATFORM do"
// (web vs windows). This answers "what capability CLASSES are registered, what
// do they require, where are their honest limits, and which of them can
// independently verify their own outcome". Derived from the live registry
// rather than written prose, so it cannot drift into claiming something that
// is not registered — the capability-self-description failure this codebase
// has already hit twice (the coding engine and the research capability were
// both being denied while genuinely implemented).
app.get('/api/capability-inventory', async (_req, res) => {
  try {
    const inventory = capabilityInventory();
    res.json({
      count: inventory.length,
      verifiable: inventory.filter((c) => c.hasVerification).length,
      capabilities: inventory,
    });
  } catch (e) {
    res.status(500).json({ error: 'inventory_failed', detail: String(e.message) });
  }
});

// GET /api/environment — what THIS machine can actually do (architecture 3).
// Every entry is established by a real check against the running machine, never
// inferred from configuration. The five states distinguish 'install it and I
// can' (UNAVAILABLE) from 'not on this kind of machine' (ENVIRONMENT_BLOCKED),
// which is the difference between a fixable gap and an honest limit.
app.get('/api/environment', async (req, res) => {
  try {
    const report = await discoverCapabilities({ fresh: req.query.fresh === '1' });
    res.json(report);
  } catch (e) {
    res.status(500).json({ error: 'environment_failed', detail: String(e.message).slice(0, 200) });
  }
});

// GET /api/missions — durable mission records for this user (architecture §F).
// Scoped strictly to the caller; missions are user data and are isolated
// exactly like memory.
app.get('/api/missions', async (req, res) => {
  try {
    const storageKey = storageKeyForCtx(req.ctx);
    const limit = Math.max(1, Math.min(50, parseInt(req.query.limit, 10) || 20));
    const missions = await listMissions(storageKey, { status: req.query.status || null, limit });
    res.json({ count: missions.length, missions });
  } catch (e) {
    res.status(500).json({ error: 'missions_failed', detail: String(e.message).slice(0, 200) });
  }
});

// GET /api/missions/resumable — what survived a restart, and what Sammy
// intends to do about each one.
//
// The `plan` on each row is the honest part: a mission interrupted mid-step is
// genuinely ambiguous, because the step may have completed on the machine while
// the record of its completion was lost. planResume() answers 'resume' only
// when re-running is harmless, and 'ask' whenever it is not — including when
// the step's effect class is unknown, which fails closed.
app.get('/api/missions/resumable', async (req, res) => {
  try {
    const storageKey = storageKeyForCtx(req.ctx);
    const missions = await findResumable(storageKey);
    res.json({
      count: missions.length,
      missions: missions.map((m) => ({
        missionId: m.missionId, goal: m.goal, status: m.status,
        currentStep: m.currentStep, totalSteps: m.plan?.length || 0,
        updatedAt: m.updatedAt,
        plan: planResume(m),
      })),
    });
  } catch (e) {
    res.status(500).json({ error: 'resumable_failed', detail: String(e.message).slice(0, 200) });
  }
});

// GET /api/vuor — Verified User Outcome Rate (architecture §37).
//
// The contract's single headline metric, and until 2026-08-22 it measured
// nothing: agent/vuor.js was written against the goal-graph shape that almost
// nothing in the live path reaches, so its own note that every prior report's
// "VUOR: not measured" was literally true remained true after it was written.
// runSteps() now records every real run, mapping its three-state verification
// straight onto VUOR's three-state verdict.
//
// A route by this name existed ONLY in dist-sammy/server.js — the hand-edited
// build artifact — and never in source. Restored here properly, against a
// recorder that is actually fed.
//
// DECLINED runs are excluded from the denominator on purpose: a refusal
// (policy said no, confirmation needed, nothing could do it) is a product gap,
// not an execution failure, and folding the two together would make the metric
// punish the safety layer for working correctly.
app.get('/api/vuor', async (req, res) => {
  try {
    const storageKey = storageKeyForCtx(req.ctx);
    const windowSize = Math.max(10, Math.min(500, parseInt(req.query.window, 10) || 100));
    const [summary, recent] = await Promise.all([
      computeVUOR(storageKey, windowSize),
      getMissionRecords(storageKey, Math.max(1, Math.min(50, parseInt(req.query.limit, 10) || 10))),
    ]);
    res.json({ ...summary, windowSize, recent });
  } catch (e) {
    res.status(500).json({ error: 'vuor_failed', detail: String(e.message).slice(0, 200) });
  }
});

// GET /api/usage — this session's token accounting (architecture §50).
// Operational, in-memory, per-user; deliberately not persisted (see
// core/tokenizer.js for why keeping a permanent record of how much someone
// talks to Sammy is the wrong default).
app.get('/api/usage', async (req, res) => {
  try {
    res.json(getUsage(storageKeyForCtx(req.ctx)));
  } catch (e) {
    res.status(500).json({ error: 'usage_failed', detail: String(e.message) });
  }
});

// POST /api/session/update  { current_project, next_step, work_minutes|add_minutes, mood_score, wins }
// Powers "Continue Yesterday". Saves to today's working state.
app.post('/api/session/update', async (req, res) => {
  const storageKey = storageKeyForCtx(req.ctx);
  const b = req.body || {};
  const patch = {};
  for (const k of ['current_project', 'next_step', 'work_minutes', 'add_minutes', 'mood_score', 'wins_today', 'food_logged']) {
    if (b[k] !== undefined) patch[k] = b[k];
  }
  if (!Object.keys(patch).length) return res.status(400).json({ error: 'nothing to update' });
  res.json({ ok: true, today: await updateToday(storageKey, patch) });
});

// GET /api/session — today's saved state + the Continue Yesterday recap.
app.get('/api/session', async (req, res) => {
  const storageKey = storageKeyForCtx(req.ctx);
  res.json({ today: await getDay(storageKey), continueYesterday: await buildContinueYesterday(storageKey) });
});

// ── PROFILE + ONBOARDING — every user gets THEIR OWN Sammy ───────────────────
// A brand-new user (onboarded !== true) is walked through a short, warm interview
// on first login; their answers set up their profile, first goal, and the facts
// that make Sammy personal. Nothing here is invented — it's exactly what they say.
app.get('/api/profile', async (req, res) => {
  const storageKey = storageKeyForCtx(req.ctx);
  const p = await profileFor(req.ctx);
  res.json({ profile: p, needsOnboarding: await needsOnboarding(storageKey) });
});

// Local-install-only side effect: mutate the shared cached profile + display
// name/city in place so personalization takes effect live (no restart). Keys
// off the STORAGE seam, not authMode — on a local install the logged-in person
// IS the local user (one continuous Sammy), so their edits still apply here;
// only a hosted account namespace must never bleed into local state.
function applyLocalProfileSideEffects(ctx, p) {
  if (storageKeyForCtx(ctx) !== LOCAL_STORAGE_KEY) return;
  Object.assign(LOCAL_PROFILE, p);
  if (p.name) USER_NAME = p.name;
  if (p.city) USER_CITY = p.city;
}

// POST /api/onboarding — save the first-login interview. All fields optional; we
// store only what the user actually gives us.
app.post('/api/onboarding', async (req, res) => {
  const b = req.body || {};
  const s = (v) => (typeof v === 'string' ? v.trim() : '');
  const storageKey = storageKeyForCtx(req.ctx);
  try {
    const p = await profileFor(req.ctx);
    if (s(b.name)) p.name = s(b.name);
    if (s(b.companion_name)) p.companion_name = s(b.companion_name);
    if (s(b.about)) p.about = s(b.about);
    if (s(b.dream)) p.dream = s(b.dream);
    if (s(b.ship_date)) p.ship_date = s(b.ship_date);
    if (s(b.city)) p.city = s(b.city);
    if (s(b.vision)) p.vision = { ...(p.vision || {}), scene: s(b.vision) };
    p.build_start = p.build_start || new Date().toISOString().slice(0, 10);
    // ONBOARDING FLAG IS EARNED (2026-08-26, new-user simulation): this legacy
    // form-save used to flip onboarded=true even for an EMPTY body — a brand-
    // new identity that merely touched the endpoint looked fully onboarded,
    // and the adaptive interview never ran for them. Only real answers count.
    const gaveAnything = [b.name, b.companion_name, b.about, b.dream, b.city, b.vision].some((v) => s(v));
    if (gaveAnything) p.onboarded = true;
    await saveProfile(storageKey, p);
    applyLocalProfileSideEffects(req.ctx, p);

    // Turn the richer answers into real memory so Sammy KNOWS them from turn one.
    try { if (s(b.main_goal)) await addGoal(storageKey, s(b.main_goal)); } catch { /* optional */ }
    const facts = [];
    if (s(b.about)) facts.push(`Working on: ${s(b.about)}`);
    if (s(b.people)) facts.push(`People who matter: ${s(b.people)}`);
    if (s(b.routine)) facts.push(`Daily routine: ${s(b.routine)}`);
    if (s(b.music)) facts.push(`Loves: ${s(b.music)}`);
    for (const f of facts) { try { await saveFact(storageKey, f); } catch { /* optional */ } }

    const cn = p.companion_name || 'Sammy';
    const greeting = `Alright ${p.name || 'friend'} — I'm ${cn}, and from now on I'm yours. `
      + (s(b.main_goal) ? `I've locked in your goal: "${s(b.main_goal)}". ` : '')
      + `Everything you tell me stays on your machine. Let's get to work. 🔥`;
    res.json({ ok: true, profile: p, greeting });
  } catch (e) {
    res.status(500).json({ error: 'onboarding_failed', detail: String(e.message) });
  }
});

// POST /api/onboarding/reply — drive the ADAPTIVE interview. The client sends the
// conversation so far; Sammy returns his next line (adapted to their answers), any
// structured facts pulled from their last answer, and whether the interview is done.
app.post('/api/onboarding/reply', async (req, res) => {
  const history = Array.isArray(req.body?.history) ? req.body.history : [];
  try {
    // `known` is the accumulated fact set (2026-08-22). The interview used to
    // re-derive what it already knew from the transcript on every turn, which
    // is exactly the job models are unreliable at — and re-asking someone
    // their name is the single worst thing a first-run can do. The engine now
    // tracks coverage deterministically; the client echoes `known` back each
    // turn, and it is also kept server-side below so a client that doesn't
    // (or a page refresh mid-interview) still never loses progress.
    const sk = storageKeyForCtx(req.ctx);
    const clientKnown = (req.body?.known && typeof req.body.known === 'object') ? req.body.known : null;
    const stored = clientKnown || (await getUserStore(sk, 'onboarding-known').catch(() => null)) || {};
    const step = await nextOnboardingStep(history, sk, stored);
    // Persist immediately so an interrupted interview resumes where it stopped
    // rather than starting over.
    setUserStore(sk, 'onboarding-known', step.known).catch(() => {});
    res.json(step);
  } catch (e) {
    res.status(500).json({ error: 'onboarding_reply_failed', detail: String(e.message) });
  }
});

// POST /api/onboarding/save — persist everything the adaptive interview learned:
// profile fields + a real goal + personality facts. This is where a fresh user
// becomes THEIR own Sammy. Accepts the accumulated `extract` object.
app.post('/api/onboarding/save', async (req, res) => {
  const b = req.body || {};
  const s = (v) => (typeof v === 'string' ? v.trim() : '');
  const storageKey = storageKeyForCtx(req.ctx);
  try {
    const p = await profileFor(req.ctx);
    if (s(b.name)) p.name = s(b.name);
    if (s(b.companion_name)) p.companion_name = s(b.companion_name);
    if (s(b.city)) p.city = s(b.city);
    if (s(b.about)) p.about = s(b.about);
    if (s(b.goal)) p.dream = p.dream || s(b.goal);
    // ADAPTIVE INTERVIEW MERGE (2026-08-26, new-user simulation): the /reply
    // flow accumulates a `known` object server-side; when the client completes
    // onboarding it may only forward that object. Its core fields now reach
    // the profile even if the UI forgot to map them — an interviewed name must
    // never be lost because the caller shaped the payload differently.
    const known = (b.known && typeof b.known === 'object') ? b.known : {};
    if (!s(b.name) && s(known.name)) p.name = s(known.name);
    if (!s(b.city) && s(known.city)) p.city = s(known.city);
    if (!s(b.about) && s(known.about)) p.about = s(known.about);
    if (!s(b.goal) && s(known.main_goal || known.goal)) p.dream = p.dream || s(known.main_goal || known.goal);
    p.build_start = p.build_start || new Date().toISOString().slice(0, 10);
    p.onboarded = true;
    await saveProfile(storageKey, p);
    applyLocalProfileSideEffects(req.ctx, p);

    try { if (s(b.goal)) await addGoal(storageKey, s(b.goal)); } catch { /* optional */ }
    const facts = [];
    if (s(b.about)) facts.push(`Does / builds: ${s(b.about)}`);
    if (s(b.people)) facts.push(`People who matter: ${s(b.people)}`);
    if (s(b.traits)) facts.push(`Personality / how to talk to them: ${s(b.traits)}`);
    if (s(b.routine)) facts.push(`Daily rhythm: ${s(b.routine)}`);
    if (s(b.passions)) facts.push(`Loves: ${s(b.passions)}`);
    for (const f of facts) { try { await saveFact(storageKey, f); } catch { /* optional */ } }

    // Adaptation from DAY ONE: what they told the interview drives real features
    // immediately — favourite song powers "play my favourite song"; the topics
    // they asked for move to the FRONT of their morning briefing.
    try { if (s(b.fav_song)) await setUserStore(storageKey, 'fav-music', s(b.fav_song)); } catch { /* optional */ }
    try {
      if (s(b.interests)) {
        const picked = s(b.interests).toLowerCase().split(/[,;]+/).map(x => x.trim())
          .filter(x => ['sports', 'crypto', 'news', 'clothes', 'quote'].includes(x));
        if (picked.length) {
          const rest = ['weather', 'clothes', 'schedule', 'focus', 'news', 'sports', 'crypto', 'quote'].filter(x => !picked.includes(x));
          await setUserStore(storageKey, 'briefing-prefs', { order: [...picked, ...rest], interests: {} });
        }
      }
    } catch { /* optional */ }

    const cn = p.companion_name || 'Sammy';
    const greeting = `That's me set up as your ${cn}, ${p.name || 'friend'}. `
      + `I've got who you are, what you're chasing, and how you like to be talked to — and I'll only get sharper the more we talk. `
      + `Everything you just told me lives on your machine. Let's go. 🔥`;
    res.json({ ok: true, profile: p, greeting });
  } catch (e) {
    res.status(500).json({ error: 'onboarding_save_failed', detail: String(e.message) });
  }
});

// POST /api/onboarding/permissions — the Founder Vision rebuild's Permissions
// screen (2026-07-17): saves each capability's Allow/Skip choice as a REAL
// signal via core/personalization.js's setPermission (no new store — the
// existing privacy:* dimension). Every capability not mentioned is left
// untouched, not defaulted to declined, so a partial/skipped screen never
// silently turns off something the user never actually saw a toggle for.
app.post('/api/onboarding/permissions', async (req, res) => {
  const storageKey = storageKeyForCtx(req.ctx);
  const perms = req.body?.permissions || {};
  try {
    const saved = {};
    for (const cap of PERMISSION_CAPABILITIES) {
      if (typeof perms[cap] === 'boolean') { await setPermission(storageKey, cap, perms[cap]); saved[cap] = perms[cap]; }
    }
    res.json({ ok: true, saved });
  } catch (e) {
    res.status(500).json({ error: 'onboarding_permissions_failed', detail: String(e.message) });
  }
});

// GET /api/onboarding/scan (SSE) — the Founder Vision rebuild's streamed
// background scan (2026-07-17): fires the REAL, already-existing indexers
// (core/intelligence/indexers/*, via entityResolver.js's warmAll — the exact
// same function backgroundRefresh.js's periodic tick already calls, not a
// second scan implementation) and streams a real per-indexer count as each
// one actually completes. Respects a declined "File System" permission by
// skipping the file/drive indexers outright — a decline must mean the scan
// didn't happen, not that it happened and was just hidden from the UI.
// SECURITY FIX (2026-07-22, live audit): warmAllIndexers/getEntitiesByKind
// (core/intelligence/entityResolver.js) are ONE GLOBAL index of whatever
// machine runs this process — they take no storageKey parameter at all,
// confirmed by reading the module directly. This route and the four below
// it (scan-roots, exclusions, knowledge-graph, files-access) all read or
// mutate that same global index. In HOSTED_MODE, without a gate, any
// authenticated account could trigger a rescan of the operator's real local
// files, read back real file/project/bookmark names, or change what's
// excluded for everyone — the identical reasoning already applied to
// backup export/import and the onboarding/demo route above.
app.get('/api/onboarding/scan', async (req, res) => {
  if (!requireLocalInstall(req, res)) return;
  const storageKey = storageKeyForCtx(req.ctx);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  try {
    const fsAllowed = await hasPermission(storageKey, 'file_system');
    const skipIndexerIds = fsAllowed ? [] : ['file', 'drive'];
    let total = 0;
    await warmAllIndexers({
      skipIndexerIds,
      onProgress: (p) => {
        // A "fresh" skip (already-warm cache, e.g. from backgroundRefresh's
        // periodic tick) still has a real, current count — only a
        // permission-declined skip should read as genuinely zero. Without
        // this distinction, a returning session where the cache is already
        // warm would show the onboarding scan finding nothing at all, which
        // is honest about "no NEW scan ran" but dishonest about "nothing is
        // there."
        if (p.reason !== 'permission_declined') total += p.count;
        res.write(`data: ${JSON.stringify({ ...p, runningTotal: total })}\n\n`);
      },
    });
    res.write(`data: ${JSON.stringify({ done: true, total })}\n\n`);
  } catch (e) {
    res.write(`data: ${JSON.stringify({ done: true, error: String(e.message).slice(0, 150) })}\n\n`);
  } finally {
    res.end();
  }
});

// GET /api/onboarding/scan-roots — the REAL folder roots fileIndexer.js/
// driveIndexer.js actually scan on THIS machine (Founder Vision rebuild,
// 2026-07-17, Phase 5). Reuses their own already-written detection
// (oneDriveRoot(), enumerateVolumes()) rather than re-deriving it — the
// Memory Confirmation screen's exclusion toggles must only ever offer roots
// that genuinely exist and get scanned, never a hardcoded guess.
app.get('/api/onboarding/scan-roots', async (req, res) => {
  if (!requireLocalInstall(req, res)) return;
  try {
    const home = process.env.USERPROFILE || process.env.HOME || '';
    const roots = [];
    if (home) {
      roots.push({ path: `${home}\\Desktop`, label: 'Desktop' });
      roots.push({ path: `${home}\\Documents`, label: 'Documents' });
      roots.push({ path: `${home}\\Downloads`, label: 'Downloads' });
    }
    const od = oneDriveRoot();
    if (od) roots.push({ path: od, label: 'OneDrive' });
    try {
      const volumes = await enumerateVolumes();
      const sysDrive = (process.env.SystemDrive || 'C:').replace(':', '').toUpperCase();
      for (const v of volumes) {
        if (v.driveLetter === sysDrive) continue; // already covered by Desktop/Documents/Downloads/OneDrive above
        roots.push({ path: `${v.driveLetter}:\\`, label: v.label ? `${v.driveLetter}: (${v.label})` : `${v.driveLetter}: drive` });
      }
    } catch { /* volume enumeration is best-effort — the fixed roots above still return */ }
    res.json({ ok: true, roots });
  } catch (e) {
    res.status(500).json({ error: 'scan_roots_failed', detail: String(e.message) });
  }
});

// POST /api/onboarding/exclusions — the Memory Confirmation screen's real
// exclusion toggles (Founder Vision rebuild, 2026-07-17, Phase 5). Persists
// the chosen paths via the EXISTING per-user store (no new schema) and
// triggers a REAL, immediate, non-incremental re-scan of the folder-walking
// indexers so an excluded folder's previously-indexed contents actually
// disappear right away, not just stop growing.
app.post('/api/onboarding/exclusions', async (req, res) => {
  if (!requireLocalInstall(req, res)) return;
  const storageKey = storageKeyForCtx(req.ctx);
  const excludeDirs = Array.isArray(req.body?.excludeDirs) ? req.body.excludeDirs.filter((d) => typeof d === 'string' && d.trim()) : [];
  try {
    await setUserStore(storageKey, 'scan-exclusions', excludeDirs);
    const counts = await rescanWithExclusions(excludeDirs);
    res.json({ ok: true, excludeDirs, counts });
  } catch (e) {
    res.status(500).json({ error: 'onboarding_exclusions_failed', detail: String(e.message) });
  }
});

// POST /api/onboarding/demo — Phase 6: Live Demo (Founder Vision rebuild,
// 2026-07-17). Real guided execution, not a scripted/canned response — proves
// the product instead of describing it. "vision" runs an actual screen
// capture + vision-model call through core/executionEngine.js's
// runUniversalGoal; "project" reads the REAL most-recently-seen project from
// the indexers Phase 4's scan already populated (core/intelligence/
// entityResolver.js's getEntitiesByKind — the same cache resolve() itself
// reads, never a second index or a fabricated example).
// SECURITY FIX (2026-07-22, live audit): both tasks below act on THIS
// machine's own state — 'vision' captures and describes the literal desktop
// of whatever machine is running this Node process; 'project' reads the
// local git/VS Code index built by the background scanner. Neither was
// gated to local-install-only, so in HOSTED_MODE any authenticated account
// could hit this route and get back a real description of the HOSTED
// SERVER's own screen/filesystem — not their own device (there is no "their
// device" to reach from a hosted request at all) — a genuine information
// disclosure, structurally identical to the reasoning this file already
// applies to backup export/import via requireLocalInstall().
app.post('/api/onboarding/demo', async (req, res) => {
  if (!requireLocalInstall(req, res)) return;
  const storageKey = storageKeyForCtx(req.ctx);
  const task = req.body?.task;
  try {
    if (task === 'vision') {
      // docs/sammy-build/62 — this used to call describeScreen() (a real
      // screenshot + cloud vision-model round trip) UNCONDITIONALLY, even
      // though this is the exact same "pure what's-on-screen ask" shape
      // report 56 already made describeScreenFast() the first-choice
      // mechanism for everywhere else in this codebase (server.js's
      // soloScreenContext block, directly above). This demo button had been
      // left on the older, slower, always-a-screenshot path. Same fallback
      // discipline as soloScreenContext: try the fast, no-screenshot UIA-
      // tree read first; only fall back to the real screenshot+vision
      // mechanism (describeScreen(), unchanged) when the tree is genuinely
      // too sparse to answer from. describeScreen() itself is NOT the
      // goal-directed vision loop — a pure "what's on screen" ask has no
      // action to complete, so it's a one-shot capture+describe (see
      // actionEngine.js's describeScreen for why: live-testing this through
      // the action loop produced 6 rounds of honest "in_progress" since the
      // model had nothing to DO).
      const fast = await describeScreenFastGated().catch((e) => ({ ok: false, usedFastPath: false, sparseTree: true, reason: String(e.message).slice(0, 80) }));
      if (fast.ok) return res.json({ ok: true, message: fast.message, source: 'onboarding-screencontext-fast' });
      const r = await describeScreenGated();
      return res.json({ ok: !!r.ok, message: r.message, source: 'onboarding-screencontext-vision-fallback' });
    }
    if (task === 'project') {
      const entities = await getEntitiesByKind(['gitRepo', 'vscodeWorkspace']);
      if (!entities.length) {
        return res.json({ ok: false, message: "I haven't indexed any projects yet — open one and I'll pick it up, or try this again after the background scan finishes." });
      }
      const latest = entities.reduce((a, b) => (b.lastSeen > a.lastSeen ? b : a));
      return res.json({ ok: true, message: `Your most recently touched project looks like "${latest.displayName}" — ${latest.target}.` });
    }
    return res.status(400).json({ error: 'unknown_task', message: 'Unknown demo task.' });
  } catch (e) {
    res.status(500).json({ error: 'onboarding_demo_failed', detail: String(e.message) });
  }
});

// GET /api/onboarding/knowledge-graph — Phase 7 (Founder Vision rebuild,
// 2026-07-17): "render the visual node map as a PURE PRESENTATION LAYER
// using the data already captured by the existing indexers." No new
// storage, no fabricated relationships — every node here is a real Entity
// from core/intelligence/entityResolver.js's already-populated cache
// (getEntitiesByKind, the same cache resolve() itself reads), grouped under
// a real category hub per kind. Capped per category so a machine with
// thousands of indexed files still renders a readable graph, not a
// hairball — the cap is on RENDERING, not on what was actually indexed.
const GRAPH_KIND_LABELS = { app: 'Apps', website: 'Sites', file: 'Files', folder: 'Folders', gitRepo: 'Projects', vscodeWorkspace: 'Workspaces', bookmark: 'Bookmarks' };
const GRAPH_MAX_PER_KIND = 12;
app.get('/api/onboarding/knowledge-graph', async (req, res) => {
  if (!requireLocalInstall(req, res)) return;
  try {
    const kinds = Object.keys(GRAPH_KIND_LABELS);
    const entities = await getEntitiesByKind(kinds);
    const byKind = new Map();
    for (const e of entities) {
      if (!byKind.has(e.kind)) byKind.set(e.kind, []);
      byKind.get(e.kind).push(e);
    }
    const nodes = [{ id: 'root', label: 'Your Sammy', type: 'root' }];
    const edges = [];
    for (const kind of kinds) {
      const list = (byKind.get(kind) || []).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0)).slice(0, GRAPH_MAX_PER_KIND);
      if (!list.length) continue;
      const hubId = `hub:${kind}`;
      nodes.push({ id: hubId, label: `${GRAPH_KIND_LABELS[kind]} (${byKind.get(kind).length})`, type: 'hub' });
      edges.push({ from: 'root', to: hubId });
      for (const e of list) {
        nodes.push({ id: e.id, label: e.displayName || e.id, type: 'entity', kind });
        edges.push({ from: hubId, to: e.id });
      }
    }
    res.json({ ok: true, nodes, edges, totalIndexed: entities.length });
  } catch (e) {
    res.status(500).json({ error: 'knowledge_graph_failed', detail: String(e.message) });
  }
});

// GET /api/files-access — Phase 8 (Founder Vision rebuild, 2026-07-17):
// "populate dashboard widgets immediately using Phase 3/4 context." The
// Files & Access dashboard page was a static, honest "no endpoint exists
// yet" placeholder (public/index.html) — this is the real endpoint,
// reusing the SAME already-scanned indexer cache Phase 6/7 already read
// from (getEntitiesByKind), not a new file-browser implementation.
const FILES_ACCESS_KINDS = { file: 'Files', folder: 'Folders', gitRepo: 'Projects', vscodeWorkspace: 'Workspaces', bookmark: 'Bookmarks' };
app.get('/api/files-access', async (req, res) => {
  if (!requireLocalInstall(req, res)) return;
  try {
    const kinds = Object.keys(FILES_ACCESS_KINDS);
    const entities = await getEntitiesByKind(kinds);
    const categories = kinds.map((kind) => {
      const list = entities.filter((e) => e.kind === kind).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
      return {
        kind, label: FILES_ACCESS_KINDS[kind], total: list.length,
        recent: list.slice(0, 8).map((e) => ({ name: e.displayName, path: e.target, lastSeen: e.lastSeen })),
      };
    }).filter((c) => c.total > 0);
    res.json({ ok: true, categories, totalIndexed: entities.length });
  } catch (e) {
    res.status(500).json({ error: 'files_access_failed', detail: String(e.message) });
  }
});

// POST /api/profile — partial edits from Settings (name, companion name, city…).
app.post('/api/profile', async (req, res) => {
  const b = req.body || {};
  const s = (v) => (typeof v === 'string' ? v.trim() : undefined);
  const storageKey = storageKeyForCtx(req.ctx);
  try {
    const p = await profileFor(req.ctx);
    for (const k of ['name', 'companion_name', 'about', 'dream', 'ship_date', 'city']) {
      if (s(b[k]) !== undefined && s(b[k]) !== '') p[k] = s(b[k]);
    }
    await saveProfile(storageKey, p);
    applyLocalProfileSideEffects(req.ctx, p);
    res.json({ ok: true, profile: p });
  } catch (e) {
    res.status(500).json({ error: 'profile_failed', detail: String(e.message) });
  }
});

// ── BACKUP / RESTORE — the "get all my data back on a new laptop" foundation ──
// export: package the user's ENTIRE memory/ folder (all data, chat history, cloned
// voice) — but NEVER the .js code — into one JSON object. The browser then encrypts
// it and syncs it to the user's own Supabase row. import: write it all back on a
// fresh machine after login. Data-only, path-safe, size-capped.
const MEM_DIR = path.join(process.cwd(), 'memory');
function isBackupData(name) {
  return !/\.js$/i.test(name) && !/\.(bak|tmp)$/i.test(name) && name !== '.gitkeep';
}
// LAUNCH BLOCKER found in audit (2026-07-09): this route dumps/overwrites the
// server PROCESS's entire local memory/ directory — chat history, cloned
// voice, everything — with NO storageKey check at all. In a hosted
// deployment, ANY authenticated account could hit this and read or corrupt
// whatever local-install data happens to live on that machine. This backup
// mechanism is explicitly for the LOCAL install's own owner (see comment
// above — "sync it to the user's own Supabase row" from the LOCAL install),
// never for a remote hosted account, so it's hard-restricted to the local,
// non-hosted identity the rest of the file already uses for this distinction.
function requireLocalInstall(req, res) {
  if (HOSTED_MODE || storageKeyForCtx(req.ctx) !== LOCAL_STORAGE_KEY) {
    res.status(403).json({ error: 'local_install_only' });
    return false;
  }
  return true;
}
// ── DATA LIFECYCLE (architecture §25/§39, wired 2026-08-22) ────────────────
// core/dataLifecycle.js was complete — it even VERIFIES each deletion by
// re-reading afterwards rather than trusting the delete call's own success
// flag, the same "no success without evidence" discipline Rule Zero applies to
// device actions — and it was reachable from nothing. "Users must be able to
// delete and export their data" is not a real product property until there is
// a way to ask.
//
// Deleting personal data is irreversible, so these routes are gated harder
// than anything else in the file:
//   • scoped strictly to the CALLER's own storage key — one identity can never
//     name another's;
//   • an explicit typed confirmation phrase is required in the body, not a
//     boolean, because a boolean is exactly what a CSRF or a mis-wired client
//     sends by accident;
//   • account deletion needs its own separate flag on top of that;
//   • every deletion is audited, and the verification result is returned
//     honestly rather than a bare "ok".
const DELETE_CONFIRMATION = 'DELETE MY DATA';

app.post('/api/data/delete', async (req, res) => {
  const storageKey = storageKeyForCtx(req.ctx);
  const scope = String(req.body?.scope || '').toLowerCase();
  const confirmation = String(req.body?.confirmation || '');

  if (confirmation !== DELETE_CONFIRMATION) {
    return res.status(400).json({
      error: 'confirmation_required',
      message: `This permanently deletes data and cannot be undone. Send { "confirmation": "${DELETE_CONFIRMATION}" } to proceed.`,
    });
  }
  const VALID = ['memories', 'conversations', 'missions', 'integrations', 'artifacts', 'everything'];
  if (!VALID.includes(scope)) {
    return res.status(400).json({ error: 'invalid_scope', valid: VALID });
  }

  try {
    let result;
    switch (scope) {
      case 'memories':      result = await deleteMemories(storageKey); break;
      case 'conversations': result = await deleteConversations(storageKey); break;
      case 'missions':      result = await deleteMissionRecords(storageKey); break;
      case 'integrations':  result = await deleteAllIntegrations(storageKey); break;
      case 'artifacts':     result = await deletePersonalArtifacts(storageKey); break;
      case 'everything':
        // Deleting the ACCOUNT itself is a second, separate decision — a user
        // clearing their data is not necessarily closing their account.
        result = await deleteEverything(storageKey, { alsoDeleteAccount: req.body?.alsoDeleteAccount === true });
        break;
    }
    recordAuditEvent(storageKey, {
      actionId: `data_delete:${scope}`, actionLabel: 'Delete user data',
      target: scope, risk: 'critical', event: 'executed',
      authMode: req.ctx?.authMode || 'local-only', confirmation: 'given',
      result: result?.verified === false ? 'partial' : 'ok',
      verification: result?.verified === false ? 'failed' : 'verified',
    }).catch(() => {});
    // `verified` is reported as the module computed it. A deletion that could
    // not be confirmed must NOT be reported as done.
    res.json({ ok: true, scope, ...result });
  } catch (e) {
    res.status(500).json({ error: 'delete_failed', detail: String(e.message).slice(0, 200) });
  }
});

// GET /api/data/residency — where each category of this user's data actually
// lives (local disk vs cloud). §39 requires that a user can find out what is
// stored and where, not merely that it can be deleted.
app.get('/api/data/residency', (req, res) => {
  try {
    const storageKey = storageKeyForCtx(req.ctx);
    const categories = ['memory', 'conversations', 'preferences', 'connector_tokens', 'audit', 'vector_index'];
    res.json({
      storageKey,
      cloudBacked: isCloudKey(storageKey),
      categories: categories.map((c) => ({ category: c, residency: residencyOf(c) })),
    });
  } catch (e) {
    res.status(500).json({ error: 'residency_failed', detail: String(e.message).slice(0, 200) });
  }
});

app.get('/api/backup/export', (req, res) => {
  if (!requireLocalInstall(req, res)) return;
  // EXPORT DENYLIST (2026-08-25, forensic finding C7): a backup is for
  // restoring a user's SAMMY on their machine — it is NOT a vehicle for the
  // most sensitive material in the tree. Never exported, even though the
  // generic walker would happily include them:
  //   • memory/voice_ref.wav            — the user's BIOMETRIC VOICE PRINT
  //   • anything named *user-api-keys*  — BYOK provider keys, PLAINTEXT at rest
  //   • connector_tokens.json           — OAuth refresh tokens
  //   • installation.json               — installation/device identity
  // Client-side encryption before cloud upload remains recommended, but the
  // server no longer hands over credentials/biometrics in cleartext JSON as
  // the default shape of an export.
  const isSensitivePath = (rel) => {
    const p = String(rel).toLowerCase();
    if (p === 'voice_ref.wav' || p.endsWith('/voice_ref.wav')) return true;
    if (p === 'connector_tokens.json' || p.endsWith('/connector_tokens.json')) return true;
    if (p === 'installation.json' || p.endsWith('/installation.json')) return true;
    if (p.includes('user-api-keys')) return true;
    return false;
  };
  try {
    const files = {};
    let skipped = [];
    const walk = (dir) => {
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        const st = fs.statSync(full);
        if (st.isDirectory()) { walk(full); continue; }
        if (!isBackupData(name)) continue;
        const rel = path.relative(MEM_DIR, full).replace(/\\/g, '/');
        if (isSensitivePath(rel)) { skipped.push(rel); continue; }
        const binary = /\.(wav|mp3|png|jpe?g)$/i.test(name);
        try {
          const buf = fs.readFileSync(full);
          if (buf.length > 8_000_000) { skipped.push(rel); continue; } // keep a backup sane
          files[rel] = { enc: binary ? 'base64' : 'utf8', data: binary ? buf.toString('base64') : buf.toString('utf8') };
        } catch { skipped.push(rel); /* skip unreadable file */ }
      }
    };
    if (fs.existsSync(MEM_DIR)) walk(MEM_DIR);
    // SKIPPED-FILE ACCOUNTING (audit finding): silent partial exports made
    // "backup complete" unprovable. The response now names what was left out
    // and why, so a restore can be judged honestly.
    res.json({ version: 2, at: new Date().toISOString(), files, skipped });
  } catch (e) {
    res.status(500).json({ error: 'export_failed', detail: String(e.message) });
  }
});
app.post('/api/backup/import', async (req, res) => {
  if (!requireLocalInstall(req, res)) return;
  const files = req.body?.files;
  if (!files || typeof files !== 'object') return res.status(400).json({ error: 'files required' });
  // IMPORT BLOCKLIST (2026-08-25, forensic finding C7): import used to accept
  // ANY non-.js path under memory/, making it a complete local-state forgery
  // primitive — plant user-api-keys (later read as live provider keys),
  // connector tokens, price alerts consumed as config by the guardian tick,
  // indexer exclusions, even replace voice_ref.wav. Identity and secret /
  // security-adjacent state are now refused server-side regardless of what
  // the payload claims. Per-file size cap bounds abuse.
  const IMPORT_BLOCKED = (rel) => {
    const p = String(rel).toLowerCase();
    if (p === 'installation.json' || p.endsWith('/installation.json')) return 'identity';
    if (p === 'voice_ref.wav' || p.endsWith('/voice_ref.wav')) return 'biometric';
    if (p === 'connector_tokens.json' || p.endsWith('/connector_tokens.json')) return 'tokens';
    if (p.includes('user-api-keys')) return 'credentials';
    return null;
  };
  const MAX_FILE_BYTES = 12_000_000;
  let written = 0, refused = [];
  try {
    for (const [rel, spec] of Object.entries(files)) {
      const safe = String(rel).replace(/\\/g, '/');
      // Path-traversal guard + never overwrite code: stay inside memory/, block .js.
      if (safe.includes('..') || safe.startsWith('/') || /\.js$/i.test(safe)) continue;
      const why = IMPORT_BLOCKED(safe);
      if (why) { refused.push({ path: safe, reason: why }); continue; }
      const dest = path.join(MEM_DIR, safe);
      if (!dest.startsWith(MEM_DIR)) continue;
      const buf = spec?.enc === 'base64' ? Buffer.from(String(spec.data || ''), 'base64') : Buffer.from(String(spec?.data ?? ''), 'utf8');
      if (buf.length > MAX_FILE_BYTES) { refused.push({ path: safe, reason: 'too_large' }); continue; }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, buf);
      written++;
    }
    // Reload profile into the running server so the restore is live immediately.
    // Backup/restore is a local-file operation today (see docs/sammy-build —
    // hosted backup uses public/backup.js + the sammy_backups table directly),
    // so this always reloads THIS install's own local profile.
    try {
      const reloaded = await loadProfile(LOCAL_STORAGE_KEY);
      Object.assign(LOCAL_PROFILE, reloaded);
      if (LOCAL_PROFILE.name) USER_NAME = LOCAL_PROFILE.name;
      if (LOCAL_PROFILE.city) USER_CITY = LOCAL_PROFILE.city;
    } catch { /* noop */ }
    res.json({ ok: true, written, ...(refused.length ? { refused } : {}) });
  } catch (e) {
    res.status(500).json({ error: 'import_failed', detail: String(e.message) });
  }
});

// Generic UI store so the dashboard can persist schedule / notes across refreshes.
// SECURITY: this generic key/value endpoint must never become a way to read or
// overwrite sensitive internal state. We (1) allow only a safe key charset,
// (2) hard-block any secret-bearing key (API keys, tokens), and (3) cap value size.
const STORE_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const STORE_BLOCKED = /(^user-api-keys$)|key|secret|token|password|auth/i;
function storeKeyAllowed(key) { return STORE_KEY_RE.test(key) && !STORE_BLOCKED.test(key); }

// Every key this endpoint ever legitimately serves (schedule-*, notes,
// briefing-prefs, guardian-checks, sammy-alarms, alarm-sound-prefs, etc.) is
// PERSONAL data — this MUST resolve through the caller's own server-resolved
// storageKey (never a client-supplied identity), same rule as every other
// per-user store in this codebase. See docs/sammy-build/03-REQUIREMENTS-REGISTRY.md MEM-007.
app.get('/api/store/:key', async (req, res) => {
  if (!storeKeyAllowed(req.params.key)) return res.status(403).json({ error: 'forbidden_key' });
  try {
    const storageKey = storageKeyForCtx(req.ctx);
    res.json({ key: req.params.key, value: await getUserStore(storageKey, req.params.key) });
  } catch (e) { res.status(500).json({ error: 'store_read_failed', detail: String(e.message) }); }
});
app.post('/api/store/:key', async (req, res) => {
  if (!storeKeyAllowed(req.params.key)) return res.status(403).json({ error: 'forbidden_key' });
  // Reject oversized payloads early (defence in depth on top of the 6mb body cap).
  try { if (JSON.stringify(req.body?.value ?? null).length > 512_000) return res.status(413).json({ error: 'too_large' }); } catch { return res.status(400).json({ error: 'unserializable' }); }
  try {
    const storageKey = storageKeyForCtx(req.ctx);
    await setUserStore(storageKey, req.params.key, req.body?.value);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: 'store_write_failed', detail: String(e.message) }); }
});

// ── Scenes (Modes) — structured CRUD for the multi-step builder ─────────────
// "name + N steps" where each step is free text run through the SAME action
// engine as chat ("open youtube", "lock my screen", "set volume to 30"…), so
// the builder can compose ANY sequence of real commands. Running a scene is
// unchanged — POST /api/action with `"<name> mode"` (the run_scene action
// already matches that and executes scene.steps in order).
// SECURITY FIX (2026-07-22, live audit): these three routes called straight
// into agent/scenes.js, which persists to ONE process-wide file with no
// storageKey/account concept at all — verified directly in scenes.js
// (loadScenes/upsertScene/deleteScene take no per-user parameter). Every
// other personal-data route in this file resolves storageKeyForCtx(req.ctx)
// first; these three silently didn't, so in HOSTED_MODE any authenticated
// account could read, overwrite, or delete every OTHER account's scenes —
// a real cross-tenant leak/tamper bug, not just a missing nicety.
//
// The deeper, "right" fix (fully per-account scene storage via
// getUserStore/setUserStore, matching every other feature) isn't safe to
// do as a quick patch: agent/actionEngine.js's run_scene/create_scene/etc.
// call sceneNames()/getScene() SYNCHRONOUSLY from inside match(), which has
// no storageKey and can't become async without changing detectActions()'s
// calling convention everywhere. Scenes also only make sense for a single
// physical device anyway (they open real local apps) — exactly the class
// of feature this file already gates behind requireLocalInstall() for
// backup export/import, with the identical reasoning. Applying the same
// guard here closes the actually-reachable cross-tenant vector (direct API
// calls, independent of what the frontend normally shows) without an
// invasive rearchitecture.
app.get('/api/scenes', (req, res) => {
  if (!requireLocalInstall(req, res)) return;
  res.json({ scenes: listScenes() });
});

app.post('/api/scenes', (req, res) => {
  if (!requireLocalInstall(req, res)) return;
  const name = (req.body?.name || '').toString().trim().toLowerCase();
  const steps = Array.isArray(req.body?.steps) ? req.body.steps.map((s) => String(s || '').trim()).filter(Boolean) : [];
  const emoji = req.body?.emoji ? String(req.body.emoji).slice(0, 4) : undefined;
  if (!name) return res.status(400).json({ error: 'name required' });
  if (!steps.length) return res.status(400).json({ error: 'at least one step required' });
  const saved = upsertScene(name, { steps, ...(emoji ? { emoji } : {}) });
  res.json({ ok: true, name, scene: saved });
});

app.delete('/api/scenes/:name', (req, res) => {
  if (!requireLocalInstall(req, res)) return;
  const ok = deleteScene(req.params.name);
  res.json({ ok });
});

// GET /api/reflection — Night Reflection: today's wins, mood, and tomorrow's focus,
// built from REAL session logs only (honest "quiet day" when there's nothing).
app.get('/api/reflection', async (req, res) => {
  try {
    const storageKey = storageKeyForCtx(req.ctx);
    const todayKey = new Date().toISOString().slice(0, 10);
    const logs = (await getSessionLogs(storageKey, 1)).filter((l) => l.date === todayKey);
    const wins = logs.filter((l) => l.win).map((l) => l.user).slice(0, 5);
    const moods = {};
    for (const l of logs) if (l.mood) moods[l.mood] = (moods[l.mood] || 0) + 1;
    const topMood = Object.entries(moods).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    const today = await getDay(storageKey);
    const goals = (await getActiveGoals?.(storageKey)) || [];
    res.json({
      date: todayKey,
      turns: logs.length,
      wins,
      winCount: wins.length,
      mood: topMood,
      project: today?.current_project || null,
      tomorrow: today?.next_step || goals[0]?.text || null,
      summary: logs.length
        ? `${logs.length} exchanges today${wins.length ? `, ${wins.length} win${wins.length > 1 ? 's' : ''}` : ''}${topMood ? `, mostly ${topMood}` : ''}.`
        : 'Quiet day so far — nothing logged yet. That’s okay.',
    });
  } catch (e) {
    res.status(500).json({ error: 'reflection_failed', detail: e.message });
  }
});

// ── GUARDIAN — real check-ins on real triggers (no fake sensors) ─────────────
// Rules run every 5 min against the user's own enabled checks. Each rule fires
// at most once per day. Dashboard polls /api/guardian/nudge; Voice Mode speaks it.
//
// Per-account (2026-07-08, Phase F/GRD-001): `guardian` was ONE shared object —
// Alice's activity/nudges/fired-flags would have been Bob's too, and a single
// background setInterval checked ONE shared state regardless of which account
// was actually active. A timer without an owner isn't a multi-user Guardian.
// Fixed via a Map keyed by storageKey, lazily created — which also solves "how
// do we enumerate all accounts to check" without a real accounts registry:
// guardianTick() only ever checks accounts that have a guardian entry, i.e.
// accounts that have actually been active (chatted, or polled the dashboard)
// since this process started. The local install is seeded immediately at
// boot (matching its previous always-on behavior, since there's exactly one
// user); a hosted account gets its own entry the moment it first chats.
const _guardianByKey = new Map(); // storageKey -> { nudges, fired, activity, lastPollAt }
// FIFO-vs-LRU fix (2026-07-24): this used to evict by INSERTION order
// (map.keys().next().value), which is "first ever seen," not "least
// recently used" — a long-time daily-active account (inserted early, still
// used constantly) got evicted before a throwaway account that logged in
// once months ago and never came back, since the throwaway sat LATER in
// insertion order. agent/conversationState.js's equivalent sessions map
// already does real LRU (scans for the true minimum updatedAt); this uses
// the standard Map-reinsertion trick instead (delete+re-set moves a key to
// the end of iteration order) — cheaper (O(1), no scan) and correct because
// EVERY real access goes through this one function.
function guardianFor(storageKey) {
  let g = _guardianByKey.get(storageKey);
  if (g) {
    _guardianByKey.delete(storageKey);
    _guardianByKey.set(storageKey, g); // touch: move to the most-recently-used end
    return g;
  }
  evictOldestIfFull(_guardianByKey);
  g = { nudges: [], fired: {}, activity: [], lastPollAt: 0 };
  _guardianByKey.set(storageKey, g);
  return g;
}
// Bound this Map the same way agent/conversationState.js bounds its sessions —
// process-lifetime, one entry per distinct account ever seen.
const MAX_TRACKED_GUARDIAN_KEYS = 5000;
function evictOldestIfFull(map) {
  if (map.size < MAX_TRACKED_GUARDIAN_KEYS) return;
  const oldest = map.keys().next().value; // now genuinely the LEAST-recently-USED key
  if (oldest !== undefined) map.delete(oldest);
}

// §11 REASONING-GATED PROACTIVITY. A clock window only makes a nudge ELIGIBLE;
// whether it's actually worth interrupting is a contextual decision, not the
// clock. Every nudge now carries a candidate profile (how urgent / valuable /
// disruptive it is) and passes through scoreIntervention() with real context —
// interruption fatigue (how many nudges already fired today) and burnout state.
// A missed task is urgent+valuable and breaks through; a routine food ping when
// the user is already being nagged, or mid-burnout, gets held or dropped. This
// is the difference between a guardian that reasons and a dumb timer.
//   profile: { urgency, value, cost, canWaitForBriefing }  (all 0..1 / bool)
function pushNudge(storageKey, id, text, profile = {}) {
  const g = guardianFor(storageKey);
  const day = new Date().toLocaleDateString('en-CA');
  const k = `${id}@${day}`;
  if (g.fired[k]) return;

  // Missed-task nudges re-fire across the day by design (their key carries a
  // time bucket), so they're intentionally exempt from the per-day dedup but
  // still reasoned about below.
  const candidate = {
    key: k,
    relevance: profile.value ?? 0.6,
    urgency: profile.urgency ?? 0.5,
    confidence: 0.9,               // these fire on real device/state signals, not guesses
    value: profile.value ?? 0.6,
    interruptionCost: profile.cost ?? 0.4,
    canWaitForBriefing: profile.canWaitForBriefing ?? false,
  };
  const nudgesToday = Object.keys(g.fired).filter((key) => key.endsWith(`@${day}`)).length;
  const { verdict } = scoreIntervention(candidate, {
    mode: 'guardian',
    recentInterruptions: nudgesToday,
    alreadyFired: new Set(),       // day-dedup handled above; don't double-gate
    userBusy: !!g.userBusy,
  });
  if (verdict === VERDICT.SILENT || verdict === VERDICT.WAIT) return; // reasoned out — not worth interrupting now

  g.fired[k] = true;
  g.nudges.push({ id, text, at: Date.now() });
  // Also to the user's Telegram (local install only; no-op unless configured).
  if (storageKey === LOCAL_STORAGE_KEY) sendTelegramAlert(`Sammy: ${text}`, `nudge:${k}`).catch(() => {});
  if (g.nudges.length > 5) g.nudges.shift();
}

/**
 * Get conversation state from storage.
 * @param {string} storageKey
 * @returns {Object}
 */
function getConversationState(storageKey) {
  try {
    const raw = getUserStore(storageKey, 'conv-state');
    return raw ? JSON.parse(raw) : { lastMission: null, nudges: [] };
  } catch (e) {
    return { lastMission: null, nudges: [] };
  }
}

/**
 * Save conversation state to storage.
 * @param {string} storageKey
 * @param {Object} state
 */
async function saveConversationState(storageKey, state) {
  try {
    await setUserStore(storageKey, 'conv-state', JSON.stringify(state));
  } catch (e) {
    // best-effort — never block the reply
  }
}

// Default set of check-ins — ON out of the box. Nothing ever wrote to
// 'guardian-checks' (no settings UI existed for it), so `enabled` was ALWAYS
// empty and sleep/food/burnout nudges could never fire — the exact "no waking
// up, no lunch, dinner and any checking" bug reported 2026-07-06. A real
// settings UI can later persist explicit on/off choices to 'guardian-checks';
// until it does, everyone gets the sane default instead of everyone getting silence.
const DEFAULT_GUARDIAN_CHECKS = ['sleep', 'food', 'burnout', 'water', 'study', 'startup'];

async function guardianTickFor(storageKey) {
  try {
    const g = guardianFor(storageKey);
    const checks = await getUserStore(storageKey, 'guardian-checks');
    // Real bug found live (2026-07-21): this used to be either/or — a
    // stored checks array meant ONLY its own ids counted, so adding a new
    // check id to DEFAULT_GUARDIAN_CHECKS (e.g. 'water', then 'study')
    // never actually reached any account that already had a saved config
    // from before that id existed. A brand-new Study Guardian nudge for a
    // genuinely critical-risk subject silently never fired because of this —
    // found by testing it live, not assumed. Now a real MERGE: explicit
    // per-id on/off from the stored array always wins, but any id NOT yet
    // present there (a check added after this user's config was saved)
    // still defaults ON, matching this file's own stated intent just below
    // ("never wrote to 'guardian-checks'... default ON").
    const storedIds = new Set(Array.isArray(checks) ? checks.map((c) => c.id) : []);
    const enabled = new Set(
      Array.isArray(checks) ? checks.filter((c) => c.enabled).map((c) => c.id) : [],
    );
    for (const id of DEFAULT_GUARDIAN_CHECKS) {
      if (!storedIds.has(id)) enabled.add(id); // never explicitly configured → default ON
    }
    const now = new Date();
    const h = now.getHours() + now.getMinutes() / 60;
    const hhmm = now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });

    // Each nudge carries a profile so the §11 reasoning gate can weigh it:
    // low-urgency comfort pings (food/sleep) yield to fatigue and to genuinely
    // urgent context (a missed task); a missed task breaks through.
    // Sleep — late-night wind-down (23:30–04:00). Gentle, briefing-bundlable.
    if (enabled.has('sleep') && (h >= 23.5 || h < 4)) {
      pushNudge(storageKey, 'sleep', `It's ${hhmm} bro — wind down soon. Tomorrow needs you fresh. 🌙`, { urgency: 0.35, value: 0.5, cost: 0.35, canWaitForBriefing: true });
    }
    // Food — lunch and dinner windows. Low urgency; drop under nudge fatigue.
    if (enabled.has('food')) {
      if (h >= 13.5 && h <= 14.75) pushNudge(storageKey, 'food-lunch', `Lunch check 🍚 — did you eat? Don't skip it for the grind.`, { urgency: 0.3, value: 0.45, cost: 0.4 });
      if (h >= 21 && h <= 22.25) pushNudge(storageKey, 'food-dinner', `Dinner time bro 🍽️ — get something real in you.`, { urgency: 0.35, value: 0.5, cost: 0.4 });
    }
    // PRICE ALERTS (2026-07-22) — explicit user-created watches (set_price_alert
    // in agent/actionEngine.js), NOT gated by the ambient guardian-checks
    // toggle set above: the user directly asked for this specific alert, so
    // it always runs regardless of whether "sleep"/"food"/etc are enabled.
    // Demand-driven (skips entirely if there are no active alerts for this
    // user) and self-deactivating on CONFIRMED DELIVERY so it never re-fires
    // the same alert forever.
    //
    // SUBTLE BUG caught in live testing (2026-07-22): pushNudge silently
    // `return`s with nothing queued when scoreIntervention's reasoning gate
    // returns WAIT or SILENT (e.g. quiet hours — this alert's own 0.6
    // urgency is below the 0.85 bar quiet hours requires to break through).
    // Every OTHER guardian check is a recurring daily time-window condition,
    // so "it got reasoned away, whatever, it'll fire again tomorrow" is fine
    // for them. A price alert is a ONE-SHOT external-condition trigger —
    // deactivating it unconditionally the instant the price condition is met
    // (regardless of whether pushNudge actually queued anything) would mean
    // a genuinely triggered alert during quiet hours gets marked "done" and
    // is NEVER re-checked again, silently losing the notification forever —
    // confirmed by reproducing exactly this with a live test at quiet hours.
    // Fix: only deactivate once g.nudges actually grew, i.e. pushNudge truly
    // queued it — otherwise leave it active so the NEXT tick (once quiet
    // hours end, or urgency threshold reasoning changes) re-evaluates and
    // delivers it for real.
    try {
      const alerts = await getUserStore(storageKey, 'price-alerts');
      const active = Array.isArray(alerts) ? alerts.filter((a) => a.active) : [];
      if (active.length) {
        const g = guardianFor(storageKey);
        let changed = false;
        for (const a of active) {
          let current = null;
          try {
            if (a.kind === 'crypto') { const c = await getCrypto(a.symbol).catch(() => null); current = c?.[0]?.usd ?? null; }
            else if (a.kind === 'forex') { const f = await getForex(a.base, [a.quote]).catch(() => null); current = f?.rates?.[a.quote] ?? null; }
            else { const s = await getStock(a.symbol).catch(() => null); current = s?.price ?? null; }
          } catch { /* a single alert's fetch failure never blocks the others */ }
          if (current == null) continue;
          const hit = a.direction === 'above' ? current >= a.threshold : current <= a.threshold;
          if (hit) {
            const before = g.nudges.length;
            pushNudge(storageKey, `price-alert-${a.id}`,
              `🔔 ${a.name.toUpperCase()} just went ${a.direction} ${a.threshold} — now at ${current}.`,
              { urgency: 0.6, value: 0.7, cost: 0.3 });
            if (g.nudges.length > before) { // only mark done once it's REALLY queued for delivery
              a.active = false;
              a.triggeredAt = new Date().toISOString();
              changed = true;
            }
          }
        }
        if (changed) await setUserStore(storageKey, 'price-alerts', alerts).catch(() => {});
      }
    } catch { /* price alerts are best-effort — never block the rest of the guardian tick */ }
    // Idle check-in — app is open (polled recently) but he's gone quiet for 3h+
    // after having talked today. Once per 3-hour block, never at night.
    if (g.lastPollAt && Date.now() - g.lastPollAt < 3 * 60_000 && h >= 8 && h < 23) {
      const lastChat = g.activity[g.activity.length - 1];
      if (lastChat && Date.now() - lastChat > 3 * 3600_000) {
        pushNudge(storageKey, `idle-${Math.floor(now.getHours() / 3)}`, `Radio silence for a while bro 🤔 — you good? I'm right here if you need me.`, { urgency: 0.3, value: 0.4, cost: 0.5 });
      }
    }
    // MISSED TASKS — "stand like an alarm for it" (founder's own spec, was
    // entirely unimplemented until 2026-07-12: a schedule item's one-shot
    // alarm fires once at its time, and if ignored, Sammy never mentions it
    // again — not in the evening nudge, not in the next briefing, nothing).
    // A pending item whose time is more than GRACE_MIN past is "missed"; it
    // re-nags every RENAG_MIN while still pending, escalating in tone, by
    // keying the dedupe id off a time bucket instead of just the task id —
    // pushNudge's existing once-per-key-per-day dedupe would otherwise
    // silence it after one mention, exactly like every other guardian check.
    // This is a DERIVED check (nothing is written back to the schedule item;
    // "missed" is computed at read-time from status+mins), so it can't
    // conflict with any other code that reads/writes schedule status.
    try {
      const GRACE_MIN = 10, RENAG_MIN = 30;
      const nowMins = now.getHours() * 60 + now.getMinutes();
      const sched = await getUserStore(storageKey, todayScheduleKey());
      if (Array.isArray(sched)) {
        for (const t of sched) {
          if (t.status !== 'pending' || !(t.mins < 9999)) continue; // no real time = nothing to miss
          const overdue = nowMins - t.mins;
          if (overdue < GRACE_MIN) continue;
          const bucket = Math.floor((overdue - GRACE_MIN) / RENAG_MIN);
          const hoursLate = overdue / 60;
          const tone = hoursLate >= 2 ? `still hasn't happened — ${Math.floor(hoursLate)}h+ late now` : `still hasn't happened, ${overdue}min late`;
          pushNudge(storageKey, `missed-${t.id}-${bucket}`, `⏰ "${t.title}" was set for ${t.time} and ${tone}. Done, or should I clear it?`);
        }
      }
    } catch { /* one bad schedule read never blocks the rest of guardian */ }

    // BATTERY LOW BEFORE A COMMITMENT — Constitution §11's own named example
    // ("battery low before meeting") that was never actually built. Real
    // reasoning, not a timer: only fires when BOTH conditions are true
    // together — battery is genuinely low AND unplugged AND something timed
    // is coming up soon. Reuses the exact tested `battery` action (no
    // duplicated PowerShell — §20: reduce duplication) rather than a second
    // battery-reading code path.
    try {
      const BATTERY_LOW_PCT = 25, LOOKAHEAD_MIN = 45;
      const nowMins2 = now.getHours() * 60 + now.getMinutes();
      const sched2 = await getUserStore(storageKey, todayScheduleKey());
      const upcoming = Array.isArray(sched2)
        ? sched2.find(x => x.status === 'pending' && x.mins < 9999 && x.mins > nowMins2 && x.mins - nowMins2 <= LOOKAHEAD_MIN)
        : null;
      if (upcoming) {
        const batteryAction = getActionById('battery');
        const br = batteryAction ? await callAction(batteryAction, {}, storageKey) : null;
        const m = br?.ok && /Battery:\s*(\d+)%/.exec(br.message);
        if (m) {
          const pct = parseInt(m[1], 10);
          const charging = /⚡ charging/.test(br.message);
          if (!charging && pct <= BATTERY_LOW_PCT) {
            pushNudge(storageKey, `battery-before-${upcoming.id}`, `🪫 Battery's at ${pct}% and "${upcoming.title}" is at ${upcoming.time} — plug in now so you're not scrambling.`);
          }
        }
      }
    } catch { /* battery check never blocks the rest of guardian */ }

    // HYDRATION — from the founder's own original vision notes ("send
    // reminder to his mobile like for water"), never actually built. Real
    // context, not a fixed clock: reuses the SAME continuous-activity-run
    // detection burnout already computes (gaps < 30min = still one session),
    // but fires much sooner and REPEATS through a long session — unlike
    // burnout, which is a one-time "stop" signal, hydration is a gentle,
    // recurring "still going? drink water" every ~90min of sustained work,
    // only during reasonable waking hours. Bucket-keyed so it re-fires
    // through a long day instead of going silent after the first mention —
    // same pattern as the missed-task escalation.
    if (enabled.has('water') && h >= 8 && h < 23 && g.activity.length >= 2) {
      const HYDRATION_INTERVAL_MIN = 90;
      const a = g.activity;
      let runStart = a[0];
      for (let i = 1; i < a.length; i++) { if (a[i] - a[i - 1] > 30 * 60_000) runStart = a[i]; }
      const sessionMin = (Date.now() - runStart) / 60_000;
      if (sessionMin >= HYDRATION_INTERVAL_MIN) {
        const bucket = Math.floor(sessionMin / HYDRATION_INTERVAL_MIN);
        pushNudge(storageKey, `water-${bucket}`, `💧 Been at it a while — grab some water, bro.`, { urgency: 0.25, value: 0.4, cost: 0.35, canWaitForBriefing: true });
      }
    }

    // CUSTOM GUARDIAN REMINDERS (2026-08-28) — user-created, named, recurring
    // check-ins ("remind me to drink water every 1.5 hours"), general-purpose
    // rather than the fixed water/food/sleep categories above. Same shape as
    // the price-alerts block above (demand-driven, user's own list, skips
    // entirely with nothing configured) — wall-clock interval per reminder,
    // not activity-gated like hydration, because the user set an explicit
    // cadence and meant it literally, awake or not mid-session.
    try {
      const reminders = await getUserStore(storageKey, 'guardian-reminders');
      const list = Array.isArray(reminders) ? reminders : [];
      const active = list.filter((r) => r.active !== false);
      if (active.length) {
        let changed = false;
        for (const r of active) {
          const intervalMs = Math.max(5, Number(r.intervalMinutes) || 60) * 60_000;
          const last = r.lastFiredAt ? new Date(r.lastFiredAt).getTime() : new Date(r.createdAt || 0).getTime();
          if (!Number.isFinite(last) || Date.now() - last < intervalMs) continue;
          const bucket = Math.floor(Date.now() / intervalMs);
          const before = g.nudges.length;
          pushNudge(storageKey, `guardian-custom-${r.id}-${bucket}`, `⏰ ${r.name}: ${r.message}`,
            { urgency: 0.4, value: 0.55, cost: 0.35, canWaitForBriefing: true });
          if (g.nudges.length > before) { r.lastFiredAt = new Date().toISOString(); changed = true; }
        }
        if (changed) await setUserStore(storageKey, 'guardian-reminders', list).catch(() => {});
      }
    } catch { /* one bad custom reminder never blocks the rest of guardian */ }

    // Burnout — 3h+ of near-continuous activity with me (gaps < 30 min).
    // 6h+ escalates to a stronger "go to sleep" warning (2026-07-21 — this
    // second tier existed in guardian/burnout.js's SessionTimer but was never
    // wired anywhere real; adding it here instead of a separate class reuses
    // the SAME streak-tracking + reasoned nudge pipeline already proven for
    // the 3h tier, rather than a second, disconnected mechanism).
    if (enabled.has('burnout') && g.activity.length >= 4) {
      const a = g.activity;
      let runStart = a[0];
      for (let i = 1; i < a.length; i++) {
        if (a[i] - a[i - 1] > 30 * 60_000) runStart = a[i];
      }
      const streakMs = Date.now() - runStart;
      if (streakMs >= 6 * 3600_000) {
        pushNudge(storageKey, 'burnout-6h', `6+ hours straight with me now 🔴 — seriously, go sleep. Your brain does the actual building overnight, not the screen. Whatever's open will still be here.`, { urgency: 0.7, value: 0.75, cost: 0.3 });
        g.activity = []; // reset the streak after nudging
      } else if (streakMs >= 3 * 3600_000) {
        pushNudge(storageKey, 'burnout', `You've been at it with me for 3+ hours straight 🔥 — take 5 real minutes away from the screen. It'll still be here.`);
        g.activity = []; // reset the streak after nudging
      }
    }

    // Recovery Mode gate (Sammy Book Part 3.3/3.4/Part C, 2026-07-21):
    // "reduce tasks to minimal survival plan" means study-risk and ignored-
    // task nudges — the two checks that push task/exam PRESSURE — go silent
    // while recovery is active. Sleep/food/water/burnout stay on above this
    // point since they support rest and basic functioning, not pressure.
    let inRecovery = false;
    try {
      inRecovery = (await getRecoveryState(storageKey)).active === true;
    } catch (recErr) {
      console.error('[guardian:recovery] state check failed:', recErr?.stack || recErr);
    }

    // Study Guardian (Sammy Book Part 3.2, 2026-07-21) — once/day per subject,
    // only for genuinely high/critical risk (never nag over "low"/"medium" —
    // matches the Book's own "soft: suggestions only" default strictness).
    // Reuses the SAME pushNudge/per-day-dedup mechanism as every other
    // guardian check here, not a separate notification path.
    if (enabled.has('study') && !inRecovery) {
      try {
        const { assessAllSubjects } = await import('./guardian/studyGuardian.js');
        const assessed = await assessAllSubjects(storageKey);
        for (const { subject, risk } of assessed) {
          if (risk.level === 'high' || risk.level === 'critical') {
            const urgency = risk.level === 'critical' ? 0.75 : 0.55;
            pushNudge(
              storageKey,
              `study-${subject.name.toLowerCase()}`,
              `📚 ${subject.name}: ${risk.level} risk — ${risk.why} Worth a real study block today.`,
              { urgency, value: 0.7, cost: 0.4 },
            );
          }
        }
      } catch (studyErr) {
        console.error('[guardian:study] tick failed:', studyErr?.stack || studyErr);
      }
    }

    // Startup Guardian (Sammy Book Part 3.2, 2026-07-21) — once/day per
    // ignored task (open, real deadline, deadline passed). Same pushNudge
    // pipeline as everything else here — "highlight ignored tasks" is the
    // Book's own phrase for this exact behavior.
    if (enabled.has('startup') && !inRecovery) {
      try {
        const { ignoredTasks } = await import('./guardian/startupGuardian.js');
        const ignored = await ignoredTasks(storageKey);
        for (const task of ignored) {
          pushNudge(
            storageKey,
            `startup-ignored-${task.name.toLowerCase()}`,
            `🛠️ "${task.name}" was due ${new Date(task.deadline).toLocaleDateString()} and it's still open — either knock it out or clear it off the list.`,
            { urgency: 0.5, value: 0.6, cost: 0.4 },
          );
        }
      } catch (startupErr) {
        console.error('[guardian:startup] tick failed:', startupErr?.stack || startupErr);
      }
    }
  } catch (guardianErr) {
    console.error('[guardian] tick failed for', storageKey, ':', guardianErr?.stack || guardianErr);
  }
}
// Snapshot the keys into a real array before iterating (2026-07-29, live OOM
// find): _guardianByKey is a plain Map, and guardianFor()'s own LRU "touch"
// (delete-then-reinsert the same key to move it to the MRU end, see its
// comment above) mutates that SAME Map from inside guardianTickFor() —
// called for every key THIS loop visits. A live Map iterator reflects
// insertions made during iteration for any key not yet marked visited; a
// delete+re-set of the CURRENT key (the exact pattern guardianFor uses on
// every call, not just true cache evictions) re-inserts it as a "new" entry
// the iterator hasn't seen yet, so `for (const k of map.keys())` never
// terminates — it revisits the same key forever. Confirmed live: this is
// the actual root cause of a 100% reproducible OOM crash — process.
// memoryUsage() and the V8 GC log showed heap climbing to the 4GB limit
// within ~90s of boot, matching this setTimeout(guardianTick, 15_000)'s
// firing time to the millisecond, with EVERY guardianTickFor() call for the
// local install's one seeded storageKey re-entering before the previous
// one's first await ever resolved (each iteration spawns a new Promise/
// closure that's never freed because the synchronous for-of loop itself
// never yields back to the event loop). A plain array snapshot has no such
// mutation-during-iteration hazard — the loop always visits exactly the
// keys that existed the instant guardianTick() was called, once each,
// regardless of what guardianFor()'s touch does to the live Map afterward.
function guardianTick() {
  for (const storageKey of [..._guardianByKey.keys()]) guardianTickFor(storageKey).catch(() => {});
}
setInterval(guardianTick, 5 * 60_000);

// Alarms reach Telegram from the server, not from the dashboard: the dashboard's
// poll can be off (demo mode) or closed, and a reminder must still arrive.
// Same due rule as /api/alarms/due; the dedupe key includes snoozeUntil, so a
// snoozed alarm is sent again at its new time and not before.
setInterval(async () => {
  if (!telegramAlertsConfigured()) return;
  try {
    const now = Date.now();
    for (const a of await listAlarms(LOCAL_STORAGE_KEY)) {
      if (a.dismissed) continue;
      const due = now >= new Date(a.snoozeUntil || a.at).getTime() &&
        now - new Date(a.at).getTime() < 6 * 3600_000;
      if (due) sendTelegramAlert(`⏰ Reminder: ${a.label || 'your alarm'}`, `alarm:${a.id}:${a.snoozeUntil || a.at}`).catch(() => {});
    }
  } catch (e) { console.error('[telegram-alert] alarm check failed:', e?.message || e); }
}, 30_000);
guardianFor(LOCAL_STORAGE_KEY); // seed immediately — local install has exactly one always-known user
setTimeout(guardianTick, 15_000); // first pass shortly after boot

app.get('/api/guardian/nudge', (req, res) => {
  const storageKey = storageKeyForCtx(req.ctx);
  const g = guardianFor(storageKey);
  g.lastPollAt = Date.now(); // dashboard-is-open signal for idle check-ins
  res.json({ nudge: g.nudges.shift() || null });
});

// ── Alarm endpoints — the dashboard's mobile-style ring ──────────────────────
app.get('/api/alarms', async (req, res) => {
  const storageKey = storageKeyForCtx(req.ctx);
  res.json({ alarms: (await listAlarms(storageKey)).filter(a => !a.dismissed) });
});
app.get('/api/alarms/due', async (req, res) => {
  const storageKey = storageKeyForCtx(req.ctx);
  const now = Date.now();
  const due = (await listAlarms(storageKey)).find(a =>
    !a.dismissed && now >= new Date(a.snoozeUntil || a.at).getTime() &&
    now - new Date(a.at).getTime() < 6 * 3600_000); // stale alarms (>6h old) don't ring
  res.json({ alarm: due || null });
});
app.post('/api/alarms/dismiss', async (req, res) => {
  const storageKey = storageKeyForCtx(req.ctx);
  const alarms = (await listAlarms(storageKey)).map(a => (a.id === req.body?.id ? { ...a, dismissed: true } : a));
  await setUserStore(storageKey, 'sammy-alarms', alarms);
  res.json({ ok: true });
});
app.post('/api/alarms/snooze', async (req, res) => {
  const storageKey = storageKeyForCtx(req.ctx);
  const mins = Math.min(60, Math.max(1, Number(req.body?.minutes) || 5));
  const alarms = (await listAlarms(storageKey)).map(a =>
    a.id === req.body?.id ? { ...a, snoozeUntil: new Date(Date.now() + mins * 60_000).toISOString() } : a);
  await setUserStore(storageKey, 'sammy-alarms', alarms);
  res.json({ ok: true, minutes: mins });
});

// ── Guardian custom reminders (2026-08-28) — user-created, named, recurring
// check-ins ("remind me to drink water every 1.5 hours"). Read/written by
// guardianTickFor() above; these three routes are the Settings-side CRUD.
app.get('/api/guardian/reminders', async (req, res) => {
  const storageKey = storageKeyForCtx(req.ctx);
  const list = await getUserStore(storageKey, 'guardian-reminders').catch(() => null);
  res.json({ ok: true, reminders: Array.isArray(list) ? list : [] });
});
app.post('/api/guardian/reminders', async (req, res) => {
  const storageKey = storageKeyForCtx(req.ctx);
  const name = String(req.body?.name || '').trim().slice(0, 60);
  const message = String(req.body?.message || '').trim().slice(0, 200);
  const intervalMinutes = Math.max(5, Math.min(1440, Number(req.body?.intervalMinutes) || 60));
  if (!name || !message) return res.status(400).json({ ok: false, error: 'name and message are both required' });
  const list = (await getUserStore(storageKey, 'guardian-reminders').catch(() => null)) || [];
  const reminder = {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    name, message, intervalMinutes, active: true,
    createdAt: new Date().toISOString(), lastFiredAt: null,
  };
  list.push(reminder);
  await setUserStore(storageKey, 'guardian-reminders', list);
  res.json({ ok: true, reminder });
});
app.delete('/api/guardian/reminders/:id', async (req, res) => {
  const storageKey = storageKeyForCtx(req.ctx);
  const list = (await getUserStore(storageKey, 'guardian-reminders').catch(() => null)) || [];
  const next = list.filter((r) => r.id !== req.params.id);
  await setUserStore(storageKey, 'guardian-reminders', next);
  res.json({ ok: true, removed: next.length !== list.length });
});

// ── VOICE CLONE — local XTTS server (voice/clone_server.py on :8790, ₹0) ─────
// Enroll once (20-40s of the user's voice as WAV) → Sammy can speak in it.
// The clone server is OPTIONAL: if it's down or slow, Edge TTS answers instead,
// so voice never breaks. Reference audio never leaves this machine.
const VOICE_REF = path.join(process.cwd(), 'memory', 'voice_ref.wav');
const CLONE_URL = process.env.CLONE_SERVER_URL || 'http://127.0.0.1:8790';
// Found via overnight audit (2026-07-12): this was hardcoded to one operator's own
// personal Python install path — voice cloning, the headline feature, was
// silently dead-on-arrival for every other user (fs.existsSync just failed
// and Edge TTS quietly took over with no signal, compounding the silent-
// fallback issue below). Resolve a real interpreter on THIS machine instead:
// explicit env override first, then the two standard Windows launchers.
function resolvePythonExe() {
  if (process.env.PYTHON_PATH && fs.existsSync(process.env.PYTHON_PATH)) return process.env.PYTHON_PATH;
  // A bare `python`/`py` PATH lookup can resolve to a totally different
  // interpreter than the one with the venv's torch/TTS packages installed
  // (found live 2026-07-12 — the clone server crashed on `import torch` the
  // moment generic resolution won a race against the right install). Rather
  // than hardcode any one machine's install path in source (Founder Directive
  // 2026-07-16 — no per-user/per-machine assumptions), each operator can pin
  // their known-good interpreter via PYTHON_CLONE_VENV_PATH in .env; unset by
  // default so a fresh install never inherits a path that isn't theirs.
  const PINNED_VENV_PATH = process.env.PYTHON_CLONE_VENV_PATH;
  if (PINNED_VENV_PATH && fs.existsSync(PINNED_VENV_PATH)) return PINNED_VENV_PATH;
  for (const [cmd, args] of [['py', ['-3.11', '-c', 'import sys; print(sys.executable)']], ['py', ['-c', 'import sys; print(sys.executable)']], ['python', ['-c', 'import sys; print(sys.executable)']]]) {
    try {
      const out = execFileSync(cmd, args, { windowsHide: true, timeout: 5000 }).toString().trim();
      if (out && fs.existsSync(out)) return out;
    } catch { /* launcher not found or failed — try next */ }
  }
  return null;
}
const PYTHON_EXE = resolvePythonExe();
if (!PYTHON_EXE) console.log('[clone] no Python interpreter found on this machine — voice cloning will stay on Edge TTS until one is installed (py.exe or python.exe on PATH)');

// Auto-start the local clone engine whenever a voice is enrolled — zero manual
// steps. Crashes restart lazily on the next check; missing Python/libs simply
// leave Edge TTS in charge (voice never breaks).
let cloneProc = null;
function ensureCloneServer() {
  if (cloneProc) return;
  if (!fs.existsSync(VOICE_REF) || !PYTHON_EXE) return;
  try {
    cloneProc = spawn(PYTHON_EXE, [path.join(process.cwd(), 'voice', 'clone_server.py')], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, COQUI_TOS_AGREED: '1' },
    });
    cloneProc.stdout.on('data', (d) => console.log('[clone]', String(d).trim()));
    cloneProc.stderr.on('data', (d) => { const s = String(d).trim(); if (s && !/%\|/.test(s)) console.log('[clone:err]', s.slice(0, 200)); });
    cloneProc.on('exit', (code) => { console.log(`[clone] engine exited (${code})`); cloneProc = null; });
    console.log('[clone] engine starting…');
  } catch (e) {
    console.log('[clone] spawn failed:', e.message);
    cloneProc = null;
  }
}
ensureCloneServer(); // boot-time: if a voice is enrolled, warm the engine now
setInterval(ensureCloneServer, 5 * 60_000); // self-heal if it ever crashes
process.on('exit', () => { try { cloneProc?.kill(); } catch { /* noop */ } });

// Voice clone is device/installation-scoped by design (Phase E, MEM-005) — a
// single CPU-bound XTTS engine per machine, not something that can be safely
// multiplied per hosted account. Honest decline for hosted, matching the
// WEB-004 pattern already used for device-control actions.
app.post('/api/voice/enroll', (req, res) => {
  if (HOSTED_MODE) return res.status(400).json({ error: 'desktop_only', message: 'Voice cloning needs the downloaded desktop app — it runs a local voice engine on your own machine.' });
  const b64 = (req.body?.audio || '').toString();
  if (!b64) return res.status(400).json({ error: 'audio required' });
  try {
    const buf = Buffer.from(b64, 'base64');
    if (buf.length < 100_000) return res.status(400).json({ error: 'too_short', message: 'Record at least ~20 seconds bro — short clips make bad clones.' });
    fs.writeFileSync(VOICE_REF, buf);
    setStore('voice-clone', { enrolled: true, at: new Date().toISOString(), bytes: buf.length });
    res.json({ ok: true, message: 'Voice saved. Toggle "Speak in my voice" to hear it.' });
  } catch (e) {
    res.status(500).json({ error: 'enroll_failed', detail: String(e.message) });
  }
});

app.post('/api/voice/use', (req, res) => {
  if (HOSTED_MODE) return res.status(400).json({ error: 'desktop_only', message: 'Voice cloning needs the downloaded desktop app.' });
  const enabled = !!req.body?.enabled;
  if (enabled && !fs.existsSync(VOICE_REF)) {
    return res.status(400).json({ error: 'not_enrolled', message: 'Record your voice first.' });
  }
  setStore('voice-clone-enabled', enabled);
  res.json({ ok: true, enabled });
});

app.get('/api/voice/status', async (_req, res) => {
  let serverUp = false;
  try {
    const r = await fetch(`${CLONE_URL}/health`, { signal: AbortSignal.timeout(1500) });
    serverUp = r.ok;
  } catch { /* clone server not running */ }
  res.json({
    enrolled: !HOSTED_MODE && !!getStore('voice-clone')?.enrolled && fs.existsSync(VOICE_REF),
    enabled: !HOSTED_MODE && !!getStore('voice-clone-enabled'),
    cloneServerUp: !HOSTED_MODE && serverUp,
  });
});

// ── Switchable voices — a curated set of Edge Neural voices the user can pick ──
// Each is real + free (msedge-tts). "clone" is the user's own enrolled voice.
// Selection persists in the store ('tts-voice'); a per-request `voice` overrides.
const TTS_VOICES = [
  { id: 'en-US-AndrewMultilingualNeural', label: 'Andrew', tone: 'warm · male',   accent: 'US' },
  { id: 'en-US-BrianMultilingualNeural',  label: 'Brian',  tone: 'casual · male', accent: 'US' },
  { id: 'en-US-AvaMultilingualNeural',    label: 'Ava',    tone: 'bright · female', accent: 'US' },
  { id: 'en-US-EmmaMultilingualNeural',   label: 'Emma',   tone: 'soft · female', accent: 'US' },
  { id: 'en-GB-RyanNeural',               label: 'Ryan',   tone: 'crisp · male',  accent: 'UK' },
  { id: 'en-GB-SoniaNeural',              label: 'Sonia',  tone: 'elegant · female', accent: 'UK' },
  { id: 'en-IN-PrabhatNeural',            label: 'Prabhat',label_tone: '', tone: 'calm · male', accent: 'India' },
  { id: 'en-IN-NeerjaNeural',             label: 'Neerja', tone: 'friendly · female', accent: 'India' },
  { id: 'en-AU-WilliamNeural',            label: 'William',tone: 'chill · male',  accent: 'AU' },
];
const TTS_VOICE_IDS = new Set(TTS_VOICES.map((v) => v.id));
const DEFAULT_VOICE = 'en-US-AndrewMultilingualNeural';
// Which Edge voice THIS account prefers — real per-account preference (Edge
// TTS is a free, unlimited, per-request API call, nothing device-heavy about
// it), unlike voice CLONE below which is genuinely installation-scoped.
async function pickVoice(requested, storageKey) {
  if (requested && TTS_VOICE_IDS.has(requested)) return requested;
  const saved = await getUserStore(storageKey, 'tts-voice');
  if (typeof saved === 'string' && TTS_VOICE_IDS.has(saved)) return saved;
  return DEFAULT_VOICE;
}

// GET /api/voices — the catalog + current selection + clone availability.
// cloneEnrolled/cloneEnabled describe THIS INSTALLATION's shared clone engine
// (see VOICE_REF below) — correctly the same answer for every request on a
// local install, and honestly "never available" for a hosted account (Phase E:
// a CPU-bound per-request ML inference server can't be multiplied per hosted
// account under the ₹0 law — this stays a desktop-only capability by design,
// not an oversight).
app.get('/api/voices', async (req, res) => {
  const storageKey = storageKeyForCtx(req.ctx);
  res.json({
    voices: TTS_VOICES,
    selected: await pickVoice(null, storageKey),
    cloneEnrolled: !HOSTED_MODE && fs.existsSync(VOICE_REF),
    cloneEnabled: !HOSTED_MODE && !!getStore('voice-clone-enabled'),
  });
});
// POST /api/voice/select  { voice }  — persist the chosen voice, per account.
app.post('/api/voice/select', async (req, res) => {
  const storageKey = storageKeyForCtx(req.ctx);
  const v = String(req.body?.voice || '');
  if (!TTS_VOICE_IDS.has(v)) return res.status(400).json({ error: 'unknown_voice' });
  await setUserStore(storageKey, 'tts-voice', v);
  res.json({ ok: true, selected: v });
});

// POST /api/tts  { text, emotion?, voice? }
// Clone-first when enabled + clone server alive; else the selected Edge voice.
// Livelier presets — warmer/bubblier than flat TTS.
const TTS_EMOTIONS = {
  excited:    { rate: 1.22, pitch: '+3st' },
  warm:       { rate: 1.09, pitch: '+1st' },
  gentle:     { rate: 0.92, pitch: '-1st' },
  calm:       { rate: 1.00, pitch: '-1st' },
  reflective: { rate: 0.95, pitch: '-1st' },
};

app.post('/api/tts', async (req, res) => {
  const storageKey = storageKeyForCtx(req.ctx);
  const text = (req.body?.text || '').toString()
    .replace(/[\u{1F000}-\u{1FFFF}]/gu, '')
    .replace(/[★☆✓✗◆◇▶▼━─═]/g, '')
    .replace(/\*+|#{1,6}\s?|`+/g, '')
    .replace(/['"]/g, ' ')
    .replace(/\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);

  if (!text || text.length < 2) return res.status(400).json({ error: 'text required' });

  // 1) CLONED VOICE — when enrolled + enabled + the local XTTS server answers.
  // CPU inference ≈ 2-3s per word, so speak the first couple of sentences in
  // HIS voice (the full reply is still on screen) instead of timing out.
  // { fast: true } skips the clone — live voice-mode conversation stays snappy
  // (~1s Edge) while text chat and briefings keep the cloned voice.
  if (!HOSTED_MODE && !req.body?.fast && getStore('voice-clone-enabled') && fs.existsSync(VOICE_REF)) {
    try {
      const sentences = text.match(/[^.!?]+[.!?]*/g) || [text];
      let cloneText = '';
      for (const s of sentences) {
        if ((cloneText + s).length > 170) break;
        cloneText += s;
      }
      cloneText = (cloneText || text.slice(0, 170)).trim();
      const r = await fetch(`${CLONE_URL}/tts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: cloneText, speaker_wav: VOICE_REF, language: 'en' }),
        signal: AbortSignal.timeout(60_000),
      });
      if (r.ok) {
        const wav = Buffer.from(await r.arrayBuffer());
        if (wav.length > 1000) {
          res.setHeader('Content-Type', 'audio/wav');
          res.setHeader('Cache-Control', 'no-store');
          // Exposed so the client can tell "cloned" apart from "fallback" —
          // Access-Control-Expose-Headers needed because custom headers are
          // invisible to fetch()'s Response.headers across origins otherwise.
          res.setHeader('X-Sammy-Voice', 'clone');
          res.setHeader('Access-Control-Expose-Headers', 'X-Sammy-Voice');
          return res.end(wav);
        }
      }
    } catch { /* clone server down/slow → Edge fallback below, voice never breaks */ }
  }

  // 2) EDGE TTS — the always-works default, in the user's SELECTED voice.
  // Found via overnight audit (2026-07-12): a clone→Edge fallback here was
  // completely silent — no header, no field, nothing telling the client (or
  // the user) that Sammy just switched voices. That directly violates the
  // founder's explicit rule ("fallback voice + TELL him it was a fallback").
  // The X-Sammy-Voice header lets the client announce it once per session.
  const wasWantingClone = !HOSTED_MODE && !req.body?.fast && getStore('voice-clone-enabled') && fs.existsSync(VOICE_REF);
  const prosody = TTS_EMOTIONS[req.body?.emotion] || TTS_EMOTIONS.warm;
  // "Always-works default" wasn't, in practice — a bare transient DNS/connect
  // hiccup on Edge's WebSocket endpoint (observed live, 2026-07-17: a real
  // `getaddrinfo ENOTFOUND speech.platform.bing.com`, gone on the very next
  // attempt seconds later) killed the ONE path this whole function exists to
  // never break. One short retry before the honest 500 — same discipline as
  // the search-retry fix elsewhere tonight, applied to the always-on voice path.
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 400));
    try {
      const edgeTTS = new MsEdgeTTS();
      await edgeTTS.setMetadata(await pickVoice(req.body?.voice, storageKey), OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
      const { audioStream } = edgeTTS.toStream(text, prosody);
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Sammy-Voice', wasWantingClone ? 'fallback' : 'edge');
      res.setHeader('Access-Control-Expose-Headers', 'X-Sammy-Voice');
      audioStream.pipe(res);
      audioStream.on('error', () => { if (!res.headersSent) res.status(500).end(); else res.end(); });
      return;
    } catch (e) {
      lastErr = e;
    }
  }
  if (!res.headersSent) res.status(500).json({ error: 'tts_failed', detail: String(lastErr?.message) });
});

// ── BYO-KEY — the user's own free API keys, tried before the shared pool ─────
// FLOW: on first run Sammy asks for ONE (ideally 2) free Groq keys.
// The user can SKIP — then they ride the built-in 40-key pool. If their own key
// ever fails/quota-outs, we fall straight through to the pool automatically, so
// voice + brain never break. Keys live ONLY in the local store (never uploaded).
const GROQ_KEY_RE = /^gsk_[A-Za-z0-9]{20,}$/;      // Groq keys look like gsk_…
const GEMINI_KEY_RE = /^AIza[A-Za-z0-9_\-]{20,}$/; // Gemini/Google keys look like AIza…

// STORAGE and CONSUMPTION are now both per-account (2026-07-08, AI-002 —
// core/ai.js's setUserApiKeys/GROQ_KEYS/GEMINI_KEYS were rearchitected to a
// Map keyed by storageKey instead of one global pool). BYOK now genuinely
// works for hosted accounts too, not just the local install.
async function userGroqKeys(storageKey) {
  const v = await getUserStore(storageKey, 'user-api-keys');
  return Array.isArray(v?.groq) ? v.groq.filter((k) => GROQ_KEY_RE.test(k)) : [];
}
async function userGeminiKeys(storageKey) {
  const v = await getUserStore(storageKey, 'user-api-keys');
  return Array.isArray(v?.gemini) ? v.gemini.filter((k) => GEMINI_KEY_RE.test(k)) : [];
}
// Push THIS account's saved keys into the brain (core/ai.js), scoped to their
// own storageKey — safe to call for any account now, not just local install.
async function syncUserKeysToBrain(storageKey) {
  try { setUserApiKeys(storageKey, { groq: await userGroqKeys(storageKey), gemini: await userGeminiKeys(storageKey) }); } catch { /* never blocks */ }
}
syncUserKeysToBrain(LOCAL_STORAGE_KEY); // boot-time: honour whatever the local install's user saved last run

// GET /api/keys/status — what's active (never returns the actual key values).
app.get('/api/keys/status', async (req, res) => {
  const storageKey = storageKeyForCtx(req.ctx);
  const groq = (await userGroqKeys(storageKey)).length;
  const gemini = (await userGeminiKeys(storageKey)).length;
  const poolGroq = (() => { let n = 0; for (let i = 1; i <= 200; i++) { const k = process.env[`GROK_API_KEY_${i}`]; if (k && !k.startsWith('your_')) n++; } return n; })();
  res.json({ userGroq: groq, userGemini: gemini, usingOwnKeys: groq > 0, poolAvailable: poolGroq > 0, brain: getUserKeyCounts?.(storageKey) });
});

// POST /api/keys  { groq?: string[], gemini?: string[] }  — save the user's keys.
// Validates format server-side; rejects junk so we never store garbage. Capped
// at 5 each to keep the store sane. Returns counts only, never the values back.
app.post('/api/keys', async (req, res) => {
  const storageKey = storageKeyForCtx(req.ctx);
  const inGroq = Array.isArray(req.body?.groq) ? req.body.groq : (req.body?.groq ? [req.body.groq] : []);
  const inGem = Array.isArray(req.body?.gemini) ? req.body.gemini : (req.body?.gemini ? [req.body.gemini] : []);
  const groq = [...new Set(inGroq.map((k) => String(k || '').trim()))].filter((k) => GROQ_KEY_RE.test(k)).slice(0, 5);
  const gemini = [...new Set(inGem.map((k) => String(k || '').trim()))].filter((k) => GEMINI_KEY_RE.test(k)).slice(0, 5);
  const rejected = (inGroq.length + inGem.length) - (groq.length + gemini.length);
  await setUserStore(storageKey, 'user-api-keys', { groq, gemini, at: new Date().toISOString() });
  await syncUserKeysToBrain(storageKey);
  res.json({ ok: true, saved: { groq: groq.length, gemini: gemini.length }, rejected: Math.max(0, rejected) });
});

// DELETE /api/keys — user chose to stop using their own keys (back to the pool).
app.delete('/api/keys', async (req, res) => {
  const storageKey = storageKeyForCtx(req.ctx);
  await setUserStore(storageKey, 'user-api-keys', { groq: [], gemini: [], at: new Date().toISOString() });
  await syncUserKeysToBrain(storageKey);
  res.json({ ok: true, cleared: true });
});

// POST /api/stt  { audio: base64, mimeType?: string }
// Transcribes mic audio via Groq Whisper. Accuracy tuning: temperature 0, a
// vocabulary prompt biased to Sammy's world (commands, Telugu song names), and
// key rotation across the whole pool so one rate-limited key never breaks STT.
// Generic command vocabulary — biased to Sammy's WORLD (commands/apps), never to
// any one person's name or songs, so it works for every user everywhere.
// Founder vision audit round 2 (2026-07-16): extended with common dev/tech
// terms Whisper reliably mishears without a bias hint ("VS Code" -> "the
// scored", "C#" -> "see sharp", "GitHub" -> "get hub") — Whisper's own
// documented prompt-biasing mechanism is the RIGHT place to fix this (biases
// recognition AT THE SOURCE, before any text-level guessing is even
// possible), not a post-hoc string-replace patch. Still fully generic — no
// personal names, works identically for every user.
// Kept in sync with newer command vocabulary as features land (2026-07-23:
// added price alerts/forex, PC linking, news preferences, power plan — all
// added to actionEngine.js this session but never added here, so Whisper had
// zero bias toward recognizing them; short domain phrases are exactly where
// prompt-biasing matters most).
const STT_PROMPT =
  'Sammy, alarm, schedule, reminder, YouTube, Spotify, Apple Music, Amazon Music, ' +
  'volume, brightness, screenshot, open, play, pause, next, study mode, ' +
  'good morning, gym, dinner, lunch, snooze, dismiss, VS Code, GitHub, GitLab, ' +
  'C#, C++, JavaScript, TypeScript, Python, Node.js, Notion, Discord, Slack, ' +
  'Chrome, Edge, Firefox, WhatsApp, Notepad, PowerShell, terminal, repo, ' +
  'clipboard, nickname, deep research, price alert, crypto, Bitcoin, forex, ' +
  'rupee, dollar, exchange rate, link this PC, unlink this PC, is my PC linked, ' +
  'hide news, unhide news, news preferences, power plan, battery saver, ' +
  'high performance, notifications, mute, unmute, scene, study risk, startup task, ' +
  'deep work, coverage, dark mode, light mode, flush DNS, restart explorer, ' +
  'air quality, AQI, pollution, PM2.5. Telugu in English letters: cheyyi, cheyava, pettu, penchu, penchava, tagginchu, tagginchava, koncham, inka, aapu, aapeyyi, teruvu, moseyi, vethuku, teeyi, entha, enti, ela undi, paata, mariyu, taruvata.';

// Second-layer, honest backstop: even with prompt-biasing, some ASR
// mishears of short/unusual tech terms slip through as a genuinely
// different valid word or phrase — see voice/asrCorrections.js for the
// curated table and reasoning; factored out into its own module so it's
// independently unit-testable (server.js has no test-facing exports).

async function sttKeys(storageKey) {
  // User's own Groq keys FIRST (BYO-key), then the shared pool as automatic fallback.
  const keys = [...(await userGroqKeys(storageKey))];
  for (let i = 1; i <= 200; i++) {
    const k = process.env[`GROK_API_KEY_${i}`];
    if (k && !k.startsWith('your_')) keys.push(k);
  }
  return keys;
}
let _sttIdx = 0;

app.post('/api/stt', async (req, res) => {
  const { audio, mimeType = 'audio/webm' } = req.body || {};
  if (!audio) return res.status(400).json({ error: 'audio required' });

  const keys = await sttKeys(storageKeyForCtx(req.ctx));
  if (!keys.length) return res.status(503).json({ error: 'no_stt_key' });

  const buffer = Buffer.from(audio, 'base64');
  const ext = mimeType.includes('mp4') ? 'mp4' : mimeType.includes('ogg') ? 'ogg' : mimeType.includes('wav') ? 'wav' : 'webm';

  let lastDetail = '';
  // Latency: a voice command is waiting on this call. Instead of trying keys strictly one after another with a 30 s timeout each
  // (one hung or rate-limited key cost seconds), attempts are HEDGED: the next key starts if the previous has not answered within
  // 1.2 s, the first success wins, and each attempt gives up after 5 s. A retired model (404) advances the model for later attempts.
  let sttModelIdx = 0;
  const attemptKey = async (key) => {
    const fd = new FormData();
    fd.append('file', new Blob([buffer], { type: mimeType }), `recording.${ext}`);
    fd.append('model', WHISPER_MODELS[Math.min(sttModelIdx, WHISPER_MODELS.length - 1)]);
    fd.append('response_format', 'verbose_json');   // segment confidence, so garbage / low-confidence transcripts are rejected rather than acted on
    fd.append('language', 'en');
    fd.append('temperature', '0');
    fd.append('prompt', STT_PROMPT);
    const r = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: fd, signal: AbortSignal.timeout(buffer.length > 3_000_000 ? 30000 : 5000) });
    if (r.ok) return await r.json();
    const err = new Error(await r.text().catch(() => '') || String(r.status)); err.status = r.status;
    if (r.status === 404) sttModelIdx++;
    throw err;
  };
  const maxAttempts = Math.min(8, keys.length);
  let won = null;
  try {
    won = await new Promise((resolve, reject) => {
      let started = 0, failed = 0, settled = false; let timer = null;
      const launch = () => {
        if (settled || started >= maxAttempts) return;
        const key = keys[_sttIdx % keys.length]; _sttIdx = (_sttIdx + 1) % keys.length; started++;
        timer = setTimeout(launch, 1200);                                      // hedge: if this one is slow, start another alongside it
        attemptKey(key).then((d) => { if (!settled) { settled = true; clearTimeout(timer); resolve(d); } }, (e) => {
          lastDetail = String(e.message || e); failed++;
          if (e.status && e.status !== 429 && e.status !== 401 && e.status !== 404) { if (!settled) { settled = true; clearTimeout(timer); reject(e); } return; }   // not a quota/auth/model problem: stop
          clearTimeout(timer); if (failed >= started) { if (started >= maxAttempts) { if (!settled) { settled = true; reject(e); } } else launch(); }
        });
      };
      launch();
    });
  } catch { won = null; }
  if (won) {
    const text = (won.text || '').trim();
    if (text && (sttTooUncertain(won.segments) || sttIsGarbage(text))) return res.json({ text: '', rejected: 'low_confidence' });
    return res.json({ text: correctAsrMishears(text) });
  }
  res.status(500).json({ error: 'stt_failed', detail: lastDetail.slice(0, 300) });
});

// Cached at startup + re-checkable — surfaced via /api/voice/mic-check so the
// dashboard can show a real warning banner instead of silently mis-hearing.
let _micCheck = { ok: null, device: null, warning: null };
app.get('/api/voice/mic-check', async (_req, res) => {
  try { res.json(_micCheck); } catch (e) { res.status(500).json({ error: String(e.message) }); }
});

// ── V3 AGENT LOOP (2026-08-27) ──────────────────────────────────────────────
// The structured, tool-calling mission engine: UNDERSTAND → PLAN → ACT →
// OBSERVE → VERIFY → RECOVER. Mounted ALONGSIDE /api/chat rather than replacing
// it — /api/chat remains the conversational path, /api/v3/mission is the agent
// path. Routes live in agent/v3/routes.js; this file is already large enough.
//
// The actor is resolved with the SAME storageKeyForCtx() every other endpoint
// uses, so v3 missions inherit the existing auth and per-user memory isolation
// instead of inventing a second, weaker notion of who is asking.
mountBriefRoutes(app, { storageKeyFor: (req) => storageKeyForCtx(req.ctx), localKey: LOCAL_STORAGE_KEY, deliver: (key, id, text) => { const g = guardianFor(key); const before = g.nudges.length + Object.keys(g.fired).length; pushNudge(key, id, text, { urgency: 0.6, value: 0.8, cost: 0.2 }); return Object.keys(g.fired).length + g.nudges.length > before ? { delivered: true } : { delivered: false, reason: 'held back by the proactivity gate (quiet hours, daily limit or already shown)' }; } }); // Phase 32: daily brief + gentle nudges (off by default)
mountManualFixRoutes(app); // Phase 26: the user's own clicks in Sammy Browser → brain/lessons.js (lessons source only)
mountFirstRunRoutes(app);  // Phase 18: first-run consent state + reopen
mountCompanionRoutes(app); // Phase 17: Sammy Companion (real Chrome/Edge) — WS on 127.0.0.1 + /api/companion/*
// Phase 24: the activity tracker runs only when the user switched "activity" on (off by default); a failure never blocks startup.
import('./brain/activity.js').then((m) => m.ensureActivityTracker()).catch((e) => console.warn('[activity] not started:', e?.message));
mountV3Routes(app, { resolveActor: (req) => ({
  storageKey: storageKeyForCtx(req.ctx),
  authMode: req.ctx?.authMode || 'local',
}) });

// ── BIND ADDRESS (Phase 1A, 2026-08-25) ─────────────────────────────────────
// P0 closed here. Previously `app.listen(PORT, …)` passed no host, so Node bound
// `::` (all interfaces, dual-stack). PROVEN on the wire before this change:
//   listener      : ::  8788
//   GET http://192.168.0.112:8788/api/health  ->  HTTP 200, no credentials
//   interfaces    : Wi-Fi 192.168.0.112 · Tailscale 100.64.0.10
// That exposed /api/chat and /api/action — which drive real PowerShell desktop
// control, keystroke injection and filesystem operations — to anyone on the
// LAN, and via Tailscale potentially to the whole tailnet, with REQUIRE_AUTH
// off.
//
// Rule now enforced in code, not in configuration:
//   * local desktop install  -> loopback ONLY. A desktop agent has no reason to
//     accept a remote connection; the UI is on the same machine.
//   * hosted deployment      -> may bind all interfaces, but ONLY when auth is
//     actually required. Hosted + REQUIRE_AUTH=false is refused outright rather
//     than silently serving anonymous desktop control.
// SAMMY_BIND_HOST overrides for a deliberate operator choice (e.g. binding to a
// specific private interface), and is logged loudly so it can never be silent.
const BIND_HOST = (() => {
  const override = (process.env.SAMMY_BIND_HOST || '').trim();
  if (override) return override;
  return HOSTED_MODE ? '0.0.0.0' : '127.0.0.1';
})();
if (HOSTED_MODE && !REQUIRE_AUTH && !process.env.SAMMY_BIND_HOST) {
  console.error('\n  ✖ REFUSING TO START: SAMMY_MODE=hosted with REQUIRE_AUTH!=true would expose');
  console.error('    desktop-control endpoints anonymously on all interfaces.');
  console.error('    Set REQUIRE_AUTH=true, or run without SAMMY_MODE=hosted for a local install.\n');
  process.exit(1);
}
if (BIND_HOST !== '127.0.0.1' && BIND_HOST !== 'localhost') {
  console.warn(`\n  ⚠ Sammy is binding to ${BIND_HOST} (non-loopback). Desktop-control endpoints`);
  console.warn(`    are reachable from the network. REQUIRE_AUTH=${REQUIRE_AUTH}.\n`);
}

// IPv6 loopback companion listener. REGRESSION I CAUSED AND CAUGHT (2026-08-25):
// binding only '127.0.0.1' closed the network exposure correctly but broke every
// client that connects to the NAME "localhost" — on Windows that resolves to
// ::1 FIRST (verified: dns.lookup('localhost') -> [::1, 127.0.0.1]). The
// benchmark harness uses http://localhost:8788, so it got ECONNREFUSED and
// logged 16 spurious "server recovered" retries in one 35-test run, while a
// probe using the literal 127.0.0.1 saw zero failures. Same-host loopback over
// IPv6 is exactly as private as over IPv4, so binding both keeps the security
// property while restoring name-based localhost. Best-effort: a machine with
// IPv6 disabled simply skips it.
const startedListeners = [];

// ── TERMINAL ERROR MIDDLEWARE (2026-08-25, forensic finding A2 — corrected) ──
// The audit claimed ~15 async routes could crash the process on a rejected
// handler. EMPIRICALLY FALSE on this stack: Express 5 auto-forwards async
// rejections to the error chain (proven with a live probe). The REAL residual
// defect was that no error middleware existed, so those rejections became
// Express's default HTML 500 — opaque to the JSON-speaking UI and invisible to
// error monitoring. This terminal handler converts every uncaught route error
// into an honest JSON 500 with a bounded detail string. Mounted LAST so every
// route is covered by construction, including routes added tomorrow.
app.use((err, _req, res, _next) => {
  console.error('🔴 route error:', err && err.stack ? err.stack : err);
  if (res.headersSent) { try { res.end(); } catch { /* socket already gone */ } return; }
  res.status(500).json({
    error: 'internal_error',
    message: 'Something went wrong on my side handling that — try again in a moment.',
    detail: String((err && err.message) || err || 'unknown').slice(0, 200),
  });
});

// Socket-lifetime hardening (Phase 1B). Node's defaults are keepAliveTimeout
// 5s / headersTimeout 60s. A client that pauses longer than 5s between requests
// on a pooled connection can race the server's idle close and surface a generic
// "fetch failed". Raising the idle window above any realistic client pause is
// the standard production hardening (same reason it is raised behind a load
// balancer). Applied as robustness — NOT yet proven to be the cause of the
// observed harness "server recovered" events; that is measured below.
function hardenSockets(s) {
  s.keepAliveTimeout = 65000;
  s.headersTimeout = 70000;
  s.requestTimeout = 0; // long desktop actions legitimately exceed any fixed cap
}
const server = app.listen(PORT, BIND_HOST, (listenError) => {
  // Express 5 calls this callback for a FAILED bind too. A second copy used to carry on: it took the "Hey Sammy" microphone
  // while the first copy kept the screen overlay's port, so Sammy heard the user and showed nothing (2026-12-08).
  if (listenError) {
    console.error(listenError.code === 'EADDRINUSE'
      ? `\n❌ Port ${PORT} is already in use — another Sammy instance is probably running.\n   Close it first, or start this one with PORT=<other> .\n`
      : `\n❌ Listener error: ${listenError.message}\n`);
    process.exit(1);
  }
  useLocalServer(`http://127.0.0.1:${PORT}`);   // phone commands take the same path as the laptop's
  startedListeners.push(BIND_HOST);
  hardenSockets(server);
  // "Hey Sammy" in the background (no window, no browser). Obeys the listening consent / pause / quiet hours; one per PC.
  import('./voice/wakeDaemon.js').then((m) => m.startWakeDaemon({ port: PORT })).then((r) => { if (r && !r.started && r.why !== 'disabled') console.log('[wake]', r.why); }).catch((e) => console.error('[wake] could not start:', e.message));
  // Errors after a successful bind (a failed bind is handled at the top of this callback).
  server.on('error', (e) => {
    console.error('\n❌ Listener error:', e);
    process.exit(1);
  });
  if (BIND_HOST === '127.0.0.1') {
    const v6 = app.listen(PORT, '::1', (v6Error) => {
      if (v6Error) return;                                  // reported by the 'error' handler below
      startedListeners.push('::1');
      hardenSockets(v6);
      console.log(`     also listening on [::1]:${PORT} (IPv6 loopback — "localhost" resolves here first on Windows)`);
    });
    v6.on('error', (e) => {
      console.warn(`     note: IPv6 loopback listener unavailable (${e.code}). Clients using the name "localhost" may fail; use 127.0.0.1.`);
    });
  }
  console.log(`\n  🟢 Sammy V1 API on http://localhost:${PORT}  (bound to ${BIND_HOST})`);
  console.log(`     health: /api/health · chat: POST /api/chat · briefing: /api/briefing\n`);
  // Warm everything that causes first-use lag, in parallel, non-blocking:
  initRecall?.(LOCAL_STORAGE_KEY).catch(() => {}); // semantic recall model (~10s) — local install's own curated memory only; a hosted account calls indexCuratedMemory(itsOwnStorageKey) on first use instead
  // RAG: try local engine first (in-process), fall back to HTTP adapter if RAG_API_URL is set
  import('./core/ragSelector.js').then(({ selectAndConnectRag }) => selectAndConnectRag())
    .then((r) => {
      if (r.enabled) console.log('  RAG: ' + r.detail);
      else console.log('  RAG: ' + r.reason + (r.detail ? ' — ' + r.detail : ''));
    })
    .catch(() => { /* knowledge layer must never block boot */ });
  warmUp?.().catch(() => {});              // persistent PowerShell host (first action ~instant)
  startWorldStateHeartbeat?.(HOSTED_MODE ? null : LOCAL_STORAGE_KEY);            // cached world model (§ founder directive 2026-07-14) — refreshes on its own 25s clock, never on the message path
  // ── WARM PROVIDER DISCOVERY (2026-08-25 forensic audit) ───────────────────
  // core/providers.js's own docstring claimed "Boot warms it, so in practice it
  // is populated before the first message." Boot did not. warmProviderDiscovery
  // had exactly one caller in the repository and it was a test, so the
  // synchronous fast path that the action table uses to answer "is jiosaavn on
  // this machine?" read an empty cache on every request — and one caller took
  // empty for "no such app" and told the user an application they own is not
  // installed.
  //
  // The lying-empty-set is fixed at its source (providerDiscoveryWarmed() now
  // makes the third state askable), so this is no longer load-bearing for
  // CORRECTNESS — it is load-bearing for the answer being available without
  // making the user wait for a PowerShell registry sweep mid-sentence.
  // Fire-and-forget with the same contract as the ticks around it: never block
  // boot, never surface as a request error.
  warmProviderDiscovery?.()
    .then((n) => console.log(`[providers] discovery warm — ${n} provider id(s) known to the fast path`))
    .catch(() => { /* cold cache is honest (reports UNKNOWN); never a boot failure */ });
  // Remote-dispatch poller (2026-07-23) — this LOCAL install's half of
  // core/deviceDispatch.js. No-ops on every tick if Supabase isn't configured
  // or this installation was never claimed (fetchPendingCommands returns []
  // cheaply either way), so an offline/never-linked install stays fully
  // local with just one harmless empty query every few seconds. Reuses the
  // EXACT SAME callAction()->runAction() path every local chat message goes
  // through — never a second, weaker execution path for remotely-dispatched
  // commands.
  if (!HOSTED_MODE) {
    let dispatchPollBusy = false;
    setInterval(async () => {
      if (dispatchPollBusy) return;
      dispatchPollBusy = true;
      try {
        const rows = await fetchPendingCommands(INSTALLATION_ID, 5);
        for (const row of rows) {
          const claimed = await claimCommand(row.id);
          if (!claimed) continue; // lost the race (shouldn't happen — single consumer — but safe)
          const action = getActionById(row.action_id);
          if (!action) { await completeCommand(row.id, false, `Unknown action "${row.action_id}".`); continue; }
          try {
            // DEFENCE IN DEPTH (2026-08-22): this used to call runAction()
            // DIRECTLY, while its own comment above claimed it "reuses the
            // EXACT SAME callAction()->runAction() path every local chat
            // message goes through". It did not — it skipped callAction
            // entirely, which is where the policy decision point lives. A
            // command arriving over the network therefore executed on this
            // machine with NO local authorization check at all, trusting the
            // cloud's word for it. That is precisely the confused-deputy
            // shape the architecture's trust-boundary section warns about:
            // the device must authorize for itself, not because a remote
            // service said so.
            //
            // confirmed:true is honest here rather than a bypass — the cloud
            // side reaches DISPATCH only AFTER its own policy resolved the
            // action as authorized (see core/policyEngine.js: the risk /
            // confirmation check now runs BEFORE the routing decision, so an
            // unconfirmed risky action never becomes a dispatch in the first
            // place). The device still independently re-checks forbidden
            // tiers, forbidden effect classes and platform reachability, so a
            // compromised or buggy cloud cannot push a destructive or
            // credential/financial action through this path.
            const r = await callAction(action, row.params || {}, LOCAL_STORAGE_KEY, {
              confirmed: true,
              missionId: row.id,
            });
            await completeCommand(row.id, !!r.ok, r.message);
          } catch (e) {
            await completeCommand(row.id, false, `Error running that: ${e.message}`);
          }
        }
      } catch { /* never crash the server over a poll hiccup */ }
      finally { dispatchPollBusy = false; }
    }, 3000).unref?.();
  }
  // Phase 5 folder exclusions (2026-07-17): load whatever the user last saved
  // in the Memory Confirmation screen BEFORE the background indexer starts
  // ticking, so the very first tick already respects it — not just scans
  // that fire after the user happens to revisit onboarding.
  getUserStore(LOCAL_STORAGE_KEY, 'scan-exclusions').then((saved) => {
    if (Array.isArray(saved) && saved.length) setExcludedDirs(saved);
  }).catch(() => {});
  // Report what this machine can genuinely do, at boot, where it is visible.
  // The whole failure history of this codebase is capabilities that existed and
  // did not work; asking the machine is what catches that class.
  discoverCapabilities({ fresh: true })
    .then((r) => { console.log(formatCapabilityReport(r)); })
    .catch(() => { /* never block boot on introspection */ });
  startBackgroundRefresh?.();
  // RAG seam (architecture 32). Attempted at boot so its state is VISIBLE in
  // the log rather than discovered later as silent absence. It stays
  // disconnected unless SAMMY_RAG_URL is set AND SAMMY_RAG_ENABLED=1 --
  // deliberately opt-in, because the RAG service publishes its own readiness
  // gate and two of its unchecked boxes are tenant-isolation guarantees.
  // Wiring a multi-user knowledge store before its isolation is verified is
  // the cross-tenant retrieval failure the security model exists to prevent.
  // RAG bridge handles both local and cloud modes internally — no separate ragBackendHttp needed;              // Local Intelligence Engine (2026-07-15) — app/file/dev/bookmark indexers warm on their own 5min-tick clock, same fire-immediately/unref/never-block-a-request contract as the world-state heartbeat above
  // Phase 6 automation scheduler (2026-07-17) — same fire-immediately/unref/
  // never-block-a-request contract as the two ticks above. Local install =
  // one storageKey; multi-account hosted-mode job scanning is a real,
  // documented follow-up, not built here (would need an active-accounts
  // query this pass didn't scope). executor reuses the EXACT SAME
  // detectActions→runSteps pipeline every live chat command goes through —
  // never a second, weaker execution path.
  import('./automation/orchestrator.js').then(({ startScheduler }) => {
    startScheduler({
      getStorageKeys: async () => (HOSTED_MODE ? [] : [LOCAL_STORAGE_KEY]),
      executor: async (cmd, sk) => {
        const steps = detectActions(cmd);
        if (!steps.length) return { ok: false, message: `Couldn't resolve "${cmd}" to a real action.` };
        const out = await runSteps(steps, false, sk);
        return { ok: !!out.ok, message: out.message || '' };
      },
      onJobFinished: (sk, job) => { recordExec(sk, { command: job.title, actionId: 'automation-tick', ok: job.status === 'done' || job.status === 'pending', message: job.status }).catch(() => {}); },
    });
  }).catch(() => {});
  checkMicSanity?.().then((c) => {
    _micCheck = c;
    if (c.warning) console.warn(`\n  ⚠️  MIC WARNING: ${c.warning}\n`);
    else if (c.device) console.log(`  [mic] default recording device: ${c.device}`);
  }).catch(() => {});
  // If we don't know the user's city yet (fresh install, not onboarded), detect it
  // from their IP FIRST so weather is THEIR location — then warm the live cache.
  (async () => {
    await ensureLocation(null); // resolve THIS user's location (IP) for weather/news
    if (USER_LOC?.city) { USER_CITY = USER_LOC.city; console.log(`[geo] location: ${USER_LOC.city}, ${USER_LOC.country}`); }
    getLiveData(true).catch(() => {});
  })();
  // Background cache-warming — keeps the SHARED caches fresh with NO user request.
  setInterval(() => { getCrypto().catch(() => {}); }, 60_000);        // crypto: 60s
  setInterval(() => { getLiveData(true).catch(() => {}); }, 15 * 60_000); // weather/news: 15m
});

process.on('SIGINT', () => {
  import('./core/ragSelector.js').then(({ shutdownRag }) => shutdownRag()).catch(() => {});
  server.close(() => process.exit(0));
});
export default app;
