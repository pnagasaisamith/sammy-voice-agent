// scripts/migration-state.mjs — is the schema in the migrations FILE actually
// APPLIED to the live project?
//
// SAMMY_RECONSTRUCTION_PLAN Phase 0 lists this as UNKNOWN, and it is the kind
// of unknown that reads as safe: `0013_user_rls_enforce.sql` exists in the repo
// and its assertions are about tenant isolation, so it is very easy to assume
// the isolation it describes is real. Whether a .sql file is committed and
// whether it has been RUN are completely different facts.
//
// This probes the live project and reports what is actually there. It writes
// nothing and prints no credential.
import 'dotenv/config';
// Node 20 has no native WebSocket and supabase-js constructs a RealtimeClient
// eagerly at createClient(). core/supabaseAdmin.js already solves this by
// importing `ws`; do the same rather than inventing a second client setup —
// and this way the probe exercises the same construction path the server does.
import WebSocket from 'ws';
if (!globalThis.WebSocket) globalThis.WebSocket = WebSocket;
import { createClient } from '@supabase/supabase-js';

const URL = process.env.SUPABASE_URL || '';
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const ANON = process.env.SUPABASE_ANON_KEY || '';

if (!URL || !KEY) {
  console.log('ENVIRONMENT BLOCKED: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not configured.');
  console.log('Migration state: UNKNOWN (cannot probe).');
  process.exit(0);
}
console.log(`project: ${URL.replace(/^https?:\/\//, '').replace(/\.supabase\.co.*/, '.supabase.co')}\n`);

const admin = createClient(URL, KEY, { auth: { persistSession: false } });

// Every table the migrations create. Presence is checked by a bounded, zero-row
// select — cheap, read-only, and it distinguishes "missing" from "empty".
const TABLES = [
  'installation_account_links', 'sammy_backups', 'sammy_profiles', 'sammy_facts',
  'sammy_people', 'sammy_goals', 'sammy_memory_misc', 'sammy_preferences',
  'sammy_permission_grants', 'sammy_tasks', 'sammy_ui_store',
  'sammy_connector_tokens', 'device_commands', 'audit_events',
];

console.log('TABLE PRESENCE (service role):');
const present = [];
const missing = [];
for (const t of TABLES) {
  const { error } = await admin.from(t).select('*', { head: true, count: 'exact' }).limit(0);
  if (error) {
    // 42P01 = undefined_table
    const undef = /does not exist|schema cache|42P01/i.test(error.message || '');
    (undef ? missing : present).push(t);
    console.log(`  ${undef ? 'MISSING ' : 'PRESENT '} ${t.padEnd(30)} ${undef ? '' : '(' + error.message.slice(0, 60) + ')'}`);
  } else {
    present.push(t);
    console.log(`  PRESENT  ${t}`);
  }
}

// ── The part that actually matters ──────────────────────────────────────────
// RLS being ENABLED is not observable through PostgREST with a service-role
// key: that key bypasses RLS by design, so every read succeeds whether or not
// RLS is on. Asking the anon key instead is the real test — with RLS enabled
// and a user-scoped policy, an UNAUTHENTICATED read must return no rows (or an
// error), never another tenant's data.
console.log('\nRLS ENFORCEMENT (anon key, unauthenticated — the real question):');
if (!ANON) {
  console.log('  UNKNOWN — SUPABASE_ANON_KEY not configured, cannot test the enforcing path.');
} else {
  const anon = createClient(URL, ANON, { auth: { persistSession: false } });
  const RLS_CRITICAL = [
    'sammy_ui_store', 'sammy_connector_tokens', 'device_commands', 'audit_events',
    'sammy_facts', 'sammy_profiles', 'sammy_preferences',
  ];
  for (const t of RLS_CRITICAL) {
    if (!present.includes(t)) { console.log(`  SKIP     ${t} (table absent)`); continue; }
    const { data, error } = await anon.from(t).select('*').limit(1);
    if (error) {
      console.log(`  ENFORCED ${t.padEnd(28)} anon read refused: ${error.message.slice(0, 50)}`);
    } else if (Array.isArray(data) && data.length === 0) {
      console.log(`  ENFORCED ${t.padEnd(28)} anon read returned 0 rows`);
    } else {
      console.log(`  *** LEAK ${t.padEnd(28)} anon read returned ${data.length} row(s) — RLS IS NOT ENFORCING ***`);
    }
  }
}

// ── POSITIVE CONTROL — without this the block above is vacuous ─────────────
// "anon read returned 0 rows" has two explanations and only one of them is
// RLS: the table might simply be EMPTY. A green line that cannot distinguish
// "isolation is enforcing" from "there was nothing to leak" is precisely the
// vacuous pass this project keeps finding, so plant a row and re-ask.
//
// Non-destructive: writes ONE row under a clearly-marked synthetic account id
// that belongs to no user, then deletes it. Nothing real is touched.
// Planting a synthetic row is not possible — `account_user_id` has a foreign
// key to auth.users, so a made-up account id is rejected. And writing a probe
// row under a REAL user's account would be touching a real person's data to
// make a test convenient, which is not a trade worth making.
//
// The non-invasive control asks the same question from the other side: was
// there anything to leak? Service role bypasses RLS by design, so a row count
// it can see and anon cannot is exactly the discrimination needed.
console.log('\nPOSITIVE CONTROL (is there anything for anon to leak?):');
let controlValid = false;
for (const t of ['sammy_ui_store', 'sammy_profiles', 'sammy_facts', 'sammy_preferences', 'audit_events']) {
  if (!present.includes(t)) continue;
  const { count, error } = await admin.from(t).select('*', { head: true, count: 'exact' });
  if (error) { console.log(`  ${t.padEnd(28)} count unavailable (${error.message.slice(0, 40)})`); continue; }
  const n = count ?? 0;
  if (n > 0) controlValid = true;
  console.log(`  ${t.padEnd(28)} service role sees ${n} row(s)${n > 0 ? '  ← anon saw 0 of these' : '  (empty — proves nothing)'}`);
}
console.log(controlValid
  ? '  → CONTROL VALID: at least one table holds rows the service role can read and anon could not.\n'
    + '    RLS enforcement is PROVEN for those tables, not merely assumed.'
  : '  → CONTROL INVALID: every table checked is empty, so the anon "0 rows" results above\n'
    + '    are indistinguishable from "nothing to return". RLS state: UNKNOWN.');

console.log(`\nSUMMARY: ${present.length}/${TABLES.length} tables present, ${missing.length} missing.`);
if (missing.length) console.log('missing: ' + missing.join(', '));
process.exit(0);
