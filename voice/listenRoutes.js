// GET  /api/listen/state                      -> snapshot (state, allowed, consent, pausedUntil, quiet…)
// POST /api/listen/report { active }          -> a page says whether its mic is really open (the honest mic light)
// POST /api/listen/action { action, ... }     -> consent | pause | resume | mic_off | mic_on | quiet
// Loopback only: these change whether the microphone may open.
import { getListenState } from './listenState.js';
import { wakeOwnsMic } from './wakeDaemon.js';

const isLocal = (req) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(String(req.headers.host || ''));

export function mountListenRoutes(app, ls = getListenState(), background = wakeOwnsMic) {
  app.get('/api/listen/state', (req, res) => res.json({ ok: true, ...ls.snapshot(), background: background() }));
  app.post('/api/listen/report', (req, res) => {
    if (!isLocal(req)) return res.status(403).json({ ok: false, error: 'local_only' });
    ls.report(req.body?.active === true); res.json({ ok: true });
  });
  app.post('/api/listen/action', (req, res) => {
    if (!isLocal(req)) return res.status(403).json({ ok: false, error: 'local_only' });
    const b = req.body || {};
    let snap;
    switch (b.action) {
      case 'consent': snap = ls.answerConsent({ startWithWindows: b.startWithWindows, listen: b.listen }); break;
      case 'pause': snap = ls.pause(Math.min(24 * 3_600_000, Number(b.ms) || 3_600_000)); break;
      case 'resume': snap = ls.resume(); break;
      case 'mic_off': snap = ls.micOff(true); break;
      case 'mic_on': snap = ls.micOff(false); break;
      case 'quiet': snap = ls.setQuiet(b); break;
      default: return res.status(400).json({ ok: false, error: 'unknown_action' });
    }
    res.json({ ok: true, ...snap });
  });
}
