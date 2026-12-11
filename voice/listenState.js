// voice/listenState.js — Phase 18.4/18.5: the ONE place that decides whether Sammy may listen, and what the tray/mic light says.
//
// Honesty rule: "listening" is only reported when (a) the user's settings allow it AND (b) a page has recently reported that its
// microphone is really open. Allowed-but-no-page-mic shows as "not listening", never as a green light.
//
// Persisted in SAMMY_DATA_DIR/listen-state.json (never in memory/). The Electron shell imports this same module in-process, so the
// tray and the HTTP routes see one state.
import fs from 'node:fs';
import path from 'node:path';

export const REPORT_FRESH_MS = 15_000;       // a page must re-report its mic at least this often to count as "open"
const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;

const defaults = () => ({
  consent: { asked: false, startWithWindows: false, listen: false },   // 18.5: both off until the user says yes
  pausedUntil: 0,                                                       // "Pause listening 1 h"
  micOff: false,                                                        // "Mic off until I turn it on"
  quiet: { enabled: false, start: '22:00', end: '07:00' },
});

const toMin = (s) => { const m = HHMM.exec(String(s)); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };

/** Is `date` inside the quiet window? Handles windows that cross midnight (22:00-07:00). */
export function inQuietHours(quiet, date = new Date()) {
  if (!quiet?.enabled) return false;
  const a = toMin(quiet.start), b = toMin(quiet.end);
  if (a == null || b == null || a === b) return false;
  const n = date.getHours() * 60 + date.getMinutes();
  return a < b ? n >= a && n < b : n >= a || n < b;
}

export function createListenState({ file = null, now = () => Date.now() } = {}) {
  let s = defaults();
  let page = { active: false, at: 0 };
  let working = false;
  const listeners = new Set();
  if (file) {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      s = { ...defaults(), ...j, consent: { ...defaults().consent, ...(j.consent || {}) }, quiet: { ...defaults().quiet, ...(j.quiet || {}) } };
    } catch { /* first run or unreadable: defaults */ }
  }
  const save = () => {
    if (file) { try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(s, null, 2)); } catch { /* read-only disk: state lives in memory */ } }
    for (const f of listeners) { try { f(); } catch { /* listener bug must not break state */ } }
  };

  /** Why Sammy may NOT listen right now, or null if it may. `needConsent`: the dashboard wake word needs the 18.5 yes; the
   *  Sammy Browser mic has its own opt-in setting, so it passes needConsent=false. */
  function blockedReason({ needConsent = true, date = new Date() } = {}) {
    if (needConsent && !s.consent.listen) return s.consent.asked ? 'declined' : 'not_asked';
    if (s.micOff) return 'mic_off';
    if (s.pausedUntil > now()) return 'paused';
    if (inQuietHours(s.quiet, date)) return 'quiet';
    return null;
  }

  function snapshot({ date = new Date() } = {}) {
    const reason = blockedReason({ date });
    const fresh = page.active && now() - page.at <= REPORT_FRESH_MS;
    // tray/mic-light state: what is TRUE, not what is intended.
    const state = reason ? (reason === 'not_asked' || reason === 'declined' ? 'off' : reason) : fresh ? 'listening' : 'not_listening';
    return {
      state,                                            // off | mic_off | paused | quiet | not_listening | listening
      allowed: !reason,                                 // pages may open the mic
      allowedBrowser: !blockedReason({ needConsent: false, date }),
      reason,
      micReallyOpen: fresh,
      working,
      pausedUntil: s.pausedUntil > now() ? s.pausedUntil : 0,
      consent: { ...s.consent },
      quiet: { ...s.quiet },
      micOff: s.micOff,
    };
  }

  const api = {
    snapshot, blockedReason,
    onChange(f) { listeners.add(f); return () => listeners.delete(f); },
    /** A page tells us whether its microphone is truly open right now. */
    report(active) { page = { active: Boolean(active), at: now() }; },
    setWorking(v) { working = Boolean(v); },
    answerConsent({ startWithWindows, listen }) {
      s.consent = { asked: true, startWithWindows: startWithWindows === true, listen: listen === true };   // only an explicit true counts as yes
      save(); return snapshot();
    },
    pause(ms = 3_600_000) { s.pausedUntil = now() + Math.max(0, Number(ms) || 0); save(); return snapshot(); },
    resume() { s.pausedUntil = 0; s.micOff = false; save(); return snapshot(); },
    micOff(v = true) { s.micOff = Boolean(v); save(); return snapshot(); },
    setQuiet({ enabled, start, end } = {}) {
      if (typeof enabled === 'boolean') s.quiet.enabled = enabled;
      if (toMin(start) != null) s.quiet.start = String(start);
      if (toMin(end) != null) s.quiet.end = String(end);
      save(); return snapshot();
    },
  };
  return api;
}

let shared = null;
/** Process-wide instance (server routes and the Electron tray share it). */
export function getListenState() {
  if (!shared) {
    const dir = process.env.SAMMY_DATA_DIR || path.join(process.cwd(), 'data');
    shared = createListenState({ file: path.join(dir, 'listen-state.json') });
  }
  return shared;
}
