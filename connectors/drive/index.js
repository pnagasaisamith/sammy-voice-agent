// ── Google Drive connector — real Google OAuth2 + Drive REST API ────────────
// Shares Google's identity platform with connectors/gmail and
// connectors/calendar (same GOOGLE_CLIENT_ID/SECRET, connector-specific
// scope). Deliberately requests only the read-only Drive scope — this pass
// doesn't need write access, minimizing requested scope to what's actually
// used (real OAuth best practice). See connectors/oauth.js for the fully
// generic authorize/callback/refresh flow this manifest's `oauth` block drives.
import { EFFECT } from '../../core/risk.js';
import { connectorErrorDetail } from '../errors.js';

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON body, leave null */ }
  if (!res.ok) throw new Error(`request failed (${res.status}${json?.error?.message ? `: ${json.error.message}` : ''})`);
  return json;
}

function parseSearchFiles(text) {
  const t = String(text || '');
  let m = t.match(/^find\s+(.+?)\s+in\s+drive$/i);
  if (!m) m = t.match(/^search\s+drive\s+for\s+(.+)$/i);
  if (!m || !m[1]?.trim()) return null;
  const name = m[1].trim();
  return { name, summary: `"${name}"` };
}

// Escape a user-supplied search term per Drive API's `q` query syntax
// (single-quoted string literal): backslash-escape backslashes first, then
// single quotes. Extracted so it's directly testable without a live request.
export function escapeDriveQueryTerm(term) {
  return String(term).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export default {
  id: 'drive',
  name: 'Google Drive',
  version: '1.0.0',
  authType: 'oauth2',

  oauth: {
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    clientIdEnv: 'GOOGLE_CLIENT_ID',
    clientSecretEnv: 'GOOGLE_CLIENT_SECRET',
    scopes: ['https://www.googleapis.com/auth/drive.readonly'],
  },

  capabilities: ['search_files'],

  actions: [
    {
      id: 'search_files',
      description: 'search your Google Drive for a file by name',
      effect: EFFECT.INFORMATIONAL,
      commandExample: 'connector:drive find <name> in drive',
      paramsSchema: { name: 'string' },
      parseCommand: parseSearchFiles,
      execute: async (params, ctx) => {
        try {
          const q = `name contains '${escapeDriveQueryTerm(params.name)}'`;
          const url = new URL('https://www.googleapis.com/drive/v3/files');
          url.searchParams.set('q', q);
          url.searchParams.set('pageSize', '10');
          url.searchParams.set('fields', 'files(id,name,webViewLink,modifiedTime)');
          const json = await fetchJson(url.toString(), { headers: { Authorization: `Bearer ${ctx?.token?.accessToken}` } });
          const files = json?.files || [];
          if (!files.length) return { ok: true, message: `No files found matching "${params.name}".` };
          const lines = files.map((f) => `${f.name} (${f.webViewLink})`).join('; ');
          return { ok: true, message: `Found in Drive: ${lines}.`, data: files };
        } catch (e) {
          console.error('[connector:drive] search_files:', e);
          return { ok: false, message: `Couldn't search Drive right now${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
  ],

  resources: ['files'],

  health: async (ctx) => {
    try {
      await fetchJson('https://www.googleapis.com/drive/v3/about?fields=user', {
        headers: { Authorization: `Bearer ${ctx?.token?.accessToken}` },
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e.message).slice(0, 100) };
    }
  },

  rateLimit: { requestsPerMinute: 60 },
};
