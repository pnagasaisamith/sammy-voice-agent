// ── Task & Agent Runtime — real state machine, real persistence, real audit ─
// HONEST SCOPE: this is the scaffolding a delegated-task feature needs
// (create/transition/list/cancel, per-account isolated, illegal transitions
// rejected, full history retained) — it is NOT an autonomous multi-step
// planner/executor. Nothing here decomposes "research the best laptop for
// me" into steps or runs them; a caller creates a task, transitions it
// through real states as work legitimately happens (wherever that work is
// actually driven from), and the runtime guarantees the bookkeeping around
// that is correct and auditable. Wiring a real planner on top is future work.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getSupabaseAdmin, isCloudKey, accountIdFrom } from './supabaseAdmin.js';
import { resolveMemoryDir } from './dataDir.js';
import { atomicWriteJsonSync } from './atomicFile.js';

const p = (name) => path.join(resolveMemoryDir(), name);
function load(file, fallback) { try { return JSON.parse(fs.readFileSync(p(file), 'utf8')); } catch { return fallback; } }
function save(file, data) { atomicWriteJsonSync(p(file), data); }

export const STATUSES = ['proposed', 'waiting_for_permission', 'queued', 'running', 'waiting', 'blocked', 'completed', 'failed', 'cancelled'];
const TERMINAL = new Set(['completed', 'cancelled']);
// Explicit transition table — an illegal transition is rejected, not silently allowed.
const TRANSITIONS = {
  proposed: ['waiting_for_permission', 'queued', 'cancelled'],
  waiting_for_permission: ['queued', 'cancelled'],
  queued: ['running', 'cancelled'],
  running: ['waiting', 'blocked', 'completed', 'failed', 'cancelled'],
  waiting: ['running', 'cancelled'],
  blocked: ['queued', 'cancelled'],
  failed: ['queued', 'cancelled'], // retry re-queues
  completed: [],
  cancelled: [],
};

function requireAdmin() {
  const sb = getSupabaseAdmin();
  if (!sb) throw new Error('taskRuntime: SUPABASE_SERVICE_ROLE_KEY not configured');
  return sb;
}

export async function createTask(storageKey, objective, context = {}) {
  if (!objective || typeof objective !== 'string') throw new Error('taskRuntime.createTask: objective is required');
  const now = new Date().toISOString();
  const entry = { at: now, event: 'created', status: 'proposed' };

  if (isCloudKey(storageKey)) {
    const sb = requireAdmin();
    const { data, error } = await sb.from('sammy_tasks').insert({
      account_user_id: accountIdFrom(storageKey), objective, context, status: 'proposed', history: [entry],
    }).select().single();
    if (error) throw new Error('taskRuntime.createTask: ' + error.message);
    return data;
  }
  const tasks = load('tasks.json', []);
  const task = { task_id: crypto.randomUUID(), objective, context, status: 'proposed', history: [entry], output: null, error: null, retry_count: 0, created_at: now, updated_at: now };
  tasks.push(task);
  save('tasks.json', tasks);
  return task;
}

export async function getTask(storageKey, taskId) {
  if (isCloudKey(storageKey)) {
    const sb = requireAdmin();
    const { data, error } = await sb.from('sammy_tasks').select('*').eq('task_id', taskId).eq('account_user_id', accountIdFrom(storageKey)).maybeSingle();
    if (error) throw new Error('taskRuntime.getTask: ' + error.message);
    return data;
  }
  return load('tasks.json', []).find((t) => t.task_id === taskId) || null;
}

export async function listTasks(storageKey, statusFilter = null) {
  if (isCloudKey(storageKey)) {
    const sb = requireAdmin();
    let q = sb.from('sammy_tasks').select('*').eq('account_user_id', accountIdFrom(storageKey)).order('created_at', { ascending: false });
    if (statusFilter) q = q.eq('status', statusFilter);
    const { data, error } = await q;
    if (error) throw new Error('taskRuntime.listTasks: ' + error.message);
    return data || [];
  }
  const tasks = load('tasks.json', []);
  return statusFilter ? tasks.filter((t) => t.status === statusFilter) : tasks;
}

// Transitions a task to a new status. Rejects illegal transitions (returns
// {ok:false, reason:'illegal_transition'}) instead of silently applying them
// or throwing — callers can present this as a normal, expected outcome.
export async function transitionTask(storageKey, taskId, newStatus, opts = {}) {
  if (!STATUSES.includes(newStatus)) throw new Error('taskRuntime: unknown status ' + newStatus);
  const task = await getTask(storageKey, taskId);
  if (!task) return { ok: false, reason: 'not_found' };
  if (TERMINAL.has(task.status)) return { ok: false, reason: 'already_terminal', currentStatus: task.status };
  if (!TRANSITIONS[task.status].includes(newStatus)) {
    return { ok: false, reason: 'illegal_transition', from: task.status, to: newStatus, allowed: TRANSITIONS[task.status] };
  }
  const now = new Date().toISOString();
  const entry = { at: now, event: 'transition', from: task.status, to: newStatus, note: opts.note || undefined };
  const history = [...(task.history || []), entry];
  const patch = { status: newStatus, history, updated_at: now };
  if (newStatus === 'failed') { patch.error = opts.error || task.error || 'unspecified failure'; patch.retry_count = (task.retry_count || 0) + (opts.isRetryAttempt ? 0 : 0); }
  if (newStatus === 'completed') patch.output = opts.output ?? task.output ?? null;
  if (newStatus === 'queued' && task.status === 'failed') patch.retry_count = (task.retry_count || 0) + 1;

  // Systematic defect audit (BUG-002): the checks above (already-terminal,
  // illegal-transition) validate against `task`, the READ taken at the top
  // of this function — a real TOCTOU window if a second transitionTask call
  // for the same taskId races this one between that read and this write.
  // Both branches below now re-verify the status is STILL what was
  // validated against, atomically as part of the write itself, instead of
  // trusting the stale in-memory `task` object all the way through.
  if (isCloudKey(storageKey)) {
    const sb = requireAdmin();
    const { data, error } = await sb.from('sammy_tasks').update(patch)
      .eq('task_id', taskId).eq('account_user_id', accountIdFrom(storageKey))
      .eq('status', task.status) // optimistic-concurrency guard: only applies if nothing raced us
      .select().single();
    if (error) {
      // PGRST116 = "Result contains 0 rows" — the WHERE matched nothing,
      // meaning a concurrent transition already moved this task out of the
      // status we validated against. An honest, expected outcome, not a
      // server error.
      if (error.code === 'PGRST116') return { ok: false, reason: 'stale_state', from: task.status, to: newStatus };
      throw new Error('taskRuntime.transitionTask: ' + error.message);
    }
    return { ok: true, task: data };
  }
  const tasks = load('tasks.json', []);
  const t = tasks.find((x) => x.task_id === taskId);
  if (!t) return { ok: false, reason: 'not_found' };
  if (t.status !== task.status) return { ok: false, reason: 'stale_state', from: task.status, to: newStatus, currentStatus: t.status };
  Object.assign(t, patch);
  save('tasks.json', tasks);
  return { ok: true, task: t };
}

export async function cancelTask(storageKey, taskId, reason = '') {
  return transitionTask(storageKey, taskId, 'cancelled', { note: reason });
}
