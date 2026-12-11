// Local (on-PC) speech-to-text plumbing. Proves WAV decoding/resampling and the route's input checks only;
// the Whisper model itself is not downloaded or run in this suite (measured live, see docs/REALITY_AUDIT.md "Lane K").
import test from 'node:test';
import assert from 'node:assert/strict';
import { wavToFloat32, to16k } from '../voice/localStt.js';
import { mountLocalSttRoutes } from '../voice/localSttRoutes.js';

function wav(samples, rate = 16000) {
  const b = Buffer.alloc(44 + samples.length * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + samples.length * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((s, i) => b.writeInt16LE(s, 44 + i * 2));
  return b;
}

test('decodes 16-bit PCM mono to floats', () => {
  const { samples, rate } = wavToFloat32(wav([0, 16384, -16384, 32767]));
  assert.equal(rate, 16000);
  assert.deepEqual([...samples].map((x) => Math.round(x * 100) / 100), [0, 0.5, -0.5, 1]);
});

test('rejects non-WAV input', () => {
  assert.throws(() => wavToFloat32(Buffer.from('not a wav file at all, definitely not a wav file!!')), /not_wav/);
});

test('resamples 48 kHz down to 16 kHz', () => {
  const out = to16k({ samples: new Float32Array(4800).fill(0.25), rate: 48000 });
  assert.equal(out.length, 1600);
  assert.ok(Math.abs(out[100] - 0.25) < 1e-6);
});

test('route is loopback-only and validates audio', async () => {
  const routes = {};
  mountLocalSttRoutes({ get: (p, h) => { routes['GET ' + p] = h; }, post: (p, h) => { routes['POST ' + p] = h; } });
  const call = async (host, body) => { let code = 200, json; await routes['POST /api/v3/stt/local']({ headers: { host }, body }, { status(c) { code = c; return this; }, json(j) { json = j; return this; } }); return { code, json }; };
  assert.equal((await call('evil.example.com', { audio: 'AAAA' })).code, 403);
  assert.equal((await call('localhost:8787', {})).code, 400);
});
