// agent/v3/companionRoutes.js — HTTP side of Sammy Companion. Registered by one line in server.js.
import { getHub, pairingCode, DEFAULT_PORT } from './companionHub.js';

const isLocal = (req) => /^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(req.socket?.remoteAddress || '');

export function mountCompanionRoutes(app) {
  const hub = getHub();
  if (!process.env.NODE_TEST_CONTEXT) hub.start().catch((e) => console.warn('[companion] could not listen:', e?.message || e));

  // The pairing code is for the person at this PC only — never served to a remote (Tailscale/LAN) caller.
  app.get('/api/companion/pairing', (req, res) => {
    if (!isLocal(req)) return res.status(403).json({ ok: false, error: 'pairing code is only shown on this PC' });
    res.json({ ok: true, code: pairingCode(), port: hub.status().port || DEFAULT_PORT, steps: 'Open the Sammy Companion icon in Chrome/Edge, paste this code, press Save and connect.' });
  });
  app.get('/api/companion/status', (_req, res) => res.json({ ok: true, ...hub.status() }));
}
