// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/phoneAccount.js — YOUR login for the Sammy phone app (email + password), kept ON THIS LAPTOP only.
//
// Why local: there is no Sammy cloud account in the path. The phone talks straight to your laptop (through your permanent
// address), so the thing that decides "is this really me?" lives on the laptop too. You set the email and password once in
// Sammy's Settings on the laptop; after a successful login the phone gets its own long-lived device credential (remoteApp.js),
// so it stays signed in and you never type the password again on that phone.
//
// Protection of a login reachable from the internet:
//   • the password is stored only as an scrypt hash with a random salt; the plain text is never written anywhere;
//   • 10+ characters, not a trivial pattern, and not the email itself;
//   • 5 wrong attempts in 15 minutes lock logins for 15 minutes — counted GLOBALLY (a relay may hide who is calling), so a
//     determined stranger can delay a NEW login, but can never get in; an already-signed-in phone is unaffected;
//   • every attempt costs the same time whether or not the email exists (no account probing);
//   • a successful login clears the counter. Rotating or removing the account revokes nothing already paired — remove
//     phones individually in Settings, or turn phone access off.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';

const file = () => process.env.SAMMY_REMOTE_ACCOUNT || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Sammy', 'remote-account.json');
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/;

function read() { try { const j = JSON.parse(fs.readFileSync(file(), 'utf8')); return j && j.email && j.hash && j.salt ? j : null; } catch { return null; } }
const norm = (e) => String(e || '').trim().toLowerCase();

export const hasAccount = () => Boolean(read());
export const accountEmail = () => read()?.email || null;
/** "p•••••••@gmail.com" — enough for the login screen to hint which account, not enough to learn the address. */
export function maskedEmail() {
  const e = accountEmail(); if (!e) return null; const [u, d] = e.split('@');
  return `${u[0]}${'•'.repeat(Math.max(2, Math.min(8, u.length - 1)))}@${d}`;
}

/** Throws a plain-language Error when the password is too weak. */
export function checkPassword(pw, email = '') {
  const p = String(pw || '');
  if (p.length < 10) throw new Error('Use at least 10 characters.');
  if (p.length > 200) throw new Error('That password is too long.');
  if (/^(.)\1+$/.test(p)) throw new Error('Choose something less repetitive.');
  if (/^(?:0123456789|1234567890|abcdefghij|qwertyuiop|password|passw0rd|letmein|sammy)/i.test(p)) throw new Error('That password is too easy to guess.');
  if (email && p.toLowerCase().includes(norm(email).split('@')[0]) && norm(email).split('@')[0].length >= 4) throw new Error('Do not put your email name in the password.');
  if (new Set(p).size < 5) throw new Error('Mix in more different characters.');
}

export function setAccount(email, password) {
  const e = norm(email);
  if (!EMAIL.test(e)) throw new Error('Enter a valid email address.');
  checkPassword(password, e);
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64, SCRYPT);
  const f = file(); fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = f + '.tmp'; fs.writeFileSync(tmp, JSON.stringify({ email: e, salt: salt.toString('hex'), hash: hash.toString('hex'), createdAt: new Date().toISOString() }), { mode: 0o600 }); fs.renameSync(tmp, f);
  resetLock();
  return { ok: true, email: e };
}
export function clearAccount() { try { fs.rmSync(file(), { force: true }); } catch { /* none */ } resetLock(); }

// ── global attempt limiter ────────────────────────────────────────────────────
let fails = [], lockedUntil = 0;
function resetLock() { fails = []; lockedUntil = 0; }
export const loginLockSeconds = () => Math.max(0, Math.ceil((lockedUntil - Date.now()) / 1000));

const DUMMY_SALT = crypto.randomBytes(16);
/** → { ok:true } | { ok:false, locked:seconds } | { ok:false } . Never says which of email/password was wrong. */
export function verifyLogin(email, password) {
  const now = Date.now();
  if (lockedUntil > now) return { ok: false, locked: loginLockSeconds() };
  const acct = read(); const e = norm(email); const pw = String(password || '').slice(0, 200);
  const salt = acct ? Buffer.from(acct.salt, 'hex') : DUMMY_SALT;
  const got = crypto.scryptSync(pw, salt, 64, SCRYPT);                       // always done, so timing does not reveal whether an account exists
  const want = acct ? Buffer.from(acct.hash, 'hex') : Buffer.alloc(64);
  const same = crypto.timingSafeEqual(got, want) && Boolean(acct) && e === acct.email;
  if (same) { resetLock(); return { ok: true }; }
  fails = fails.filter((t) => now - t < 15 * 60_000); fails.push(now);
  if (fails.length >= 5) { lockedUntil = now + 15 * 60_000; fails = []; return { ok: false, locked: loginLockSeconds() }; }
  return { ok: false };
}
