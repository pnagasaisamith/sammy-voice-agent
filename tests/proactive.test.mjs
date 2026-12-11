import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SAMMY_BRAIN_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-pro-'));
const LDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-pro-learned-'));
process.env.SAMMY_SKILLS_LEARNED_DIR = LDIR;
const P = await import('../brain/personal.js');
const X = await import('../brain/proactive.js');
const NOW = new Date('2026-12-03T10:00:00Z').getTime();
const DAYMS = 86400_000;
let n = 0;
const task = (goal, status, summary, daysAgo, tabUrl = '') => ({ id: 't' + ++n, goal, status, summary, tabUrl, startedAt: NOW - daysAgo * DAYMS, endedAt: NOW - daysAgo * DAYMS + 1000 });

beforeEach(() => { P.forgetEverything(); fs.rmSync(path.join(process.env.SAMMY_BRAIN_DIR, 'proactive-state.json'), { force: true }); for (const f of fs.readdirSync(LDIR)) fs.rmSync(path.join(LDIR, f)); n = 0; });

test('pickChip: one chip, only after a success, suggestions never auto-run', () => {
  const site = X.pickChip({ goal: 'build me a portfolio website for my photos', succeeded: true, summary: 'Built the site in C:\\Users\\me\\site\\index.html' });
  assert.equal(site.kind, 'deploy'); assert.match(site.label, /Deploy it\?/);
  const link = X.pickChip({ goal: 'find the cheapest rtx 4060 on amazon', succeeded: true, summary: 'Cheapest is ₹29,999 at https://www.amazon.in/dp/B0XYZ' });
  assert.equal(link.kind, 'open'); assert.equal(link.target, 'https://www.amazon.in/dp/B0XYZ');
  const like = X.pickChip({ goal: 'like this', succeeded: true, summary: 'Liked it', steps: [{ tool: 'media_like', status: 'ok' }] });
  assert.equal(like.kind, 'like-next');
  const more = X.pickChip({ goal: 'watch 5 reels', succeeded: true, summary: 'Watched 5', steps: [{ tool: 'media_watch_feed', status: 'ok' }] });
  assert.equal(more.kind, 'more-feed');
  // no chip for: failure, cancel, needs_you, nothing obvious, or when the user already asked to open it
  assert.equal(X.pickChip({ goal: 'build a website', status: 'failed', summary: 'could not' }), null);
  assert.equal(X.pickChip({ goal: 'build a website', status: 'cancelled', summary: '' }), null);
  assert.equal(X.pickChip({ goal: 'what is the capital of peru', succeeded: true, summary: 'Lima' }), null);
  assert.equal(X.pickChip({ goal: 'open the report', succeeded: true, summary: 'Opened C:\\docs\\report.pdf' }), null);
  // already live → open it, not deploy it
  assert.equal(X.pickChip({ goal: 'build a landing page and deploy to vercel', succeeded: true, summary: 'Live at https://x.vercel.app' }).kind, 'open');
  // a secret in the summary is not echoed into a prompt
  const redacted = X.pickChip({ goal: 'find it', succeeded: true, summary: 'see https://a.example.com/dp (password is hunter2)' });
  assert.ok(!/hunter2/.test(JSON.stringify(redacted)));
});

test('nextStepChip: dismissing a kind twice silences it; accepting resets', () => {
  const m = { goal: 'like this', succeeded: true, summary: 'Liked', steps: [{ tool: 'media_like', status: 'ok' }] };
  const c = X.nextStepChip(m); assert.equal(c.autoRun, false);
  assert.equal(X.chipFeedback('like-next', 'dismiss').silenced, false);
  assert.equal(X.chipFeedback('like-next', 'dismiss').silenced, true);
  assert.equal(X.nextStepChip(m), null);
  X.chipFeedback('like-next', 'accept');                                   // the user changed their mind
  assert.ok(X.nextStepChip(m));
  assert.equal(X.chipFeedback('x', 'nuke').ok, false);
});

test('classifyCause + tallyWeek: causes, week vs last week, cancelled/needs_you are not failures', () => {
  assert.equal(X.classifyCause({ summary: 'Error 429 rate limit hit' }), 'rate_limit');
  assert.equal(X.classifyCause({ summary: 'the site asked me to sign in' }), 'login_needed');
  assert.equal(X.classifyCause({ summary: 'ECONNREFUSED 127.0.0.1:9222' }), 'browser_unavailable');
  assert.equal(X.classifyCause({ summary: 'could not find the Share button' }), 'element_not_found');
  assert.equal(X.classifyCause({ summary: 'something odd' }), 'other');
  const tasks = [
    task('a', 'done', 'ok', 1), task('b', 'done', 'ok', 2), task('c', 'failed', 'could not find the Buy button', 3, 'https://www.flipkart.com/x'),
    task('d', 'cancelled', '', 2), task('e', 'needs_you', 'confirm?', 2),
    task('old1', 'done', 'ok', 9), task('old2', 'failed', 'timed out', 10), task('old3', 'failed', 'timed out', 11), task('ancient', 'failed', 'x', 30),
  ];
  const t = X.tallyWeek(tasks, { now: NOW });
  assert.deepEqual([t.thisWeek.done, t.thisWeek.failed, t.thisWeek.other], [2, 1, 2]);
  assert.deepEqual([t.lastWeek.done, t.lastWeek.failed], [1, 2]);
  assert.equal(t.thisWeek.rate, 67); assert.equal(t.lastWeek.rate, 33); assert.equal(t.trend, 'better');
  assert.deepEqual(t.failures.map((f) => [f.cause, f.site, f.count]), [['element_not_found', 'flipkart.com', 1]]);
  assert.equal(X.tallyWeek([], { now: NOW }).trend, 'not enough data');
});

test('draftForFailure: only a REPEAT of a known cause earns a draft; secrets are stripped', () => {
  const f = { cause: 'element_not_found', site: 'www.flipkart.com', count: 3, taskIds: ['1', '2', '3'], examples: ['buy it, password is hunter2', 'add to cart'] };
  const d = X.draftForFailure({ ...f, site: 'flipkart.com' });
  assert.equal(d.name, 'flipkart-element-not-found-fix'); assert.deepEqual(d.sites, ['flipkart.com']); assert.equal(d.status, 'draft');
  assert.match(d.body, /Traps:/); assert.ok(!/hunter2/.test(d.body)); assert.match(d.body, /3 times/);
  assert.equal(X.draftForFailure({ ...f, count: 2 }), null);
  assert.equal(X.draftForFailure({ ...f, cause: 'other' }), null);
});

test('weekly review end to end: drafts only, never used until kept, card, keep/delete, not re-offered, once a week', async () => {
  const sk = await import('../agent/v3/skills.js');
  const tasks = [1, 2, 3, 4].map((i) => task('buy item ' + i, 'failed', 'could not find the Add to cart button', i, 'https://www.flipkart.com/p/' + i)).concat([task('ok', 'done', 'fine', 1)]);
  assert.equal(X.reviewDue(NOW), true);
  const r = X.runWeeklyReview({ tasks, now: NOW, learnedDir: LDIR });
  assert.equal(r.ran, true); assert.deepEqual(r.draftsWritten, ['flipkart-element-not-found-fix']);
  assert.equal(r.card.count, 1); assert.match(r.card.title, /learned 1 thing/);
  assert.deepEqual(r.card.items[0].actions, ['keep', 'delete']);
  // written as a DRAFT: retrieval never uses it
  assert.equal(sk.loadSkills({ learnedDir: LDIR }).some((s) => s.name === 'flipkart-element-not-found-fix'), false);
  // second call inside the week does nothing new
  const again = X.runWeeklyReview({ tasks, now: NOW + DAYMS, learnedDir: LDIR }); assert.equal(again.ran, false); assert.deepEqual(again.draftsWritten, undefined);
  // keep it → now usable, and gone from the card
  const k = X.decideItem({ kind: 'playbook', id: 'flipkart-element-not-found-fix', action: 'keep', learnedDir: LDIR });
  assert.equal(k.ok, true);
  assert.equal(sk.loadSkills({ learnedDir: LDIR }).some((s) => s.name === 'flipkart-element-not-found-fix'), true);
  assert.equal(X.reviewCard({ now: NOW, learnedDir: LDIR }).card.count, 0);
  // a week later the same failures do not overwrite what was kept, nor re-offer it
  const later = X.runWeeklyReview({ tasks: tasks.map((t) => ({ ...t, startedAt: t.startedAt + 8 * DAYMS, endedAt: t.endedAt + 8 * DAYMS })), now: NOW + 8 * DAYMS, learnedDir: LDIR });
  assert.equal(later.ran, true); assert.equal(later.card.count, 0);
  assert.equal(X.decideItem({ kind: 'playbook', id: 'nope', action: 'delete', learnedDir: LDIR }).ok, false);
  assert.equal(X.decideItem({ kind: 'x', id: 'a', action: 'keep' }).ok, false);
});

test('weekly review: delete removes the draft and the card includes this week\'s lessons; stored state holds no goal text', () => {
  P.setPersonalSource('lessons', true);
  const tasks = [1, 2, 3].map((i) => task('open page ' + i, 'failed', 'request timed out', i, 'https://example.org/' + i));
  const r = X.runWeeklyReview({ tasks, now: NOW, learnedDir: LDIR });
  assert.equal(r.draftsWritten.length, 1);
  assert.equal(X.decideItem({ kind: 'playbook', id: r.draftsWritten[0], action: 'delete', learnedDir: LDIR }).ok, true);
  assert.equal(fs.readdirSync(LDIR).length, 0);
  const state = fs.readFileSync(path.join(process.env.SAMMY_BRAIN_DIR, 'proactive-state.json'), 'utf-8');
  assert.ok(!/open page/.test(state));
});
