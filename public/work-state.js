// public/work-state.js — Phase 20/22: one place that decides what "working now" means, so the dashboard never shows stale rows.
// Sources of truth:
//   live   = GET /api/v3/queue -> running[]   (tasks that exist in the server's queue RIGHT NOW: running / waiting / paused)
//   tasks  = GET /api/v3/tasks                (history; a row can say "running" long after the mission ended, e.g. after a restart)
// A task row is shown only if the queue still has it. The one exception is a task that ended asking for the user (needs_you),
// shown for a short while so a prompt is not missed. Plain script: sets globalThis.SammyWork (also importable by tests).
(function (root) {
  const RECENT_NEEDS_MS = 30 * 60 * 1000;
  const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

  /** Merge live queue entries with task history into the rows the UI shows.
   *  Row: { key, goal, state: 'working'|'waiting'|'needs_you', item, missionId, tabUrl, source, startedAt, live } */
  function workingRows(live, tasks, now = Date.now()) {
    const rows = [];
    const used = new Set();
    const list = Array.isArray(tasks) ? tasks : [];
    for (const e of Array.isArray(live) ? live : []) {
      const t = list.find((x) => !used.has(x.id) && ((e.missionId && x.missionId === e.missionId) || (!e.missionId && x.status === 'running' && clip(x.goal, 200) === clip(e.goal, 200))));
      if (t) used.add(t.id);
      rows.push({
        key: 'live:' + e.id, goal: clip(e.goal || t?.goal, 140), item: clip(e.item, 120), missionId: e.missionId || t?.missionId || null,
        // 'paused' = the queue freed its model slot because the mission is waiting on the user
        state: e.state === 'paused' ? 'needs_you' : e.state === 'waiting' ? 'waiting' : 'working',
        tabUrl: t?.tabUrl || '', tabTitle: t?.tabTitle || '', source: t?.source || 'sammy', startedAt: e.startedAt || e.queuedAt || t?.startedAt || now, live: true,
      });
    }
    for (const t of list) {
      if (used.has(t.id) || t.status !== 'needs_you') continue;          // 'running' with no live entry is stale: dropped
      const at = Number(t.endedAt || t.startedAt) || 0;
      if (now - at > RECENT_NEEDS_MS) continue;
      rows.push({ key: 'task:' + t.id, goal: clip(t.goal, 140), item: clip(t.summary, 120), missionId: t.missionId || null, state: 'needs_you', tabUrl: t.tabUrl || '', tabTitle: t.tabTitle || '', source: t.source || 'sammy', startedAt: t.startedAt || at, live: false });
    }
    return rows;
  }

  /** Rows that need the user NOW and were not announced before. `seen` is a Set of keys already announced. */
  function newAttention(rows, seen) {
    const out = [];
    for (const r of rows) if (r.state === 'needs_you' && !seen.has(r.key)) { seen.add(r.key); out.push(r); }
    return out;
  }

  /** Keys that were live last poll and are gone now = finished. */
  function finishedKeys(prevKeys, rows) {
    const now = new Set(rows.filter((r) => r.live).map((r) => r.key));
    return [...prevKeys].filter((k) => !now.has(k));
  }

  /** Checklist for a plan: ticks items whose index is before `current`. Pure helper for the live plan card. */
  function checklist(items, current) {
    return (Array.isArray(items) ? items : []).map((text, i) => ({ text: clip(typeof text === 'string' ? text : (text?.title || text?.step || text?.description || ''), 160), state: i < current ? 'done' : i === current ? 'active' : 'todo' }));
  }

  root.SammyWork = { workingRows, newAttention, finishedKeys, checklist, RECENT_NEEDS_MS };
})(typeof globalThis !== 'undefined' ? globalThis : window);
