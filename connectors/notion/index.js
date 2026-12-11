// ── Notion connector — the reference implementation validating the SDK ──────
// Wraps the existing, already-working notion/notionClient.js rather than
// duplicating its logic (Rule Zero: reuse, don't rewrite). authType 'token'
// (a pasted Notion integration token) rather than full OAuth2 — Notion's own
// integration model doesn't use a redirect-based OAuth flow for this kind of
// internal integration, so there's nothing to gain from forcing one.
import { EFFECT } from '../../core/risk.js';
import { addReminder, getUpcomingReminders } from '../../notion/notionClient.js';
import { isCloudKey } from '../../core/supabaseAdmin.js';
import { connectorErrorDetail } from '../errors.js';

// SECURITY FIX (2026-07-22, live audit): health()/execute() used to fall
// back to the single shared process.env.NOTION_TOKEN whenever ctx.token was
// absent, with NO check on whose storageKey this is. Since tokenVault only
// returns null for a hosted account that never connected Notion, that
// account still got the shared token — meaning ANY signed-up hosted user
// could read and WRITE the operator's real personal Notion workspace, and
// since add_reminder is classified EFFECT.LOCAL_REVERSIBLE (RISK.SAFE), it
// ran with zero confirmation prompt. The shared env token is meant for the
// ONE local install's own personal workspace only — isCloudKey(storageKey)
// is the same check core/supabaseAdmin.js already uses everywhere else to
// tell a hosted account key ("account:<uuid>") apart from the local
// install's own key ("installation:<uuid>").
function requireToken(ctx) {
  const own = ctx?.token?.accessToken;
  if (own) return own;
  if (isCloudKey(ctx?.storageKey)) return null; // hosted account with no token of their own — never fall back to the shared secret
  return process.env.NOTION_TOKEN; // genuine local install — the documented single-workspace fallback
}

function parseAddReminder(text) {
  const m = text.match(/^add\s+(?:a\s+)?reminder\s+(.+?)(?:\s+(?:at|on|for)\s+(.+))?$/i);
  if (!m || !m[1]?.trim()) return null;
  return { text: m[1].trim(), dueDate: m[2]?.trim() || null, summary: m[1].trim() };
}

function parseListReminders(text) {
  if (!/^(list|show|what are)\s+(my\s+)?reminders?\??$/i.test(text.trim())) return null;
  return {};
}

export default {
  id: 'notion',
  name: 'Notion',
  version: '1.0.0',
  authType: 'token',

  capabilities: ['add_reminder', 'list_reminders'],

  actions: [
    {
      id: 'add_reminder',
      description: 'save a reminder/task to your Notion reminders database',
      effect: EFFECT.LOCAL_REVERSIBLE, // your own workspace, trivially deletable — same class as the device schedule add
      commandExample: 'connector:notion add reminder <text> [at <date>]',
      paramsSchema: { text: 'string', dueDate: 'string?' },
      parseCommand: parseAddReminder,
      execute: async (params, ctx) => {
        const token = requireToken(ctx);
        if (!token) return { ok: false, message: `Notion isn't connected for your account — connect it first.` };
        try {
          const page = await addReminder(params.text, params.dueDate || null, token);
          // Honest reporting (Chief Engineer directive, 2026-07-17): the raw
          // requested date string used to be echoed back regardless of
          // whether it actually got attached — a silently-dropped
          // unparseable date ("tomorrow" before parseNaturalDate existed)
          // read as a real success. Report the REAL resolved date, or say
          // plainly that none was set.
          const dateNote = page._resolvedDueDate ? ` → ${page._resolvedDueDate}`
            : page._dueDateWasUnresolvable ? ` (couldn't work out a date from "${params.dueDate}" — saved without one)`
            : '';
          return { ok: true, message: `Added to Notion: "${params.text}"${dateNote}.` };
        } catch (e) {
          console.error('[connector:notion] add_reminder:', e);
          return { ok: false, message: `Couldn't save that to Notion${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
    {
      id: 'list_reminders',
      description: 'list upcoming reminders/tasks from Notion',
      effect: EFFECT.INFORMATIONAL,
      commandExample: 'connector:notion list reminders',
      paramsSchema: {},
      parseCommand: parseListReminders,
      execute: async (_params, ctx) => {
        const token = requireToken(ctx);
        if (!token) return { ok: false, message: `Notion isn't connected for your account — connect it first.` };
        const r = await getUpcomingReminders(token).catch((e) => ({ ok: false, items: [], error: String(e.message || e) }));
        if (!r.ok) {
          console.error('[connector:notion] list_reminders:', r.error);
          return { ok: false, message: "Couldn't check your Notion reminders right now — want me to try again?" };
        }
        if (!r.items.length) return { ok: true, message: 'No upcoming reminders in Notion.' };
        const lines = r.items.map((i) => `${i.title}${i.due ? ` (${i.due})` : ''}`).join(', ');
        return { ok: true, message: `Upcoming in Notion: ${lines}.`, data: r.items };
      },
    },
  ],

  resources: ['reminders'],

  health: async (ctx) => {
    const token = requireToken(ctx);
    if (!token) return { ok: false, error: 'no token' };
    try {
      const res = await fetch('https://api.notion.com/v1/users/me', {
        headers: {
          Authorization: `Bearer ${token}`,
          'Notion-Version': '2022-06-28',
        },
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) return { ok: false, error: String(json?.message || `status ${res.status}`).slice(0, 100) };
      return { ok: !!json?.id };
    } catch (e) {
      return { ok: false, error: String(e.message || e).slice(0, 100) };
    }
  },

  rateLimit: { requestsPerMinute: 60 },
};
