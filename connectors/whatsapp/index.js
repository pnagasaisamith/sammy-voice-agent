// ── WhatsApp Business connector — REAL WORLD BLOCKER, read before enabling ──
// This is NOT the same as this platform's other connectors. The real
// WhatsApp Business Platform (Meta) does not offer a simple "register an
// OAuth app and go" path:
//   • Requires a verified Meta Business Account.
//   • Requires a verified WhatsApp Business Account (WABA) linked to a REAL
//     phone number, which must go through Meta's business verification
//     process — this can take days to weeks and is a real-world business
//     process, not a code gap.
//   • Even with an app registered and OAuth working, sending messages needs
//     a WHATSAPP_PHONE_NUMBER_ID (the WABA's Graph API id for its verified
//     number) that has no natural source anywhere in this codebase — it
//     only exists after the above verification completes.
// The manifest below IS framework-correct and ready — but genuinely cannot
// work until the founder completes Meta's business verification, separate
// from and in addition to registering GOOGLE/SLACK/GITHUB-style OAuth apps.
//
// This is DIFFERENT from agent/actionEngine.js's existing whatsapp_send
// action, which drives WhatsApp Desktop via UI automation (works today,
// zero API/verification needed, but can only draft — user hits send). This
// connector is the real Business Platform API alternative for actually
// sending programmatically, once verification is complete.
import { EFFECT } from '../../core/risk.js';
import { connectorErrorDetail } from '../errors.js';

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`request failed (${res.status}${json?.error?.message ? `: ${json.error.message}` : ''})`);
  return json;
}

function parseSendMessage(text) {
  const m = String(text || '').match(/^send\s+whatsapp\s+business\s+message\s+to\s+(\+?\d[\d\s-]{6,}\d)\s+saying\s+(.+)$/i);
  if (!m || !m[2]?.trim()) return null;
  return { phone: m[1].replace(/[\s-]/g, ''), text: m[2].trim(), summary: `to ${m[1]}` };
}

export default {
  id: 'whatsapp',
  name: 'WhatsApp Business',
  version: '1.0.0',
  authType: 'oauth2',

  oauth: {
    authorizeUrl: 'https://www.facebook.com/v19.0/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/v19.0/oauth/access_token',
    clientIdEnv: 'WHATSAPP_APP_ID',
    clientSecretEnv: 'WHATSAPP_APP_SECRET',
    scopes: ['whatsapp_business_messaging', 'whatsapp_business_management'],
  },

  capabilities: ['send_message'],

  actions: [
    {
      id: 'send_message',
      description: 'send a real WhatsApp Business message (requires completed Meta business verification)',
      effect: EFFECT.OUTBOUND,
      commandExample: 'connector:whatsapp send whatsapp business message to <phone> saying <text>',
      paramsSchema: { phone: 'string', text: 'string' },
      parseCommand: parseSendMessage,
      execute: async (params, ctx) => {
        const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
        if (!phoneNumberId) {
          return { ok: false, message: "WhatsApp Business isn't fully set up — WHATSAPP_PHONE_NUMBER_ID is missing, which means Meta Business verification hasn't been completed yet. This needs real business verification, not just app registration." };
        }
        try {
          await fetchJson(`https://graph.facebook.com/v19.0/${phoneNumberId}/messages`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${ctx?.token?.accessToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ messaging_product: 'whatsapp', to: params.phone, type: 'text', text: { body: params.text } }),
          });
          return { ok: true, message: `Sent a WhatsApp Business message to ${params.phone}.` };
        } catch (e) {
          console.error('[connector:whatsapp] send_message:', e);
          return { ok: false, message: `Couldn't send that WhatsApp Business message${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
  ],

  resources: ['messages'],
  // Requires BOTH a token AND the verified phone number id — reflects real
  // usability, not just "has a token" (which alone is not enough here).
  health: async (ctx) => {
    const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
    if (!phoneNumberId) return { ok: false, error: 'WHATSAPP_PHONE_NUMBER_ID not configured' };
    if (!ctx?.token?.accessToken) return { ok: false, error: 'missing access token' };
    try {
      await fetchJson(`https://graph.facebook.com/v19.0/${phoneNumberId}?fields=verified_name`, {
        headers: { Authorization: `Bearer ${ctx.token.accessToken}` },
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e.message).slice(0, 100) };
    }
  },
  rateLimit: { requestsPerMinute: 30 },
};
