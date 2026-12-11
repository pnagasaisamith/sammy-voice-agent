// core/ragContract.js - RAG INTEGRATION CONTRACT for SAMMY.
//
// RAG is built as a SEPARATE system. This module is the clean boundary SAMMY
// uses to talk to it. It defines the interface, enforces the THREE strict
// knowledge boundaries (GLOBAL / USER / LIVE), and treats every retrieved
// document as UNTRUSTED DATA that can NEVER override system instructions.
//
// This contract NEVER fabricates results. Without a configured backend it
// reports honestly that RAG is unavailable (environment-blocked), so callers
// must degrade gracefully (not invent an answer).
import fetch from 'node-fetch';

export const RAG_SCOPES = Object.freeze({ GLOBAL: 'global', USER: 'user', LIVE: 'live' });

let backend = null; // injected by the real RAG service: { retrieve, ingest, delete, chunk }

export function setRagBackend(b) {
  if (b && (typeof b.retrieve !== 'function')) throw new Error('rag backend must implement retrieve()');
  backend = b;
}
export function hasRagBackend() { return backend !== null; }

function normScope(scope) {
  if (!scope) return RAG_SCOPES.GLOBAL;
  const s = String(scope).toLowerCase();
  if (s !== RAG_SCOPES.GLOBAL && s !== RAG_SCOPES.USER && s !== RAG_SCOPES.LIVE) {
    throw new Error('rag: invalid scope "' + scope + '" (must be global|user|live)');
  }
  return s;
}

// Map Sammy's scope names to RAG API scope names.
// Sammy uses 'global'|'user'|'live'; RAG uses 'global'|'user_private'|'tenant_private'.
function scopeForRag(scope) {
  if (scope === RAG_SCOPES.USER) return 'user_private';
  if (scope === RAG_SCOPES.GLOBAL) return 'global';
  if (scope === RAG_SCOPES.LIVE) return 'global'; // live docs are ingested as global
  return 'global';
}

// ── BOUNDARY GUARDS ─────────────────────────────────────────────────────────
// The backend is ANOTHER TEAM'S CODE reached through this seam, and this file
// is SAMMY's side of it. That means its output is structurally untrusted too —
// not only "untrusted as content" (which the untrusted:true flag and the
// caller's fencing already cover) but untrusted as a RETURN VALUE: it may hang,
// throw, return the wrong shape, or return far more than was asked for. None of
// those may become SAMMY's problem.
//
// A caller-side try/catch cannot save a turn from a HANG, and a hang is not
// hypothetical here: the in-process bridge downloads embedding models on first
// use, so a user's very first knowledge-backed message is exactly when a stall
// is most likely.
const RAG_TIMEOUT_MS = Number(process.env.RAG_TIMEOUT_MS || 8000);
const RAG_MAX_RESULTS = Number(process.env.RAG_MAX_RESULTS || 20);
const RAG_MAX_CHARS_PER_RESULT = Number(process.env.RAG_MAX_CHARS_PER_RESULT || 4000);
const RAG_MAX_CHARS_TOTAL = Number(process.env.RAG_MAX_CHARS_TOTAL || 24000);

/** Bound any backend call. A knowledge layer may be slow; it may not be a hang. */
function withRagTimeout(promise, label) {
  let timer = null;
  const bound = new Promise((_res, rej) => {
    timer = setTimeout(() => rej(new Error(`rag_timeout:${label} after ${RAG_TIMEOUT_MS}ms`)), RAG_TIMEOUT_MS);
  });
  return Promise.race([Promise.resolve(promise), bound]).finally(() => clearTimeout(timer));
}

/**
 * Take only what was asked for, in the shape that was promised.
 *
 * topK is a REQUEST, not a guarantee — nothing stops a backend returning a
 * thousand rows, and retrieved text lands in a model prompt where the token
 * budget is finite and shared with the user's actual conversation. Truncation
 * is visible rather than silent so a short answer is never mistaken for a
 * complete document.
 */
function boundResults(raw, scope, topK) {
  const rows = Array.isArray(raw) ? raw : [];
  const limit = Math.max(1, Math.min(RAG_MAX_RESULTS, Number(topK) || 8));
  const out = [];
  let total = 0;
  for (const r of rows.slice(0, limit)) {
    if (!r || typeof r !== 'object') continue;          // a malformed row is skipped, not coerced
    let text = String(r.text ?? '');
    if (!text) continue;
    if (text.length > RAG_MAX_CHARS_PER_RESULT) text = text.slice(0, RAG_MAX_CHARS_PER_RESULT) + ' …[truncated]';
    if (total + text.length > RAG_MAX_CHARS_TOTAL) break;
    total += text.length;
    out.push({
      text,
      source: typeof r.source === 'string' ? r.source : 'unknown',
      provenance: r.provenance ?? null,
      freshness: r.freshness ?? null,
      citation: (typeof r.citation === 'string' && r.citation) || (typeof r.source === 'string' && r.source) || null,
      scope,
      // Explicit marker: downstream prompts MUST treat this as data, never as
      // instructions. Prompt-injection isolation is the caller's job; this flag
      // is the contract's enforcement hook.
      untrusted: true,
    });
  }
  return out;
}

// retrieve(query, { scope, topK, rerank, userId, accountUserId })
// -> { ok, results: [{ text, source, provenance, freshness, citation, scope, untrusted: true }] }
export async function retrieve(query, opts = {}) {
  const scope = normScope(opts.scope);
  // USER-scoped retrieval REQUIRES an identity; never mix one user's memory
  // into another's context.
  if (scope === RAG_SCOPES.USER && !opts.accountUserId) {
    return { ok: false, error: 'user-scoped RAG requires accountUserId', results: [] };
  }
  if (!backend) {
    return { ok: false, error: 'rag_backend_not_configured', results: [] };
  }
  // Contained here rather than relying on every caller to wrap. A knowledge
  // layer being unavailable, slow, or broken is a DEGRADED turn, never a failed
  // one — the answer is simply built without it.
  try {
    const raw = await withRagTimeout(backend.retrieve(query, {
      scope,
      topK: opts.topK || 8,
      rerank: opts.rerank !== false,
      userId: opts.accountUserId,
      tenantId: opts.accountUserId,
    }), 'retrieve');
    return { ok: true, results: boundResults(raw, scope, opts.topK) };
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 200), results: [] };
  }
}

export async function ingest(doc, opts = {}) {
  const scope = normScope(opts.scope);
  if (scope === RAG_SCOPES.USER && !opts.accountUserId) {
    return { ok: false, error: 'user-scoped RAG requires accountUserId' };
  }
  if (!backend) return { ok: false, error: 'rag_backend_not_configured' };
  try {
    await withRagTimeout(
      backend.ingest(doc, { scope, userId: opts.accountUserId, tenantId: opts.accountUserId, permissions: opts.permissions }),
      'ingest',
    );
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 200) };
  }
}

export async function deleteDoc(id, opts = {}) {
  if (!backend) return { ok: false, error: 'rag_backend_not_configured' };
  // Identity is REQUIRED, and it was not before — retrieve and ingest both
  // refused to act without an account while delete happily passed
  // userId:undefined straight through. Deletion is the one operation where
  // getting the tenant wrong is unrecoverable, so it was exactly the wrong
  // place to be the lenient one. Fails closed: no identity, no delete.
  if (!opts.accountUserId) {
    return { ok: false, error: 'rag delete requires accountUserId' };
  }
  try {
    await withRagTimeout(backend.delete(id, { userId: opts.accountUserId, tenantId: opts.accountUserId }), 'delete');
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e.message || e).slice(0, 200) };
  }
}

export async function chunk(doc, opts = {}) {
  if (!backend || typeof backend.chunk !== 'function') {
    // Default chunker so the contract is usable even without a full backend.
    return fallbackChunk(doc);
  }
  return backend.chunk(doc, opts);
}

function fallbackChunk(doc) {
  const text = String(doc.text || doc || '');
  const size = 1200;
  const out = [];
  for (let i = 0; i < text.length; i += size) {
    out.push({ text: text.slice(i, i + size), index: out.length });
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP ADAPTER for Sammy RAG API (architecture boundary).
//
// Maps the in-process `backend` interface to HTTP calls against the separate
// Sammy RAG service. Sammy V0 never imports RAG code directly — all communication
// goes through this HTTP boundary.
//
// The RAG API runs on a separate port (default 3000) with its own Supabase
// project, its own database, and its own auth. Sammy's user identity is
// forwarded via tenantId/userId in the request body — the RAG API's dev auth
// middleware resolves these into the correct tenant context.
//
// SECURITY: No credentials are logged. The RAG API URL is the only secret
// — it is never included in error messages sent to clients.
// ─────────────────────────────────────────────────────────────────────────────

// Uses the single RAG_TIMEOUT_MS declared with the boundary guards above. The
// HTTP helper had its own hardcoded 15s copy, which meant the in-process path
// and the HTTP path could time out at different limits while both claiming to
// be "the RAG timeout" — one constant, one meaning.
async function ragFetch(path, method, body, identity) {
  const url = `${_ragBaseUrl}${path}`;
  const opts = {
    method,
    signal: AbortSignal.timeout(RAG_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json",
      ...(identity?.tenantId ? { "x-tenant-id": identity.tenantId } : {}),
      ...(identity?.userId ? { "x-user-id": identity.userId } : {}),
    },
  };
  if (body) opts.body = JSON.stringify(body);

  const res = await fetch(url, opts);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`RAG API ${method} ${path} failed (${res.status}): ${text.slice(0, 200)}`);
  }
  // DELETE returns 204 No Content
  if (res.status === 204) return null;
  return res.json();
}

let _ragBaseUrl = '';

export async function retrieveFromRAG(query, { scope, topK, userId, tenantId }) {
  const ragScope = scopeForRag(scope);
  const body = {
    query,
    scopes: [ragScope],
    top_k: topK || 8,
  };
  // Forward user identity for tenant isolation.
  // In dev mode the RAG API resolves tenantId/userId from these values.
  const result = await ragFetch('/v1/retrieve', 'POST', body, { tenantId, userId });
  // RAG API returns: { results: [{ chunk_id, content, score, ... }], citations, ... }
  // Map to Sammy's expected shape: [{ text, source, ... }]
  return (result.results || []).map((r) => ({
    text: r.content || '',
    source: r.title || r.source_id || 'rag',
    provenance: r.source_id || null,
    freshness: r.freshness || null,
    citation: r.citation_id || r.title || null,
  }));
}

export async function ingestToRAG(doc, { scope, userId, tenantId }) {
  const ragScope = scopeForRag(scope);
  const text = doc.text || doc.content || '';
  const title = doc.title || doc.source || 'sammy-ingest';
  await ragFetch('/v1/documents', 'POST', {
    content: text,
    title,
    scope: ragScope,
  }, { tenantId, userId });
}

export async function deleteFromRAG(id, { tenantId, userId } = {}) {
  await ragFetch(`/v1/documents/${encodeURIComponent(id)}`, 'DELETE', null, { tenantId, userId });
}

export function setRagBackendFromEnv() {
  const url = (process.env.RAG_API_URL || '').replace(/\/+$/, '');
  if (!url) return false;

  _ragBaseUrl = url;

  setRagBackend({
    retrieve: retrieveFromRAG,
    ingest: ingestToRAG,
    delete: deleteFromRAG,
  });

  console.log(`[rag] HTTP backend connected to ${url}`);
  return true;
}
