// Lane A's tools (Blueprint shared-file rule: new tools live in their own file; toolRegistry.js spreads LANE_A_TOOLS with one line).
import { EFFECT } from '../../../core/risk.js';
import { applyPlan, renderPlan, openItems } from '../plan.js';

export const LANE_A_TOOLS = {
  // The checklist for a request with several parts (Phase 5). Changes nothing outside the mission, so it is always allowed and never confirmed.
  plan: {
    id: 'plan',
    description: 'Set or tick the checklist of a request with several parts.',
    // 1..8 items and in-range numbers are enforced by applyPlan (plan.js), not spelled out here: every schema word is paid for on every request.
    schema: {
      type: 'object',
      properties: {
        items: { type: 'array', items: { type: 'string' } },
        done: { type: 'array', items: { type: 'integer' } },
      },
    },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 2_000, retries: 0,
    handler: (a, ctx) => {
      const r = applyPlan(ctx.world, a || {});
      if (!r.ok) return { ok: false, error: r.error };
      ctx.emit?.('plan', { items: r.plan.map((p) => ({ text: p.text, done: p.done })), remaining: openItems(r.plan).length });
      const next = openItems(r.plan)[0];
      return { ok: true, plan: renderPlan(r.plan), next: next ? `${next.n}. ${next.text}` : 'all parts done: call finish', ...(r.ignored ? { ignored: r.ignored } : {}) };
    },
    verify: async () => ({ verified: true, evidence: 'checklist updated' }),
  },
};
