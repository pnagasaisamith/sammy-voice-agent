// ── Discord connector — real Discord OAuth2 (user identity) ─────────────────
// IMPORTANT, real limitation (not a gap to fake around): a normal user OAuth2
// token from Discord's standard authorization-code flow CANNOT send messages
// to arbitrary channels — that needs a registered Discord BOT + a bot token
// (`bot` scope, an entirely different, non-3LO auth model), not this
// connector's user-identity OAuth. Building a fake send_message action here
// would violate this codebase's anti-fabrication discipline. This connector
// is deliberately READ-ONLY (server/profile info) until a separate
// authType:'token' bot-token connector is built (same pattern as Notion/
// Telegram elsewhere in this platform).
import { EFFECT } from '../../core/risk.js';
import { connectorErrorDetail } from '../errors.js';

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`request failed (${res.status}${json?.message ? `: ${json.message}` : ''})`);
  return json;
}

function parseListServers(text) {
  const t = String(text || '').trim();
  if (/^(list\s+my\s+discord\s+servers|what\s+discord\s+servers\s+am\s+i\s+in)\??$/i.test(t)) return {};
  return null;
}

function parseWhoami(text) {
  const t = String(text || '').trim();
  if (/^(who\s+am\s+i\s+on\s+discord|my\s+discord\s+profile)\??$/i.test(t)) return {};
  return null;
}

export default {
  id: 'discord',
  name: 'Discord',
  version: '1.0.0',
  authType: 'oauth2',

  oauth: {
    authorizeUrl: 'https://discord.com/api/oauth2/authorize',
    tokenUrl: 'https://discord.com/api/oauth2/token',
    clientIdEnv: 'DISCORD_CLIENT_ID',
    clientSecretEnv: 'DISCORD_CLIENT_SECRET',
    scopes: ['identify', 'guilds'],
  },

  capabilities: ['list_servers', 'whoami'],

  actions: [
    {
      id: 'list_servers',
      description: 'list the Discord servers you belong to',
      effect: EFFECT.INFORMATIONAL,
      commandExample: 'connector:discord list my discord servers',
      paramsSchema: {},
      parseCommand: parseListServers,
      execute: async (_params, ctx) => {
        try {
          const guilds = await fetchJson('https://discord.com/api/users/@me/guilds', {
            headers: { Authorization: `Bearer ${ctx?.token?.accessToken}` },
          });
          if (!Array.isArray(guilds) || !guilds.length) return { ok: true, message: "You're not in any Discord servers I can see." };
          return { ok: true, message: `Your Discord servers: ${guilds.map((g) => g.name).join(', ')}.`, data: guilds };
        } catch (e) {
          console.error('[connector:discord] list_servers:', e);
          return { ok: false, message: `Couldn't check your Discord servers right now${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
    {
      id: 'whoami',
      description: 'show your Discord profile',
      effect: EFFECT.INFORMATIONAL,
      commandExample: 'connector:discord who am i on discord',
      paramsSchema: {},
      parseCommand: parseWhoami,
      execute: async (_params, ctx) => {
        try {
          const me = await fetchJson('https://discord.com/api/users/@me', {
            headers: { Authorization: `Bearer ${ctx?.token?.accessToken}` },
          });
          return { ok: true, message: `You're ${me.username} on Discord.`, data: me };
        } catch (e) {
          console.error('[connector:discord] whoami:', e);
          return { ok: false, message: `Couldn't check your Discord profile right now${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
  ],

  resources: ['profile', 'servers'],
  health: async (ctx) => {
    try {
      const token = ctx?.token?.accessToken;
      if (!token) return { ok: false, error: 'no token' };
      const me = await fetchJson('https://discord.com/api/users/@me', {
        headers: { Authorization: `Bearer ${token}` },
      });
      return { ok: !!me?.id };
    } catch (e) {
      return { ok: false, error: String(e.message || e).slice(0, 100) };
    }
  },
  rateLimit: { requestsPerMinute: 60 },
};
