// ─────────────────────────────────────────────────────────────────────────────
// core/worldState.js — a LIGHTWEIGHT CACHED world model (founder directive,
// 2026-07-14): "maintain awareness... do not repeatedly poll the OS for every
// message." Reuses the exact shared-cache primitive (live/liveData.js's
// cached()/warmKey()) already proven for weather/crypto/sports — same stale-
// while-revalidate contract, same "THE LAW: no user request ever triggers a
// direct [slow] call" discipline, just applied to OS/session facts instead of
// external APIs. A background heartbeat keeps the OS-level snapshot warm on
// its own clock; getWorldState() always reads the cache and never makes a
// request wait on a PowerShell call.
//
// Scope, honestly bounded: foreground window, media, battery, next scheduled
// item, current focus, pending confirmations, last action outcome — all
// cheaply and reliably obtainable today. Clipboard/notifications/downloads
// are NOT included yet — they need dedicated Windows hooks this build doesn't
// have, and faking them would violate Rule Zero. Add them here when real.
//
// Vision/System-Control interlinking (docs/sammy-build/45): also carries a
// PASSIVE, opportunistic "recent screen elements" enrichment, read from
// agent/actionEngine.js's recordScreenObservation()/getRecentScreenObservation()
// cache — the SAME real title+tree read describeScreenFast() and
// runVisionGoal()'s own fast-path already pay for, for their own purpose,
// never a fresh call this module triggers itself. This is deliberately NOT a
// guaranteed-live signal: a full UIA tree read can cost 8+ seconds on a thin
// Electron/Chromium tree or hit the documented host-stall case
// (docs/sammy-build/38), which is not an acceptable cost to add to the 25s
// background heartbeat below or (worse) to every chat turn. So this only
// shows up when a screen-read already happened recently for another reason
// (an explicit "what's on my screen" ask, or a vision goal in progress) —
// absent otherwise, degrading to exactly this module's pre-existing
// foregroundWindow-only behavior. Honest tradeoff, not a placeholder.
// ─────────────────────────────────────────────────────────────────────────────
import { cached, warmKey, peek as peekWarm } from '../live/liveData.js';
import { ps, foregroundTitle, mediaTarget, getRecentScreenObservation, inBackgroundLane } from '../agent/actionEngine.js';
import { getUserStore } from '../memory/uiStore.js';
import { getRecentExec } from '../memory/execHistory.js';
import { getPendingTasks, getPrimaryGoal, getTopic } from '../agent/conversationState.js';
import { psSafe } from '../agent/actionEngine.js';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { cdpEnabled } from '../agent/computer/browserCdp.js';
import { cdpNavigate, cdpListTabs, cdpCurrentUrl } from '../agent/computer/cdpAutomation.js';
import { getFocus } from '../insights/proactiveEngine.js';

const WORLD_TTL_MS = 25_000; // background cadence — decoupled from message traffic entirely

// OS-level facts: shared across every user on this one machine (there's only
// one foreground window / one battery on a single desktop install).
async function gatherOSState() {
  let battery = null;
  try {
    const out = await ps(
      `$b = Get-CimInstance Win32_Battery | Select-Object -First 1; if ($b) { "$($b.EstimatedChargeRemaining)|$($b.BatteryStatus)" } else { "none" }`,
      6000,
    );
    if (out && out !== 'none') {
      const [pct, status] = out.split('|');
      battery = { pct: parseInt(pct, 10), charging: ['2', '6', '7', '8'].includes(status) };
    }
  } catch { /* desktop PC with no battery, or a transient read failure — fine, just null */ }

  let foregroundWindow = null;
  try { foregroundWindow = (await foregroundTitle()) || null; } catch { /* noop */ }

  let media = null;
  try {
    const m = await mediaTarget();
    if (m && m.target !== 'generic') media = m;
  } catch { /* noop */ }

  // Passive cache read only — synchronous, no I/O, never blocks or spawns a
  // PowerShell call of its own. Only meaningful when it still matches the
  // CURRENT foreground window (checked in formatWorldState below); a screen
  // read from a different, since-closed app is worthless noise, not context.
  let recentScreen = null;
  try { recentScreen = getRecentScreenObservation(20_000); } catch { /* noop */ }

  return { battery, foregroundWindow, media, recentScreen, gatheredAt: Date.now() };
}

// Per-user facts: cheap local store reads (no process spawn), safe to redo
// every refresh window. Wrapped in one try/catch — a partial failure here
// should degrade to "less context," never throw into the caller.
async function gatherUserState(storageKey) {
  try {
    const scheduleKey = `schedule-${new Date().toLocaleDateString('en-CA')}`;
    const [lastExecList, focus, schedule] = await Promise.all([
      getRecentExec(storageKey, 1),
      getFocus(storageKey),
      getUserStore(storageKey, scheduleKey),
    ]);
    let pending = [];
    try { pending = getPendingTasks(storageKey) || []; } catch { /* sync call, defensive anyway */ }

    const now = new Date();
    const nowMins = now.getHours() * 60 + now.getMinutes();
    const list = Array.isArray(schedule) ? schedule : [];
    const next = list
      .filter(t => t.status === 'pending' && t.mins < 9999 && t.mins >= nowMins)
      .sort((a, b) => a.mins - b.mins)[0] || null;

    return {
      lastAction: lastExecList?.[0] || null,
      pendingCount: pending.length,
      pendingSummaries: pending.slice(0, 3).map(t => t.summary).filter(Boolean),
      focus: focus && !focus.done ? { text: focus.text } : null,
      nextScheduled: next ? { title: next.title, time: next.time, mins: next.mins } : null,
    };
  } catch {
    return { lastAction: null, pendingCount: 0, pendingSummaries: [], focus: null, nextScheduled: null };
  }
}

// primaryGoal/topic are DELIBERATELY not part of gatherUserState's cached
// path above. Integration audit finding (docs/sammy-build/73): everything
// else in gatherUserState needs the 25s cache because it costs a real disk/
// process call (exec-history, schedule file, focus store) — but
// getPrimaryGoal()/getTopic() are already plain synchronous in-memory Map
// reads (agent/conversationState.js), so caching them doesn't save anything
// and only risks serving a goal/topic that's seconds stale relative to the
// SAME conversation that just changed it — a real, reproduced bug (a test
// that set a goal and immediately re-read world state got the pre-goal
// snapshot back). Reading them fresh here costs nothing and removes an
// entire class of staleness this module would otherwise own.
function gatherFreshUnderstanding(storageKey) {
  let primaryGoal = null, topic = null;
  try { primaryGoal = getPrimaryGoal(storageKey); } catch { /* sync call, defensive anyway */ }
  try { topic = getTopic(storageKey); } catch { /* sync call, defensive anyway */ }
  return {
    primaryGoal: primaryGoal ? { text: primaryGoal.text, tier: primaryGoal.tier } : null,
    topic,
  };
}

// Public: instant read from cache (background-refreshed) — NEVER blocks the
// caller on a fresh OS call.
//
// The line that used to sit here said "First-ever call for a fresh process pays
// one real fetch". Measured, that one fetch was 17.8 SECONDS on the first
// substantive message of a session, because five of the six keys below were
// never warmed by the heartbeat (see warmWorldState). Boot now warms all of
// them, and BUDGET_MS is the second line of defence for the case warming cannot
// cover: a request that arrives while the very first warm pass is still in
// flight.
//
// Why a budget rather than a longer wait: world state is CONTEXT, not an
// answer. Missing it costs the reasoner one line of grounding — a real but
// small degradation, and the heartbeat fills it moments later. Making the user
// wait eighteen seconds to avoid that is not a trade any user would choose, and
// the honest empty line is exactly what formatWorldState() already handles.
const COLD_BUDGET_MS = Number(process.env.WORLDSTATE_COLD_BUDGET_MS || 1500);

// Read a key, but never wait longer than the budget for a COLD one. A warm key
// (even a stale one) returns from cached() synchronously-fast, so this wrapper
// costs nothing in the normal case; it only ever truncates the pathological one.
async function budgeted(key, ttlMs, fetcher, fallback = null) {
  const raw = fetcher; fetcher = () => inBackgroundLane(raw);   // status polls never queue ahead of a user command
  if (peekWarm(key)) return cached(key, ttlMs, fetcher);
  let timer;
  try {
    return await Promise.race([
      cached(key, ttlMs, fetcher),
      new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), COLD_BUDGET_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
    // NOTE: the losing cached() call is NOT cancelled — it runs to completion
    // and populates the cache, so the very next request gets a warm read. The
    // work is not wasted, only un-awaited.
  }
}

export async function getWorldState(storageKey) {
  // PARALLEL, not sequential. The first version of the budget above awaited each
  // key in turn, and the budgets COMPOUNDED: four cold keys at 1.5s each meant a
  // 6s worst case, which the next measurement duly showed (4,456ms). These five
  // reads share nothing and have no ordering between them, so the cold cost is
  // now ONE budget for the whole set rather than one per key.
  const fresh = storageKey ? gatherFreshUnderstanding(storageKey) : { primaryGoal: null, topic: null };
  const [os, user, browser, apps, downloads] = await Promise.all([
    budgeted('worldstate:os', WORLD_TTL_MS, gatherOSState),
    storageKey ? budgeted(`worldstate:user:${storageKey}`, WORLD_TTL_MS, () => gatherUserState(storageKey)) : Promise.resolve(null),
    budgeted('worldstate:browser', 3000, gatherBrowserState),
    budgeted('worldstate:apps', 5000, gatherAppState, { applications: [], windows: [], activeApplication: null }),
    budgeted('worldstate:downloads', 10000, () => gatherDownloadState(), { downloads: [], dir: null }),
  ]);
  const mission = gatherMissionState(storageKey);
  return {
    ...(os || {}), ...(user || {}), ...fresh,
    browser,
    applications: apps.applications,
    windows: apps.windows,
    activeApplication: apps.activeApplication,
    downloads: downloads.downloads,
    downloadsDir: downloads.dir,
    ...mission,
  };
}

// ── EVERY KEY getWorldState() READS, NOT JUST ONE ───────────────────────────
//
// MEASURED, 2026-08-25. This file's own header promises "getWorldState() always
// reads the cache and never makes a request wait on a PowerShell call." That
// was true of exactly one of the six keys it awaits. The heartbeat warmed
// `worldstate:os` and nothing else, so `worldstate:apps` (enumerate every
// window on the desktop), `worldstate:browser` (CDP), `worldstate:downloads`
// and the per-user key were all COLD on the first real message — and cold is
// the one branch of live/liveData.js's cached() that blocks.
//
// The cost was not marginal: instrumenting the chat path and sending eight
// ordinary messages measured `observation :: world-state` at **17,785ms** on
// the first substantive turn and 1.8–4.2ms on every turn after it. The first
// thing a user says to Sammy each session was paying eighteen seconds for a
// cache the code believed was warm.
//
// WHY WARMING ONCE IS ENOUGH. cached() only awaits its fetcher when an entry is
// absent or null. A STALE non-null entry is returned immediately and refreshed
// in the background — so the moment every key holds a real value, no request
// can ever block on this module again, regardless of how far apart messages
// arrive or how short the individual TTLs are. The fix is therefore "make sure
// nothing is ever cold", not "tick fast enough to stay fresh" — which would
// mean enumerating every window every three seconds forever.
async function warmWorldState(storageKey) {
  await Promise.all([
    warmKeyAsync('worldstate:os', gatherOSState),
    warmKeyAsync('worldstate:browser', gatherBrowserState),
    warmKeyAsync('worldstate:apps', gatherAppState),
    warmKeyAsync('worldstate:downloads', () => gatherDownloadState()),
    storageKey
      ? warmKeyAsync(`worldstate:user:${storageKey}`, () => gatherUserState(storageKey))
      : Promise.resolve(),
  ]);
}

// warmKey() is fire-and-forget by design; boot warming needs to know when the
// pass has finished so the log line reports something true.
function warmKeyAsync(key, fetcher) {
  return cached(key, 0, () => inBackgroundLane(fetcher)).catch(() => null);
}

// Call once at server boot: keeps the world snapshot warm on its own timer
// so even the FIRST real message of the day reads a warm cache, not a cold one.
//
// `storageKey` is the local install's own key, so the per-user half is warm too
// on a desktop install. A hosted deployment passes nothing: it has no single
// resident user to warm for, and warming a stranger's key at boot would be both
// meaningless and a small cross-account smell.
export function startWorldStateHeartbeat(storageKey = null) {
  warmWorldState(storageKey).catch(() => { /* a cold key stays honest, never a boot failure */ });
  const timer = setInterval(() => { warmWorldState(storageKey).catch(() => {}); }, WORLD_TTL_MS);
  timer.unref?.(); // never keeps the process alive on its own
}

/** Verification only: which of the keys this module reads currently hold a value. */
export function _worldStateWarmth() {
  return {
    os: peekWarm('worldstate:os'),
    browser: peekWarm('worldstate:browser'),
    apps: peekWarm('worldstate:apps'),
    downloads: peekWarm('worldstate:downloads'),
  };
}

// Compact, prompt-ready summary — THIS is what gets injected into LLM
// context, never the raw object. Keeps the token cost near-zero (one line)
// per the context-budget discipline the founder's doc calls for (§10/§15).
export function formatWorldState(w) {
  if (!w) return '';
  const bits = [];
  const now = new Date();
  bits.push(`now ${now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}`);
  if (w.battery && w.battery.pct != null) bits.push(`battery ${w.battery.pct}%${w.battery.charging ? ' charging' : ''}`);
  if (w.foregroundWindow) bits.push(`on screen: "${w.foregroundWindow}"`);
  // Interlinking (docs/sammy-build/45): only surface the recent-screen
  // enrichment when its title still matches the CURRENT foreground window —
  // otherwise it's a stale read from an app the user has since left, and
  // showing it would be actively misleading context, not helpful grounding.
  if (w.recentScreen && w.foregroundWindow
    && w.recentScreen.title.toLowerCase() === String(w.foregroundWindow).toLowerCase()
    && w.recentScreen.elementNames?.length) {
    bits.push(`screen shows: ${w.recentScreen.elementNames.slice(0, 5).join(', ')}`);
  }
  if (w.media?.spotifyPlaying) bits.push('Spotify is playing');
  else if (w.media?.target === 'youtube') bits.push('a YouTube tab is open');
  // Integration audit finding (docs/sammy-build/73): `focus` (insights/
  // proactiveEngine.js's explicitly-set "today's focus") and `primaryGoal`
  // (agent/conversationState.js's Understanding Engine goal list) are two
  // INDEPENDENT concepts nobody has reconciled — showing both side by side
  // risks handing the model two competing, possibly contradictory "what
  // matters right now" signals with no stated relationship between them.
  // Until they're properly merged into one concept, primaryGoal wins (it's
  // the richer, actively-maintained Understanding Engine signal) and focus
  // is shown only as a fallback when no goal is tracked — never both at once.
  if (w.primaryGoal) bits.push(`current goal: ${w.primaryGoal.text}`);
  else if (w.focus?.text) bits.push(`today's focus: ${w.focus.text}`);
  if (w.nextScheduled) bits.push(`next on schedule: ${w.nextScheduled.title} at ${w.nextScheduled.time}`);
  if (w.pendingCount) bits.push(`${w.pendingCount} thing(s) awaiting your confirmation`);
  if (w.lastAction) bits.push(`last action: ${(w.lastAction.command || w.lastAction.actionId || '').slice(0, 60)} (${w.lastAction.ok ? 'succeeded' : 'failed'})`);
  if (w.activeApplication) bits.push(`active app: ${w.activeApplication}`);
  if (Array.isArray(w.applications) && w.applications.length) bits.push(`${w.applications.length} app(s) open`);
  if (w.browser && w.browser.enabled && w.browser.currentUrl) bits.push(`browser: ${w.browser.currentUrl}`);
  else if (w.browser && !w.browser.enabled) bits.push('browser: not connected');
  if (Array.isArray(w.downloads) && w.downloads.length) bits.push(`recent download: ${w.downloads[0].name}`);
  if (w.currentStep) bits.push(`current step: ${w.currentStep}`);
  if (w.topic) bits.push(`active topic: ${w.topic}`);
  return bits.join(' · ');
}


// ─────────────────────────────────────────────────────────────────────────────
// WorldState continuity (BUILD MODE): browser tab stack, application/window
// stacks, download/file stack, and mission/current-step state. Every field is
// derived from a REAL observation where one exists (process list, Downloads
// folder, CDP when enabled); where no real observation is available the value
// is honestly null/"not connected" — never a fabricated stack.
// ─────────────────────────────────────────────────────────────────────────────

const browserTabStack = [];
let browserTabIdx = -1;
export function pushBrowserTab(url) {
  if (!url) return;
  if (browserTabStack[browserTabIdx] === url) return;
  browserTabStack.splice(browserTabIdx + 1);
  browserTabStack.push(url);
  browserTabIdx = browserTabStack.length - 1;
}
export function currentBrowserTab() { return browserTabStack[browserTabIdx] || null; }
export async function prevTab() {
  if (!cdpEnabled) return { ok: false, reason: 'cdp_disabled' };
  if (browserTabIdx <= 0) return { ok: false, reason: 'no_prev' };
  browserTabIdx--;
  await cdpNavigate(browserTabStack[browserTabIdx]);
  return { ok: true, url: browserTabStack[browserTabIdx] };
}
export async function nextTab() {
  if (!cdpEnabled) return { ok: false, reason: 'cdp_disabled' };
  if (browserTabIdx >= browserTabStack.length - 1) return { ok: false, reason: 'no_next' };
  browserTabIdx++;
  await cdpNavigate(browserTabStack[browserTabIdx]);
  return { ok: true, url: browserTabStack[browserTabIdx] };
}

export async function gatherBrowserState() {
  if (!cdpEnabled) {
    return { enabled: false, tabs: null, currentUrl: null, currentIndex: browserTabIdx, stackSize: browserTabStack.length, currentTab: currentBrowserTab() };
  }
  let tabs = null, currentUrl = null;
  try { tabs = await cdpListTabs().catch(() => null); } catch {}
  try { currentUrl = cdpCurrentUrl(); } catch {}
  return { enabled: true, tabs, currentUrl, currentIndex: browserTabIdx, stackSize: browserTabStack.length, currentTab: currentBrowserTab() };
}

export async function gatherAppState() {
  let applications = [], windows = [], activeApplication = null;
  try {
    const out = await psSafe(
      'Get-CimInstance Win32_Process | Where-Object { $_.MainWindowTitle -and $_.MainWindowTitle.Trim() -ne "" } | ForEach-Object { "$($_.Name)|$($_.MainWindowTitle)" }',
      {},
    );
    const lines = String(out || '').split(String.fromCharCode(10)).map((x) => x.trim()).filter(Boolean);
    const seen = new Set();
    for (const line of lines) {
      const [name, title] = line.split('|');
      if (name && !seen.has(name)) { seen.add(name); applications.push(name); }
      if (title) windows.push({ title, app: name });
    }
  } catch {}
  try { activeApplication = (await foregroundTitle()) || null; } catch {}
  return { activeApplication, applications, windows };
}

function downloadsDir() { return process.env.SAMMY_DOWNLOADS_DIR || join(homedir(), 'Downloads'); }
export async function gatherDownloadState(dir) {
  const d = dir || downloadsDir();
  const stack = [];
  try {
    const entries = readdirSync(d);
    const now = Date.now();
    for (const name of entries) {
      try {
        const st = statSync(join(d, name));
        if (st.isFile() && now - st.mtimeMs < 1000 * 60 * 30) stack.push({ name, mtime: st.mtimeMs, size: st.size });
      } catch {}
    }
    stack.sort((a, b) => b.mtime - a.mtime);
  } catch {}
  return { downloads: stack.slice(0, 20), dir: d };
}

function gatherMissionState(storageKey) {
  let primaryGoal = null, pending = [], currentStep = null;
  try { primaryGoal = getPrimaryGoal(storageKey); } catch {}
  try { pending = getPendingTasks(storageKey) || []; } catch {}
  if (primaryGoal && Array.isArray(primaryGoal.steps)) {
    currentStep = primaryGoal.steps.find((s) => !s.done) || null;
  }
  return {
    primaryGoal: primaryGoal ? { text: primaryGoal.text, tier: primaryGoal.tier } : null,
    pendingCount: pending.length,
    pendingSummaries: pending.slice(0, 3).map((t) => t.summary).filter(Boolean),
    currentStep: currentStep ? currentStep.text : null,
  };
}
