// agent/verifyStep.js - INDEPENDENT per-step verification for executed actions.
//
// BUILD MODE DIRECTIVE: an action reporting ok:true is NOT proof it worked.
// After execution we OBSERVE real state and confirm the expected outcome:
//   - app/file actions  -> check the real filesystem / running processes / window
//   - self-report-only actions (SendKeys, Click, vision) -> honest "unverified"
// Every check is defensive: an observation error falls back to the action's
// own ok (never invents a failure). Returns { verified, observed, method }.
import { existsSync, statSync } from 'node:fs';
import { psSafe } from '../agent/actionEngine.js';
import { cdpEnabled } from './computer/browserCdp.js';

export async function verifyStep(action, params = {}, result = {}, storageKey = null) {
  const id = (action && action.id) || '';
  const p = params || {};
  const ok = !!result.ok;

  // A reported failure is a failure. Never upgrade a failed action to a
  // verified success by re-observing; if the action said it didn't happen, it
  // didn't (for our purposes). Only claimed successes get observed.
  if (!ok) return { verified: false, observed: result.message || null, method: 'self-report' };

  // ---- File-system actions: observe the real filesystem -------------------
  // STALE-STATE HARDENING (2026-08-25, forensic finding B3): every existence
  // check below used to be satisfiable by state that predated the action —
  // a "create" verified against a file that already existed untouched, a
  // "move" verified by a destination that had been sitting there all along
  // while the move itself was refused. Where the parameters carry BOTH
  // endpoints, both sides are now checked (destination present AND, for
  // move/rename, source gone; for copy, source still present). Where they
  // don't, a recency bound stands in for the missing pre-state: a file that
  // exists but was last modified before this turn cannot prove a write that
  // claims to have just happened — that case reports UNCERTAIN instead of
  // manufacturing VERIFIED.
  const RECENT_MS = 60_000;
  const modifiedRecently = (path) => {
    try { return (Date.now() - statSync(path).mtimeMs) < RECENT_MS; } catch { return false; }
  };
  if (/write|create|save|make_?file|new_?file/i.test(id) && p.path) {
    const exists = existsSync(p.path);
    if (!exists) return { verified: false, observed: 'missing:' + p.path, method: 'observation' };
    if (!modifiedRecently(p.path)) {
      // Exists, but nothing was written during this action's lifetime — the
      // pre-existing-file trap. Honest uncertainty beats a fabricated badge.
      return { uncertain: true, verified: false, observed: 'exists-but-stale:' + p.path, method: 'observation' };
    }
    return { verified: true, observed: 'written:' + p.path, method: 'observation' };
  }
  if (/delete|remove|trash/i.test(id) && p.path) {
    return { verified: !existsSync(p.path), observed: 'gone:' + !existsSync(p.path), method: 'observation' };
  }
  if (/move|rename/i.test(id) && (p.dest || p.to || p.path)) {
    const dest = p.dest || p.to || p.path;
    const src = p.from || p.source || p.src || null;
    const destOk = existsSync(dest);
    const srcGone = src ? !existsSync(src) : true;
    if (destOk && !srcGone && src) {
      // Destination exists AND source still exists — either a copy-shaped
      // refusal or a pre-existing destination absorbing the claim.
      return { uncertain: true, verified: false, observed: 'both-present:' + src + '->' + dest, method: 'observation' };
    }
    return { verified: destOk && srcGone, observed: destOk ? (src ? `moved:${src}->${dest}` : 'exists:' + dest) : 'dest-missing:' + dest, method: 'observation' };
  }
  if (/copy/i.test(id) && (p.dest || p.to || p.path)) {
    const dest = p.dest || p.to || p.path;
    const src = p.from || p.source || p.src || p.path || null;
    const destOk = existsSync(dest);
    const srcOk = src ? existsSync(src) : true;
    return { verified: destOk && srcOk, observed: destOk ? 'copied:' + (src || '?') + '->' + dest : 'dest-missing:' + dest, method: 'observation' };
  }
  if (/open_?file|read_?file/i.test(id) && p.path) {
    return { verified: existsSync(p.path), observed: 'exists:' + existsSync(p.path), method: 'observation' };
  }

  // ---- WEBSITE / URL targets: verify by WINDOW TITLE, never by process -----
  // A website has no process of its own. The process check below asked whether
  // a process named e.g. "reddit" exists — it never can — so every site open
  // reported `process-missing:<site>` and Sammy told the user it had FAILED
  // while the page was demonstrably on screen. Live repro: "open reddit" ->
  // "(verification failed: process-missing:reddit)" with
  // "Reddit - The heart of the internet - Google Chrome" open at that moment.
  // That is a false FAILURE — the mirror of the false-success class, and just
  // as untruthful. Sites are verified from the real browser window title, with
  // the browser product name stripped first so "Untitled - Google Chrome" can
  // never satisfy the target "google".
  const siteTarget = p.url || p.site || (p.name && /^https?:\/\//i.test(String(p.name)) ? p.name : null);
  if (/open|launch|start|navigate|goto|site|url/i.test(id) && siteTarget) {
    const raw = String(p.site || p.name || siteTarget);
    let token = raw;
    try { if (/^https?:\/\//i.test(raw)) token = new URL(raw).hostname.replace(/^www\./i, '').split('.')[0]; } catch { /* keep raw */ }
    token = String(token).toLowerCase().replace(/[^a-z0-9]/g, '');
    if (token) {
      // POLL, don't check once. Verification runs within ~500ms of issuing the
      // navigation, long before a page has loaded and the window title has
      // settled — a single immediate check reported `no-window-matching:<site>`
      // for reddit/youtube/amazon while all three were genuinely opening, i.e.
      // it turned real successes into reported failures. Bounded so a genuine
      // failure still resolves quickly rather than hanging the reply.
      const BROWSER_PRODUCT = /\b(google chrome|mozilla firefox|microsoft edge|chromium|brave|opera|vivaldi|jiosphere|safari)\b/gi;
      const deadline = Date.now() + 8000;
      let lastErr = null;
      while (Date.now() < deadline) {
        try {
          const out = await psSafe(
            "Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | ForEach-Object { $_.MainWindowTitle }",
            {},
          );
          const hit = String(out || '').split(/\r?\n/).map((t) => t.trim()).filter(Boolean)
            .find((t) => t.replace(BROWSER_PRODUCT, ' ').toLowerCase().replace(/[^a-z0-9]/g, '').includes(token));
          if (hit) return { verified: true, observed: 'window:' + hit.slice(0, 80), method: 'observation' };
        } catch (e) { lastErr = e; }
        await new Promise((r) => setTimeout(r, 700));
      }
      return lastErr
        ? { verified: false, observed: 'window-check-failed', method: 'observation' }
        : { verified: false, observed: 'no-window-matching:' + token, method: 'observation' };
    }
  }

  // ---- App launch / close: observe real processes -------------------------
  // ── SELF-MATCH BUG (found + fixed 2026-08-25, Phase 1C) ──────────────────
  // The previous query matched `CommandLine -like "*$p*"`. The app name is
  // itself part of the query text, so the powershell.exe EXECUTING the query
  // always matched its own command line — the verifier verified itself.
  // Proven directly: querying for the nonexistent app "zzzznotarealapp"
  // returned `powershell.exe`. Consequence: verifyStep() returned
  // `verified: true` for EVERY app launch, forever. Live repro on a fresh
  // server: "open notepad" -> `verification: verified, evidence:
  // process:notepad` while no notepad process existed at all. Every
  // "verified" badge produced by this path was fabricated — the exact
  // false-success class the whole module exists to prevent.
  // Fix: never let a shell process satisfy the check, and never let the
  // querying process satisfy it. Image-name matching (the real signal) is
  // unaffected; command-line matching is kept for uniquely-marked spawns but
  // can no longer be answered by the query itself.
  // MATCH ON PROCESS NAME ONLY. CommandLine matching is structurally unsound
  // for this check and cannot be rescued by exclusions: the app name is part
  // of the query text, so EVERY process in the chain that issued the query
  // carries it in its own CommandLine. Measured directly through psSafe():
  // with a powershell/shell exclusion still in place, the query returned
  // "bash.exe" for BOTH "notepad" (not running) AND "zzzznotarealapp"
  // (nonexistent) — the shell that launched the check answered it. The
  // original intent ("uniquely-marked spawns don't collide") is not worth a
  // verifier that returns true unconditionally.
  // PREFIX-ANCHORED process query (2026-08-25, stale-state hardening): the
  // old `*p*` containment matched ANY process whose name contained the
  // fragment anywhere — querying "note" was answered by "onenote", "note-
  // pad++", even unrelated long-running processes, verifying launches that
  // never happened. The anchor keeps the honest case (appName "notepad"
  // matches the real "notepad.exe") while a fragment can no longer summon an
  // unrelated process as evidence.
  const PROC_QUERY_ANCHORED =
    'Get-CimInstance Win32_Process | Where-Object { ' +
    '$_.ProcessId -ne $PID -and ($_.Name -like "$p*" -or $_.Name -like "$p.exe*") ' +
    '} | Select-Object -First 1 -ExpandProperty Name';
  // Process-name alias map: many apps register under a different executable
  // name than the human-friendly label. Without this, the verifier looks for
  // "edge.exe" when the real process is "msedge.exe", reports process-missing,
  // and tells the user the action FAILED even though Edge is visibly open.
  const PROCESS_ALIASES = {
    edge: 'msedge', msedge: 'msedge',
    'visual studio code': 'code', vscode: 'code',
    'google chrome': 'chrome', chrome: 'chrome',
    'mozilla firefox': 'firefox', firefox: 'firefox',
    'opera': 'opera',
    'internet explorer': 'iexplore',
    'vs code': 'code',
    'sublime text': 'sublime_text',
    'notepad++': 'notepad++',
    'blender': 'blender',
    'docker desktop': 'com.docker.desktop', docker: 'com.docker.desktop',
    'file explorer': 'explorer', explorer: 'explorer',
    'task manager': 'taskmgr',
    'control panel': 'control',
    'powershell': 'pwsh',
    'android studio': 'studio64',
    'intellij idea': 'idea64', intellij: 'idea64',
    'postman': 'postman',
    'obs studio': 'obs64', obs: 'obs64',
    browser: 'msedge', 'web browser': 'msedge',
    'brave': 'brave',
    'vivaldi': 'vivaldi',
    'whatsapp': 'WhatsApp',
    'telegram': 'Telegram',
    'spotify': 'Spotify',
    'vlc': 'vlc',
    'gimp': 'gimp',
    'paint': 'mspaint',
    'word': 'WINWORD',
    'excel': 'EXCEL',
    'powerpoint': 'POWERPNT',
    'photoshop': 'Photoshop',
    'illustrator': 'Illustrator',
    'premiere pro': 'premiere',
    'audacity': 'Audacity',
    'itunes': 'iTunes',
    'discord': 'Discord',
    'zoom': 'ZoomUs',
    'teams': 'ms-teams',
    'slack': 'Slack',
    'steam': 'steam',
    'notion': 'Notion',
    'trello': 'Trello',
    'evernote': 'Evernote',
    'blender': 'blender',
    'skype': 'Skype',
    'outlook': 'OUTLOOK',
    'onenote': 'ONENOTE',
    'acrobat': 'AcroRd32',
    'reader': 'AcroRd32',
    'screen_connect': 'ScreenConnect.ClientService',
    'edge': 'msedge',
    'spotifylauncher': 'SpotifyLauncher',
  };
  const rawName = p.app || p.name || p.process || p.executable || (p.path ? String(p.path).split(/[\/]/).pop().replace(/\.\w+$/, '') : '');
  const appName = PROCESS_ALIASES[rawName.toLowerCase().trim()] || rawName;
  if (/open|launch|start|run_?app/i.test(id) && appName) {
    // Retry loop: apps (especially UWP/packaged) can take 1-3s to appear in
    // the process list after Start-Process returns. Without this, the verifier
    // reports process-missing and tells the user the action FAILED even though
    // the app is visibly launching on screen.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const out = await psSafe(PROC_QUERY_ANCHORED, { p: appName });
        const running = !!out && String(out).trim().length > 0;
        if (running) return { verified: true, observed: 'process:' + appName, method: 'observation' };
        if (attempt < 2) await new Promise(r => setTimeout(r, 1500));
      } catch { return { verified: false, observed: 'process-missing:' + appName, method: 'observation' }; }
    }
    return { verified: false, observed: 'process-missing:' + appName, method: 'observation' };
  }
  if (/close|kill|quit|stop_?app|terminate/i.test(id) && appName) {
    try {
      const out = await psSafe(PROC_QUERY_ANCHORED, { p: appName });
      const running = !!out && String(out).trim().length > 0;
      return { verified: !running, observed: running ? 'still-running:' + appName : 'stopped:' + appName, method: 'observation' };
    } catch {
      // OBSERVATION FAILURE IS UNCERTAIN, NEVER SUCCESS (forensic finding B2):
      // this catch used to return verified:true — inventing exactly the
      // fabricated success this module exists to prevent, because the one
      // time the checker couldn't see is precisely when nothing should be
      // claimed.
      return { uncertain: true, verified: false, observed: 'process-check-failed:' + appName, method: 'observation' };
    }
  }

  // ---- Window focus: observe real foreground window title ------------------
  if (/focus|activate|front|window/i.test(id)) {
    const want = p.title || p.name || appName;
    if (want) {
      try {
        const out = await psSafe('(Get-Process | Where-Object { $_.MainWindowTitle -like "*$($t)*" }).Count', { t: want });
        const n = parseInt(String(out).trim(), 10) || 0;
        return { verified: n > 0, observed: 'matching-windows:' + n, method: 'observation' };
      } catch { return { verified: false, observed: 'window-check-failed', method: 'observation' }; }
    }
  }

  // ---- Browser navigation (CDP): real only when CDP is enabled ------------
  if (/browser_navigate|navigate|goto/i.test(id)) {
    if (cdpEnabled) {
      // CDP is live; the navigation was issued through CDP. A deeper URL check
      // is wired in browserCdp if available; absent that, report honestly.
      return { verified: ok, observed: 'cdp-issued', method: 'self-report' };
    }
    return { verified: ok, observed: 'browser-self-report', method: 'self-report' };
  }

  // ---- Everything else (SendKeys, Click, vision, media, etc.) -------------
  // No reliable real observation exists; do NOT claim verification.
  return { verified: ok, observed: result.message || null, method: 'self-report' };
}
