// voice/localStt.js — Phase 19: on-PC speech-to-text (Whisper via @xenova/transformers, free, no network after the first model download).
// Used when the free cloud STT has no key / is rate limited, or when the user chose "Local" in Settings. Lazy: nothing loads until first use.
// Multilingual Whisper tiny/base understands Hindi/Telugu words mixed into English; `language: null` lets it detect.
import path from 'node:path';

const MODEL = process.env.SAMMY_LOCAL_STT_MODEL || 'Xenova/whisper-tiny';
let pipePromise = null;
let loadedAt = 0;

/** 16-bit PCM mono WAV buffer -> Float32 samples + sample rate. Throws on anything else (we only ever record 16 kHz mono PCM). */
export function wavToFloat32(buf) {
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not_wav');
  let off = 12, fmt = null, data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4), size = buf.readUInt32LE(off + 4), body = off + 8;
    if (id === 'fmt ') fmt = { format: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), rate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    else if (id === 'data') { data = buf.subarray(body, Math.min(buf.length, body + size)); break; }
    off = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('bad_wav');
  if (fmt.format !== 1 || fmt.bits !== 16) throw new Error('wav_must_be_pcm16');
  const n = Math.floor(data.length / 2 / fmt.channels), out = new Float32Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let c = 0; c < fmt.channels; c++) s += data.readInt16LE((i * fmt.channels + c) * 2); out[i] = s / fmt.channels / 32768; }
  return { samples: out, rate: fmt.rate };
}

/** Linear resample to 16 kHz (Whisper's rate). Good enough for speech. */
export function to16k({ samples, rate }) {
  if (rate === 16000) return samples;
  const ratio = rate / 16000, n = Math.floor(samples.length / ratio), out = new Float32Array(n);
  for (let i = 0; i < n; i++) { const x = i * ratio, i0 = Math.floor(x), f = x - i0; out[i] = samples[i0] * (1 - f) + (samples[Math.min(i0 + 1, samples.length - 1)] * f); }
  return out;
}

async function getPipe() {
  if (!pipePromise) {
    pipePromise = (async () => {
      const t = await import('@xenova/transformers');
      if (process.env.SAMMY_MODEL_CACHE) t.env.cacheDir = path.resolve(process.env.SAMMY_MODEL_CACHE);
      t.env.allowLocalModels = true;
      const p = await t.pipeline('automatic-speech-recognition', MODEL);
      loadedAt = Date.now();
      return p;
    })().catch((e) => { pipePromise = null; throw e; });
  }
  return pipePromise;
}

/** Transcribe a WAV buffer. Returns { text, ms, model }. `language` = 'english' | 'hindi' | 'telugu' | null (detect). */
export async function transcribeWav(buf, { language = null } = {}) {
  const audio = to16k(wavToFloat32(buf));
  const pipe = await getPipe();
  const t0 = Date.now();
  const opts = { task: 'transcribe', chunk_length_s: 30 };
  if (language) opts.language = language;
  const out = await pipe(audio, opts);
  return { text: String(out?.text || '').trim(), ms: Date.now() - t0, model: MODEL };
}

export const localSttStatus = () => ({ model: MODEL, loaded: Boolean(loadedAt), loadedAt });
