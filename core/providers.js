// ─────────────────────────────────────────────────────────────────────────────
// core/providers.js — WHO can satisfy a capability on THIS machine?
//
// A browser is not a capability. Chrome, Firefox, Brave, Opera GX, JioSphere
// and Comet are PROVIDERS of one: browsing the web. The distinction is the
// whole architecture. When the product hardcodes a provider, it stops being a
// universal agent and becomes a script that happens to work on the machine it
// was written on.
//
// ── WHY THIS FILE EXISTS ────────────────────────────────────────────────────
// It was hardcoded, and measurably wrong. "open my browser" mapped to a literal
// 'msedge', and every browser-aware code path tested a fixed string list —
// chrome, msedge, firefox, brave, opera, vivaldi. Asked what browsers this
// machine has, Windows answers with eight, and TWO OF THEM ARE THE ONES THE
// USER ACTUALLY USES: JioSphere and Comet. Neither appears in any list in the
// codebase. So "open my browser" would have launched Edge — a browser they do
// not use — and been unable to name, find, or return to the ones they do.
//
// No list here is the source of truth. Windows registers every browser under
// Clients\StartMenuInternet and records the user's own default separately, so
// this asks the OS. A browser released tomorrow is discovered the same day it
// is installed, with no code change and no new entry in a table.
//
// ── WHAT A PROVIDER IS ──────────────────────────────────────────────────────
// Discovery answers "what COULD do this". It deliberately does not answer
// "what SHOULD" — that is preference and context, and lives elsewhere. Keeping
// them apart is what lets a user say "use Brave for searches" without the
// discovery layer needing to know what Brave is.
// ─────────────────────────────────────────────────────────────────────────────
import { ps } from '../agent/actionEngine.js';

/** Capabilities a provider can satisfy. Extend by adding a discoverer below. */
/**
 * The OS could not be asked what is installed. Distinct from "nothing is
 * installed", which is a real finding about a real machine.
 *
 * The difference decides what Sammy is allowed to SAY. "Nothing on this
 * machine can browse" is a strong claim, and on a machine with seven browsers
 * it is simply false — which is exactly what a failed registry read produced
 * while the discovery functions answered failure with an empty list.
 */
export class ProviderDiscoveryError extends Error {
  constructor(detail) {
    super(`provider discovery unavailable: ${detail}`);
    this.name = 'ProviderDiscoveryError';
  }
}

export const CAPABILITY = Object.freeze({
  BROWSE: 'browse',
  PLAY_MEDIA: 'play_media',
  EDIT_TEXT: 'edit_text',
  VIEW_DOCUMENT: 'view_document',
  VIEW_IMAGE: 'view_image',
  PLAY_VIDEO: 'play_video',
  EDIT_CODE: 'edit_code',
  SEND_MAIL: 'send_mail',
});

// ── WHAT A CAPABILITY IS DEFINED BY ─────────────────────────────────────────
// The ARTIFACT it acts on — a file extension or a URL scheme — and never a list
// of applications. That distinction is the whole point. Naming ".pdf" describes
// the thing the user has; naming "Acrobat" describes one machine's answer to it
// and is wrong on every other machine.
//
// Measured on this one: the user's own PDF handler is WPS Office, their .txt
// handler is the Store build of Notepad, and their image handler also claims
// .heic — a format no list in this codebase would have anticipated. Every one
// of those comes from Windows' own association data, so a program installed
// tomorrow is discovered the same day.
//
// Several extensions per capability because a capability is a JOB, not a file
// type: "show me this document" is the same job for a .pdf and a .docx.
const CAPABILITY_ARTIFACTS = Object.freeze({
  [CAPABILITY.BROWSE]: { schemes: ['https'] },
  [CAPABILITY.SEND_MAIL]: { schemes: ['mailto'] },
  [CAPABILITY.EDIT_TEXT]: { extensions: ['.txt', '.md'] },
  [CAPABILITY.VIEW_DOCUMENT]: { extensions: ['.pdf', '.docx'] },
  [CAPABILITY.VIEW_IMAGE]: { extensions: ['.png', '.jpg'] },
  [CAPABILITY.PLAY_VIDEO]: { extensions: ['.mp4', '.mkv'] },
  [CAPABILITY.EDIT_CODE]: { extensions: ['.js', '.py'] },
});

/**
 * The capability of opening THIS file, whatever it happens to be.
 *
 * The named capabilities above cover the jobs Sammy has words for. This covers
 * the rest: a user with a .heic, a .sketch or an extension invented next month
 * gets the same negotiation, because the question asked of Windows is the same
 * one either way. A capability that has to be added to a table before an
 * unfamiliar file can be opened is not universal.
 */
export function capabilityForFile(filePath) {
  const m = String(filePath || '').match(/(\.[A-Za-z0-9_+-]{1,12})$/);
  return m ? `open:${m[1].toLowerCase()}` : null;
}

/** The artifacts a capability is about, named or ad-hoc. */
function artifactsFor(capability) {
  if (CAPABILITY_ARTIFACTS[capability]) return CAPABILITY_ARTIFACTS[capability];
  const ad = String(capability || '').match(/^open:(\.[a-z0-9_+-]{1,12})$/i);
  return ad ? { extensions: [ad[1].toLowerCase()] } : null;
}

// Cached because enumerating the registry costs a PowerShell round trip and the
// set of installed applications does not change between two words of a
// sentence. Short enough that installing something mid-session is picked up.
const TTL_MS = Number(process.env.PROVIDER_CACHE_MS || 60_000);
const _cache = new Map();

function cached(key, produce, ttlMs = TTL_MS) {
  const hit = _cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = produce();
  const entry = { at: Date.now(), value };
  _cache.set(key, entry);
  // Also keep the RESOLVED array once it lands. cachedProviderIds() is
  // synchronous and a pending promise tells it nothing; without this the fast
  // path would never see a provider that had in fact been discovered.
  if (value && typeof value.then === 'function') {
    value.then((v) => { if (Array.isArray(v)) entry.value = v; }).catch(() => {});
  }
  return value;
}

// What is open changes on a different clock from what is installed, so it gets
// its own, much shorter life. Without one this was re-enumerating every window
// on the desktop for EVERY capability asked about — measured at ~1.1s a call,
// paid again on a query whose answer was otherwise entirely cached.
const RUNNING_TTL_MS = Number(process.env.PROVIDER_RUNNING_CACHE_MS || 5000);

/**
 * Everything discovery has already found, as a flat set of ids. SYNCHRONOUS.
 *
 * ── WHY A SYNCHRONOUS READ EXISTS AT ALL ────────────────────────────────────
 * The action table's match() functions are synchronous by design — they are the
 * fast path, and making them async would put an await in front of every
 * keystroke. But they need to know whether "jiosaavn" in "play bairan in
 * jiosaavn" is an application on this machine, and that is discovery's answer.
 *
 * So this reads the cache and never populates it. Empty is a truthful answer
 * meaning "discovery has not run yet", and every caller must treat it as "I do
 * not know" rather than "there is nothing" — the same distinction this file
 * draws everywhere else.
 *
 * ── WHY THAT SENTENCE WAS NOT ENOUGH ────────────────────────────────────────
 * It used to end "Boot warms it, so in practice it is populated before the
 * first message." Boot did NOT warm it — warmProviderDiscovery() below had
 * exactly one caller in the whole repository, a test — so the cold cache was
 * the steady state, not a startup race. And a bare Set cannot carry the
 * distinction the paragraph above demands: empty-because-unwarmed and
 * empty-because-nothing-is-installed are the same value, so the one caller
 * read the first as the second and told users an application they own is not
 * installed.
 *
 * A comment cannot enforce a three-state answer. providerDiscoveryWarmed()
 * exists so a caller can actually ASK which of the two an empty set means,
 * and boot now really does warm it (see server.js).
 */
export function cachedProviderIds() {
  const ids = new Set();
  for (const entry of _cache.values()) {
    const v = entry?.value;
    if (!v) continue;
    // Cached values are promises for the async discoverers; only already-
    // resolved arrays are readable synchronously, which is exactly the
    // "populated or not" distinction above.
    if (Array.isArray(v)) for (const p of v) { if (p?.id) ids.add(String(p.id).toLowerCase()); }
  }
  return ids;
}

/**
 * Has discovery actually produced a synchronously-readable answer yet?
 *
 * This is the third state cachedProviderIds() cannot express. `false` means "I
 * have not looked" and a caller MUST NOT conclude anything about what the
 * machine has; `true` means the set is a real answer and a name absent from it
 * is genuinely absent from this machine.
 *
 * Deliberately checks for a RESOLVED array rather than merely a cache entry: a
 * discovery still in flight is a pending promise, which tells a synchronous
 * reader exactly as much as no entry at all.
 */
export function providerDiscoveryWarmed() {
  for (const entry of _cache.values()) if (Array.isArray(entry?.value)) return true;
  return false;
}

/** Warm the discoverers so the synchronous read above has something to read. */
export async function warmProviderDiscovery() {
  await Promise.all([
    discoverBrowsers().catch(() => null),
    discoverInstalledApps().catch(() => null),
  ]);
  return cachedProviderIds().size;
}

/** Forget what was discovered — for tests, and for "I just installed it". */
export function _clearProviderCache() { _cache.clear(); }

// A registry key name is not a product name: Windows stores things like
// "Firefox-308046B0AF4A39CB" and "JioSphere.YIUSNQ2TFZT4FC3HPS53EGUHJI". The
// stable, matchable identity is the EXECUTABLE, which is also what every other
// part of this codebase already uses to find and control a running app.
function idFromExe(exePath) {
  const m = String(exePath || '').match(/([^\\/]+)\.exe/i);
  return m ? m[1].toLowerCase() : '';
}

// Friendly name from the registry key, with Windows' own noise removed. Only
// used for talking to the user — never for matching.
function tidyName(keyName) {
  return String(keyName || '')
    .replace(/[-.][A-Z0-9]{8,}$/i, '')     // Firefox-308046B0..., JioSphere.YIUSNQ2...
    .replace(/Stable$/i, '')               // OperaStable, Opera GXStable
    .replace(/\.EXE$/i, '')
    .trim();
}

/**
 * Every browser Windows knows about, plus which one the user chose as default.
 *
 * @returns {Promise<Array<{id,name,exe,isDefault,source}>>}
 */
export async function discoverBrowsers() {
  return cached('browsers', async () => {
    const script = [
      // The user's OWN default, which is a different question from "what is
      // installed" and the one that answers a bare "open my browser".
      "$def = ''",
      "try { $def = (Get-ItemProperty -Path 'HKCU:\\SOFTWARE\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice' -ErrorAction Stop).ProgId } catch {}",
      // DOUBLE quotes matter here. PowerShell only interprets backtick escapes
      // inside double-quoted strings, so the single-quoted version emitted a
      // literal `t and the parser never found its tab — the default browser was
      // silently never detected. The browser lines below always used double
      // quotes, which is exactly why they worked and this one did not.
      'Write-Output ("DEFAULT`t" + $def)',
      "foreach ($root in @('HKLM:\\SOFTWARE\\Clients\\StartMenuInternet','HKCU:\\SOFTWARE\\Clients\\StartMenuInternet')) {",
      '  Get-ChildItem $root -ErrorAction SilentlyContinue | ForEach-Object {',
      '    $cmd = (Get-ItemProperty ($_.PSPath + "\\shell\\open\\command") -ErrorAction SilentlyContinue).\'(default)\'',
      '    if ($cmd) { Write-Output ("B`t" + $_.PSChildName + "`t" + $cmd) }',
      '  }',
      '}',
    ].join('\n');

    let out = '';
    // NOT an empty list. A registry read that failed is not a machine with no
    // browsers, and the caller renders exactly that difference to the user.
    try { out = await ps(script, 12000); }
    catch (e) { throw new ProviderDiscoveryError(e?.message || 'could not read the browser registry'); }

    let defaultProgId = '';
    const found = new Map();
    for (const line of String(out || '').split(/\r?\n/)) {
      const parts = line.split('\t');
      if (parts[0] === 'DEFAULT') { defaultProgId = (parts[1] || '').trim(); continue; }
      if (parts[0] !== 'B') continue;
      const keyName = (parts[1] || '').trim();
      const exe = (parts[2] || '').trim().replace(/^"([^"]+)".*$/, '$1').replace(/\s+-.*$/, '');
      const id = idFromExe(exe);
      if (!id) continue;
      // Both registry hives list the same browser when it is installed per-user
      // and per-machine; the executable is what makes them the same thing.
      if (!found.has(id)) found.set(id, { id, name: tidyName(keyName), exe, isDefault: false, source: 'registry' });
    }

    // The default is recorded as a ProgId ("MSEdgeHTM", "FirefoxURL",
    // "ChromeHTML"), which is not an executable — matched loosely against the
    // ids actually discovered rather than through a lookup table of ProgIds
    // that would need a new entry per browser.
    if (defaultProgId) {
      const norm = defaultProgId.toLowerCase().replace(/(html?|url|htm)$/i, '');
      for (const p of found.values()) {
        if (norm.includes(p.id) || p.id.includes(norm) || norm.includes(p.name.toLowerCase().replace(/\s+/g, ''))) {
          p.isDefault = true;
          break;
        }
      }
    }
    return [...found.values()];
  });
}

/**
 * Every application Windows can launch by name.
 *
 * Browsers have a registry that says "I am a browser". Nothing equivalent
 * exists for media players, editors or anything else — so the honest answer to
 * "is JioSaavn available" is "is it installed", and the Start Menu is where
 * Windows keeps that.
 *
 * Deliberately NOT filtered against a list of known media apps. The moment this
 * file decides what counts as a music player, an app nobody thought of stops
 * being usable — which is the exact failure the provider model exists to avoid.
 * It reports what is installed; preference and context decide what to use.
 */
export async function discoverInstalledApps() {
  return cached('startapps', async () => {
    try {
      const out = await ps(
        'Get-StartApps -ErrorAction SilentlyContinue | ForEach-Object { Write-Output ("A`t" + $_.Name + "`t" + $_.AppID) }',
        15000,
      );
      const apps = [];
      for (const line of String(out || '').split(/\r?\n/)) {
        const [tag, name, appId] = line.split('\t');
        if (tag !== 'A' || !name || !appId) continue;
        apps.push({
          id: String(name).toLowerCase().replace(/\s+/g, ''),
          name: name.trim(),
          appId: appId.trim(),
          exe: null,
          isDefault: false,
          source: 'start-menu',
        });
      }
      return apps;
    } catch (e) {
      // Same reasoning as discoverBrowsers: "Get-StartApps did not answer" and
      // "this machine has no applications" are different facts, and only one
      // of them is ever true.
      throw new ProviderDiscoveryError(e?.message || 'could not read the Start Menu');
    }
  });
}

/**
 * Which of those are running right now.
 *
 * Running matters for provider choice: reusing a browser the user already has
 * open is less disruptive than launching a second one, and it is the only way
 * "go back to what I was doing" can mean anything.
 */
export async function runningProviders(providers) {
  if (!providers.length) return providers;
  try {
    // Shared across capabilities: "which processes have windows" is one fact
    // about the machine, not one per capability being negotiated.
    const live = await cached('running-processes', async () => {
      const { listWindows } = await import('../agent/actionEngine.js');
      const windows = await listWindows(10000);
      return new Set(windows.map((w) => String(w.process || '').toLowerCase()));
    }, RUNNING_TTL_MS);
    return providers.map((p) => ({ ...p, running: live.has(p.id) }));
  } catch {
    // Unknown is not false. A provider whose running-state could not be read
    // must not be reported as closed — that would send a plan to launch a
    // second copy of something already open.
    return providers.map((p) => ({ ...p, running: null }));
  }
}

// Windows answers "who can open this?" in four places, and they disagree in
// ways that matter. UserChoice is the user's OWN decision and outranks
// everything. OpenWithProgids is what installers registered. OpenWithList is
// what the user has actually reached for, which is evidence of preference even
// where they never set a default. Reading only one of them gives a confident,
// incomplete answer.
//
// ── WHY THIS SCRIPT IS DELIBERATELY PLAIN ───────────────────────────────────
// The first version resolved Store-app display names properly, with a C#
// P/Invoke to SHLoadIndirectString added via Add-Type and a here-string. It
// worked when run by hand and was a bad idea here: the here-string breaks the
// persistent PowerShell host's protocol, so every call silently fell back to
// spawning a fresh powershell.exe. Measured cost of that mistake — 10 seconds
// for one extension, 29 for two, and an outright failure on the third — for a
// lookup that belongs on an interactive path.
//
// So this reads registry values and nothing else. Names for Store apps are
// recovered afterwards in JavaScript, by joining on the AppUserModelID against
// the Start Menu list that is already discovered and already cached. Same
// answer, no compiler, and it runs on the fast host.
// Exported for tests: the strongest check on this layer is that the script it
// sends to Windows names no application, and that check needs to read it.
// The one place a caller-supplied string becomes part of a PowerShell script.
// Validated HERE, not only in the callers, because that is where it matters.
const SAFE_EXT = /^\.[a-z0-9_+-]{1,12}$/;
const SAFE_SCHEME = /^[a-z][a-z0-9.+-]{0,20}$/;

export function assocScriptFor(extensions = [], schemes = [], { richNames = false } = {}) {
  // ── WHY THIS RE-VALIDATES WHAT ITS CALLERS ALREADY VALIDATED ─────────────
  // Both callers filter their inputs, so nothing hostile reached here through
  // the public path. That is not the same as this function being safe, and a
  // red-team pass proved it: called directly, every payload landed intact.
  //
  //   assocScriptFor(['$(Get-Content $env:USERPROFILE\\.env)'])
  //   -> $hkcu.OpenSubKey("$fxBase\$(Get-Content $env:USERPROFILE\.env)\UserChoice")
  //
  // PowerShell EVALUATES $(...) inside a double-quoted string, so that reads
  // the user's environment file and pastes it into a registry path. `; ... ;`
  // and backtick-n do their own damage in the same position.
  //
  // Validation that lives only at the call site protects the call sites that
  // exist today. This function is exported, the next caller has not been
  // written yet, and a check one layer away is a check that will eventually be
  // forgotten. Anything not matching drops out silently rather than throwing:
  // a malformed extension is not an emergency, it is simply not a file type,
  // and the caller already treats "no handlers" as a real answer.
  const exts = (extensions || []).map((e) => String(e).toLowerCase()).filter((e) => SAFE_EXT.test(e));
  const schemeList = (schemes || []).map((x) => String(x).toLowerCase()).filter((x) => SAFE_SCHEME.test(x));

  const lines = [];
  // ── WHY THIS TALKS TO .NET AND NOT TO THE POWERSHELL REGISTRY PROVIDER ────
  // Same registry, same keys, same answers — and two orders of magnitude
  // apart. Measured on this machine, reading the handlers for one extension:
  //
  //   Get-ItemProperty with -EA Stop inside try/catch     ~15,000 ms
  //   Get-ItemProperty with -EA SilentlyContinue          ~12,300 ms
  //   [Microsoft.Win32.Registry] OpenSubKey                    108 ms
  //
  // Two separate costs were hiding in the obvious version. A missing key with
  // -EA Stop builds an exception and an error record: 4.1 SECONDS for a single
  // miss in PowerShell 5.1, and a miss is the normal case here — most ProgIds
  // have no Application key. Removing the exceptions left the provider itself,
  // which still charges about a second per probe once inside a loop.
  //
  // OpenSubKey returns $null for a key that is not there. No exception, no
  // provider, no cost for the common case of absence.
  //
  // This mattered in practice, not just on a stopwatch: at 15s a call, every
  // lookup blew through the persistent PowerShell host's timeout and silently
  // fell back to spawning a fresh powershell.exe, which is where the outright
  // failures came from.
  lines.push(
    '$hkcr = [Microsoft.Win32.Registry]::ClassesRoot',
    '$hkcu = [Microsoft.Win32.Registry]::CurrentUser',
    '$fxBase = "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts"',
    'function Emit($tag, $progid, $isDefault) {',
    '  if (-not $progid) { return }',
    '  $cmd = ""; $nm = ""; $aumid = ""; $desc = ""',
    '  $ck = $hkcr.OpenSubKey("$progid\\shell\\open\\command")',
    '  if ($ck) { $cmd = [string]$ck.GetValue("") }',
    '  $ak = $hkcr.OpenSubKey("$progid\\Application")',
    '  if ($ak) {',
    '    $nm = [string]$ak.GetValue("ApplicationName")',
    '    $aumid = [string]$ak.GetValue("AppUserModelID")',
    '    if (-not $aumid) { $aumid = [string]$ak.GetValue("AppUserModelId") }',
    '  }',
    // The executable's own product description is the OS's name for it and is
    // better than a basename — "Visual Studio Code" rather than "code". It is
    // also the one genuinely slow step left, because it pulls each candidate's
    // PE header off disk and waits for the antivirus filter on a cold file. Off
    // unless a caller asks, and no caller on the interactive path does.
    ...(richNames ? [
      '  if ($cmd) {',
      '    $exe = $cmd; if ($exe.StartsWith(\'"\')) { $exe = $exe.Substring(1); $exe = $exe.Substring(0, $exe.IndexOf(\'"\')) }',
      '    else { $sp = $exe.IndexOf(" "); if ($sp -gt 0) { $exe = $exe.Substring(0, $sp) } }',
      '    try { $desc = [string][System.Diagnostics.FileVersionInfo]::GetVersionInfo($exe).FileDescription } catch {}',
      '  }',
    ] : []),
    '  Write-Output ("$tag`t$progid`t$nm`t$cmd`t$aumid`t$isDefault`t$desc")',
    '}',
  );

  for (const ext of exts) {
    lines.push(
      // The user's own choice first, and flagged as such.
      `$uc = $hkcu.OpenSubKey("$fxBase\\${ext}\\UserChoice")`,
      'if ($uc) { Emit "H" ([string]$uc.GetValue("ProgId")) "True" }',
      `foreach ($k in @($hkcr.OpenSubKey("${ext}\\OpenWithProgids"), $hkcu.OpenSubKey("$fxBase\\${ext}\\OpenWithProgids"))) {`,
      '  if ($k) { foreach ($n in $k.GetValueNames()) { Emit "H" $n "False" } }',
      '}',
      // What they have actually opened these with. Plain executable names and
      // Store app ids, already usable without a ProgId lookup.
      `$ow = $hkcu.OpenSubKey("$fxBase\\${ext}\\OpenWithList")`,
      'if ($ow) { foreach ($n in $ow.GetValueNames()) { if ($n -ne "MRUList") { Write-Output ("L`t" + $ow.GetValue($n)) } } }',
    );
  }

  for (const sc of schemeList) {
    lines.push(
      `$su = $hkcu.OpenSubKey("SOFTWARE\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\${sc}\\UserChoice")`,
      'if ($su) { Emit "H" ([string]$su.GetValue("ProgId")) "True" }',
      `Emit "H" "${sc}" "False"`,
    );
  }
  return lines.join('\n');
}

/**
 * Who on this machine can open a file of this type.
 *
 * @param {string[]} extensions  e.g. ['.pdf', '.docx'] — artifact types, not apps
 */
export async function discoverForExtensions(extensions, { richNames = false } = {}) {
  const exts = (extensions || []).map((e) => String(e).toLowerCase())
    .filter((e) => SAFE_EXT.test(e));
  if (!exts.length) return [];
  return cached(`ext:${exts.join(',')}:${richNames ? 'rich' : 'fast'}`, async () => {
    let out = '';
    try { out = await ps(assocScriptFor(exts, [], { richNames }), richNames ? 40000 : 15000); }
    catch (e) { throw new ProviderDiscoveryError(e?.message || `could not read handlers for ${exts.join(', ')}`); }
    return nameStoreApps(providersFromAssocOutput(out));
  });
}

/** Who on this machine handles a URL scheme (https, mailto, …). */
export async function discoverForSchemes(schemes, { richNames = false } = {}) {
  const list = (schemes || []).map((x) => String(x).toLowerCase())
    .filter((x) => SAFE_SCHEME.test(x));
  if (!list.length) return [];
  return cached(`scheme:${list.join(',')}:${richNames ? 'rich' : 'fast'}`, async () => {
    let out = '';
    try { out = await ps(assocScriptFor([], list, { richNames }), richNames ? 40000 : 15000); }
    catch (e) { throw new ProviderDiscoveryError(e?.message || `could not read handlers for ${list.join(', ')}`); }
    return nameStoreApps(providersFromAssocOutput(out));
  });
}

// A Store app's registry name is an indirect resource string
// ("@{Microsoft.Windows.Photos_...?ms-resource://...}"), which is not something
// to put in front of a person. The Start Menu already knows its display name
// and is already discovered and cached, so this joins on the AppUserModelID
// rather than resolving the resource — no P/Invoke, and no guessing a product
// name from a package id, which would be inventing one.
async function nameStoreApps(providers) {
  const blank = (p) => !p.name || p.name.startsWith('@{');
  const needsJoin = providers.some((p) => blank(p) && p.aumid);

  let byFamily = new Map();
  if (needsJoin) {
    try {
      const apps = await discoverInstalledApps();
      for (const a of apps) {
        const fam = String(a.appId || '').split('!')[0].split('_')[0].toLowerCase();
        if (fam && !byFamily.has(fam)) byFamily.set(fam, a.name);
      }
    } catch { /* the Start Menu is unavailable; the fallbacks below still name it */ }
  }

  return providers.map((p) => {
    if (!blank(p)) return p;
    // In order of how much the OS actually vouches for the name: what the Start
    // Menu displays, then the executable's own basename. The id is last and is
    // never dressed up as something friendlier than it is.
    const fam = p.aumid ? String(p.aumid).split('!')[0].split('_')[0].toLowerCase() : '';
    const fromStart = fam ? byFamily.get(fam) : null;
    const fromExe = p.exe ? tidyName(String(p.exe).split(/[\\/]/).pop().replace(/\.exe$/i, '')) : '';
    return { ...p, name: fromStart || fromExe || p.id };
  });
}

// Rows in, providers out. Kept separate from the readers above so the extension
// and scheme paths produce identically-shaped answers — a provider discovered
// through a file type and one discovered through a URL scheme are the same kind
// of thing and must be comparable.
function providersFromAssocOutput(out) {
  const found = new Map();
  const add = (p) => {
    if (!p.id) return;
    const prev = found.get(p.id);
    // isDefault is sticky: one source saying "this is the user's choice" is not
    // undone by another source listing it as merely available.
    if (prev) {
      prev.isDefault = prev.isDefault || p.isDefault;
      if ((!prev.name || prev.name === prev.id) && p.name) prev.name = p.name;
      if (!prev.exe && p.exe) prev.exe = p.exe;
      if (!prev.aumid && p.aumid) prev.aumid = p.aumid;
      return;
    }
    found.set(p.id, p);
  };

  for (const raw of String(out || '').split(/\r?\n/)) {
    const line = raw.replace(/\r$/, '');
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const tag = parts[0];

    if (tag === 'H') {
      const [, progid, name, cmd, aumid, isDefault, desc] = parts;
      const exe = exeFromCommand(cmd);
      const id = idFromExe(exe) || idFromAumid(aumid);
      if (!id) continue;                       // unlaunchable and unnameable
      // Left EMPTY when there is no real name, rather than filled with the
      // ProgId. A ProgId looks enough like a name to pass every later check —
      // "KWPS.PDF.9" and "AppX43hnxtbyyps62jhe9sqpdzxn1790zetc" both reached
      // the display path that way — so the honest blank is what lets the Start
      // Menu join below actually run.
      const clean = (desc || '').trim() || (name || '').trim();
      add({
        id,
        name: clean && !clean.startsWith('@{') ? clean : '',
        exe: exe || null,
        aumid: (aumid || '').trim() || null,
        isDefault: isDefault === 'True',
        source: 'file-association',
      });
      continue;
    }

    if (tag === 'L') {
      // An OpenWithList entry: either a bare executable name or a Store app id.
      const v = (parts[1] || '').trim();
      if (!v) continue;
      if (v.includes('!')) {
        const id = idFromAumid(v);
        if (id) add({ id, name: '', exe: null, aumid: v, isDefault: false, source: 'opened-with-before' });
      } else {
        const id = idFromExe(v);
        if (id) add({ id, name: tidyName(v.replace(/\.exe$/i, '')), exe: v, aumid: null, isDefault: false, source: 'opened-with-before' });
      }
    }
  }
  return [...found.values()];
}

// "C:\...\wps.exe" /prometheus /pdf "%1"  ->  C:\...\wps.exe
function exeFromCommand(cmd) {
  const c = String(cmd || '').trim();
  if (!c) return '';
  const quoted = c.match(/^"([^"]+)"/);
  if (quoted) return quoted[1];
  const bare = c.match(/^(\S+\.exe)/i);
  return bare ? bare[1] : '';
}

// Microsoft.WindowsNotepad_8wekyb3d8bbwe!App -> microsoft.windowsnotepad
// A package family is a stable identity for a Store app, which has no
// executable to be identified by.
function idFromAumid(aumid) {
  const a = String(aumid || '').trim();
  if (!a || !a.includes('!')) return '';
  return a.split('!')[0].split('_')[0].toLowerCase();
}

// ── artifact → capability → provider → MODALITY ─────────────────────────────
// Choosing WHO opens something is only most of the answer. The rest is HOW it
// will be driven once open, and that is not a property of the application — it
// is a property of this machine, right now, with that application in the state
// it is actually in.
//
// The same browser is DOM-drivable when it was started with a debugging port
// and only vision-drivable when it was not. A document viewer may expose a full
// accessibility tree or none at all depending on which of its windows has
// focus. So this is measured, never assumed, and never inferred from a name.
//
// ── WHY "NOT RUNNING" IS ITS OWN ANSWER ─────────────────────────────────────
// A provider that is closed has no window to read and no debugging port to
// attach to, so its modality is genuinely unknown until it opens. Reporting a
// guess there would be the same false confidence this codebase keeps finding:
// the honest answer is UNKNOWN, and the caller can open it and ask again.
export const MODALITY = Object.freeze({
  DOM: 'dom',           // structured, addressable, and cheapest by far
  UIA: 'uia',           // the OS accessibility tree
  VISION: 'vision',     // pixels, when nothing structured is exposed
  UNKNOWN: 'unknown',   // not running — ask again once it is
});

/**
 * How could this provider actually be driven, right now?
 *
 * @param {object} provider  one discovered by discoverProviders()
 * @returns {Promise<{modality:string, why:string, evidence:string[]}>}
 */
export async function modalityFor(provider) {
  const evidence = [];
  if (!provider?.id) return { modality: MODALITY.UNKNOWN, why: 'no provider', evidence };

  // 1. A live debugging port is the strongest evidence there is, but it belongs
  //    to ONE browser — the one started with it — so the port being open does
  //    not make every browser DOM-drivable. It has to be this one.
  try {
    const { cdpAvailable } = await import('../agent/computer/cdpAutomation.js');
    if (await cdpAvailable()) {
      evidence.push('a debugging port is answering');
      const attached = await cdpAttachedBrowser();
      if (attached) {
        evidence.push(`it belongs to ${attached}`);
        const a = attached.toLowerCase().replace(/[^a-z]/g, '');
        const id = String(provider.id).toLowerCase().replace(/[^a-z]/g, '');
        const name = String(provider.name || '').toLowerCase().replace(/[^a-z]/g, '');
        if (a && (a.includes(id) || id.includes(a) || (name && (a.includes(name) || name.includes(a))))) {
          return { modality: MODALITY.DOM, why: `${provider.name || provider.id} is attached to a debugging port`, evidence };
        }
        evidence.push('but not to this provider');
      } else {
        evidence.push('though which browser it belongs to could not be read');
      }
    } else {
      evidence.push('no debugging port');
    }
  } catch { evidence.push('the browser automation layer could not be asked'); }

  // 2. Otherwise: is it open, and does its window expose a readable tree?
  //    listWindows already reports perceivability three ways, and REFUSED is
  //    deliberately not the same as EMPTY.
  let windows = null;
  try {
    const { listWindows } = await import('../agent/actionEngine.js');
    windows = await listWindows(10000);
  } catch {
    evidence.push('the window list could not be read');
    return { modality: MODALITY.UNKNOWN, why: 'could not look at what is open', evidence };
  }

  const mine = windows.filter((w) => String(w.process || '').toLowerCase() === String(provider.id).toLowerCase());
  if (!mine.length) {
    evidence.push('not currently open');
    return { modality: MODALITY.UNKNOWN, why: `${provider.name || provider.id} is not running — its modality is not knowable until it is`, evidence };
  }

  if (mine.some((w) => w.perceivable === 'UIA')) {
    evidence.push(`${mine.length} window(s) open, at least one structurally readable`);
    return { modality: MODALITY.UIA, why: 'its window exposes an accessibility tree', evidence };
  }
  if (mine.some((w) => w.perceivable === 'VISION_ONLY')) {
    evidence.push('open, but exposes no readable tree');
    return { modality: MODALITY.VISION, why: 'nothing structured is exposed, so pixels are the only way in', evidence };
  }

  // Every window answered UNKNOWN — the accessibility layer REFUSED rather than
  // returning nothing, which is not evidence of absence.
  evidence.push('open, but the accessibility layer refused rather than answered');
  return { modality: MODALITY.UNKNOWN, why: 'could not determine how it can be driven', evidence };
}

// Which browser owns the live debugging port, by its own account.
async function cdpAttachedBrowser() {
  try {
    const host = process.env.CDP_HOST || '127.0.0.1';
    const port = process.env.CDP_PORT || 9222;
    const r = await fetch(`http://${host}:${port}/json/version`, { signal: AbortSignal.timeout(2500) });
    if (!r.ok) return null;
    const j = await r.json();
    return typeof j?.Browser === 'string' ? j.Browser : null;
  } catch { return null; }
}

/**
 * Everything on this machine that can satisfy a capability.
 *
 * @param {string} capability  one of CAPABILITY
 * @returns {Promise<{capability:string, providers:Array, evidence:string}>}
 */
export async function discoverProviders(capability) {
  if (capability === CAPABILITY.BROWSE) {
    let found;
    try { found = await runningProviders(await discoverBrowsers()); }
    catch (e) {
      // "Windows reports no registered browser" is a claim about the machine.
      // Saying it because the registry read timed out is how Sammy ends up
      // telling someone with seven browsers installed that they have none.
      return { capability, providers: [], unknown: true, evidence: `could not ask Windows which browsers are installed (${e.message})` };
    }
    return {
      capability,
      providers: found,
      evidence: found.length
        ? `${found.length} browser(s) registered with Windows: ${found.map((p) => p.name).join(', ')}`
        : 'Windows reports no registered browser',
    };
  }

  if (capability === CAPABILITY.PLAY_MEDIA) {
    // Media has no single registry the way browsers do, so this is deliberately
    // the union of two honest sources rather than a guess: dedicated players
    // that are actually RUNNING, and every browser (any of which can play from
    // a streaming site). Nothing is assumed installed.
    let browsers;
    try { browsers = await runningProviders(await discoverBrowsers()); }
    catch (e) {
      return { capability, providers: [], unknown: true, evidence: `could not ask Windows what is installed (${e.message})` };
    }
    let players = [];
    try {
      const { listWindows } = await import('../agent/actionEngine.js');
      const windows = await listWindows(10000);
      // Identified by having a window, not by being on a list of known players.
      // A media app nobody has heard of is a candidate on the same terms.
      players = [...new Map(windows
        .filter((w) => w.process && !browsers.some((b) => b.id === w.process.toLowerCase()))
        .map((w) => [w.process.toLowerCase(), {
          id: w.process.toLowerCase(), name: w.process, exe: null,
          isDefault: false, running: true, source: 'running-window',
        }])).values()];
    } catch { /* browsers alone still answer the capability */ }

    // Installed-but-closed applications matter here. "Don't use Spotify, I use
    // JioSaavn" is only honourable if JioSaavn counts as AVAILABLE while it is
    // shut — otherwise the preference resolves to "not installed" and gets
    // skipped, and the user is told their own choice is unavailable while it
    // sits in their Start Menu.
    const installed = await discoverInstalledApps();
    const seen = new Set([...players, ...browsers].map((p) => p.id));
    const alsoInstalled = installed
      .filter((a) => !seen.has(a.id))
      .map((a) => ({ ...a, running: false }));

    // Running first, then browsers, then everything merely installed. The order
    // is the default-pick order: reuse what is open, fall back to something
    // that can stream, and only then reach for a cold application.
    const providers = [...players, ...browsers, ...alsoInstalled];
    return {
      capability,
      providers,
      evidence: `${players.length} running application(s), ${browsers.length} browser(s) and `
        + `${alsoInstalled.length} other installed application(s) could play media`,
    };
  }

  // ── Everything else, answered by asking Windows about the ARTIFACT ───────
  // No branch per capability and no list of applications: the capability names
  // a file type or a URL scheme, and the OS names who handles it. A capability
  // invented at runtime for an unfamiliar file ("open:.heic") arrives here and
  // is answered exactly like a built-in one.
  const artifacts = artifactsFor(capability);
  if (artifacts) {
    let found;
    try {
      const [byExt, byScheme] = await Promise.all([
        artifacts.extensions ? discoverForExtensions(artifacts.extensions) : Promise.resolve([]),
        artifacts.schemes ? discoverForSchemes(artifacts.schemes) : Promise.resolve([]),
      ]);
      // Merged on identity, because one application commonly handles both.
      const merged = new Map();
      for (const prov of [...byExt, ...byScheme]) {
        const prev = merged.get(prov.id);
        if (prev) { prev.isDefault = prev.isDefault || prov.isDefault; continue; }
        merged.set(prov.id, { ...prov });
      }
      found = [...merged.values()];
    } catch (e) {
      return { capability, providers: [], unknown: true, evidence: `could not ask Windows who handles ${capability} (${e.message})` };
    }

    // Which of them is already open is the same question as for browsers, and
    // is answered by the same code rather than a second copy of it.
    let withRunning = found;
    try { withRunning = await runningProviders(found); } catch { /* running-state unknown; providers still stand */ }

    const what = [...(artifacts.extensions || []), ...(artifacts.schemes || [])].join(', ');
    return {
      capability,
      providers: withRunning,
      evidence: withRunning.length
        ? `${withRunning.length} application(s) registered with Windows for ${what}: ${withRunning.map((p) => p.name).join(', ')}`
        : `Windows reports no handler for ${what}`,
    };
  }

  return { capability, providers: [], evidence: `no discoverer is implemented for "${capability}"` };
}

/**
 * The whole question, answered: who should do this, here, for this user?
 *
 * Discovery and preference are separate concerns and stay separate files. This
 * is the one place they meet, so every caller gets the SAME ordering rather
 * than each re-deriving it slightly differently:
 *
 *   1. what the user asked for, at the narrowest scope that applies
 *   2. what they configured earlier through the older app-defaults store
 *   3. what the OPERATING SYSTEM has as their default
 *   4. something already running — reusing an open window beats launching
 *   5. anything installed that can do it
 *
 * Every rung is skipped if what it names is not actually available, which is
 * what makes an uninstalled favourite a detour rather than a dead end.
 *
 * The `why` is not decoration: when Sammy says "opening Brave" the user should
 * be able to ask why and get "because you told me to use Brave for searches"
 * rather than a shrug. It is also what makes a wrong choice correctable —
 * you cannot correct a decision nobody can explain.
 *
 * @returns {Promise<{provider:object|null, why:string, source:string, considered:Array}>}
 */
export async function chooseProvider(capability, storageKey, {
  context = null, service = null, missionId = null, legacyDefault = null,
} = {}) {
  const { providers, unknown: discoveryUnknown, evidence } = await discoverProviders(capability);
  const considered = [];
  // A favourite that exists but is not installed here. Set by the preference
  // rung, reported by whichever rung ends up answering.
  let missingFavourite = null;
  // Attaches the skipped favourite to whatever answer a lower rung produces,
  // so the substitution is visible in the sentence the user actually hears.
  const withMissing = (result) => (missingFavourite
    ? { ...result, preferenceUnavailable: missingFavourite,
        why: `${result.why} (${missingFavourite} isn't installed here)` }
    : result);
  if (discoveryUnknown) considered.push({ rung: 'discovery', outcome: evidence });

  const byId = (id) => providers.find((p) => p.id === String(id || '').toLowerCase());

  // 1. What the user actually said, honouring scope.
  if (storageKey) {
    try {
      const { resolveProvider } = await import('./preferences.js');
      const pref = resolveProvider(storageKey, { capability, context, service, missionId, available: providers });
      // The preference layer's OWN walk is carried through, not flattened to
      // its verdict. "Comet, because you said so" and "Comet, because the
      // browser you actually asked for is uninstalled" are different answers to
      // the user, and only the second one tells them something they need to
      // know. A choice nobody can explain also cannot be corrected.
      for (const step of pref.considered || []) {
        considered.push({
          rung: `preference:${step.scope}`,
          outcome: step.usable ? step.provider : `${step.provider} preferred but not available`,
        });
      }
      considered.push({ rung: 'preference', outcome: pref.provider || pref.why });
      // A preference that named something uninstalled is worth surfacing, not
      // swallowing: the user should learn their favourite is missing rather
      // than silently getting a different browser.
      //
      // This used to sit BELOW the success return, which made it unreachable
      // in the case it was written for. Someone whose narrowest favourite had
      // been uninstalled got a different browser and no explanation, because
      // resolution succeeded at a broader scope and returned before ever
      // getting here. Noted first, then reported alongside whatever was
      // actually chosen.
      if (pref.preferenceUnavailable) {
        considered.push({ rung: 'preference', outcome: `"${pref.preferenceUnavailable}" preferred but not installed` });
        // Remembered for EVERY rung below, not just this one. Fixed once for
        // the preference rung and still wrong everywhere else: when the
        // favourite is missing and resolution falls through to the OS default,
        // the answer was "Microsoft Edge is your system default" with no hint
        // that Brave was asked for and could not be used. From the user's side
        // that is indistinguishable from being ignored.
        missingFavourite = pref.preferenceUnavailable;
      }
      if (pref.provider) {
        const hit = byId(pref.provider);
        if (hit) {
          const missing = pref.preferenceUnavailable
            ? ` (${pref.preferenceUnavailable} isn't installed here)` : '';
          return {
            provider: { ...hit, account: pref.account || null },
            why: `you asked for ${hit.name} — ${pref.why}${missing}`,
            preferenceUnavailable: pref.preferenceUnavailable,
            source: 'preference',
            considered,
          };
        }
      }
    } catch { considered.push({ rung: 'preference', outcome: 'unavailable' }); }
  }

  // 2. The older flat app-defaults store, so anything configured before scoped
  //    preferences existed keeps working.
  if (legacyDefault) {
    const hit = byId(legacyDefault) || providers.find((p) => p.exe && p.exe.toLowerCase().includes(String(legacyDefault).toLowerCase()));
    considered.push({ rung: 'legacy-default', outcome: hit ? hit.id : `"${legacyDefault}" not installed` });
    if (hit) return withMissing({ provider: hit, why: `${hit.name} is your configured default`, source: 'legacy-default', considered });
  }

  // 3. The user's own OS-level choice. They already told Windows; asking them
  //    again would be the interruption the directive warns about.
  const osDefault = providers.find((p) => p.isDefault);
  considered.push({ rung: 'os-default', outcome: osDefault ? osDefault.id : 'none registered' });
  if (osDefault) return withMissing({ provider: osDefault, why: `${osDefault.name} is your system default`, source: 'os-default', considered });

  // 4. Already open. Cheaper for the machine and less disruptive for the human.
  const running = providers.find((p) => p.running === true);
  considered.push({ rung: 'running', outcome: running ? running.id : 'none running' });
  if (running) return withMissing({ provider: running, why: `${running.name} is already open`, source: 'running', considered });

  // 5. Anything at all.
  if (providers.length) {
    return withMissing({ provider: providers[0], why: `${providers[0].name} is available`, source: 'available', considered });
  }

  // Honest nothing — but only when it IS nothing. Inventing a provider here is
  // how "I opened your browser" gets said on a machine that has none; asserting
  // "nothing can do this" after a failed registry read is the mirror image of
  // the same dishonesty, and it is the one that fires on a machine with seven
  // browsers installed.
  if (discoveryUnknown) {
    return {
      provider: null, unknown: true, source: 'unknown',
      why: `I could not find out what on this machine can ${capability}`,
      considered,
    };
  }
  return { provider: null, why: `nothing on this machine can ${capability}`, source: 'none', considered };
}
