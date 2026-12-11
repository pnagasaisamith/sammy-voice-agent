// Phase 19: push recorded WAV files through the REAL voice path without a human speaking:
//   WAV -> browser-voice.js handleAudio -> (cloud STT stubbed as failing) -> local Whisper (voice/localStt.js) -> wake parse -> command.
// Usage: node scripts/voice-wav-check.mjs "<wav>|<expected command or ->" ...      (e.g. "hey.wav|open youtube and play some music")
// "-" = this clip must be IGNORED (no wake word). Prints one line per clip and exits 1 on any mismatch.
// First run downloads the Whisper tiny model (~40 MB) and takes 25-40 s to load; set SAMMY_MODEL_CACHE to reuse a cache.
import fs from 'node:fs';
import vm from 'node:vm';
import { transcribeWav } from '../voice/localStt.js';

const src = fs.readFileSync(new URL('../public/browser-voice.js', import.meta.url), 'utf8');
let currentWav = null;
const win = {}; const ran = [];
const ctx = {
  window: win,
  document: { getElementById: () => null, addEventListener() {} },
  sessionStorage: { getItem: () => '1', setItem() {} },
  speechSynthesis: { cancel() {}, speak() {} },
  navigator: {}, setInterval: () => 0, clearTimeout() {}, setTimeout: () => 0, btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
  fetch: async (url, init) => {
    if (url === '/api/stt') return { json: async () => ({ error: 'no_cloud_key_in_this_check' }) };         // force the on-PC fallback
    if (url === '/api/v3/stt/local') { try { return { json: async () => ({ ok: true, ...(await transcribeWav(currentWav)) }) }; } catch (e) { return { json: async () => ({ error: String(e.message) }) }; } }
    return { json: async () => ({}) };
  },
};
win.shell = { settings: () => Promise.resolve({}), onSettings() {}, setSetting() {}, panel() {} };
win.sammyRunCommand = async (cmd) => { ran.push(cmd); return 'ok'; };
vm.createContext(ctx); vm.runInContext(src, ctx);
const v = win.__sammyVoice;

let bad = 0;
for (const arg of process.argv.slice(2)) {
  const [file, want] = arg.split('|');
  currentWav = fs.readFileSync(file); ran.length = 0;
  const t0 = Date.now();
  const r = await v.handleAudio(new Uint8Array(currentWav), true);      // force: skip the per-minute rate guard
  const got = ran[0] ?? null;
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
  const ok = want === '-' ? got === null : norm(got) === norm(want);
  if (!ok) bad++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${((Date.now() - t0) / 1000).toFixed(1)}s  ${file.split(/[\\/]/).pop()}  -> ${got === null ? `ignored (${JSON.stringify(r)})` : `ran "${got}"`}   (wanted ${want === '-' ? 'ignored' : `"${want}"`})   localUsed=${v.localUsed()}`);
}
process.exit(bad ? 1 : 0);
