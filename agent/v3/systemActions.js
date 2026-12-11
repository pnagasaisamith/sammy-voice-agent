// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/systemActions.js — TYPED PC-SETTING ACTIONS (Phase 15).
//
// `system_control` used to take 7 actions. This is the typed, validated, mockable layer for the rest of
// "control all things": radios, clipboard, app list/close, Settings pages, do-not-disturb, battery, disk.
//
// RULES (from the Blueprint, enforced here in code, not in a prompt):
//  * Every action has a fixed name and validated arguments. There is NO free-form shell: user/model text is
//    never spliced into a script (it is base64-encoded or checked against a tight pattern first).
//  * Every state change is READ BACK and only reported as done when the new state was observed.
//  * Nothing is claimed that Windows will not let a script do. Night light and "default audio device" have no
//    safe, supported scripted route for a normal (non-admin) user, so they are NOT faked: they open the right
//    Settings page and say so, and the loop finishes the click with the desktop tools (computer_read_window / #n).
//  * Closing an app and switching Wi-Fi off always ask the user first (see confirmFor).
//
// TESTABILITY: nothing here touches the PC except through `deps` (runScript / runEngine / openSettings).
// Tests pass fakes. The default deps load actionEngine lazily, so importing this file is free and safe.
// NOT VERIFIED LIVE in this lane: the radio and app-close PowerShell below are syntax-checked and unit-tested
// against recorded output only. The head's live demo is what makes them "work".
// ─────────────────────────────────────────────────────────────────────────────

export const SYSTEM_ACTIONS = [
  // existing (delegated to actionEngine, same behaviour as before)
  'volume_set', 'volume_up', 'volume_down', 'mute', 'unmute', 'volume_status', 'brightness_set', 'brightness_status',
  // new in Phase 15
  'wifi_on', 'wifi_off', 'wifi_status', 'bluetooth_on', 'bluetooth_off', 'bluetooth_status',
  'dnd_on', 'dnd_off', 'settings_open', 'audio_devices_list', 'apps_list', 'app_close',
  'battery_status', 'disk_space', 'clipboard_read', 'clipboard_write',
];

export const SETTINGS_PAGES = {
  display: 'ms-settings:display', nightlight: 'ms-settings:nightlight', sound: 'ms-settings:sound',
  bluetooth: 'ms-settings:bluetooth', network: 'ms-settings:network', wifi: 'ms-settings:network-wifi',
  battery: 'ms-settings:batterysaver', notifications: 'ms-settings:notifications', focus: 'ms-settings:quiethours',
  apps: 'ms-settings:appsfeatures', startup: 'ms-settings:startupapps', storage: 'ms-settings:storagesense',
  privacy: 'ms-settings:privacy', update: 'ms-settings:windowsupdate', personalization: 'ms-settings:personalization',
  accessibility: 'ms-settings:easeofaccess', about: 'ms-settings:about', power: 'ms-settings:powersleep', mouse: 'ms-settings:mousetouchpad',
  keyboard: 'ms-settings:typing', defaultapps: 'ms-settings:defaultapps', datetime: 'ms-settings:dateandtime',
};

// Processes that must never be closed by a request: Windows itself, shells, and Sammy.
const PROTECTED = ['system', 'idle', 'registry', 'smss', 'csrss', 'wininit', 'winlogon', 'services', 'lsass', 'svchost', 'dwm', 'explorer',
  'sihost', 'fontdrvhost', 'taskmgr', 'powershell', 'pwsh', 'cmd', 'conhost', 'windowsterminal', 'electron', 'node', 'sammy', 'claude'];
export function isProtectedApp(name) {
  const n = String(name || '').toLowerCase().replace(/\.exe$/, '').trim();
  return !n || PROTECTED.includes(n) || PROTECTED.some((p) => p.length > 4 && n.includes(p)) || n.includes('sammy');
}

const APP_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/;
const clampInt = (v, lo, hi, dflt) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : dflt; };

/** Validate arguments BEFORE anything runs. Returns { ok:true, args } with cleaned args, or { ok:false, error }. */
export function validateArgs(action, raw = {}) {
  const a = raw && typeof raw === 'object' ? raw : {};
  if (!SYSTEM_ACTIONS.includes(action)) return { ok: false, error: `unknown action "${action}". Valid: ${SYSTEM_ACTIONS.join(', ')}` };
  switch (action) {
    case 'volume_set': case 'brightness_set': {
      if (a.level === undefined || a.level === null || a.level === '') return { ok: false, error: `${action} needs "level" (0-100)` };
      const n = Number(a.level);
      if (!Number.isFinite(n) || n < 0 || n > 100) return { ok: false, error: `level must be a number from 0 to 100 (got ${JSON.stringify(a.level)})` };
      return { ok: true, args: { level: Math.round(n) } };
    }
    case 'settings_open': {
      const page = String(a.page || '').toLowerCase().trim();
      if (!SETTINGS_PAGES[page]) return { ok: false, error: `page must be one of: ${Object.keys(SETTINGS_PAGES).join(', ')}. For any other Settings page use computer_open_app with "settings <page>" (e.g. "settings printers").` };
      return { ok: true, args: { page } };
    }
    case 'app_close': {
      const app = String(a.app || '').trim();
      if (!APP_NAME.test(app)) return { ok: false, error: 'app must be a plain application name like "notepad" or "whatsapp" (letters, digits, space . _ -)' };
      if (isProtectedApp(app)) return { ok: false, error: `"${app}" is protected (Windows or Sammy itself) and is never closed by a request` };
      return { ok: true, args: { app } };
    }
    case 'clipboard_write': {
      if (typeof a.text !== 'string' || !a.text.length) return { ok: false, error: 'clipboard_write needs non-empty "text"' };
      if (a.text.length > 4000) return { ok: false, error: 'text is longer than 4000 characters' };
      return { ok: true, args: { text: a.text } };
    }
    default: return { ok: true, args: {} };
  }
}

/** The question to ask the user first, or null when the action is safe to run. Judged in code from the arguments. */
export function confirmFor(action, args = {}) {
  if (action === 'app_close') return `Close "${args.app}"? Anything unsaved in it may be lost.`;
  if (action === 'wifi_off') return 'Turn Wi-Fi off? Sammy\'s phone link and any online task will stop until it is back on.';
  return null;
}

/** True when the user's own request already asks for exactly this call ("notepad band karo", "turn wifi off"): asking
 *  "Close Notepad?" again would be a second yes for the same thing (the user's rule, 2026-12-07). Judged in code from the
 *  request text and the arguments; a call the model chose on its own (closing an app nobody named) still asks. */
export function userAskedFor(action, args = {}, request = '') {
  const t = ` ${String(request || '').toLowerCase().replace(/[^\p{L}\p{N}.\s-]+/gu, ' ').replace(/\s+/g, ' ')} `;
  if (action === 'app_close') {
    const app = String(args.app || '').toLowerCase().replace(/\.exe$/, '').trim();
    if (app.length < 2) return false;
    const named = t.includes(` ${app} `) || t.includes(` ${app}.exe `) || t.includes(` ${app.replace(/\s+/g, '')} `);
    return named && /\b(close|quit|exit|kill|shut|band|bandh|hatao|hata do)\b/.test(t);
  }
  if (action === 'wifi_off') return /\b(wi-?fi|wifi|wi fi)\b/.test(t) && /\b(off|band|bandh|disable|disconnect)\b/.test(t) && !/\b(on|chalu|enable)\s*(karo|kar do|kr)?\s*$/.test(t.trim());
  return false;
}

// ── PowerShell builders: FIXED text. The only values that ever vary are enum members or base64 ──────────
const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
const psq = (s) => String(s).replace(/'/g, "''");

const RADIO_PRELUDE = [
  'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
  '$null = [Windows.Devices.Radios.Radio,Windows.System.Devices,ContentType=WindowsRuntime]',
  "$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]",
  'function Await($op, $type) { $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); $null = $t.Wait(15000); $t.Result }',
  '$access = Await ([Windows.Devices.Radios.Radio]::RequestAccessAsync()) ([Windows.Devices.Radios.RadioAccessStatus])',
  "if ($access -ne 'Allowed') { Write-Output \"ACCESS|$access\"; exit }",
];
const RADIO_KIND = { wifi: 'WiFi', bluetooth: 'Bluetooth' };

function radioScript(kind, desired /* 'On' | 'Off' | null = just read */) {
  const lines = [...RADIO_PRELUDE,
    '$radios = Await ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]])',
    `$r = $radios | Where-Object { $_.Kind -eq '${RADIO_KIND[kind]}' } | Select-Object -First 1`,
    "if (-not $r) { Write-Output 'NORADIO'; exit }"];
  if (desired) {
    lines.push(`$res = Await ($r.SetStateAsync('${desired}')) ([Windows.Devices.Radios.RadioAccessStatus])`,
      'Start-Sleep -Milliseconds 800',
      '$radios = Await ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]])',
      `$r = $radios | Where-Object { $_.Kind -eq '${RADIO_KIND[kind]}' } | Select-Object -First 1`,
      'Write-Output "SET|$res"');
  }
  lines.push('Write-Output "STATE|$($r.Kind)|$($r.State)"');
  return lines.join('\n');
}

/** The fixed PowerShell for a script-kind action, or null when the action is delegated to the engine / opens Settings. */
export function buildScript(action, args = {}) {
  switch (action) {
    case 'wifi_on': return radioScript('wifi', 'On');
    case 'wifi_off': return radioScript('wifi', 'Off');
    case 'wifi_status': return radioScript('wifi', null);
    case 'bluetooth_on': return radioScript('bluetooth', 'On');
    case 'bluetooth_off': return radioScript('bluetooth', 'Off');
    case 'bluetooth_status': return radioScript('bluetooth', null);
    case 'apps_list':
      return "Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | ForEach-Object { 'APP|' + $_.ProcessName + '|' + $_.Id + '|' + ($_.MainWindowTitle -replace '\\|','/') }";
    case 'audio_devices_list':
      return "Get-PnpDevice -Class AudioEndpoint -Status OK -ErrorAction SilentlyContinue | ForEach-Object { 'DEV|' + ($_.FriendlyName -replace '\\|','/') }";
    case 'clipboard_read':
      return "$t = Get-Clipboard -Raw -ErrorAction SilentlyContinue; if ([string]::IsNullOrEmpty($t)) { 'EMPTY' } else { 'TEXT|' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($t)) }";
    case 'clipboard_write':
      return `Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64(args.text)}'))); `
        + "$t = Get-Clipboard -Raw -ErrorAction SilentlyContinue; if ([string]::IsNullOrEmpty($t)) { 'EMPTY' } else { 'TEXT|' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($t.TrimEnd(\"`r\",\"`n\"))) }";
    case 'app_close': {
      const prot = PROTECTED.map((p) => `'${p}'`).join(',');
      // CLOSE BY PROGRAM NAME ONLY. A title match must never close anything: "close whatsapp" would otherwise also close a
      // Chrome window titled "WhatsApp Web" with every tab in it. Title-only matches are listed (TITLE|) so the user can pick.
      return [
        `$name = ('${psq(args.app)}'.ToLower() -replace '\\.exe$',''); $prot = @(${prot})`,
        '$wins = @(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and ($prot -notcontains $_.ProcessName.ToLower()) -and ($_.ProcessName.ToLower() -notlike "*sammy*") })',
        '$procs = @($wins | Where-Object { $_.ProcessName.ToLower() -eq $name })',
        "if ($procs.Count -eq 0) {",
        '  $hits = @($wins | Where-Object { $_.MainWindowTitle.ToLower().Contains($name) })',
        "  if ($hits.Count -eq 0) { Write-Output 'NONE'; exit }",
        "  foreach ($h in $hits) { Write-Output ('TITLE|' + $h.ProcessName + '|' + $h.Id + '|' + ($h.MainWindowTitle -replace '\\|','/')) }",
        '  exit',
        '}',
        'foreach ($p in $procs) { try { [void]$p.CloseMainWindow() } catch {} }',
        'Start-Sleep -Milliseconds 2500',
        "foreach ($p in $procs) { $p.Refresh(); if ($p.HasExited) { Write-Output ('CLOSED|' + $p.ProcessName + '|' + $p.Id) } else { Write-Output ('STILLOPEN|' + $p.ProcessName + '|' + $p.Id) } }",
      ].join('\n');
    }
    default: return null;
  }
}

// ── Output → structured result. Pure; tested on recorded output. ────────────────────────────────────────
const lines = (raw) => String(raw ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

export function redactSecrets(text) {
  return String(text || '')
    .replace(/\b(?:sk|pk|rk|ghp|gho|xox[abp]|AIza)[-_A-Za-z0-9]{16,}\b/g, '[redacted key]')
    .replace(/\b(?:\d[ -]?){13,19}\b/g, (m) => (m.replace(/\D/g, '').length >= 13 ? '[redacted number]' : m))
    .replace(/(password|passwd|pwd|otp|cvv|secret|token)(\s*[:=]\s*)\S+/gi, '$1$2[redacted]');
}

const radioWord = { wifi: 'Wi-Fi', bluetooth: 'Bluetooth' };
export function parseRadio(kind, desired, raw) {
  const ls = lines(raw); const word = radioWord[kind];
  const acc = ls.find((l) => l.startsWith('ACCESS|'));
  if (acc) return { ok: false, error: `Windows did not allow Sammy to change ${word} (${acc.split('|')[1]}). Change it in Settings → ${kind === 'wifi' ? 'Network & internet' : 'Bluetooth & devices'}.` };
  if (ls.includes('NORADIO')) return { ok: false, error: `This PC reports no ${word} radio.` };
  const st = ls.find((l) => l.startsWith('STATE|')); const state = st ? st.split('|')[2] : null;
  if (!state) return { ok: false, error: `Could not read the ${word} state back from Windows.` };
  const want = desired || null;
  if (want && state !== want) return { ok: false, state, error: `Asked Windows to turn ${word} ${want.toLowerCase()}, but it still reports ${state.toLowerCase()}.` };
  return { ok: true, state, result: want ? `${word} is now ${state.toLowerCase()} (read back from Windows).` : `${word} is ${state.toLowerCase()}.` };
}

export function parseApps(raw) {
  return lines(raw).filter((l) => l.startsWith('APP|')).map((l) => { const [, app, pid, ...t] = l.split('|'); return { app, pid: Number(pid), title: t.join('|').slice(0, 120) }; });
}

export function parseClipboard(raw, { expect } = {}) {
  const l = lines(raw).find((x) => x === 'EMPTY' || x.startsWith('TEXT|'));
  if (!l || l === 'EMPTY') return { ok: true, empty: true, text: '' };
  let text = ''; try { text = Buffer.from(l.slice(5), 'base64').toString('utf8'); } catch { return { ok: false, error: 'clipboard text could not be decoded' }; }
  if (expect !== undefined) return { ok: true, text, matches: text.trimEnd() === String(expect).trimEnd() };
  return { ok: true, text, shown: redactSecrets(text).slice(0, 2000), truncated: text.length > 2000 };
}

export function parseClose(app, raw) {
  const ls = lines(raw);
  if (ls.includes('NONE') || !ls.length) return { ok: false, error: `No open window matches "${app}".` };
  // Nothing was closed: no PROGRAM has that name, but some window titles mention it. Hand back the list; never guess.
  const titled = ls.filter((l) => l.startsWith('TITLE|')).map((l) => { const [, a, pid, ...t] = l.split('|'); return { app: a, pid: Number(pid), title: t.join('|').slice(0, 100) }; });
  if (titled.length && !ls.some((l) => l.startsWith('CLOSED|') || l.startsWith('STILLOPEN|'))) {
    return { ok: false, needsChoice: true, closed: 0, candidates: titled.slice(0, 10),
      error: `No program is named "${app}", so I closed nothing. These windows mention it: ${titled.slice(0, 10).map((t) => `${t.app} — ${t.title}`).join('; ')}. Ask which one, then call app_close with that program name.` };
  }
  const closed = ls.filter((l) => l.startsWith('CLOSED|')).length; const open = ls.filter((l) => l.startsWith('STILLOPEN|')).length;
  if (open) return { ok: false, closed, stillOpen: open, error: `Asked "${app}" to close, but ${open} window${open > 1 ? 's are' : ' is'} still open — it is probably waiting for you to save or confirm.` };
  return { ok: true, closed, result: `Closed "${app}" (${closed} window${closed > 1 ? 's' : ''}; confirmed gone).` };
}

// ── The runner ───────────────────────────────────────────────────────────────────────────────────────────
const LEGACY = {
  volume_set: (a) => ['volume_set', { level: a.level }], volume_up: () => ['volume_dir', { dir: 'up', steps: 5 }], volume_down: () => ['volume_dir', { dir: 'down', steps: 5 }],
  mute: () => ['mute', { wantMute: true }], unmute: () => ['mute', { wantMute: false }], volume_status: () => ['volume_status', {}],
  brightness_set: (a) => ['brightness', { level: a.level }], brightness_status: () => ['brightness_status', {}],
  battery_status: () => ['battery', {}], disk_space: () => ['disk', {}],
  dnd_on: () => ['notifications_toggle', { on: false }], dnd_off: () => ['notifications_toggle', { on: true }], // DND on == toasts off (see actionEngine)
};

export function defaultDeps() {
  return {
    async runScript(script, timeoutMs = 20000) { const { ps } = await import('../actionEngine.js'); return ps(script, timeoutMs); },
    async runEngine(id, params) { const { getActionById, runAction } = await import('../actionEngine.js'); return runAction(getActionById(id), params, null, { preAuthorized: true }); },
    async openSettings(uri) { const C = await import('./computer.js'); return C.openApp(uri); },
  };
}

/** Run one typed action. Validates, runs through `deps`, reads back, and returns { ok, result|error, ... }. Never throws. */
export async function runSystemAction(action, rawArgs, deps = defaultDeps()) {
  const v = validateArgs(action, rawArgs);
  if (!v.ok) return { ok: false, error: v.error };
  const args = v.args;
  try {
    if (LEGACY[action]) {
      const [id, params] = LEGACY[action](args);
      const r = await deps.runEngine(id, params);
      return r?.ok ? { ok: true, result: r.message } : { ok: false, error: r?.message || 'did not work' };
    }
    if (action === 'settings_open') {
      const r = await deps.openSettings(SETTINGS_PAGES[args.page]);
      if (!r?.ok) return { ok: false, error: r?.error || 'could not open that Settings page' };
      const hint = args.page === 'nightlight' ? ' Windows has no supported script for the Night light switch, so flip it in the window that just opened (computer_read_window, then computer_click).'
        : args.page === 'sound' ? ' Windows has no supported script for choosing the default sound device, so pick it in the window that just opened (computer_read_window, then computer_click).' : '';
      return r.windowFound ? { ok: true, opened: args.page, result: `Opened Settings → ${args.page}.${hint}`, handoff: Boolean(hint) }
        : { ok: false, error: `Asked Windows to open Settings → ${args.page}, but no Settings window was observed.` };
    }
    const script = buildScript(action, args);
    const raw = await deps.runScript(script, action === 'app_close' ? 25000 : 20000);
    switch (action) {
      case 'wifi_on': return parseRadio('wifi', 'On', raw);
      case 'wifi_off': return parseRadio('wifi', 'Off', raw);
      case 'wifi_status': return parseRadio('wifi', null, raw);
      case 'bluetooth_on': return parseRadio('bluetooth', 'On', raw);
      case 'bluetooth_off': return parseRadio('bluetooth', 'Off', raw);
      case 'bluetooth_status': return parseRadio('bluetooth', null, raw);
      case 'apps_list': { const apps = parseApps(raw); return { ok: true, count: apps.length, apps: apps.slice(0, 40), result: apps.length ? apps.slice(0, 40).map((x) => `${x.app} — ${x.title}`).join('; ') : 'No windows with titles are open.' }; }
      case 'audio_devices_list': { const devs = lines(raw).filter((l) => l.startsWith('DEV|')).map((l) => l.slice(4)); return { ok: true, count: devs.length, devices: devs, result: devs.length ? devs.join('; ') : 'No active audio devices were reported.' }; }
      case 'clipboard_read': { const p = parseClipboard(raw); return p.ok ? { ok: true, empty: Boolean(p.empty), result: p.empty ? 'The clipboard is empty.' : p.shown, truncated: p.truncated } : p; }
      case 'clipboard_write': { const p = parseClipboard(raw, { expect: args.text }); return p.ok && p.matches ? { ok: true, result: `Copied ${args.text.length} characters to the clipboard (read back and matched).` } : { ok: false, error: 'The clipboard did not contain the text afterwards.' }; }
      case 'app_close': return parseClose(args.app, raw);
      default: return { ok: false, error: 'not implemented' };
    }
  } catch (e) { return { ok: false, error: String(e?.message || e).slice(0, 200) }; }
}
