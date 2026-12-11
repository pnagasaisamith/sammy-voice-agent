// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/compact.js — KEEP THE REQUEST SMALL, HOWEVER LONG THE TASK RUNS.
//
// Measured (docs/SAMMY_BLUEPRINT_V1.md B2): runMission kept every turn and every tool result, so one request grew
// ~4,500 → ~7,300 → ~12,600 → ~17,900 tokens at steps 1 / 5 / 10 / 15, against Groq's free 8,000 tokens per minute.
//
// This file is PURE (no model call, no I/O, no clock): it turns the full message list into the list that is actually sent.
//   • system + goal (messages[0], messages[1]) stay byte-identical;
//   • the last few tool rounds stay as they are (trimmed only if they are huge);
//   • everything older becomes ONE short "PROGRESS SO FAR" user message built from mission.steps / mission.world;
//   • a `tool` message is never left without the assistant `tool_calls` it answers, or the other way round.
// The full list is kept by the caller for debugging; only this compacted copy goes to the model.
// ─────────────────────────────────────────────────────────────────────────────

export const CHARS_PER_TOKEN = 3.6;
export const estimateTokens = (x) => Math.ceil((typeof x === 'string' ? x : JSON.stringify(x ?? '')).length / CHARS_PER_TOKEN);

export const PROGRESS_MAX_CHARS = 1200;
export const TRIM_OLDER_TOOL = 600;
export const TRIM_NEWEST_TOOL = 2500;
export const TOOL_RESULT_CAP = 4000;
const TRIMMED = '…[trimmed]';

const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, Math.max(0, n - 1)) + '…' : t; };

/** One tool result may not be bigger than TOOL_RESULT_CAP characters; the model is told how to get specifics. */
export function capToolResult(content, cap = TOOL_RESULT_CAP) {
  const s = typeof content === 'string' ? content : JSON.stringify(content ?? '');
  if (s.length <= cap) return s;
  const cut = s.length - cap;
  return `${s.slice(0, cap)}…[cut ${cut} chars; use browser_extract for specifics]`;
}

// ── the progress note ────────────────────────────────────────────────────────

const argBrief = (args) => {
  if (!args || typeof args !== 'object') return '';
  const parts = [];
  for (const [k, v] of Object.entries(args)) {
    if (v == null || v === '') continue;
    parts.push(`${k}=${clip(typeof v === 'string' ? v : JSON.stringify(v), 40)}`);
    if (parts.length >= 3) break;
  }
  return parts.join(', ');
};
const evidenceBrief = (e) => { if (e == null) return ''; if (typeof e === 'string') return clip(e, 70); try { return clip(JSON.stringify(e), 70); } catch { return ''; } };

/**
 * A plain-text note of what has happened so far, built from the mission's own records. Newest facts win when it must be cut.
 * `steps` = the steps that are NO LONGER in the kept messages. `world` = mission.world (current page, plan, failures…).
 */
export function buildProgress({ steps = [], world = {}, maxChars = PROGRESS_MAX_CHARS } = {}) {
  const head = [];
  if (Array.isArray(world.plan) && world.plan.length) {
    head.push('Checklist: ' + world.plan.map((p) => `[${p.done ? 'x' : ' '}] ${clip(p.text ?? p, 60)}`).join(' '));
  }
  if (world.currentUrl) head.push(`Now on: ${clip(world.currentTitle || '', 50)} ${clip(world.currentUrl, 90)}`.replace(/\s+/g, ' ').trim());
  const fails = (world.failures || []).slice(-3).map((f) => clip(`${f.kind || f.tool || 'step'}: ${f.error || f.reason || ''}`, 70));
  if (fails.length) head.push('Failed so far: ' + fails.join(' | '));
  const lines = steps.map((s) => {
    const mark = s.status === 'failed' || s.status === 'error' || s.error ? 'FAILED' : s.status === 'unknown' ? 'unclear' : 'ok';
    const a = argBrief(s.args); const ev = evidenceBrief(s.error || s.evidence);
    return `${s.step ?? '?'}. ${s.tool}${a ? `(${a})` : ''} ${mark}${ev ? ` — ${ev}` : ''}`;
  });
  const headText = head.join('\n');
  let budget = Math.max(0, maxChars - headText.length - 40);
  const kept = [];
  for (let i = lines.length - 1; i >= 0; i--) { if (lines[i].length + 1 > budget) break; budget -= lines[i].length + 1; kept.unshift(lines[i]); }
  const omitted = lines.length - kept.length;
  const body = [omitted > 0 ? `(${omitted} earlier step${omitted > 1 ? 's' : ''} omitted)` : '', ...kept].filter(Boolean).join('\n');
  const text = [headText, body].filter(Boolean).join('\n');
  return text.length > maxChars ? text.slice(0, maxChars - 1) + '…' : text;
}

// ── compaction ───────────────────────────────────────────────────────────────

/** Split history (after system + goal) into units that must stay together: [assistant tool_calls + its tool results] or a single message. */
function toUnits(history) {
  const units = [];
  for (let i = 0; i < history.length; i++) {
    const m = history[i];
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const ids = new Set(m.tool_calls.map((c) => c.id));
      const unit = { kind: 'tools', msgs: [m], calls: m.tool_calls.length };
      while (i + 1 < history.length && history[i + 1].role === 'tool' && ids.has(history[i + 1].tool_call_id)) unit.msgs.push(history[++i]);
      units.push(unit);
    } else if (m.role === 'tool') {
      // an orphan tool message (its assistant turn is gone) can never be valid: drop it
      continue;
    } else units.push({ kind: 'plain', msgs: [m], calls: 0 });
  }
  return units;
}

const trimTool = (m, cap) => {
  const s = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
  return s.length <= cap ? m : { ...m, content: s.slice(0, Math.max(0, cap - TRIMMED.length)) + TRIMMED };
};

/**
 * @param {Array} messages  full list: [system, goal, …turns]
 * @param {{keepLast?:number, historyBudgetTokens?:number, progress?:string|((info:{keptToolCalls:number, droppedUnits:number})=>string)}} opts
 * @returns {Array} a NEW array; the input is never mutated.
 */
export function compactMessages(messages, { keepLast = 2, historyBudgetTokens = 1200, progress } = {}) {
  if (!Array.isArray(messages) || messages.length <= 2) return Array.isArray(messages) ? messages.slice() : [];
  const [sys, goal, ...history] = messages;
  const units = toUnits(history);
  const toolUnits = units.filter((u) => u.kind === 'tools');
  const folding = toolUnits.length > keepLast;
  // the kept window starts at the first of the last `keepLast` tool units; plain messages after it (nudges) are kept too
  const firstKept = folding ? units.indexOf(toolUnits[toolUnits.length - keepLast]) : 0;
  const dropped = units.slice(0, firstKept);
  const kept = units.slice(firstKept);
  const keptToolCalls = kept.reduce((n, u) => n + u.calls, 0);

  let progressMsg = null;
  if (folding) {
    const note = typeof progress === 'function' ? progress({ keptToolCalls, droppedUnits: dropped.length }) : progress;
    progressMsg = { role: 'user', content: `PROGRESS SO FAR:\n${String(note || '(earlier steps were folded away)').slice(0, PROGRESS_MAX_CHARS)}` };
  }
  const room = Math.max(300, historyBudgetTokens - (progressMsg ? estimateTokens(progressMsg) : 0));
  let keptMsgs = kept.flatMap((u) => u.msgs);
  // over budget → cut the older kept tool result to 600 chars and the newest to 2,500; still over → shrink the newest to fit (never below 500)
  if (estimateTokens(keptMsgs) > room) {
    const toolIdx = keptMsgs.map((m, i) => (m.role === 'tool' ? i : -1)).filter((i) => i >= 0);
    const lastIdx = toolIdx[toolIdx.length - 1];
    const apply = (newestCap) => keptMsgs.map((m, i) => (m.role !== 'tool' ? m : trimTool(m, i === lastIdx ? newestCap : TRIM_OLDER_TOOL)));
    let next = apply(TRIM_NEWEST_TOOL);
    if (estimateTokens(next) > room && lastIdx != null) {
      const over = (estimateTokens(next) - room) * CHARS_PER_TOKEN;
      next = apply(Math.max(500, Math.floor(TRIM_NEWEST_TOOL - over)));
    }
    keptMsgs = next;
  }
  return progressMsg ? [sys, goal, progressMsg, ...keptMsgs] : [sys, goal, ...keptMsgs];
}

/** Convenience for runMission: compact using the mission's own records. Steps still represented in the kept messages are not repeated. */
export function compactForMission(messages, mission, opts = {}) {
  return compactMessages(messages, {
    ...opts,
    progress: ({ keptToolCalls }) => {
      const steps = mission?.steps || [];
      return buildProgress({ steps: steps.slice(0, Math.max(0, steps.length - keptToolCalls)), world: mission?.world || {} });
    },
  });
}

// ── slimmer tool schemas (what the model sees; the registry's own copy still validates) ──────────────────

const STOP = new Set(['the', 'a', 'an', 'of', 'to', 'for', 'in', 'on', 'this', 'that', 'it', 'text', 'value', 'string', 'what', 'optional', 'by', 'default', 'visible', 'or', 'and', 'name', 'file', 'without', 'extension', 'css', 'selector', 'search', 'rank', 'among']);
const words = (s) => String(s).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !STOP.has(w));

/** One plain sentence, parentheticals dropped, at most `max` chars (cut at a clause boundary, never mid-word). */
function firstSentence(d, max = 75) {
  let s = String(d || '').replace(/\s*\([^)]*\)/g, '').replace(/Sammy's (own )?browser( window)?/gi, 'the browser').replace(/\s+/g, ' ').trim();
  const m = s.match(/^.{10,}?[.!?](?=\s+[A-Z"']|$)/);
  if (m) s = m[0].trim();
  if (s.length <= max) return s;
  const head = s.slice(0, max);
  // cut at the last clause or joining word, so it never ends mid-thought ("…by its number from browser_tabs or by part.")
  const cut = Math.max(...[', ', ': ', '; ', ' by ', ' or ', ' and ', ' with ', ' using ', ' while ', ' keeping '].map((j) => head.lastIndexOf(j)));
  return (cut > 20 ? head.slice(0, cut) : head.replace(/\s+\S*$/, '')).replace(/[,:;\s]+$/, '') + '.';
}

function slimProps(props) {
  const out = {};
  for (const [name, p] of Object.entries(props || {})) {
    const q = { ...p };
    delete q.maxLength; // length limits are enforced by the registry (validateArgs) and by the handlers (which clamp), not worth tokens here
    delete q.minimum; delete q.maximum; delete q.minItems; delete q.maxItems;
    if (Array.isArray(q.enum) && q.enum.length > 5) delete q.enum; // long lists are checked by the registry; the prompt names the choices that matter
    if (typeof q.description === 'string') {
      const dw = words(q.description); const nw = new Set(words(name.replace(/([A-Z])/g, ' $1')));
      if (dw.every((w) => nw.has(w) || w.length <= 2) || q.description.length > 40 || (q.description.length >= 25 && !/[0-9"]/.test(q.description))) delete q.description; // keep only short, specific ones (a number or an example) // restates the name, or is a paragraph
    }
    out[name] = q;
  }
  return out;
}

/** OpenAI-shaped tool → a smaller copy: one-sentence description, no length limits, no property descriptions that only restate the name. */
export function slimTool(tool) {
  const f = tool?.function; if (!f) return tool;
  let params = f.parameters;
  if (params && typeof params === 'object') {
    params = { ...params, properties: slimProps(params.properties) };
    if (Array.isArray(params.required) && !params.required.length) delete params.required;   // "required": [] says nothing
  }
  return { ...tool, function: { ...f, description: firstSentence(f.description), parameters: params } };
}
