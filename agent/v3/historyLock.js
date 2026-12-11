// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/historyLock.js — CHAT HISTORY, ENCRYPTED AT REST, BEHIND A PASSPHRASE.
//
// ── WHAT "LOCKED" ACTUALLY MEANS HERE ────────────────────────────────────────
//
// This is not a UI gate over a plaintext file — that would be a lock on the
// door with the key left in a window. When locked:
//
//   1. The plaintext mission log (memory/v3_missions.json) is DELETED, not
//      merely hidden.
//   2. Everything moves into memory/v3_history.locked.json as AES-256-GCM
//      ciphertext, keyed by scrypt(passphrase, random 16-byte salt).
//   3. The derived key lives ONLY in this process's memory, only after a
//      correct passphrase was supplied, and is gone the moment the server
//      restarts or the user re-locks. There is no server-side copy of the
//      passphrase anywhere, ever.
//
// ── THE HONEST LIMITATION ────────────────────────────────────────────────────
//
// Directive §0 requires distinguishing what is real from what merely sounds
// secure. The threat model this defends against is someone with UI or casual
// filesystem access to this machine while Sammy is not already unlocked. It
// does NOT defend against someone with a live memory dump of this Node
// process while it IS unlocked (the key is in RAM to do its job), and it does
// NOT verify a Windows/macOS login password or a Google/GitHub account
// password — no browser or Node API can check either without that provider's
// or OS's own cooperation, and claiming to would be exactly the kind of
// fabricated security property this build must never ship. What is real: a
// Sammy-specific passphrase the user sets, verified by attempting AES-GCM
// decryption — wrong passphrase, wrong key, authentication tag fails, decrypt
// throws. That failure IS the verification; there is no separate check to lie
// about.
// ─────────────────────────────────────────────────────────────────────────────

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { resolveMemoryDir } from '../../core/dataDir.js';
import { localStorageKey } from './identity.js';

const LEGACY_LOCK_FILE = 'v3_history.locked.json';
const MAX_STORED = 100;

// PER-USER ISOLATION (2026-08-27, cross-tenant leak fix): the lock file, the
// derived key and the decrypted cache used to be single process-wide globals
// — fine for one local user, a real leak (and a real cross-account lockout:
// one user's passphrase locking every OTHER account out of their own history)
// the moment this process serves more than one account. Every function below
// now takes the storageKey it applies to; _key/_cache are per-key maps instead
// of singletons. The ciphertext format and passphrase model are unchanged —
// only WHICH FILE and WHICH IN-MEMORY SLOT a call touches is now scoped.
const _keys = new Map();    // storageKey -> Buffer (derived key), only while unlocked this run
const _caches = new Map();  // storageKey -> decrypted missions array, only while unlocked

// storageKey is always "installation:<id>" or "account:<uuid>" (identity.js).
function safeKeyName(storageKey) {
  return String(storageKey || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
}
function lockPath(storageKey) {
  return path.join(resolveMemoryDir(), `v3_history.locked.${safeKeyName(storageKey)}.json`);
}
// MUST match core/missionStore.js's storePath() naming exactly — this is the
// same plaintext file that module reads/writes; historyLock only deletes or
// (re)creates it, it is not a second, independent copy of the format.
function plainPath(storageKey) {
  return path.join(resolveMemoryDir(), `v3_missions.${safeKeyName(storageKey)}.json`);
}

// One-time: the pre-existing shared locked file (real, encrypted, already-set
// passphrase — this is the user's actual history) is renamed, never rewritten,
// into the local install's own scoped slot the first time it's asked about.
// Ciphertext and passphrase are untouched by a filename change.
function migrateLegacy(storageKey) {
  try {
    const legacy = path.join(resolveMemoryDir(), LEGACY_LOCK_FILE);
    const mine = lockPath(storageKey);
    if (fs.existsSync(legacy) && !fs.existsSync(mine)) fs.renameSync(legacy, mine);
  } catch { /* best effort — never block a status check over a migration */ }
}

export function isEnabled(storageKey = localStorageKey()) {
  migrateLegacy(storageKey);
  try { return fs.existsSync(lockPath(storageKey)); } catch { return false; }
}

/** Is the passphrase already supplied THIS PROCESS run? */
export function isUnlocked(storageKey = localStorageKey()) {
  return isEnabled(storageKey) ? _keys.has(storageKey) : true; // "unlocked" is meaningless when not locked
}

function readLockFile(storageKey) {
  const raw = JSON.parse(fs.readFileSync(lockPath(storageKey), 'utf8'));
  return {
    salt: Buffer.from(raw.salt, 'hex'),
    iv: Buffer.from(raw.iv, 'hex'),
    tag: Buffer.from(raw.tag, 'hex'),
    data: Buffer.from(raw.data, 'hex'),
    updatedAt: raw.updatedAt,
  };
}

function writeLockFile(storageKey, salt, iv, tag, data) {
  const dir = resolveMemoryDir();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(lockPath(storageKey), JSON.stringify({
    salt: salt.toString('hex'), iv: iv.toString('hex'), tag: tag.toString('hex'),
    data: data.toString('hex'), updatedAt: new Date().toISOString(),
  }, null, 2), 'utf8');
}

function encryptWith(key, plainObj) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(plainObj), 'utf8'), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), data };
}

function decryptWith(key, iv, tag, data) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  // A wrong key fails HERE — the GCM tag check throws. That throw IS the
  // passphrase verification; there is no separate "check the password" step
  // to get wrong or to fake.
  const out = Buffer.concat([decipher.update(data), decipher.final()]);
  return JSON.parse(out.toString('utf8'));
}

/** Turn ON encryption: snapshot whatever is currently in plaintext, encrypt it, delete the plaintext. */
export function enableLock(passphrase, currentMissions, storageKey = localStorageKey()) {
  if (isEnabled(storageKey)) throw new Error('history lock is already on — unlock or disable it first');
  if (!passphrase || passphrase.length < 4) throw new Error('choose a longer passphrase');

  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const { iv, tag, data } = encryptWith(key, currentMissions || []);
  writeLockFile(storageKey, salt, iv, tag, data);

  // The plaintext copy must actually go, or "encrypted" would be a lie.
  try { fs.unlinkSync(plainPath(storageKey)); } catch { /* nothing plaintext existed yet */ }

  _keys.set(storageKey, key);
  _caches.set(storageKey, currentMissions || []);
  return { ok: true, enabledAt: new Date().toISOString() };
}

/** Supply the passphrase this session. Throws on a wrong one — that IS the check. */
export function unlock(passphrase, storageKey = localStorageKey()) {
  if (!isEnabled(storageKey)) return { ok: true, alreadyUnlocked: true, missions: _caches.get(storageKey) || [] };
  const { salt, iv, tag, data } = readLockFile(storageKey);
  const key = crypto.scryptSync(passphrase, salt, 32);
  let missions;
  try { missions = decryptWith(key, iv, tag, data); }
  catch { throw new Error('wrong passphrase'); }
  _keys.set(storageKey, key);
  _caches.set(storageKey, Array.isArray(missions) ? missions : []);
  return { ok: true, missions: _caches.get(storageKey) };
}

/** Forget the key for THIS process, without touching the file. */
export function lockAgain(storageKey = localStorageKey()) {
  _keys.delete(storageKey);
  _caches.delete(storageKey);
  return { ok: true };
}

/** Turn OFF encryption entirely: decrypt, write plaintext back, remove the locked file. */
export function disableLock(passphrase, storageKey = localStorageKey()) {
  const { missions } = unlock(passphrase, storageKey); // throws on wrong passphrase
  const dir = resolveMemoryDir();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(plainPath(storageKey), JSON.stringify(missions, null, 2), 'utf8');
  fs.unlinkSync(lockPath(storageKey));
  _keys.delete(storageKey); _caches.delete(storageKey);
  return { ok: true, restored: missions.length };
}

/** Current missions — only when unlocked. Callers must check isUnlocked() first. */
export function readAll(storageKey = localStorageKey()) {
  if (!isEnabled(storageKey)) return null; // not locked: caller should use the plaintext store
  if (!_keys.has(storageKey)) throw new Error('locked — call unlock(passphrase) first');
  return _caches.get(storageKey) || [];
}

/** Append one finished mission and re-encrypt. Requires this run to be unlocked. */
export function appendMission(summary, storageKey = localStorageKey()) {
  if (!isEnabled(storageKey)) return false; // not locked: caller should use the plaintext store
  const key = _keys.get(storageKey);
  if (!key) {
    // The mission still ran and its RESULT was already shown to the user this
    // turn — only its permanent RECORD is affected. Losing that silently would
    // be a worse dishonesty than refusing to write it, so this throws rather
    // than pretending to have saved it.
    throw new Error('history is locked in this server session — cannot append until unlocked');
  }
  const list = (_caches.get(storageKey) || []).filter((m) => m.id !== summary.id);
  list.push(summary);
  const capped = list.length > MAX_STORED ? list.slice(-MAX_STORED) : list;
  _caches.set(storageKey, capped);
  const { iv, tag, data } = encryptWith(key, capped);
  writeLockFile(storageKey, cachedSalt(storageKey), iv, tag, data);
  return true;
}

// The salt never changes after enableLock — re-read it from disk each write
// rather than holding a second copy of session state that could drift.
function cachedSalt(storageKey) { return readLockFile(storageKey).salt; }
