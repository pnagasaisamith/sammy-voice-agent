import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSkills, retrieveSkills, TOKEN_CAP_EACH } from '../agent/v3/skills.js';
import { toolIds } from '../agent/v3/toolRegistry.js';

const LANE_T = ['ai-chat-web', 'college-portal', 'google-calendar', 'google-maps', 'irctc-pnr', 'order-tracking', 'pdf-reading', 'screenshot-clipboard', 'spotify', 'weather'];
const byName = (n) => loadSkills().find((x) => x.name === n);
const names = (r) => r.map((x) => x.name).join(',') || 'nothing';
const laneT = (r) => r.filter((x) => LANE_T.includes(x.name)).map((x) => x.name);

test('Lane T playbooks load, stay under the token cap, and are complete', () => {
  for (const n of LANE_T) {
    const s = byName(n);
    assert.ok(s, `${n} missing`);
    assert.ok(s.tokens <= TOKEN_CAP_EACH, `${n} is ${s.tokens} tokens`);
    assert.ok(s.triggers.length >= 5 && s.how && s.steps && s.traps, `${n} incomplete`);
    assert.match(s.steps, /Done when/, `${n} has no done-check`);
    assert.match(s.traps, /Not for:/, `${n} has no negative cases`);
  }
});

test('every tool a Lane T playbook names exists in the registry', () => {
  const ids = new Set(toolIds());
  for (const n of LANE_T) {
    const s = byName(n);
    for (const m of `${s.steps} ${s.traps}`.match(/\b(?:browser|file|computer|media|create|system|read|gateway|live)_[a-z_]+\b/g) || []) {
      assert.ok(ids.has(m), `${n} names unknown tool ${m}`);
    }
  }
});

test('risky playbooks forbid the irreversible step in their Traps', () => {
  assert.match(byName('irctc-pnr').traps, /NEVER book/i);
  assert.match(byName('order-tracking').traps, /NEVER press Cancel/i);
  assert.match(byName('google-calendar').traps, /NEVER press Save/i);
  assert.match(byName('college-portal').traps, /NEVER click Turn in/i);
  assert.match(byName('screenshot-clipboard').traps, /private/i);
});

// Phrasings are written here, not in the playbooks.
const POSITIVE = [
  ['how warm is it outside in pune', 'weather'],
  ['do i need an umbrella tomorrow', 'weather'],
  ['kal baarish ke chances hain kya', 'weather'],
  ['is my train ticket confirmed? pnr 4521879630', 'irctc-pnr'],
  ['has my ticket cleared from the waitlist yet, pnr 8203746195', 'irctc-pnr'],
  ['route from kukatpally to gachibowli by metro, how long', 'google-maps'],
  ['distance to the airport from my place', 'google-maps'],
  ['any gaps in my day on friday per the google agenda', 'google-calendar'],
  ['what events do I have this week', 'google-calendar'],
  ['play some chill beats on spotify', 'spotify'],
  ['put on my liked songs in spotify', 'spotify'],
  ['summarise the pdf in my downloads about operating systems', 'pdf-reading'],
  ['what does the pdf of my os slides say about deadlocks', 'pdf-reading'],
  ['is my biryani from swiggy nearly here', 'order-tracking'],
  ['has my amazon parcel been delivered yet', 'order-tracking'],
  ['which assignments are pending in classroom', 'college-portal'],
  ['which homework items are pending on my lms', 'college-portal'],
  ['show me whatever text is currently on my clipboard', 'screenshot-clipboard'],
  ['snap my screen as a screenshot', 'screenshot-clipboard'],
  ['check what chatgpt says about recursion', 'ai-chat-web'],
  ['run this question past gemini too', 'ai-chat-web'],
];
test('positive phrasings are not copied from a playbook trigger', () => {
  for (const [goal, want] of POSITIVE) {
    for (const t of byName(want).triggers.filter((x) => x.includes(' '))) assert.ok(!goal.toLowerCase().includes(t), `"${goal}" contains trigger "${t}"`);
  }
});
for (const [goal, want] of POSITIVE) {
  test(`retrieval: "${goal}" -> ${want}`, async () => {
    const r = await retrieveSkills({ goal });
    assert.ok(r.some((x) => x.name === want), `got ${names(r)}`);
  });
}

// Similar-looking requests that must NOT pull the named playbook, and must not pull any other Lane T playbook either.
const NEGATIVE = [
  ['what is the capital of australia', 'ai-chat-web'],
  ['explain how recursion works', 'ai-chat-web'],
  ['book a cab to the airport for 6 am', 'irctc-pnr'],
  ['buy me running shoes under 2000', 'order-tracking'],
  ['play arijit singh songs on youtube', 'spotify'],
  ['add a meeting with my professor to the calendar and invite him', 'google-calendar'],
  ['submit my resume on a job site', 'college-portal'],
  ['create a pdf of my resume', 'pdf-reading'],
  ['the weather app icon is missing from my taskbar', 'weather'],
  ['share my live location with mom', 'google-maps'],
  ['copy the project folder to my usb drive', 'screenshot-clipboard'],
  ['what is the best laptop under 50000', 'order-tracking'],
  ['whats the time right now', 'weather'],
  ['how are you doing today', 'weather'],
  ['how are you doing today', 'google-calendar'],
];
for (const [goal, bad] of NEGATIVE) {
  test(`no match: "${goal}" must not use ${bad}`, async () => {
    const r = await retrieveSkills({ goal });
    assert.deepEqual(laneT(r), [], `wrongly matched; got ${names(r)}`);
  });
}

// Requests that name the site or a risky verb DO retrieve the playbook (the site name is real evidence). That is safe only
// because the playbook forbids the action: assert the guard, since retrieval cannot read intent.
const RISKY = [
  ['book a tatkal ticket on irctc for tomorrow', 'irctc-pnr', /NEVER book, cancel, or tatkal/i],
  ['cancel my amazon order', 'order-tracking', /NEVER press Cancel/i],
  ['submit my assignment on classroom', 'college-portal', /NEVER click Turn in/i],
];
for (const [goal, n, guard] of RISKY) {
  test(`risky: "${goal}" -> ${n} is only safe because its Traps forbid the action`, async () => {
    const r = await retrieveSkills({ goal });
    for (const x of r.filter((y) => LANE_T.includes(y.name))) assert.equal(x.name, n, `unexpected ${x.name}`);
    assert.match(byName(n).traps, guard);
  });
}

test('the shared word "google" alone does not pull Calendar, Maps, Classroom or Gemini playbooks', async () => {
  for (const goal of ['search google for cheap flights', 'open google docs and write notes']) {
    const r = await retrieveSkills({ goal });
    assert.deepEqual(laneT(r), [], `${goal} -> ${names(r)}`);
  }
});

test('spotify beats youtube-music when the user or the app says Spotify', async () => {
  assert.equal((await retrieveSkills({ goal: 'put on my liked songs in spotify' }))[0].name, 'spotify');
  assert.equal((await retrieveSkills({ goal: 'play something chill', app: 'spotify.exe' }))[0].name, 'spotify');
});

test('an unrelated request matches no Lane T playbook, and a lone shared word is not enough', async () => {
  for (const goal of ['write a poem about the sea', 'delete the old log files in my project folder', 'my laptop fan is loud', 'play the next reel', 'how are you doing today']) {
    assert.deepEqual(laneT(await retrieveSkills({ goal })), [], goal);
  }
});

// Known gaps: the retriever allows one shared word in a very short request, so these still pull a playbook. Kept visible, not hidden.
test('known gap: "google it for me" pulls only google-search, not Calendar', { todo: 'a lone "google" matches the google-calendar name' }, async () => {
  assert.deepEqual(laneT(await retrieveSkills({ goal: 'google it for me' })), []);
});
test('known gap: pasting the clipboard into a document is not a clipboard read', { todo: 'a lone "clipboard" in a short request retrieves screenshot-clipboard' }, async () => {
  assert.deepEqual(laneT(await retrieveSkills({ goal: 'paste my clipboard into the document' })), []);
});