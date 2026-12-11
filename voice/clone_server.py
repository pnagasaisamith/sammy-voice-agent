# ─────────────────────────────────────────────────────────────────────────────
# voice/clone_server.py — LOCAL voice clone server (XTTS-v2), ₹0 forever.
#
# Sammy speaks in YOUR voice: record 20-40s once in the dashboard (Settings →
# Your Voice), and this server synthesizes every reply from that reference.
# Runs fully on this machine — your voice never leaves it.
#
#   Setup (one time):   py -3.11 -m pip install TTS
#   Run:                py -3.11 voice/clone_server.py
#   First run downloads the XTTS-v2 model (~1.8 GB) — let it finish.
#
# NOTE: XTTS-v2 weights are CPML-licensed (non-commercial). Fine for personal
# use and demos; before charging customers for cloned voices, swap the engine
# (e.g. F5-TTS, MIT) — the HTTP contract below stays identical.
#
# API (kept dead simple so server.js can proxy):
#   GET  /health                          → {"ok": true, "device": "cuda|cpu"}
#   POST /tts {text, speaker_wav, language} → WAV bytes of the cloned speech
# ─────────────────────────────────────────────────────────────────────────────
import json
import os
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("CLONE_PORT", "8790"))

# First model download asks to accept the CPML license interactively — that
# would hang a background server. We accept here; see the license note above
# (personal / non-commercial use).
os.environ.setdefault("COQUI_TOS_AGREED", "1")

print("Loading XTTS-v2 … (first run downloads ~1.8 GB, later runs ~30s)")
import torch  # noqa: E402
from TTS.api import TTS  # noqa: E402

DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
tts = TTS("tts_models/multilingual/multi-dataset/xtts_v2").to(DEVICE)
print(f"XTTS ready on {DEVICE.upper()} — http://127.0.0.1:{PORT}")

# Voice-conditioning latents are expensive (~10s CPU) and identical for the
# same reference file — compute once per (path, mtime), reuse forever.
_latents = {"key": None, "gpt": None, "spk": None}


def conditioning_for(path):
    key = (path, os.path.getmtime(path))
    if _latents["key"] != key:
        model = tts.synthesizer.tts_model
        gpt, spk = model.get_conditioning_latents(audio_path=[path])
        _latents.update(key=key, gpt=gpt, spk=spk)
        print(f"[latents] cached for {os.path.basename(path)}")
    return _latents["gpt"], _latents["spk"]


def synth_fast(text, speaker, language, out_path):
    """Low-level inference with cached conditioning; ~2x faster than tts_to_file."""
    import numpy as np
    import wave as wavemod
    gpt, spk = conditioning_for(speaker)
    model = tts.synthesizer.tts_model
    with torch.no_grad():
        out = model.inference(text, language, gpt, spk)
    pcm = (np.clip(np.asarray(out["wav"]), -1.0, 1.0) * 32767).astype(np.int16)
    with wavemod.open(out_path, "wb") as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(24000)
        f.writeframes(pcm.tobytes())


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # quiet
        pass

    def _json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            return self._json(200, {"ok": True, "device": DEVICE})
        return self._json(404, {"error": "not_found"})

    def do_POST(self):
        if self.path != "/tts":
            return self._json(404, {"error": "not_found"})
        try:
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length) or b"{}")
            text = (body.get("text") or "").strip()[:400]
            speaker = body.get("speaker_wav") or ""
            language = body.get("language") or "en"
            if not text:
                return self._json(400, {"error": "text required"})
            if not os.path.isfile(speaker):
                return self._json(400, {"error": "speaker_wav not found"})

            out = tempfile.NamedTemporaryFile(suffix=".wav", delete=False)
            out.close()
            try:
                synth_fast(text, speaker, language, out.name)  # cached latents, fast path
            except Exception:  # noqa: BLE001 — model internals moved? safe slow path
                tts.tts_to_file(text=text, speaker_wav=speaker, language=language, file_path=out.name)
            with open(out.name, "rb") as f:
                wav = f.read()
            os.unlink(out.name)

            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(wav)))
            self.end_headers()
            self.wfile.write(wav)
        except Exception as e:  # noqa: BLE001 — report, never crash the server
            self._json(500, {"error": "tts_failed", "detail": str(e)[:300]})


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
