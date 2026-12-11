// ── PROFILE LAYER — makes Sammy a PRODUCT, not a hardcoded single-user app ───
// Every function takes a storageKey ('installation:<id>' or 'account:<id>',
// see core/supabaseAdmin.js). Local ('installation:') behavior is byte-
// identical to before Tier 1 — same file, same path, SAMMY_PROFILE override
// still works for testing. Hosted ('account:') reads/writes the sammy_profiles
// table via the service-role client.
import fs from 'fs';
import path from 'path';
import { getSupabaseAdmin, isCloudKey, accountIdFrom } from './supabaseAdmin.js';
import { getUserSupabase, userScoped } from './supabaseUser.js';

// Resolve the Supabase client for a user-data op: caller JWT (RLS enforced) in
// hosted mode, else the platform admin client (local single-user install).
function _clientFor(accessToken) {
  if (accessToken) {
    const u = getUserSupabase(accessToken);
    if (u) return u;
  }
  return getSupabaseAdmin();
}
import { resolveMemoryDir } from './dataDir.js';
import { getInstallationId } from './installation.js';
import { atomicWriteJsonSync } from './atomicFile.js';

// SAMMY_PROFILE (narrower, file-only override) still takes precedence when
// set; otherwise the path is resolved through resolveMemoryDir(), which is
// where SAMMY_ENV=test / SAMMY_DATA_DIR isolation and the production-overlap
// guard actually live. Computed lazily (not at module load) so the guard
// fires the first time a profile is actually touched, not at import time.
// storageKey looks like "installation:<uuid>", "device:<uuid>", or
// "account:<uuid>" — ':' is invalid in a Windows filename, so it must be
// replaced. Same helper uiStore.js already uses for the identical need.
function sanitizeForFilename(storageKey) {
  return String(storageKey).replace(/[^a-zA-Z0-9_-]/g, '_');
}

// Real bug found live (2026-08-11): this used to return ONE FIXED path
// (profile.json) for EVERY non-cloud storageKey, on the assumption that the
// only two identities that ever reach here are "this exact local install" or
// a real cloud account — true until tonight's device-identity fix
// (storageKeyForCtx in server.js) introduced a THIRD, legitimate local-only
// class: `device:<id>`, one per OTHER device connecting to this same running
// install. The very first friend who connected got "having trouble reaching
// your profile" because assertStorageKey() (below) correctly refused to let
// an unrecognized key anywhere near the founder's real profile.json — the
// safety net worked, but there was no genuinely separate file for it to use
// instead. Fixed the same way memory/uiStore.js already solves this for
// every OTHER per-user local file: the ONE true primary install keeps using
// the original, byte-identical profile.json path (so the founder's own data
// is never moved or forked) — every other local storageKey gets its own,
// fully separate file, keyed by its own sanitized name.
function profilePathResolved(storageKey) {
  const isPrimary = storageKey === `installation:${getInstallationId()}`;
  if (isPrimary && process.env.SAMMY_PROFILE) return path.resolve(process.env.SAMMY_PROFILE);
  if (isPrimary) return path.join(resolveMemoryDir(), 'profile.json');
  return path.join(resolveMemoryDir(), 'device_profiles', `${sanitizeForFilename(storageKey)}.json`);
}

// Generic defaults for a brand-new user (before onboarding).
export const DEFAULT_PROFILE = {
  onboarded: false,
  name: 'friend',
  companion_name: 'Sammy',
  language: 'English',
  build_start: null,   // ISO date the build began
  ship_date: null,     // ISO target date
  about: '',           // one-line "who you are / what you're building"
  dream: '',           // the big WHY
  origin: { has_origin: false, event_date: null, born_date: null, story: '', what_left: '' },
  vision: { year: null, scene: '' },
};

function deepMerge(base, over) {
  const out = { ...base };
  for (const k of Object.keys(over || {})) {
    if (over[k] && typeof over[k] === 'object' && !Array.isArray(over[k])) {
      out[k] = deepMerge(base[k] || {}, over[k]);
    } else if (over[k] !== undefined && over[k] !== null) {
      out[k] = over[k];
    }
  }
  return out;
}

function freshDefault() {
  return { ...DEFAULT_PROFILE, origin: { ...DEFAULT_PROFILE.origin }, vision: { ...DEFAULT_PROFILE.vision } };
}

function assertStorageKey(storageKey) {
  if (!storageKey || typeof storageKey !== 'string') {
    throw new Error('core/profile: storageKey is required (got: ' + storageKey + ')');
  }
  // Was: refuse any non-cloud key that isn't this exact local install — the
  // real protection this existed for (never let one identity silently read
  // or write ANOTHER identity's real profile) now lives structurally in
  // profilePathResolved() above instead: every distinct storageKey gets its
  // own genuinely separate file (exactly how memory/uiStore.js already
  // handles this for every other per-user local file), so there is no
  // shared path left for a mismatched key to accidentally land on. Throwing
  // here for a legitimate new local identity (e.g. `device:<id>`, added
  // 2026-08-11) was the live bug this comment used to cause — see
  // profilePathResolved() above for the real fix.
}

export async function loadProfile(storageKey, opts = {}) {
  assertStorageKey(storageKey);
  if (isCloudKey(storageKey)) {
    const sb = _clientFor(opts.accessToken);
    if (!sb) throw new Error('core/profile: hosted storage requested but SUPABASE not configured');
    const { data, error } = await userScoped(sb, 'sammy_profiles', accountIdFrom(storageKey))
      .select('profile').maybeSingle();
    // A FAILED load must throw — returning defaults would make an existing
    // user's Sammy silently look brand-new (Rule Zero for the data layer).
    if (error) throw new Error('core/profile cloud load: ' + error.message);
    return deepMerge(DEFAULT_PROFILE, data?.profile || {});
  }
  try {
    const raw = JSON.parse(fs.readFileSync(profilePathResolved(storageKey), 'utf8'));
    return deepMerge(DEFAULT_PROFILE, raw);
  } catch {
    return freshDefault();
  }
}

// Rule Zero fix (2026-07-28 honesty sweep): this used to silently return
// `false` on ANY failure (missing Supabase config, a DB error, or a local
// write/rename error) instead of throwing — and every real caller (all three
// profile routes in server.js, plus the CLI's runOnboarding in index.js)
// already does `await saveProfile(...)` as a bare statement, never checking
// the boolean. That meant a genuinely failed save — onboarding's name/dream/
// ship-date/companion-name, the most founder-sensitive data in the whole
// app per this file's own header comment — still produced an honest-looking
// `{ok: true, profile: p, greeting: "..."}` response, telling the user their
// profile was saved when it never touched disk or the DB. Verified every
// caller already has correct handling for a THROWN error instead: server.js's
// three profile routes each wrap this in a try/catch that turns a thrown
// error into a proper `res.status(500)`, and index.js's `main().catch(...)`
// cleanly reports "Fatal: ..." and exits instead of silently declaring
// onboarding "Done". No caller-side change needed — this was the one place
// swallowing the signal. Matches loadProfile's cloud path just above, which
// already throws on the identical failure class.
export async function saveProfile(storageKey, profile, opts = {}) {
  assertStorageKey(storageKey);
  if (isCloudKey(storageKey)) {
    const sb = _clientFor(opts.accessToken);
    if (!sb) throw new Error('core/profile: hosted storage requested but SUPABASE not configured');
    const { error } = await sb.from('sammy_profiles').upsert({
      account_user_id: accountIdFrom(storageKey), profile, updated_at: new Date().toISOString(),
    }, { onConflict: 'account_user_id' });
    if (error) throw new Error('core/profile cloud save: ' + error.message);
    return true;
  }
  const target = profilePathResolved(storageKey);
  fs.mkdirSync(path.dirname(target), { recursive: true }); // device_profiles/ may not exist yet for a brand-new local identity
  atomicWriteJsonSync(target, profile);
  return true;
}

export async function profileExists(storageKey, opts = {}) {
  assertStorageKey(storageKey);
  if (isCloudKey(storageKey)) {
    const sb = _clientFor(opts.accessToken);
    if (!sb) return false;
    const { data, error } = await userScoped(sb, 'sammy_profiles', accountIdFrom(storageKey))
      .select('account_user_id').maybeSingle();
    if (error) throw new Error('core/profile cloud exists-check: ' + error.message);
    return !!data;
  }
  try { return fs.existsSync(profilePathResolved(storageKey)); } catch { return false; }
}

export async function needsOnboarding(storageKey) {
  assertStorageKey(storageKey);
  if (!(await profileExists(storageKey))) return true;
  try {
    const p = await loadProfile(storageKey);
    return p.onboarded !== true;
  } catch {
    return true;
  }
}

// Run the first-launch onboarding. `ask(question)` must return a Promise<string>
// (injected so it works with the app's readline). Writes ONLY the profile — it
// never touches facts/goals/people, so its blast radius is tiny and safe.
// Local (terminal CLI) use only — the web onboarding flow builds its own
// profile object and calls saveProfile directly (see server.js onboarding routes).
export async function runOnboarding(storageKey, ask) {
  assertStorageKey(storageKey);
  const p = freshDefault();

  const name = (await ask('What should I call you? ')).trim();
  if (name) p.name = name;

  const companion = (await ask(`Give me a name — what do you want to call me? [Sammy] `)).trim();
  p.companion_name = companion || 'Sammy';

  p.about = (await ask(`In one line — what are you building or working toward? `)).trim();

  p.dream = (await ask(`What's the big dream behind it? The WHY that keeps you going? `)).trim();

  const ship = (await ask(`Target date to finish/ship it? (e.g. 2026-12-31, or Enter to skip) `)).trim();
  if (ship) p.ship_date = ship;

  const vision = (await ask(`Paint your future in one sentence — where does this take you? (optional) `)).trim();
  if (vision) p.vision.scene = vision;

  const story = (await ask(`Anything that lit this fire — an origin story? (optional, Enter to skip) `)).trim();
  if (story) {
    p.origin.has_origin = true;
    p.origin.story = story;
    p.origin.born_date = new Date().toISOString().slice(0, 10);
  }

  p.build_start = p.build_start || new Date().toISOString().slice(0, 10);
  p.onboarded = true;
  await saveProfile(storageKey, p);
  return p;
}

export function profilePath() { return profilePathResolved(); }
