// ─────────────────────────────────────────────────────────────────────────────
// core/ragSelector.js — RAG BACKEND SELECTOR for Sammy.
//
// Automatically selects the appropriate RAG backend:
//   1. If RAG_API_URL is set → Cloud RAG (authenticated HTTPS)
//   2. Otherwise → Local RAG (in-process, no external dependencies)
//
// The user never configures this. It's an internal implementation detail.
//
// SELECTION POLICY:
//   Desktop: LOCAL by default (no external service required)
//   Web:     CLOUD by default (needs cloud API for multi-device access)
//   Hybrid:  CLOUD when authenticated + configured, LOCAL as fallback
//
// FAILURE HANDLING:
//   - Cloud unavailable → fall back to local (if available)
//   - Local unavailable → report degraded state (no RAG)
//   - Both unavailable → report degraded state (no RAG)
//   - Never silently fabricate knowledge
//
// DATA SEMANTICS:
//   LOCAL_PRIVATE:  stays on user's machine, never uploaded
//   CLOUD_PRIVATE:  stored in cloud Supabase, per-user RLS
//   GLOBAL:         server-authoritative, available to all tenants
// ─────────────────────────────────────────────────────────────────────────────

import { connectLocalRag, shutdownLocalRag } from './ragBridge.js';
import { connectCloudRag } from './ragCloudAdapter.js';

/**
 * Select and connect the best available RAG backend.
 *
 * Selection order:
 *   1. RAG_API_URL set → try cloud first, fall back to local
 *   2. No RAG_API_URL → use local only
 *
 * @returns {Promise<{backend: string, enabled: boolean, detail: string}>}
 */
export async function selectAndConnectRag() {
  const hasCloud = !!process.env.RAG_API_URL;

  // Strategy 1: Cloud first (when configured)
  if (hasCloud) {
    console.log('[rag] Cloud mode: attempting cloud RAG connection...');

    const cloudResult = await connectCloudRag();
    if (cloudResult.enabled) {
      console.log(`[rag] ✅ Cloud RAG active: ${cloudResult.detail}`);
      return {
        backend: 'cloud',
        enabled: true,
        detail: cloudResult.detail,
        cloud: cloudResult,
      };
    }

    console.log(`[rag] ⚠️ Cloud RAG unavailable (${cloudResult.reason}): ${cloudResult.detail}`);
    console.log('[rag] Falling back to local RAG...');

    // Fall back to local
    const localResult = await connectLocalRag();
    if (localResult.enabled) {
      console.log(`[rag] ✅ Local RAG active (fallback): ${localResult.detail}`);
      return {
        backend: 'local_fallback',
        enabled: true,
        detail: `Cloud unavailable, using local: ${localResult.detail}`,
        cloud: cloudResult,
        local: localResult,
      };
    }

    // Both failed
    console.warn('[rag] ❌ No RAG backend available');
    console.warn(`[rag]   Cloud: ${cloudResult.reason} — ${cloudResult.detail}`);
    console.warn(`[rag]   Local: ${localResult.reason} — ${localResult.detail}`);
    return {
      backend: 'none',
      enabled: false,
      detail: `Cloud: ${cloudResult.reason}; Local: ${localResult.reason}`,
      cloud: cloudResult,
      local: localResult,
    };
  }

  // Strategy 2: Local only (default for desktop)
  console.log('[rag] Local mode: starting in-process RAG engine...');

  const localResult = await connectLocalRag();
  if (localResult.enabled) {
    console.log(`[rag] ✅ Local RAG active: ${localResult.detail}`);
    return {
      backend: 'local',
      enabled: true,
      detail: localResult.detail,
      local: localResult,
    };
  }

  console.warn(`[rag] ❌ Local RAG unavailable: ${localResult.reason} — ${localResult.detail}`);
  return {
    backend: 'none',
    enabled: false,
    detail: localResult.detail,
    local: localResult,
  };
}

/**
 * Graceful shutdown for the active backend.
 */
export function shutdownRag() {
  shutdownLocalRag();
}
