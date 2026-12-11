// ── Gmail connector — real Google OAuth2 + Gmail REST API ───────────────────
// Shares Google's identity platform with connectors/calendar and
// connectors/drive: one Google Cloud OAuth app (GOOGLE_CLIENT_ID/SECRET)
// covers all three scopes at once — see connectors/oauth.js, which is fully
// generic and drives the authorize/callback/refresh flow from this
// manifest's `oauth` block alone. No connector-specific plumbing lives there.
import { EFFECT } from '../../core/risk.js';
import { connectorErrorDetail } from '../errors.js';

// Small self-contained fetch helper (connectors don't share a util module in
// this codebase's established pattern — see notion/index.js). Real fetch,
// checks res.ok, parses JSON, throws with a real status-code-including
// message on failure — never swallows an error into a fake success.
async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON body, leave null */ }
  if (!res.ok) throw new Error(`request failed (${res.status}${json?.error?.message ? `: ${json.error.message}` : ''})`);
  return json;
}

// Build the base64url-encoded RFC 2822 message Gmail's send API expects
// ({ raw: <base64url MIME message> }). Extracted as a standalone, pure,
// directly-testable function — connector-eval.mjs calls this in isolation
// (no network) to sanity-check the MIME-building logic.
export function buildRawMimeMessage({ to, subject, body }) {
  const headers = [
    `To: ${to}`,
    `Subject: ${subject || ''}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
  ];
  const message = `${headers.join('\r\n')}\r\n\r\n${body || ''}`;
  return Buffer.from(message, 'utf8').toString('base64url');
}

function parseSendEmail(text) {
  const m = String(text || '').match(/^send\s+email\s+to\s+(\S+@\S+\.\S+)\s+(?:subject\s+(.+?)\s+)?saying\s+(.+)$/i);
  if (!m) return null;
  const to = m[1].trim();
  const subject = m[2]?.trim() || '';
  const body = m[3]?.trim();
  if (!to || !body) return null; // never guess a recipient or a body
  return { to, subject, body, summary: `to ${to}${subject ? ` — "${subject}"` : ''}` };
}

function parseListEmails(text) {
  const t = String(text || '').trim();
  if (/^(list\s+emails?|check\s+my\s+emails?|what'?s\s+in\s+my\s+inbox)\??$/i.test(t)) return {};
  return null;
}

export default {
  id: 'gmail',
  name: 'Gmail',
  version: '1.0.0',
  authType: 'oauth2',

  oauth: {
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientIdEnv: 'GOOGLE_CLIENT_ID',
    clientSecretEnv: 'GOOGLE_CLIENT_SECRET',
    scopes: ['https://www.googleapis.com/auth/gmail.send', 'https://www.googleapis.com/auth/gmail.readonly'],
  },

  capabilities: ['send_email', 'list_emails'],

  actions: [
    {
      id: 'send_email',
      description: 'send an email via Gmail',
      // Reaches another real person's inbox — same class as WhatsApp's
      // actual send-press elsewhere in this codebase.
      effect: EFFECT.OUTBOUND,
      commandExample: 'connector:gmail send email to <address> saying <text>',
      paramsSchema: { to: 'string', subject: 'string?', body: 'string' },
      parseCommand: parseSendEmail,
      execute: async (params, ctx) => {
        try {
          const raw = buildRawMimeMessage(params);
          await fetchJson('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${ctx?.token?.accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ raw }),
          });
          return { ok: true, message: `Sent email to ${params.to}${params.subject ? ` — "${params.subject}"` : ''}.` };
        } catch (e) {
          console.error('[connector:gmail] send_email:', e);
          return { ok: false, message: `Couldn't send that email${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
    {
      id: 'list_emails',
      description: "list what's in your Gmail inbox",
      effect: EFFECT.INFORMATIONAL,
      commandExample: 'connector:gmail list emails',
      paramsSchema: {},
      parseCommand: parseListEmails,
      execute: async (_params, ctx) => {
        try {
          const headers = { Authorization: `Bearer ${ctx?.token?.accessToken}` };
          const list = await fetchJson('https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=5', { headers });
          const ids = (list?.messages || []).slice(0, 5).map((m) => m.id);
          if (!ids.length) return { ok: true, message: 'No emails found in your inbox.' };
          const items = [];
          for (const id of ids) {
            const msg = await fetchJson(
              `https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From`,
              { headers },
            );
            const hdrs = msg?.payload?.headers || [];
            const subject = hdrs.find((h) => h.name === 'Subject')?.value || '(no subject)';
            const from = hdrs.find((h) => h.name === 'From')?.value || '(unknown sender)';
            items.push({ id, subject, from, snippet: msg?.snippet || '' });
          }
          const lines = items.map((i) => `"${i.subject}" from ${i.from}`).join('; ');
          return { ok: true, message: `Recent emails: ${lines}.`, data: items };
        } catch (e) {
          console.error('[connector:gmail] list_emails:', e);
          return { ok: false, message: `Couldn't check your inbox right now${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
  ],

  resources: ['messages'],

  health: async (ctx) => {
    try {
      await fetchJson('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
        headers: { Authorization: `Bearer ${ctx?.token?.accessToken}` },
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e.message).slice(0, 100) };
    }
  },

  rateLimit: { requestsPerMinute: 60 },
};
