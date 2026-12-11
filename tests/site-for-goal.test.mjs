// tests/site-for-goal.test.mjs — which site a request is about (drives playbooks + taught rules).
// Found live (Audit 2): after one Instagram request, "what is my favourite colour" and "remind me in 2 minutes" were handed the
// Instagram playbook, because the first URL anywhere in the conversation context was used. An old URL must never pin a new request.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SAMMY_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-site-'));
const { siteForGoal } = await import('../agent/v3/mission.js');

const ctx = [
  'Recent requests, oldest first:',
  '- (2 min ago) "open https://www.instagram.com/reels/" → did NOT work',
  'The browser is showing: "Some page" — https://news.example.org/today',
].join('\n');

test('a URL in the request wins', () => {
  assert.equal(siteForGoal('summarise https://a.example.com/x please', ctx), 'https://a.example.com/x');
});
test('a request that points at the page uses the page on screen, never an older URL from earlier turns', () => {
  assert.equal(siteForGoal('like this', ctx), 'https://news.example.org/today');
  assert.equal(siteForGoal('what is on this page', ctx), 'https://news.example.org/today');
});
test('a request about something else gets no site at all', () => {
  for (const g of ['what is my favourite colour', 'remind me in 2 minutes to drink water', 'compare two phones'])
    assert.equal(siteForGoal(g, ctx), '', g);
});
test('no page open → no site', () => {
  assert.equal(siteForGoal('like this', 'No browser page is open right now.'), '');
});
