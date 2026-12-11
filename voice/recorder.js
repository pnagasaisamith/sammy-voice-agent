import { spawn } from 'child_process';
import os from 'os';
import path from 'path';
import fs from 'fs';

const PS_EXE = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

export const AUDIO_FILE = path.join(os.tmpdir(), 'sammy_voice_input.wav');
const STOP_FLAG = path.join(os.tmpdir(), 'sammy_stop_recording.flag');

// ── Voice tuning (all .env-overridable tunable live via .env) ─────────
// VOICE_SILENCE_MS  trailing silence before auto-stop (lower = snappier, too low clips)
// VOICE_VAD_LEVEL   MCI mic level that counts as "speaking" (lower = catches softer mics)
const SILENCE_MS = Math.max(250, Number(process.env.VOICE_SILENCE_MS) || 450);
const VAD_LEVEL  = Math.max(60,  Number(process.env.VOICE_VAD_LEVEL)  || 180);

// ── Mic sanity check ─────────────────────────────────────────────────────────
// MCI's "waveaudio" alias has NO way to pick a specific input device from the
// mciSendString API — it always records whatever Windows' wave mapper currently
// treats as the default recording device. If that default is a LOOPBACK device
// ("Stereo Mix", "What U Hear", "Wave Out Mix") instead of an actual microphone,
// every recording is silently the laptop's own speaker output, not the user's
// voice — exactly the "capturing sound from the laptop" bug reported 2026-07-06.
// The wave mapper's choice is readable (no extra modules needed) from the
// registry key the legacy Sound Mapper writes its last-used device name to.
const LOOPBACK_RE = /stereo mix|what u hear|wave ?out mix|loopback|mixed output/i;

export function getDefaultRecordingDeviceName() {
  return new Promise((resolve) => {
    const cmd = `(Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Multimedia\\Sound Mapper' -Name Record -ErrorAction SilentlyContinue).Record`;
    const proc = spawn(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', cmd], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.on('close', () => resolve(out.trim() || null));
    proc.on('error', () => resolve(null));
  });
}

// Returns { ok, device, warning } — call once at startup and surface `warning`
// loudly (console + UI) rather than silently recording the wrong source.
export async function checkMicSanity() {
  const device = await getDefaultRecordingDeviceName().catch(() => null);
  if (!device) return { ok: null, device: null, warning: null }; // couldn't read it — not fatal, just unknown
  if (LOOPBACK_RE.test(device)) {
    return {
      ok: false, device,
      warning: `Windows' default RECORDING device is "${device}" — that's a loopback device (captures what's playing through your speakers), not a microphone. Sammy's voice input will hear your laptop's own audio, not you. Fix: Windows Settings → Sound → Input → set your actual microphone as default.`,
    };
  }
  return { ok: true, device, warning: null };
}

// MCI recording script with early-stop support via flag file
const MCI_RECORD_SCRIPT = (outputPath, durationMs, stopFlagPath) => `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class MCI {
    [DllImport("winmm.dll", CharSet=CharSet.Auto)]
    public static extern int mciSendString(string cmd, StringBuilder ret, int retLen, IntPtr cb);
}
"@
function MCI([string]$cmd) {
    $sb = New-Object System.Text.StringBuilder(256)
    [MCI]::mciSendString($cmd, $sb, 256, [IntPtr]::Zero) | Out-Null
    $sb.ToString()
}
MCI "open new type waveaudio alias rec"
MCI "set rec bitspersample 16 samplespersec 16000 channels 1 alignment 2"
MCI "record rec"
Write-Host "REC_ON"
$elapsed = 0
$maxMs = ${durationMs}
$minMs = 1000
while ($elapsed -lt $maxMs) {
    Start-Sleep -Milliseconds 150
    $elapsed += 150
    if ($elapsed -ge $minMs -and (Test-Path "${stopFlagPath.replace(/\\/g, '\\\\')}")) {
        Remove-Item "${stopFlagPath.replace(/\\/g, '\\\\')}" -ErrorAction SilentlyContinue
        break
    }
}
MCI "stop rec"
MCI "save rec \`"${outputPath.replace(/\\/g, '\\\\')}\`""
MCI "close rec"
`;

export function record(maxSeconds = 8) {
  // Clean up stale stop flag
  try { fs.unlinkSync(STOP_FLAG); } catch {}

  return new Promise((resolve, reject) => {
    const script = MCI_RECORD_SCRIPT(AUDIO_FILE, maxSeconds * 1000, STOP_FLAG);
    const proc = spawn(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    proc.on('close', () => {
      if (fs.existsSync(AUDIO_FILE) && fs.statSync(AUDIO_FILE).size > 1000) {
        resolve(AUDIO_FILE);
      } else {
        reject(new Error('Recording failed or too short'));
      }
    });

    proc.on('error', reject);
  });
}

// Stop the current recording early by writing the flag file
export function stopRecordingEarly() {
  try { fs.writeFileSync(STOP_FLAG, '1'); } catch {}
}

// recordWithEarlyStop returns { promise, started }.
// - promise: resolves with the audio file path when recording stops.
// - started: resolves once recording is actually LIVE (after PowerShell warms up),
//   so the caller can tell the user "speak now" at the right moment.
// Call stopRecordingEarly() to end recording (a ≥1s minimum is enforced so a fast
// stop can't capture nothing).
export function recordWithEarlyStop(maxSeconds = 20) {
  try { fs.unlinkSync(STOP_FLAG); } catch {}

  let onStarted;
  const started = new Promise((res) => { onStarted = res; });

  const promise = new Promise((resolve, reject) => {
    const script = MCI_RECORD_SCRIPT(AUDIO_FILE, maxSeconds * 1000, STOP_FLAG);
    const proc = spawn(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    proc.stdout.on('data', (d) => { if (d.toString().includes('REC_ON')) onStarted(true); });

    proc.on('close', () => {
      if (fs.existsSync(AUDIO_FILE) && fs.statSync(AUDIO_FILE).size > 1000) resolve(AUDIO_FILE);
      else reject(new Error('Recording failed or too short'));
    });
    proc.on('error', reject);
  });

  return { promise, started };
}

// ── Ambient (hands-free) recording with voice-activity auto-stop ───────────
// Records until you stop talking (~0.7s of trailing silence) or maxSeconds hits.
// Uses MCI "status rec level" for a light VAD; if that returns nothing on this
// machine it harmlessly falls back to recording the full window.
const MCI_VAD_SCRIPT = (outputPath, maxMs, stopFlagPath) => `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class MCIV {
    [DllImport("winmm.dll", CharSet=CharSet.Auto)]
    public static extern int mciSendString(string cmd, StringBuilder ret, int retLen, IntPtr cb);
}
"@
function MCI([string]$cmd) {
    $sb = New-Object System.Text.StringBuilder(256)
    [MCIV]::mciSendString($cmd, $sb, 256, [IntPtr]::Zero) | Out-Null
    $sb.ToString()
}
MCI "open new type waveaudio alias rec"
MCI "set rec bitspersample 16 samplespersec 16000 channels 1 alignment 2"
MCI "record rec"
Write-Host "REC_ON"
$elapsed = 0
$spoke = $false
$silence = 0
$thresh = ${VAD_LEVEL}
while ($elapsed -lt ${maxMs}) {
    Start-Sleep -Milliseconds 100
    $elapsed += 100
    $lvlStr = (MCI "status rec level")
    $lvl = 0
    [int]::TryParse(($lvlStr -replace '[^0-9]',''), [ref]$lvl) | Out-Null
    if ($lvl -gt $thresh) { $spoke = $true; $silence = 0 }
    elseif ($spoke) { $silence += 100; if ($silence -ge ${SILENCE_MS}) { break } }
    if (Test-Path "${stopFlagPath.replace(/\\/g, '\\\\')}") {
        Remove-Item "${stopFlagPath.replace(/\\/g, '\\\\')}" -ErrorAction SilentlyContinue
        break
    }
}
MCI "stop rec"
MCI "save rec \`"${outputPath.replace(/\\/g, '\\\\')}\`""
MCI "close rec"
`;

export function recordAmbient(maxSeconds = 8) {
  try { fs.unlinkSync(STOP_FLAG); } catch {}
  let onStarted;
  const started = new Promise((res) => { onStarted = res; });

  const promise = new Promise((resolve, reject) => {
    const script = MCI_VAD_SCRIPT(AUDIO_FILE, maxSeconds * 1000, STOP_FLAG);
    const proc = spawn(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    proc.stdout.on('data', (d) => { if (d.toString().includes('REC_ON')) onStarted(true); });
    proc.on('close', () => {
      if (fs.existsSync(AUDIO_FILE) && fs.statSync(AUDIO_FILE).size > 1000) resolve(AUDIO_FILE);
      else reject(new Error('Recording failed or too short'));
    });
    proc.on('error', reject);
  });

  return { promise, started };
}

// Local speech gate: scan the 16-bit PCM WAV in ~100ms blocks and take the PEAK
// block RMS. Speech produces loud bursts that beat the room's noise floor even if
// most of the window is quiet — so brief utterances aren't missed, and steady
// background hum is skipped WITHOUT calling Whisper (protects the free quota).
// Threshold is tunable via VOICE_NOISE_GATE (this room's peak silence floor ≈ 140).
// Lowered default 700 → 350: 700 was silently DROPPING real-but-quiet speech ("not
// hearing properly"). 350 still clears the ~140 floor but catches a softer mic. When
// the local recognizer already heard words, the caller skips this gate entirely.
// On any parse trouble it returns true (let Whisper decide) rather than drop speech.
export function audioHasSpeech(filePath, threshold = Number(process.env.VOICE_NOISE_GATE) || 350) {
  try {
    const buf = fs.readFileSync(filePath);
    if (buf.length < 2000) return false;
    const BLOCK_BYTES = 1600 * 2; // ~100ms at 16kHz mono, 16-bit
    let peak = 0;
    for (let start = 44; start < buf.length; start += BLOCK_BYTES) {
      let sum = 0, n = 0;
      const end = Math.min(start + BLOCK_BYTES, buf.length - 1);
      for (let i = start; i + 1 < end; i += 2) {
        const s = buf.readInt16LE(i);
        sum += s * s; n++;
      }
      if (n) { const rms = Math.sqrt(sum / n); if (rms > peak) peak = rms; }
    }
    return peak > threshold;
  } catch {
    return true;
  }
}
