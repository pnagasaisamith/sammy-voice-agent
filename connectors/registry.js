// ── Connector registry — auto-discovery, never a hardcoded list ─────────────
// Adding a connector = adding a connectors/<id>/index.js file that exports
// the manifest shape documented in docs/sammy-build/16-CONNECTOR-SDK-
// ARCHITECTURE.md §2. Nothing here, in core/reason.js, or in server.js ever
// names a specific connector by id in a match/switch statement.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getConnectorToken } from './tokenVault.js';

const __dir = path.dirname(fileURLToPath(import.meta.url));

let _registry = null; // Map<id, manifest>, populated once, lazily

export function validateManifest(m, dirName) {
  const problems = [];
  if (!m || typeof m !== 'object') return [`${dirName}: default export is not an object`];
  if (!m.id) problems.push('missing id');
  if (m.id && m.id !== dirName) problems.push(`id "${m.id}" doesn't match its folder name "${dirName}"`);
  if (!m.name) problems.push('missing name');
  if (!['oauth2', 'token', 'none'].includes(m.authType)) problems.push('authType must be oauth2|token|none');
  // health() is not decorative — isConnectorUsable() (the ONLY gate deciding
  // whether a connector is offered to the reasoner or reachable via dispatch)
  // calls manifest.health() directly. A connector missing it doesn't crash
  // (registry.js's own try/catch swallows the TypeError) but silently reads
  // as "permanently disconnected" with zero diagnostic — catch that at load
  // time instead, where the author gets a real error pointing at the cause.
  if (typeof m.health !== 'function') problems.push('missing health() — required by isConnectorUsable(), see registry.js');
  // authType 'oauth2' is a promise dispatch/oauth.js relies on: resolveOAuthConfig()
  // silently returns null (no throw) for any of these fields missing, which
  // otherwise surfaces only at first-connect time as an unexplained "not
  // configured" — catch the shape mismatch at load time instead.
  if (m.authType === 'oauth2') {
    const o = m.oauth;
    if (!o || typeof o !== 'object') problems.push('authType "oauth2" requires an `oauth` config block');
    else {
      if (!o.authorizeUrl) problems.push('oauth.authorizeUrl is required for authType "oauth2"');
      if (!o.tokenUrl) problems.push('oauth.tokenUrl is required for authType "oauth2"');
      if (!o.clientIdEnv) problems.push('oauth.clientIdEnv is required for authType "oauth2"');
      if (!o.clientSecretEnv) problems.push('oauth.clientSecretEnv is required for authType "oauth2"');
    }
  }
  if (!Array.isArray(m.actions) || !m.actions.length) problems.push('actions must be a non-empty array');
  const seenActionIds = new Set();
  for (const a of m.actions || []) {
    if (!a.id) problems.push('an action is missing id');
    else if (seenActionIds.has(a.id)) problems.push(`duplicate action id "${a.id}" — dispatch matches the FIRST one, the rest are silently unreachable`);
    else seenActionIds.add(a.id);
    if (!a.effect) problems.push(`action "${a.id}" missing effect (core/risk.js EFFECT.*)`);
    if (typeof a.parseCommand !== 'function') problems.push(`action "${a.id}" missing parseCommand()`);
    if (typeof a.execute !== 'function') problems.push(`action "${a.id}" missing execute()`);
  }
  return problems;
}

export async function loadRegistry() {
  if (_registry) return _registry;
  _registry = new Map();
  const base = __dir;
  let entries = [];
  try { entries = fs.readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()); }
  catch { return _registry; }
  for (const dir of entries) {
    const entryPath = path.join(base, dir.name, 'index.js');
    if (!fs.existsSync(entryPath)) continue;
    try {
      const mod = await import(`./${dir.name}/index.js`);
      const manifest = mod.default;
      const problems = validateManifest(manifest, dir.name);
      if (problems.length) {
        console.error(`[connectors] "${dir.name}" failed validation, skipped: ${problems.join('; ')}`);
        continue;
      }
      _registry.set(manifest.id, manifest);
    } catch (e) {
      console.error(`[connectors] "${dir.name}" failed to load, skipped: ${e.message}`);
    }
  }
  return _registry;
}

export async function getConnector(id) {
  const reg = await loadRegistry();
  return reg.get(id) || null;
}

export async function listConnectors() {
  const reg = await loadRegistry();
  return [...reg.values()];
}

// Whether a connector is actually USABLE for this storageKey right now.
// Deliberately calls the connector's OWN health() rather than only checking
// the token vault directly — a 'token'-type connector (like Notion) may fall
// back to a single shared env-var credential when no per-user vault entry
// exists (see notion/notionClient.js's tokenOverride pattern), and health()
// is the one place each connector author declares what "usable" means for
// THEIR auth model, keeping that logic out of the generic registry/dispatch
// layer entirely.
export async function isConnectorUsable(manifest, storageKey) {
  if (manifest.authType === 'none') return true;
  const token = await getConnectorToken(storageKey, manifest.id).catch(() => null);
  try { return !!(await manifest.health({ storageKey, token }))?.ok; }
  catch { return false; }
}

// LATENCY (founder directive 2026-07-17, measured live): once health() became
// a REAL API verification (the fake-capability fix — a revoked token must not
// read as "connected"), calling it for all 17 connectors SEQUENTIALLY on
// EVERY message added a measured 8.8-15.5 SECONDS per message. Fix, without
// giving back the honesty: (1) run all connectors' checks in PARALLEL,
// (2) cap each health call at 3s (a healthy API ping answers well inside
// that; a hung one must never hold the whole message hostage), (3) cache the
// per-user result for 60s — capability listing tolerates a minute of
// staleness because dispatch still fails honestly at execution time if a
// token was revoked seconds ago. Measured after: first call ~1-2s, cached
// calls ~0ms.
const _usableCache = new Map(); // `${storageKey}::${connectorId}` -> { ok, ts }
const USABLE_TTL_MS = 60_000;
const HEALTH_TIMEOUT_MS = 3_000;
// Test-only: the eval suite toggles env tokens between assertions, which the
// TTL cache would otherwise (correctly, in production) paper over. Same
// pattern as core/ai.js's _debugKeyOrderForTest.
export function _clearConnectorUsableCache() { _usableCache.clear(); }
async function isConnectorUsableCached(manifest, storageKey) {
  const key = `${storageKey}::${manifest.id}`;
  const hit = _usableCache.get(key);
  if (hit && Date.now() - hit.ts < USABLE_TTL_MS) return hit.ok;
  const ok = await Promise.race([
    isConnectorUsable(manifest, storageKey),
    new Promise((r) => setTimeout(r, HEALTH_TIMEOUT_MS, false)),
  ]).catch(() => false);
  if (_usableCache.size > 500) _usableCache.clear(); // bounded, crude, sufficient
  _usableCache.set(key, { ok, ts: Date.now() });
  return ok;
}

// ── Structured capability index (2026-08-22) ────────────────────────────────
// connectorCapabilitiesBlock() below returns PROSE, for the reasoner's prompt.
// Deterministic code — specifically core/reason.js's honesty gate — needs the
// same facts as DATA, and must never try to parse that prose back out.
//
// Why this exists: the forensic audit found that core/reason.js's
// UNSUPPORTED_RE list deterministically declined "send an email to X",
// "post on linkedin", and "tweet about Y" in the fast path, BEFORE
// llmReason() ran and therefore before connectorCapabilitiesBlock()'s output
// was ever consulted. Those exact intents are implemented, for real, by the
// gmail / linkedin / x connectors. The decline list was written before the
// connector SDK existed and never revisited — the same mistake this codebase
// already made once with codingEngine (see reason.js's own note about it).
//
// Returns a Set of ACTION IDS ("send_email", "share_post", "post_tweet", …)
// for connectors THIS user has actually authenticated and whose health check
// currently passes. Empty set for a user with nothing connected, which is the
// overwhelmingly common case and keeps the honesty gate behaving exactly as
// it did before for them. Reuses the SAME cached health path the prose block
// uses — no extra network calls, no second notion of "connected".
export async function usableActionIds(storageKey) {
  const out = new Set();
  const reg = await loadRegistry().catch(() => null);
  if (!reg || !reg.size) return out;
  const manifests = [...reg.values()];
  const usable = await Promise.all(
    manifests.map((m) => isConnectorUsableCached(m, storageKey).catch(() => false)),
  );
  for (let i = 0; i < manifests.length; i++) {
    if (!usable[i]) continue;
    for (const action of manifests[i].actions || []) {
      if (action?.id) out.add(action.id);
      // Also index as "<connector>.<action>" so a caller can require a
      // SPECIFIC service ("gmail.send_email") rather than any sender.
      if (action?.id) out.add(`${manifests[i].id}.${action.id}`);
    }
  }
  return out;
}

// Only connectors the CALLER has actually authenticated contribute lines —
// the reasoner never sees a capability the user hasn't connected. This is
// what keeps CAPABILITIES prompt-token-cheap (§9 of the architecture doc)
// and keeps core/reason.js from ever needing to know a connector by name.
export async function connectorCapabilitiesBlock(storageKey) {
  const reg = await loadRegistry();
  if (!reg.size) return '';
  const manifests = [...reg.values()];
  const usable = await Promise.all(manifests.map((m) => isConnectorUsableCached(m, storageKey)));
  const lines = [];
  for (let i = 0; i < manifests.length; i++) {
    if (!usable[i]) continue;
    for (const action of manifests[i].actions) {
      lines.push(`- "${action.commandExample}"  (${manifests[i].name} — ${action.description})`);
    }
  }
  if (!lines.length) return '';
  // The full explanation of the "connector:<id> <command>" shape lives HERE,
  // not as a permanent addition to core/reason.js's static CAPABILITIES —
  // found live (2026-07-15, connector SDK verification): a short static
  // primer bullet, always present even for the ~all requests with zero
  // connected connectors, measurably degraded an unrelated multi-step
  // planning case (5/5 → 3/5 correct in an isolated A/B test) purely by
  // sitting in the prompt. Keeping this text conditional means the vast
  // majority of requests (no connectors connected) see byte-identical
  // CAPABILITIES to before the connector SDK existed — zero interference risk
  // for users who haven't connected anything.
  return `\nCONNECTED SERVICES — plan steps in the shape "connector:<id> <command>" reach these.
Use ONLY the EXACT command shapes below; never invent a connector id or a shape not listed here:
${lines.join('\n')}\n`;
}
