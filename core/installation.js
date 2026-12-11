// ── INSTALLATION IDENTITY ────────────────────────────────────────────────────
// Every local Sammy install gets ONE permanent installation_id, generated on
// first boot and never regenerated. It identifies THIS install — independent of
// login, independent of any account — so a person can start local-only and
// later link this exact Sammy to their account (Tier 2 claim flow) without the
// two ever being confused. Lives in memory/installation.json, which (like all
// personal memory data) never ships in dist builds.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { resolveMemoryDir } from './dataDir.js';
import { atomicWriteJsonSync } from './atomicFile.js';

let _cached = null;

export function getInstallationId() {
  if (_cached) return _cached;
  const INSTALL_PATH = path.join(resolveMemoryDir(), 'installation.json');
  try {
    const data = JSON.parse(fs.readFileSync(INSTALL_PATH, 'utf8'));
    if (data && typeof data.installation_id === 'string' && data.installation_id.length >= 8) {
      _cached = data.installation_id;
      return _cached;
    }
  } catch { /* first boot or unreadable — fall through to create */ }

  const id = crypto.randomUUID();
  const record = { installation_id: id, created_at: new Date().toISOString() };
  try {
    atomicWriteJsonSync(INSTALL_PATH, record);
  } catch {
    // Disk write failed — still return the id so this process works; next boot
    // will generate a fresh one. Never crash the app over identity bookkeeping.
  }
  _cached = id;
  return _cached;
}

// ── Primary device binding (2026-08-11) ──────────────────────────────────────
// Real bug fix: server.js's storageKeyForCtx() used to give every
// unauthenticated request the SAME identity, no matter which device/browser
// was actually asking — found live while trying to test a fresh onboarding
// experience on a friend's laptop over the same WiFi (would have shown them
// the founder's own existing memory instead of a blank slate; same root
// cause as the "server has no real per-visitor identity" security finding).
// The FIRST device ID ever seen is bound here, permanently, as the "primary"
// device — so the founder's own existing browser keeps mapping to the
// original LOCAL_STORAGE_KEY (its accumulated memory is never forked or
// lost by this change) — any OTHER device gets a genuinely fresh identity.
// Same atomic read/write-then-rename discipline as getInstallationId() above,
// sharing the same file (installation_id and primary_device_id are separate
// fields on the same record, never overwriting each other).
export function isPrimaryDevice(deviceId) {
  // SECURITY FIX (2026-08-13 adversarial audit): used to return true here —
  // "no device header sent" silently granted the founder's real primary
  // identity to any caller that simply omitted the header (curl, a script,
  // any client besides the app's own JS), which a live pentest used to
  // read the real onboarded profile and exfiltrate the whole memory/
  // directory via /api/backup/export with zero auth. A missing/unknown
  // device id must never be treated as authoritative for the most
  // privileged identity — fail closed, not open.
  if (!deviceId) return false;
  const INSTALL_PATH = path.join(resolveMemoryDir(), 'installation.json');
  let data = {};
  try { data = JSON.parse(fs.readFileSync(INSTALL_PATH, 'utf8')) || {}; } catch { /* first boot or unreadable — bind fresh below */ }
  if (data.primary_device_id) return data.primary_device_id === deviceId;
  // FIRST-BIND PERSISTENCE IS MANDATORY (2026-08-25, forensic finding C3):
  // the catch used to return true anyway — "fails open toward existing
  // behavior" — which meant a disk failure turned the most privileged
  // identity decision into an every-request grant that ALSO never stuck
  // (each request would re-bind, so any two callers in that window were
  // both "primary"). The binding is the security boundary; if it cannot be
  // persisted, it did not happen. One immediate retry (transient EPERM
  // class), then fail CLOSED: this request is not primary, and the error is
  // loud enough to be diagnosable.
  data.primary_device_id = deviceId;
  try {
    atomicWriteJsonSync(INSTALL_PATH, data);
  } catch (firstErr) {
    try {
      atomicWriteJsonSync(INSTALL_PATH, data);
    } catch (secondErr) {
      console.error('❌ installation: could not persist primary-device binding — denying primary status for this request.', firstErr?.code || firstErr, secondErr?.code || secondErr);
      return false;
    }
  }
  return true;
}
