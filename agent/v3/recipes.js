// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/recipes.js — SAMMY LEARNS HOW IT DID THINGS.
//
// The first time Sammy does something ("play a movie on Netflix", "open
// WhatsApp and message Rahul"), it has to work it out. When that mission
// SUCCEEDS, the exact steps that worked are saved as a recipe — which app, which
// site, which buttons, what it typed — together with the things it tried that
// did NOT work.
//
// The next time a similar goal comes in, the closest recipes are put in front
// of the planner: "you did this before, these steps worked, these failed".
// It reuses what worked instead of rediscovering it, and skips the dead ends.
//
// Stored per user, on this machine (memory/uiStore). Secrets are never stored:
// arguments are redacted by the mission before they reach here, and typed text
// longer than a short phrase is dropped. The user can see and delete every
// recipe in Settings.
// ─────────────────────────────────────────────────────────────────────────────

import { getUserStore, setUserStore } from '../../memory/uiStore.js';

const KEY = 'v3-recipes';
const MAX = 200;
const STOP = new Set(('a an the to of in on at for and or but is are was be it its this that these those my me i you your ' +
  'please can could would will just now then also with from by as into onto up down out some any all can\'t do does did ' +
  'open go get make let want need show tell see look find use using sammy hey hi ok okay').split(' '));

const words = (s) => [...new Set((String(s || '').toLowerCase().match(/[a-z0-9][a-z0-9.+#-]*/g) || [])
  .map((w) => w.replace(/(ing|ed|es|s)$/, '')).filter((w) => w.length > 1 && !STOP.has(w)))];

// Tools whose arguments describe HOW to get somewhere — the part worth keeping.
// Pure reporting and memory tools add nothing to a recipe.
const SKIP_TOOLS = new Set(['finish', 'memory_recall', 'memory_remember', 'computer_list_windows']);

function compactArgs(tool, args = {}) {
  const out = {};
  for (const [k, v] of Object.entries(args || {})) {
    if (v == null) continue;
    if (typeof v === 'string') {
      if (/content|text/.test(k) && v.length > 80) continue;          // document bodies, long typing: not a step
      if (/^\[redacted/i.test(v)) continue;
      out[k] = v.slice(0, 160);
    } else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
  }
  return out;
}

/** What the user actually said: the "[Sammy's shared memory …]" context block the UI appends to the goal is not part of the request. */
export function userGoalOf(goal) {
  return String(goal || '').split(/\n\s*\n?\s*\[Sammy(?:'|’)s shared memory/i)[0].trim();
}

// Recipes saved before the strip existed carry the block inside goal/words/key; clean them on read so recall matches on the request alone.
function cleanRecipe(r) {
  if (!r || !/\[Sammy(?:'|’)s shared memory/i.test(r.goal || '')) return r;
  const goal = userGoalOf(r.goal);
  return { ...r, goal, words: words(goal), key: words(goal).sort().join(' ') };
}

async function load(storageKey) {
  const v = await getUserStore(storageKey, KEY).catch(() => null);
  return Array.isArray(v) ? v.map(cleanRecipe) : [];
}

/** Save what worked (and what did not) after a successful mission. */
export async function learnFromMission(storageKey, mission) {
  if (!mission?.goal || !mission.report?.succeeded) return null;
  const steps = (mission.steps || []).filter((s) => !SKIP_TOOLS.has(s.tool));
  // The SHORTEST path that worked: a look-only step in the middle (reading the
  // page before searching it) was exploration, not part of the route. A read at
  // the END is kept — that is where the answer came from.
  const ok = steps.filter((s) => s.status === 'ok');
  const LOOK = /^(browser_read_page|browser_tabs|computer_read_window|computer_look_at_screen|file_info|file_list)$/;
  const lastAction = ok.reduce((i, s, idx) => (LOOK.test(s.tool) ? i : idx), -1);
  const worked = ok.filter((s, idx) => !LOOK.test(s.tool) || idx > lastAction)
    .map((s) => ({ tool: s.tool, args: compactArgs(s.tool, s.args) }));
  if (!worked.length) return null;
  const failed = steps.filter((s) => s.status === 'failed' || s.status === 'unverified')
    .map((s) => ({ tool: s.tool, args: compactArgs(s.tool, s.args), why: String(s.error || s.evidence || '').slice(0, 120) }))
    .slice(0, 5);
  const list = await load(storageKey);
  const saidGoal = userGoalOf(mission.goal);
  if (!saidGoal) return null;
  const key = words(saidGoal).sort().join(' ');
  const prev = list.find((r) => r.key === key);
  const recipe = {
    id: prev?.id || Math.random().toString(36).slice(2, 10),
    key, goal: saidGoal.slice(0, 300), words: words(saidGoal),
    steps: worked.slice(0, 16), avoid: failed,
    learnedAt: prev?.learnedAt || new Date().toISOString(), updatedAt: new Date().toISOString(),
    uses: (prev?.uses || 0) + (prev ? 1 : 0),
    // Faster than last time? Kept so the user can see Sammy getting quicker.
    ms: Number(mission.durationMs) || null, firstMs: prev?.firstMs || Number(mission.durationMs) || null,
  };
  const next = [recipe, ...list.filter((r) => r.key !== key)].slice(0, MAX);
  await setUserStore(storageKey, KEY, next);
  return recipe;
}

/** The closest past recipes for a new goal, best first. */
export async function recallRecipes(storageKey, goal, k = 2) {
  const want = words(userGoalOf(goal));
  if (!want.length) return [];
  const list = await load(storageKey);
  const scored = list.map((r) => {
    const have = new Set(r.words || words(r.goal));
    const shared = want.filter((w) => have.has(w)).length;
    const union = new Set([...want, ...have]).size || 1;
    return { r, score: shared / union, shared };
  }).filter((x) => x.shared >= Math.min(2, want.length) && x.score >= 0.3)
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, k).map((x) => ({ ...x.r, score: Number(x.score.toFixed(2)) }));
}

/** The planner-facing block. Empty when nothing relevant was learned. */
export function recipePrompt(recipes) {
  if (!recipes?.length) return '';
  const fmt = (s) => `${s.tool}(${Object.entries(s.args || {}).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(', ')})`;
  const blocks = recipes.map((r, i) => [
    `${i + 1}. Earlier you completed: "${r.goal}"`,
    `   Steps that worked, in order: ${r.steps.map(fmt).join(' → ')}`,
    r.avoid?.length ? `   Tried and did NOT work (skip these): ${r.avoid.map((a) => `${fmt(a)}${a.why ? ' — ' + a.why : ''}`).join('; ')}` : '',
  ].filter(Boolean).join('\n'));
  return `

WHAT YOU HAVE LEARNED (you did similar things before — this is your own memory)
${blocks.join('\n')}
- Reuse the steps that worked; go straight to them instead of rediscovering.
- Adapt them to THIS request (a different name, file, movie or time) — never
  repeat a past step that does not fit what the user asked now.
- Skip the approaches listed as not working.`;
}

export async function listRecipes(storageKey) {
  return (await load(storageKey)).map(({ id, goal, steps, avoid, learnedAt, updatedAt, uses, ms, firstMs }) =>
    ({ id, goal, steps: steps.length, stepTools: steps.map((s) => s.tool), avoided: avoid.length, learnedAt, updatedAt, uses, ms, firstMs }));
}

export async function forgetRecipe(storageKey, id) {
  const list = await load(storageKey);
  const next = id === '*' ? [] : list.filter((r) => r.id !== id);
  await setUserStore(storageKey, KEY, next);
  return { ok: true, removed: list.length - next.length };
}
