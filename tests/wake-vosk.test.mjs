// The Vosk wake engine (voice/wake_vosk.py) end to end on synthetic audio: Windows TTS says "Hey Sammy, open notepad please",
// buried under a louder echo of other speech coming back from the laptop speakers. With echo cancellation it must wake and
// capture the command; the same echo alone must not wake it. Skips when Python/vosk/the model are not installed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { findPython, VOSK_MODEL, pickEngine, splitWake, looksLikeOverheardSpeech, dropAsOverheard } from '../voice/wakeDaemon.js';

const py = findPython();
const ready = process.platform === 'win32' && py && fs.existsSync(path.join(VOSK_MODEL, 'am'))
  && spawnSync(py, ['-c', 'import vosk, numpy'], { windowsHide: true }).status === 0;
const SCRIPT = path.resolve('voice/wake_vosk.py');

function tts(text, file, rate = 0) {
  const ps = `Add-Type -AssemblyName System.Speech; $s=New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.Rate=${rate};` +
    `$f=New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000,[System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,[System.Speech.AudioFormat.AudioChannel]::Mono);` +
    `$s.SetOutputToWaveFile('${file}',$f); $s.Speak('${text}'); $s.Dispose()`;
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  assert.equal(spawnSync(exe, ['-NoProfile', '-Command', ps], { windowsHide: true }).status, 0);
}

const MIX = `
import sys, wave, numpy as np
def rd(p):
    with wave.open(p) as w: return np.frombuffer(w.readframes(w.getnframes()), '<i2').astype(np.float32) / 32768
def wr(p, a):
    with wave.open(p, 'wb') as w: w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000); w.writeframes((np.clip(a, -1, 1) * 32767).astype('<i2').tobytes())
d, voice_on = sys.argv[1], sys.argv[2] == '1'
echo_gain = float(sys.argv[3]) if len(sys.argv) > 3 else 0.02
other, voice = rd(d + '/other.wav'), rd(d + '/voice.wav')
n = max(len(other), 64000 + len(voice)) + 16000
ref = np.zeros(n, np.float32); ref[:len(other)] = other
h = np.zeros(2400, np.float32); h[1120] = 1; h[1500] = .45; h[1900] = -.3; h[2300] = .15
mic = np.convolve(ref, h)[:n] * echo_gain
if voice_on: mic[64000:64000 + len(voice)] += voice * 0.01
mic += np.random.default_rng(1).normal(0, 3e-4, n).astype(np.float32)
wr(d + '/mic.wav', mic); wr(d + '/ref.wav', ref)
`;

function engine(dir, extra = []) {
  const r = spawnSync(py, [SCRIPT, '--model', VOSK_MODEL, '--wav', path.join(dir, 'mic.wav'), '--refwav', path.join(dir, 'ref.wav'), ...extra], { encoding: 'utf8', windowsHide: true, timeout: 120_000 });
  return r.stdout.split(/\r?\n/).filter(Boolean);
}

test('vosk wake engine: wakes through a louder echo only with echo cancellation, and echo alone never wakes it', { skip: !ready && 'python + vosk + model not installed' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-wake-'));
  tts('Hey Sammy, open notepad please', path.join(dir, 'voice.wav'));
  tts('The weather today is sunny with a light breeze across the city, and later we expect some clouds while the markets open higher.', path.join(dir, 'other.wav'), 2);
  fs.writeFileSync(path.join(dir, 'mix.py'), MIX);

  assert.equal(spawnSync(py, [path.join(dir, 'mix.py'), dir, '1'], { windowsHide: true }).status, 0);
  const withAec = engine(dir);
  assert.ok(withAec.some((l) => l.startsWith('WAKE:')), `expected a wake with AEC, got ${withAec.join(' / ')}`);
  const cmd = withAec.find((l) => /^(ONEBREATH|CMD):[^|]+\|/.test(l));
  assert.ok(cmd, 'command audio captured');
  const wav = cmd.split(':').slice(1).join(':').split('|')[0];
  const secs = (fs.statSync(wav).size - 44) / 32000;
  assert.ok(secs > 1.5 && secs < 6, `command audio length ${secs}s`);
  fs.rmSync(wav, { force: true });
  assert.ok(!engine(dir, ['--no-aec']).some((l) => l.startsWith('WAKE:')), 'without AEC the echo buries the wake phrase (this is what AEC fixes)');

  assert.equal(spawnSync(py, [path.join(dir, 'mix.py'), dir, '0'], { windowsHide: true }).status, 0);
  assert.ok(!engine(dir).some((l) => l.startsWith('WAKE:')), 'echo of other speech alone must not wake');

  // Mics whose own DSP already removes speaker sound: playback is running but none of it reaches the mic. The canceller must
  // find no echo path and leave the voice untouched.
  assert.equal(spawnSync(py, [path.join(dir, 'mix.py'), dir, '1', '0'], { windowsHide: true }).status, 0);
  assert.ok(engine(dir).some((l) => l.startsWith('WAKE:')), 'voice with unrelated playback still wakes');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('vosk wake engine: a bare "Sammy" is only sent for checking, never a wake by itself', { skip: !ready && 'python + vosk + model not installed' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-wake-'));
  tts('Sammy', path.join(dir, 'voice.wav'));
  tts('okay', path.join(dir, 'other.wav'));
  fs.writeFileSync(path.join(dir, 'mix.py'), MIX);
  assert.equal(spawnSync(py, [path.join(dir, 'mix.py'), dir, '1', '0'], { windowsHide: true }).status, 0);
  const out = engine(dir);
  assert.ok(!out.some((l) => /^(WAKE|CMD|ONEBREATH):/.test(l)), `a bare name must not wake: ${out.join(' / ')}`);
  assert.ok(out.filter((l) => l.startsWith('MAYBEWAKE:')).length <= 1, out.join(' / '));
  for (const l of out.filter((x) => x.startsWith('MAYBEWAKE:'))) fs.rmSync(l.slice(10).split('|')[0], { force: true });
  console.log('bare Sammy:', out.map((l) => l.split(':')[0]).join(' '));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('vosk wake engine: an inaudible hum on the speaker capture does not block the follow-up window; real playback does', { skip: !ready && 'python + vosk + model not installed' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-wake-'));
  tts('open notepad please', path.join(dir, 'voice.wav'));
  tts('okay', path.join(dir, 'other.wav'));
  fs.writeFileSync(path.join(dir, 'mix.py'), MIX);
  assert.equal(spawnSync(py, [path.join(dir, 'mix.py'), dir, '1', '0'], { windowsHide: true }).status, 0);
  // the reference exactly as measured on the user's laptop with nothing playing: 17.5 Hz, peak 0.075
  const hum = (f, amp) => assert.equal(spawnSync(py, ['-c', `import wave, numpy as np, sys
p = sys.argv[1]
with wave.open(p + '/mic.wav') as w: n = w.getnframes()
with wave.open(p + '/ref.wav', 'wb') as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000); w.writeframes((np.sin(2 * np.pi * ${f} * np.arange(n) / 16000) * ${amp} * 32767).astype('<i2').tobytes())`, dir], { windowsHide: true }).status, 0);
  hum(17.5, 0.075);
  const quiet = engine(dir, ['--follow', '7']);
  assert.ok(quiet.includes('FOLLOWHEARD'), `follow-up must hear the request: ${quiet.join(' / ')}`);
  const cmd = quiet.find((l) => l.startsWith('FOLLOWCMD:'));
  assert.ok(cmd && cmd.length > 'FOLLOWCMD:|'.length, 'follow-up audio captured');
  fs.rmSync(cmd.slice(10).split('|')[0], { force: true });
  hum(400, 0.075);                                              // something audible is playing: stay out
  assert.ok(!engine(dir, ['--follow', '7']).includes('FOLLOWHEARD'));
  fs.rmSync(dir, { recursive: true, force: true });
});

// The recogniser's word times keep counting across Reset(). Read as restarting, every command after the first lost its audio.
test('vosk wake engine: the second "Hey Sammy, ..." captures its command like the first', { skip: !ready && 'python + vosk + model not installed' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-wake-'));
  tts('Hey Sammy, open notepad please', path.join(dir, 'voice.wav'));
  assert.equal(spawnSync(py, ['-c', `import sys, wave, numpy as np
d = sys.argv[1]
with wave.open(d + '/voice.wav') as w: v = np.frombuffer(w.readframes(w.getnframes()), '<i2').astype(np.float32) / 32768
gap = np.zeros(16000 * 6, np.float32)
mic = np.concatenate([gap, v * 0.01, gap, v * 0.01, gap, v * 0.01, gap])
mic = mic + np.random.default_rng(1).normal(0, 3e-4, len(mic)).astype(np.float32)
for name, a in (('mic', mic), ('ref', np.zeros(len(mic), np.float32))):
    with wave.open(d + '/' + name + '.wav', 'wb') as w: w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000); w.writeframes((np.clip(a, -1, 1) * 32767).astype('<i2').tobytes())`, dir], { windowsHide: true }).status, 0);
  const out = engine(dir);
  const secs = out.filter((l) => /^(ONEBREATH|CMD):[^|]+\|/.test(l)).map((l) => {
    const wav = l.slice(l.indexOf(':') + 1).split('|')[0];
    const s = (fs.statSync(wav).size - 44) / 32000; fs.rmSync(wav, { force: true }); return [l.split(':')[0], s];
  });
  assert.equal(secs.length, 3, out.join(' / '));
  for (const [kind, s] of secs) { assert.equal(kind, secs[0][0], JSON.stringify(secs)); assert.ok(Math.abs(s - secs[0][1]) < 0.8, JSON.stringify(secs)); }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('several commands in one go are not mistaken for overheard speech', () => {
  const chains = ['Open Chrome. Go to YouTube. Play a song.', 'Open notepad. Type hello. Save it.', 'Volume up. Next song. Full screen.',
    'open youtube and search for lofi and play the first video and make it full screen and increase the volume and then tell me what is playing now please'];
  for (const t of chains) {
    assert.equal(looksLikeOverheardSpeech(t), false, t);
    assert.equal(dropAsOverheard(t, { follow: true }), false, t);
  }
  const talk = "Cammie, stop! Not listen to her, you listen to me. Cammie, she's not gonna shoot you. Cammie, I am.";
  assert.equal(dropAsOverheard(talk, { follow: true }), true);
  assert.equal(dropAsOverheard(talk, { unsure: true }), true);
  assert.equal(dropAsOverheard('I told him about it yesterday. He did not listen. So we left early.'), false, 'after a clear "hey sammy" nothing is thrown away');
});

test('engine choice: vosk when installed, SAPI when forced', { skip: !ready && 'python + vosk + model not installed' }, () => {
  assert.equal(pickEngine().kind, 'vosk');
  process.env.SAMMY_WAKE_ENGINE = 'sapi';
  try { assert.equal(pickEngine().kind, 'sapi'); } finally { delete process.env.SAMMY_WAKE_ENGINE; }
});

test('command audio without the wake phrase is passed through whole', () => {
  assert.deepEqual(splitWake('Open notepad please.'), { woke: false, rest: 'Open notepad please.' });
  assert.equal(splitWake('Hey Sammy, open notepad').rest, 'open notepad');
});

// The wake rule, on word lists exactly as the user's real far/Indian-English attempts decoded (data/wake-heard.log, 2026-12-03).
test('wake rule: only a clear "hey sammy" wakes at once; near misses are checked first, noise is dropped', { skip: !py }, () => {
  const W = (word, conf, start) => ({ word, conf, start, end: start + 0.3 });
  const cases = [                                          // words, then 'wake' | 'check' | 'no'
    [[W('hey', 1, 0), W('sammy', 1, 0.35)], 'wake'],
    [[W('sammy', 1, 0)], 'check'],                         // bare name: woke on room noise (2026-12-07)
    [[W('hey', 0.55, 0), W('sammy', 1, 4.1)], 'check'],    // a spoken bare "Sammy": the "hey" is invented
    [[W('hey', 0.74, 0), W('sammy', 0.74, 0.35)], 'check'],  // ran background chatter as a command
    [[W('hey', 0.7, 0), W('jimmy', 0.88, 0.35)], 'check'],   // far "Sammy" logged as "hey jimmy"
    [[W('hello', 0.8, 0), W('mommy', 0.8, 0.35)], 'check'],
    [[W('sammy', 0.71, 0.4)], 'check'],
    [[W('jimmy', 1, 0)], 'no'],
    [[W('honey', 1, 0)], 'no'],
    [[W('hey', 0.5, 0), W('mommy', 0.5, 0.35)], 'no'],
    [[W('sammy', 0.4, 0)], 'no'],
  ];
  const code = `import sys, json; sys.path.insert(0, ${JSON.stringify(path.resolve('voice'))}); from wake_vosk import wake_decision, worth_checking
for words in json.loads(sys.stdin.read()):
    n, ok = wake_decision(words); print('wake' if n and ok else 'check' if worth_checking(words) else 'no')`;
  const r = spawnSync(py, ['-c', code], { input: JSON.stringify(cases.map(c => c[0])), encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split(/\r?\n/), cases.map(c => c[1]));
});
test('while audio plays, a video saying "okay Cammie" (decoded "okay sammy" 0.63) does not wake; a clear "hey sammy" does', { skip: !py }, () => {
  const W = (word, conf, start) => ({ word, conf, start, end: start + 0.3 });
  const code = `import sys, json; sys.path.insert(0, ${JSON.stringify(path.resolve('voice'))}); from wake_vosk import wake_decision
for words in json.loads(sys.stdin.read()):
    n, ok = wake_decision(words, 0.6, True); print(bool(n) and ok)`;
  const cases = [[[W('okay', 0.63, 0), W('sammy', 0.63, 0.35)], false], [[W('hey', 1, 0), W('sammy', 1, 0.35)], true], [[W('hey', 0.9, 0), W('jimmy', 0.95, 0.35)], false]];
  const r = spawnSync(py, ['-c', code], { input: JSON.stringify(cases.map(c => c[0])), encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split(/\r?\n/).map(s => s === 'True'), cases.map(c => c[1]));
});

test('overheard dialogue is not run as a command; real commands are', () => {
  assert.equal(looksLikeOverheardSpeech("Cammie, stop! Not listen to her, you listen to me. Cammie, she's not gonna shoot you. Cammie, I am."), true);
  assert.equal(looksLikeOverheardSpeech('And then he said that he would never come back to this town again'), true);
  for (const t of ['Open Google.', 'play kesariya on youtube', 'what is the weather in hyderabad today', 'open notepad and write a letter to my manager asking for two days leave next week because I have a family function'])
    assert.equal(looksLikeOverheardSpeech(t), false, t);
});