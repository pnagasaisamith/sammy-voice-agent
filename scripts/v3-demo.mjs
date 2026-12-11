// ─────────────────────────────────────────────────────────────────────────────
// scripts/v3-demo.mjs — RUN A V3 MISSION FROM THE TERMINAL.
//
//   node scripts/v3-demo.mjs "your goal here"
//   node scripts/v3-demo.mjs --confirm "Delete C:\\path\\to\\file.txt"
//
// Prints every state change, every step, and whether each step could actually
// be VERIFIED — the same evidence the Mission Console shows, in a form that can
// be pasted into a report or watched on a projector.
// ─────────────────────────────────────────────────────────────────────────────

import 'dotenv/config';
import { runMission, cancelMission } from '../agent/v3/mission.js';
import { headroomStats } from '../agent/v3/headroom.js';
import { llmStats } from '../agent/v3/llm.js';

const args = process.argv.slice(2);
const confirmed = args.includes('--confirm');
const goal = args.filter((a) => !a.startsWith('--')).join(' ')
  || 'Find the best NPTEL course for learning AI agents and open the best one in your browser.';

const C = {
  dim: (s) => `\x1b[90m${s}\x1b[0m`, ok: (s) => `\x1b[32m${s}\x1b[0m`,
  bad: (s) => `\x1b[31m${s}\x1b[0m`, warn: (s) => `\x1b[33m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`, bold: (s) => `\x1b[1m${s}\x1b[0m`,
};

const STATE_TEXT = {
  understanding: 'Understanding', planning: 'Planning', acting: 'Acting',
  observing: 'Observing', verifying: 'Verifying', recovering: 'Recovering',
  awaiting_confirmation: 'Waiting for confirmation',
};

console.log(`\n${C.bold('GOAL')}  ${goal}`);
if (confirmed) console.log(C.warn('       (running with --confirm: destructive actions are pre-authorised)'));
console.log('');

let missionId = null;
// Ctrl-C must STOP the mission, not just kill the process mid-action (§23).
process.on('SIGINT', () => {
  if (missionId) { console.log(C.warn('\n  ⏹  stopping…')); cancelMission(missionId, 'sigint'); }
  else process.exit(130);
});

const t0 = Date.now();
const out = await runMission({
  goal,
  confirmed,
  actor: { storageKey: 'local', authMode: 'local' },
  onEvent: (e) => {
    if (!missionId) missionId = e.missionId;
    switch (e.type) {
      case 'state':
        if (STATE_TEXT[e.state]) process.stdout.write(C.dim(`  · ${STATE_TEXT[e.state]}…\n`));
        break;
      case 'model_turn':
        console.log(C.dim(`    [${e.model} ${e.ms}ms → ${e.calls} call(s)]`));
        break;
      case 'step_started':
        console.log(`  ${C.cyan('→')} ${C.bold(e.tool)} ${C.dim(JSON.stringify(e.args || {}))}`);
        break;
      case 'step_finished': {
        const v = e.verification;
        const tag = e.status === 'failed' || e.status === 'denied'
          ? C.bad(e.status.toUpperCase())
          : v === 'verified' ? C.ok('VERIFIED')
          : v === 'unverified' ? C.warn('UNVERIFIED') : C.dim('UNKNOWN');
        console.log(`    ${tag} ${C.dim(String(e.evidence || e.error || '').slice(0, 110))} ${C.dim(`(${e.durationMs}ms)`)}`);
        break;
      }
      case 'recovering':
        console.log(C.warn(`    ↻ recovering: ${e.tool} failed (${e.after}) — trying another way`));
        break;
      case 'empty_model_turn':
        console.log(C.warn(`    ↻ model returned nothing (attempt ${e.attempt}) — retrying on another model`));
        break;
      case 'injection_detected':
        console.log(C.bad(`    ⚠ page tried to instruct me: ${JSON.stringify(e.signals)} — ignored`));
        break;
      case 'policy_denied':
        console.log(C.bad(`    ⛔ refused by policy: ${e.reason}`));
        break;
      case 'confirmation_required':
        console.log(C.warn(`    ⏸ needs your confirmation: ${e.explain}`));
        break;
    }
  },
});

const verified = out.steps.filter((s) => s.verification === 'verified').length;
console.log(`\n${C.bold(out.state.toUpperCase())} in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.log(`  ${out.steps.length} steps · ${verified} verified · ${out.modelCalls} model calls`);
console.log(`\n${C.bold('REPORT')}\n  ${String(out.report?.summary || '(none)').replace(/\n/g, '\n  ')}`);
if (out.world.currentUrl) console.log(`\n  ${C.dim('browser is on: ' + out.world.currentUrl)}`);

const hr = headroomStats();
console.log(`\n  ${C.dim(`headroom: ${hr.tokensSaved} tokens saved (${hr.reductionPct}%) across ${hr.compressed} compressed payload(s)`)}`);
const lm = llmStats();
console.log(`  ${C.dim(`models: ${lm.calls} calls, avg ${lm.avgMs}ms, ${lm.promptTokens} prompt + ${lm.completionTokens} completion tokens`)}`);

process.exit(out.succeeded ? 0 : 1);
