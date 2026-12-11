// brain/briefRoutes.js — Phase 32 HTTP routes + the once-a-minute scheduler. Mounted from server.js with one line.
//   GET  /api/brief            the brief now (always works; ?fresh=0 returns the last saved one)
//   GET  /api/brief/settings   switches, time, goal, nudge rules, state
//   POST /api/brief/settings   partial update { enabled, time, screenGoalMin, nudges:{enabled,maxPerDay,quietFrom,quietTo,muted} }
//   POST /api/brief/nudge      evaluate nudges now and send at most one ({force:true} ignores the off switch/quiet hours: for a live test)
import { listAlarms } from '../core/alarmStore.js';
import { listTasks } from '../guardian/startupGuardian.js';
import { activitySummary } from './activity.js';
import { generateBrief, briefConfig, setBriefConfig, briefStatus, runNudge, briefDue, lastBrief } from './brief.js';

/** `storageKeyFor(req)` → account key; `deliver(storageKey, id, text)` → queues a dashboard nudge (server.js's pushNudge). */
export function mountBriefRoutes(app, { storageKeyFor, deliver, localKey = 'local', schedulerMs = 60_000 } = {}) {
  const deps = { alarms: listAlarms, tasks: listTasks };
  const todayMs = () => { const t = activitySummary({ range: 'today' }); return t.ok ? t.totalMs : null; };

  app.get('/api/brief', async (req, res) => {
    try {
      if (req.query.fresh === '0') { const l = lastBrief(); if (l) return res.json({ ...l, cached: true }); }
      res.json(await generateBrief({ storageKey: storageKeyFor(req), deps }));
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });
  app.get('/api/brief/settings', (_req, res) => res.json(briefStatus()));
  app.post('/api/brief/settings', (req, res) => { try { setBriefConfig(req.body || {}); res.json(briefStatus()); } catch (e) { res.status(400).json({ ok: false, error: e.message }); } });
  app.post('/api/brief/nudge', async (req, res) => {
    try {
      const key = storageKeyFor(req); const brief = await generateBrief({ storageKey: key, deps });
      const r = await runNudge({ brief, todayMs: todayMs(), force: req.body?.force === true, deliver: async (kind, text) => deliver?.(key, `brief-${kind}`, text) ?? { delivered: true } });
      res.json({ ...r, sent: !!r.fired });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // Scheduler: at the chosen time, build the day's brief once and (if nudges are on) offer ONE gentle nudge.
  const tick = async () => {
    try {
      const cfg = briefConfig(); if (!cfg.enabled && !cfg.nudges.enabled) return;
      if (briefDue({ cfg })) {
        const brief = await generateBrief({ storageKey: localKey, deps, markScheduled: true });
        deliver?.(localKey, 'brief-ready', `Your morning brief is ready: ${brief.summary} Open Brief to read it.`);
      }
      if (cfg.nudges.enabled) { const brief = lastBrief(); if (brief) await runNudge({ brief, todayMs: todayMs(), deliver: async (kind, text) => deliver?.(localKey, `brief-${kind}`, text) ?? { delivered: true } }); }
    } catch { /* a bad tick must never take the server down */ }
  };
  const timer = setInterval(tick, schedulerMs); timer.unref?.();
  return { tick, stop: () => clearInterval(timer) };
}
