// agent/v3/claimCheck.js — THE FINAL ANSWER MUST MATCH THE EVIDENCE.
//
// The model writes the finish summary. Nothing stops it from saying "done, the
// song is playing" after a click that was never confirmed. This runs on every
// finish, for every kind of task:
//
//   1. General: if the action that should have produced the outcome came back
//      unverified, failed, or could not be checked, the summary says so.
//   2. Outcome probes: some claims can be checked directly against the world
//      at the end (is media actually playing?). A claim the probe contradicts
//      is not a success.

// Steps that only look; they cannot leave the goal half-done.
const LOOK = /^(finish|browser_read_page|browser_tabs|browser_screenshot|computer_read_window|computer_look_at_screen|computer_list_windows|file_info|file_list|file_read|file_search|read_document|memory_recall|research_topic|browser_search)$/;

const PLAY_CLAIM = /\b(is|now|it'?s|started|starts|begun|began)\s+(now\s+)?playing\b|\bplayback (has )?started\b|\bnow playing\b/i;

/**
 * @param {{succeeded:boolean, summary:string}} report  the model's finish
 * @param {Array<{tool:string,status:string,verification?:string,evidence?:string,error?:string}>} steps
 * @param {{ media?: () => Promise<{readable:boolean, playing?:boolean, title?:string}> }} probes
 */
export async function auditFinish(report, steps = [], probes = {}) {
  if (!report?.succeeded) return report;
  const out = { ...report, notConfirmed: [] };
  const say = [];

  // 1. Last effectful step decides whether the outcome itself is confirmed.
  const acts = steps.filter((s) => !LOOK.test(s.tool));
  const last = acts[acts.length - 1];
  if (last && (last.status === 'failed' || last.status === 'unverified' || (last.verification === 'unknown' && /verification failed/.test(last.evidence || '')))) {
    out.notConfirmed.push({ tool: last.tool, why: last.error || last.evidence || last.status });
    say.push(`I could not confirm the last step (${last.tool.replace(/_/g, ' ')}) worked${last.evidence || last.error ? ': ' + String(last.evidence || last.error).slice(0, 140) : ''}.`);
  }

  // 2. "It's playing" is checked against the page, not taken on trust.
  if (PLAY_CLAIM.test(report.summary || '') && probes.media) {
    let m = null;
    try { m = await probes.media(); } catch { m = null; }
    if (m?.readable && !m.playing) {
      out.succeeded = false;
      out.notConfirmed.push({ tool: 'media', why: 'nothing is playing on the page' });
      say.push(`Correction: I checked the page and nothing is actually playing${m.title ? ` on "${m.title}"` : ''}. The result may need a click on play, a sign-in, or an ad to finish.`);
    } else if (!m?.readable) {
      out.succeeded = false;
      out.notConfirmed.push({ tool: 'media', why: 'playback state not readable' });
      say.push('I could not read whether playback actually started, so I cannot confirm that the requested playback goal was achieved.');
    } else out.playbackVerified = true;
  }

  if (say.length) out.summary = `${report.summary}\n\n${say.join(' ')}`;
  if (!out.notConfirmed.length) delete out.notConfirmed;
  return out;
}

// Runs inside the page: any <video>/<audio> actually advancing?
export const MEDIA_PROBE = `() => {
  const els = [...document.querySelectorAll('video,audio')];
  const live = els.find((e) => !e.paused && !e.ended && e.readyState > 2 && e.currentTime > 0);
  return { readable: true, elements: els.length, playing: Boolean(live), title: document.title };
}`;

// Self-check: node agent/v3/claimCheck.js
if (process.argv[1] && process.argv[1].endsWith('claimCheck.js')) {
  const assert = (await import('node:assert')).default;
  const ok = (tool) => ({ tool, status: 'ok', verification: 'verified' });
  // A claim the page contradicts is not a success.
  let r = await auditFinish({ succeeded: true, summary: 'Channa Mereya is now playing.' }, [ok('browser_click')], { media: async () => ({ readable: true, playing: false }) });
  assert.equal(r.succeeded, false); assert.match(r.summary, /nothing is actually playing/);
  // Confirmed playback stays a success.
  r = await auditFinish({ succeeded: true, summary: 'It is now playing.' }, [ok('browser_click')], { media: async () => ({ readable: true, playing: true }) });
  assert.equal(r.succeeded, true); assert.equal(r.playbackVerified, true);
  // Unreadable: success kept, claim flagged.
  r = await auditFinish({ succeeded: true, summary: 'Now playing.' }, [], { media: async () => { throw new Error('no browser'); } });
  assert.match(r.summary, /cannot confirm that the requested playback goal was achieved/);
  // Any task: an unverified final action is disclosed (file, settings, app...).
  r = await auditFinish({ succeeded: true, summary: 'Saved your report.' }, [ok('file_list'), { tool: 'file_write', status: 'unverified', evidence: 'file not found after write' }]);
  assert.match(r.summary, /could not confirm the last step \(file write\)/);
  // A look step after the action does not hide it; a verified action adds nothing.
  r = await auditFinish({ succeeded: true, summary: 'Opened Display settings.' }, [ok('computer_open_app'), ok('computer_read_window')]);
  assert.equal(r.summary, 'Opened Display settings.');
  // Failures pass through untouched.
  r = await auditFinish({ succeeded: false, summary: 'Blocked.' }, [{ tool: 'x', status: 'failed' }]);
  assert.equal(r.summary, 'Blocked.');
  console.log('claimCheck: all checks pass');
}
