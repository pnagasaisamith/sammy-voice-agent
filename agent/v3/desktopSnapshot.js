// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/desktopSnapshot.js — NUMBERED SNAPSHOT OF A DESKTOP WINDOW (Phase 15).
//
// Same shape as the browser snapshot (Phase 6, Lane B):   [7] button "Save"   [8] edit "File name"
// The model reads a window once, then says "#7" instead of guessing a control name.
//
// PURE: no PowerShell, no Electron, no clock except the `now` you pass in. The
// live UI Automation read stays in computer.js (windowControls); this file only
// turns its rows into a numbered list and resolves "#n" back to a control.
//
// Honest limits, stated here once so nobody has to rediscover them:
//  * The UIA read gives name + role + enabled, NOT coordinates or automation ids.
//    "#7" therefore resolves to that control's exact NAME, and the existing
//    name-based click (invoke, else pointer) acts on it. computer.js prefers an
//    exact name match, so a unique name is safe; two controls with the SAME name
//    are refused here as ambiguous rather than clicking whichever is higher up.
//  * A snapshot belongs to ONE window and expires (TTL) — "#7" never reaches
//    across windows or across a minutes-old read.
// ─────────────────────────────────────────────────────────────────────────────

export const MAX_ELEMENTS = 60;
export const SNAPSHOT_TTL_MS = 120_000;

// UIA LocalizedControlType (English Windows; other locales fall through to the raw word) → short role.
const ROLE_MAP = new Map([
  ['button', 'button'], ['split button', 'button'], ['toggle button', 'button'],
  ['edit', 'edit'], ['text box', 'edit'], ['document', 'document'], ['combo box', 'combobox'],
  ['menu item', 'menuitem'], ['menu', 'menu'], ['menu bar', 'menubar'],
  ['tab item', 'tab'], ['tab', 'tabs'], ['list item', 'listitem'], ['list', 'list'],
  ['tree item', 'treeitem'], ['hyperlink', 'link'], ['link', 'link'],
  ['check box', 'checkbox'], ['radio button', 'radio'], ['slider', 'slider'],
  ['text', 'text'], ['image', 'image'], ['title bar', 'titlebar'], ['data item', 'row'],
]);

export function normalizeRole(raw) {
  const r = String(raw || '').trim().toLowerCase();
  if (!r) return 'control';
  return ROLE_MAP.get(r) || r.replace(/\s+/g, '');
}

const clean = (s, n) => String(s ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const key = (name) => clean(name, 200).toLowerCase();

/**
 * Parse the raw text a UI Automation read produces: one control per line, TAB-separated `name<TAB>role<TAB>enabled`
 * (exactly what actionEngine.snapshotUIATree emits). Pure, so a RECORDED tree can be replayed in a test.
 */
export function parseUiaRows(raw) {
  return String(raw ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
    const [name, role, enabled] = l.split('\t');
    return { name: (name || '').trim(), role: (role || '').trim(), enabled: enabled !== 'False' };
  }).filter((r) => r.name);
}

// Plain text that only labels the window is noise for deciding what to click.
const SKIP_ROLES = new Set(['titlebar']);

/**
 * Turn raw UIA rows [{name, role|type, enabled}] into a numbered snapshot for ONE window.
 * Numbers are stable for this snapshot (1-based, in tree order).
 */
export function buildSnapshot(windowTitle, rows, { max = MAX_ELEMENTS, now = Date.now() } = {}) {
  const items = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    const name = clean(r?.name ?? r?.Name, 120);
    if (!name) continue;
    const role = normalizeRole(r?.role ?? r?.type ?? r?.ControlType);
    if (SKIP_ROLES.has(role)) continue;
    items.push({ n: items.length + 1, role, name, enabled: r?.enabled !== false });
    if (items.length >= Math.max(1, Math.min(MAX_ELEMENTS, max))) break;
  }
  const counts = new Map();
  for (const it of items) counts.set(key(it.name), (counts.get(key(it.name)) || 0) + 1);
  for (const it of items) it.dupes = counts.get(key(it.name)) - 1;
  const win = clean(windowTitle, 200);
  return { window: win, at: now, items, text: formatSnapshot(items), count: items.length };
}

/** `[7] button "Save"` per line; disabled controls say so; names that appear more than once are flagged. */
export function formatSnapshot(items) {
  return items.map((it) => `[${it.n}] ${it.role} "${it.name}"${it.enabled ? '' : ' (disabled)'}${it.dupes > 0 ? ' (name not unique)' : ''}`).join('\n');
}

/**
 * Is this a reference like "#7"? The leading # is REQUIRED: a calculator key
 * literally named "7" must stay a name, not become control number 7.
 */
export function parseRef(value) {
  const m = /^\s*#\s*(\d{1,3})\s*$/.exec(String(value ?? ''));
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 ? n : null;
}

/** Resolve "#n" against the stored snapshot of the same window. Never guesses. */
export function resolveRef(snapshot, ref, { windowTitle, now = Date.now(), ttlMs = SNAPSHOT_TTL_MS } = {}) {
  const n = typeof ref === 'number' ? ref : parseRef(ref);
  if (!n) return { ok: false, error: `"${ref}" is not a control number. Use #7 style numbers from computer_read_window.` };
  if (!snapshot || !snapshot.items?.length) return { ok: false, error: `No window has been read yet. Call computer_read_window first, then use #${n}.` };
  if (windowTitle && !sameWindow(snapshot.window, windowTitle)) {
    return { ok: false, error: `#${n} belongs to "${snapshot.window}", not "${windowTitle}". Read "${windowTitle}" again first.` };
  }
  if (now - snapshot.at > ttlMs) return { ok: false, error: `That list of controls is ${Math.round((now - snapshot.at) / 1000)} s old and the window may have changed. Read it again, then use the new numbers.` };
  const it = snapshot.items.find((x) => x.n === n);
  if (!it) return { ok: false, error: `There is no #${n}: the last read of "${snapshot.window}" listed #1 to #${snapshot.items.length}.` };
  if (!it.enabled) return { ok: false, error: `#${n} ${it.role} "${it.name}" is disabled right now, so it cannot be used.`, item: it };
  if (it.dupes > 0) {
    const same = snapshot.items.filter((x) => key(x.name) === key(it.name)).map((x) => `#${x.n}`).join(', ');
    return { ok: false, ambiguous: true, error: `${same} are all named "${it.name}", and I can only reach a control by its name, so I will not guess which one you mean. Use computer_do for this one, or pick a control with a unique name.`, item: it };
  }
  return { ok: true, item: it };
}

/** Same window if either title contains the other (windows retitle as documents change: "Untitled - Notepad" → "hello.txt - Notepad"). */
export function sameWindow(a, b) {
  const x = String(a || '').toLowerCase().trim(); const y = String(b || '').toLowerCase().trim();
  if (!x || !y) return false;
  return x.includes(y) || y.includes(x);
}

// ── A tiny per-window store so "#7" survives between tool calls ─────────────
// Keyed by lower-cased window query. In-memory only: a restart forgets it, which is correct (the window will have changed).
const store = new Map();
export function rememberSnapshot(windowQuery, snapshot) { store.set(key(windowQuery), snapshot); return snapshot; }
export function recallSnapshot(windowQuery) {
  const k = key(windowQuery);
  if (store.has(k)) return store.get(k);
  for (const [sk, snap] of store) if (sk.includes(k) || k.includes(sk)) return snap;
  return null;
}
export function clearSnapshots() { store.clear(); }
