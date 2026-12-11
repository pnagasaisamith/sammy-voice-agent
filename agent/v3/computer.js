// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/computer.js — DESKTOP CONTROL FOR THE V3 LOOP.
//
// ── THIS IS A WRAPPER, NOT A REWRITE (directive §26) ────────────────────────
//
// agent/actionEngine.js already contains a large, carefully-built Windows
// automation layer: EnumWindows-based window enumeration (chosen over
// Get-Process because Get-Process misses dialogs, secondary windows and every
// Explorer folder — measured 13 windows vs 19 on a real desktop), UIA tree
// snapshots, element invocation, screen capture and a vision path.
//
// None of that is reimplemented here. What this file adds is the thing the v3
// loop needs and the old path lacked: each capability exposed as a TYPED tool
// with an OBSERVATION and a VERIFICATION, so "I opened Notepad" means a window
// called Notepad was afterwards observed to exist — not that Start-Process
// returned without throwing.
//
// ── WHY VERIFICATION MATTERS MORE HERE THAN IN THE BROWSER ──────────────────
//
// The browser gives structured state for free. The desktop does not: a launch
// can succeed while the app shows a crash dialog, an app can take ten seconds
// to paint a window, and a window can open behind another. So every state-
// changing tool here re-observes the window list afterwards and compares
// against intent, with a bounded settle-wait rather than a fixed sleep.
// ─────────────────────────────────────────────────────────────────────────────

import {
  listWindows, activateWindow, foregroundTitle, openHonouringPreference,
  describeScreen, snapshotUIATree, APPS,
  invokeElement, findUIAElementBounds, mouseClick, typeText, sendKeys,
  readFocusedDocumentText, withDesktopControlLock, ps,
} from '../actionEngine.js';
import { getUserStore, setUserStore } from '../../memory/uiStore.js';
import { toSendKeys } from './uia.js';

// ── "Display working" — does Sammy's automation force itself to the front? ──
//
// Real scope, stated honestly: this controls whether a just-opened app window
// is actively brought to the foreground (activateWindow — the same proven
// primitive computer_focus_window already uses) after Sammy opens it. ON is
// the default and matches how Sammy already behaved before this setting
// existed. OFF skips the forced foreground call, so a launched app is not
// pulled in front of whatever the user is doing — it does NOT minimize the
// window; a real "run fully hidden" would need per-window HWND minimize,
// which is not wired up yet and is not claimed here.
const DISPLAY_WORKING_KEY = 'v3-display-working';

export async function getDisplayWorking(storageKey) {
  const v = await getUserStore(storageKey, DISPLAY_WORKING_KEY).catch(() => null);
  return v?.enabled !== false; // default ON — unchanged behaviour unless a user turns it off
}

export async function setDisplayWorking(storageKey, enabled) {
  await setUserStore(storageKey, DISPLAY_WORKING_KEY, { enabled: Boolean(enabled), at: new Date().toISOString() });
  return { ok: true, enabled: Boolean(enabled) };
}

/** Normalise whatever a window enumerator returns into {title, process}. */
function normWindows(raw) {
  const arr = Array.isArray(raw) ? raw : (raw?.windows || []);
  return arr.map((w) => ({
    title: String(w?.title ?? w?.Title ?? w ?? '').trim(),
    process: String(w?.process ?? w?.Process ?? w?.processName ?? '').trim(),
  })).filter((w) => w.title);
}

// Titles and process names ONLY. The full listWindows() also probes each
// window's accessibility tree, and one hung window stalls that probe until it
// times out — measured 24s, after which the whole list failed and Sammy could
// see NO windows at all. Asking a window for its title cannot hang that way.
async function fastWindowList(timeoutMs = 6000) {
  const out = await ps([
    "$sig = @'",
    '[DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc f, System.IntPtr l);',
    'public delegate bool EnumWindowsProc(System.IntPtr h, System.IntPtr l);',
    '[DllImport("user32.dll")] public static extern bool IsWindowVisible(System.IntPtr h);',
    '[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextLength(System.IntPtr h);',
    '[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(System.IntPtr h, System.Text.StringBuilder s, int c);',
    '[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint pid);',
    "'@",
    'Add-Type -Name FW -Namespace SammyFastWin -MemberDefinition $sig -ErrorAction SilentlyContinue',
    '$names = @{}; Get-Process | ForEach-Object { $names[[uint32]$_.Id] = $_.ProcessName }',
    '$rows = New-Object System.Collections.ArrayList',
    '$cb = [SammyFastWin.FW+EnumWindowsProc]{ param($h, $l)',
    '  if (-not [SammyFastWin.FW]::IsWindowVisible($h)) { return $true }',
    '  $n = [SammyFastWin.FW]::GetWindowTextLength($h); if ($n -le 0) { return $true }',
    '  $sb = New-Object System.Text.StringBuilder ($n + 1); [void][SammyFastWin.FW]::GetWindowText($h, $sb, $sb.Capacity)',
    '  $p = [uint32]0; [void][SammyFastWin.FW]::GetWindowThreadProcessId($h, [ref]$p)',
    '  [void]$rows.Add(("{0}`t{1}" -f $names[$p], ($sb.ToString() -replace "`t", " ")))',
    '  return $true }',
    '[void][SammyFastWin.FW]::EnumWindows($cb, [System.IntPtr]::Zero)',
    'Write-Output ($rows -join "`n")',
  ].join('\n'), timeoutMs);
  return String(out || '').split('\n').map((l) => { const [process, title] = l.split('\t'); return { process: (process || '').trim(), title: (title || '').trim() }; })
    .filter((w) => w.title && !/^(Program Manager|Default IME|MSCTFIME UI)$/.test(w.title));
}

export async function windows() {
  try {
    const fast = await fastWindowList().catch(() => null);
    if (fast) return { ok: true, count: fast.length, windows: fast.slice(0, 40) };
    const list = normWindows(await listWindows(12000));
    return { ok: true, count: list.length, windows: list.slice(0, 40) };
  } catch (e) {
    // "The window manager could not be asked" is a different fact from "there
    // are no windows", and actionEngine models that distinction deliberately.
    return { ok: false, error: 'window_list_unavailable: ' + String(e?.message || e) };
  }
}

/** Does any open window look like `name`? The evidence behind "it opened". */
export async function windowMatching(name) {
  const needle = String(name || '').toLowerCase().trim();
  if (!needle) return null;
  const { ok, windows: list } = await windows();
  if (!ok) return null;
  // Match on the window title OR the process name — "open vs code" should be
  // satisfied by a window whose process is Code.exe even if the title is a
  // filename, which is the normal case for editors.
  const exe = String(APPS[needle] || '').toLowerCase();
  return list.find((w) =>
    w.title.toLowerCase().includes(needle)
    || (exe && (w.process.toLowerCase().includes(exe) || w.title.toLowerCase().includes(exe)))) || null;
}

/**
 * Open an application, then WAIT for evidence it actually opened.
 *
 * Polls rather than sleeping a fixed amount: a cold-start editor can take
 * several seconds while a calculator is instant, and a fixed sleep is either a
 * stall or a flake.
 */
// Windows Settings pages open DIRECTLY by URI — one step, instead of clicking
// through menus (and instead of the vision loop wandering into a page and
// changing things on it). The user pointed this out: "ms-settings:display".
const SETTINGS_PAGES = [
  [/display|screen|brightness|resolution|night ?light|scale/, 'display'],
  [/sound|audio|volume|speaker|microphone/, 'sound'],
  [/bluetooth|devices?/, 'bluetooth'],
  [/wi-?fi|wireless/, 'network-wifi'],
  [/network|internet|ethernet|vpn|proxy/, 'network'],
  [/notification|focus|do not disturb/, 'notifications'],
  [/battery|power|sleep/, 'powersleep'],
  [/storage|disk space/, 'storagesense'],
  [/default apps?/, 'defaultapps'],
  [/startup apps?/, 'startupapps'],
  [/apps?|programs?|installed/, 'appsfeatures'],
  [/background|wallpaper/, 'personalization-background'],
  [/colou?rs?|dark mode|light mode|accent/, 'colors'],
  [/themes?/, 'themes'],
  [/lock screen/, 'lockscreen'],
  [/taskbar/, 'taskbar'],
  [/personali[sz]/, 'personalization'],
  [/update/, 'windowsupdate'],
  [/privacy|permissions?|camera access|location/, 'privacy'],
  [/date|time|clock|time ?zone/, 'dateandtime'],
  [/language|region/, 'regionlanguage'],
  [/mouse|touchpad/, 'mousetouchpad'],
  [/keyboard|typing/, 'typing'],
  [/accounts?|sign-?in|password/, 'accounts'],
  [/about|system info|pc name|specs/, 'about'],
  [/accessibility|narrator|magnifier/, 'easeofaccess'],
  [/printers?|scanners?/, 'printers'],
];
/** "settings display" / "display settings" / "windows settings" → its ms-settings: URI, else null. */
export function settingsUri(name) {
  const n = String(name || '').toLowerCase().trim();
  if (!/\bsettings?\b/.test(n) && !/^ms-settings:/.test(n)) return null;
  if (/^ms-settings:[\w-]*$/.test(n)) return n;
  const rest = n.replace(/\b(windows|open|the|settings?|page|in|go to)\b/g, ' ').trim();
  if (!rest) return 'ms-settings:';
  for (const [rx, page] of SETTINGS_PAGES) if (rx.test(rest)) return `ms-settings:${page}`;
  return 'ms-settings:';
}

export async function openApp(name, { storageKey = 'local', settleMs = 9000 } = {}) {
  const wanted = String(name || '').toLowerCase().trim();
  if (!wanted) return { ok: false, error: 'no_app_named' };

  const uri = settingsUri(wanted);
  if (uri) {
    const { spawn } = await import('child_process');
    try { spawn('explorer.exe', [uri], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); }
    catch (e) { return { ok: false, error: 'launch_failed: ' + String(e?.message || e) }; }
    let found = null;
    const deadline = Date.now() + settleMs;
    while (Date.now() < deadline && !found) { await new Promise((r) => setTimeout(r, 500)); found = await windowMatching('settings'); }
    if (found && await getDisplayWorking(storageKey)) { try { await activateWindow(found.title); } catch { /* best effort */ } }
    return { ok: true, requested: name, launched: uri, windowFound: Boolean(found), window: found || null,
      note: found ? undefined : 'asked Windows to open that Settings page, but no Settings window was observed' };
  }

  // Resolve the name against what is ACTUALLY installed — Start-menu apps and
  // AppX/Store packages (Get-StartApps) plus Start-menu shortcuts — instead of
  // a hard-coded list. An exact name ("Calculator", "WhatsApp") wins outright;
  // a looser match is used only when the old alias table has no entry, so
  // "cmd" still means Command Prompt and not "Git CMD".
  const viaStart = await openFromStartMenu(wanted, name, { storageKey, settleMs });
  if (viaStart) return viaStart;

  const before = await windowMatching(wanted);
  const target = APPS[wanted] || wanted;

  try {
    await openHonouringPreference(target, storageKey, null);
  } catch (e) {
    return { ok: false, error: 'launch_failed: ' + String(e?.message || e) };
  }

  const deadline = Date.now() + settleMs;
  let found = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    found = await windowMatching(wanted);
    if (found && (!before || found.title !== before.title)) break;
    if (found) break;
  }

  // "Display working" (Settings): when on, the window Sammy just confirmed
  // opening is actively brought forward — the same activateWindow() call
  // computer_focus_window already uses. When off, this is skipped: the app
  // still opened (windowFound is unaffected either way), it just is not
  // pulled in front of whatever the user was doing.
  let broughtForward = false;
  if (found && await getDisplayWorking(storageKey)) {
    try { await activateWindow(found.title); broughtForward = true; } catch { /* best effort */ }
  }

  return {
    ok: true,
    requested: name,
    launched: target,
    windowFound: Boolean(found),
    broughtForward,
    window: found || null,
    // Honest about the ambiguous case: the process may be running with no
    // window yet, which is NOT the same as confirmed-open.
    note: found ? undefined : 'launched, but no matching window was observed within the settle window',
  };
}

/**
 * Launch through the Start menu / AppX resolver (agent/v3/uia.js). Returns an
 * openApp()-shaped result, or null when the resolver has no confident answer
 * and the caller should fall back to the alias table / PATH.
 */
async function openFromStartMenu(wanted, asked, { storageKey, settleMs }) {
  let U;
  try { U = await import('./uia.js'); } catch { return null; }
  const apps = await U.startApps().catch(() => []);
  if (!apps.length) return null;
  const pick = U.scoreApp(wanted, apps);
  if (pick.ambiguous && !APPS[wanted]) {
    return { ok: false, requested: asked, error: `several installed apps match "${asked}": ${pick.candidates.map((c) => c.name).join(', ')} — say which one` };
  }
  if (!pick.best || (pick.score < 90 && APPS[wanted])) return null;
  const app = pick.best;
  const before = await U.listWindows();
  const beforeHwnds = before?.ok ? before.windows.map((w) => w.hwnd) : [];
  const launched = U.launchResolved(app);
  if (!launched.ok) return { ok: false, requested: asked, error: launched.error };
  // A NEW window (hwnd that was not there before) is the evidence. Single-
  // instance apps (WhatsApp, Spotify) just come forward instead, so an already-
  // open window with the app's name is accepted too — as the old path did.
  const fresh = before?.ok ? await U.waitForNewWindow(beforeHwnds, [wanted, app.name], { settleMs }) : null;
  let win = fresh?.matched ? fresh.window : null;
  if (!win) {
    const now = await U.listWindows();
    const n = app.name.toLowerCase();
    win = (now?.windows || []).find((w) => w.title.toLowerCase().includes(n) || w.title.toLowerCase().includes(wanted)) || null;
  }
  let broughtForward = false;
  if (win?.hwnd && await getDisplayWorking(storageKey)) {
    const f = await U.focusWindow({ hwnd: win.hwnd }).catch(() => null);
    broughtForward = Boolean(f?.ok);
  }
  return {
    ok: true,
    requested: asked,
    resolvedApp: app.name,
    launched: launched.launched,
    windowFound: Boolean(win),
    newWindow: Boolean(fresh?.matched),
    broughtForward,
    window: win ? { title: win.title, process: win.process, hwnd: win.hwnd } : null,
    note: win ? undefined : `launched ${app.name}, but no matching window was observed within the settle window`,
  };
}

export async function focusWindow(title) {
  const want = String(title || '').trim();
  if (!want) return { ok: false, error: 'no_window_named' };
  try {
    await activateWindow(want);
  } catch (e) {
    return { ok: false, error: 'activate_failed: ' + String(e?.message || e) };
  }
  await new Promise((r) => setTimeout(r, 400));
  const fg = await foregroundTitle().catch(() => '');
  return { ok: true, requested: want, foreground: String(fg || '') };
}

export async function foreground() {
  const fg = await foregroundTitle().catch(() => '');
  return { ok: true, foreground: String(fg || '') };
}

/**
 * VISION (capability group G). Used deliberately as a COMPLEMENT to structured
 * state, never as a replacement for it (directive §5) — the browser exposes a
 * real DOM and the desktop exposes a real UIA tree, and guessing from pixels
 * when either is available would be a downgrade. This exists for the cases
 * where neither can answer: a canvas, a video, a custom-drawn control, or a
 * dialog whose text is an image.
 */
export async function describe(question) {
  try {
    const text = await describeScreen(
      question || 'Describe in one or two sentences what is currently visible on the screen.');
    const s = String(text || '').trim();
    if (!s) return { ok: false, error: 'vision_returned_nothing' };
    return { ok: true, question: question || null, description: s.slice(0, 1200) };
  } catch (e) {
    return { ok: false, error: 'vision_unavailable: ' + String(e?.message || e) };
  }
}

// ── Acting inside a window: click, type, keys ───────────────────────────────
//
// Every one of these names the window it is meant for. Input goes to whatever
// is in the foreground, so "type hello" with the wrong window in front types
// into the wrong program — the tool first brings the named window forward,
// confirms it IS forward, and refuses otherwise rather than guessing.

async function ensureFront(windowTitle) {
  const want = String(windowTitle || '').trim();
  if (!want) return { ok: false, error: 'no_window_named' };
  const lower = want.toLowerCase();
  const isFront = async () => String(await foregroundTitle().catch(() => '') || '').toLowerCase().includes(lower);
  if (await isFront()) return { ok: true };
  const hit = await windowMatching(want);
  if (!hit) return { ok: false, error: `no open window matches "${want}"` };
  try { await activateWindow(hit.title); } catch { /* verified below */ }
  await new Promise((r) => setTimeout(r, 350));
  const fg = String(await foregroundTitle().catch(() => '') || '');
  const hitLower = hit.title.toLowerCase();
  if (fg.toLowerCase().includes(lower) || fg.toLowerCase() === hitLower) return { ok: true, title: fg };
  return { ok: false, error: `could not bring "${hit.title}" to the front (foreground is "${fg}")` };
}

/** Click a control by its visible name, inside a named window. */
export async function clickElement(windowTitle, elementName) {
  const name = String(elementName || '').trim();
  if (!name) return { ok: false, error: 'no_element_named' };
  return withDesktopControlLock(async () => {
    const front = await ensureFront(windowTitle);
    if (!front.ok) return front;
    // UIA Invoke first: it activates the control itself, with no cursor
    // movement and no dependence on where the window happens to be.
    const inv = await invokeElement(name, 8000, '', 8).catch((e) => ({ ok: false, reason: String(e?.message || e) }));
    if (inv?.ok) return { ok: true, clicked: name, window: windowTitle, method: 'invoke' };
    // Not invokable (plain text, custom control): click its on-screen centre.
    const b = await findUIAElementBounds(name, 8000, 8).catch(() => null);
    if (b && Number.isFinite(b.x) && Number.isFinite(b.y)) {
      // findUIAElementBounds already returns the control's CENTRE point.
      const cx = Math.round(b.x);
      const cy = Math.round(b.y);
      await mouseClick(cx, cy);
      return { ok: true, clicked: name, window: windowTitle, method: 'pointer', at: { x: cx, y: cy } };
    }
    return { ok: false, error: `no control named "${name}" was found in "${windowTitle}"${inv?.reason ? ` (${String(inv.reason).slice(0, 120)})` : ''}` };
  });
}

/** Type literal text into a named window. */
export async function typeInto(windowTitle, text) {
  const value = String(text ?? '');
  if (!value) return { ok: false, error: 'no_text' };
  return withDesktopControlLock(async () => {
    const front = await ensureFront(windowTitle);
    if (!front.ok) return front;
    const r = await typeText(value, { expectWindow: null }).catch((e) => ({ sent: false, error: String(e?.message || e) }));
    if (!r?.sent) return { ok: false, error: 'typing_failed: ' + (r?.error || r?.reason || 'the keys were not sent') };
    await new Promise((res) => setTimeout(res, 250));
    // Read the focused document back where the control exposes its text —
    // that is the evidence the characters landed, not just that keys were sent.
    // Cold PowerShell + UIA load can exceed 5 s, so retry once with a longer budget before giving up.
    let after = await readFocusedDocumentText(6000, 8000).catch(() => '');
    if (!after) { await new Promise((res) => setTimeout(res, 400)); after = await readFocusedDocumentText(6000, 12000).catch(() => ''); }
    const probe = value.slice(0, 40).trim();
    let readBack = after ? after.includes(probe) : null;
    let via = after ? 'document' : null;
    if (readBack === null) {
      // Editors such as Notepad title the window with the first line, and mark it unsaved with "*".
      const fg = String(await foregroundTitle().catch(() => '') || '');
      const first = probe.split(/\r?\n/)[0].slice(0, 30);
      if (first && fg.includes(first)) { readBack = true; via = 'window title'; }
    }
    return {
      ok: true, window: windowTitle, typedChars: value.length,
      readBack, readBackVia: via,
      focusedControl: r.focusedControl || null,
    };
  });
}

// Named keys only — never an arbitrary SendKeys string from a model. The
// vocabulary (and its mapping to SendKeys syntax) lives in uia.js, shared with
// the generic UI Automation tool.
export { toSendKeys };

// Combinations that end or disrupt someone's work are confirmed by the policy
// gate, not sent on a model's say-so.
export function keysAreDisruptive(combo) {
  const c = String(combo || '').toLowerCase().replace(/\s+/g, '');
  return /(^|\+)alt\+f4$/.test(c) || c === 'ctrl+w' || c === 'ctrl+shift+w' || c === 'ctrl+q' || /delete|del$/.test(c) && /shift/.test(c);
}

/** Press a key or shortcut in a named window. */
export async function pressKeys(windowTitle, combo) {
  const keys = toSendKeys(combo);
  if (!keys) return { ok: false, error: `"${combo}" is not a key I can press — use names like enter, tab, ctrl+s, alt+f4` };
  return withDesktopControlLock(async () => {
    const front = await ensureFront(windowTitle);
    if (!front.ok) return front;
    const r = await sendKeys(keys, { expectWindow: null }).catch((e) => ({ sent: false, error: String(e?.message || e) }));
    if (!r?.sent) return { ok: false, error: 'keys_not_sent: ' + (r?.error || r?.reason || 'unknown') };
    await new Promise((res) => setTimeout(res, 300));
    return { ok: true, window: windowTitle, pressed: String(combo).toLowerCase(), foregroundAfter: String(await foregroundTitle().catch(() => '') || '') };
  });
}

/** The controls of a named window — what there is to click or type into. */
export async function windowControls(windowTitle, maxElements = 60) {
  const front = await ensureFront(windowTitle);
  if (!front.ok) return front;
  const tree = await uiTree(maxElements);
  if (!tree.ok) return tree;
  const text = await readFocusedDocumentText(1500, 4000).catch(() => '');
  return { ok: true, window: windowTitle, count: tree.count, controls: tree.elements, focusedText: text ? text.slice(0, 1500) : null };
}

/** The focused app's accessibility tree — structured desktop state. */
export async function uiTree(maxElements = 60) {
  try {
    const tree = await snapshotUIATree(maxElements, 6000, null);
    const arr = Array.isArray(tree) ? tree : (tree?.elements || []);
    return {
      ok: true,
      count: arr.length,
      // snapshotUIATree rows are { name, role, enabled }. This used to read only `type`, so every role came back
      // empty and disabled controls looked clickable. `type` is kept (same value as role) for existing callers.
      elements: arr.slice(0, maxElements).map((e) => {
        const role = String(e?.role ?? e?.type ?? e?.ControlType ?? e?.controlType ?? '');
        return { name: String(e?.name ?? e?.Name ?? '').slice(0, 120), type: role, role, enabled: e?.enabled !== false };
      }).filter((e) => e.name),
    };
  } catch (e) {
    return { ok: false, error: 'ui_tree_unavailable: ' + String(e?.message || e) };
  }
}
