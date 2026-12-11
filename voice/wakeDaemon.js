// voice/wakeDaemon.js — "Hey Sammy" that works in the background, like "Hey Google".
//
// Why this exists: the old wake word lived inside the dashboard page and used the browser's SpeechRecognition. In Electron that
// API needs Google's cloud speech keys, which Electron does not ship, so it failed silently, and it could only run while that
// page was open. This daemon needs no window and no browser:
//
//   Windows' own offline speech engine (System.Speech, built into Windows, ₹0, nothing uploaded) listens continuously for the
//   wake phrase. After "Hey Sammy" (alone, or followed straight away by the command) it records the command, Groq Whisper (free)
//   turns it into accurate text, falling back to the Windows text, the mission runs on this server, and the answer is SPOKEN.
//   Nothing pops up.
//
// Privacy: follows voice/listenState.js exactly. It runs only after the user said yes to listening, and it stops (freeing the mic)
// while paused, in quiet hours or with "mic off". What leaves the PC (to Whisper): the command after the wake phrase, a few seconds of audio
// when something only sounded like the wake phrase (to check it), and speech in the short follow-up window after a reply. One daemon per PC (a local port is used as a lock), so test servers never fight the real one for the mic.
import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getListenState } from './listenState.js';
import { hudListening, hudHeard, hudResult, hudDone, hudUpdate, hudState, holdFor } from '../agent/v3/hud.js';
import { actionCard, isMediaReply, pickSession, nowPlayingCard } from '../agent/v3/cards.js';
import { isCommandChain } from '../agent/v3/chain.js';
import { isPrimarySammy } from '../agent/v3/primary.js';
import { ensureGlowOverlay } from '../agent/v3/glow.js';

const PS_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const LOCK_PORT = Number(process.env.SAMMY_WAKE_LOCK_PORT) || 8797;
const MIN_CONF = Number(process.env.SAMMY_WAKE_CONFIDENCE) || 0.45;

// Words the wake phrase may be heard as. Data, not logic: extend freely.
// Windows' en-US engine often hears an Indian-English "Sammy" as sunny / semi / summy / sami, so those count too.
// STRONG names also wake on their own ("Sammy, open notepad"); weak ones only after a lead word ("hey sunny").
export const WAKE_STRONG = ['sammy', 'sammie', 'sammi', 'sami', 'samy', 'samee', 'shammy'];
export const WAKE_NAMES = [...WAKE_STRONG, 'sam', 'summy', 'summi', 'sunny', 'semi', 'somi', 'sahmi', 'salmi', 'soumi', 'sammys', "sammy's"];
export const WAKE_LEADS = ['hey', 'hi', 'ok', 'okay', 'hello', 'yo', 'hay', 'hei', 'ay', 'oye', 'arre', 'a', 'he'];
export const WAKE_RE_SRC = `^\\s*(?:(?:${WAKE_LEADS.join('|')})[\\s,.!]+(?:${WAKE_NAMES.join('|')})|(?:${WAKE_STRONG.join('|')}))(?![a-z])[\\s,.!?]*`;
export const WAKE_LEAD_RE_SRC = `^\\s*(?:${WAKE_LEADS.join('|')})[\\s,.!]+(?:${WAKE_NAMES.join('|')})(?![a-z])`;
const WAKE_AT_START = new RegExp(WAKE_RE_SRC, 'i');

/** Strip the wake phrase from the start of a transcript; returns { woke, rest }. */
export function splitWake(text = '') {
  const t = String(text || '').trim();
  const m = WAKE_AT_START.exec(t);
  return m ? { woke: true, rest: t.slice(m[0].length).trim() } : { woke: false, rest: t };
}

/** The PowerShell side: a long-lived recogniser that prints WAKE / CMD lines. */
export function psScript({ minConf = MIN_CONF, inputWav = null } = {}) {
  const phrases = [...WAKE_LEADS.flatMap((l) => WAKE_NAMES.map((n) => `${l} ${n}`)), ...WAKE_STRONG].map((p) => `'${p.replace(/'/g, "''")}'`).join(',');
  const wakeRe = WAKE_RE_SRC.replace(/'/g, "''");
  const leadRe = WAKE_LEAD_RE_SRC.replace(/'/g, "''");
  const input = inputWav ? `$rec.SetInputToWaveFile('${String(inputWav).replace(/'/g, "''")}')` : '$rec.SetInputToDefaultAudioDevice()';
  return `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Speech
$tmp = [IO.Path]::GetTempPath()
function Out-Line($s) { [Console]::Out.WriteLine($s); [Console]::Out.Flush() }
function Save-Audio($r) {
  if (-not $r -or -not $r.Audio) { return '' }
  $p = Join-Path $tmp ('sammy-cmd-' + [guid]::NewGuid().ToString('N') + '.wav')
  $fs = [IO.File]::Create($p); try { $r.Audio.WriteToWaveStream($fs) } finally { $fs.Close() }
  return $p
}
$rec = New-Object System.Speech.Recognition.SpeechRecognitionEngine
${input}
$ch = New-Object System.Speech.Recognition.Choices
$ch.Add([string[]]@(${phrases}))
# One grammar: the wake phrase followed by free speech. (A separate wake-only grammar makes SAPI reject the one-breath form and
# vice versa; measured with synthesized speech.) If almost nothing follows the name, it was "Hey Sammy" alone: wait for the command.
$gb2 = New-Object System.Speech.Recognition.GrammarBuilder($ch)
$gb2.AppendDictation()
$wakecmd = New-Object System.Speech.Recognition.Grammar($gb2)
$wakecmd.Name = 'wakecmd'
$rec.LoadGrammar($wakecmd)
$dict = New-Object System.Speech.Recognition.DictationGrammar
$dict.Name = 'dict'
$rec.LoadGrammar($dict)
Out-Line 'READY'
while ($true) {
  $rec.InitialSilenceTimeout = [TimeSpan]::Zero
  $rec.EndSilenceTimeout = [TimeSpan]::FromMilliseconds(700)
  $rec.EndSilenceTimeoutAmbiguous = [TimeSpan]::FromMilliseconds(900)
  $r = $null
  try { $r = $rec.Recognize([TimeSpan]::FromSeconds(30)) } catch { ${inputWav ? "Out-Line 'EOF'; break" : 'Start-Sleep -Milliseconds 300; continue'} }
  if (-not $r) { ${inputWav ? "$script:nulls++; if ($script:nulls -ge 4) { Out-Line 'EOF'; break }; continue" : "Out-Line 'ALIVE'; continue"} }
  $text = [string]$r.Text
  Out-Line ('HEARD:' + $r.Grammar.Name + '|' + [Math]::Round($r.Confidence, 2) + '|' + $text)
  $m = [regex]::Match($text, '${wakeRe}', 'IgnoreCase')
  # The wake phrase counts when the text starts with it: from the wake grammar above the confidence floor, or from free dictation
  # (where the regex itself is the filter, because dictation confidence is low for names). From dictation a lead word is required
  # ("hey sunny ..."), so a sentence that merely starts with the name ("Sammy is a nice name") does not wake it.
  $woke = $m.Success -and (($r.Grammar.Name -eq 'wakecmd' -and $r.Confidence -ge ${minConf}) -or ($r.Grammar.Name -eq 'dict' -and [regex]::IsMatch($text, '${leadRe}', 'IgnoreCase')))
  if ($r.Grammar.Name -eq 'wakecmd' -and -not $woke) { Out-Line ('LOWWAKE:' + $r.Confidence) }
  $after = if ($m.Success) { $text.Substring($m.Length).Trim() } else { '' }
  if (-not $woke) { continue }
  if ($after.Length -lt 4) {
    Out-Line ('WAKE:' + $r.Confidence)
    [System.Media.SystemSounds]::Asterisk.Play()
    $rec.InitialSilenceTimeout = [TimeSpan]::FromSeconds(6)
    $rec.EndSilenceTimeout = [TimeSpan]::FromMilliseconds(1100)
    $c = $null
    try { $c = $rec.Recognize([TimeSpan]::FromSeconds(20)) } catch { }
    if ($c) { Out-Line ('CMD:' + (Save-Audio $c) + '|' + [string]$c.Text) } else { Out-Line 'CMD:|' }
  } else {
    # "Hey Sammy, open WhatsApp" in one breath: the whole utterance is the command.
    [System.Media.SystemSounds]::Asterisk.Play()
    Out-Line ('ONEBREATH:' + (Save-Audio $r) + '|' + $text)
  }
}
`;
}

let proc = null;
let lockServer = null;
let timer = null;
let lockRetry = null;
let busy = false;
const log = (...a) => { if (!process.env.SAMMY_QUIET_WAKE) console.log('[wake]', ...a); };

// What the engine heard (text only, stays on this PC, last ~300 lines) so a missed "Hey Sammy" can be diagnosed afterwards.
export const HEARD_LOG = path.join(process.env.SAMMY_DATA_DIR || path.join(process.cwd(), 'data'), 'wake-heard.log');
function noteHeard(s) {
  try {
    fs.mkdirSync(path.dirname(HEARD_LOG), { recursive: true });
    fs.appendFileSync(HEARD_LOG, `${new Date().toISOString()} ${s}\n`);
    if (fs.statSync(HEARD_LOG).size > 64_000) { const lines = fs.readFileSync(HEARD_LOG, 'utf8').split('\n'); fs.writeFileSync(HEARD_LOG, lines.slice(-300).join('\n')); }
  } catch { /* diagnostics only */ }
}

async function takeLock() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(null));
    s.listen(LOCK_PORT, '127.0.0.1', () => resolve(s));
  });
}

async function transcribeWav(file, opts) {
  // Why a command came back empty goes into wake-heard.log; it used to be swallowed.
  try { const { transcribe } = await import('./stt.js'); return (await transcribe(file, { ...opts, onReject: (why) => noteHeard(`STT ${why}`) })) || ''; }
  catch (e) { noteHeard(`STT failed: ${String(e?.message || e).slice(0, 160)}`); return ''; }
}

async function voice() {
  const { tts } = await import('./tts.js');
  tts.onProblem = (why) => noteHeard(`TTS ${why}`);
  return tts;
}

async function speak(text) {
  if (process.env.SAMMY_QUIET_WAKE) return;                  // tests: nothing is spoken aloud
  try { const tts = await voice(); await tts.speak(text); } catch (e) { noteHeard(`TTS failed: ${String(e?.message || e).slice(0, 160)}`); }
}

/** Short spoken version of a mission summary: the first two sentences, no links or markdown. */
export function spokenSummary(s = '') {
  const plain = String(s).replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/https?:\/\/\S+/g, '').replace(/[*_`#>]/g, '')
    .replace(/\p{Extended_Pictographic}️?/gu, '')
    // "245 × 18 = 4,410" on screen; said as words, not symbol names.
    .replace(/\s*×\s*/g, ' times ').replace(/\s*÷\s*/g, ' divided by ').replace(/(\d)\s*−\s*(\d)/g, '$1 minus $2').replace(/\s+=\s+/g, ' is ')
    .replace(/\s+/g, ' ').trim();
  // "92.98" and "43.88 lakh" are one number, not two sentences (it was read out as "92. 98").
  const held = plain.replace(/(\d)\.(\d)/g, '$1․$2');
  const parts = held.match(/[^.!?]+[.!?]?/g) || [held];
  return parts.slice(0, 2).map((p) => p.trim()).join(' ').replace(/․/g, '.').trim().slice(0, 320);
}

// The last 5 command recordings stay on this PC (data/wake-cmds, with what Whisper heard) so a misheard command can be checked.
function keepForDiagnosis(wav, heard) {
  try {
    const dir = path.join(path.dirname(HEARD_LOG), 'wake-cmds');
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, path.basename(wav));
    fs.renameSync(wav, dest);
    noteHeard(`CMD ${path.basename(wav)} -> ${JSON.stringify(heard)}`);
    const old = fs.readdirSync(dir).filter((f) => f.endsWith('.wav')).sort().slice(0, -5);
    for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
  } catch { fs.promises.unlink(wav).catch(() => {}); }
}

/** Dialogue from a video or song, not a request: several sentences, or a long run of words with no request in it.
 * Seen live 2026-12-03: "Cammie, stop! Not listen to her, you listen to me. Cammie, she's not gonna shoot you. Cammie, I am."
 * was run as a command. A real spoken command is one short request. Pure; tested. */
export function looksLikeOverheardSpeech(text) {
  const t = String(text || '').trim();
  if (isCommandChain(t)) return false;                       // several commands in one go
  const sentences = t.split(/[.!?]+\s+|[.!?]+$/).filter((x) => x.trim().length > 1);
  const words = t.split(/\s+/).filter(Boolean).length;
  const request = /\b(open|close|play|pause|stop|search|google|find|show|tell|what|who|when|where|why|how|send|call|message|set|turn|volume|mute|remind|write|type|draw|sketch|make|create|go|start|kholo|chalao|bajao|karo|batao|dikhao)\b/i.test(t);
  if (sentences.length >= 3) return true;
  if (words > 25) return true;
  return words > 10 && !request;
}

/** Dropped only where video dialogue can get in: the follow-up window and a checked near miss. After a clear "Hey Sammy"
 *  the user is talking to Sammy, however long the request is (long and multi-part commands vanished without a word). */
export const dropAsOverheard = (goal, { follow = false, unsure = false } = {}) => (follow || unsure) && looksLikeOverheardSpeech(goal);

/** What the voice turn says and shows, from the mission response. A spoken confirm needs the wake phrase again (the engine
 *  only records after "Hey Sammy"), so "Say yes" becomes "Say Hey Sammy, yes". Pure; tested. */
export function voiceReply(r) {
  const summary = r?.report?.summary || (r?.succeeded ? 'Done.' : 'That did not work.');
  const ask = Boolean(r?.card?.type === 'ask' || /\bsay yes\b/i.test(summary));
  // The follow-up window hears a plain "yes" right after this question; without it the wake phrase is needed.
  const said = spokenSummary(summary.replace(/\s*Say yes(?: to go ahead)?\.?\s*$/i, '')) + (ask ? (FOLLOW_S > 0 ? ' Say yes to go ahead.' : ' Say "Hey Sammy, yes" to go ahead.') : '');
  const ok = r?.succeeded !== false && r?.ok !== false;
  // The card shows the WHOLE answer (the voice says the first two sentences); it used to show only what was spoken.
  const card = r?.card || actionCard({ message: summary.replace(/\s*Say yes(?: to go ahead)?\.?\s*$/i, ask ? ' Say yes to go ahead.' : ''), ok, ask, answered: ok && !ask });
  return { said, card, ok: ok && !ask, ask };
}

/** A voice turn without the microphone, for checking the HUD and the spoken reply end to end: a recording (goes through
 *  Whisper like a real one; it is moved into data/wake-cmds afterwards) or text as if Whisper had heard it. Only reachable
 *  while SAMMY_HUD_SHOTS is set (agent/v3/routes.js). */
export async function simulateVoiceTurn({ goal = '', wav = '', port = Number(process.env.PORT) || 8787 } = {}) {
  if (busy) return { ok: false, error: 'a voice turn is already running' };
  hudListening();
  await new Promise((r) => setTimeout(r, 1200));            // the time it takes to say the command
  await runCommand({ port, wav: wav || null, sapiText: goal ? `hey sammy ${goal}` : '' });
  return { ok: true };
}

// Follow-up window: after a spoken reply the next request needs no "Hey Sammy" for this long (0 turns it off). Not after
// starting music or a video: the song itself would be heard as a request.
const FOLLOW_S = Number(process.env.SAMMY_FOLLOW_SECONDS ?? 7);
function openFollow(card) {
  if (!(FOLLOW_S > 0) || !proc?.stdin?.writable || card?.type === 'media') return false;
  try { proc.stdin.write(`FOLLOW ${FOLLOW_S}\n`); log(`follow-up window open for ${FOLLOW_S} s`); return true; } catch { return false; }
}

// Music held while Sammy listens and answers (see pauseAllMedia). Resumed afterwards unless the request was about the
// music itself ("pause", "play X", "next") or started something new.
let held = null;                                              // Promise<string[]> of paused app ids
let heldTimer = null;
function holdMusic() {
  if (held || process.env.SAMMY_HOLD_MUSIC === '0') return;
  held = import('../agent/actionEngine.js').then((A) => A.pauseAllMedia()).catch(() => []);
  held.then((ids) => { if (ids.length) log('paused for listening:', ids.join(', ')); });
  clearTimeout(heldTimer); heldTimer = setTimeout(() => releaseMusic(''), 25_000);   // no command ever came: play again
}
export const KEEP_PAUSED = /\b(pause|stop|aapu|aapeyyi|aapey|aagu|roko|rok do|band|mute|play|pettu|vinipinchu|chalao|bajao|lagao|next|previous|skip|shut ?down|sleep|lock|restart)\b/i;
/** Paused music comes back at once if there is no follow-up window, and only after it when there is one: resumed straight
 *  after the reply, the song itself blocked the next command and the "yes". Pure; tested. */
export const musicAfterReply = ({ followOpen, goal, card }) => (followOpen && !KEEP_PAUSED.test(goal || '') && card?.type !== 'media' ? 'after-window' : 'now');

async function releaseMusic(goal, card) {
  clearTimeout(heldTimer);
  const p = held; held = null;
  if (!p) return;
  const ids = await p;
  if (!ids.length) return;
  if (KEEP_PAUSED.test(goal || '') || card?.type === 'media') { log('music stays paused (the request was about media)'); return; }
  const A = await import('../agent/actionEngine.js');
  await A.resumeMedia(ids).catch(() => []);
}

// A near miss (over music, a bare or unsure "Sammy") is not a wake: the engine sends the short clip (MAYBEWAKE) and Whisper decides.
// "hey sammy" alone: wake and record the command. "hey sammy pause the song" in one breath: run what followed.
export const NAME_IN_CLIP = /\b(?:sammy|sammie|sammi|samy|sami|shammy)\b/i;
let maybeBusy = false;
async function checkMaybeWake(wav, port, engine) {
  if (maybeBusy) { fs.promises.unlink(wav).catch(() => {}); return; }
  maybeBusy = true;
  try {
    const text = await transcribeWav(wav, { bias: false });
    fs.promises.unlink(wav).catch(() => {});
    noteHeard(`MAYBEWAKE -> ${JSON.stringify(text)}`);
    const m = NAME_IN_CLIP.exec(text || '');
    if (!m || m.index > 12 || busy) return;                 // the name must open the clip, not turn up mid-conversation
    log('heard "Sammy" (Whisper check):', JSON.stringify(text));
    holdMusic(); hudListening();
    const after = String(text).slice(m.index + m[0].length).replace(/^[\s,.!?-]+/, '').trim();
    if (after.split(/\s+/).filter(Boolean).length >= 2) { runCommand({ port, wav: null, sapiText: `hey sammy ${after}`, unsure: true }); return; }
    try { engine?.stdin?.write('LISTEN\n'); } catch { /* engine gone */ }
  } finally { maybeBusy = false; }
}

// The card for anything about music or video follows Windows' own media session while it is on screen: position, pause,
// the next track. Never waited for: the reply shows first and the live details arrive a moment later.
let lastPlayed = null;                                       // the last card with a thumbnail, so "pause" can show it too
async function followMedia(goal, card, pausedForUs) {
  const turn = hudState().turn;
  const mine = () => hudState().turn === turn && hudState().phase === 'result';
  if (card.type === 'media' && card.thumb) lastPlayed = card;
  const hint = card.type === 'media' ? card.title : '';
  const ids = await (pausedForUs || []);
  const A = await import('../agent/actionEngine.js');
  for (const until = Date.now() + 45_000; mine() && Date.now() < until;) {
    const row = pickSession(await A.mediaSessions(), hint);
    if (row && mine()) hudUpdate(nowPlayingCard(row, card.type === 'media' ? card : lastPlayed, { held: ids.includes(row.app) && !KEEP_PAUSED.test(goal) }));
    await new Promise((r) => setTimeout(r, 1500));
  }
}

const waiting = [];                                          // said while another command was still running; run in order
/** Exported for the queue test. */
export async function runCommand(args) {
  const { port, wav, sapiText, follow = false, unsure = false } = args;
  if (busy) {                                                // they used to be dropped without a word
    if (!follow && waiting.length < 3) { waiting.push(args); log('still busy: the next command is queued'); }
    return;
  }
  busy = true;
  let goalSeen = ''; let cardSeen = null; let followOpen = false;
  const t0 = Date.now();                                    // the recording just ended: the user stopped speaking
  if (hudState().phase !== 'listening') hudListening();     // "Hey Sammy open notepad" in one breath has no separate WAKE line
  try {
    let heard = wav ? await transcribeWav(wav) : '';
    if (wav) noteHeard(`STT took ${Date.now() - t0} ms`);
    if (!heard) heard = sapiText || '';
    if (wav) keepForDiagnosis(wav, heard);
    const { rest } = splitWake(heard);
    const goal = rest.trim();
    goalSeen = goal;
    // Whisper's classic output for noise or a clipped recording (seen live 3 times in a row after a real "Hey Sammy").
    if (goal.length < 2 || /^(?:thank you|thanks|thank you very much|you)[.!]?$/i.test(goal)) {
      log('no command heard (got:', JSON.stringify(heard), ')');
      if (follow) { hudDone(0); return; }                    // a noise in the follow-up window: stay quiet
      hudResult({ reply: '', card: { type: 'error', text: 'I didn’t catch that. Say “Hey Sammy” and try again.' }, ok: false, ms: Date.now() - t0 });
      await speak('Yes? I did not catch that.'); hudDone(2500); return;
    }
    if (dropAsOverheard(goal, { follow, unsure })) { log('ignored overheard speech:', JSON.stringify(goal)); hudDone(0); return; }
    log('command:', goal);
    hudHeard(goal);
    const r = await fetch(`http://127.0.0.1:${port}/api/v3/mission`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal, stream: false, source: 'voice' }),
      signal: AbortSignal.timeout(5 * 60_000),
    }).then((x) => x.json()).catch((e) => ({ succeeded: false, report: { summary: `Sorry, I could not reach my brain: ${e.message}` } }));
    if (r?.silent) { log('not a request, stayed quiet:', JSON.stringify(goal)); hudDone(0); return; }   // the brain judged it overheard speech
    const v = voiceReply(r);
    cardSeen = v.card;
    hudResult({ reply: v.said, card: v.card, ok: v.ok, ms: Date.now() - t0 });
    const media = v.ok && isMediaReply(v.card);
    if (media) followMedia(goal, v.card, held).catch((e) => log('now playing:', e?.message || e));
    await speak(v.said);
    hudDone(media ? holdFor({ type: 'media' }) : holdFor(v.card));
    followOpen = openFollow(v.card);
  } catch (e) {
    log('command failed:', e?.message || e); hudDone(0);
  } finally {
    busy = false;
    const next = waiting.shift();
    if (musicAfterReply({ followOpen: followOpen && !next, goal: goalSeen, card: cardSeen }) === 'now') releaseMusic(goalSeen, cardSeen).catch(() => {});
    else if (held) { clearTimeout(heldTimer); heldTimer = setTimeout(() => releaseMusic(''), (FOLLOW_S + 15) * 1000); }   // FOLLOWEND normally comes first
    if (next) runCommand(next);
  }
}

// Preferred engine: voice/wake_vosk.py — offline Vosk keyword spotting with echo cancellation against Stereo Mix (what the laptop
// is playing), so "Hey Sammy" is still heard over songs and videos, plus auto gain for quiet laptop mics. Needs Python with
// vosk + sounddevice + numpy and the small English model in data/models. Without them, or if it fails to start, Windows'
// built-in SAPI engine above is used instead.
export const VOSK_MODEL = process.env.SAMMY_VOSK_MODEL || path.join(process.cwd(), 'data', 'models', 'vosk-model-small-en-us-0.15');
const VOSK_SCRIPT = fileURLToPath(new URL('./wake_vosk.py', import.meta.url));
let voskFailed = false;

export function findPython() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const cands = [process.env.SAMMY_PYTHON, ...['Python311', 'Python312', 'Python313', 'Python310'].map((v) => path.join(local, 'Programs', 'Python', v, 'python.exe'))];
  return cands.find((p) => p && fs.existsSync(p)) || null;
}

export function pickEngine() {
  if (/^sapi$/i.test(process.env.SAMMY_WAKE_ENGINE || '') || voskFailed) return { kind: 'sapi' };
  const py = findPython();
  if (!py || !fs.existsSync(path.join(VOSK_MODEL, 'am')) || !fs.existsSync(VOSK_SCRIPT)) return { kind: 'sapi' };
  return { kind: 'vosk', py };
}

function launch(port) {
  const eng = pickEngine();
  if (eng.kind === 'vosk') {
    proc = spawn(eng.py, [VOSK_SCRIPT, '--model', VOSK_MODEL], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, PYTHONUNBUFFERED: '1' } });
  } else {
    const enc = Buffer.from(psScript(), 'utf16le').toString('base64');
    proc = spawn(PS_EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  }
  const me = proc;
  let ready = false;
  const ls = getListenState();
  let buf = '';
  proc.stdout.on('data', (d) => {
    buf += d.toString();
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (line === 'READY') { ready = true; ls.report(true); ensureGlowOverlay(port); log(`engine ready (${eng.kind}), mic open`); continue; }   // HUD window up before the first "Hey Sammy"
      if (line === 'ALIVE') { ls.report(true); continue; }
      if (line.startsWith('HEARD:')) { noteHeard(line.slice(6)); continue; }
      if (line.startsWith('LEVEL:') || line.startsWith('NEARMISS:')) { noteHeard(line); continue; }
      if (line.startsWith('LOWWAKE:')) { log('heard something like "Hey Sammy" but too unsure, confidence', line.slice(8)); continue; }
      if (line.startsWith('WAKE:')) { ls.report(true); if (!busy) { hudListening(); holdMusic(); } log('heard wake phrase', line.slice(5)); continue; }
      const m = /^(CMD|ONEBREATH):([^|]*)\|(.*)$/.exec(line);
      if (line === 'FOLLOWHEARD') { ls.report(true); if (!busy) hudListening(); log('follow-up started (no wake word)'); continue; }
      if (line === 'FOLLOWEND') { log('follow-up window closed'); if (!busy) releaseMusic('').catch(() => {}); continue; }
      const mw = /^MAYBEWAKE:([^|]*)\|/.exec(line);
      if (mw) { if (mw[1] && !busy) checkMaybeWake(mw[1], port, me); else if (mw[1]) fs.promises.unlink(mw[1]).catch(() => {}); continue; }
      const fm = /^FOLLOWCMD:([^|]*)\|/.exec(line);
      if (fm) { ls.report(true); if (fm[1]) runCommand({ port, wav: fm[1], follow: true }); else { hudDone(0); releaseMusic('').catch(() => {}); } continue; }
      if (m) { ls.report(true); runCommand({ port, wav: m[2] || null, sapiText: m[3] || '' }); }
    }
  });
  proc.stderr.on('data', (d) => log('engine:', String(d).trim().slice(0, 200)));
  proc.on('exit', (code) => {
    log('engine stopped', code);
    // A Vosk engine that dies before it is ready (missing package, no mic access) falls back to SAPI on the next tick.
    if (eng.kind === 'vosk' && !ready && code !== null) { voskFailed = true; log('Vosk engine could not start; using the Windows speech engine'); }
    if (proc === me) proc = null;
    ls.report(false);
  });
  log(`listening for "Hey Sammy" in the background (${eng.kind})`);
}

function stop() { if (proc) { try { spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* gone */ } proc = null; } }

/** Start the background wake word. Safe to call more than once; only one daemon per PC runs. */
export async function startWakeDaemon({ port, retryMs = 15_000 } = {}) {
  if (process.platform !== 'win32' || /^(off|0|false)$/i.test(process.env.SAMMY_WAKE || '')) return { started: false, why: 'disabled' };
  if (!/^(on|1|true)$/i.test(process.env.SAMMY_WAKE || '') && !isPrimarySammy(port)) return { started: false, why: 'only the main Sammy listens' };
  if (timer) return { started: true };
  clearTimeout(lockRetry);
  lockServer = await takeLock();
  if (!lockServer) {                                                       // try again: whoever holds it may close
    lockRetry = setTimeout(() => { startWakeDaemon({ port, retryMs }).then((r) => { if (r.started) log('the microphone is free again; listening'); }).catch(() => {}); }, retryMs);
    lockRetry.unref?.();
    return { started: false, why: 'another Sammy is already listening' };
  }
  const ls = getListenState();
  const tick = () => {
    const blocked = ls.blockedReason({ needConsent: true });
    if (blocked && proc) { log('pausing:', blocked); stop(); }            // frees the mic while paused / quiet / off
    if (!blocked && !proc && !busy) launch(port);                          // (re)start; also recovers from an engine crash
    if (proc) ls.report(true);
  };
  tick();
  if (!process.env.SAMMY_QUIET_WAKE) voice().then((t) => t.warm()).catch(() => {});   // the first reply must not pay for starting the voice
  timer = setInterval(tick, 5000);
  timer.unref?.();
  return { started: true };
}

export function stopWakeDaemon() { clearTimeout(lockRetry); clearInterval(timer); timer = null; stop(); try { lockServer?.close(); } catch { /* closed */ } lockServer = null; }
export const wakeStatus = () => ({ running: Boolean(proc), busy, lockPort: LOCK_PORT });
/** True while this server's background listener is the one that answers "Hey Sammy": pages must not open a second one, or every command runs twice. */
export const wakeOwnsMic = () => Boolean(timer);
// keep os import used for future per-user temp dirs
void os;
