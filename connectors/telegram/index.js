// ── Telegram connector — Bot API token, not OAuth2 ───────────────────────────
// Same reasoning as connectors/notion (authType 'token'): Telegram's real
// integration model for a personal-assistant-sends-messages use case is a
// BOT TOKEN from @BotFather, not a redirect-based user OAuth2 flow. There is
// no OAuth app to register here — the founder messages @BotFather once to
// create a bot and gets a token to put in TELEGRAM_BOT_TOKEN.
import { EFFECT } from '../../core/risk.js';
import { isCloudKey } from '../../core/supabaseAdmin.js';
import { connectorErrorDetail } from '../errors.js';

// SECURITY FIX (2026-07-22, live audit): same class of bug as
// connectors/notion/index.js — health()/execute() fell back to the shared
// process.env.TELEGRAM_BOT_TOKEN for ANY caller with no token, letting any
// hosted account send arbitrary messages through the operator's real bot
// to arbitrary chat_ids. Restrict the shared-token fallback to the genuine
// local install only.
function requireToken(ctx) {
  const own = ctx?.token?.accessToken;
  if (own) return own;
  if (isCloudKey(ctx?.storageKey)) return null;
  return process.env.TELEGRAM_BOT_TOKEN;
}

function parseSendMessage(text) {
  const m = String(text || '').match(/^send\s+telegram\s+message\s+to\s+(\S+)\s+saying\s+(.+)$/i);
  if (!m || !m[1] || !m[2]?.trim()) return null;
  // Telegram's chat_id is either numeric or an @username the bot has a chat
  // with already — this connector doesn't invent a resolution mechanism for
  // "who is mom on telegram", it takes whatever chat_id the user gives.
  return { chatId: m[1], text: m[2].trim(), summary: `to ${m[1]}` };
}

export default {
  id: 'telegram',
  name: 'Telegram',
  version: '1.0.0',
  authType: 'token',

  capabilities: ['send_message'],

  actions: [
    {
      id: 'send_message',
      description: 'send a real Telegram message via your bot',
      effect: EFFECT.OUTBOUND,
      commandExample: 'connector:telegram send telegram message to <chat_id> saying <text>',
      paramsSchema: { chatId: 'string', text: 'string' },
      parseCommand: parseSendMessage,
      execute: async (params, ctx) => {
        const token = requireToken(ctx);
        if (!token) return { ok: false, message: isCloudKey(ctx?.storageKey) ? 'Telegram isn\'t connected for your account — connect it first.' : 'Telegram bot token is not configured.' };
        try {
          const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: params.chatId, text: params.text }),
          });
          const json = await res.json().catch(() => null);
          if (!res.ok || json?.ok !== true) throw new Error(json?.description || `status ${res.status}`);
          return { ok: true, message: `Sent a Telegram message to ${params.chatId}.` };
        } catch (e) {
          console.error('[connector:telegram] send_message:', e);
          return { ok: false, message: `Couldn't send that Telegram message${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
  ],

  resources: ['messages'],
  health: async (ctx) => {
    const token = requireToken(ctx);
    if (!token) return { ok: false, error: 'no token' };
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/getMe`);
      const json = await res.json().catch(() => null);
      if (!res.ok || json?.ok !== true) return { ok: false, error: String(json?.description || `status ${res.status}`).slice(0, 100) };
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e.message || e).slice(0, 100) };
    }
  },
  rateLimit: { requestsPerMinute: 30 },
};
