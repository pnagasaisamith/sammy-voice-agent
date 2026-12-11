// Lane C tools (Blueprint Phases 10 & 13). Imported by toolRegistry.js with a one-line spread.
// "forget that" and "what did I teach you" need the planner to be able to reach the rules store.
import { EFFECT } from '../../../core/risk.js';
import { listRules, forgetLast, deleteRule } from '../userRules.js';

const say = (r) => (r.when === '*' ? r.means : `"${r.when}" → ${r.means}${r.site ? ` (on ${r.site})` : ''}`);

export const LANE_C_TOOLS = {
  rules_list: {
    id: 'rules_list',
    description: 'List the rules the user has taught Sammy.',
    schema: { type: 'object', properties: {} },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 10_000, retries: 0,
    handler: async (_a, ctx) => { const rules = listRules(ctx?.storageKey || 'local'); return { ok: true, count: rules.length, rules: rules.slice(0, 20).map((r) => ({ id: r.id, rule: say(r) })) }; },
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.ok ? `${r.count} rule(s)` : 'could not read the rules' }),
  },
  rules_forget: {
    id: 'rules_forget',
    description: 'Forget a rule the user taught: the last one saved ("forget that"), or a specific one by id.',
    schema: { type: 'object', properties: { id: { type: 'string', maxLength: 40 } } },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 10_000, retries: 0,
    handler: async (a, ctx) => {
      const key = ctx?.storageKey || 'local';
      if (a?.id) { const r = deleteRule(key, a.id); return r.removed ? { ok: true, forgot: a.id } : { ok: false, error: 'No rule with that id.' }; }
      const r = forgetLast(key); return r.ok ? { ok: true, forgot: say(r.forgot) } : { ok: false, error: 'There is nothing to forget.' };
    },
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.ok ? `forgot ${r.forgot}` : (r?.error || 'nothing forgotten') }),
  },
};
