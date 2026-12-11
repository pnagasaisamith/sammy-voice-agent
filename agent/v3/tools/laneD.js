// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/tools/laneD.js — Lane D (Presence) tools: numbered desktop snapshot + typed system actions.
//
// Same contract as every tool in toolRegistry.js. toolRegistry.js spreads LANE_D_TOOLS AFTER EXTRA_TOOLS, so the
// four ids below REPLACE the versions in toolsExtra.js (same names, so toolSelect groups and recipes keep working):
//   computer_read_window  now returns a numbered snapshot    [7] button "Save"
//   computer_click        now also accepts "#7"
//   computer_type         now also accepts into:"#8" to focus a field first
//   system_control        now takes the typed actions in systemActions.js
// The old definitions in toolsExtra.js are left untouched (other lanes edit that file) and are simply shadowed.
// ─────────────────────────────────────────────────────────────────────────────
import { EFFECT } from '../../../core/risk.js';
import { buildSnapshot, parseRef, resolveRef, rememberSnapshot, recallSnapshot } from '../desktopSnapshot.js';
import { SYSTEM_ACTIONS, SETTINGS_PAGES, validateArgs, confirmFor, runSystemAction, defaultDeps as defaultSystemDeps } from '../systemActions.js';

const SAFE = { effect: EFFECT.LOCAL_REVERSIBLE, confirm: false };
const ASK = { effect: EFFECT.LOCAL_DISRUPTIVE, confirm: true };
const OBSERVE_ACTIONS = new Set(['volume_status', 'brightness_status', 'wifi_status', 'bluetooth_status', 'battery_status', 'disk_space', 'audio_devices_list']);
const PRIVATE_OBSERVE = new Set(['clipboard_read', 'apps_list']);

async function defaultDesktopDeps() {
  const C = await import('../computer.js');
  return { windowControls: C.windowControls, clickElement: C.clickElement, typeInto: C.typeInto };
}

// "#7" → the exact control name from the last read of THAT window. Returns { ok:true, name, label } or an error result.
function refToName(windowTitle, ref) {
  const res = resolveRef(recallSnapshot(windowTitle), ref, { windowTitle });
  if (!res.ok) return { ok: false, error: res.error, ...(res.ambiguous ? { ambiguous: true } : {}) };
  return { ok: true, name: res.item.name, label: `#${res.item.n} ${res.item.role} "${res.item.name}"` };
}

// When a click by words finds nothing, hand the model the numbered list it can pick from instead of a bare failure.
function candidatesNote(windowTitle) {
  const snap = recallSnapshot(windowTitle);
  if (!snap?.items?.length) return 'Call computer_read_window first to see the controls, then click by #number.';
  return `Controls I last read in "${snap.window}":\n${snap.text.split('\n').slice(0, 25).join('\n')}\nPick one by #number, or use computer_do if the control is not listed.`;
}

export function makeLaneDTools(getDeps = defaultDesktopDeps, getSystemDeps = defaultSystemDeps) {
  const desk = async () => (typeof getDeps === 'function' ? getDeps() : getDeps);
  const sys = () => (typeof getSystemDeps === 'function' ? getSystemDeps() : getSystemDeps);

  return {
    computer_read_window: {
      id: 'computer_read_window',
      description: 'Read an app window\'s controls as a numbered list like [7] button "Save"; use those numbers (#7) with computer_click and computer_type.',
      schema: { type: 'object', properties: { window: { type: 'string', maxLength: 200, description: 'Part of the window title' } }, required: ['window'] },
      effect: EFFECT.OBSERVE_PRIVATE, confirm: false, timeoutMs: 30_000, retries: 0,
      handler: async (a) => {
        const D = await desk();
        const r = await D.windowControls(a.window, 60);
        if (!r?.ok) return r;
        const snap = rememberSnapshot(a.window, buildSnapshot(r.window || a.window, r.controls));
        if (!snap.count) {
          return { ok: true, window: snap.window, count: 0, empty: true, snapshot: '', focusedText: r.focusedText || null,
            note: 'This window exposes no readable controls (a game, canvas or custom-drawn app). Use computer_do, which works from the screen picture.' };
        }
        return { ok: true, window: snap.window, count: snap.count, snapshot: snap.text, focusedText: r.focusedText || null };
      },
      verify: async (_a, r) => ({ verified: r?.ok === true && r.count > 0, evidence: r?.ok ? (r.count ? `${r.count} control(s) numbered in "${r.window}"` : 'the window exposes no readable controls') : (r?.error || 'could not read the window') }),
    },

    computer_click: {
      id: 'computer_click',
      description: 'Click a control in a desktop app window by #number from computer_read_window, or by its exact visible name. Not for web pages.',
      schema: { type: 'object', properties: { window: { type: 'string', maxLength: 200, description: 'Part of the window title' }, element: { type: 'string', maxLength: 200, description: '#7 style number, or the control\'s visible name' } }, required: ['window', 'element'] },
      effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 40_000, retries: 0,
      handler: async (a) => {
        const D = await desk();
        if (parseRef(a.element) !== null) {
          const t = refToName(a.window, a.element);
          if (!t.ok) return t;
          const r = await D.clickElement(a.window, t.name);
          return r?.ok ? { ...r, control: t.label } : r;
        }
        const r = await D.clickElement(a.window, a.element);
        if (r?.ok) return r;
        return { ...r, error: `${r?.error || 'not clicked'}. ${candidatesNote(a.window)}` };
      },
      // A click can legitimately change nothing observable — reported UNKNOWN (browser effects are Lane B's Phase 4).
      verify: null,
    },

    computer_type: {
      id: 'computer_type',
      description: 'Type text into a desktop app window, optionally into a #number field.',
      schema: { type: 'object', properties: { window: { type: 'string', maxLength: 200 }, text: { type: 'string', maxLength: 8000 }, into: { type: 'string', maxLength: 40 } }, required: ['window', 'text'] },
      effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 40_000, retries: 0,
      handler: async (a) => {
        const D = await desk();
        if (a.into) {
          const haveSnap = Boolean(recallSnapshot(a.window)?.items?.length);
          // With a snapshot, "into" must be one of its #numbers. With NO snapshot there is nothing to resolve it against
          // (a guessed #15, or a control name), and a plain editor such as Notepad already has its text area focused:
          // type into the focused control instead of blocking on a read that may itself need the user's OK.
          if (haveSnap && parseRef(a.into) === null) return { ok: false, error: `"into" must be a #number from computer_read_window (got "${a.into}")` };
          const t = haveSnap ? refToName(a.window, a.into) : { ok: false, noSnapshot: true };
          if (t.noSnapshot) { /* type into the focused control */ }
          else {
            if (!t.ok) return t;
            const c = await D.clickElement(a.window, t.name);
            if (!c?.ok) return { ok: false, error: `could not focus ${t.label}: ${c?.error || 'click failed'}` };
          }
        }
        return D.typeInto(a.window, a.text);
      },
      verify: async (_a, r) => {
        if (!r?.ok) return { verified: false, evidence: r?.error || 'not typed' };
        if (r.readBack === true) return { verified: true, evidence: `typed ${r.typedChars} character(s) into "${r.window}" and read them back from the document` };
        if (r.readBack === false) return { verified: false, evidence: 'the keys were sent, but the text was not found in the focused document afterwards' };
        return { verified: false, evidence: `sent ${r.typedChars} character(s) to "${r.window}"; this control does not expose its text, so it could not be read back` };
      },
    },

    system_control: {
      id: 'system_control',
      description: 'Typed PC action, read back from Windows. Args: level 0-100, page (Settings page, e.g. display), app, text.',
      schema: {
        type: 'object',
        // page is a plain string here (the full list is checked in code and named in the error) to keep the request small.
        properties: { action: { type: 'string', enum: SYSTEM_ACTIONS }, level: { type: 'integer' }, page: { type: 'string' }, app: { type: 'string', maxLength: 60 }, text: { type: 'string', maxLength: 4000 } },
        required: ['action'],
      },
      effect: EFFECT.LOCAL_REVERSIBLE, confirm: false, timeoutMs: 40_000, retries: 0,
      // Judged from the arguments, in code, before the handler: closing an app or switching Wi-Fi off asks first.
      effectFor: (a) => {
        const v = validateArgs(a?.action, a);
        if (!v.ok) return SAFE; // an invalid call just fails validation in the handler; nothing runs
        if (confirmFor(a.action, v.args)) return ASK;
        if (PRIVATE_OBSERVE.has(a.action)) return { effect: EFFECT.OBSERVE_PRIVATE, confirm: false };
        if (OBSERVE_ACTIONS.has(a.action)) return { effect: EFFECT.INFORMATIONAL, confirm: false };
        return SAFE;
      },
      confirmText: (a) => { const v = validateArgs(a?.action, a); return (v.ok && confirmFor(a.action, v.args)) || 'Run this PC action?'; },
      handler: async (a) => runSystemAction(a.action, a, await sys()),
      verify: (_a, r) => ({ verified: Boolean(r?.ok), evidence: r?.result || r?.error || 'no result' }),
    },
  };
}

export const LANE_D_TOOLS = makeLaneDTools();
