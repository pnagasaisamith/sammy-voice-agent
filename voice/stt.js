import { spawn } from 'child_process';
import { WHISPER_MODELS } from '../core/providerCall.js';
import fs from 'fs';
import FormData from 'form-data';
import fetch from 'node-fetch';

const PS_EXE = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

// ── Windows built-in STT — primary voice method ───────────────────────────
// Uses System.Speech.Recognition — instant, no API, VAD built-in.
// Stops automatically when user stops speaking (1.5s silence).
export function startWindowsSTT(maxSeconds = 7) {
  const script = `
Add-Type -AssemblyName System.Speech
$sre = New-Object System.Speech.Recognition.SpeechRecognitionEngine
try {
    $sre.SetInputToDefaultAudioDevice()
    $grammar = New-Object System.Speech.Recognition.DictationGrammar
    $sre.LoadGrammar($grammar)
    $sre.InitialSilenceTimeout = [TimeSpan]::FromSeconds(5)
    $sre.EndSilenceTimeout = [TimeSpan]::FromSeconds(1.5)
    $result = $sre.Recognize([TimeSpan]::FromSeconds(${maxSeconds}))
    if ($result -ne $null -and $result.Text -ne '' -and $result.Confidence -gt 0.5) {
        Write-Host $result.Text
    }
} catch {
    # mic unavailable or no speech — silent exit
} finally {
    try { $sre.Dispose() } catch {}
}
`;
  let output = '';
  const proc = spawn(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', script], {
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  proc.stdout.on('data', d => { output += d.toString(); });

  const promise = new Promise((resolve) => {
    proc.on('close', () => resolve(output.trim()));
    proc.on('error', () => resolve(''));
  });

  const stop = () => {
    try { spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {}
  };

  return { promise, stop };
}

// ── Live partial transcription (Windows System.Speech) ─────────────────────
// Streams interim hypotheses AS you speak (for live on-screen text) and fires
// onFinal the moment it detects end-of-speech (~0.6s silence). This is the LIVE
// half of the hybrid voice mode: it gives the instant word-by-word feel and a
// fast endpoint, while Whisper (run in parallel on the recorded WAV) provides the
// ACCURATE final command. System.Speech runs entirely local — ₹0, no upload.
// Best-effort: if the mic/engine isn't available it just emits nothing and the
// caller still falls back to MCI-record + Whisper. Returns { stop, lastText() }.
export function startLivePartials({ onPartial, onFinal } = {}) {
  const script = `
Add-Type -AssemblyName System.Speech
try {
  $rec = New-Object System.Speech.Recognition.SpeechRecognitionEngine
  $rec.SetInputToDefaultAudioDevice()
  $rec.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
  $rec.BabbleTimeout = [TimeSpan]::FromSeconds(3)
  $rec.EndSilenceTimeout = [TimeSpan]::FromMilliseconds(${Number(process.env.VOICE_SILENCE_MS) || 450})
  $rec.InitialSilenceTimeout = [TimeSpan]::FromSeconds(10)
  $rec.add_SpeechHypothesized({ param($s,$e) [Console]::Out.WriteLine("HYP:" + $e.Result.Text); [Console]::Out.Flush() })
  $rec.add_SpeechRecognized({ param($s,$e) $t = ''; if ($e.Result) { $t = $e.Result.Text }; [Console]::Out.WriteLine("FIN:" + $t); [Console]::Out.Flush() })
  $rec.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Single)
  $deadline = (Get-Date).AddSeconds(12)
  while ((Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 80 }
  try { $rec.RecognizeAsyncStop() } catch {}
  $rec.Dispose()
} catch { }
`;
  let last = '';
  let proc = null;
  try {
    proc = spawn(PS_EXE, ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    });
  } catch { proc = null; }

  let buf = '';
  proc?.stdout.on('data', (d) => {
    buf += d.toString();
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line.startsWith('HYP:')) { last = line.slice(4).trim(); if (last) onPartial?.(last); }
      else if (line.startsWith('FIN:')) { const t = line.slice(4).trim(); if (t) last = t; onFinal?.(t); }
    }
  });
  proc?.on('error', () => {});

  const stop = () => { try { spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {} };
  return { stop, lastText: () => last, ok: !!proc };
}

// ── Groq Whisper — THE input engine ───────────────────────────────────────
// whisper-large-v3-turbo: free on Groq, very fast, accurate with accents and
// background noise. Rotates keys on rate-limit. A short prompt biases it toward
// Sammy's vocabulary so names like "Sammy"/user names transcribe correctly.
// Widened from a hardcoded 4-key list to the full pool (2026-07-13) — same
// per-key-not-pool-wide 429 reasoning as memory/autoMemory.js: more keys loaded
// should mean more resilience everywhere, not just in the main chat path.
function whisperKeys() {
  const keys = [];
  for (let i = 1; i <= 200; i++) { const k = process.env[`GROK_API_KEY_${i}`]; if (k && !k.startsWith('your_')) keys.push(k); }
  return keys;
}

// Known Whisper SILENCE-HALLUCINATION phrases (2026-07-22, found live: a
// synthetic pure-silence WAV posted directly to /api/stt came back
// "Thank you." with avg_logprob -0.29 and no_speech_prob 0 — Whisper was
// actively confident about a phrase that had zero real audio behind it, so
// tooUncertain()'s numeric gate was NEVER going to catch this class of
// mistake; it needs its own exact-match list). This is a well-documented
// Whisper failure mode, not a fluke: on silent/near-silent audio it tends to
// hallucinate a small, predictable set of YouTube/subtitle-outro-style
// training-data phrases.
// Deliberately NARROW — only phrases essentially no one would ever
// genuinely say TO a desktop assistant (they're addressed to a "viewer" or
// "audience"). Ordinary short words that overlap with real Sammy usage —
// "bye" (an expected farewell, see core/prompt.js's own "a farewell gets a
// farewell back"), "thank you"/"thanks"/"okay"/"yeah" (real confirmations
// and real things people say to Sammy) — are deliberately EXCLUDED even
// though they're also common hallucinations, because blanket-rejecting them
// would silently eat real voice input, which is a worse failure than
// occasionally missing a silence-hallucination of a phrase that common.
const SILENCE_HALLUCINATIONS = new Set([
  'thanks for watching', 'thanks for watching!', 'thanks for watching.',
  'thank you for watching', 'thank you for watching!', 'please subscribe',
  'please like and subscribe', "don't forget to subscribe",
  'see you next time', "i'll see you next time", 'see you in the next video',
  'like and subscribe', 'subtitles by the amara.org community',
]);

// Heuristic garbage filter — rejects classic Whisper-on-noise output: acronym
// spam ("S.T.S.A.R.M."), mostly single-letter tokens, or echoes of our own bias
// prompt ("The speaker is..."). These pollute memory if indexed, so we drop them.
export function isGarbage(text) {
  const letters = text.replace(/[^a-z]/gi, '');
  if (letters.length < 2) return true;
  const normalized = text.trim().toLowerCase().replace(/\s+/g, ' ');
  if (SILENCE_HALLUCINATIONS.has(normalized)) return true;
  // Prompt-echo on silence: Whisper sometimes parrots the bias prompt.
  if (/\b(short spoken commands|spoken commands to a desktop|to a desktop assistant|the speaker is|from samith\.?$)\b/i.test(text) && text.length < 90) return true;
  // Subtitle/credit lines Whisper invents from background noise. Seen live 2026-12-03: "Sous-titrage Société Radio-Canada"
  // after a real "Hey Sammy" went to the planner and ran for 137 s doing unrelated things.
  if (/sous-titr|soci[eé]t[eé] radio|radio-canada|amara\.org|subtitles? (by|from)|captions? by|transcri(bed|ption) by|thanks? (you )?for watching|please subscribe|like and subscribe|untertitel|copyright ©/i.test(text)) return true;
  const tokens = text.split(/\s+/).filter(Boolean);
  // Looping output from background audio (all 5 false wakes saved on 2026-12-06): "Sveik, Sveik, Sveik, Sveik, Sveik.",
  // "Ats and services are available." three times. A person giving a command does not repeat it word for word.
  const words = tokens.map((t) => t.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '')).filter(Boolean);
  if (words.length >= 3) {
    const counts = new Map(); for (const w of words) counts.set(w, (counts.get(w) || 0) + 1);
    if (Math.max(...counts.values()) >= 3 && Math.max(...counts.values()) / words.length >= 0.6) return true;
    const sentences = text.split(/(?<=[.!?])\s+/).map((s) => s.trim().toLowerCase()).filter((s) => s.length > 3);
    if (sentences.length >= 2 && new Set(sentences).size === 1) return true;
  }
  if (tokens.length >= 3) {
    const singles = tokens.filter(t => t.replace(/[^a-z]/gi, '').length <= 1).length;
    if (singles / tokens.length > 0.5) return true; // majority 1-char tokens
  }
  const periods = (text.match(/\./g) || []).length;
  if (periods >= 4 && periods / text.length > 0.12) return true; // "S.T.S.A.R.M."
  return false;
}

// Confidence gate from Whisper's verbose segments. Garbage transcriptions show
// low avg_logprob (model unsure) and/or high no_speech_prob (it was silence/noise).
export function tooUncertain(segments) {
  if (!Array.isArray(segments) || !segments.length) return false; // can't judge → allow
  const avgLogprob = segments.reduce((s, x) => s + (x.avg_logprob ?? 0), 0) / segments.length;
  const noSpeech   = segments.reduce((s, x) => s + (x.no_speech_prob ?? 0), 0) / segments.length;
  return avgLogprob < -1.0 || noSpeech > 0.6;
}

// bias: false drops the vocabulary prompt. The wake check needs that: a prompt naming Sammy can make Whisper "hear" the name in noise.
export async function transcribe(audioFilePath, { bias = true, onReject } = {}) {
  if (!fs.existsSync(audioFilePath)) throw new Error('Audio file not found');
  const keys = whisperKeys();
  if (!keys.length) throw new Error('No Groq key for Whisper');

  let lastErr;
  // Advances only when a model turns out to be RETIRED — a 404 is the one
  // failure no amount of key rotation can recover from.
  let modelIdx = 0;
  for (const key of keys) {
    try {
      const form = new FormData();
      // A fresh read stream per attempt — streams can't be replayed.
      form.append('file', fs.createReadStream(audioFilePath), {
        filename: 'audio.wav', contentType: 'audio/wav',
      });
      // Was a single hardcoded model with no fallback: one retirement would
      // have taken voice input out completely. Walks the shared ladder now.
      form.append('model', WHISPER_MODELS[Math.min(modelIdx, WHISPER_MODELS.length - 1)]);
      form.append('language', 'en');
      form.append('temperature', '0'); // deterministic = most accurate
      // Domain-biased prompt: Whisper leans toward vocabulary it's primed with, so
      // loading the actual command set sharply improves recognition of short orders
      // like "next song"/"pause"/"minimize". Founder Directive 2026-07-16: kept
      // fully generic (no owner name, no one person's music taste baked in) —
      // matches the fix already applied to server.js's STT_PROMPT so every user
      // gets the same recognition boost, not just this machine's usual listener.
      if (bias) form.append('prompt',
        'Short spoken commands to a desktop assistant named Sammy, in English or in Telugu written in English letters. ' +
        'Common: play, pause, resume, stop, next song, previous song, skip, ' +
        'open YouTube, open Spotify, open Netflix, open Hotstar, open JioHotstar, ' +
        'open Prime Video, open WhatsApp, open Chrome, open Discord, open terminal, ' +
        'close this, minimize, maximize, fullscreen, switch window, volume up, ' +
        'volume down, mute, brightness, dim screen, screenshot, lock screen, ' +
        'what is playing. Apps and services: Spotify, YouTube, Netflix, Hotstar, ' +
        'JioHotstar, Prime Video, WhatsApp, Discord, Telegram. ' +
        // The user speaks Telugu too; with language forced to en, Whisper turned "sound koncham penchava" into "Sound can change 5."
        'Telugu in English letters: cheyyi, cheyava, pettu, penchu, penchava, tagginchu, tagginchava, koncham, inka, aapu, aapeyyi, teruvu, moseyi, vethuku, teeyi, entha, enti, ela undi, paata, mariyu, taruvata.');
      form.append('response_format', 'verbose_json'); // segments → confidence gating

      // Bounded (2026-07-22 audit): this fetch had no timeout — a hung
      // connection here stalls index.js's ENTIRE "type or speak" input loop
      // indefinitely (this is the CLI's primary transcribe() call, imported
      // and awaited directly with no race/cap around it). server.js's own
      // separate /api/stt implementation already got this exact fix
      // (30s covers real upload+transcribe time with margin) — backporting
      // it here since it was never applied to this, the actually-imported
      // implementation.
      const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, ...form.getHeaders() },
        body: form,
        signal: AbortSignal.timeout(30000),
      });

      if (res.status === 429) { lastErr = new Error('whisper_429'); continue; } // next key
      // A retired model fails identically on every key, so rotating keys can
      // never recover it -- only a different MODEL can.
      if (res.status === 404) { lastErr = new Error('whisper_404'); modelIdx++; continue; }
      if (!res.ok) { lastErr = new Error(`whisper_${res.status}`); continue; }

      const data = await res.json();
      const text = (data.text || '').trim();
      if (!text) { onReject?.('Whisper returned no words'); return ''; }
      // Reject low-confidence / garbage so it never reaches the brain or memory.
      if (tooUncertain(data.segments) || isGarbage(text)) { onReject?.(`rejected as noise: ${JSON.stringify(text.slice(0, 120))}`); return ''; }
      return text;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('whisper_failed');
}
