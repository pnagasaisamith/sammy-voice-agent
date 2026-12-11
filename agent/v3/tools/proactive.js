// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/tools/proactive.js — LANE M (Phase 31) tools. Suggest-only: none of these acts for the user.
//   next_step_suggest   the one optional "next step" chip for a finished task (text only; never run)
//   weekly_review       run (or show) the weekly self-review: tally + DRAFT playbooks + the "learned this week" card
//   review_decide       keep or delete one card item (the user's decision; asks first)
// ─────────────────────────────────────────────────────────────────────────────

import { EFFECT } from '../../../core/risk.js';
import { nextStepChip, runWeeklyReview, reviewCard, decideItem } from '../../../brain/proactive.js';
import { listTasks } from '../taskLog.js';

const key = (ctx) => ctx?.storageKey || 'local';

export const PROACTIVE_TOOLS = {
  next_step_suggest: {
    id: 'next_step_suggest',
    description: 'Given a task that just finished, return at most ONE optional next-step suggestion ("Open it?", "Deploy it?", "Like the next one too?"). It only returns text for the user to tap; it never does the step.',
    schema: { type: 'object', properties: { goal: { type: 'string', maxLength: 400 }, summary: { type: 'string', maxLength: 600 }, succeeded: { type: 'boolean' }, url: { type: 'string', maxLength: 300 } }, required: ['goal', 'succeeded'] },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 10_000, retries: 0,
    handler: async (a) => { const chip = nextStepChip({ goal: a.goal, summary: a.summary, succeeded: a.succeeded, url: a.url }); return { ok: true, chip, note: chip ? 'Offer this to the user; do not run it unasked.' : 'No obvious next step.' }; },
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.chip ? `suggested "${r.chip.label}" (${r.chip.kind}), not run` : 'no suggestion' }),
  },

  weekly_review: {
    id: 'weekly_review',
    description: 'Sammy\'s weekly self-review: success rate this week vs last, failures grouped by cause, DRAFT playbooks for failures that repeat, and the "Sammy learned N things this week" card for the user to keep or delete. Runs at most once a week unless force is true.',
    schema: { type: 'object', properties: { force: { type: 'boolean', description: 'Run now even if a week has not passed' } }, required: [] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 20_000, retries: 0,
    handler: async (a, ctx) => ({ ok: true, ...runWeeklyReview({ tasks: await listTasks(key(ctx), { limit: 300 }), force: a.force === true }) }),
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.ran ? `${r.tally.thisWeek.done} done / ${r.tally.thisWeek.failed} failed this week (${r.tally.trend}); ${r.draftsWritten.length} draft(s); card: ${r.card.title}` : `${r?.reason || 'not due'}; card: ${r?.card?.title}` }),
  },

  review_decide: {
    id: 'review_decide',
    description: 'Apply the user\'s decision on one item of the weekly "learned" card: keep (use it from now on) or delete it. Only when the user said so.',
    schema: { type: 'object', properties: { kind: { type: 'string', enum: ['lesson', 'playbook'] }, id: { type: 'string', maxLength: 80 }, action: { type: 'string', enum: ['keep', 'delete'] } }, required: ['kind', 'id', 'action'] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: true, timeoutMs: 10_000, retries: 0,
    confirmText: (a) => `${a.action === 'keep' ? 'Keep' : 'Delete'} the ${a.kind} "${a.id}" from the weekly review?`,
    handler: async (a) => decideItem(a),
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.ok ? `${r.action} ${r.kind} ${r.id}` : (r?.error || 'failed') }),
  },
};
export { reviewCard };
