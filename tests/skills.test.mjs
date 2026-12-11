import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseSkill, loadSkills, retrieveSkills, fit, skillsPrompt, skillsSteps, skillsEvent, estimateTokens, near,
  redactSecrets, shouldDraft, buildDraft, writeLearnedDraft, listDrafts, keepDraft, deleteDraft, TOKEN_CAP_TOTAL, TOKEN_CAP_EACH,
} from '../agent/v3/skills.js';

const tmpLearned = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-learned-'));
const names = (r) => r.map((x) => x.name);

test('frontmatter parsing: lists, sections, defaults', () => {
  const s = parseSkill('---\nname: demo\nsites: [a.com, "b.org"]\napps: []\ntriggers: [x y, z]\n---\nHow it works: one.\nSteps that work: two.\nTraps: three.\n', 'demo.md');
  assert.equal(s.name, 'demo');
  assert.deepEqual(s.sites, ['a.com', 'b.org']);
  assert.deepEqual(s.apps, []);
  assert.deepEqual(s.triggers, ['x y', 'z']);
  assert.equal(s.how, 'one.'); assert.equal(s.steps, 'two.'); assert.equal(s.traps, 'three.');
  assert.equal(s.status, 'kept');
  assert.equal(parseSkill('no frontmatter here'), null);
});

test('every seeded playbook parses, is within 400 tokens, and names a site or app or triggers', () => {
  const all = loadSkills();
  assert.ok(all.length >= 15, `expected ≥ 15 seeded playbooks, got ${all.length}`);
  for (const s of all) {
    assert.ok(s.tokens <= TOKEN_CAP_EACH, `${s.name} is ${s.tokens} tokens`);
    assert.ok(s.triggers.length >= 5, `${s.name} needs triggers`);
    assert.ok(s.steps && s.how && s.traps, `${s.name} needs all three sections`);
  }
});

test('typo tolerance: short words are exact, longer words allow edits', () => {
  assert.equal(near('instagram', 'insatgram'), true);
  assert.equal(near('jiohotstar', 'jiohostor'), true);
  assert.equal(near('cat', 'cut'), false);
  assert.equal(near('play', 'plat'), false);
  assert.equal(near('play', 'paly'), true);            // a swapped pair in a four-letter word is a typo
  assert.equal(near('plan', 'play'), false);           // a different four-letter word is not
});

// ── Held-out requests (docs/lanes/LANE_C.md, Phase 10). None of these strings are in agent/v3/skills.js. ────────────────
const CASES = [
  // [request, url, app, expected top playbook(s) — any of]
  ['paly veera veera', '', '', ['youtube', 'youtube-music']],
  ['playy shidath in jio hostor', '', '', ['jiohotstar']],
  ['scrol when reel completd', 'https://www.instagram.com/reels/DgFc/', '', ['instagram-reels']],
  ['bro try to find geeths_29 in insatgram account here', '', '', ['instagram-reels']],
  ['Hey bro, open JioHotster and log into my account and play Big Boss Season 10 Telugu', '', '', ['jiohotstar']],
  ['now push it to vercel with name as samith', '', '', ['vercel-deploy']],
  ['open notepad, write hello, save it on my desktop as hello.txt', '', '', ['notepad-word']],
  ['find my resume pdf', '', '', ['file-explorer']],
  ['compare iphone 17 and pixel 11', '', '', ['research-report', 'amazon-flipkart-search']],
  ['captions off', 'https://www.youtube.com/watch?v=abc', '', ['youtube']],
  ['heart this one', 'https://www.instagram.com/reel/xyz/', '', ['instagram-reels']],
  ['ping rahul that i am late', 'https://web.whatsapp.com/', '', ['whatsapp-web']],
  ['any unread mails from my professor?', '', '', ['gmail']],
  ['cheapest boat earphones on flipkart', '', '', ['amazon-flipkart-search']],
  ['turn on night light', '', '', ['windows-settings']],
  ['sum column B in my marks sheet', '', 'EXCEL.EXE', ['excel']],
  ['kesariya song laga do', '', '', ['youtube', 'youtube-music']],
  ['deploy this site, it asks me to sign in with github', '', '', ['vercel-deploy']],
];
for (const [req, url, app, want] of CASES) {
  test(`retrieval by meaning: "${req}"`, async () => {
    const r = await retrieveSkills({ goal: req, url, app });
    assert.ok(r.length >= 1, `nothing retrieved for "${req}"`);
    assert.ok(want.includes(r[0].name), `"${req}" → ${names(r).join(', ')} (wanted ${want.join(' or ')})`);
  });
}

test('precision: a plain question retrieves nothing', async () => {
  assert.deepEqual(await retrieveSkills({ goal: 'what is 17 times 23' }), []);
  assert.deepEqual(await retrieveSkills({ goal: '' }), []);
});

test('precision: a news request never drags in a site-specific playbook it did not name', async () => {
  const r = await retrieveSkills({ goal: 'open bbc news and open the second article' });
  for (const x of r) assert.ok(['google-search'].includes(x.name), `unexpected ${x.name}`);
});

test('the current page wins over a vague request', async () => {
  const r = await retrieveSkills({ goal: 'do that again', url: 'https://www.instagram.com/reels/abc/' });
  assert.equal(r[0].name, 'instagram-reels');
});

test('total size is capped and per-playbook size is capped', async () => {
  const r = await retrieveSkills({ goal: 'play the song and like it and send a message about it', url: 'https://www.youtube.com/watch?v=1' });
  assert.ok(r.length <= 2);
  assert.ok(r.reduce((n, s) => n + s.tokens, 0) <= TOKEN_CAP_TOTAL);
  const tight = await retrieveSkills({ goal: 'like the reel', url: 'https://instagram.com/reels/a', limitTokens: 50 });
  assert.ok(tight.length <= 1);
});

test('fit(): long playbooks are shortened, keeping steps and traps before the explanation', () => {
  const big = { name: 'x', how: 'h '.repeat(400), steps: 'do the thing', traps: 'beware', };
  const f = fit(big, 100);
  assert.ok(f.tokens <= 100);
  assert.match(f.body, /Steps that work: do the thing/);
  assert.match(f.body, /Traps: beware/);
});

test('an embedder, when given, can only add to the score', async () => {
  const embedder = async (t) => [/reel|insta/i.test(t) ? 1 : 0, /mail/i.test(t) ? 1 : 0];
  const r = await retrieveSkills({ goal: 'reel', embedder });
  assert.equal(r[0].name, 'instagram-reels');
});

test('prompt blocks and event payload', async () => {
  const r = await retrieveSkills({ goal: 'next reel', url: 'https://instagram.com/reels/a' });
  assert.match(skillsPrompt(r), /instagram-reels/);
  assert.equal(skillsPrompt([]), '');
  assert.match(skillsSteps(r), /feed_step/);
  assert.deepEqual(skillsEvent(r).skills, names(r));
});

test('no site, app or example phrase is hard-coded in skills.js (golden rule)', () => {
  const src = fs.readFileSync(new URL('../agent/v3/skills.js', import.meta.url), 'utf8').toLowerCase();
  for (const banned of ['instagram', 'youtube', 'hotstar', 'whatsapp', 'gmail', 'vercel', 'flipkart', 'like the reel', 'heart']) {
    assert.equal(src.includes(banned), false, `skills.js must not mention "${banned}"`);
  }
});

// ── Learned drafts ───────────────────────────────────────────────────────────
test('secrets are redacted from everything written to a draft', () => {
  const t = redactSecrets('login with password hunter2 and key sk-abcdef1234567890abcd, mail a.b@c.com, card 4111 1111 1111 1111, otp 123456');
  for (const leak of ['hunter2', 'sk-abcdef', 'a.b@c.com', '4111', '123456']) assert.equal(t.includes(leak), false, `leaked ${leak}`);
});

test('shouldDraft: new site after success, recovery after failure, never on failure', () => {
  const seeded = loadSkills();
  const ok = [{ tool: 'browser_open', status: 'ok' }];
  assert.equal(shouldDraft({ succeeded: true, steps: ok, url: 'https://brandnewsite.example/', existing: seeded }), 'new-site');
  assert.equal(shouldDraft({ succeeded: true, steps: ok, url: 'https://www.instagram.com/', existing: seeded }), null);
  assert.equal(shouldDraft({ succeeded: true, steps: [{ tool: 'a', status: 'failed' }, { tool: 'b', status: 'ok' }], url: 'https://www.instagram.com/', existing: seeded }), 'recovered');
  assert.equal(shouldDraft({ succeeded: false, steps: ok, url: 'https://brandnewsite.example/', existing: seeded }), null);
});

test('drafts are written as drafts, ignored by retrieval until kept, then used; delete removes', async () => {
  const learnedDir = tmpLearned();
  const draft = buildDraft({
    goal: 'order a pizza on tastytown with my password hunter2', url: 'https://www.tastytown.example/menu',
    steps: [{ tool: 'browser_open', args: { url: 'https://tastytown.example' }, status: 'ok' }, { tool: 'browser_type', args: { text: 'hunter2', selector: '#q' }, status: 'ok' },
      { tool: 'browser_click', args: { target: 'Order' }, status: 'failed', error: 'api key sk-abcdef1234567890abcd rejected' }],
  });
  assert.equal(draft.status, 'draft');
  assert.deepEqual(draft.sites, ['tastytown.example']);
  const w = writeLearnedDraft(draft, { learnedDir });
  assert.equal(w.ok, true);
  const file = fs.readFileSync(w.file, 'utf8');
  for (const leak of ['hunter2', 'sk-abcdef']) assert.equal(file.includes(leak), false, `draft leaked ${leak}`);
  assert.equal(listDrafts({ learnedDir }).length, 1);

  const before = await retrieveSkills({ goal: 'order pizza on tastytown', url: 'https://tastytown.example/', learnedDir });
  assert.equal(names(before).some((n) => n.includes('tastytown')), false, 'a draft must not be used');

  assert.equal(keepDraft(draft.name, { learnedDir }).ok, true);
  const after = await retrieveSkills({ goal: 'order pizza on tastytown', url: 'https://tastytown.example/', learnedDir });
  assert.ok(names(after).some((n) => n.includes('tastytown')), 'a kept playbook is used');
  assert.equal(after.find((x) => x.name.includes('tastytown')).learned, true);

  assert.equal(writeLearnedDraft(draft, { learnedDir }).ok, false, 'a kept playbook is never overwritten by a new draft');
  assert.equal(deleteDraft(draft.name, { learnedDir }).ok, true);
  assert.equal(listDrafts({ learnedDir }).length, 0);
  assert.equal(deleteDraft('nope', { learnedDir }).ok, false);
});

test('a site with every playbook removed gets a learned draft after a success (generalisation)', () => {
  const none = []; // no playbooks at all
  for (const host of ['https://a-portal.example/', 'https://recipes.example.org/', 'https://www.collegefest.example/x']) {
    assert.equal(shouldDraft({ succeeded: true, steps: [{ tool: 't', status: 'ok' }], url: host, existing: none }), 'new-site');
  }
  assert.ok(estimateTokens('abc') >= 1);
});

test('one shared word lost in a longer personal request never pulls in a playbook', async () => {
  for (const g of ['what have i been doing on my laptop today', 'how long was i on my phone yesterday', 'is my laptop fan too loud', 'remind me in 2 minutes to drink water']) {
    const r = await retrieveSkills({ goal: g });
    assert.ok(!r.some((x) => x.name === 'amazon-flipkart-search'), `${g} -> ${r.map((x) => x.name)}`);
  }
});
