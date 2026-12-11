"""voice/wake_vosk.py - offline "Hey Sammy" engine that still hears you while songs or videos play.

Pipeline per 16 ms block (16 kHz mono):
  mic â”€â”€â–º echo canceller â”€â”€â–º auto gain â”€â”€â–º Vosk (wake grammar) â”€â”€â–º WAKE / command capture
            â–²
  Stereo Mix (what the laptop is playing) = the echo reference

* Echo canceller: bulk delay found by GCC-PHAT cross-correlation (re-estimated every few seconds, since the mic and Stereo Mix run
  on different clocks), then a partitioned-block frequency-domain NLMS adaptive filter (overlap-save) learns the room/speaker path
  and subtracts the predicted echo, then residual-echo suppression (a Wiener-style spectral gain) removes what is left.
* Auto gain: this laptop's array mic delivers very quiet audio (peak ~0.006), so speech is normalised to a target level.
* Wake: Vosk with a closed grammar (wake phrases + [unk]) so music and chatter map to [unk], with a per-word confidence floor.

Prints the same line protocol as the old SAPI engine (voice/wakeDaemon.js reads it):
  READY | ALIVE | HEARD:vosk|conf|text | LOWWAKE:conf | WAKE:conf | CMD:<wav>|<text> | ONEBREATH:<wav>|<text>
Offline testing: --wav mic.wav [--refwav ref.wav]   (16 kHz mono files; prints the same lines)
"""
import argparse, json, os, queue, sys, tempfile, threading, time, wave
import numpy as np

SR = 16000
BLOCK = 256                      # 16 ms
MARGIN = 96                      # reference is delayed 6 ms less than measured, so the canceller always sees it first
# One spelling only: homophone spellings (sami, sammie...) split the posterior and cap the name's confidence at 1/n.
WAKE_NAMES = ['sammy']
LEADS = ['hey', 'hi', 'okay', 'hello']
# Sound-alikes in the grammar give near misses somewhere to go other than "sammy" (fewer false wakes from songs/videos).
# How a far or Indian-English "Sammy" actually decoded in the user's log (2026-12-03): "hey jimmy" 0.79, "hello mommy" 0.8,
# "okay mommy" 0.87. These wake only right after a lead word; on their own (a lyric, a name in a video) they never do.
SOUNDALIKE = {'sunny', 'jimmy', 'mommy', 'tommy'}
DECOYS = ['sunny', 'summer', 'salmon', 'same', 'some', 'sam', 'mommy', 'tommy', 'jimmy', 'happy', 'say', 'see', 'money', 'honey']


def out(s):
    sys.stdout.write(s + '\n'); sys.stdout.flush()


# â”€â”€ signal processing â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

def lowpass_taps(cut, fs, n=63):
    """Windowed-sinc FIR low-pass (Hamming)."""
    m = np.arange(n) - (n - 1) / 2
    h = np.sinc(2 * cut / fs * m) * np.hamming(n)
    return (h / h.sum()).astype(np.float32)


class Resampler:
    """Integer-ratio decimator (48k/44.1kâ†’16k handled by linear interpolation after anti-alias filtering). Streaming."""
    def __init__(self, fs_in):
        self.fs_in = fs_in; self.taps = lowpass_taps(7000, fs_in); self.hist = np.zeros(len(self.taps) - 1, np.float32); self.pos = 0.0

    def __call__(self, x):
        if self.fs_in == SR: return x.astype(np.float32)
        y = np.convolve(np.concatenate([self.hist, x]), self.taps, mode='valid').astype(np.float32)
        self.hist = np.concatenate([self.hist, x])[-(len(self.taps) - 1):]
        step = self.fs_in / SR
        idx = np.arange(self.pos, len(y) - 1, step)
        self.pos = idx[-1] + step - len(y) if len(idx) else self.pos - len(y)
        i0 = idx.astype(int); fr = idx - i0
        return (y[i0] * (1 - fr) + y[np.minimum(i0 + 1, len(y) - 1)] * fr).astype(np.float32)


def gcc_phat_delay(mic, ref, max_lag):
    """Delay (samples) of `ref` inside `mic` by generalised cross-correlation with phase transform. Returns (lag, peakiness)."""
    n = 1 << int(np.ceil(np.log2(len(mic) + len(ref))))
    X = np.fft.rfft(mic, n) * np.conj(np.fft.rfft(ref, n))
    cc = np.fft.irfft(X / (np.abs(X) + 1e-9), n)
    cc = np.concatenate([cc[-max_lag:], cc[:max_lag + 1]])
    k = int(np.argmax(np.abs(cc)))
    peak = np.abs(cc[k]) / (np.mean(np.abs(cc)) + 1e-9)
    return k - max_lag, peak


class EchoCanceller:
    """Partitioned-block frequency-domain NLMS (overlap-save) + residual echo suppression."""
    def __init__(self, parts=6, mu=0.35):
        self.N = BLOCK; self.P = parts; self.mu = mu
        self.W = np.zeros((parts, self.N + 1), np.complex64)       # filter partitions (2N-point FFTs)
        self.Xh = np.zeros((parts, self.N + 1), np.complex64)      # reference spectra history
        self.xprev = np.zeros(self.N, np.float32)
        self.pow = np.full(self.N + 1, 1e-3, np.float32)

    def process(self, mic, ref):
        N = self.N
        X = np.fft.rfft(np.concatenate([self.xprev, ref]))
        self.xprev = ref.copy()
        self.Xh = np.roll(self.Xh, 1, axis=0); self.Xh[0] = X
        Y = np.sum(self.W * self.Xh, axis=0)
        y = np.fft.irfft(Y)[N:]
        e = mic - y
        self.blocks = getattr(self, 'blocks', 0) + 1
        # Double-talk guard: once the filter has had ~3 s to learn, a residual much louder than the predicted echo means the user is
        # speaking over the media. Learning from that would teach the filter to cancel their voice, so freeze it for this block.
        pe, py_ = float(np.mean(e ** 2)), float(np.mean(y ** 2))
        if self.blocks > 190 and pe > 4 * py_ + 1e-9:
            return e.astype(np.float32)
        self.pow = 0.9 * self.pow + 0.1 * (np.abs(X) ** 2)
        E = np.fft.rfft(np.concatenate([np.zeros(N, np.float32), e]))
        G = self.mu * E[None, :] * np.conj(self.Xh) / (self.pow[None, :] * self.P + 1e-6)
        g = np.fft.irfft(G, axis=1); g[:, N:] = 0                   # gradient constraint
        self.W += np.fft.rfft(g, axis=1).astype(np.complex64)
        return e.astype(np.float32)


class AutoGain:
    """Slow automatic gain: brings quiet speech up to a target level without pumping noise in silence."""
    def __init__(self, target=0.08, max_gain=150.0):
        self.target = target; self.max_gain = max_gain; self.level = 0.01; self.noise = 1e-4

    def __call__(self, x):
        r = float(np.sqrt(np.mean(x ** 2)) + 1e-9)
        self.noise = min(self.noise * 1.002, r) if r < self.noise * 3 else self.noise * 1.0005
        # This laptop's mic DSP outputs exact digital silence between words; without a floor the noise estimate collapses to ~0
        # and every faint click counts as speech, so a command recording never ended on silence.
        self.noise = max(self.noise, 3e-5)
        if r > self.noise * 3:                                     # speech-ish: track its level
            self.level = 0.95 * self.level + 0.05 * r
        g = min(self.max_gain, self.target / max(self.level, 1e-4))
        return np.clip(x * g, -1, 1).astype(np.float32), r > self.noise * 2.5


# â”€â”€ wake + command capture â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

PLAYBACK_LOUD = 0.01   # speaker-output RMS above which a video/song is clearly playing


def audible_rms(a, low=80.0):
    """Loudness of what the speakers play, ignoring everything below `low` Hz. This laptop's Stereo Mix carries a constant
    17.5 Hz signal (rms 0.053) that nobody can hear; counted as playback it meant "music is always on", so the follow-up
    window never recorded and near misses were dropped (2026-12-07)."""
    n = len(a)
    if n < 64: return 0.0
    w = np.hanning(n)
    s = np.fft.rfft(a * w)
    s[:int(low * n / SR) + 1] = 0
    return float(np.sqrt(2 * np.sum(np.abs(s) ** 2) / (n * np.sum(w * w))))


def wake_decision(words, min_conf=0.6, strict=False):
    """words: Vosk word dicts (no [unk]). Returns (name_words, ok). Empty names = no wake attempt; ok False = too unsure.
    strict: audio is playing. A video's "okay Cammie" decoded as "okay sammy" 0.63 and its dialogue was run as a command
    (2026-12-03), so while something plays every wake needs 0.8 and sound-alikes do not count."""
    # ONLY a clear lead word + name wakes straight away. A bare "sammy" decoded at 1.0 twice on room noise and the microphone
    # recorded and acted without being called (2026-12-07). Anything less sure is checked first (see worth_checking).
    names = [w for w in words if w['word'] in WAKE_NAMES]
    # The "hey" must be sure too: for a bare "Sammy" the grammar invents one over the silence before it (conf 0.55-0.62;
    # a spoken "hey" scores 1.0).
    lead = any(w['word'] in LEADS and w['conf'] >= 0.8 for w in words)
    if names:
        return names, lead and min(w['conf'] for w in names) >= 0.8
    if not strict:
        for a, b in zip(words, words[1:]):
            if a['word'] in LEADS and b['word'] in SOUNDALIKE and min(a['conf'], b['conf']) >= 0.5 and (a['conf'] + b['conf']) / 2 >= 0.75 and b['start'] - a['end'] < 0.35:
                return [b], False
    return [], False


def worth_checking(words, min_conf=0.6, strict=False):
    """A near miss (far "[unk] sammy", "hey jimmy") worth a short clip to Whisper, which must hear the name before anything
    happens. While audio plays only a clear bare name qualifies, so video dialogue is not sent."""
    names, ok = wake_decision(words, min_conf, strict)
    if not names or ok: return False
    low = min(w['conf'] for w in names)
    lead = any(w['word'] in LEADS for w in words)
    if strict: return not lead and low >= 0.8
    if names[0]['word'] in SOUNDALIKE: return True
    return low >= (min_conf if lead else max(min_conf, 0.65))


def grammar():
    g = set()
    for n in WAKE_NAMES:
        g.add(n)
        for l in LEADS: g.add(f'{l} {n}')
    return sorted(g) + DECOYS + LEADS + ['[unk]']


def save_wav(samples):
    # Whisper gets the UN-gained mic audio with one steady boost for the whole clip. The auto-gain stream (fine for Vosk) swings
    # between 1x and 40x inside a sentence; that pumping distorted commands into "Thank you." / "Open SvG." (seen live).
    a = np.asarray(samples, np.float32)
    a = a - float(np.mean(a)) if len(a) else a
    peak = float(np.abs(a).max()) if len(a) else 0.0
    if peak > 1e-5: a = a * min(0.9 / peak, 300.0)
    f = os.path.join(tempfile.gettempdir(), f'sammy-cmd-{int(time.time() * 1000)}.wav')
    with wave.open(f, 'wb') as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR)
        w.writeframes((np.clip(a, -1, 1) * 32767).astype('<i2').tobytes())
    return f


class Engine:
    def __init__(self, model_dir, min_conf=0.6):
        from vosk import Model, KaldiRecognizer, SetLogLevel
        SetLogLevel(-1)
        self.model = Model(model_dir)
        self.rec = KaldiRecognizer(self.model, SR, json.dumps(grammar()))
        self.rec.SetWords(True)
        self.min_conf = min_conf
        self.playback = 0.0                               # RMS of what the speakers played in the last second (set by run())
        self.t = 0                                        # samples fed so far
        self.fed = 0                                      # samples given to the recogniser; its word times count these, and Reset() does not restart them
        self.ring = np.zeros(SR * 12, np.float32)         # last 12 s of processed audio
        self.state = 'idle'; self.cmd = []; self.cmd_speech = False; self.silence = 0; self.cmd_samples = 0; self.onebreath = False
        # Follow-up window (2026-12-07): right after Sammy answers, the next request needs no wake word. Node opens it with
        # 'FOLLOW <seconds>' on stdin once the reply has been spoken; it closes on its own (FOLLOWEND) or after one request.
        self.follow_until = 0; self.follow_from = 0; self.following = False; self.speech_run = []; self.loud_run = []
        self.voice_t = -10 ** 9; self.last_maybe = -10 ** 9; self.listen_req = False

    def follow(self, seconds):
        # The first 0.4 s is not listened to: the room's echo of Sammy's own reply must never start a command.
        self.follow_from = self.t + int(0.4 * SR)
        self.follow_until = self.t + int(float(seconds) * SR) if float(seconds) > 0 else 0
        self.speech_run = []; self.loud_run = []

    def _ring_slice(self, t0, t1):
        t0 = max(t0, self.t - len(self.ring)); n = t1 - t0
        if n <= 0: return np.zeros(0, np.float32)
        return self.ring[(t0 + np.arange(n)) % len(self.ring)].copy()

    def _at(self, word_s):
        # Where a recogniser word time falls in self.t. Audio recorded as a command is never fed to it, so the two clocks drift apart.
        return self.t - self.fed + int(word_s * SR)

    def _reset(self):
        self.rec.Reset()

    def feed(self, x, speech, raw=None):
        """x: auto-gained audio for Vosk. raw: the same audio before gain, kept for the command recording (defaults to x)."""
        keep = x if raw is None else raw
        if speech: self.voice_t = self.t + len(x)
        if self.listen_req and self.state == 'idle':          # the daemon confirmed a wake from MAYBEWAKE: record the command now
            self.listen_req = False
            self.state = 'command'; self.cmd = []; self.cmd_samples = 0; self.silence = 0; self.cmd_speech = False; self.onebreath = False
            self._reset()
        self.ring[(self.t + np.arange(len(keep))) % len(self.ring)] = keep
        self.t += len(x)
        if self.state == 'command':
            self._command(keep, speech); return
        if self.follow_until:
            heard = bool(speech) and self.t >= self.follow_from
            self.speech_run = (self.speech_run + [heard])[-12:]
            self.loud_run = (self.loud_run + [self.playback > PLAYBACK_LOUD])[-12:]
            if self.t >= self.follow_until:
                self.follow_until = 0; self.speech_run = []; out('FOLLOWEND')
            elif sum(self.speech_run) >= 8 and not any(self.loud_run):   # ~0.2 s of voice (not a click), with nothing playing through it
                seed = self._ring_slice(self.t - int(0.45 * SR), self.t)   # keep the first syllable
                self.state = 'command'; self.cmd = [seed]; self.cmd_samples = len(seed); self.silence = 0
                self.cmd_speech = True; self.onebreath = False; self.following = True
                self.follow_until = 0; self.speech_run = []
                out('FOLLOWHEARD'); self._reset(); return
        self.fed += len(x)
        if self.rec.AcceptWaveform((np.clip(x, -1, 1) * 32767).astype('<i2').tobytes()):
            self._final(json.loads(self.rec.Result()))

    def _final(self, r):
        words = [w for w in r.get('result', []) if w.get('word') != '[unk]']
        text = r.get('text', '').strip()
        if not text or text == '[unk]': return
        conf = round(float(np.mean([w['conf'] for w in words])) if words else 0.0, 2)
        out(f'HEARD:vosk|{conf}|{text}|' + ' '.join(f"{w['word']}:{w['conf']:.2f}" for w in words))
        if os.environ.get('SAMMY_WAKE_DEBUG'): sys.stderr.write(json.dumps(r.get('result', [])) + '\n')
        names, ok = wake_decision(words, self.min_conf, self.playback > PLAYBACK_LOUD)
        if not names:
            self._maybe_wake(r, words); return
        if not ok:
            out(f'LOWWAKE:{conf}')
            strict = self.playback > PLAYBACK_LOUD
            if not worth_checking(words, self.min_conf, strict): why = 'not checked (too unsure' + (', audio playing)' if strict else ')')
            elif self._check_clip(words[0]['start']): why = 'sent for checking'
            else: why = f'not sent (voice {(self.t - self.voice_t) / SR:.1f}s ago, last check {(self.t - self.last_maybe) / SR:.1f}s ago)'
            out(f'NEARMISS:{why}')
            return
        out(f'WAKE:{conf}')
        # Everything after the name is the command. If words already followed it ("hey sammy open notepad"), seed the command
        # with that audio and keep recording until the speaker pauses, so a long command is never cut at the recogniser's endpoint.
        end_s = names[-1]['end']
        start = self._at(end_s)
        trailing = any(w['start'] > end_s + 0.05 for w in r.get('result', []))
        seed = self._ring_slice(start, self.t)
        self.state = 'command'; self.cmd = [seed]; self.cmd_samples = len(seed); self.silence = 0
        self.cmd_speech = self.onebreath = trailing
        self._reset()

    def _check_clip(self, start_s):
        # The words just heard, for Whisper to confirm the name (the daemon answers LISTEN or runs what followed it).
        if self.t - self.last_maybe < 3 * SR or self.t - self.voice_t > int(2.0 * SR): return
        clip = self._ring_slice(self._at(start_s - 0.4), self.t)
        if len(clip) < int(0.4 * SR): return
        self.last_maybe = self.t
        out(f'MAYBEWAKE:{save_wav(clip)}|')
        return True

    def _maybe_wake(self, r, words):
        # Over music the small model hears "hey" and loses "sammy" (2026-12-07: ten tries, all "hey" or "hey [unk]").
        # While something plays, a spoken lead word with real voice on the mic (the DSP strips the speakers) is handed to
        # Whisper as a clip (MAYBEWAKE); the daemon checks it for the name and answers LISTEN. At most one clip every 3 s.
        if self.playback <= PLAYBACK_LOUD or self.t - self.last_maybe < 3 * SR or self.t - self.voice_t > int(2.0 * SR): return   # the result comes after the speaker pauses
        leads = [w for w in words if w['word'] in LEADS and w['conf'] >= 0.45]
        if not leads: return
        t0 = self._at(leads[0]['start'] - 0.25)
        t0 = max(t0, self.t - int(3.0 * SR))
        clip = self._ring_slice(t0, self.t)
        if len(clip) < int(0.5 * SR): return
        self.last_maybe = self.t
        out(f'MAYBEWAKE:{save_wav(clip)}|')

    def _command(self, x, speech):
        self.cmd.append(x); self.cmd_samples += len(x)
        if speech: self.cmd_speech = True; self.silence = 0
        else: self.silence += len(x)
        done = (self.cmd_speech and self.silence > int(0.9 * SR)) or self.cmd_samples > 12 * SR or (not self.cmd_speech and self.cmd_samples > 5 * SR)
        if done:
            kind = 'FOLLOWCMD' if self.following else 'ONEBREATH' if self.onebreath else 'CMD'
            if self.cmd_speech: out(f'{kind}:{save_wav(np.concatenate(self.cmd))}|')
            else: out(f'{kind}:|')
            self.state = 'idle'; self.cmd = []; self.following = False
            self._reset()


# â”€â”€ audio sources â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

def read_wav(path):
    with wave.open(path, 'rb') as w:
        a = np.frombuffer(w.readframes(w.getnframes()), '<i2').astype(np.float32) / 32768
        if w.getnchannels() > 1: a = a.reshape(-1, w.getnchannels()).mean(1)
        return Resampler(w.getframerate())(a) if w.getframerate() != SR else a


def find_stereo_mix(sd):
    for i, d in enumerate(sd.query_devices()):
        if d['max_input_channels'] > 0 and 'stereo mix' in d['name'].lower(): return i
    return None


def run(args):
    eng = Engine(args.model, args.min_conf)
    if args.follow: eng.follow(args.follow)
    if not args.wav:
        def control():                                    # stdin from voice/wakeDaemon.js: FOLLOW <s> | FOLLOWOFF
            for ln in sys.stdin:
                p = ln.strip().split()
                if p and p[0] == 'FOLLOW' and len(p) > 1: eng.follow(p[1])
                elif p and p[0] == 'FOLLOWOFF': eng.follow(0)
                elif p and p[0] == 'LISTEN': eng.listen_req = True
        threading.Thread(target=control, daemon=True).start()
    aec = EchoCanceller(); agc = AutoGain()
    delay = 0; peaky = 0.0

    if args.wav:   # offline: process files block by block
        mic = read_wav(args.wav); ref = read_wav(args.refwav) if args.refwav else None
        pb = np.pad(ref, (0, max(0, len(mic) - len(ref))))[:len(mic)] if ref is not None else None   # what played, for eng.playback
        if ref is not None:
            ref = np.pad(ref, (0, max(0, len(mic) - len(ref))))[:len(mic)]
            delay, peaky = gcc_phat_delay(mic[:SR * 4], ref[:SR * 4], int(0.4 * SR))
            out(f'INFO:delay={delay} peak={peaky:.1f}')
            if peaky < 30: ref = None                  # no clear echo path: leave the mic untouched (same rule as live)
        if ref is not None:
            shift = max(0, delay - MARGIN)          # keep the echo strictly after the reference (causal)
            ref = np.concatenate([np.zeros(shift, np.float32), ref])[:len(mic)]
        out('READY')
        for i in range(0, len(mic) - BLOCK, BLOCK):
            x = mic[i:i + BLOCK]
            if ref is not None and not args.no_aec: x = aec.process(x, ref[i:i + BLOCK])
            if pb is not None: eng.playback = audible_rms(pb[max(0, i - SR):i + BLOCK])
            y, sp = agc(x)
            eng.feed(y, sp, raw=x)
        eng.feed(np.zeros(SR, np.float32), False)
        r = json.loads(eng.rec.FinalResult())
        if r.get('text'): eng._final(r)
        while eng.state == 'command': eng.feed(np.zeros(BLOCK, np.float32), False)
        return

    import sounddevice as sd
    q_mic, q_ref = queue.Queue(), queue.Queue()
    mic_dev = args.device if args.device is not None else sd.default.device[0]
    mic_info = sd.query_devices(mic_dev); mic_sr = int(mic_info['default_samplerate'])
    ref_dev = None if args.no_aec else find_stereo_mix(sd)
    rs_mic = Resampler(mic_sr)
    streams = [sd.InputStream(device=mic_dev, samplerate=mic_sr, channels=1, dtype='float32', blocksize=int(mic_sr * BLOCK / SR),
                              callback=lambda d, f, t, s: q_mic.put(d[:, 0].copy()))]
    if ref_dev is not None:
        ri = sd.query_devices(ref_dev); ref_sr = int(ri['default_samplerate']); rs_ref = Resampler(ref_sr)
        try:
            streams.append(sd.InputStream(device=ref_dev, samplerate=ref_sr, channels=min(2, ri['max_input_channels']), dtype='float32',
                                          blocksize=int(ref_sr * BLOCK / SR), callback=lambda d, f, t, s: q_ref.put(d.mean(1).copy())))
        except Exception as e:
            sys.stderr.write(f'echo reference unavailable: {e}\n'); ref_dev = None
    for s in streams: s.start()
    out('READY')
    sys.stderr.write(f'mic={mic_info["name"]} @ {mic_sr}; echo reference={"Stereo Mix" if ref_dev is not None else "off"}\n')
    micbuf = np.zeros(0, np.float32); refbuf = np.zeros(0, np.float32)
    line = np.zeros(SR * 2, np.float32)      # delay line of the reference, newest sample last
    shift = 0                                # how far back in the delay line the echo lines up (measured delay - MARGIN)
    hist_mic, hist_ref = [], []              # last ~2 s, for re-measuring the delay (the two devices' clocks drift)
    last_alive = last_delay = time.time()
    lv_mic = lv_ref = pb_rms = 0.0
    cand = None; aec_on = False; misses = 0
    while True:
        micbuf = np.concatenate([micbuf, rs_mic(q_mic.get())])
        while not q_ref.empty(): refbuf = np.concatenate([refbuf, rs_ref(q_ref.get())])
        if len(refbuf) > SR: refbuf = refbuf[-SR // 2:]                # reference ran far ahead: resync (delay gets re-measured)
        while len(micbuf) >= BLOCK:
            x, micbuf = micbuf[:BLOCK], micbuf[BLOCK:]
            if ref_dev is None: lv_mic = max(lv_mic, float(np.abs(x).max())); eng.feed(*agc(x), raw=x); continue
            if len(refbuf) >= BLOCK: r, refbuf = refbuf[:BLOCK], refbuf[BLOCK:]
            else: r = np.zeros(BLOCK, np.float32)                       # reference starved: treat as silence
            line = np.concatenate([line[BLOCK:], r])
            hist_mic.append(x); hist_ref.append(r); hist_mic, hist_ref = hist_mic[-125:], hist_ref[-125:]
            aligned = line[len(line) - BLOCK - shift: len(line) - shift]
            playing = audible_rms(line[-SR // 2:]) > 1e-4
            if playing and time.time() - last_delay > 3 and len(hist_mic) >= 125:
                d, p = gcc_phat_delay(np.concatenate(hist_mic), np.concatenate(hist_ref), int(0.5 * SR))
                last_delay = time.time()
                # Trust a delay only when the correlation peak is far above its noise floor (~10) AND two measurements in a row
                # agree. Many laptop mics (this one's DSP included) remove speaker sound themselves; then there is no echo to
                # find, and cancelling against a random delay would only damage the user's voice. No trusted delay = mic untouched.
                good = p >= 30 and cand is not None and abs(d - cand) <= 4
                cand = d if p >= 30 else None
                if good:
                    misses = 0
                    if d < MARGIN and len(refbuf) >= MARGIN - d:            # mic is ahead of the reference: advance the reference
                        refbuf = refbuf[MARGIN - d:]; d = MARGIN
                    new = int(np.clip(d - MARGIN, 0, len(line) - BLOCK))
                    if not aec_on or abs(new - shift) > 8:
                        shift = new; aec = EchoCanceller(); aec_on = True
                        if os.environ.get('SAMMY_WAKE_DEBUG'): sys.stderr.write(f'echo delay {d} samples (peak {p:.0f})\n')
                elif p < 30:
                    misses += 1
                    if misses >= 7: aec_on = False                          # ~20 s without a clear echo path: stop cancelling
            lv_mic = max(lv_mic, float(np.abs(x).max())); lv_ref = max(lv_ref, float(np.abs(r).max()))
            if playing and aec_on: x = aec.process(x, aligned)
            eng.playback = audible_rms(line[-SR:])
            pb_rms = max(pb_rms, eng.playback)
            eng.feed(*agc(x), raw=x)
        if time.time() - last_alive > 30:
            # Diagnostics for data/wake-heard.log: loudest mic and playback sample in the last 30 s, and the current auto gain.
            out(f'LEVEL:mic={lv_mic:.4f} playback={lv_ref:.4f} playback_rms={pb_rms:.4f} gain={min(agc.max_gain, agc.target / max(agc.level, 1e-4)):.0f} '
                f'echo_cancel={"on delay=" + str(shift + MARGIN) if aec_on else "off"}')
            out('ALIVE'); last_alive = time.time(); lv_mic = lv_ref = pb_rms = 0.0


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--model', required=True)
    ap.add_argument('--device', type=int)
    ap.add_argument('--min-conf', type=float, default=float(os.environ.get('SAMMY_WAKE_CONFIDENCE', 0.6)))
    ap.add_argument('--no-aec', action='store_true')
    ap.add_argument('--wav'); ap.add_argument('--refwav')
    ap.add_argument('--follow', type=float, default=0, help='open a follow-up window of this many seconds at the start (testing)')
    run(ap.parse_args())
