// ── OneDrive connector — real Microsoft identity platform OAuth2 + Graph API ─
// Files are accessed via Microsoft Graph (not a standalone "OneDrive API").
// `offline_access` scope is REQUIRED by Microsoft's identity platform to get
// a refresh_token — a real, documented requirement, same category as
// Atlassian's equivalent requirement on the Jira connector in this platform.
import { EFFECT } from '../../core/risk.js';
import { connectorErrorDetail } from '../errors.js';

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`request failed (${res.status}${json?.error?.message ? `: ${json.error.message}` : ''})`);
  return json;
}

// Escape a search term for Graph API's single-quote-delimited OData path
// segment syntax — real special characters (a name containing an actual
// single quote, e.g. "John's Resume") must be escaped or the request breaks.
export function escapeGraphSearchTerm(term) {
  return String(term).replace(/'/g, "''");
}

function parseSearchFiles(text) {
  const t = String(text || '');
  let m = t.match(/^find\s+(.+?)\s+in\s+onedrive$/i);
  if (!m) m = t.match(/^search\s+onedrive\s+for\s+(.+)$/i);
  if (!m || !m[1]?.trim()) return null;
  return { name: m[1].trim(), summary: `"${m[1].trim()}"` };
}

function parseListRecent(text) {
  const t = String(text || '').trim();
  if (/^(what'?s\s+new\s+in\s+onedrive|list\s+recent\s+onedrive\s+files)\??$/i.test(t)) return {};
  return null;
}

export default {
  id: 'onedrive',
  name: 'OneDrive',
  version: '1.0.0',
  authType: 'oauth2',

  oauth: {
    authorizeUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    clientIdEnv: 'MICROSOFT_CLIENT_ID',
    clientSecretEnv: 'MICROSOFT_CLIENT_SECRET',
    scopes: ['Files.Read', 'offline_access'],
  },

  capabilities: ['search_files', 'list_recent'],

  actions: [
    {
      id: 'search_files',
      description: 'search your OneDrive for a file by name',
      effect: EFFECT.INFORMATIONAL,
      commandExample: 'connector:onedrive find <name> in onedrive',
      paramsSchema: { name: 'string' },
      parseCommand: parseSearchFiles,
      execute: async (params, ctx) => {
        try {
          // encodeURIComponent on TOP of the OData single-quote escaping
          // (2026-07-23 fix): escapeGraphSearchTerm only handles OData
          // syntax, not URL structure. A raw '#' in the search term (e.g.
          // "notes #final") was being interpreted as the START OF THE URL
          // FRAGMENT — everything after it, including the closing `')`, was
          // silently cut before the request was ever sent, leaving Graph an
          // unclosed-quote OData query. Verified live: reproduced the exact
          // truncation with Node's own URL parser before writing this fix.
          const q = encodeURIComponent(escapeGraphSearchTerm(params.name));
          const json = await fetchJson(`https://graph.microsoft.com/v1.0/me/drive/root/search(q='${q}')`, {
            headers: { Authorization: `Bearer ${ctx?.token?.accessToken}` },
          });
          const files = json?.value || [];
          if (!files.length) return { ok: true, message: `No OneDrive files found matching "${params.name}".` };
          return { ok: true, message: `Found in OneDrive: ${files.map((f) => f.name).join(', ')}.`, data: files };
        } catch (e) {
          console.error('[connector:onedrive] search_files:', e);
          return { ok: false, message: `Couldn't search OneDrive right now${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
    {
      id: 'list_recent',
      description: 'list your recently used OneDrive files',
      effect: EFFECT.INFORMATIONAL,
      commandExample: "connector:onedrive what's new in onedrive",
      paramsSchema: {},
      parseCommand: parseListRecent,
      execute: async (_params, ctx) => {
        try {
          const json = await fetchJson('https://graph.microsoft.com/v1.0/me/drive/recent', {
            headers: { Authorization: `Bearer ${ctx?.token?.accessToken}` },
          });
          const files = json?.value || [];
          if (!files.length) return { ok: true, message: 'Nothing recent found in your OneDrive.' };
          return { ok: true, message: `Recent in OneDrive: ${files.map((f) => f.name).join(', ')}.`, data: files };
        } catch (e) {
          console.error('[connector:onedrive] list_recent:', e);
          return { ok: false, message: `Couldn't check OneDrive right now${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
  ],

  resources: ['files'],
  health: async (ctx) => {
    try {
      await fetchJson('https://graph.microsoft.com/v1.0/me', {
        headers: { Authorization: `Bearer ${ctx?.token?.accessToken}` },
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e.message).slice(0, 100) };
    }
  },
  rateLimit: { requestsPerMinute: 60 },
};
