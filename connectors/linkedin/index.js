// ── LinkedIn connector — REAL WORLD BLOCKER on posting, read before enabling ─
// LinkedIn's third-party API access has been heavily restricted since ~2023.
// `openid`/`profile` (read-only identity) are freely available to any
// registered app. `w_member_social` (posting) specifically requires APPLYING
// for and being APPROVED for LinkedIn's "Share on LinkedIn" product in their
// Developer Portal — a real manual review process with no guaranteed
// approval, separate from and in addition to registering the OAuth app
// itself. Until that approval is granted, share_post will fail even with
// correct client id/secret configured — this is a real LinkedIn-side
// restriction, not a code gap.
import { EFFECT } from '../../core/risk.js';
import { connectorErrorDetail } from '../errors.js';

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`request failed (${res.status}${json?.message ? `: ${json.message}` : ''})`);
  return json;
}

function parseSharePost(text) {
  const t = String(text || '');
  let m = t.match(/^post\s+on\s+linkedin\s+saying\s+(.+)$/i);
  if (!m) m = t.match(/^share\s+on\s+linkedin:\s*(.+)$/i);
  if (!m || !m[1]?.trim()) return null;
  return { text: m[1].trim(), summary: m[1].trim().slice(0, 60) };
}

function parseGetProfile(text) {
  const t = String(text || '').trim();
  if (/^(what'?s\s+my\s+linkedin\s+profile|show\s+my\s+linkedin\s+info)\??$/i.test(t)) return {};
  return null;
}

export default {
  id: 'linkedin',
  name: 'LinkedIn',
  version: '1.0.0',
  authType: 'oauth2',

  oauth: {
    authorizeUrl: 'https://www.linkedin.com/oauth/v2/authorization',
    tokenUrl: 'https://www.linkedin.com/oauth/v2/accessToken',
    clientIdEnv: 'LINKEDIN_CLIENT_ID',
    clientSecretEnv: 'LINKEDIN_CLIENT_SECRET',
    scopes: ['openid', 'profile', 'w_member_social'], // w_member_social needs LinkedIn's "Share on LinkedIn" product approval — see header comment
  },

  capabilities: ['share_post', 'get_profile'],

  actions: [
    {
      id: 'share_post',
      description: 'post to LinkedIn (requires LinkedIn "Share on LinkedIn" product approval)',
      effect: EFFECT.OUTBOUND,
      commandExample: 'connector:linkedin post on linkedin saying <text>',
      paramsSchema: { text: 'string' },
      parseCommand: parseSharePost,
      execute: async (params, ctx) => {
        try {
          const token = ctx?.token?.accessToken;
          const me = await fetchJson('https://api.linkedin.com/v2/userinfo', { headers: { Authorization: `Bearer ${token}` } });
          const authorUrn = `urn:li:person:${me?.sub}`;
          if (!me?.sub) return { ok: false, message: "Couldn't resolve your LinkedIn member id." };
          await fetchJson('https://api.linkedin.com/v2/ugcPosts', {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Restli-Protocol-Version': '2.0.0' },
            body: JSON.stringify({
              author: authorUrn,
              lifecycleState: 'PUBLISHED',
              specificContent: { 'com.linkedin.ugc.ShareContent': { shareCommentary: { text: params.text }, shareMediaCategory: 'NONE' } },
              visibility: { 'com.linkedin.ugc.MemberNetworkVisibility': 'PUBLIC' },
            }),
          });
          return { ok: true, message: 'Posted to LinkedIn.' };
        } catch (e) {
          console.error('[connector:linkedin] share_post:', e);
          return { ok: false, message: `Couldn't post to LinkedIn — this often means the \"Share on LinkedIn\" product isn't approved for this app yet.${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''}` };
        }
      },
    },
    {
      id: 'get_profile',
      description: 'show your LinkedIn profile info',
      effect: EFFECT.INFORMATIONAL,
      commandExample: "connector:linkedin what's my linkedin profile",
      paramsSchema: {},
      parseCommand: parseGetProfile,
      execute: async (_params, ctx) => {
        try {
          const me = await fetchJson('https://api.linkedin.com/v2/userinfo', { headers: { Authorization: `Bearer ${ctx?.token?.accessToken}` } });
          return { ok: true, message: `You're ${me?.name || 'connected'} on LinkedIn.`, data: me };
        } catch (e) {
          console.error('[connector:linkedin] get_profile:', e);
          return { ok: false, message: `Couldn't check your LinkedIn profile right now${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
  ],

  resources: ['posts', 'profile'],
  health: async (ctx) => {
    try {
      await fetchJson('https://api.linkedin.com/v2/userinfo', {
        headers: { Authorization: `Bearer ${ctx?.token?.accessToken}` },
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e.message).slice(0, 100) };
    }
  },
  rateLimit: { requestsPerMinute: 30 },
};
