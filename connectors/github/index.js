// ── GitHub connector — real GitHub OAuth2 + REST API ─────────────────────────
// GitHub's standard OAuth App flow (not the newer device flow) does NOT
// support PKCE — usePKCE:false tells connectors/oauth.js's buildAuthorizeUrl
// to skip sending code_challenge params GitHub wouldn't recognize.
// GitHub REQUIRES a User-Agent header on every API request (unauthenticated
// OR authenticated) — already discovered and documented live in this
// codebase's live/githubSource.js; reusing that exact lesson here.
import { EFFECT } from '../../core/risk.js';
import { connectorErrorDetail } from '../errors.js';

const UA = 'sammy-v0-connector';

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, { ...opts, headers: { ...opts.headers, 'User-Agent': UA } });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON body, leave null */ }
  if (!res.ok) throw new Error(`request failed (${res.status}${json?.message ? `: ${json.message}` : ''})`);
  return json;
}

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

function parseCreateIssue(text) {
  const t = String(text || '');
  let m = t.match(/^create\s+issue\s+(.+?)\s+in\s+(\S+)$/i);
  if (!m) m = t.match(/^open\s+a?\s*github\s+issue\s+(.+?)\s+on\s+(\S+)$/i);
  if (!m) return null;
  const title = m[1].trim();
  const repo = m[2].trim();
  if (!title || !REPO_RE.test(repo)) return null; // never guess a malformed/missing repo
  return { title, repo, summary: `"${title}" on ${repo}` };
}

function parseListIssues(text) {
  const t = String(text || '');
  let m = t.match(/^list\s+issues\s+in\s+(\S+)$/i);
  if (!m) m = t.match(/^what\s+issues\s+are\s+open\s+on\s+(\S+)\??$/i);
  if (!m) return null;
  const repo = m[1].trim();
  if (!REPO_RE.test(repo)) return null;
  return { repo, summary: repo };
}

export default {
  id: 'github',
  name: 'GitHub',
  version: '1.0.0',
  authType: 'oauth2',

  oauth: {
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    clientIdEnv: 'GITHUB_CLIENT_ID',
    clientSecretEnv: 'GITHUB_CLIENT_SECRET',
    scopes: ['repo', 'read:user'],
    usePKCE: false, // GitHub's classic OAuth App flow doesn't support PKCE
  },

  capabilities: ['create_issue', 'list_issues'],

  actions: [
    {
      id: 'create_issue',
      description: 'open a real GitHub issue on a repo you have access to',
      effect: EFFECT.LOCAL_REVERSIBLE, // your own repo, easily closed — not a message to a stranger
      commandExample: 'connector:github create issue <title> in <owner/repo>',
      paramsSchema: { title: 'string', repo: 'string' },
      parseCommand: parseCreateIssue,
      execute: async (params, ctx) => {
        try {
          const json = await fetchJson(`https://api.github.com/repos/${params.repo}/issues`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${ctx?.token?.accessToken}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: params.title, body: '' }),
          });
          return { ok: true, message: `Opened issue "${params.title}" on ${params.repo}: ${json?.html_url || ''}`.trim() };
        } catch (e) {
          console.error('[connector:github] create_issue:', e);
          return { ok: false, message: `Couldn't create that issue${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
    {
      id: 'list_issues',
      description: 'list open issues on a GitHub repo',
      effect: EFFECT.INFORMATIONAL,
      commandExample: 'connector:github list issues in <owner/repo>',
      paramsSchema: { repo: 'string' },
      parseCommand: parseListIssues,
      execute: async (params, ctx) => {
        try {
          const json = await fetchJson(`https://api.github.com/repos/${params.repo}/issues?state=open&per_page=10`, {
            headers: { Authorization: `Bearer ${ctx?.token?.accessToken}`, Accept: 'application/vnd.github+json' },
          });
          const issues = (json || []).filter((i) => !i.pull_request); // GitHub's issues endpoint also returns PRs — filter those out honestly
          if (!issues.length) return { ok: true, message: `No open issues on ${params.repo}.` };
          const lines = issues.map((i) => `#${i.number} ${i.title}`).join('; ');
          return { ok: true, message: `Open issues on ${params.repo}: ${lines}.`, data: issues };
        } catch (e) {
          console.error('[connector:github] list_issues:', e);
          return { ok: false, message: `Couldn't list those issues${connectorErrorDetail(e) ? ` (${connectorErrorDetail(e)})` : ''} — want me to try again?` };
        }
      },
    },
  ],

  resources: ['issues'],
  health: async (ctx) => {
    try {
      await fetchJson('https://api.github.com/user', {
        headers: { Authorization: `Bearer ${ctx?.token?.accessToken}`, Accept: 'application/vnd.github+json' },
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e.message).slice(0, 100) };
    }
  },
  rateLimit: { requestsPerMinute: 60 },
};
