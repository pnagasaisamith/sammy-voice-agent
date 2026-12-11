// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/tools/uiaTool.js — ONE planner tool for ANY native Windows app.
//
// app_ui drives agent/v3/uia.js (Windows UI Automation via PowerShell 5.1):
// list windows → focus → read the control tree → click / type / keys by exact
// control name or automationId → read back. One tool with an `action` enum
// rather than seven, because every schema the planner is shown costs tokens on
// every request (tests/prompt.test.mjs).
//
// Risk is judged from the ARGUMENTS, in code, before anything runs (effectFor):
//   • closing a window, and disruptive shortcuts (alt+f4, ctrl+w...), ask first;
//   • a click on a control whose name/id reads like send / delete / pay / buy /
//     call / don't save asks first — the planner must not press Send in
//     WhatsApp on its own say-so;
//   • Enter, or text containing a newline, in a messaging app asks first,
//     because there Enter sends.
// ─────────────────────────────────────────────────────────────────────────────
import { EFFECT, classifyGoalRisk, needsConfirmation } from '../../../core/risk.js';
import * as U from '../uia.js';

const SAFE = { effect: EFFECT.LOCAL_REVERSIBLE, confirm: false };
const ASK = { effect: EFFECT.LOCAL_DISRUPTIVE, confirm: true };
const DANGER = { effect: EFFECT.DESTRUCTIVE, confirm: true };
const OBSERVE = { effect: EFFECT.OBSERVE_PRIVATE, confirm: false };

const ACTIONS = ['windows', 'focus', 'tree', 'click', 'type', 'keys', 'read', 'close'];
const RISKY_CONTROL = /\b(send|delete|remove|erase|pay|buy|purchase|order|checkout|submit|post|publish|share|uninstall|reset|format|sign ?out|log ?out|discard|don'?t save|transfer|call|accept|block|report)\b/i;
const MESSAGING = /\b(whatsapp|telegram|signal|teams|slack|discord|messenger|outlook|mail|skype|zoom|instagram)\b/i;

const words = (s) => String(s || '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').replace(/’/g, "'");
const goalNeedsYes = (s) => { try { return needsConfirmation(classifyGoalRisk(String(s || '')).risk); } catch { return true; } };
const disruptiveKeys = (k) => { const c = String(k || '').toLowerCase().replace(/\s+/g, ''); return /(^|\+)f4$/.test(c) && c.includes('alt') || ['ctrl+w', 'ctrl+shift+w', 'ctrl+q', 'shift+delete', 'shift+del'].includes(c); };

/** Pure: how risky is this app_ui call? (tested) */
export function appUiEffect(a = {}) {
  const act = String(a.action || '');
  if (act === 'windows' || act === 'tree' || act === 'read') return OBSERVE;
  if (act === 'close') return ASK;
  // effectFor is synchronous (mission.js), so a target given only as an hwnd, or as
  // "the foreground window", cannot be looked up here: Enter into an unnamed
  // window might be Enter into WhatsApp, so it is treated as possibly-sending.
  const where = `${a.window || ''}`;
  const mightBeMessaging = a.hwnd || !where ? true : MESSAGING.test(where);
  if (act === 'keys') {
    if (disruptiveKeys(a.keys)) return ASK;
    if (/^(enter|return)$/i.test(String(a.keys || '').trim()) && mightBeMessaging) return DANGER;
    return SAFE;
  }
  if (act === 'click') {
    const label = `${words(a.name)} ${words(a.automationId)}`.trim();
    if (label && (RISKY_CONTROL.test(label) || goalNeedsYes(label))) return DANGER;
    return SAFE;
  }
  if (act === 'type') {
    if (/[\r\n]/.test(String(a.text || '')) && mightBeMessaging) return DANGER;
    return SAFE;
  }
  return SAFE;
}

function confirmTextFor(a = {}) {
  const act = String(a.action || '');
  if (act === 'close') return `Close the window ${a.hwnd ? '#' + a.hwnd : `"${a.window || 'in front'}"`}? Anything unsaved in it may be lost.`;
  if (act === 'keys') return `Press ${String(a.keys).toLowerCase()} in "${a.window || 'the window in front'}"? It can close, send or discard something.`;
  if (act === 'type') return `Type this into ${a.window ? `"${a.window}"` : 'that window'}? It contains Enter, which sends a message in chat apps.`;
  return `Click "${a.name || a.automationId}" in "${a.window || 'the window in front'}"? It could send, delete, call or buy something.`;
}

const target = (a) => (a.hwnd ? { hwnd: a.hwnd } : a.window ? { window: a.window } : {});
const selector = (a) => ({ name: a.name, automationId: a.automationId, controlType: a.controlType, index: a.index });

export async function runAppUi(a = {}, deps = U) {
  switch (String(a.action || '')) {
    case 'windows': {
      const r = await deps.listWindows();
      if (!r?.ok) return r;
      return { ok: true, foreground: r.foreground, count: r.windows.length, windows: r.windows.slice(0, 60).map((w) => ({ hwnd: w.hwnd, title: w.title, process: w.process })) };
    }
    case 'focus': return deps.focusWindow(target(a));
    case 'tree': {
      const r = await deps.readTree(target(a), { depth: a.depth, max: a.max, offscreen: a.offscreen });
      if (!r?.ok) return r;
      return { ok: true, window: r.window, count: (r.rows || []).length, truncated: r.truncated, tree: r.text };
    }
    case 'click': {
      if (!a.name && !a.automationId) return { ok: false, error: 'click needs name or automationId (read the tree first)' };
      return deps.clickControl(target(a), { ...selector(a), mode: a.mode });
    }
    case 'type': {
      if (a.text === undefined || a.text === null || a.text === '') return { ok: false, error: 'type needs text' };
      return deps.typeInto(target(a), String(a.text), { ...selector(a), method: a.mode === 'set' ? 'set' : 'keys' });
    }
    case 'keys': return deps.pressKeys(target(a), a.keys, { repeat: a.repeat });
    case 'read': return deps.readControl(target(a), { ...selector(a), maxChars: a.maxChars });
    case 'close': {
      if (!a.hwnd) return { ok: false, error: 'close needs the hwnd from action "windows"' };
      return deps.closeWindow(a.hwnd);
    }
    default: return { ok: false, error: `unknown action "${a.action}"; use one of ${ACTIONS.join(', ')}` };
  }
}

/** Evidence, not optimism: verified only when something was observed afterwards. */
export function verifyAppUi(a = {}, r = {}) {
  if (!r?.ok) return { verified: false, evidence: r?.error || 'failed' };
  const act = String(a.action || '');
  if (act === 'windows') return { verified: true, evidence: `${r.count} window(s) listed` };
  if (act === 'tree') return { verified: r.count > 0, evidence: r.count ? `${r.count} control(s) read from "${r.window?.title}"` : 'the window exposes no readable controls (use computer_do)' };
  if (act === 'focus') return { verified: true, evidence: `foreground is now "${r.window?.title}"` };
  if (act === 'read') return { verified: true, evidence: `read ${r.control?.type} "${r.control?.name}"${r.control?.text != null ? ` (${String(r.control.text).length} chars)` : ''}` };
  if (act === 'type') {
    const want = String(a.text || '').replace(/\r\n?/g, '\n');
    const got = String(r.control?.text ?? r.control?.value ?? '').replace(/\r\n?/g, '\n');
    if (got && got.includes(want.slice(0, 60))) return { verified: true, evidence: `typed ${want.length} char(s) and read them back from ${r.control?.type} "${r.control?.name}"` };
    return { verified: 'unknown', evidence: `keys sent to ${r.control?.type} "${r.control?.name}", but the control does not expose the text to read back` };
  }
  if (act === 'click' && r.control?.toggle) return { verified: true, evidence: `${r.method} done; "${r.control.name}" is now ${r.control.toggle}` };
  if (act === 'close') return { verified: true, evidence: `closed "${r.closed?.title}"` };
  return { verified: 'unknown', evidence: `${act} done${r.method ? ' via ' + r.method : ''}; re-read the tree to see the effect` };
}

export const UIA_TOOLS = {
  app_ui: {
    id: 'app_ui',
    description: 'Operate ANY native Windows app via UI Automation (Settings, Explorer, Calculator, Notepad, WhatsApp, Office...). Steps: "windows" (hwnd/title/process list) -> "focus" -> "tree" (controls: Type "name" #automationId [invoke|toggle=On|collapsed]) -> "click" / "type" / "keys" by exact name or automationId -> "read" to check (value/text of a control, or the focused document). Target: hwnd (exact) or window (title or process); omit both for the foreground window. click mode auto tries invoke, toggle, select, expand, then a real mouse click. Never send, delete, call or pay unless the user asked.',
    schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ACTIONS },
        hwnd: { type: 'integer', description: 'Exact window from "windows"' },
        window: { type: 'string', maxLength: 200, description: 'Window title or process name (part ok)' },
        name: { type: 'string', maxLength: 200, description: 'Control name from the tree' },
        automationId: { type: 'string', maxLength: 200, description: 'Control #automationId from the tree (preferred)' },
        controlType: { type: 'string', maxLength: 40, description: 'e.g. Button, Edit, ListItem: narrows name matches' },
        index: { type: 'integer', description: '0-based pick when several controls match' },
        text: { type: 'string', maxLength: 8000, description: 'type: literal text; \\n = Enter' },
        keys: { type: 'string', maxLength: 40, description: 'keys: one combo like enter, tab, esc, ctrl+s, ctrl+a, alt+f4' },
        mode: { type: 'string', enum: ['auto', 'invoke', 'toggle', 'select', 'expand', 'focus', 'pointer', 'set'], description: 'click method, or set = replace a field value for type' },
        depth: { type: 'integer', description: 'tree depth (default 8)' },
        max: { type: 'integer', description: 'tree max controls (default 150)' },
      },
      required: ['action'],
    },
    effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 90_000, retries: 0,
    effectFor: (a) => appUiEffect(a),
    confirmText: (a) => confirmTextFor(a),
    handler: (a) => runAppUi(a),
    verify: async (a, r) => verifyAppUi(a, r),
  },
};
