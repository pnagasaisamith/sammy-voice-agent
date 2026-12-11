// voice/player.js: one PowerShell kept running for all of Sammy's sound. Starting a new one per sentence cost 1.2 to 1.6 s
// before any sound came out (measured 2026-12-09). It plays an MP3, or speaks with the built-in Windows voice.
// Everything is sent base64-encoded on stdin, so reply text can never be read as a command.
import { spawn } from 'node:child_process';

const PS_EXE = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

const HOST = (silent) => `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; using System.Text; public class MCI { [DllImport("winmm.dll",CharSet=CharSet.Auto)] public static extern int mciSendString(string cmd,StringBuilder ret,int retLen,IntPtr cb); }'
$v = New-Object System.Speech.Synthesis.SpeechSynthesizer
try { $v.SelectVoice('Microsoft David Desktop') } catch { }
$v.Rate = 1
${silent ? '$v.SetOutputToNull()' : ''}
function M([string]$c) { $r = [MCI]::mciSendString($c, $null, 0, [IntPtr]::Zero); if ($r -ne 0) { throw "mci $r" } }
while (($line = [Console]::In.ReadLine()) -ne $null) {
  $p = $line.Split(' ')
  if ($p.Length -lt 3) { continue }
  try {
    $arg = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($p[2]))
    if ($p[0] -eq 'SAY') { $v.Speak($arg) }
    else { M ('open "' + $arg + '" type mpegvideo alias sp'); try { M 'play sp wait' } finally { M 'close sp' } }
    [Console]::Out.WriteLine('DONE ' + $p[1])
  } catch { [Console]::Out.WriteLine('FAIL ' + $p[1]) }
  [Console]::Out.Flush()
}`;

/** say(text) and play(mp3) resolve true when the sound finished, false when it could not be played or was stopped. */
export function createPlayer({ silent = process.env.SAMMY_PLAYER_SILENT === '1', timeoutMs = 90_000 } = {}) {
  let proc = null;
  let seq = 0;
  const waiting = new Map();                                // job id -> finish(ok)

  function start() {
    if (proc) return proc;
    const p = spawn(PS_EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(HOST(silent), 'utf16le').toString('base64')],
      { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    proc = p;
    let buf = '';
    p.stdout.on('data', (d) => {
      buf += d.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const m = /^(DONE|FAIL) (\d+)/.exec(buf.slice(0, nl).trim());
        buf = buf.slice(nl + 1);
        if (m) waiting.get(Number(m[2]))?.(m[1] === 'DONE');
      }
    });
    const gone = () => { if (proc !== p) return; proc = null; for (const finish of [...waiting.values()]) finish(false); };
    p.on('exit', gone); p.on('error', gone); p.stdin.on('error', gone);
    // An idle player must not keep a one-shot program (the CLI, a test) running.
    p.unref(); p.stdin.unref?.(); p.stdout.unref?.();
    return p;
  }

  function kill() {
    const p = proc; if (!p) return;
    proc = null;
    try { p.kill(); } catch { /* gone */ }
    for (const finish of [...waiting.values()]) finish(false);
  }

  function send(verb, value) {
    return new Promise((resolve) => {
      const p = start();
      const id = ++seq;
      const timer = setTimeout(kill, timeoutMs);              // a stuck sound must never leave Sammy "busy"
      waiting.set(id, (ok) => { clearTimeout(timer); waiting.delete(id); resolve(ok); });
      p.stdin.write(`${verb} ${id} ${Buffer.from(String(value), 'utf8').toString('base64')}\n`);
    });
  }

  return {
    say: (text) => send('SAY', text),
    play: (file) => send('PLAY', file),
    warm: () => { start(); },
    /** Cut off whatever is sounding now; a fresh player is made ready for the next reply. */
    stop: () => { if (waiting.size) { kill(); start(); } },
    close: kill,
    pid: () => proc?.pid ?? null,
  };
}
