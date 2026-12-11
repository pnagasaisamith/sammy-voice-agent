// ── Server-side encryption for third-party connector OAuth tokens ───────────
// Deliberately NOT the same model as sammy_backups' client-side E2E AES-GCM —
// that's a considered tradeoff, not an oversight (see docs/sammy-build/
// 16-CONNECTOR-SDK-ARCHITECTURE.md §3): the server must decrypt a connector's
// access token at call-time to actually reach Gmail/Slack/etc. on the user's
// behalf, so true zero-knowledge storage is architecturally impossible here.
// Encrypt-at-rest with a server-held key is the standard, correct pattern for
// this shape — the same trust boundary Sammy already relies on for its own
// .env secrets, just applied to a per-user value instead of a shared one.
import crypto from 'crypto';

const ALGO = 'aes-256-gcm';

function key() {
  const raw = process.env.CONNECTOR_TOKEN_ENCRYPTION_KEY || '';
  if (!raw) return null;
  // Accept either a 64-char hex string or any string (hashed to 32 bytes) so
  // a founder can drop in any reasonably long random value without needing
  // to generate hex specifically.
  if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, 'hex');
  return crypto.createHash('sha256').update(raw).digest();
}

export function cryptoConfigured() {
  return !!key();
}

// Returns a single opaque string (iv + authTag + ciphertext, base64) or throws
// if no key is configured — callers must never silently store plaintext.
export function encryptToken(plaintext) {
  const k = key();
  if (!k) throw new Error('CONNECTOR_TOKEN_ENCRYPTION_KEY is not set — cannot store connector tokens safely');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, k, iv);
  const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

export function decryptToken(blob) {
  const k = key();
  if (!k) throw new Error('CONNECTOR_TOKEN_ENCRYPTION_KEY is not set — cannot read connector tokens');
  const raw = Buffer.from(blob, 'base64');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const enc = raw.subarray(28);
  const decipher = crypto.createDecipheriv(ALGO, k, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}
