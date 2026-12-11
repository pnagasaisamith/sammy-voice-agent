import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import path from 'path';
import os from 'os';
import fs from 'fs';
import { createPlayer } from './player.js';

const TTS_DIR = path.join(os.tmpdir(), 'sammy_tts');
fs.mkdirSync(TTS_DIR, { recursive: true });

// ── SAMMY'S VOICE ────────────────────────────────────────────────────────────
// Andrew Multilingual: Microsoft's most natural, warm, conversational male voice.
// Sounds like a real friend talking — not a robotic assistant. Free via Edge TTS.
let VOICE = 'en-US-AndrewMultilingualNeural';

// ── EMOTIONAL TONE ───────────────────────────────────────────────────────────
// The voice's energy shifts with the moment — THIS is what kills the "AI" feel.
// A real friend doesn't sound the same celebrating a win and comforting you at 2am.
// Each preset is { rate, pitch } fed to Edge TTS prosody.
const EMOTIONS = {
  excited:    { rate: 1.18, pitch: '+2st' },  // hype · wins · fired up
  warm:       { rate: 1.06, pitch: '+0st' },  // default friendly bestie
  gentle:     { rate: 0.90, pitch: '-1st' },  // sad · tired — soft and caring
  calm:       { rate: 1.00, pitch: '-1st' },  // stressed · frustrated — steadying
  reflective: { rate: 0.94, pitch: '-1st' },  // nostalgic — slow, thoughtful
};
let EMOTION = 'warm';

export function setEmotion(name) {
  if (EMOTIONS[name]) EMOTION = name;
  return EMOTION;
}
export function getEmotion() { return EMOTION; }
function currentProsody() { return EMOTIONS[EMOTION] || EMOTIONS.warm; }

const VOICE_ALIASES = {
  'sammy':  'en-US-AndrewMultilingualNeural', // Sammy's default — warm, human
  'andrew': 'en-US-AndrewMultilingualNeural',
  'brian':  'en-US-BrianMultilingualNeural',  // casual, relaxed male
  'guy':    'en-US-GuyNeural',                 // confident male (old default)
  'ava':    'en-US-AvaMultilingualNeural',     // warm, natural female
  'emma':   'en-US-EmmaMultilingualNeural',    // friendly female
  'aria':   'en-US-AriaNeural',
  'jenny':  'en-US-JennyNeural',
  'ryan':   'en-GB-RyanNeural',
  'neerja': 'en-IN-NeerjaExpressiveNeural',    // Indian female
  'prabhat':'en-IN-PrabhatNeural',             // Indian male
};

export function setVoice(name) {
  const resolved = VOICE_ALIASES[name.toLowerCase()] || name;
  VOICE = resolved;
  return VOICE;
}
export function getVoice() { return VOICE; }

// ── Text processing ───────────────────────────────────────────────────────────
// Cap at 240 chars so a normal sentence is never chopped mid-word (was 90 = cut off).
// Generation is pipelined now, so longer clips don't add gaps.
function sanitize(text) {
  return text
    .replace(/[\u{1F000}-\u{1FFFF}]/gu, '')    // emojis out
    .replace(/[★☆✓✗◆◇▶▼━─═]/g, '')
    .replace(/\*+|#{1,6}\s?|`+/g, '')           // markdown out
    .replace(/["“”]/g, ' ')                  // apostrophes stay: "It's" was read as "It s"
    .replace(/\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

// ── Edge TTS generation ────────────────────────────────────────────────────────
// Reused connection (2026-08-01 latency audit): a fresh `new MsEdgeTTS()` +
// setMetadata() pays a full WebSocket handshake to Microsoft's TTS service on
// EVERY call — the library's own setMetadata() only skips reconnecting when
// voice/format/options are UNCHANGED *and* the existing socket is still OPEN
// (node_modules/msedge-tts/dist/MsEdgeTTS.js). The old code below constructed
// a brand-new instance per sentence, so every sentence in a reply — not just
// the first — paid that reconnect cost. Measured live against the real Edge
// TTS service (not guessed): 5 short sentences averaged ~862ms each creating
// a fresh instance vs ~255ms each reusing one open connection — roughly
// 600ms shaved off EVERY sentence, which is directly perceptible as the
// pause before/between Sammy's replies. The connection is now a lazily-
// created, reused module-level singleton. setVoice() changing VOICE still
// transparently forces a real reconnect (setMetadata's own before/after
// diffing catches it); a dead/reset socket is also caught and reconnected
// automatically by the same diffing (readyState no longer OPEN). Any
// generation failure force-recreates the connection before the next retry —
// same never-worse-than-before guarantee the old per-call code had, just
// without paying full reconnect cost on the common case.
let _edgeConn = null;
async function _getEdgeConn() {
  if (!_edgeConn) _edgeConn = new MsEdgeTTS();
  // Third arg must be a real object, not undefined — the library reads
  // metadataOptions.voiceLocale unconditionally once a voiceLocale is already
  // set on the instance (i.e. on every call after the first on a reused
  // instance), and throws on undefined. `{}` merges nothing, changes nothing.
  await _edgeConn.setMetadata(VOICE, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3, {});
  return _edgeConn;
}
function _resetEdgeConn() {
  try { _edgeConn?.close(); } catch {}
  _edgeConn = null;
}

// Returns path to MP3 or throws.
async function _generateMP3(text, attempts = 2) {
  const generated = path.join(TTS_DIR, 'audio.mp3');
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      try { fs.unlinkSync(generated); } catch {} // clear any stale file first
      const outFile = path.join(TTS_DIR, `s_${Date.now()}_${i}.mp3`);
      const edgeTTS = await _getEdgeConn();
      await edgeTTS.toFile(TTS_DIR, text.replace(/&/g, ' and ').replace(/[<>]/g, ' '), currentProsody());
      if (fs.existsSync(generated)) {
        fs.renameSync(generated, outFile);
        return outFile;
      }
      lastErr = new Error('mp3_not_generated');
    } catch (e) { lastErr = e; _resetEdgeConn(); if (/\b403\b/.test(e?.message || '')) break; } // a refusal will not change on a second try; otherwise reconnect
  }
  throw lastErr || new Error('mp3_failed');
}

// ── TTS Controller with sentence queue ────────────────────────────────────────
// Sammy's own voice comes from Microsoft's online service. When it refuses (403 on every request, 2026-12-09) Sammy used to
// say nothing at all. Now the built-in Windows voice speaks instead, and the service is tried again later.
export class TTSController {
  constructor({ generate = _generateMP3, player = createPlayer(), now = Date.now, retryMs = 10 * 60_000, generateTimeoutMs = 4000 } = {}) {
    this._generate = generate;
    this._player = player;
    this._now = now;
    this._retryMs = retryMs;
    this._generateTimeoutMs = generateTimeoutMs;
    this._cloudDownUntil = 0;
    this.onProblem = null;                                  // (message) => void: why the usual voice was not used
    this._queue = [];
    this._playing = false;
    this._aborted = false;
    this.speaking = false;
  }

  // Queue a sentence — starts playing immediately if idle.
  queue(text) {
    if (this._aborted) return;
    const clean = sanitize(text);
    if (!clean || clean.length < 2) return;
    this._queue.push(clean);
    if (!this._playing) this._drain();
  }

  // Speak immediately, flushing any queue.
  async speak(text) {
    this.stop();
    this._aborted = false;
    const clean = sanitize(text);
    if (!clean) return;
    this._queue = [clean];
    await this._drain();
  }

  /** Get the player running and find out whether the online voice answers, before the first reply needs either. */
  async warm() {
    this._player.warm?.();
    const { mp3 } = await this._prepare('Ready.');
    if (mp3) { try { fs.unlinkSync(mp3); } catch {} }
  }

  /** The sentence's audio file from the online voice, or mp3: null when the Windows voice has to say it. */
  async _prepare(t) {
    if (this._now() < this._cloudDownUntil) return { t, mp3: null };
    let timer;
    try {
      const slow = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), this._generateTimeoutMs); });
      return { t, mp3: await Promise.race([this._generate(t), slow]) };
    } catch (e) {
      this._cloudDownUntil = this._now() + this._retryMs;
      this.onProblem?.(`online voice failed (${String(e?.message || e).slice(0, 120)}); using the Windows voice`);
      return { t, mp3: null };
    } finally { clearTimeout(timer); }
  }

  async _drain() {
    if (this._playing) return;
    this._playing = true;
    this.speaking = true;

    // PIPELINE: generate the NEXT sentence's audio while the current one plays, so
    // there's no silent gap waiting on Edge TTS between sentences. Only one
    // generation runs at a time (we await it before kicking off the next), which
    // keeps the shared temp file safe.
    let pending = this._queue.length ? this._prepare(this._queue.shift()) : null;

    while (pending && !this._aborted) {
      const { t, mp3 } = await pending;
      // Prefetch the next clip immediately — overlaps with the playback below.
      pending = this._queue.length ? this._prepare(this._queue.shift()) : null;

      if (this._aborted) { if (mp3) { try { fs.unlinkSync(mp3); } catch {} } break; }

      const played = mp3 ? await this._player.play(mp3) : false;
      if (mp3) { try { fs.unlinkSync(mp3); } catch {} }
      if (!played && !this._aborted && !(await this._player.say(t)) && !this._aborted) this.onProblem?.('the Windows voice could not speak either');

      // A sentence may have arrived during playback after we prefetched nothing.
      if (!pending && this._queue.length && !this._aborted) pending = this._prepare(this._queue.shift());
    }

    this._playing = false;
    this.speaking = false;

    // Close the race: if something queued during the final clip, drain it too.
    if (this._queue.length && !this._aborted) this._drain();
  }

  stop() {
    this._aborted = true;
    this._queue = [];
    this.speaking = false;
    this._player.stop();
    this._playing = false;
    // Small delay so next speak() starts fresh
    setTimeout(() => { this._aborted = false; }, 80);
  }
}

export const tts = new TTSController();
