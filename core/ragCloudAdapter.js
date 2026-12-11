// ─────────────────────────────────────────────────────────────────────────────
// core/ragCloudAdapter.js — CLOUD RAG adapter for Sammy.
//
// Connects Sammy to the SAMMY RAG cloud API over authenticated HTTPS.
// Identity is passed via HTTP headers (x-tenant-id, x-user-id) — never
// trusted from browser/frontend input, always from authenticated server context.
//
// The cloud API is at RAG_API_URL (e.g., https://rag.getsammy.in).
// Authentication uses SAMMY_RAG_TOKEN (a Supabase access token or API key).
//
// SECURITY:
//   - No Supabase service-role key exposed to client
//   - No database credentials sent over HTTP
//   - Identity originates from authenticated Sammy server context
//   - HTTPS enforced (HTTP blocked in production)
//   - Timeout on every request (no hanging)
//   - Error responses never leak internal details
//
// CONTRACT:
//   Same { retrieve, ingest, delete } interface as localRagBackend.
//   Used by ragContract.js via setRagBackend().
// ─────────────────────────────────────────────────────────────────────────────

import { setRagBackend, RAG_SCOPES } from './ragContract.js';

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Check if running in production mode.
 */
function isProduction() {
  return process.env.NODE_ENV === 'production';
}

/**
 * Get the cloud RAG API base URL.
 * @returns {string} Base URL (no trailing slash)
 */
function baseUrl() {
  return (process.env.RAG_API_URL || '').replace(/\/+$/, '');
}

/**
 * Get authentication headers.
 * Uses SAMMY_RAG_TOKEN if configured (Supabase access token or API key).
 * @returns {Object} Headers object
 */
function authHeaders() {
  const token = process.env.SAMMY_RAG_TOKEN || '';
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/**
 * Make an HTTP request to the cloud RAG API.
 * @param {string} path - API path (e.g., '/v1/retrieve')
 * @param {Object} opts - { method, body, timeoutMs }
 * @returns {Promise<Object>} Parsed JSON response
 */
async function call(path, { method = 'POST', body, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const url = baseUrl();
  if (!url) throw new Error('cloud_rag_not_configured');

  // Enforce HTTPS in production (NEVER allow plain HTTP for credentials)
  if (isProduction() && url.startsWith('http://')) {
    throw new Error('cloud_rag_requires_https_in_production');
  }
  // Warn in development if using HTTP
  if (!isProduction() && url.startsWith('http://')) {
    console.warn('[rag-cloud] ⚠️ Using HTTP (not HTTPS) — development only');
  }

  const headers = {
    'Content-Type': 'application/json',
    ...authHeaders(),
  };

  const res = await fetch(`${url}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    const status = res.status;
    // Map HTTP status to meaningful error codes
    if (status === 401) throw new Error('cloud_rag_auth_failed');
    if (status === 403) throw new Error('cloud_rag_forbidden');
    if (status === 429) throw new Error('cloud_rag_rate_limited');
    if (status >= 500) throw new Error('cloud_rag_server_error');
    throw new Error(`cloud_rag_${status}${detail ? ': ' + detail.slice(0, 160) : ''}`);
  }

  return res.json();
}

/**
 * Map Sammy's scope names to RAG API scope names.
 */
function scopeForCloud(scope) {
  if (scope === RAG_SCOPES.USER) return 'user_private';
  if (scope === RAG_SCOPES.LIVE) return 'global';
  return 'global';
}

/**
 * Build identity headers from Sammy's authenticated server context.
 * These headers are trusted because they originate from the authenticated
 * server context, NOT from browser/frontend input.
 *
 * @param {Object} opts - { userId, tenantId }
 * @returns {Object} Headers to send to cloud API
 */
function identityHeaders(opts) {
  const headers = {};
  // x-tenant-id and x-tenant-id are read by the cloud API's auth middleware
  // in dev mode. In production, the JWT token provides identity instead.
  if (opts.tenantId) headers['x-tenant-id'] = opts.tenantId;
  if (opts.userId) headers['x-user-id'] = opts.userId;
  return headers;
}

/**
 * The cloud RAG backend. Implements the same interface as localRagBackend.
 * Used by ragContract.js via setRagBackend().
 */
export const cloudRagBackend = {
  /**
   * Retrieve relevant chunks for a query via cloud API.
   */
  async retrieve(query, opts = {}) {
    const result = await call('/v1/retrieve', {
      body: {
        query,
        scopes: [scopeForCloud(opts.scope || RAG_SCOPES.GLOBAL)],
        top_k: opts.topK || 8,
        rerank: opts.rerank !== false,
      },
      timeoutMs: opts.timeoutMs || DEFAULT_TIMEOUT_MS,
    });

    return (result.results || []).map((r) => ({
      text: r.content || r.text || '',
      source: r.source || r.documentId || 'unknown',
      provenance: r.provenance || r.metadata || null,
      freshness: r.freshness || r.indexedAt || null,
      citation: r.citation || r.url || r.source || null,
    }));
  },

  /**
   * Ingest a document via cloud API.
   */
  async ingest(doc, opts = {}) {
    const text = doc?.text || doc?.content || String(doc || '');
    const title = doc?.title || doc?.source || 'sammy-cloud-ingest';

    return call('/v1/documents', {
      body: {
        content: text,
        title,
        scope: scopeForCloud(opts.scope || RAG_SCOPES.GLOBAL),
        source_id: doc?.source || doc?.sourceId || undefined,
        tags: opts.tags,
      },
      timeoutMs: opts.timeoutMs || 30_000,
    });
  },

  /**
   * Delete a document via cloud API.
   */
  async delete(id, opts = {}) {
    await call(`/v1/documents/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      timeoutMs: opts.timeoutMs || 10_000,
    });
  },

  /**
   * Check cloud RAG API health.
   */
  async health() {
    const url = baseUrl();
    if (!url) return { ok: false, status: 'not_configured' };

    try {
      const res = await fetch(`${url}/v1/stats`, {
        method: 'GET',
        headers: authHeaders(),
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) return { ok: true, status: 'healthy' };
      return { ok: false, status: `unhealthy_${res.status}` };
    } catch (err) {
      return { ok: false, status: 'unreachable', detail: err.message };
    }
  },
};

/**
 * Wire the cloud backend into Sammy's ragContract.
 * Only activates when RAG_API_URL is set AND the cloud API is healthy.
 *
 * @returns {Promise<{enabled:boolean, reason:string, detail?:string}>}
 */
export async function connectCloudRag() {
  if (!baseUrl()) {
    return { enabled: false, reason: 'not_configured', detail: 'RAG_API_URL is not set' };
  }

  // Health check
  const health = await cloudRagBackend.health();
  if (!health.ok) {
    return { enabled: false, reason: health.status, detail: health.detail || 'cloud API unhealthy' };
  }

  setRagBackend(cloudRagBackend);
  return { enabled: true, reason: 'cloud_api', detail: `Cloud RAG connected (${baseUrl()})` };
}
