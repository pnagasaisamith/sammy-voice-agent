// ── Dropbox connector — real Dropbox OAuth2 + API v2 ────────────────────────
// FIXED (2026-07-28, overnight connector audit): Dropbox needs
// `token_access_type=offline` as an EXTRA authorize-URL query param to ever
// get a refresh_token — without it, tokens are short-lived (~4h) with no
// refresh path. connectors/oauth.js's buildAuthorizeUrl() previously had no
// generic hook for connector-specific extra authorize params (flagged as a
// real, scoped follow-up in docs/sammy-build/25-PHASE-4-5-PLATFORM-REPORT.md).
// oauth.js now reads an optional `oauth.extraAuthorizeParams` object off the
// manifest and appends it verbatim to the authorize URL — used here, and
// backward-compatible (every other connector that doesn't set it is
// unaffected). See docs/sammy-build/26-OVERNIGHT-CONNECTOR-AUDIT.md.
import { EFFECT } from '../../core/risk.js';
import { connectorErrorDetail } from '../errors.js';

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`request failed (${res.status}${json?.error_summary ? `: ${json.error_summary}` : ''})`);
  return json;
}

function parseSearchFiles(text) {
  const t = String(text || '');
  let m = t.match(/^find\s+(.+?)\s+in\s+dropbox$/i);
  if (!m) m = t.match(/^search\s+dropbox\s+for\s+(.+)$/i);
  if (!m || !m[1]?.trim()) return null;
  return { name: m[1].trim(), summary: `"${m[1].trim()}"` };
}

function parseListRecent(text) {
  const t = String(text || '').trim();
  if (/^(what'?s\s+new\s+in\s+dropbox|list\s+recent\s+dropbox\s+files)\??$/i.test(t)) return {};
  return null;
}

export default {
  id: 'dropbox',
  name: 'Dropbox',
  version: '1.0.0',
  authType: 'oauth2',

  oauth: {
    authorizeUrl: 'https://www.dropbox.com/oauth2/authorize',
    tokenUrl: 'https://api.dropboxapi.com/oauth2/token',
    clientIdEnv: 'DROPBOX_CLIENT_ID',
    clientSecretEnv: 'DROPBOX_CLIENT_SECRET',
    scopes: ['files.metadata.read', 'files.content.read'],
    extraAuthorizeParams: { token_access_type: 'offline' }, // real Dropbox requirement to ever receive a refresh_token
  },

  capabilities: ['search_files', 'list_recent'],

  actions: [
    {
      id: 'search_files',
      description: 'search your Dropbox for a file by name',
      effect: EFFECT.INFORMATIONAL,
      commandExample: 'connector:dropbox find <name> in dropbox',
      paramsSchema: { name: 'string' },
      parseCommand: parseSearchFiles,
      execute: async (params, ctx) => {
        try {
          const json = await fetchJson('https://api.dropboxapi.com/2/files/search_v2', {
            method: 'POST',
            headers: { Authorization: `Bearer ${ctx?.token?.accessToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ query: params.name, options: { max_results: 10 } }),
          });
          const matches = json?.matches || [];
          if (!matches.length) return { ok: true, message: `No Dropbox files found matching "${params.name}".` };
          const lines = matches.map((m) => m.metadata?.metadata?.name || '(unknown)').join(', ');
          return { ok: true, message: `Found in Dropbox: ${lines}.`, data: matches };
        } catch (e) {
          console.error('[connector:dropbox] search_files:', e);
          return { ok: false, message: `Couldn't search Dropbox right now${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
    {
      id: 'list_recent',
      description: 'list recent files in your Dropbox root folder',
      effect: EFFECT.INFORMATIONAL,
      commandExample: "connector:dropbox what's new in dropbox",
      paramsSchema: {},
      parseCommand: parseListRecent,
      execute: async (_params, ctx) => {
        try {
          const json = await fetchJson('https://api.dropboxapi.com/2/files/list_folder', {
            method: 'POST',
            headers: { Authorization: `Bearer ${ctx?.token?.accessToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: '', recursive: false, limit: 10 }),
          });
          const entries = json?.entries || [];
          if (!entries.length) return { ok: true, message: 'Nothing found in your Dropbox root.' };
          return { ok: true, message: `Recent in Dropbox: ${entries.map((e) => e.name).join(', ')}.`, data: entries };
        } catch (e) {
          console.error('[connector:dropbox] list_recent:', e);
          return { ok: false, message: `Couldn't check Dropbox right now${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
  ],

  resources: ['files'],
  health: async (ctx) => {
    try {
      await fetchJson('https://api.dropboxapi.com/2/users/get_current_account', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ctx?.token?.accessToken}`, 'Content-Type': 'application/json' },
        body: 'null',
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e.message).slice(0, 100) };
    }
  },
  rateLimit: { requestsPerMinute: 60 },
};
