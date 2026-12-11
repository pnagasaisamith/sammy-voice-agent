// electron/assistSession.mjs — the hotkey "assist session" state machine (Blueprint Phase 16). Pure: no Electron, no timers.
//
//   idle → seeing → listening ⇄ acting → ended → (idle on next start)
//
// The caller (electron/assist.mjs) feeds events and runs the returned effects:
//   start()        hotkey pressed          → effect {type:'see'}
//   seen(line)     screen explained        → effect {type:'say', text}, state listening
//   hear(text)     a sentence from the user→ effect {type:'do', text}  or  end on "that's all"
//   taskDone()     the panel finished      → back to listening
//   esc()          Esc                     → end
//   tick(now)      periodic                → end after silenceMs of silence while NOT acting
export const SILENCE_MS = 60_000;
const END_RE = /^\s*(?:ok(?:ay)?[ ,]+)?(?:that'?s all|that is all|that'?s it|stop|cancel|never ?mind|we'?re done|done)\W*$/i;

export const isEndPhrase = (t) => END_RE.test(String(t || ''));

export function createAssistSession({ now = () => Date.now(), silenceMs = SILENCE_MS } = {}) {
  let state = 'idle', last = 0, endReason = null, queue = [];
  const touch = () => { last = now(); };
  const end = (reason) => { state = 'ended'; endReason = reason; queue = []; return [{ type: 'end', reason }]; };
  return {
    get state() { return state; },
    get endReason() { return endReason; },
    start() {
      if (state === 'seeing') return [];                       // a second press while looking does nothing
      if (state === 'listening' || state === 'acting') return end('hotkey toggled off'); // press again = close
      state = 'seeing'; endReason = null; queue = []; touch();
      return [{ type: 'see' }];
    },
    seen(line) {
      if (state !== 'seeing') return [];
      state = 'listening'; touch();
      return [{ type: 'say', text: line ? `I see: ${String(line).split('\n')[0].slice(0, 200)}` : 'I could not read the screen.' }, { type: 'listen' }];
    },
    hear(text) {
      if (state !== 'listening' && state !== 'acting') return [];
      const t = String(text || '').trim(); if (!t) return [];
      touch();
      if (isEndPhrase(t)) return end('user said that\'s all');
      if (state === 'acting') { queue.push(t); return [{ type: 'queued', text: t }]; }
      state = 'acting';
      return [{ type: 'do', text: t }];
    },
    taskDone() {
      if (state !== 'acting') return [];
      touch();
      if (queue.length) return [{ type: 'do', text: queue.shift() }];
      state = 'listening';
      return [{ type: 'listen' }];
    },
    esc() { return state === 'idle' || state === 'ended' ? [] : end('Esc'); },
    tick(t = now()) {
      if (state === 'listening' && t - last >= silenceMs) return end(`${Math.round(silenceMs / 1000)}s of silence`);
      return [];
    },
  };
}
