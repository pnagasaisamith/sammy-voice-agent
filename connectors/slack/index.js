// ── Slack connector — real Slack OAuth2 v2 + Web API ────────────────────────
// Real Slack quirk: Slack's endpoints ALWAYS return HTTP 200 even on
// failure — errors show up as `{ ok: false, error: "..." }` in the JSON
// body. connectors/oauth.js's normalizeTokenResponse() already checks
// `json.error` before `access_token`, so the generic token exchange handles
// this correctly for the OAuth step; every call THIS connector makes must
// independently check `json.ok !== true` too, since the same 200-always
// behavior applies to every Slack API call, not just the token endpoint.
import { EFFECT } from '../../core/risk.js';
import { connectorErrorDetail } from '../errors.js';

async function slackCall(url, opts = {}) {
  const res = await fetch(url, opts);
  const json = await res.json().catch(() => null);
  if (!res.ok || json?.ok !== true) {
    throw new Error(`request failed${json?.error ? `: ${json.error}` : ` (${res.status})`}`);
  }
  return json;
}

function parseSendMessage(text) {
  const t = String(text || '');
  let m = t.match(/^send\s+slack\s+message\s+to\s+(\S+)\s+saying\s+(.+)$/i);
  if (!m) m = t.match(/^post\s+(.+?)\s+in\s+(\S+)$/i);
  if (!m) return null;
  let channel, msg;
  if (t.toLowerCase().startsWith('post')) { msg = m[1].trim(); channel = m[2].trim(); }
  else { channel = m[1].trim(); msg = m[2].trim(); }
  channel = channel.replace(/^#/, '');
  if (!channel || !msg) return null;
  return { channel, text: msg, summary: `#${channel}` };
}

function parseListChannels(text) {
  const t = String(text || '').trim();
  if (/^(list\s+my\s+slack\s+channels|what\s+channels\s+do\s+i\s+have)\??$/i.test(t)) return {};
  return null;
}

export default {
  id: 'slack',
  name: 'Slack',
  version: '1.0.0',
  authType: 'oauth2',

  oauth: {
    authorizeUrl: 'https://slack.com/oauth/v2/authorize',
    tokenUrl: 'https://slack.com/api/oauth.v2.access',
    clientIdEnv: 'SLACK_CLIENT_ID',
    clientSecretEnv: 'SLACK_CLIENT_SECRET',
    scopes: ['chat:write', 'channels:read'],
  },

  capabilities: ['send_message', 'list_channels'],

  actions: [
    {
      id: 'send_message',
      description: 'send a real message to a Slack channel',
      effect: EFFECT.OUTBOUND, // a real message to real people, same class as WhatsApp send
      commandExample: 'connector:slack send slack message to <channel> saying <text>',
      paramsSchema: { channel: 'string', text: 'string' },
      parseCommand: parseSendMessage,
      execute: async (params, ctx) => {
        try {
          await slackCall('https://slack.com/api/chat.postMessage', {
            method: 'POST',
            headers: { Authorization: `Bearer ${ctx?.token?.accessToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ channel: params.channel, text: params.text }),
          });
          return { ok: true, message: `Sent to #${params.channel} on Slack.` };
        } catch (e) {
          console.error('[connector:slack] send_message:', e);
          return { ok: false, message: `Couldn't send that Slack message${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
    {
      id: 'list_channels',
      description: 'list your Slack channels',
      effect: EFFECT.INFORMATIONAL,
      commandExample: 'connector:slack list my slack channels',
      paramsSchema: {},
      parseCommand: parseListChannels,
      execute: async (_params, ctx) => {
        try {
          const json = await slackCall('https://slack.com/api/conversations.list?limit=20', {
            headers: { Authorization: `Bearer ${ctx?.token?.accessToken}` },
          });
          const channels = json?.channels || [];
          if (!channels.length) return { ok: true, message: 'No Slack channels found.' };
          return { ok: true, message: `Your Slack channels: ${channels.map((c) => `#${c.name}`).join(', ')}.`, data: channels };
        } catch (e) {
          console.error('[connector:slack] list_channels:', e);
          return { ok: false, message: `Couldn't check your Slack channels right now${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
  ],

  resources: ['messages', 'channels'],
  health: async (ctx) => {
    try {
      const token = ctx?.token?.accessToken;
      if (!token) return { ok: false, error: 'no token' };
      const json = await slackCall('https://slack.com/api/auth.test', {
        headers: { Authorization: `Bearer ${token}` },
      });
      return { ok: json?.ok === true };
    } catch (e) {
      return { ok: false, error: String(e.message || e).slice(0, 100) };
    }
  },
  rateLimit: { requestsPerMinute: 60 },
};
