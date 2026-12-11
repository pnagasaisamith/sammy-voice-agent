import { test } from 'node:test';
import assert from 'node:assert/strict';
import { doOnScreen, stepGate, screenSignature, isRobotCheck } from '../agent/v3/screenTask.js';

// A scripted PC: each "screen" is a window title and its controls; actions move between screens. No Windows, no model.
const row = (name, type = 'ControlType.Button') => ({ name, type, x: 1, y: 1, w: 10, h: 10, enabled: true });
function pc(screens, start, transitions) {
  const s = { at: start, log: [] };
  const deps = {
    settleMs: 0, loadWaitMs: 0, retryWaitMs: 0,
    foregroundTitle: async () => screens[s.at].title,
    controlsInFront: async () => screens[s.at].rows,
    screenAct: async ({ target, action }) => {
      s.log.push(`${action}:${target}`);
      const next = transitions[`${s.at}|${action}:${target}`];
      if (next === 'FAIL') return { ok: false, message: `I can't see "${target}" on the screen.` };
      if (next) s.at = next;
      return { ok: true, message: `Clicked "${target}".` };
    },
    open: async (name) => { s.log.push(`open:${name}`); const next = transitions[`open:${name}`]; if (next) s.at = next; return { ok: Boolean(next), message: `Opened ${name}.` }; },
    switchTo: async () => ({ ok: false, message: 'none' }),
    scroll: async (dir) => { s.log.push(`scroll:${dir}`); const next = transitions[`${s.at}|scroll:${dir}`]; if (next) s.at = next; return true; },
    vkTap: async () => {}, typeText: async () => {},
    look: null,
  };
  return { s, deps };
}
const scripted = (replies) => { let i = 0; return async () => JSON.stringify(replies[Math.min(i++, replies.length - 1)]); };
const many = (n) => Array.from({ length: n }, (_, i) => row(`Item ${i}`));

test('the wrong app is in front: it opens the right one instead of giving up', async () => {
  const { s, deps } = pc({ a: { title: 'Mail', rows: many(5) }, b: { title: 'Calculator', rows: [...many(3), row('Seven')] } }, 'a', { 'open:calculator': 'b' });
  const r = await doOnScreen('press seven in the calculator', { deps, ask: scripted([{ do: 'open_app', target: 'calculator' }, { do: 'click', target: 'Seven' }, { do: 'done', say: 'Pressed seven.' }]) });
  assert.equal(r.ok, true);
  assert.deepEqual(s.log, ['open:calculator', 'click:Seven']);
});

test('a control below the fold: it scrolls, then clicks', async () => {
  const { s, deps } = pc({ top: { title: 'Settings', rows: many(4) }, low: { title: 'Settings', rows: [...many(4), row('Night light')] } }, 'top', { 'top|scroll:down': 'low' });
  const r = await doOnScreen('open night light', { deps, ask: scripted([{ do: 'scroll', text: 'down' }, { do: 'click', target: 'Night light' }, { do: 'done', say: 'Opened.' }]) });
  assert.equal(r.ok, true);
  assert.deepEqual(s.log, ['scroll:down', 'click:Night light']);
});

test('a failed step is not the end: it tries another way', async () => {
  const { s, deps } = pc({ m: { title: 'App', rows: many(4) }, n: { title: 'App - saved', rows: many(5) } }, 'm', { 'm|click:Save': 'FAIL', 'm|press:x': 'n' });
  deps.vkTap = async () => { s.at = 'n'; };
  const r = await doOnScreen('save it', { deps, ask: scripted([{ do: 'click', target: 'Save' }, { do: 'press', keys: 'ctrl s' }, { do: 'done', say: 'Saved.' }]) });
  assert.equal(r.ok, true);
  assert.equal(r.steps.length, 1, 'only the step that worked is counted');
});

test('a long job runs past 8 steps', async () => {
  const { deps } = pc({ a: { title: 'App', rows: many(4) } }, 'a', {});
  let n = 0;
  deps.controlsInFront = async () => many(4 + (n++ % 50) + 1);       // a different screen each time: progress
  const replies = [...Array.from({ length: 22 }, (_, i) => ({ do: 'click', target: `Item ${i}` })), { do: 'done', say: 'All done.' }];
  const r = await doOnScreen('click through twenty-two things', { deps, ask: scripted(replies) });
  assert.equal(r.ok, true);
  assert.equal(r.steps.length, 22);
});

test('repeating a step that changes nothing stops, with the reason', async () => {
  const { deps } = pc({ a: { title: 'App', rows: many(4) } }, 'a', {});
  const r = await doOnScreen('press the thing', { deps, ask: scripted([{ do: 'click', target: 'Item 1' }]) });
  assert.equal(r.ok, false);
  assert.match(r.message, /did not change|stopped responding/);
});

test('payment, send and delete are stopped in code, not by the prompt', async () => {
  const run = async (goal, step) => {
    const { s, deps } = pc({ a: { title: 'Shop', rows: [...many(3), row('Pay now'), row('Send'), row('Delete')] } }, 'a', {});
    const r = await doOnScreen(goal, { deps, ask: scripted([step]) });
    return { r, s };
  };
  let o = await run('buy it', { do: 'click', target: 'Pay now' });
  assert.equal(o.r.ok, false); assert.deepEqual(o.s.log, []); assert.match(o.r.message, /stopped/);
  o = await run('tell her hi', { do: 'click', target: 'Send' });
  assert.equal(o.r.ok, false); assert.deepEqual(o.s.log, []);
  o = await run('clean up', { do: 'click', target: 'Delete' });
  assert.equal(o.r.ok, false); assert.deepEqual(o.s.log, []);
  o = await run('delete the file', { do: 'click', target: 'Delete' });
  assert.equal(o.s.log[0], 'click:Delete', 'the user said delete, so it may');
});

test('stepGate: card digits, closing shortcuts and the goal wording', () => {
  assert.ok(stepGate({ do: 'type', target: 'Notes', text: '4111 1111 1111 1111' }, 'write a note'));
  assert.equal(stepGate({ do: 'type', target: 'Notes', text: 'milk, eggs' }, 'write a note'), null);
  assert.ok(stepGate({ do: 'press', keys: 'alt f4' }, 'open paint'));
  assert.equal(stepGate({ do: 'press', keys: 'alt f4' }, 'close paint'), null);
  assert.equal(stepGate({ do: 'click', target: 'Add to cart' }, 'add it'), null);
  assert.ok(stepGate({ do: 'click', target: 'Close Settings' }, 'open the display page'), 'a Close button is not pressed unless asked');
  assert.equal(stepGate({ do: 'click', target: 'Close Settings' }, 'close settings'), null);
});

test('where Windows names nothing, "done" is checked against the screen; a "not yet" sends it back to work', async () => {
  const { deps } = pc({ a: { title: 'Game', rows: [] } }, 'a', {});
  const asked = []; let verdicts = 0; const steps = [{ do: 'done', say: 'Closed.' }, { do: 'click', target: 'the red button' }, { do: 'done', say: 'Closed.' }]; let si = 0;
  deps.look = async (p) => {
    asked.push(p);
    if (/fully achieved/.test(p)) return ++verdicts === 1 ? '{"met": false, "why": "the dialog is still open"}' : '{"met": true, "why": "ok"}';
    return JSON.stringify(steps[Math.min(si++, 2)]);
  };
  const r = await doOnScreen('close the dialog', { deps, ask: async () => '' });
  assert.equal(r.ok, true);
  assert.equal(verdicts, 2);
  assert.ok(r.steps.some((x) => /not finished/.test(x)));
});

test('where Windows names the controls, "done" is trusted without a slow screenshot check', async () => {
  const { deps } = pc({ a: { title: 'Calculator', rows: many(5) } }, 'a', {});
  let looks = 0; deps.look = async () => { looks++; return '{"met": false}'; };
  const r = await doOnScreen('add numbers', { deps, ask: scripted([{ do: 'done', say: 'It is 12.' }]) });
  assert.equal(r.ok, true); assert.equal(looks, 0);
});

test('"stuck" gets one look at the screen for a way forward before it gives up', async () => {
  const { deps } = pc({ a: { title: 'App', rows: many(4) } }, 'a', {});
  const prompts = [];
  deps.look = async (p) => { prompts.push(p); return 'Scroll down to find it.'; };
  const r = await doOnScreen('find it', { deps, ask: scripted([{ do: 'stuck', say: 'cannot' }]) });
  assert.equal(r.ok, false);
  assert.equal(prompts.length, 1);
});

test('no readable controls and no screenshot path: null, so the caller can use another way', async () => {
  const { deps } = pc({ a: { title: 'Game', rows: [] } }, 'a', {});
  assert.equal(await doOnScreen('play', { deps, ask: scripted([{ do: 'done' }]) }), null);
});

test('a robot check stops the job with a clear hand-over; it is never clicked', async () => {
  const { s, deps } = pc({ a: { title: 'Just a moment... - Google Chrome', rows: [...many(3), row('Verify you are human', 'ControlType.CheckBox')] } }, 'a', {});
  const r = await doOnScreen('open the site', { deps, ask: scripted([{ do: 'click', target: 'Verify you are human' }]) });
  assert.equal(r.ok, false);
  assert.deepEqual(s.log, []);
  assert.match(r.message, /robot check/);
  assert.equal(isRobotCheck('Settings', many(4)), false);
  assert.equal(isRobotCheck('Claude', [row('about captcha and robots', 'ControlType.Text')]), false, 'a window that only talks about captchas');
});

test('screenSignature changes when the screen changes', () => {
  assert.notEqual(screenSignature('A', many(3)), screenSignature('A', many(4)));
  assert.equal(screenSignature('A', many(3)), screenSignature('A', many(3)));
});

test('a click posted without the user\'s mouse that changes nothing is repeated once as a real click', async () => {
  const { s, deps } = pc({ a: { title: 'App', rows: many(4) }, b: { title: 'App', rows: many(6) } }, 'a', {});
  deps.screenAct = async ({ target, real }) => { s.log.push(`${real ? 'real' : 'post'}:${target}`); if (real) s.at = 'b'; return { ok: true, message: `Clicked "${target}".`, where: { by: real ? 'click' : 'post' } }; };
  const r = await doOnScreen('press ok', { deps, ask: scripted([{ do: 'click', target: 'OK' }, { do: 'done', say: 'Pressed.' }]) });
  assert.equal(r.ok, true);
  assert.deepEqual(s.log, ['post:OK', 'real:OK']);
});