// ─────────────────────────────────────────────────────────────────────────────
// core/deviceProfile.js — what THIS device can actually do, distinct from what
// Sammy KNOWS HOW to do (core/capabilities.js). Two different users on two
// different machines can get different answers from the same capability id:
// communication.whatsapp.send is globally known, but only available on
// whichever devices actually have WhatsApp Desktop installed.
//
// Read-only, zero side effects — safe to call anytime, including before an
// action decides whether to attempt a device-control fallback at all (see
// docs/sammy-build/03-REQUIREMENTS-REGISTRY.md CAP-003). This is the first,
// narrow slice of a full DeviceProfile (OS/RAM/screens/mic/camera/permissions)
// — app-presence detection only, because that's what CAP-002 (WhatsApp visual
// contact resolution) actually needs before attempting anything.
// ─────────────────────────────────────────────────────────────────────────────
import os from 'os';
import { execFile } from 'child_process';

// Self-contained PowerShell runner — deliberately does NOT import agent/actionEngine.js's
// ps() (which will need to call INTO this module for capability checks before
// attempting device actions; importing back would create a circular dependency).
// A one-off spawn per query is fine here — these are infrequent, cached checks,
// not the hot path ps()'s persistent host is optimized for.
// Absolute path to powershell.exe — a bare 'powershell.exe' resolves through
// the PATH env var, and under launchers with a stripped/POSIX-style PATH the
// spawn fails silently (ENOENT → ''), making EVERY app read as "not
// installed". Verified live 2026-07-11: this machine has WhatsApp + Chrome,
// and bare-name spawning reported all of them missing. System32 never moves.
const PSHELL = `${process.env.SystemRoot || 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;

function runPs(script, timeoutMs = 6000) {
  return new Promise((resolve) => {
    const b64 = Buffer.from(script, 'utf16le').toString('base64');
    const child = execFile(
      PSHELL,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', b64],
      { timeout: timeoutMs, windowsHide: true },
      (err, stdout) => resolve(err ? '' : String(stdout || '').trim())
    );
    child.on('error', () => resolve(''));
  });
}

// App name -> how to detect it on Windows. `protocol` checks the URI scheme
// is registered (HKCR\<scheme>) — the same mechanism the app already launches
// via (Start-Process 'whatsapp:'), so "installed" here means "the exact launch
// path Sammy would use actually works," not just "a package is present."
const APP_DETECTORS = {
  whatsapp: { protocol: 'whatsapp' },
  telegram: { protocol: 'tg' },
  spotify: { protocol: 'spotify' },
  chrome: { processNames: ['chrome'] },
  vscode: { processNames: ['Code'] },
};

let _cache = null; // per-process cache — device installed-app set doesn't change mid-session
let _cacheAt = 0;
const CACHE_TTL_MS = 10 * 60_000;

async function protocolRegistered(scheme) {
  if (os.platform() !== 'win32') return false;
  try {
    // FOUND LIVE (2026-07-11, a real user's machine): the old check used
    // `Test-Path "HKCR:\..."` — but the HKCR: PSDrive does NOT exist by
    // default in a fresh PowerShell process, so the whole script errored and
    // detection reported "not installed" for a WhatsApp that launched fine
    // via the exact same protocol one message later. Use the Registry::
    // provider (always available, no drive mapping needed) and also check
    // HKCU\Software\Classes, where per-user/Store installs register schemes.
    const out = await runPs(
      `$ok = (Test-Path "Registry::HKEY_CLASSES_ROOT\\${scheme}") -or (Test-Path "Registry::HKEY_CURRENT_USER\\Software\\Classes\\${scheme}"); if ($ok) { "yes" } else { "no" }`,
      5000
    );
    return /yes/i.test(out || '');
  } catch { return false; }
}

// Modern (Store/MSIX) apps don't create classic Start Menu .lnk shortcuts, so
// the shortcut check below misses them entirely — Get-StartApps sees every
// launchable app regardless of install type. This is the same registry the
// open_app action already launches from, so "found here" = "actually openable."
async function startAppsHas(nameFragment) {
  if (os.platform() !== 'win32') return false;
  try {
    const out = await runPs(
      `$a = Get-StartApps -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "*${nameFragment}*" } | Select-Object -First 1; if ($a) { "yes" } else { "no" }`,
      8000
    );
    return /yes/i.test(out || '');
  } catch { return false; }
}

// Fallback / supplementary check: is the app's process findable via Start Menu
// shortcut or a currently-running process. Not exhaustive, but useful when the
// protocol check is inconclusive (e.g. registry read blocked by policy).
async function startMenuShortcutExists(nameFragment) {
  if (os.platform() !== 'win32') return false;
  try {
    const out = await runPs(
      `$paths = @("$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs", "$env:ProgramData\\Microsoft\\Windows\\Start Menu\\Programs"); ` +
      `$hit = Get-ChildItem -Path $paths -Recurse -Filter "*${nameFragment}*" -ErrorAction SilentlyContinue | Select-Object -First 1; ` +
      `if ($hit) { "yes" } else { "no" }`,
      6000
    );
    return /yes/i.test(out || '');
  } catch { return false; }
}

// Real detection — never assumed, never hardcoded to any one user's install.
export async function isAppInstalled(appName) {
  const key = (appName || '').toLowerCase().trim();
  const detector = APP_DETECTORS[key];
  if (!detector) return { known: false, installed: false, reason: `no detector defined for "${appName}"` };

  if (detector.protocol) {
    const viaProtocol = await protocolRegistered(detector.protocol);
    if (viaProtocol) return { known: true, installed: true, reason: `URI scheme "${detector.protocol}:" is registered` };
  }
  const viaStartApps = await startAppsHas(key);
  if (viaStartApps) return { known: true, installed: true, reason: 'found in the Start apps list' };
  const viaShortcut = await startMenuShortcutExists(key);
  if (viaShortcut) return { known: true, installed: true, reason: 'Start Menu shortcut found' };
  return { known: true, installed: false, reason: `no registered "${detector.protocol || key}:" handler, not in the Start apps list, and no Start Menu shortcut found` };
}

export async function getDeviceProfile({ forceRefresh = false } = {}) {
  if (!forceRefresh && _cache && Date.now() - _cacheAt < CACHE_TTL_MS) return _cache;
  const apps = {};
  for (const name of Object.keys(APP_DETECTORS)) {
    apps[name] = await isAppInstalled(name).catch(() => ({ known: false, installed: false, reason: 'detection failed' }));
  }
  _cache = {
    platform: os.platform(),
    osRelease: os.release(),
    arch: os.arch(),
    hostname: os.hostname(),
    apps,
  };
  _cacheAt = Date.now();
  return _cache;
}
