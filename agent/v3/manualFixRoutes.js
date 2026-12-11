// agent/v3/manualFixRoutes.js — Phase 26: tell brain/lessons.js when the user fixed something BY HAND in Sammy Browser.
// Sammy Browser (electron/manualFix.mjs) reports a real user click; this decides whether it counts:
//   - the lessons source is on (otherwise nothing is read or stored),
//   - no Sammy task is running right now (a running task's own clicks are not "the user doing it by hand"),
//   - a task failed / was downgraded in the last 10 minutes, and its site (when known) is the site of the click.
// Only a short label of the clicked control and the site are used, never typed text or page contents.
import { isOn, readJson } from '../../brain/personal.js';
import { noteManualFix, siteOf, FIX_WINDOW_MS } from '../../brain/lessons.js';

const isLocal = (req) => /^(::1|127\.0\.0\.1|::ffff:127\.0\.0\.1)$/.test(req.socket?.remoteAddress || '');
const label = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 80);

/** The recent failed/downgraded task the click might be fixing, or null. */
export function recentFailure(now = Date.now()) {
  const st = readJson('lessons-state.json', {});
  const open = [...(st.open || [])].reverse().find((c) => now - c.at <= FIX_WINDOW_MS);
  if (open) return open.wrong || open;
  const p = (st.recent || [])[(st.recent || []).length - 1];
  return p && now - p.at <= FIX_WINDOW_MS && p.status !== 'success' ? p : null;
}

/** Pure decision + call; `running` and `note` are injectable. */
export async function handleManualClick({ what, url } = {}, { running = () => false, note = noteManualFix, now = Date.now() } = {}) {
  if (!isOn('lessons')) return { ok: true, ignored: 'lessons are off' };
  const site = siteOf(url);
  const what2 = label(what);
  if (!site || !what2) return { ok: true, ignored: 'nothing usable in the click report' };
  if (running()) return { ok: true, ignored: 'a Sammy task is running; its clicks are not the user\'s' };
  const failed = recentFailure(now);
  if (!failed) return { ok: true, ignored: 'no recent failed task' };
  const failedSite = siteOf(failed.url);
  if (failedSite && failedSite !== site) return { ok: true, ignored: `the failed task was on ${failedSite}, the click on ${site}` };
  const r = await note({ what: `clicked "${what2}"`, url, at: now }, { now });
  return { ok: r?.ok !== false, noted: true, written: r?.lesson ? 1 : 0, action: r?.action, reason: r?.reason };
}

export function mountManualFixRoutes(app, { running } = {}) {
  app.post('/api/brain/manual-click', async (req, res) => {
    if (!isLocal(req)) return res.status(403).json({ ok: false, error: 'only the Sammy Browser on this PC may report clicks' });
    try {
      let isRunning = running;
      if (!isRunning) { const q = await import('./queue.js'); isRunning = () => q.runningSnapshot('').some((t) => t.state === 'running'); }
      res.json(await handleManualClick(req.body || {}, { running: isRunning }));
    } catch (e) { res.status(500).json({ ok: false, error: String(e?.message || e) }); }
  });
}
