// ─────────────────────────────────────────────────────────────────────────────
// core/ragBridge.js — IN-PROCESS RAG adapter for Sammy.
//
// This replaces the HTTP adapter (ragBackendHttp.js) with a direct in-process
// connection to the sammy-rag library. The RAG engine runs inside Sammy's own
// Node.js process — no separate server, no port 3000, no Docker, no PostgreSQL.
//
// MODE SELECTION:
//   - CLOUD MODE: RAG_API_URL is set → use HTTP adapter (ragBackendHttp.js)
//   - LOCAL MODE: no RAG_API_URL → use in-process RAG engine (this file)
//
// The bridge implements the same { retrieve, ingest, delete } interface that
// core/ragContract.js expects. Sammy's existing code path is unchanged:
//
//   server.js → ragContract.js → ragBridge.js → RAGService (in-process)
//
// SECURITY:
//   - Only the RAGClient interface is used; no raw SQL, no pgvector, no RLS internals
//   - Local data stays on the user's machine (no cloud upload)
//   - Tenant/user isolation is enforced by the RAG engine's authorization filters
//   - Path traversal: FilePersistence validates paths internally
//   - Malicious documents: ingestion pipeline scans for injection patterns
//
// STORAGE:
//   - Data persists to SAMMY_RAG_DATA_FILE (default: ~/.sammy/rag-data.json)
//   - Atomic JSON snapshot via FilePersistence (corrupt files quarantined)
//   - Models downloaded on first use, cached in @xenova/transformers cache dir
// ─────────────────────────────────────────────────────────────────────────────

import path from 'path';
import os from 'os';
import { setRagBackend, RAG_SCOPES } from './ragContract.js';

// Lazy-loaded RAG runtime (created on first use, not at import time)
let _runtime = null;
let _initPromise = null;

/**
 * Resolve the default data file path for local persistence.
 * Uses ~/.sammy/rag-data.json on all platforms.
 */
function defaultDataFile() {
  const home = os.homedir();
  return path.join(home, '.sammy', 'rag-data.json');
}

/**
 * Map Sammy's scope names to RAG engine scope names.
 * Sammy: global | user | live
 * RAG:   global | user_private
 */
function scopeForRag(scope) {
  if (scope === RAG_SCOPES.USER) return 'user_private';
  if (scope === RAG_SCOPES.GLOBAL) return 'global';
  if (scope === RAG_SCOPES.LIVE) return 'global';
  return 'global';
}

/**
 * Get or create the RAG runtime singleton.
 * First call initializes the engine (may download models on first use).
 */
async function getRuntime() {
  if (_runtime) return _runtime;
  if (_initPromise) return _initPromise;

  _initPromise = (async () => {
    // Configure for local mode if not already set
    if (!process.env.VECTOR_BACKEND) process.env.VECTOR_BACKEND = 'local';
    if (!process.env.SAMMY_RAG_DATA_FILE) process.env.SAMMY_RAG_DATA_FILE = defaultDataFile();
    // Suppress RAG API logging in local mode (Sammy has its own logging)
    if (!process.env.LOG_LEVEL) process.env.LOG_LEVEL = 'warn';

    const { createRAGRuntime } = await import('sammy-rag/rag/runtime.js');
    _runtime = await createRAGRuntime();
    console.log(`[rag] Local engine active (backend=${_runtime.backend}, persistence=${_runtime.persistenceEnabled})`);
    return _runtime;
  })();

  try {
    return await _initPromise;
  } catch (err) {
    _initPromise = null;
    _runtime = null;
    throw err;
  }
}

/**
 * The in-process RAG backend. Implements the same interface that
 * ragContract.js's setRagBackend() expects: { retrieve, ingest, delete }.
 */
const localRagBackend = {
  /**
   * Retrieve relevant chunks for a query.
   * @param {string} query
   * @param {Object} opts - { scope, topK, rerank, userId, tenantId }
   * @returns {Promise<Array<{text, source, provenance, freshness, citation}>>}
   */
  async retrieve(query, opts = {}) {
    const runtime = await getRuntime();
    const tenantId = opts.tenantId || opts.userId || 'local-user';
    const userId = opts.userId || null;
    const ragScope = scopeForRag(opts.scope || RAG_SCOPES.GLOBAL);

    const result = await runtime.client.retrieve({
      query,
      tenantId,
      userId,
      scopes: [ragScope],
      topK: opts.topK || 8,
      rerank: opts.rerank !== false,
    });

    // Map to the shape ragContract.retrieve() maps over.
    // Anything the engine does not supply stays null rather than being invented.
    return (result.results || []).map((r) => ({
      text: r.content || '',
      source: r.source || r.documentId || 'unknown',
      provenance: r.provenance || r.metadata || null,
      freshness: r.freshness || r.indexedAt || null,
      citation: r.citation || r.url || r.source || null,
    }));
  },

  /**
   * Ingest a document into the local RAG engine.
   * @param {Object} doc - { text, content, title, source }
   * @param {Object} opts - { scope, userId, tenantId, permissions }
   */
  async ingest(doc, opts = {}) {
    const runtime = await getRuntime();
    const tenantId = opts.tenantId || opts.userId || 'local-user';
    const userId = opts.userId || null;
    const ragScope = scopeForRag(opts.scope || RAG_SCOPES.GLOBAL);
    const text = doc?.text || doc?.content || String(doc || '');
    const title = doc?.title || doc?.source || 'sammy-ingest';

    await runtime.client.ingestText({
      content: text,
      title,
      scope: ragScope,
      tenantId,
      userId,
    });
  },

  /**
   * Delete a document from the local RAG engine.
   * @param {string} id
   * @param {Object} opts - { userId, tenantId }
   */
  async delete(id, opts = {}) {
    const runtime = await getRuntime();
    const tenantId = opts.tenantId || opts.userId || 'local-user';
    const userId = opts.userId || null;

    await runtime.client.deleteDocument(id, { tenantId, userId });
  },

  /**
   * Flush persistence to disk (for shutdown hooks).
   */
  flush() {
    if (_runtime?.flush) _runtime.flush();
  },
};

/**
 * Connect the local RAG engine to Sammy's ragContract.
 *
 * Call this at server startup (in server.js) when RAG_API_URL is NOT set.
 * Returns a status object — never throws, so a missing ONNX runtime or
 * failed model download degrades gracefully.
 *
 * @returns {Promise<{enabled:boolean, reason:string, detail?:string}>}
 */
export async function connectLocalRag() {
  // If cloud mode is configured, don't start local engine
  if (process.env.RAG_API_URL) {
    return { enabled: false, reason: 'cloud_configured', detail: 'RAG_API_URL is set — using cloud adapter' };
  }

  try {
    // Validate that the RAG library is available
    const mod = await import('sammy-rag/rag/runtime.js');
    if (!mod.createRAGRuntime) {
      return { enabled: false, reason: 'library_missing', detail: 'sammy-rag library not found at ../src/rag/runtime.js' };
    }

    // Pre-initialize the runtime (downloads models on first use)
    await getRuntime();

    // Wire into ragContract
    setRagBackend(localRagBackend);

    return { enabled: true, reason: 'local_engine', detail: `Local RAG engine active (${_runtime.backend})` };
  } catch (err) {
    const msg = err?.message || String(err);
    console.warn(`[rag] Local engine failed to start: ${msg}`);
    return { enabled: false, reason: 'init_failed', detail: msg.slice(0, 200) };
  }
}

/**
 * Graceful shutdown hook. Call during server shutdown.
 */
export function shutdownLocalRag() {
  if (_runtime?.flush) {
    try {
      _runtime.flush();
      console.log('[rag] Local data flushed to disk');
    } catch (err) {
      console.error('[rag] Flush failed:', err?.message);
    }
  }
}

export { localRagBackend };
