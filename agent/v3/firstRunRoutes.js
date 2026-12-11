// agent/v3/firstRunRoutes.js — read the first-run consent state and (inside the Electron app) reopen the consent screen.
// A Settings button can call POST /api/first-run/reopen; outside Electron it says so instead of pretending.
import fs from 'node:fs';
import path from 'node:path';

const isLocal = (req) => /^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(req.socket?.remoteAddress || '');
const dataDir = () => process.env.SAMMY_DATA_DIR || path.join(process.cwd(), 'data');

export function firstRunState(dir = dataDir()) {
  try { const j = JSON.parse(fs.readFileSync(path.join(dir, 'first-run.json'), 'utf8')); return { shown: Boolean(j.shownAt), shownAt: j.shownAt || null, lastAnsweredAt: j.lastAnsweredAt || null }; }
  catch { return { shown: false, shownAt: null, lastAnsweredAt: null }; }
}

export function mountFirstRunRoutes(app) {
  app.get('/api/first-run', (_req, res) => res.json({ ok: true, ...firstRunState(), canReopen: typeof globalThis.__sammyOpenConsent === 'function' }));
  app.post('/api/first-run/reopen', (req, res) => {
    if (!isLocal(req)) return res.status(403).json({ ok: false, error: 'only on this PC' });
    if (typeof globalThis.__sammyOpenConsent !== 'function') return res.json({ ok: false, error: 'The first-run screen opens inside the Sammy desktop app (or from its tray menu). This server is running without it.' });
    globalThis.__sammyOpenConsent(); res.json({ ok: true });
  });
}
