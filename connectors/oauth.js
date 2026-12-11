// ── Generic OAuth2 auth layer for the connector SDK ─────────────────────────
// Drives the authorize → callback → token-exchange → refresh flow for ANY
// oauth2-type connector, entirely from the connector manifest's `oauth` block
// (see docs/sammy-build/16-CONNECTOR-SDK-ARCHITECTURE.md §2/§3). A connector
// author never writes OAuth plumbing — they declare authorizeUrl/tokenUrl/
// scopes/clientIdEnv/clientSecretEnv and this module does the rest.
//
// Zero connector-specific logic lives here: no service is named, no endpoint is
// hardcoded. Everything provider-specific comes from the manifest + the env vars
// it points at (which the founder fills in per registered OAuth app, later).
//
// Security-by-construction, all standard OAuth2 + RFC 7636 (PKCE) hygiene:
//  • PKCE S256 on every authorize — the code_verifier never leaves the server,
//    only the derived challenge goes to the provider.
//  • state is HMAC-signed (keyed off the already-required
//    CONNECTOR_TOKEN_ENCRYPTION_KEY, domain-separated) and time-boxed, so a
//    forged/tampered/stale callback is rejected before any code exchange — CSRF
//    protection for the redirect.
//  • client_secret is read from env at exchange time, never logged, never sent
//    anywhere but the provider's own tokenUrl.
import crypto from 'crypto';
import { cryptoConfigured } from '../core/connectorCrypto.js';
import { getConnectorToken, setConnectorToken } from './tokenVault.js';

const STATE_TTL_MS = 10 * 60 * 1000; // an authorize→callback round-trip has 10 min
const b64url = (buf) => Buffer.from(buf).toString('base64url');

// ── PKCE (RFC 7636) ──────────────────────────────────────────────────────────
export function generatePKCE() {
  const verifier = b64url(crypto.randomBytes(32));         // 43-char high-entropy secret
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge, method: 'S256' };
}

// ── Signed state (CSRF) ──────────────────────────────────────────────────────
// Derive an HMAC key from the same secret the token vault already requires, with
// a domain separator so it's cryptographically independent of the encryption use.
function stateKey() {
  const raw = process.env.CONNECTOR_TOKEN_ENCRYPTION_KEY || '';
  if (!raw) return null;
  return crypto.createHash('sha256').update('sammy-oauth-state|' + raw).digest();
}

// payload: { connectorId, storageKey, nonce } → opaque signed token
export function signState(payload) {
  const k = stateKey();
  if (!k) throw new Error('CONNECTOR_TOKEN_ENCRYPTION_KEY not set — cannot sign OAuth state');
  const body = b64url(JSON.stringify({ ...payload, iat: Date.now() }));
  const sig = b64url(crypto.createHmac('sha256', k).update(body).digest());
  return `${body}.${sig}`;
}

// Returns the payload if the signature is valid AND not expired, else null.
// Uses timingSafeEqual so a wrong signature can't be probed byte-by-byte.
export function verifyState(token) {
  const k = stateKey();
  if (!k || typeof token !== 'string' || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = b64url(crypto.createHmac('sha256', k).update(body).digest());
  const a = Buffer.from(sig), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  if (!payload?.iat || Date.now() - payload.iat > STATE_TTL_MS) return null;
  return payload;
}

// ── Manifest config resolution ───────────────────────────────────────────────
// Read the app's client id/secret from the env vars the manifest names. Returns
// null (never throws, never a partial) if either is missing — the caller then
// tells the user this connector isn't configured on this install yet, honestly.
export function resolveOAuthConfig(manifest) {
  const o = manifest?.oauth;
  if (!o?.authorizeUrl || !o?.tokenUrl || !o?.clientIdEnv || !o?.clientSecretEnv) return null;
  const clientId = process.env[o.clientIdEnv];
  const clientSecret = process.env[o.clientSecretEnv];
  if (!clientId || !clientSecret) return null;
  return {
    authorizeUrl: o.authorizeUrl,
    tokenUrl: o.tokenUrl,
    scopes: Array.isArray(o.scopes) ? o.scopes : [],
    clientId,
    clientSecret,
    usePKCE: o.usePKCE !== false, // default ON; a provider that can't do PKCE sets usePKCE:false
    // Real, provider-specific gaps flagged in docs/sammy-build/25-PHASE-4-5-
    // PLATFORM-REPORT.md that the generic flow couldn't express until now:
    //  - Dropbox needs an extra `token_access_type=offline` authorize-URL
    //    param or it never issues a refresh_token at all.
    //  - X's OAuth2 token exchange may require HTTP Basic Auth
    //    (client_id:client_secret) instead of sending client_secret in the
    //    body. Both are opt-in via the manifest, so any connector that
    //    doesn't set them gets byte-identical behavior to before.
    extraAuthorizeParams: (o.extraAuthorizeParams && typeof o.extraAuthorizeParams === 'object') ? o.extraAuthorizeParams : null,
    tokenAuthMethod: o.tokenAuthMethod === 'basic' ? 'basic' : 'body',
  };
}

export function oauthConfigured(manifest) {
  return manifest?.authType === 'oauth2' && !!resolveOAuthConfig(manifest) && cryptoConfigured();
}

// ── Authorize URL ────────────────────────────────────────────────────────────
// Pure function — build the provider's consent URL from config. The caller owns
// generating/persisting the PKCE verifier and the signed state; this only
// assembles the redirect target.
export function buildAuthorizeUrl(cfg, { redirectUri, state, codeChallenge }) {
  if (!cfg) throw new Error('oauth: connector not configured on this install');
  if (!redirectUri) throw new Error('oauth: redirectUri required');
  const u = new URL(cfg.authorizeUrl);
  u.searchParams.set('client_id', cfg.clientId);
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('access_type', 'offline'); // ask for a refresh_token (Google needs this explicitly)
  u.searchParams.set('prompt', 'consent');
  if (cfg.scopes.length) u.searchParams.set('scope', cfg.scopes.join(' '));
  if (state) u.searchParams.set('state', state);
  if (cfg.usePKCE && codeChallenge) {
    u.searchParams.set('code_challenge', codeChallenge);
    u.searchParams.set('code_challenge_method', 'S256');
  }
  if (cfg.extraAuthorizeParams) {
    for (const [k, v] of Object.entries(cfg.extraAuthorizeParams)) {
      if (v != null) u.searchParams.set(k, String(v));
    }
  }
  return u.toString();
}

// Normalize a provider token response (Google/Slack/GitHub-shaped) into the
// vault's { accessToken, refreshToken, scopes, expiresAt } shape. Kept separate
// so it's unit-testable without a network call.
export function normalizeTokenResponse(json, requestedScopes = []) {
  if (!json || typeof json !== 'object') throw new Error('oauth: empty token response');
  if (json.error) throw new Error(`oauth: provider returned ${json.error}${json.error_description ? ` (${json.error_description})` : ''}`);
  const accessToken = json.access_token;
  if (!accessToken) throw new Error('oauth: token response had no access_token');
  const scopes = typeof json.scope === 'string' && json.scope.trim()
    ? json.scope.split(/[\s,]+/).filter(Boolean)
    : requestedScopes;
  const expiresAt = Number.isFinite(json.expires_in)
    ? new Date(Date.now() + json.expires_in * 1000).toISOString()
    : null;
  return { accessToken, refreshToken: json.refresh_token || null, scopes, expiresAt };
}

// ── Token exchange (authorization_code) ──────────────────────────────────────
export async function exchangeCodeForToken(cfg, { code, redirectUri, codeVerifier }) {
  if (!cfg) throw new Error('oauth: connector not configured on this install');
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: cfg.clientId,
  });
  // Default: client_secret in the body (client_secret_post) — unchanged
  // behavior for every existing connector. tokenAuthMethod:'basic' (X) sends
  // it via an Authorization: Basic header instead (client_secret_basic).
  if (cfg.tokenAuthMethod !== 'basic') body.set('client_secret', cfg.clientSecret);
  if (cfg.usePKCE && codeVerifier) body.set('code_verifier', codeVerifier);
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  if (cfg.tokenAuthMethod === 'basic') headers.Authorization = `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64')}`;
  const res = await fetch(cfg.tokenUrl, {
    method: 'POST',
    headers,
    body: body.toString(),
    signal: AbortSignal.timeout(15000),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`oauth: token exchange failed (${res.status}${json?.error ? ` ${json.error}` : ''})`);
  return normalizeTokenResponse(json, cfg.scopes);
}

// ── Refresh (refresh_token grant) ────────────────────────────────────────────
export async function refreshAccessToken(cfg, { refreshToken }) {
  if (!cfg) throw new Error('oauth: connector not configured on this install');
  if (!refreshToken) throw new Error('oauth: no refresh_token to refresh with');
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: cfg.clientId,
  });
  if (cfg.tokenAuthMethod !== 'basic') body.set('client_secret', cfg.clientSecret);
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
  if (cfg.tokenAuthMethod === 'basic') headers.Authorization = `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64')}`;
  const res = await fetch(cfg.tokenUrl, {
    method: 'POST',
    headers,
    body: body.toString(),
    signal: AbortSignal.timeout(15000),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`oauth: refresh failed (${res.status}${json?.error ? ` ${json.error}` : ''})`);
  const norm = normalizeTokenResponse(json, cfg.scopes);
  // Providers often DON'T re-send a refresh_token on refresh — keep the old one.
  if (!norm.refreshToken) norm.refreshToken = refreshToken;
  return norm;
}

// ── The one function dispatch/execution should use to get a usable token ─────
// Returns the full { accessToken, refreshToken, scopes, expiresAt } shape —
// same as a raw tokenVault read — so callers (dispatch.js) can hand it
// straight to a connector's execute() as ctx.token without reshaping it,
// transparently refreshing (and re-persisting) an expired one when a
// refresh_token exists. Returns null if not connected or unrefreshable — the
// caller reports honestly, never acts on a stale/expired token.
export async function getValidToken(storageKey, manifest) {
  const stored = await getConnectorToken(storageKey, manifest.id).catch(() => null);
  if (!stored?.accessToken) return null;

  const expired = stored.expiresAt && new Date(stored.expiresAt).getTime() <= Date.now() + 30_000; // 30s skew
  if (!expired) return stored;

  if (!stored.refreshToken) return null; // expired and can't refresh → honestly not usable
  const cfg = resolveOAuthConfig(manifest);
  if (!cfg) return null;
  let refreshed;
  try { refreshed = await refreshAccessToken(cfg, { refreshToken: stored.refreshToken }); }
  catch { return null; }
  await setConnectorToken(storageKey, manifest.id, refreshed).catch(() => {});
  return refreshed;
}
