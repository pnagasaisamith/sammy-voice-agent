// ── YouTube connector — real Google OAuth2 + YouTube Data API v3 ────────────
// Shares Google's identity platform with gmail/calendar/drive (same
// GOOGLE_CLIENT_ID/SECRET) — one Google Cloud project can request all these
// scopes together (just enable the YouTube Data API v3 there too).
import { EFFECT } from '../../core/risk.js';
import { connectorErrorDetail } from '../errors.js';

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`request failed (${res.status}${json?.error?.message ? `: ${json.error.message}` : ''})`);
  return json;
}

function parseSearchVideos(text) {
  const t = String(text || '');
  let m = t.match(/^search\s+youtube\s+for\s+(.+)$/i);
  if (!m) m = t.match(/^find\s+a\s+youtube\s+video\s+about\s+(.+)$/i);
  if (!m || !m[1]?.trim()) return null;
  return { query: m[1].trim(), summary: m[1].trim() };
}

function parseListSubscriptions(text) {
  const t = String(text || '').trim();
  if (/^(list\s+my\s+youtube\s+subscriptions|what\s+channels\s+do\s+i\s+subscribe\s+to)\??$/i.test(t)) return {};
  return null;
}

export default {
  id: 'youtube',
  name: 'YouTube',
  version: '1.0.0',
  authType: 'oauth2',

  oauth: {
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientIdEnv: 'GOOGLE_CLIENT_ID',
    clientSecretEnv: 'GOOGLE_CLIENT_SECRET',
    scopes: ['https://www.googleapis.com/auth/youtube.readonly'],
  },

  capabilities: ['search_videos', 'list_subscriptions'],

  actions: [
    {
      id: 'search_videos',
      description: 'search YouTube for real videos',
      effect: EFFECT.INFORMATIONAL,
      commandExample: 'connector:youtube search youtube for <query>',
      paramsSchema: { query: 'string' },
      parseCommand: parseSearchVideos,
      execute: async (params, ctx) => {
        try {
          const json = await fetchJson(
            `https://www.googleapis.com/youtube/v3/search?part=snippet&q=${encodeURIComponent(params.query)}&maxResults=5&type=video`,
            { headers: { Authorization: `Bearer ${ctx?.token?.accessToken}` } },
          );
          const items = json?.items || [];
          if (!items.length) return { ok: true, message: `No YouTube videos found for "${params.query}".` };
          const results = items.map((i) => ({ title: i.snippet?.title, url: `https://www.youtube.com/watch?v=${i.id?.videoId}` }));
          return { ok: true, message: `Found on YouTube: ${results.map((r) => `${r.title} (${r.url})`).join('; ')}.`, data: results };
        } catch (e) {
          console.error('[connector:youtube] search_videos:', e);
          return { ok: false, message: `Couldn't search YouTube right now${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
    {
      id: 'list_subscriptions',
      description: 'list your YouTube subscriptions',
      effect: EFFECT.INFORMATIONAL,
      commandExample: 'connector:youtube list my youtube subscriptions',
      paramsSchema: {},
      parseCommand: parseListSubscriptions,
      execute: async (_params, ctx) => {
        try {
          const json = await fetchJson('https://www.googleapis.com/youtube/v3/subscriptions?part=snippet&mine=true&maxResults=10', {
            headers: { Authorization: `Bearer ${ctx?.token?.accessToken}` },
          });
          const items = json?.items || [];
          if (!items.length) return { ok: true, message: "You're not subscribed to any channels I can see." };
          return { ok: true, message: `Your YouTube subscriptions: ${items.map((i) => i.snippet?.title).join(', ')}.`, data: items };
        } catch (e) {
          console.error('[connector:youtube] list_subscriptions:', e);
          return { ok: false, message: `Couldn't check your YouTube subscriptions right now${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
  ],

  resources: ['videos', 'subscriptions'],
  health: async (ctx) => {
    try {
      await fetchJson('https://www.googleapis.com/youtube/v3/channels?part=id&mine=true', {
        headers: { Authorization: `Bearer ${ctx?.token?.accessToken}` },
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e.message).slice(0, 100) };
    }
  },
  rateLimit: { requestsPerMinute: 60 },
};
