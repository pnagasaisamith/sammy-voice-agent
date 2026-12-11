// ── X (Twitter) connector — REAL WORLD BLOCKERS, read before enabling ───────
// One remaining real blocker, one now fixed:
//   1. FIXED (2026-07-28, overnight connector audit): X's OAuth2 token
//      exchange requires HTTP Basic Auth (`client_id:client_secret`
//      base64-encoded in the Authorization header) for a confidential client,
//      not client_secret in the body. connectors/oauth.js previously had no
//      hook for this (flagged as a real, scoped follow-up in
//      docs/sammy-build/25-PHASE-4-5-PLATFORM-REPORT.md); it now reads an
//      optional `oauth.tokenAuthMethod: 'basic'` off the manifest (set below)
//      and sends the Authorization header instead of a body client_secret —
//      backward-compatible for every other connector that doesn't set it.
//      See docs/sammy-build/26-OVERNIGHT-CONNECTOR-AUDIT.md.
//   2. X's free API tier (as of this writing) allows posting but NOT
//      meaningful read access (search/timeline/mentions) — that needs a paid
//      tier. This connector only implements posting for that real reason,
//      not because reading wasn't wanted.
import { EFFECT } from '../../core/risk.js';
import { connectorErrorDetail } from '../errors.js';

const MAX_LEN = 280;

function parsePostTweet(text) {
  const t = String(text || '');
  let m = t.match(/^post\s+on\s+x\s+saying\s+(.+)$/i);
  if (!m) m = t.match(/^tweet\s+(.+)$/i);
  if (!m || !m[1]?.trim()) return null;
  const body = m[1].trim();
  if (body.length > MAX_LEN) return null; // never silently truncate what the user asked to post
  return { text: body, summary: body.slice(0, 60) };
}

export default {
  id: 'x',
  name: 'X (Twitter)',
  version: '1.0.0',
  authType: 'oauth2',

  oauth: {
    authorizeUrl: 'https://twitter.com/i/oauth2/authorize',
    tokenUrl: 'https://api.twitter.com/2/oauth2/token',
    clientIdEnv: 'X_CLIENT_ID',
    clientSecretEnv: 'X_CLIENT_SECRET',
    scopes: ['tweet.read', 'tweet.write', 'users.read', 'offline_access'],
    tokenAuthMethod: 'basic', // X's confidential-client token exchange wants HTTP Basic Auth, not a body client_secret
  },

  capabilities: ['post_tweet'],

  actions: [
    {
      id: 'post_tweet',
      description: 'post a real tweet on X',
      effect: EFFECT.OUTBOUND,
      commandExample: 'connector:x tweet <text>',
      paramsSchema: { text: 'string' },
      parseCommand: parsePostTweet,
      execute: async (params, ctx) => {
        try {
          const res = await fetch('https://api.twitter.com/2/tweets', {
            method: 'POST',
            headers: { Authorization: `Bearer ${ctx?.token?.accessToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: params.text }),
          });
          const json = await res.json().catch(() => null);
          if (!res.ok) throw new Error(json?.detail || json?.title || `status ${res.status}`);
          return { ok: true, message: `Posted on X: "${params.text}"` };
        } catch (e) {
          console.error('[connector:x] post_tweet:', e);
          return { ok: false, message: `Couldn't post that on X${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
  ],

  resources: ['tweets'],
  health: async (ctx) => {
    try {
      const res = await fetch('https://api.twitter.com/2/users/me', {
        headers: { Authorization: `Bearer ${ctx?.token?.accessToken}` },
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.detail || json?.title || `status ${res.status}`);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e.message).slice(0, 100) };
    }
  },
  rateLimit: { requestsPerMinute: 15 },
};
