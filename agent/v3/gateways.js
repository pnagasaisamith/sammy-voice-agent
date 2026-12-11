// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/gateways.js — OPTIONAL OpenAI-compatible gateways: FreeLLMAPI and
// OmniRoute.
//
// Both projects are separate servers the USER installs and runs (MIT licensed,
// https://github.com/tashfeenahmed/freellmapi and
// https://github.com/cheaper-inference/OmniRoute). Sammy never installs or
// starts them. This file only lets Sammy talk to one that is already running:
//
//   1. MODEL TIER   gatewayRungs() adds a rung per configured gateway at the END
//                   of the model ladder (after the shared free pool and the
//                   user's own BYOK keys), so a gateway can only ever add
//                   capacity — it never displaces a provider that works.
//   2. TOOLS        GATEWAY_TOOLS (spread into the tool registry): check health,
//                   list the models a gateway offers, and ask a specific model.
//
// Nothing is "connected" unless its API key env var is set. Status reports are
// from a real request to the gateway, never from config alone.
//
//   FREELLMAPI_API_KEY   FREELLMAPI_BASE_URL (default http://localhost:3001/v1)
//   FREELLMAPI_MODEL     (default "auto")
//   OMNIROUTE_API_KEY    OMNIROUTE_BASE_URL   (default http://localhost:20128/v1)
//   OMNIROUTE_MODEL      (default "auto")
//
// PRIVACY: a gateway forwards the prompt to whichever third-party provider it
// routes to. Routing through localhost does not keep the text on this PC. The
// ask tool is therefore classed OUTBOUND and asks before every call.
// ─────────────────────────────────────────────────────────────────────────────

import { EFFECT } from '../../core/risk.js';

const GATEWAYS = Object.freeze({
  freellmapi: { label: 'FreeLLMAPI', env: 'FREELLMAPI', baseUrl: 'http://localhost:3001/v1' },
  omniroute: { label: 'OmniRoute', env: 'OMNIROUTE', baseUrl: 'http://localhost:20128/v1' },
});

export const GATEWAY_IDS = Object.freeze(Object.keys(GATEWAYS));

function cleanBase(u) {
  try {
    const x = new URL(String(u || '').trim());
    if (x.protocol !== 'http:' && x.protocol !== 'https:') return null;
    x.hash = ''; x.search = '';
    return x.toString().replace(/\/+$/, '');
  } catch { return null; }
}

const isLoopback = (u) => { try { const h = new URL(u).hostname; return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1'; } catch { return false; } };

/** Config for one gateway, or null when it is not configured (no key). */
export function gatewayConfig(id) {
  const g = GATEWAYS[id]; if (!g) return null;
  const key = (process.env[`${g.env}_API_KEY`] || '').trim();
  if (!key) return null;
  const base = cleanBase(process.env[`${g.env}_BASE_URL`] || g.baseUrl);
  if (!base) return null;
  return { id, label: g.label, key, base, model: (process.env[`${g.env}_MODEL`] || 'auto').trim() || 'auto' };
}

export const configuredGateways = () => GATEWAY_IDS.map(gatewayConfig).filter(Boolean);
export const gatewayKeys = (id) => { const c = gatewayConfig(id); return c ? [c.key] : []; };
export const gatewayChatUrl = (id) => { const c = gatewayConfig(id); return c ? `${c.base}/chat/completions` : null; };
/** "provider:model" rungs for llm.js, in a stable order. */
export const gatewayRungs = () => configuredGateways().map((c) => `${c.id}:${c.model}`);

async function req(c, path, { method = 'GET', body, timeoutMs = 6000 } = {}) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(`${c.base}${path}`, {
      method, signal: ctl.signal,
      headers: { Authorization: `Bearer ${c.key}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const j = await r.json().catch(() => null);
    return { status: r.status, ok: r.ok, json: j };
  } catch (e) {
    return { status: 0, ok: false, json: null, error: e?.name === 'AbortError' ? 'timed out' : String(e?.cause?.code || e?.message || e) };
  } finally { clearTimeout(t); }
}

/** Real health probe of every gateway. Never throws; never echoes a key. */
export async function gatewayStatus() {
  return Promise.all(GATEWAY_IDS.map(async (id) => {
    const g = GATEWAYS[id]; const c = gatewayConfig(id);
    if (!c) return { id, label: g.label, configured: false, reachable: false, detail: `Not configured. Set ${g.env}_API_KEY (and ${g.env}_BASE_URL if it is not on ${g.baseUrl}).` };
    const r = await req(c, '/models', { timeoutMs: 4000 });
    const base = { id, label: c.label, configured: true, base: c.base, model: c.model, local: isLoopback(c.base), encrypted: c.base.startsWith('https:') || isLoopback(c.base) };
    if (r.status === 0) return { ...base, reachable: false, detail: `Could not reach ${c.base} (${r.error}). Is ${c.label} running?` };
    if (r.status === 401 || r.status === 403) return { ...base, reachable: true, authorized: false, detail: `${c.label} is running but rejected the key (HTTP ${r.status}).` };
    if (!r.ok) return { ...base, reachable: true, authorized: true, detail: `${c.label} answered HTTP ${r.status}.` };
    const n = Array.isArray(r.json?.data) ? r.json.data.length : null;
    return { ...base, reachable: true, authorized: true, models: n, detail: n == null ? 'Reachable.' : `Reachable; ${n} model${n === 1 ? '' : 's'} listed.` };
  }));
}

export async function gatewayModels(id, { query = '', limit = 40 } = {}) {
  const c = gatewayConfig(id);
  if (!c) return { ok: false, error: `${id} is not configured` };
  const r = await req(c, '/models', { timeoutMs: 10_000 });
  if (!r.ok) return { ok: false, error: r.status ? `HTTP ${r.status}` : r.error };
  const all = (r.json?.data || []).map((m) => String(m.id)).filter(Boolean);
  const q = String(query || '').toLowerCase();
  const hit = q ? all.filter((m) => m.toLowerCase().includes(q)) : all;
  return { ok: true, gateway: id, total: all.length, shown: Math.min(limit, hit.length), models: hit.slice(0, limit) };
}

export async function gatewayAsk(id, prompt, { model, maxTokens = 700 } = {}) {
  const c = gatewayConfig(id);
  if (!c) return { ok: false, error: `${id} is not configured` };
  const m = String(model || c.model);
  const r = await req(c, '/chat/completions', { method: 'POST', timeoutMs: 45_000, body: { model: m, messages: [{ role: 'user', content: String(prompt).slice(0, 8000) }], max_tokens: maxTokens, temperature: 0.3 } });
  if (!r.ok) return { ok: false, error: r.json?.error?.message || (r.status ? `HTTP ${r.status}` : r.error) };
  const text = r.json?.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'the gateway returned an empty answer' };
  return { ok: true, gateway: id, model: r.json?.model || m, answer: text.trim(), usage: r.json?.usage || null };
}

const gwEnum = { type: 'string', enum: [...GATEWAY_IDS], description: 'Which gateway: freellmapi or omniroute' };

export const GATEWAY_TOOLS = {
  gateway_status: {
    id: 'gateway_status',
    description: 'Check whether the optional FreeLLMAPI and OmniRoute model gateways are configured, reachable, and accept their key.',
    schema: { type: 'object', properties: {} },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 10_000, retries: 0,
    handler: async () => ({ ok: true, gateways: await gatewayStatus() }),
    verify: async (_a, r) => {
      const up = (r?.gateways || []).filter((g) => g.reachable && g.authorized);
      return { verified: r?.ok === true, evidence: (r?.gateways || []).map((g) => `${g.label}: ${g.configured ? (g.reachable ? (g.authorized === false ? 'key rejected' : 'reachable') : 'unreachable') : 'not configured'}`).join('; ') + (up.length ? '' : ' (none usable)') };
    },
  },

  gateway_models: {
    id: 'gateway_models',
    description: 'List model ids a configured gateway offers, optionally filtered by a word (for example "llama" or "free").',
    schema: { type: 'object', properties: { gateway: gwEnum, query: { type: 'string', maxLength: 80 } }, required: ['gateway'] },
    effect: EFFECT.INFORMATIONAL, confirm: false, timeoutMs: 15_000, retries: 0,
    handler: async (a) => gatewayModels(a.gateway, { query: a.query }),
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.ok ? `${r.gateway} lists ${r.total} model(s); showing ${r.shown}` : (r?.error || 'listing failed') }),
  },

  gateway_ask: {
    id: 'gateway_ask',
    description: 'Ask one specific model through a configured gateway and return its answer (a second opinion, or a model Sammy does not use by default). The question is sent to whatever third-party provider the gateway routes to.',
    schema: { type: 'object', properties: { gateway: gwEnum, prompt: { type: 'string', maxLength: 8000 }, model: { type: 'string', maxLength: 120, description: 'Model id from gateway_models. Omit to let the gateway choose (auto).' } }, required: ['gateway', 'prompt'] },
    effect: EFFECT.OUTBOUND, confirm: true, timeoutMs: 60_000, retries: 0,
    confirmText: (a) => `Send this question to the ${a.gateway} gateway? It will be forwarded to a third-party model provider.`,
    handler: async (a) => gatewayAsk(a.gateway, a.prompt, { model: a.model }),
    verify: async (_a, r) => ({ verified: r?.ok === true, evidence: r?.ok ? `answer from ${r.model} via ${r.gateway} (${r.answer.length} characters)` : (r?.error || 'no answer') }),
  },
};
