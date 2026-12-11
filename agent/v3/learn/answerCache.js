// agent/v3/learn/answerCache.js — remember answers and learn which websites are worth reading.
//
//   cachedLive / cachedResearch   LRU + TTL caches in front of live_data and research_topic. Asking the weather twice in ten
//                                 minutes, or the same research question twice, returns instantly with no network call.
//                                 TTLs follow how fast the thing changes (prices minutes, weather ~10 min, settled facts hours);
//                                 only successful results are kept, so a failure is always retried.
//   hostScore / noteHost / rankCandidates
//                                 per-website reputation, learned from every fetch: a Beta(2,1) prior updated with "readable" vs
//                                 "dead/blocked/timeout". Research reads the best-ranked hosts first (heap top-k), so slow or
//                                 bot-blocking sites stop costing time. Persisted to data/models/hosts.json.
import fs from 'node:fs';
import path from 'node:path';
import { LRUCache, topK, normalise } from './ds.js';

const MIN = 60_000;
const live = new LRUCache({ max: 300, ttlMs: 10 * MIN });
const research = new LRUCache({ max: 200, ttlMs: 6 * 60 * MIN });

const LIVE_TTL = { weather: 10 * MIN, forecast: 20 * MIN, aqi: 20 * MIN, forex: 5 * MIN, crypto: 2 * MIN, stock: 2 * MIN, news: 15 * MIN, location: 60 * MIN };
const NEVER = new Set(['time', 'date', 'clock']);     // computed locally anyway; a cached time is a wrong time

const keyOf = (o) => JSON.stringify(Object.keys(o || {}).filter((k) => !['ip', 'signal'].includes(k)).sort().map((k) => [k, normalise(o[k])]));

export async function cachedLive(args, fetcher) {
  const kind = String(args?.kind || '').toLowerCase();
  if (NEVER.has(kind)) return fetcher(args);
  const k = keyOf(args);
  const hit = live.get(k);
  if (hit) return { ...hit, cached: true };
  const r = await fetcher(args);
  if (r && r.ok !== false && !r.error) live.set(k, r, LIVE_TTL[kind] ?? 10 * MIN);
  return r;
}

export async function cachedResearch(question, opts, fetcher) {
  const k = `${normalise(question)}|${Number(opts?.sources) || 3}`;
  const hit = research.get(k);
  if (hit) return { ...hit, cached: true };
  const r = await fetcher(question, opts);
  if (r?.ok && r.sourcesRead > 0) {
    const fresh = /\b(today|now|latest|current|live|score|price|news|this week)\b/i.test(question) || /^(urgent|high)/.test(String(r.freshnessRequirement || ''));
    research.set(k, r, fresh ? 30 * MIN : 6 * 60 * MIN);
  }
  return r;
}

// ── host reputation ────────────────────────────────────────────────────────────────────────────────────────────────────
const HOSTS_FILE = path.join(process.env.SAMMY_DATA_DIR || path.join(process.cwd(), 'data'), 'models', 'hosts.json');
let hosts = null; let dirty = false; let saveTimer = null;
function load() {
  if (hosts) return hosts;
  try { hosts = new Map(Object.entries(JSON.parse(fs.readFileSync(HOSTS_FILE, 'utf8')))); } catch { hosts = new Map(); }
  return hosts;
}
function scheduleSave() {
  dirty = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null; if (!dirty) return; dirty = false;
    try { fs.mkdirSync(path.dirname(HOSTS_FILE), { recursive: true }); fs.writeFileSync(HOSTS_FILE, JSON.stringify(Object.fromEntries(load()))); } catch { /* best effort */ }
  }, 2000);
  saveTimer.unref?.();
}
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return String(u || ''); } };

/** Posterior mean of "this host gives a readable page": Beta(2 + good, 1 + bad). Unknown hosts score 0.67. */
export function hostScore(urlOrHost) {
  const h = load().get(hostOf(urlOrHost.includes?.('://') ? urlOrHost : `https://${urlOrHost}`));
  return (2 + (h?.g || 0)) / (3 + (h?.g || 0) + (h?.b || 0));
}
export function noteHost(url, good) {
  const h = hostOf(url); if (!h) return;
  const m = load(); const e = m.get(h) || { g: 0, b: 0 };
  if (good) e.g++; else e.b++;
  // Exponential forgetting: old experience fades so a site that got fixed (or broke) is re-learned.
  if (e.g + e.b > 50) { e.g *= 0.9; e.b *= 0.9; }
  m.set(h, e); scheduleSave();
}

/**
 * Order search results so the likely-readable ones are fetched first, without throwing away the engine's ranking:
 * score = reputation − small penalty per search position. Heap top-k over the list (O(n log k)).
 */
export function rankCandidates(cands, k = cands.length) {
  return topK(cands, k, (c) => hostScore(c.url) - 0.02 * cands.indexOf(c));
}

export function cacheStats() {
  const m = load();
  const ranked = [...m.entries()].map(([host]) => ({ host, score: +hostScore(host).toFixed(2) })).sort((a, b) => b.score - a.score);
  return { live: live.stats(), research: research.stats(), hostsKnown: m.size, bestHosts: ranked.slice(0, 5), worstHosts: ranked.slice(-5).reverse() };
}

export const _test = { live, research, reset() { live.map.clear(); research.map.clear(); hosts = new Map(); } };
