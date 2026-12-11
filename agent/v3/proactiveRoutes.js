// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/proactiveRoutes.js — LANE M (Phase 31) API. Suggest-only: no route runs a suggestion.
//   POST /api/v3/proactive/next-step      { goal, status|succeeded, summary, steps?, url? } → { chip|null }   (call when a task ends)
//   POST /api/v3/proactive/chip           { kind, action: 'accept'|'dismiss' }  → feedback; accept returns nothing to run
//   GET  /api/v3/proactive/review         the "learned this week" card; runs the weekly review first when a week has passed
//   POST /api/v3/proactive/review/run     { force? } run it now
//   POST /api/v3/proactive/review/decide  { kind: 'lesson'|'playbook', id, action: 'keep'|'delete' }
// ─────────────────────────────────────────────────────────────────────────────

import { nextStepChip, chipFeedback, runWeeklyReview, reviewCard, reviewDue, decideItem } from '../../brain/proactive.js';
import { listTasks } from './taskLog.js';

export function mountProactiveRoutes(app, { resolveActor } = {}) {
  const keyOf = (req) => { try { return (resolveActor ? resolveActor(req) : null)?.storageKey || 'local'; } catch { return 'local'; } };
  const review = async (req, force) => runWeeklyReview({ tasks: await listTasks(keyOf(req), { limit: 300 }), force });

  app.post('/api/v3/proactive/next-step', (req, res) => {
    const b = req.body || {};
    const steps = Array.isArray(b.steps) ? b.steps.slice(0, 60).map((s) => ({ tool: String(s?.tool || s?.id || ''), status: String(s?.status || '') })) : [];
    res.json({ ok: true, chip: nextStepChip({ goal: String(b.goal || ''), status: b.status, succeeded: b.succeeded, summary: String(b.summary || ''), steps, url: String(b.url || '') }) });
  });
  app.post('/api/v3/proactive/chip', (req, res) => { const r = chipFeedback(String(req.body?.kind || ''), String(req.body?.action || '')); res.status(r.ok ? 200 : 400).json(r); });
  app.get('/api/v3/proactive/review', async (req, res) => {
    try { const r = reviewDue() ? await review(req, false) : { ran: false, ...reviewCard() }; res.json({ ok: true, ...r }); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });
  app.post('/api/v3/proactive/review/run', async (req, res) => {
    try { res.json({ ok: true, ...(await review(req, req.body?.force === true)) }); } catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });
  app.post('/api/v3/proactive/review/decide', (req, res) => { const r = decideItem({ kind: req.body?.kind, id: String(req.body?.id || ''), action: req.body?.action }); res.status(r.ok ? 200 : 400).json({ ...r, ...reviewCard() }); });
}
