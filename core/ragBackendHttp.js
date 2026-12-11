// 🚫 SUPERSEDED (ledger 2026-08-25): ragBridge.js + ragCloudAdapter.js replaced this adapter; no live importers.
// ─────────────────────────────────────────────────────────────────────────────
// core/ragBackendHttp.js — the adapter from Sammy to the SAMMY RAG service.
//
// ── WHY THIS IS OFF BY DEFAULT ──────────────────────────────────────────────
//
// The RAG service is a separate project with its OWN readiness gate, and that
// gate is currently CLOSED. Its docs/INTEGRATION.md states plainly:
//
//     "Status: NOT READY (honest gate)
//      - [ ] Live Supabase persistence (no project credentials available)
//      - [ ] Database-level RLS enforcement verified against live DB
//      - [ ] Multi-instance rate limiting (Redis backing)
//      Do not wire Sammy to this service until those boxes are checked."
//
// Two of those three unchecked boxes are TENANT-ISOLATION guarantees. Wiring a
// multi-user personal-knowledge store before its isolation is verified against
// a live database is precisely the cross-tenant retrieval failure the security
// model exists to prevent — one user's private documents surfacing in another
// user's context. So this adapter is built, tested against the contract, and
// deliberately NOT enabled: it activates only when SAMMY_RAG_URL is explicitly
// set AND the service reports healthy.
//
// That is the honest position. The seam is finished on Sammy's side; the
// blocker is external, specific, and owned by the other project.
//
// ── WHAT IT IMPLEMENTS ──────────────────────────────────────────────────────
//
// The stable RAGClient surface the service publishes, shaped to the backend
// interface core/ragContract.js expects. Sammy depends on the CONTRACT only —
// never on pgvector internals, BM25, the embedding provider, the reranker or
// the crawler — exactly as that project requires.
// ─────────────────────────────────────────────────────────────────────────────
import { setRagBackend, RAG_SCOPES } from './ragContract.js';

const DEFAULT_TIMEOUT_MS = 10_000;

function baseUrl() {
  return (process.env.SAMMY_RAG_URL || '').replace(/\/+$/, '');
}

function authHeaders() {
  const token = process.env.SAMMY_RAG_TOKEN || '';
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function call(path, { method = 'POST', body, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const url = baseUrl();
  if (!url) throw new Error('rag_not_configured');
  const res = await fetch(`${url}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`rag_${res.status}${detail ? ': ' + detail.slice(0, 160) : ''}`);
  }
  return res.json();
}

// Sammy's three scopes → the service's own scope vocabulary. Kept as an
// explicit mapping rather than passing Sammy's strings through, so a change on
// either side is a one-line edit here instead of a silent mismatch.
function scopeToService(scope) {
  if (scope === RAG_SCOPES.USER) return 'user_private';
  if (scope === RAG_SCOPES.LIVE) return 'live_web';
  return 'global';
}

export const httpRagBackend = {
  async retrieve(query, opts = {}) {
    const data = await call('/v1/retrieve', {
      body: {
        query,
        tenantId: opts.userId || 'anonymous',
        userId: opts.userId || null,
        scopes: [scopeToService(opts.scope)],
        topK: opts.topK || 8,
        rerank: opts.rerank !== false,
      },
    });
    // Normalise to the shape ragContract.retrieve() maps over. Anything the
    // service does not supply stays null rather than being invented — a
    // fabricated citation is worse than an absent one.
    return (data?.results || []).map((r) => ({
      text: r.text ?? r.content ?? '',
      source: r.source ?? r.documentId ?? 'unknown',
      provenance: r.provenance ?? r.metadata ?? null,
      freshness: r.freshness ?? r.indexedAt ?? null,
      citation: r.citation ?? r.url ?? r.source ?? null,
    }));
  },

  async ingest(doc, opts = {}) {
    const isMemory = opts.scope === RAG_SCOPES.USER && doc?.kind === 'memory';
    const path = isMemory ? '/v1/memory' : '/v1/documents';
    return call(path, {
      body: {
        tenantId: opts.userId || 'anonymous',
        userId: opts.userId || null,
        scope: scopeToService(opts.scope),
        text: doc?.text ?? String(doc ?? ''),
        title: doc?.title ?? null,
        metadata: doc?.metadata ?? null,
      },
    });
  },

  async delete(id, opts = {}) {
    return call(`/v1/documents/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      body: { tenantId: opts.userId || 'anonymous', userId: opts.userId || null },
    });
  },

  async health() {
    return call('/v1/health', { method: 'GET', timeoutMs: 3000 });
  },
};

/**
 * Wire the HTTP backend into the contract — but only when it is genuinely
 * configured AND genuinely answering. Returns a status object rather than
 * throwing, so a Sammy install with no RAG service boots normally and simply
 * has no retrieval, which is the correct degraded state.
 *
 * @returns {Promise<{enabled:boolean, reason:string, detail?:string}>}
 */
export async function connectRagBackend() {
  if (!baseUrl()) {
    return { enabled: false, reason: 'not_configured', detail: 'SAMMY_RAG_URL is not set' };
  }
  // Opt-in even when a URL exists. The service's own integration gate is still
  // open on two tenant-isolation items, so pointing at it must be a deliberate
  // act, never something that happens because an env var was left set.
  if (process.env.SAMMY_RAG_ENABLED !== '1') {
    return {
      enabled: false,
      reason: 'gate_closed',
      detail: 'SAMMY_RAG_ENABLED is not 1 — the RAG service\'s own integration gate lists live RLS enforcement as unverified',
    };
  }
  try {
    const h = await httpRagBackend.health();
    if (!h || h.ok === false || h.status === 'error') {
      return { enabled: false, reason: 'unhealthy', detail: JSON.stringify(h).slice(0, 160) };
    }
  } catch (e) {
    return { enabled: false, reason: 'unreachable', detail: String(e.message).slice(0, 160) };
  }
  setRagBackend(httpRagBackend);
  return { enabled: true, reason: 'connected' };
}
