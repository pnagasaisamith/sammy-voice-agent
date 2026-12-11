// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/routes.js — HTTP SURFACE FOR THE V3 AGENT LOOP.
//
// Mounted by server.js in one line. Kept out of server.js on purpose: that file
// is already ~476 KB with a ~2,900-line /api/chat handler, and adding to it is
// how it got that way.
//
import { cdpFocusUrl, cdpWithTab, cdpAvailable } from '../computer/cdpAutomation.js';
import * as TASKS from './taskLog.js';
import { quickCommand } from './quick.js';
import { getStoredMissions } from '../../core/missionStore.js';
// ── WHY A SEPARATE ENDPOINT RATHER THAN REPLACING /api/chat ─────────────────
//
// /api/chat is a hardened, live-tuned conversational path with a great deal of
// behaviour that works. Ripping it out the night before a demo to route
// everything through a new loop is precisely the unforced risk the build
// directive warns about. /api/v3/mission runs ALONGSIDE it:
//
//   /api/chat        conversation, memory, voice, the existing product
//   /api/v3/mission  structured, multi-step, tool-calling agent missions
//
// The UI decides which to call. Migration can then happen mission-type by
// mission-type on evidence, instead of in one irreversible jump.
//
// ── STREAMING ───────────────────────────────────────────────────────────────
//
// Server-Sent Events, because the UI must show what Sammy is ACTUALLY doing
// (§17): understanding → planning → acting → verifying → recovering. Every
// event the mission emits is forwarded verbatim, so the UI never has to invent
// a progress animation that is not backed by a real state change.
// ─────────────────────────────────────────────────────────────────────────────

import { runMission, cancelMission, getMission, listMissions, pauseMission, resumeMission, decideMission } from './mission.js';
import { toolsFor, TOOLS } from './toolRegistry.js';
import { headroomStats, headroomAvailable } from './headroom.js';
import { llmStats, structuredAvailable, structuredAvailableFor, MODELS } from './llm.js';
import { isOpen as browserIsOpen, browserExecutable, listBrowsers } from './browser.js';
import { getBrowserPriority, setBrowserPriority } from './browserDetect.js';
import { getDisplayWorking, setDisplayWorking } from './computer.js';
import { grantPermission, listGrants } from '../../core/permissions.js';
import { FORBIDDEN_EFFECTS } from '../../core/policyEngine.js';
import { remoteStatus, enableRemote, disableRemote, rotateToken, createPairing, revokePhone, restoreRemote, stopSharing } from './remote.js';
import * as TUN from './tunnel.js';
import { isPrimarySammy } from './primary.js';
import { parseReflex, runReflex, reflexResult } from './reflex.js';
import { missionOptionsFor, ANSWER_TOOLS } from './answerIntent.js';
import { brainCommand, hasPending, brainStats, isYes } from './brain.js';
import { asPhone } from './fromPhone.js';
import { runQueued, queueSnapshot, runningSnapshot, noteProgress, modelSlots, pauseSlot, resumeSlot } from './queue.js';
import { rememberTurn, recentTurns } from './convo.js';
import { understand, plannerGoal } from './understand.js';
import * as URULES from './userRules.js';
const RULE_ASKS = new Map();   // storageKey -> { id, at }: the "remember that …?" question waiting for a yes/no
import * as ACC from './phoneAccount.js';
import * as LT from './launcherTask.js';
import { mountModelHealthRoutes } from './modelHealthRoutes.js';
const localHostOnly = (req) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(String(req.headers.host || ''));
import { addUserKeys, removeUserKey, clearProvider, keySummary, PROVIDERS } from './userKeys.js';
import * as HL from './historyLock.js';
import { gatewayStatus } from './gateways.js';
import * as BV from './browserView.js';
import { getMode, setMode, MODES } from './modes.js';
import { explainScreen } from './screenAssist.js';
import path from 'path';
import fs from 'fs';
import { spawn } from 'child_process';
import { CATALOG as WIDGET_CATALOG, getWidgets, addWidget, removeWidget } from './widgets.js';
import { getLiveData } from './liveData.js';
import { learn as learnIntent, modelInfo } from './learn/intentModel.js';
// Training the intent model takes ~2.7 s of blocking work. Do it right after start-up rather than inside the first user command
// (seen live: the first "open youtube" after a restart stalled behind it).
if (!process.env.NODE_TEST_CONTEXT) setTimeout(() => { try { modelInfo(); } catch { /* trained on first use instead */ } }, 3000).unref?.();
import { exampleFromMission } from './learn/corpus.js';
import { cacheStats } from './learn/answerCache.js';
import { withGlow, glowState, pointerState } from './glow.js';
import { actionCard } from './cards.js';
import { hudState } from './hud.js';
import * as SCH from './scheduler.js';
import * as WF from './workflow.js';
import { getUserStore, setUserStore } from '../../memory/uiStore.js';
import { sendTelegramAlert, telegramAlertsConfigured } from '../../core/telegramAlerts.js';
import { mountBrainRoutes } from './brainRoutes.js';
import { mountProactiveRoutes } from './proactiveRoutes.js';
import { mountLocalSttRoutes } from '../../voice/localSttRoutes.js';
import { mountListenRoutes } from '../../voice/listenRoutes.js';

export function mountV3Routes(app, { resolveActor } = {}) {
  mountModelHealthRoutes(app, { resolveActor });   // Phase 7: GET /api/v3/models/health, POST /api/v3/models/test
  const actorFor = (req) => {
    try { return resolveActor ? resolveActor(req) : { storageKey: 'local', authMode: 'local' }; }
    catch { return { storageKey: 'local', authMode: 'local' }; }
  };

  // ── Scheduler: persistent jobs that run real missions (agent/v3/scheduler.js) ──
  // Whose jobs to tick is remembered across restarts (a registry in the local store), so a
  // scheduled task fires after a restart even before anyone opens the UI.
  const REG = 'v3-schedule-keys';
  const keys = new Set([actorFor({}).storageKey]);
  getUserStore(actorFor({}).storageKey, REG).then((v) => { if (Array.isArray(v)) v.forEach((k) => keys.add(k)); }).catch(() => {});
  const rememberKey = (k) => { if (!keys.has(k)) { keys.add(k); setUserStore(actorFor({}).storageKey, REG, [...keys]).catch(() => {}); } };
  const runForSchedule = async (storageKey, goal) => {
    // Unattended: nothing that needs a yes can run (confirmed stays false); that stops the job as "needs-you".
    const task = await TASKS.startTask(storageKey, { goal, source: 'schedule' }).catch(() => null);   // shared memory: tabs and main Sammy can see scheduled work too
    const brief = await TASKS.memoryBrief(storageKey, { excludeId: task?.id }).catch(() => '');
    const out = await runMission({ goal: brief ? `${goal}\n\n[Sammy's shared memory — recent tasks across all tabs, for context only:\n${brief}]` : goal, actor: { storageKey, authMode: 'local' }, confirmed: false });
    if (task) TASKS.updateTask(storageKey, task.id, { status: out.succeeded ? 'done' : out.state === 'awaiting_confirmation' ? 'needs_you' : 'failed', endedAt: Date.now(), summary: out.report?.summary || '' }).catch(() => {});
    return { succeeded: Boolean(out.succeeded), awaiting: out.state === 'awaiting_confirmation', summary: out.report?.summary || '' };
  };
  SCH.startScheduler({
    storageKeys: async () => [...keys],
    run: runForSchedule,
    notify: async (job, rec) => {
      if (telegramAlertsConfigured()) await sendTelegramAlert(`Sammy task "${job.goal.slice(0, 80)}": ${rec.result}${rec.late ? ' (late)' : ''}\n${rec.summary.slice(0, 300)}`, `sched:${job.id}:${rec.due}`);
    },
  });
  app.get('/api/v3/schedule', async (req, res) => { const k = actorFor(req).storageKey; rememberKey(k); res.json({ ok: true, jobs: await SCH.listJobs(k), note: 'Runs while Sammy is running. A task due while the PC was off is shown as missed — it is never claimed as run.' }); });
  app.post('/api/v3/schedule', async (req, res) => {
    const k = actorFor(req).storageKey; rememberKey(k);
    try { res.json({ ok: true, job: await SCH.addJob(k, req.body || {}) }); } catch (e) { res.status(400).json({ ok: false, error: String(e.message || e) }); }
  });
  app.post('/api/v3/schedule/:id/cancel', async (req, res) => res.json({ ok: await SCH.cancelJob(actorFor(req).storageKey, req.params.id) }));
  app.delete('/api/v3/schedule/:id', async (req, res) => res.json({ ok: await SCH.removeJob(actorFor(req).storageKey, req.params.id) }));
  app.post('/api/v3/schedule/:id/run', async (req, res) => {   // run now (counts as a normal run, recorded in history)
    const k = actorFor(req).storageKey; const j = (await SCH.listJobs(k)).find((x) => x.id === req.params.id);
    if (!j) return res.status(404).json({ ok: false, error: 'not_found' });
    runForSchedule(k, j.goal).then(async (out) => { const jobs = await SCH.listJobs(k); const jj = jobs.find((x) => x.id === j.id); if (jj) { jj.runs++; jj.lastRunAt = new Date().toISOString(); jj.history = [{ at: jj.lastRunAt, due: 'manual', result: out.awaiting ? 'needs-you' : out.succeeded ? 'done' : 'failed', summary: out.summary.slice(0, 400) }, ...(jj.history || [])].slice(0, 20); await setUserStore(k, 'v3-schedule', jobs); } });
    res.json({ ok: true, started: true });
  });

  // ── Teach Sammy: record a workflow once, replay it later (agent/v3/workflow.js) ──
  const focusTab = async (req) => { if (typeof req.body?.tabUrl === 'string' && /^https?:/i.test(req.body.tabUrl)) await cdpFocusUrl(req.body.tabUrl).catch(() => {}); };
  const wfErr = (res, e) => res.status(400).json({ ok: false, error: String(e?.message || e) });
  app.get('/api/v3/teach', (req, res) => res.json({ ok: true, ...WF.recordingState() }));
  app.post('/api/v3/teach/start', async (req, res) => { try { await focusTab(req); res.json({ ok: true, ...(await WF.startRecording(actorFor(req).storageKey)) }); } catch (e) { wfErr(res, e); } });
  app.post('/api/v3/teach/pause', (req, res) => res.json({ ok: true, ...WF.pauseRecording(true) }));
  app.post('/api/v3/teach/resume', (req, res) => res.json({ ok: true, ...WF.pauseRecording(false) }));
  app.post('/api/v3/teach/stop', async (req, res) => { try { res.json({ ok: true, draft: await WF.stopRecording() }); } catch (e) { wfErr(res, e); } });
  app.post('/api/v3/teach/discard', async (req, res) => res.json(await WF.discardRecording()));
  app.get('/api/v3/routines', async (req, res) => res.json({ ok: true, routines: await WF.listRoutines(actorFor(req).storageKey) }));
  app.post('/api/v3/routines', async (req, res) => { try { res.json({ ok: true, routine: await WF.saveRoutine(actorFor(req).storageKey, req.body || {}) }); } catch (e) { wfErr(res, e); } });
  app.delete('/api/v3/routines/:id', async (req, res) => res.json({ ok: await WF.deleteRoutine(actorFor(req).storageKey, req.params.id) }));
  // Running from the panel IS the user's approval (they pressed Run). Planner runs go through routine_run, which asks first.
  app.post('/api/v3/routines/:id/run', async (req, res) => {
    const k = actorFor(req).storageKey; const r = await WF.findRoutine(k, req.params.id);
    if (!r) return res.status(404).json({ ok: false, error: 'not_found' });
    await focusTab(req);
    const out = await WF.runRoutine(r, req.body?.vars || {}, { startAt: Number(req.body?.startAt) || 0 });
    const list = await WF.listRoutines(k); const rr = list.find((x) => x.id === r.id);
    if (rr) { rr.runs++; rr.lastRun = { at: new Date().toISOString(), status: out.status }; await setUserStore(k, 'v3-routines', list); }
    res.json(out);
  });

  // ── Capability + health report (§24) ──────────────────────────────────────
  app.get('/api/v3/status', async (req, res) => {
    try {
      const actor = actorFor(req);
      const [browser, headroom, exe] = await Promise.all([
        browserIsOpen(), headroomAvailable(), browserExecutable(actor.storageKey),
      ]);
      res.json({
        ok: true,
        browser: { open: browser, executable: exe, port: Number(process.env.SAMMY_CDP_PORT || 9222) },
        models: { structuredAvailable: await structuredAvailableFor(actor.storageKey), ladder: MODELS, stats: llmStats() },
        headroom: { available: headroom, stats: headroomStats() },
        tools: Object.keys(TOOLS),
        missions: listMissions(actor.storageKey).slice(-10),
      });
    } catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  app.get('/api/v3/tools', (_req, res) => {
    const { tools } = toolsFor({});
    res.json({
      ok: true,
      count: tools.length,
      tools: Object.values(TOOLS).map((t) => ({
        id: t.id, description: t.description, effect: t.effect,
        requiresConfirmation: Boolean(t.confirm),
        verifiable: t.verify !== null,
        timeoutMs: t.timeoutMs, retries: t.retries || 0,
      })),
    });
  });

  // ── Instant lane: everyday commands without the planner ───────────────────
  app.post('/api/v3/quick', async (req, res) => {
    const text = String(req.body?.text || '').trim();
    if (!text) return res.status(400).json({ handled: false, error: 'text_required' });
    if (typeof req.body?.tabUrl === 'string' && /^https?:/i.test(req.body.tabUrl)) await cdpFocusUrl(req.body.tabUrl).catch(() => {});
    try { res.json(await quickCommand(text, { storageKey: actorFor(req).storageKey })); }
    catch (e) { res.json({ handled: false, error: String(e?.message || e).slice(0, 200) }); }
  });

  // Which free model answered last, which are resting after a rate limit, how many calls failed.
  app.get('/api/v3/brain', (_req, res) => res.json({ ok: true, ...brainStats() }));

  // ── Shared task memory (all tabs + main Sammy) ───────────────────────────
  app.get('/api/v3/tasks', async (req, res) => {
    const k = actorFor(req).storageKey;
    res.json({ ok: true, tasks: await TASKS.listTasks(k, { limit: Math.min(200, Number(req.query.limit) || 40), tabKey: req.query.tabKey, status: req.query.status || undefined }) });
  });
  app.get('/api/v3/tasks/brief', async (req, res) => res.json({ ok: true, brief: await TASKS.memoryBrief(actorFor(req).storageKey) }));

  // ── Run a mission ─────────────────────────────────────────────────────────
  // stream=1 → SSE. Otherwise a single JSON result when the mission finishes.
  // A phone request carries that mark all the way down, so the few things that would cut it off can refuse (fromPhone.js).
  app.post('/api/v3/mission', (req, res) => (req.body?.source === 'phone' ? asPhone(() => mission(req, res)) : mission(req, res)));
  const mission = async (req, res) => {
    const goal = String(req.body?.goal || req.body?.message || '').trim();
    if (!goal) return res.status(400).json({ ok: false, error: 'goal_required' });
    // Sammy Browser's side panel names the tab this conversation belongs to. With a tabKey the mission is PINNED to that tab
    // (several tabs can each run their own task at once); without one it behaves as before and acts on the focused tab.
    const tabUrl = typeof req.body?.tabUrl === 'string' && /^https?:/i.test(req.body.tabUrl) ? req.body.tabUrl : null;
    const tabKey = req.body?.tabKey != null ? String(req.body.tabKey).slice(0, 40) : null;
    if (tabUrl && tabKey == null) await cdpFocusUrl(tabUrl).catch(() => {});

    const actor = actorFor(req);
    const userGoal = goal;
    const task = await TASKS.startTask(actor.storageKey, { goal: userGoal, source: tabKey != null ? 'browser' : 'sammy', tabKey, tabTitle: req.body?.tabTitle, tabUrl: tabUrl || '' }).catch(() => null);
    const bound = (fn) => (tabUrl && tabKey != null ? cdpWithTab({ targetId: typeof req.body?.tabTarget === 'string' ? req.body.tabTarget : null, url: tabUrl, nth: Number(req.body?.tabNth) || 0 }, fn) : fn());
    // Every finished, successful mission is a training example for the intent model (agent/v3/learn): what was asked, and
    // which tools actually got it done. Online: the model is updated immediately and the example saved for the next start.
    const learnFrom = (out) => { try { const ex = exampleFromMission({ goal: userGoal, report: out?.report, succeeded: out?.succeeded, steps: out?.steps, answerOnly: out?.answerOnly }); if (ex) learnIntent(ex); } catch { /* learning is best effort */ } };
    const settle = (out, err) => (!err && learnFrom(out), task) && TASKS.updateTask(actor.storageKey, task.id, err
      ? { status: 'failed', endedAt: Date.now(), summary: String(err?.message || err) }
      : { status: out?.succeeded ? 'done' : (out?.state === 'awaiting_confirmation' ? 'needs_you' : out?.state === 'cancelled' ? 'cancelled' : 'failed'), endedAt: Date.now(), summary: out?.report?.summary || '' }).catch(() => {});
    const confirmed = Boolean(req.body?.confirm || req.body?.confirmed);
    const allowTools = Array.isArray(req.body?.allowTools) ? req.body.allowTools : null;
    const wantsStream = req.body?.stream !== false && String(req.query?.stream || '1') !== '0';

    const requestIp = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
    const t0 = Date.now();

    // THE INSTANT LANE first, before any model call or memory work: "open youtube", "play alfaaz", "open whatsapp", "volume up",
    // "pause" have one obvious way to do them (agent/v3/quick.js). Found live: a spoken "Open YouTube" went understand() → planner
    // → browser_navigate and took 66 s. A question is never sent here (quick.js only matches open/play/control phrasing), and
    // anything it does not clearly handle falls through unchanged.
    // Then THE BRAIN (agent/v3/brain.js): one free, fast model call reads anything the exact phrases missed (Hinglish, typos,
    // two things at once, "open google bird") and picks from a small set of verified actions. It hands long web jobs to the
    // planner below with a clean goal, and live questions to the research path. If the models are down it steps aside.
    let brainRoute = null;
    if (!allowTools) {
      // A phone can ask, but cannot say yes to a send or a permanent delete: that yes is given on the laptop.
      const fromPhone = req.body?.source === 'phone';
      const quickDone = (q, lane) => {
        if (fromPhone && q.ask) q = { ...q, message: String(q.message || '').replace('Say yes to go ahead.', 'Say yes on the laptop to go ahead.') };
        const out = { ...reflexResult(userGoal, { ok: q.ok, message: q.message, steps: [{ ok: q.ok, message: q.message }] }), quick: lane === 'quick', brain: lane === 'brain', silent: Boolean(q.silent), ms: Date.now() - t0,
          card: q.silent ? null : (q.card || actionCard(q)) };   // what the voice HUD and the app draw (agent/v3/cards.js)
        if (!q.silent) { try { rememberTurn(actor.storageKey, { goal: userGoal, summary: q.message, ok: q.ok, tools: [lane, ...(q.tools || [])] }); } catch { /* memory is best effort */ } }
        settle(out);
        if (!wantsStream) return res.json({ ok: true, ...out });
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.write(`data: ${JSON.stringify({ type: 'done', ...out, taskId: task?.id })}\n\n`); return res.end();
      };
      // (A pending "remember that?" question is answered further down; the brain must not swallow that yes/no.)
      const ruleAsk = RULE_ASKS.get(actor.storageKey);
      const useBrain = process.env.SAMMY_BRAIN !== '0' && !(ruleAsk && Date.now() - ruleAsk.at < 10 * 60_000 && userGoal.length <= 40);
      if (fromPhone && isYes(userGoal) && hasPending(actor.storageKey)) return quickDone({ ok: false, message: 'That one needs your yes on the laptop.' }, 'brain');
      // A "yes" to the brain's own question ("Close Notepad? Say yes.") goes straight back to it.
      if (!(useBrain && hasPending(actor.storageKey))) {
        const q = await bound(() => quickCommand(userGoal, { storageKey: actor.storageKey, guess: !useBrain })).catch(() => ({ handled: false }));
        if (q.handled && (q.ok || q.ask || q.partial)) return quickDone(q, 'quick');
      }
      if (useBrain) {
        const turns = (() => { try { return recentTurns(actor.storageKey); } catch { return []; } })();
        const b = await bound(() => brainCommand(userGoal, { storageKey: actor.storageKey, turns })).catch(() => ({ handled: false }));
        if (b.handled) return quickDone(b, 'brain');
        if (b.route) brainRoute = b;
      }
    }

    // Phase 13 — "tell Sammy once". A pending "remember that …?" question is answered by a plain yes/no; a teaching sentence
    // ("like reel means press the heart", "when I say music I mean YouTube Music") gets that question. Only a YES saves a rule.
    {
      const reply = async (summary, ok, state = ok ? 'completed' : 'needs_you') => {
        const out = { state, succeeded: ok, report: { succeeded: ok, summary }, steps: [] };
        try { rememberTurn(actor.storageKey, { goal: userGoal, summary, ok, tools: ['rules'] }); } catch { /* best effort */ }
        await settle(out);
        if (!wantsStream) return res.json({ ok: true, ...out });
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.write(`data: ${JSON.stringify({ type: 'done', ...out, taskId: task?.id })}\n\n`); return res.end();
      };
      const asked = RULE_ASKS.get(actor.storageKey);
      if (asked && Date.now() - asked.at < 10 * 60_000 && userGoal.length <= 40) {
        const yes = /^\s*(yes|yeah|yep|ya|yaa|yup|haa?n?|ok(ay)?|sure|remember( it)?|save( it)?|correct|right)\b/i.test(userGoal);
        const no = /^\s*(no|nah|nope|don'?t|dont|cancel|wrong)\b/i.test(userGoal);
        if (yes || no) {
          RULE_ASKS.delete(actor.storageKey);
          const r = (() => { try { return URULES.answerPending(actor.storageKey, asked.id, yes); } catch (e) { return { error: String(e?.message || e) }; } })();
          if (yes) return reply(r?.error ? `I couldn't save that: ${r.error}` : 'Saved. I\'ll do it that way from now on. Say "forget that" to undo it.', !r?.error, r?.error ? 'failed' : 'completed');
          return reply('Okay, I won\'t remember that.', true);
        }
      }
      const p = await URULES.proposeRule(actor.storageKey, userGoal, { url: tabUrl || '' }).catch(() => null);
      if (p?.proposed) { RULE_ASKS.set(actor.storageKey, { id: p.id, at: Date.now() }); return reply(p.question, false, 'needs_you'); }
    }

    // "When I ask things it opens and shows the weather — not needed." An information question (weather, time, a fact, a
    // definition, a sum, news, "who is X") is answered in WORDS: the planner gets only tools that cannot open a window, tab or
    // app (agent/v3/answerIntent.js), and research runs over plain HTTP. Classified on the user's RAW words: understand() rewrites
    // "I'd like to know more about X" into "search X", which reads as an action. "open / show / play X" is never answer-only.
    let ask = missionOptionsFor(userGoal, { source: req.body?.source, allowTools });
    // The brain already decided: a live question is answered in words; a long task is not answer-only.
    if (brainRoute?.route === 'answer') ask = { answerOnly: true, voice: ask.voice, why: 'brain', allowTools: [...ANSWER_TOOLS], thinker: false };
    else if (brainRoute?.route === 'planner') ask = { answerOnly: false, voice: ask.voice, why: 'brain' };
    const runOpts = ask.answerOnly ? { allowTools: ask.allowTools, answerOnly: true, thinker: false, voice: ask.voice } : { allowTools, voice: ask.voice };

    // V2 understanding: normalise any phrasing (typos, Hinglish, word order, indirect asks, follow-ups) into a clear request.
    // The user's raw words stay in the task log and memory; reflexes and the planner see the normalised request.
    // (Skipped for a plain question: it is answered from the user's own words, and the rewrite can cost a model call.)
    // (Also skipped when the brain already restated the task: that rewrite was its job, and it costs a second model call.)
    const u = ask.answerOnly || brainRoute?.route === 'planner' ? null : await understand(userGoal, { convo: (() => { try { return recentTurns(actor.storageKey).slice(-4); } catch { return []; } })(), storageKey: actor.storageKey }).catch(() => null);
    const plannerInput = u ? plannerGoal(u) : (brainRoute?.route === 'planner' && brainRoute.goal ? `${brainRoute.goal}\n(The user said: "${userGoal}")` : userGoal);
    // Memory shared by every tab and main Sammy. Marked as background so it is used to answer / avoid repeating work, never as a new instruction.
    const brief = await TASKS.memoryBrief(actor.storageKey, { excludeId: task?.id }).catch(() => '');
    const missionGoal = brief ? `${plannerInput}\n\n[Sammy's shared memory — recent tasks across all tabs, for context only; do not redo them unless asked:\n${brief}]` : plannerInput;

    // Everyday commands ("like it", "next reel", "scroll", "go back", "skip 30 seconds") never need the AI planner: run the exact,
    // verified action directly. Anything that is not clearly one of these falls through to the planner unchanged.
    if (!ask.answerOnly) {
      const rx = parseReflex(userGoal) || (u?.changed && u.confidence >= 0.7 ? parseReflex(u.normalized || u.request) : null);
      if (rx && await cdpAvailable().catch(() => false)) {
        const rr = await bound(() => runReflex(rx)).catch(() => ({ handled: false }));
        if (rr.handled) {
          const out = reflexResult(userGoal, rr);
          try { rememberTurn(actor.storageKey, { goal: userGoal, summary: rr.message, ok: rr.ok, tools: ['reflex'] }); } catch { /* memory is best effort */ }
          await settle(out);
          if (!wantsStream) return res.json({ ok: true, ...out });
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
          res.write(`data: ${JSON.stringify({ type: 'done', ...out, taskId: task?.id })}\n\n`); return res.end();
        }
      }
    }

    // Tasks on the same tab run one after another (different tabs run in parallel); a waiting task says so, and is dropped if you leave.
    const qKey = `${actor.storageKey}|${tabKey ?? 'main'}`; let dropped = false; let qSend = null;
    const queued = (fn) => runQueued(qKey, async () => (dropped ? { state: 'cancelled', succeeded: false, report: { succeeded: false, summary: 'Cancelled before it started.' }, steps: [] } : withGlow(() => bound(fn))),   // blue edge glow while it runs (agent/v3/glow.js)
      { model: true, goal: userGoal, // Phase 21: at most 2 planner-calling missions at once across tabs; the rest wait and say so
        onQueued: (n) => qSend?.({ type: 'queued', ahead: n, message: `Waiting for ${n} earlier task${n > 1 ? 's' : ''} on this tab to finish.` }),
        onWaiting: ({ active, max }) => qSend?.({ type: 'queued', ahead: active, message: `Waiting: ${active} of ${max} tasks are already running. Starting when one finishes.` }) });

    if (!wantsStream) {
      try {
        const out = await queued(() => runMission({ goal: missionGoal, actor, confirmed, ...runOpts, requestIp, onEvent: (ev) => { if (task && ev.missionId && !task.missionId) { task.missionId = ev.missionId; TASKS.updateTask(actor.storageKey, task.id, { missionId: ev.missionId }).catch(() => {}); } } }));
        await settle(out);
        return res.json({ ok: true, ...out });
      } catch (e) {
        await settle(null, e);
        return res.status(500).json({ ok: false, error: String(e?.message || e) });
      }
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    // write() after end() errors asynchronously (try/catch can't see it) — late events like 'learned' must be dropped.
    const send = (obj) => { if (res.writableEnded || res.destroyed) return; try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch { /* client gone */ } };

    // A client that hangs up must STOP the mission, not leave it running with
    // nobody watching — a disconnected mission can still take real actions.
    //
    // Listen on the RESPONSE, not the request. req.on('close') fires when the
    // request BODY is fully received, which for a POST is immediately — that
    // cancelled missions the instant they started (caught live on the phone
    // bridge, which reported "Stopped. 0 steps completed"). `finished` stops
    // the ordinary end-of-stream close being read as a disconnect.
    let missionId = null;
    let finished = false;
    res.on('close', () => {
      if (!finished && missionId) cancelMission(missionId, 'client_disconnected', actor.storageKey);
      if (!finished && !missionId) dropped = true;                 // still waiting in the queue: do not start it for nobody
    });

    try {
      qSend = send;
      const out = await queued(() => runMission({
        goal: missionGoal, actor, confirmed, ...runOpts, requestIp,
        // A streaming client can answer an approval in place (POST
        // /mission/:id/decision), so the mission waits at that step instead of
        // ending. Opt-out with interactive:false for clients that cannot.
        interactive: req.body?.interactive !== false,
        onEvent: (ev) => { if (!missionId) { missionId = ev.missionId; if (task) { task.missionId = missionId; TASKS.updateTask(actor.storageKey, task.id, { missionId }).catch(() => {}); } } noteProgress(qKey, { missionId: ev.missionId, item: ev.item || ev.planItem || ev.currentItem || ev.message }); if ((ev.type === 'confirmation_required' && ev.interactive) || ev.type === 'needs_user') pauseSlot(qKey); else if (ev.type === 'confirmation_resolved' || (ev.type === 'resumed' && ev.kind === 'login')) resumeSlot(qKey); send(ev); },
      }));
      finished = true;
      await settle(out);
      send({ type: 'done', ...out, taskId: task?.id });
    } catch (e) {
      finished = true;
      await settle(null, e);
      send({ type: 'error', error: String(e?.message || e) });
    } finally {
      finished = true;
      try { res.end(); } catch { /* already closed */ }
    }
  };

  mountLocalSttRoutes(app);   // Phase 19: on-PC Whisper fallback for voice
  mountListenRoutes(app);     // Phase 18: honest mic light, pause/mic-off/quiet hours, first-run consent
  // Phase 22 "Show me": bring a background task's tab to the front (only http(s) tab URLs; it focuses, it never navigates).
  app.post('/api/v3/focus-tab', async (req, res) => {
    const u = req.body?.tabUrl;
    if (typeof u !== 'string' || !/^https?:/i.test(u)) return res.status(400).json({ ok: false, error: 'tabUrl_required' });
    try { await cdpFocusUrl(u); res.json({ ok: true }); } catch (e) { res.json({ ok: false, error: String(e?.message || e).slice(0, 160) }); }
  });
  app.get('/api/v3/queue',(req, res) => res.json({ ok: true, queues: queueSnapshot(), running: runningSnapshot(`${actorFor(req).storageKey}|`), slots: modelSlots() }));

  // ── The screen assistant side panel (electron/assist.mjs + public/assist.*) ─
  // explain: read the real screen and explain it.
  // open:    ask the side panel to appear (and explain / do something). The
  //          panel is a separate small Electron process; it is started here on
  //          demand and polls /inbox for requests.
  const assistInbox = [];
  let assistLastPoll = 0;
  let assistSpawnedAt = 0;
  const assistAlive = () => Date.now() - assistLastPoll < 5000;
  async function ensureAssistPanel() {
    if (assistAlive() || Date.now() - assistSpawnedAt < 15_000) return { started: false };
    const exe = path.join(process.cwd(), 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
    if (!fs.existsSync(exe)) return { started: false, error: 'electron_missing' };
    const child = spawn(exe, [path.join(process.cwd(), 'electron', 'assist.mjs'), `--sammy-port=${req_port()}`], {
      detached: true, stdio: 'ignore', windowsHide: false,
      // ELECTRON_RUN_AS_NODE must be ABSENT, not empty: if it is set at all,
      // Electron starts as plain Node, cannot load its own APIs, and exits.
      env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'ELECTRON_RUN_AS_NODE')),
    });
    child.unref();
    assistSpawnedAt = Date.now();
    return { started: true };
  }
  let _port = null;
  const req_port = () => _port || Number(process.env.PORT) || 8787;

  app.post('/api/v3/assist/explain', async (req, res) => {
    if (!localOnly(res)) return;
    try { res.json(await explainScreen({ question: String(req.body?.question || '').slice(0, 500) })); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e).slice(0, 200) }); }
  });

  app.post('/api/v3/assist/open', async (req, res) => {
    if (!localOnly(res)) return;
    _port = req.socket?.localPort || _port;
    const kind = ['explain', 'do', 'show'].includes(req.body?.kind) ? req.body.kind : 'show';
    assistInbox.push({ kind, text: String(req.body?.text || '').slice(0, kind === 'show' ? 8000 : 600), at: Date.now() });
    while (assistInbox.length > 5) assistInbox.shift();
    try { res.json({ ok: true, queued: kind, ...(await ensureAssistPanel()), panelRunning: assistAlive() }); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  // Polled by the side panel process. Requests older than 30s are dropped —
  // "explain this" from a minute ago is about a screen that has changed.
  app.get('/api/v3/assist/inbox', (req, res) => {
    if (!localOnly(res)) return;
    assistLastPoll = Date.now();
    while (assistInbox.length && Date.now() - assistInbox[0].at > 30_000) assistInbox.shift();
    res.json({ ok: true, request: assistInbox.shift() || null });
  });

  // ── Autonomy mode: observe / assist / autonomous ──────────────────────────
  app.get('/api/v3/mode', async (req, res) => {
    try { res.json({ ok: true, mode: await getMode(actorFor(req).storageKey), modes: MODES }); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });
  app.post('/api/v3/mode', async (req, res) => {
    try { const r = await setMode(actorFor(req).storageKey, String(req.body?.mode || '')); res.status(r.ok ? 200 : 400).json(r); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  // ── Pause / resume / answer an approval — on the running mission ──────────
  app.post('/api/v3/mission/:id/pause', (req, res) => res.json(pauseMission(req.params.id, actorFor(req).storageKey)));
  app.post('/api/v3/mission/:id/resume', (req, res) => res.json(resumeMission(req.params.id, actorFor(req).storageKey)));
  app.post('/api/v3/mission/:id/continue', (req, res) => res.json(resumeMission(req.params.id, actorFor(req).storageKey)));   // Phase 9: "I've logged in"
  app.post('/api/v3/mission/:id/decision', (req, res) => {
    if (typeof req.body?.approve !== 'boolean') return res.status(400).json({ ok: false, error: 'approve must be true or false' });
    res.json(decideMission(req.params.id, req.body.approve, actorFor(req).storageKey));
  });

  // ── Standing grants ("don't ask me again") ────────────────────────────────
  // The user, and ONLY the user, can widen what Sammy may do without asking
  // each time. This is a real HTTP call from the UI, never something a mission
  // or a model can invoke on its own behalf.
  app.post('/api/v3/grant', async (req, res) => {
    const toolId = String(req.body?.tool || '').trim();
    const scope = String(req.body?.scope || 'session');
    if (!TOOLS[toolId]) return res.status(400).json({ ok: false, error: 'unknown_tool' });
    if (!['once', 'session', 'always'].includes(scope)) {
      return res.status(400).json({ ok: false, error: 'invalid_scope' });
    }
    // Permanently forbidden effects are not grantable by anyone, and a grant
    // endpoint must not become the way around that.
    if (FORBIDDEN_EFFECTS.has(TOOLS[toolId].effect)) {
      return res.status(403).json({ ok: false, error: 'effect_not_grantable' });
    }
    try {
      const actor = actorFor(req);
      const out = await grantPermission(actor.storageKey, toolId, scope);
      res.json({ ok: true, tool: toolId, scope, ...out });
    } catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  app.get('/api/v3/grants', async (req, res) => {
    try { res.json({ ok: true, grants: await listGrants(actorFor(req).storageKey) }); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  // ── "Display working" — force Sammy's opened windows to the foreground ────
  app.get('/api/v3/display-working', async (req, res) => {
    try { res.json({ ok: true, enabled: await getDisplayWorking(actorFor(req).storageKey) }); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });
  app.post('/api/v3/display-working', async (req, res) => {
    try { res.json(await setDisplayWorking(actorFor(req).storageKey, req.body?.enabled)); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  // ── Universal browser detection + per-user priority ───────────────────────
  app.get('/api/v3/browsers', async (req, res) => {
    try {
      const installed = listBrowsers();
      const priority = await getBrowserPriority(actorFor(req).storageKey);
      res.json({ ok: true, installed, priority: priority.map((b) => b.id) });
    } catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  app.post('/api/v3/browsers/priority', async (req, res) => {
    try { res.json(await setBrowserPriority(actorFor(req).storageKey, req.body?.order)); }
    catch (e) { res.status(400).json({ ok: false, error: String(e?.message || e) }); }
  });

  // ── The Sammy Browser, shown and driven from the app (browserView.js) ─────
  // Local install only: this drives a browser on the machine the server runs
  // on, which for a hosted deployment would be the operator's, not the user's.
  const HOSTED = process.env.SAMMY_MODE === 'hosted'; // same test as server.js's HOSTED_MODE
  const localOnly = (res) => { if (!HOSTED) return true; res.status(400).json({ ok: false, error: 'desktop_only' }); return false; };

  app.get('/api/v3/browser/state', async (req, res) => {
    if (!localOnly(res)) return;
    try { res.json(await BV.state(actorFor(req).storageKey)); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  app.get('/api/v3/browser/frame', async (req, res) => {
    if (!localOnly(res)) return;
    try {
      const f = await BV.frame({ quality: Number(req.query?.q) || 60 });
      if (!f.ok) return res.status(503).json(f);
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.end(f.jpeg);
    } catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  app.post('/api/v3/browser/action', async (req, res) => {
    if (!localOnly(res)) return;
    try { res.json(await BV.act(actorFor(req).storageKey, req.body || {})); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e).slice(0, 200) }); }
  });

  // ── Dashboard widgets — user-editable, real data ──────────────────────────
  app.get('/api/v3/widgets', async (req, res) => {
    try { res.json({ ok: true, catalog: WIDGET_CATALOG, enabled: await getWidgets(actorFor(req).storageKey) }); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  app.post('/api/v3/widgets', async (req, res) => {
    try { res.json(await addWidget(actorFor(req).storageKey, req.body?.id, req.body?.config)); }
    catch (e) { res.status(400).json({ ok: false, error: String(e?.message || e) }); }
  });

  app.delete('/api/v3/widgets/:instanceId', async (req, res) => {
    try { res.json(await removeWidget(actorFor(req).storageKey, req.params.instanceId)); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  // Direct live-data fetch for the dashboard — no need to spin up a whole
  // agent mission just to show today's weather in a stat tile.
  // What Sammy has learned: model size/training time, answer-cache hit rate, ranked research hosts. Read-only.
  // Polled by the screen-edge glow overlay (electron/glow.mjs): is Sammy working right now? Local, read-only, no details.
  app.get('/api/v3/glow', (_req, res) => res.json(glowState()));
  // The voice HUD (public/hud.html in electron/glow.mjs) polls this: what Sammy heard, what it is doing, the result card.
  // It carries what the user just said, so this PC only: never through the phone tunnel (Tailscale Funnel proxies from
  // 127.0.0.1 but adds forwarding headers).
  const thisPcOnly = (req) => /^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(String(req.socket?.remoteAddress || ''))
    && !req.headers['x-forwarded-for'] && !req.headers.forwarded && !Object.keys(req.headers).some((h) => h.startsWith('tailscale-'));
  app.get('/api/v3/hud', (req, res) => (thisPcOnly(req) ? res.json({ ...hudState(), glow: glowState().on, cursor: pointerState() }) : res.status(403).json({ ok: false })));
  // Debug only (server started with SAMMY_HUD_SHOTS): run a voice turn from text or a recording, this PC only, no proxy.
  if (process.env.SAMMY_HUD_SHOTS) {
    app.post('/api/v3/hud/try', async (req, res) => {
      if (!thisPcOnly(req)) return res.status(403).json({ ok: false });
      const { simulateVoiceTurn } = await import('../../voice/wakeDaemon.js');
      res.json(await simulateVoiceTurn({ goal: String(req.body?.goal || ''), wav: String(req.body?.wav || '') }));
    });
  }

  app.get('/api/v3/learn/status', (_req, res) => {
    try { res.json({ ok: true, model: modelInfo(), cache: cacheStats() }); } catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  app.get('/api/v3/live', async (req, res) => {
    try {
      const requestIp = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
      const out = await getLiveData({ kind: req.query.kind, place: req.query.place, query: req.query.query, category: req.query.category, ip: requestIp });
      res.json(out);
    } catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  // ── Bring-your-own-key (§13/§15) ───────────────────────────────────────────
  // Six providers, unlimited keys. Shared free pool is always tried FIRST —
  // see agent/v3/llm.js's ladder — so these only add capacity, never replace it.
  // Optional FreeLLMAPI / OmniRoute gateways: real health probe, never the key.
  app.get('/api/v3/gateways', async (_req, res) => {
    try { res.json({ ok: true, gateways: await gatewayStatus() }); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  app.get('/api/v3/keys', async (req, res) => {
    try { res.json({ ok: true, providers: PROVIDERS, keys: await keySummary(actorFor(req).storageKey) }); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  app.post('/api/v3/keys', async (req, res) => {
    const provider = String(req.body?.provider || '');
    if (!PROVIDERS.includes(provider)) return res.status(400).json({ ok: false, error: 'unknown_provider' });
    const raw = req.body?.keys;
    try {
      const out = await addUserKeys(actorFor(req).storageKey, provider, raw);
      res.json(out);
    } catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  app.delete('/api/v3/keys/:provider/:suffix', async (req, res) => {
    if (!PROVIDERS.includes(req.params.provider)) return res.status(400).json({ ok: false, error: 'unknown_provider' });
    try { res.json(await removeUserKey(actorFor(req).storageKey, req.params.provider, req.params.suffix)); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  app.delete('/api/v3/keys/:provider', async (req, res) => {
    if (!PROVIDERS.includes(req.params.provider)) return res.status(400).json({ ok: false, error: 'unknown_provider' });
    try { res.json(await clearProvider(actorFor(req).storageKey, req.params.provider)); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  // ── Phone access over the local network ───────────────────────────────────
  // Every one of these is reachable ONLY from the loopback-bound main server,
  // i.e. from this machine. The LAN listener they start cannot enable itself,
  // widen itself, or rotate its own token — that authority stays here.
  app.get('/api/remote/status', (_req, res) => {
    try { res.json({ ok: true, ...remoteStatus() }); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  app.post('/api/remote/enable', async (req, res) => {
    // Only these three options are read from the request; the bind address can never be chosen over HTTP.
    const b = req.body || {};
    // Screen control and the internet tunnel may only be switched on from this PC itself: the Host header must be a
    // loopback name. A hostile page that rebinds its own domain to 127.0.0.1 arrives with ITS domain here and is refused.
    const provider = b.tunnel === 'funnel' ? 'funnel' : (b.tunnel === true || b.tunnel === 'cloudflare') ? 'cloudflare' : false;
    // An option we do not recognise must FAIL, never quietly fall back to a weaker mode than the caller asked for.
    if (b.tunnel !== undefined && b.tunnel !== null && b.tunnel !== false && !provider) return res.status(400).json({ ok: false, error: 'bad_option', explain: `Unknown tunnel option "${String(b.tunnel).slice(0, 30)}".` });
    if ((b.desktop === true || provider) && !localHostOnly(req)) {
      return res.status(403).json({ ok: false, error: 'local_only', explain: 'Remote screen control and the internet tunnel can only be switched on from Sammy on this PC.' });
    }
    const hrs = Number.isFinite(Number(b.hours)) && b.hours !== '' && b.hours !== null ? Number(b.hours) : 8;   // 0 = until turned off (tunnel only)
    try { res.json(await enableRemote({ anywhere: b.anywhere === true, tunnel: provider, desktop: b.desktop === true, hours: hrs, keepOn: b.keepOn === true && hrs === 0 })); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });
  // ── Phone login (email + password, stored only on this PC) and the always-on launcher ──
  // Local-only like everything that widens access. The password arrives in the request body, is hashed by phoneAccount.js and is
  // never logged or echoed.
  app.get('/api/remote/account', (req, res) => {
    if (!localHostOnly(req)) return res.status(403).json({ ok: false, error: 'local_only' });
    res.json({ ok: true, hasAccount: ACC.hasAccount(), email: ACC.accountEmail() });
  });
  app.post('/api/remote/account', (req, res) => {
    if (!localHostOnly(req)) return res.status(403).json({ ok: false, error: 'local_only' });
    try { res.json(ACC.setAccount(req.body?.email, req.body?.password)); }
    catch (e) { res.status(400).json({ ok: false, error: String(e?.message || e) }); }
  });
  app.post('/api/remote/account/clear', (req, res) => {
    if (!localHostOnly(req)) return res.status(403).json({ ok: false, error: 'local_only' });
    ACC.clearAccount(); res.json({ ok: true });
  });
  app.get('/api/remote/launcher', async (req, res) => {
    if (!localHostOnly(req)) return res.status(403).json({ ok: false, error: 'local_only' });
    res.json({ ok: true, installed: LT.launcherInstalled(), running: await LT.launcherRunning(), file: LT.startupFile() });
  });
  app.post('/api/remote/launcher/install', async (req, res) => {
    if (!localHostOnly(req)) return res.status(403).json({ ok: false, error: 'local_only' });
    try { const r = LT.installLauncher(); if (!(await LT.launcherRunning())) LT.startLauncherNow(); res.json({ ok: true, ...r }); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });
  app.post('/api/remote/launcher/remove', (req, res) => {
    if (!localHostOnly(req)) return res.status(403).json({ ok: false, error: 'local_only' });
    res.json(LT.removeLauncher());
  });
  app.get('/api/remote/funnel', async (req, res) => {
    if (!localHostOnly(req)) return res.status(403).json({ ok: false, error: 'local_only' });
    try { res.json({ ok: true, ...(await TUN.funnelInfo()) }); } catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });
  // Phone access comes back by itself after Sammy restarts ONLY if the user chose "keep it on" when turning it on.
  if (isPrimarySammy()) setTimeout(() => { restoreRemote().catch((e) => console.log('  · phone access restore failed:', e?.message || e)); }, 4000).unref?.();

  // Tunnel program (cloudflared): GET says what would be downloaded; POST {confirm:true} downloads it from Cloudflare's
  // official GitHub release and keeps it only if the SHA-256 matches the digest GitHub publishes. Never automatic.
  app.get('/api/remote/tunnel/program', async (req, res) => {
    if (!localHostOnly(req)) return res.status(403).json({ ok: false, error: 'local_only' });
    try { const p = TUN.cloudflaredPath(); res.json(p ? { ok: true, installed: true, path: p } : { ok: true, installed: false, ...(await TUN.releaseInfo()) }); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });
  app.post('/api/remote/tunnel/program', async (req, res) => {
    if (!localHostOnly(req)) return res.status(403).json({ ok: false, error: 'local_only' });
    if (req.body?.confirm !== true) return res.status(400).json({ ok: false, error: 'confirm_required', explain: 'Send {"confirm":true} after showing the user what will be downloaded.' });
    try { const r = await TUN.ensureCloudflared({ confirmed: true }); res.json({ ok: true, installed: true, downloaded: r.downloaded, tag: r.tag || null }); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });
  app.post('/api/remote/pair', (req, res) => {
    if (!localHostOnly(req)) return res.status(403).json({ ok: false, error: 'local_only' });
    res.json(createPairing(req.body?.minutes));            // 1-30 minutes, default 5; the code still works only once
  });
  app.post('/api/remote/phones/revoke', (req, res) => {
    if (!localHostOnly(req)) return res.status(403).json({ ok: false, error: 'local_only' });
    res.json(revokePhone(String(req.body?.id || '')));
  });

  // One-click "stop sharing my screen": ends every live view now and switches screen/control/files off for this session.
  app.post('/api/remote/stop-sharing', (req, res) => {
    if (!localHostOnly(req)) return res.status(403).json({ ok: false, error: 'local_only' });
    try { res.json(stopSharing('Stop clicked in Sammy')); } catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  app.post('/api/remote/disable', (_req, res) => {
    try { res.json(disableRemote()); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  app.post('/api/remote/rotate', async (_req, res) => {
    try { res.json(await rotateToken()); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  // ── STOP (§23) ────────────────────────────────────────────────────────────
  // Every route below passes the CALLER's own storageKey through to the
  // per-user-scoped functions (2026-08-27 cross-tenant leak fix) — a mission,
  // history list, or lock/unlock now only ever touches the caller's own data,
  // never another account's, even though mission ids are unguessable UUIDs.
  app.post('/api/v3/mission/:id/cancel', (req, res) => {
    res.json(cancelMission(req.params.id, 'user_requested', actorFor(req).storageKey));
  });

  app.get('/api/v3/mission/:id', (req, res) => {
    const m = getMission(req.params.id, actorFor(req).storageKey);
    if (!m) return res.status(404).json({ ok: false, error: 'unknown_mission' });
    res.json({
      ok: true, id: m.id, goal: m.goal, state: m.state,
      steps: m.steps, world: m.world, report: m.report,
    });
  });
  // ── Stored missions ────────────────────────────────────────────────────────
  // getStoredMissions() returns null (not []) when history is locked and this
  // server run has not been unlocked yet — a real, different fact from "no
  // history exists", and the two must never be confused in the response.
  app.get('/api/v3/missions/history', (req, res) => {
    try {
      const missions = getStoredMissions(actorFor(req).storageKey);
      if (missions === null) return res.status(423).json({ ok: false, error: 'locked' });
      res.json({ ok: true, missions: missions.slice(0, 50) });
    } catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });

  // ── History encryption lock ────────────────────────────────────────────────
  app.get('/api/v3/history/lock', (req, res) => {
    const key = actorFor(req).storageKey;
    res.json({ ok: true, enabled: HL.isEnabled(key), unlocked: HL.isUnlocked(key) });
  });

  app.post('/api/v3/history/lock', async (req, res) => {
    const passphrase = String(req.body?.passphrase || '');
    const key = actorFor(req).storageKey;
    try {
      const current = getStoredMissions(key) || [];
      res.json(HL.enableLock(passphrase, current, key));
    } catch (e) { res.status(400).json({ ok: false, error: String(e?.message || e) }); }
  });

  app.post('/api/v3/history/unlock', (req, res) => {
    const passphrase = String(req.body?.passphrase || '');
    try {
      const out = HL.unlock(passphrase, actorFor(req).storageKey);
      res.json({ ok: true, missions: (out.missions || []).slice().reverse().slice(0, 50) });
    } catch (e) { res.status(401).json({ ok: false, error: String(e?.message || e) }); }
  });

  app.post('/api/v3/history/lock-again', (req, res) => res.json(HL.lockAgain(actorFor(req).storageKey)));

  app.post('/api/v3/history/disable-lock', (req, res) => {
    const passphrase = String(req.body?.passphrase || '');
    try { res.json(HL.disableLock(passphrase, actorFor(req).storageKey)); }
    catch (e) { res.status(401).json({ ok: false, error: String(e?.message || e) }); }
  });

  mountBrainRoutes(app);   // Lane E: "What Sammy can know" file source API (agent/v3/brainRoutes.js)
  mountProactiveRoutes(app, { resolveActor });   // Lane M: Phase 31 next-step chip + weekly review (agent/v3/proactiveRoutes.js)
}
