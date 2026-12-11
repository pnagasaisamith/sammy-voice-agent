// ── Linear connector — real Linear OAuth2 + GraphQL API ─────────────────────
// Linear's API is GraphQL-only (one POST endpoint, not REST) — every action
// below sends a query/mutation to the same URL. Linear's Authorization
// header does NOT use the "Bearer " prefix — a real, documented Linear API
// quirk (raw token only) — get this right or every call 401s.
import { EFFECT } from '../../core/risk.js';
import { connectorErrorDetail } from '../errors.js';

const GRAPHQL_URL = 'https://api.linear.app/graphql';

async function gql(token, query, variables = {}) {
  const res = await fetch(GRAPHQL_URL, {
    method: 'POST',
    headers: { Authorization: token, 'Content-Type': 'application/json' }, // NOT "Bearer <token>" — Linear wants the raw token
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || json?.errors?.length) {
    throw new Error(`request failed${json?.errors?.[0]?.message ? `: ${json.errors[0].message}` : ` (${res.status})`}`);
  }
  return json?.data;
}

function parseCreateIssue(text) {
  const t = String(text || '');
  let m = t.match(/^create\s+linear\s+issue\s+(.+?)(?:\s+in\s+(.+))?$/i);
  if (!m) m = t.match(/^add\s+a?\s*linear\s+task\s+(.+?)(?:\s+in\s+(.+))?$/i);
  if (!m || !m[1]?.trim()) return null;
  return { title: m[1].trim(), teamName: m[2]?.trim() || null, summary: m[1].trim() };
}

function parseListIssues(text) {
  const t = String(text || '').trim();
  if (/^(list\s+my\s+linear\s+issues|what'?s\s+assigned\s+to\s+me\s+in\s+linear)\??$/i.test(t)) return {};
  return null;
}

// Resolve a team NAME (what a user would say) to Linear's real team ID
// (what the API actually requires). Returns null (never guesses) if the
// named team isn't found, or if no team was given and there's more than one.
async function resolveTeamId(token, teamName) {
  const data = await gql(token, `query { teams { nodes { id name } } }`);
  const teams = data?.teams?.nodes || [];
  if (!teams.length) return null;
  if (teamName) {
    const match = teams.find((t) => t.name.toLowerCase() === teamName.toLowerCase());
    return match?.id || null;
  }
  return teams.length === 1 ? teams[0].id : null; // ambiguous with no name given — don't guess
}

export default {
  id: 'linear',
  name: 'Linear',
  version: '1.0.0',
  authType: 'oauth2',

  oauth: {
    authorizeUrl: 'https://linear.app/oauth/authorize',
    tokenUrl: 'https://api.linear.app/oauth/token',
    clientIdEnv: 'LINEAR_CLIENT_ID',
    clientSecretEnv: 'LINEAR_CLIENT_SECRET',
    scopes: ['read', 'write'],
  },

  capabilities: ['create_issue', 'list_issues'],

  actions: [
    {
      id: 'create_issue',
      description: 'create a real Linear issue/task',
      effect: EFFECT.LOCAL_REVERSIBLE,
      commandExample: 'connector:linear create linear issue <title> [in <team>]',
      paramsSchema: { title: 'string', teamName: 'string?' },
      parseCommand: parseCreateIssue,
      execute: async (params, ctx) => {
        try {
          const token = ctx?.token?.accessToken;
          const teamId = await resolveTeamId(token, params.teamName);
          if (!teamId) {
            return { ok: false, message: params.teamName
              ? `Couldn't find a Linear team called "${params.teamName}" — check the exact team name.`
              : `You have more than one Linear team — say which one, e.g. "create linear issue X in Engineering".` };
          }
          const data = await gql(token, `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id title url } } }`, {
            input: { title: params.title, teamId },
          });
          if (!data?.issueCreate?.success) return { ok: false, message: 'Linear rejected that issue creation.' };
          return { ok: true, message: `Created Linear issue "${params.title}": ${data.issueCreate.issue?.url || ''}`.trim() };
        } catch (e) {
          console.error('[connector:linear] create_issue:', e);
          return { ok: false, message: `Couldn't create that Linear issue${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
    {
      id: 'list_issues',
      description: 'list issues assigned to you in Linear',
      effect: EFFECT.INFORMATIONAL,
      commandExample: "connector:linear list my linear issues",
      paramsSchema: {},
      parseCommand: parseListIssues,
      execute: async (_params, ctx) => {
        try {
          const data = await gql(ctx?.token?.accessToken, `query { viewer { assignedIssues(first: 10) { nodes { title state { name } url } } } }`);
          const issues = data?.viewer?.assignedIssues?.nodes || [];
          if (!issues.length) return { ok: true, message: 'Nothing assigned to you in Linear right now.' };
          const lines = issues.map((i) => `${i.title} (${i.state?.name || 'unknown'})`).join('; ');
          return { ok: true, message: `Assigned to you in Linear: ${lines}.`, data: issues };
        } catch (e) {
          console.error('[connector:linear] list_issues:', e);
          return { ok: false, message: `Couldn't check your Linear issues right now${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
  ],

  resources: ['issues'],
  health: async (ctx) => {
    try {
      const token = ctx?.token?.accessToken;
      if (!token) return { ok: false, error: 'no token' };
      const data = await gql(token, `{ viewer { id } }`);
      return { ok: !!data?.viewer?.id };
    } catch (e) {
      return { ok: false, error: String(e.message || e).slice(0, 100) };
    }
  },
  rateLimit: { requestsPerMinute: 60 },
};
