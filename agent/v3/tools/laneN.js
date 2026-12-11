// agent/v3/tools/laneN.js — LANE N (Phase 32, daily brief) tool. Spread into toolRegistry.js with one line.
//   daily_brief   build the brief now from local data; optionally change its switches (on/off, time, screen-time goal, nudges)
import { EFFECT } from '../../../core/risk.js';
import { listAlarms } from '../../../core/alarmStore.js';
import { listTasks } from '../../../guardian/startupGuardian.js';
import { generateBrief, briefStatus, setBriefConfig } from '../../../brain/brief.js';

const text = (b) => [b.summary, ...b.sections.filter((s) => s.items.length || s.empty).map((s) => `${s.title}: ${s.items.length ? s.items.join('; ') : s.empty}`)].join('\n');

export const LANE_N_TOOLS = {
  daily_brief: {
    id: 'daily_brief',
    description: 'Give the user their daily brief: reminders due, open tasks, yesterday\'s screen time vs their goal, Downloads to tidy, and what Sammy learned. Built from local data only. Optional settings: brief_enabled (scheduled morning brief on/off), time ("08:30"), screenGoalMin, nudges_enabled (gentle nudges on/off). Only change settings when the user asked.',
    schema: { type: 'object', properties: { brief_enabled: { type: 'boolean' }, time: { type: 'string', maxLength: 5 }, screenGoalMin: { type: 'number' }, nudges_enabled: { type: 'boolean' } }, required: [] },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 30_000, retries: 0,
    handler: async (a, ctx) => {
      const patch = {}; if (a.brief_enabled !== undefined) patch.enabled = a.brief_enabled; if (a.time) patch.time = a.time; if (a.screenGoalMin) patch.screenGoalMin = a.screenGoalMin; if (a.nudges_enabled !== undefined) patch.nudges = { enabled: a.nudges_enabled };
      if (Object.keys(patch).length) setBriefConfig(patch);
      const brief = await generateBrief({ storageKey: ctx?.storageKey || 'local', deps: { alarms: listAlarms, tasks: listTasks } });
      return { ok: true, text: text(brief), brief, settings: briefStatus().config };
    },
    verify: async (_a, r) => ({ verified: r?.ok === true && !!r.brief, evidence: r?.ok ? `${r.brief.summary} (${r.brief.sections.length} sections; brief ${r.settings.enabled ? 'on' : 'off'}, nudges ${r.settings.nudges.enabled ? 'on' : 'off'})` : (r?.error || 'failed') }),
  },
};
