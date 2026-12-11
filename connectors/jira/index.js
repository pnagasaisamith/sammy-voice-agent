// ── Jira connector — real Atlassian OAuth2 (3LO) + REST API v3 ──────────────
// Two real Atlassian-specific quirks, both required to actually work:
//  1. `offline_access` scope is REQUIRED to get a refresh_token at all — an
//     Atlassian-documented requirement, not optional the way it might be
//     elsewhere.
//  2. The OAuth token response never tells you WHICH Jira site (cloud
//     instance) was authorized — you must separately call
//     accessible-resources to get a real cloudId, then prefix every other
//     API call with it. There is no way around this extra round-trip.
import { EFFECT } from '../../core/risk.js';
import { connectorErrorDetail } from '../errors.js';

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON body, leave null */ }
  if (!res.ok) throw new Error(`request failed (${res.status}${json?.message ? `: ${json.message}` : ''})`);
  return json;
}

// Real Atlassian requirement — the token alone doesn't identify a site.
// If zero sites: nothing this token can reach, fail honestly. If multiple:
// use the first and say so in the reply (asking every single call which
// site would be worse friction than the rare multi-site case getting it
// "probably right" — documented tradeoff, not silently assumed).
export async function getCloudId(accessToken) {
  const sites = await fetchJson('https://api.atlassian.com/oauth/token/accessible-resources', {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
  });
  if (!Array.isArray(sites) || !sites.length) return null;
  return { id: sites[0].id, multiple: sites.length > 1, name: sites[0].name };
}

const PROJECT_KEY_RE = /^[A-Z][A-Z0-9]{1,9}$/;

function parseCreateIssue(text) {
  const m = String(text || '').match(/^create\s+jira\s+issue\s+(.+?)\s+in\s+([A-Z][A-Z0-9]{1,9})$/);
  if (!m) return null;
  const summary = m[1].trim();
  const projectKey = m[2];
  if (!summary || !PROJECT_KEY_RE.test(projectKey)) return null;
  return { summary, projectKey, summaryText: `"${summary}" in ${projectKey}` };
}

function parseListIssues(text) {
  const t = String(text || '').trim();
  if (/^(list\s+my\s+jira\s+issues|what'?s\s+assigned\s+to\s+me\s+in\s+jira)\??$/i.test(t)) return {};
  return null;
}

export default {
  id: 'jira',
  name: 'Jira',
  version: '1.0.0',
  authType: 'oauth2',

  oauth: {
    authorizeUrl: 'https://auth.atlassian.com/authorize',
    tokenUrl: 'https://auth.atlassian.com/oauth/token',
    clientIdEnv: 'JIRA_CLIENT_ID',
    clientSecretEnv: 'JIRA_CLIENT_SECRET',
    scopes: ['read:jira-work', 'write:jira-work', 'offline_access'],
  },

  capabilities: ['create_issue', 'list_issues'],

  actions: [
    {
      id: 'create_issue',
      description: 'create a real Jira issue in a project',
      effect: EFFECT.LOCAL_REVERSIBLE,
      commandExample: 'connector:jira create jira issue <summary> in <PROJECT_KEY>',
      paramsSchema: { summary: 'string', projectKey: 'string' },
      parseCommand: parseCreateIssue,
      execute: async (params, ctx) => {
        try {
          const token = ctx?.token?.accessToken;
          const site = await getCloudId(token);
          if (!site) return { ok: false, message: "I couldn't find a Jira site you've authorized — reconnect Jira." };
          const json = await fetchJson(`https://api.atlassian.com/ex/jira/${site.id}/rest/api/3/issue`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ fields: { project: { key: params.projectKey }, summary: params.summary, issuetype: { name: 'Task' } } }),
          });
          const note = site.multiple ? ` (used ${site.name} — you have more than one Jira site connected)` : '';
          return { ok: true, message: `Created Jira issue ${json?.key || ''} in ${params.projectKey}${note}.`.trim() };
        } catch (e) {
          console.error('[connector:jira] create_issue:', e);
          return { ok: false, message: `Couldn't create that Jira issue${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
    {
      id: 'list_issues',
      description: 'list Jira issues assigned to you',
      effect: EFFECT.INFORMATIONAL,
      commandExample: "connector:jira list my jira issues",
      paramsSchema: {},
      parseCommand: parseListIssues,
      execute: async (_params, ctx) => {
        try {
          const token = ctx?.token?.accessToken;
          const site = await getCloudId(token);
          if (!site) return { ok: false, message: "I couldn't find a Jira site you've authorized — reconnect Jira." };
          const jql = encodeURIComponent('assignee=currentUser() AND resolution=Unresolved');
          const json = await fetchJson(`https://api.atlassian.com/ex/jira/${site.id}/rest/api/3/search?jql=${jql}&maxResults=10`, {
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
          });
          const issues = json?.issues || [];
          if (!issues.length) return { ok: true, message: 'Nothing assigned to you in Jira right now.' };
          const lines = issues.map((i) => `${i.key} ${i.fields?.summary || ''}`).join('; ');
          return { ok: true, message: `Assigned to you in Jira: ${lines}.`, data: issues };
        } catch (e) {
          console.error('[connector:jira] list_issues:', e);
          return { ok: false, message: `Couldn't check your Jira issues right now${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
  ],

  resources: ['issues'],
  health: async (ctx) => {
    try {
      const token = ctx?.token?.accessToken;
      if (!token) return { ok: false, error: 'no token' };
      const site = await getCloudId(token);
      return { ok: !!site };
    } catch (e) {
      return { ok: false, error: String(e.message || e).slice(0, 100) };
    }
  },
  rateLimit: { requestsPerMinute: 60 },
};
