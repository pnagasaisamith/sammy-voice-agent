// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/brainRoutes.js — LANE E: BACKEND API for "What Sammy can know" (file source). No UI here: Lane F builds the Settings card
// from these routes. Everything is opt-in; the source is OFF until POST /source says otherwise.
//
//   GET    /api/v3/brain/files         status + suggested folders (nothing is switched on by asking)
//   POST   /api/v3/brain/files/source  { enabled?: boolean, folders?: string[] }   off or a removed folder deletes that data
//   POST   /api/v3/brain/files/index   start an index run in the background (returns at once; poll GET for lastIndexedAt/lastStats)
//   DELETE /api/v3/brain/files         wipe the file index and switch the source off
// ─────────────────────────────────────────────────────────────────────────────

import { fileBrainStatus, suggestedFolders, setFileSource, indexFiles, wipeFileIndex } from '../../brain/fileIndex.js';

export function mountBrainRoutes(app) {
  app.get('/api/v3/brain/files', (_req, res) => res.json({ ok: true, ...fileBrainStatus(), suggestedFolders: suggestedFolders() }));
  app.post('/api/v3/brain/files/source', (req, res) => {
    const r = setFileSource({ enabled: typeof req.body?.enabled === 'boolean' ? req.body.enabled : undefined, folders: Array.isArray(req.body?.folders) ? req.body.folders.map(String).slice(0, 20) : undefined });
    res.status(r.ok ? 200 : 400).json({ ...r, status: fileBrainStatus() });
  });
  app.post('/api/v3/brain/files/index', (_req, res) => {
    const st = fileBrainStatus();
    if (!st.enabled) return res.status(400).json({ ok: false, error: 'The file brain is off. Switch it on and choose folders first.' });
    indexFiles().catch(() => {});             // background; the result lands in lastStats
    res.json({ ok: true, started: true });
  });
  app.delete('/api/v3/brain/files', (_req, res) => { wipeFileIndex(); setFileSource({ enabled: false }); res.json({ ok: true, status: fileBrainStatus() }); });
}
