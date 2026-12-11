// Shared task memory: every task Sammy runs — from any browser tab, the main Sammy window, or the scheduler —
// is recorded here, so any tab (and main Sammy) can answer "what did you do about X?" and can see what the
// other tabs are working on right now. Stored per user (the same store the scheduler uses), capped.
import { randomUUID } from 'node:crypto';
import { getUserStore, setUserStore } from '../../memory/uiStore.js';

const KEY = 'v3-tasklog';
const MAX = 300;
const queues = new Map();                                   // storageKey -> promise chain, so concurrent tasks never clobber each other's write
const serial = (k, fn) => { const p = (queues.get(k) || Promise.resolve()).then(fn, fn); queues.set(k, p.catch(() => {})); return p; };

const load = async (k) => { const v = await getUserStore(k, KEY).catch(() => null); return Array.isArray(v) ? v : []; };
const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** Begin a task. `source` is 'browser' | 'sammy' | 'schedule'. Returns the stored row. */
export function startTask(k, { goal, source = 'sammy', tabKey = null, tabTitle = '', tabUrl = '' }) {
  const row = { id: randomUUID(), source, tabKey: tabKey == null ? null : String(tabKey), tabTitle: clip(tabTitle, 120), tabUrl: clip(tabUrl, 300),
    goal: clip(goal, 400), status: 'running', summary: '', startedAt: Date.now(), endedAt: null, missionId: null };
  return serial(k, async () => { const all = await load(k); all.unshift(row); await setUserStore(k, KEY, all.slice(0, MAX)); return row; });
}

/** Patch a task (missionId while running, then status + summary when it ends). */
export function updateTask(k, id, patch) {
  return serial(k, async () => {
    const all = await load(k); const i = all.findIndex((t) => t.id === id); if (i < 0) return null;
    all[i] = { ...all[i], ...patch, summary: patch.summary != null ? clip(patch.summary, 600) : all[i].summary };
    await setUserStore(k, KEY, all); return all[i];
  });
}

export async function listTasks(k, { limit = 40, tabKey, status } = {}) {
  let all = await load(k);
  // A row still "running" after a restart belongs to a server that no longer exists: say so rather than show it as live.
  const boot = BOOT; all = all.map((t) => (t.status === 'running' && t.startedAt < boot ? { ...t, status: 'interrupted', summary: t.summary || 'Sammy restarted before this finished.' } : t));
  if (tabKey != null) all = all.filter((t) => t.tabKey === String(tabKey));
  if (status) all = all.filter((t) => t.status === status);
  return all.slice(0, limit);
}
const BOOT = Date.now();

/** A short block for the planner: what Sammy has been doing, across every tab. Empty when there is nothing recent. */
export async function memoryBrief(k, { excludeId = null, withinMs = 3 * 24 * 3600_000, limit = 8 } = {}) {
  const now = Date.now();
  const rows = (await listTasks(k, { limit: 60 })).filter((t) => t.id !== excludeId && now - t.startedAt < withinMs).slice(0, limit);
  if (!rows.length) return '';
  const ago = (ms) => { const m = Math.round((now - ms) / 60000); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 1440 ? Math.round(m / 60) + ' h ago' : Math.round(m / 1440) + ' d ago'; };
  // Phase 3/7: this block rides on EVERY request, so it is capped (5 tasks, short lines, 800 chars) - uncapped it was thousands of tokens.
  const cut = (s, n) => { const x = String(s ?? '').replace(/\s+/g, ' ').trim(); return x.length > n ? x.slice(0, n - 1) + '…' : x; };
  const lines = rows.slice(0, Math.min(limit, 5)).map((t) => `- ${ago(t.startedAt)}, ${t.source === 'browser' ? 'in tab "' + cut(t.tabTitle || t.tabUrl || 'a tab', 30) + '"' : t.source === 'schedule' ? 'scheduled' : 'in main Sammy'}: ${cut(t.goal, 90)} → ${t.status}${t.summary ? ': ' + cut(t.summary, 90) : ''}`);
  let out = ''; for (const l of lines) { if ((out + '\n' + l).length > 800) break; out = out ? out + '\n' + l : l; }
  return out;
}
