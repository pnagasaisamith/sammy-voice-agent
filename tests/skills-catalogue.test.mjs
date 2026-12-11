import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSkills, retrieveSkills, TOKEN_CAP_EACH } from '../agent/v3/skills.js';
import { toolIds } from '../agent/v3/toolRegistry.js';

const LANE_O = ['google-docs', 'reminders-timers', 'chrome-tabs', 'video-summary', 'downloads-tidy', 'screen-explain'];

test('Lane O playbooks load, stay under the token cap, and have triggers', () => {
  const all = loadSkills();
  for (const n of LANE_O) {
    const s = all.find((x) => x.name === n);
    assert.ok(s, `${n} missing`);
    assert.ok(s.tokens <= TOKEN_CAP_EACH, `${n} is ${s.tokens} tokens`);
    assert.ok(s.triggers.length >= 5 && s.steps && s.traps, `${n} incomplete`);
  }
});

test('every tool a Lane O playbook names exists in the registry', () => {
  const ids = new Set(toolIds());
  for (const n of LANE_O) {
    const s = loadSkills().find((x) => x.name === n);
    for (const m of `${s.steps} ${s.traps}`.match(/\b(?:browser|file|computer|organise|create|schedule|memory)_[a-z_]+\b/g) || []) {
      assert.ok(ids.has(m), `${n} names unknown tool ${m}`);
    }
  }
});

// Phrasings below are the ones used in the live runs; none is written in a playbook's triggers.
const CASES = [
  ['yaad dilao: physics lab record kal subah 8 baje', 'reminders-timers'],
  ['ping me in 25 minutes to stop studying and eat', 'reminders-timers'],
  ['my downloads is so messy, sort it out', 'downloads-tidy'],
  ['which tabs do I have open right now, any duplicates?', 'chrome-tabs'],
  ['find the tab with the rupee exchange thing', 'chrome-tabs'],
  ['what is on this page? explain it simply', 'screen-explain'],
  ['give me the gist of this video, main points only', 'video-summary'],
  ['start a new google doc and write a 3-line outline for my OS unit 2 notes', 'google-docs'],
];
for (const [goal, want] of CASES) {
  test(`retrieval: "${goal}" -> ${want}`, async () => {
    const r = await retrieveSkills({ goal });
    assert.ok(r.some((x) => x.name === want), `got ${r.map((x) => x.name).join(',') || 'nothing'}`);
  });
}

test('playbooks forbid the risky actions (send/share/delete without a yes)', () => {
  const g = loadSkills().find((x) => x.name === 'google-docs');
  assert.match(g.traps, /NEVER[^.]*Share/i);
  assert.match(loadSkills().find((x) => x.name === 'downloads-tidy').traps, /NEVER apply without the user's yes/i);
});
