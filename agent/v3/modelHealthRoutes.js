// Phase 7 — model ladder health API (Lane A). Mounted from routes.js with one line.
//   GET  /api/v3/models/health  per-rung state, this minute's tokens vs the limit, counts, last error (no keys)
//   POST /api/v3/models/test    one tiny real call per rung (spends a few tokens; this machine only)
import { ladderHealth, testRungs } from './llm.js';

const localHostOnly = (req) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(String(req.headers.host || ''));

export function mountModelHealthRoutes(app, { resolveActor } = {}) {
  app.get('/api/v3/models/health', (_req, res) => {
    try { res.json({ ok: true, rungs: ladderHealth() }); }
    catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });
  app.post('/api/v3/models/test', async (req, res) => {
    if (!localHostOnly(req)) return res.status(403).json({ ok: false, error: 'local_only' });
    try {
      let storageKey; try { storageKey = resolveActor ? resolveActor(req)?.storageKey : undefined; } catch { /* default */ }
      res.json(await testRungs({ storageKey }));
    } catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });
}
