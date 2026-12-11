// POST /api/v3/stt/local { audio: base64 wav (16-bit PCM), language?: 'english'|'hindi'|'telugu' }  -> { ok, text, ms, model }
// GET  /api/v3/stt/local                                                                           -> { ok, model, loaded }
// On-PC Whisper (voice/localStt.js). Loopback only: it takes microphone audio.
import { transcribeWav, localSttStatus } from './localStt.js';

const LANGS = new Set(['english', 'hindi', 'telugu']);
const isLocal = (req) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(String(req.headers.host || ''));

export function mountLocalSttRoutes(app) {
  app.get('/api/v3/stt/local', (req, res) => res.json({ ok: true, ...localSttStatus() }));
  app.post('/api/v3/stt/local', async (req, res) => {
    if (!isLocal(req)) return res.status(403).json({ ok: false, error: 'local_only' });
    const b64 = req.body?.audio;
    if (typeof b64 !== 'string' || !b64) return res.status(400).json({ ok: false, error: 'audio_required' });
    const language = LANGS.has(String(req.body?.language || '').toLowerCase()) ? String(req.body.language).toLowerCase() : null;
    try { res.json({ ok: true, ...(await transcribeWav(Buffer.from(b64, 'base64'), { language })) }); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e).slice(0, 200) }); }
  });
}
