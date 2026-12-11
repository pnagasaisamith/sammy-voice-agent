// "Hey Sammy": always-listening voice for Sammy Browser (OFF until the user turns it on; the toolbar mic shows when it is on).
//
// How it works, honestly:
//  - The microphone is read locally. A voice-activity detector finds when someone is speaking; ONLY those speech
//    segments (never silence) are sent to Sammy's speech service (/api/stt, Groq Whisper) for transcription.
//  - A segment that does not start with "hey Sammy" (or follow one within 8 s) is dropped after transcription.
//  - Commands run through the same path as typing: the instant lane first, then the mission planner.
//  - Replies are shown in the toolbar bubble and spoken (Windows voices, on-device). While Sammy speaks the mic is paused;
//    click the bubble or press Esc to stop it.
//  - Loud audio playing from a tab (a video) can be picked up as speech: echo cancellation helps, headphones are best.
(() => {
  const sh = window.shell; if (!sh) return;
  const $ = (id) => document.getElementById(id);
  const SR = 16000, FRAME = 1024, FRAME_MS = (FRAME / SR) * 1000;

  // ── pure helpers (also exposed for tests) ────────────────────────────────────────────────────
  const NAME = '(?:sammy|sammi|sammie|sami|samy|semmy|summy|sunny|sandy|sam me|sam e)';
  // Whisper almost always writes "Hey, Sammy," / "Okay, Sammy." with punctuation after the greeting, so the greeting may be
  // followed by , . ! ? : before the name ("hey there" and "heysammy" also happen). "Hey Sam" counts only after a greeting.
  const GREET = '(?:hey|hay|hi|hello|ok|okay|yo|hei)(?:\\s+there)?';
  const NAME_G = `(?:${NAME}|sam)`;
  const WAKE_A = new RegExp(`\\b(?:${GREET}[,.!?:\\s]*|a\\s+)${NAME_G}\\b[,.!?:]?\\s*(.*)$`);
  const WAKE_B = new RegExp(`^${NAME}\\b[,.!?:]?\\s+(.+)$`);
  // Phase 19: Hindi/Telugu script. Whisper (multilingual) may write the wake phrase in the speaker's script ("हे सैमी", "హే సామి"),
  // so those tokens are mapped to Latin first; the rest of the sentence stays in its own script and is passed on as the command.
  const INDIC = '\\u0900-\\u097F\\u0C00-\\u0C7F';
  const GREET_INDIC = /(?:हे|हेय|हेय्|हाय|హే|హేయ్|హాయ్)(?=[\s,.!?]|$)/g;
  const NAME_INDIC = /(?:सैमी|सेमी|सैमि|सैमी|समी|సామి|సామీ|సేమి|సేమీ|శామి|శామీ)(?=[\s,.!?]|$)/g;
  const norm = (t) => String(t || '').toLowerCase().replace(GREET_INDIC, 'hey').replace(NAME_INDIC, 'sammy').replace(new RegExp(`[^a-z0-9' ,.!?:${INDIC}-]+`, 'g'), ' ').replace(/\s+/g, ' ').trim();
  // Speech-to-text sometimes loops: "hey sammy open google hey sammy open google hey sammy open google…". Take ONE command:
  // stop at the next wake phrase, then collapse any word cycle ("open google open google" -> "open google").
  const NEXT_WAKE = new RegExp(`\\b${GREET}[,.!?:\\s]*${NAME}\\b`);
  function oneCommand(cmd) {
    let c = String(cmd || ''); const cut = c.search(NEXT_WAKE); if (cut > 0) c = c.slice(0, cut);
    const w = c.replace(/[,.!?:]+/g, ' ').split(/\s+/).filter(Boolean);
    for (let L = 1; L <= Math.floor(w.length / 2); L++) if (w.every((x, i) => x === w[i % L])) return w.slice(0, L).join(' ');
    return c.replace(/^[,.!?:\s]+|[,.!?:\s]+$/g, '');
  }
  /** → { wake:boolean, command:string } */
  function parseWake(text) {
    const n = norm(text); if (!n) return { wake: false, command: '' };
    const head = n.split(' ').slice(0, 5).join(' ');
    let m = n.match(WAKE_A); if (m && n.indexOf(m[0]) <= head.length) return { wake: true, command: oneCommand(m[1]) };
    m = n.match(WAKE_B); if (m) return { wake: true, command: oneCommand(m[1]) };
    if (new RegExp(`^(?:${GREET}[,.!?:\\s]*)?${NAME}[,.!?]*$`).test(n) || new RegExp(`^${GREET}[,.!?:\\s]*sam[,.!?]*$`).test(n)) return { wake: true, command: '' };
    return { wake: false, command: '' };
  }
  const isStop = (c) => { const n = norm(c); return /^(?:stop|cancel|never ?mind|be quiet|quiet|shut up|enough|ruko|rukho|bas|chup|aapu|aagu|apu)\b/.test(n) || /^(?:रुको|रुक|बस|चुप|ఆపు|ఆగు)/.test(n); };
  // Echo guard: our own spoken reply picked up by the mic must never run as a command. True when most of what was "heard" is words we just said.
  const words = (t) => norm(t).replace(/[,.!?:]/g, ' ').split(' ').filter((w) => w.length > 1);
  function isEchoOf(heard, spoken) {
    const h = words(heard), s = new Set(words(spoken)); if (h.length < 3 || !s.size) return false;
    return h.filter((w) => s.has(w)).length / h.length >= 0.7;
  }
  // Which language to speak a reply in: by script (Windows voices exist per language; the browser picks the matching installed one).
  function pickLang(text) { const t = String(text || ''); return /[ఀ-౿]/.test(t) ? 'te-IN' : /[ऀ-ॿ]/.test(t) ? 'hi-IN' : 'en-IN'; }
  // Barge-in: the user talks over Sammy. Needs sustained, clearly-louder-than-the-room audio (echo cancellation leaves a little of our own voice).
  const BARGE_FRAMES = 4;                                              // ~256 ms of voice at 16 kHz / 1024-sample frames
  const bargeThreshold = (floor) => Math.max(0.06, floor * 8);
  function bargeStep(state, rms, floor) { const n = rms > bargeThreshold(floor) ? state + 1 : 0; return { count: n, barge: n >= BARGE_FRAMES }; }
  function encodeWav(frames) {
    let len = 0; for (const f of frames) len += f.length;
    const pcm = new Int16Array(len); let o = 0;
    for (const f of frames) for (let i = 0; i < f.length; i++) { const s = Math.max(-1, Math.min(1, f[i])); pcm[o++] = s < 0 ? s * 0x8000 : s * 0x7fff; }
    const b = new ArrayBuffer(44 + pcm.length * 2), v = new DataView(b), w = (p, s) => { for (let i = 0; i < s.length; i++) v.setUint8(p + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, SR, true); v.setUint32(28, SR * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, pcm.length * 2, true);
    new Int16Array(b, 44).set(pcm); return new Uint8Array(b);
  }
  const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };

  // ── HUD bubble in the toolbar (works with the Sammy panel closed) ────────────────────────────
  const hud = $('hud'); let hudT = null;
  function say(text, kind, ms = 0, actions) {
    if (!hud) return; clearTimeout(hudT); hud.className = 'hud ' + (kind || ''); hud.hidden = false; hud.replaceChildren();
    const t = document.createElement('span'); t.className = 'hudText'; t.textContent = text; hud.append(t);
    for (const [label, fn, cls] of actions || []) { const b = document.createElement('button'); b.type = 'button'; b.className = 'hudBtn ' + (cls || ''); b.textContent = label; b.onclick = (e) => { e.stopPropagation(); fn(); }; hud.append(b); }
    if (ms) hudT = setTimeout(() => { hud.hidden = true; }, ms);
  }
  window.sammyHud = say;
  if (hud) hud.addEventListener('click', () => { speechSynthesis.cancel(); sh.panel(true); hud.hidden = true; });

  // ── speech out ────────────────────────────────────────────────────────────────────────────────
  let speaking = false, lastSpoken = '', bargeCount = 0, bargedAt = 0;
  const FOLLOW_MS = 8000;                                              // after a reply (or being interrupted) no wake word is needed for 8 s
  function speak(text) {
    if (!settings.speakReplies || !('speechSynthesis' in window)) return;
    const clean = String(text || '').replace(/[*_`#>\[\]]/g, '').replace(/https?:\/\/\S+/g, 'a link').replace(/\s+/g, ' ').trim().slice(0, 240); if (!clean) return;
    speechSynthesis.cancel(); const u = new SpeechSynthesisUtterance(clean); u.rate = 1.05; u.lang = pickLang(clean); lastSpoken = clean;
    const done = () => { if (!speaking) return; speaking = false; bargeCount = 0; followUntil = Date.now() + FOLLOW_MS; if (on) setState('listening'); };
    u.onstart = () => { speaking = true; bargeCount = 0; }; u.onend = u.onerror = done;
    speaking = true; bargeCount = 0; speechSynthesis.speak(u);             // "speaking" from the moment it is queued, so a quick interruption is never missed
    setTimeout(() => { if (speaking && !speechSynthesis.speaking) done(); else if (speaking) setTimeout(done, clean.length * 120 + 4000); }, 2500);   // safety: no voice installed / engine never started -> the mic must not stay muted
  }
  /** The user spoke over Sammy (or pressed Esc / clicked): stop talking at once and open the follow-up window for what they say next. */
  function bargeIn(why) { if (!speaking) return false; try { speechSynthesis.cancel(); } catch { /* none */ } speaking = false; bargeCount = 0; bargedAt = Date.now(); followUntil = Date.now() + FOLLOW_MS; if (on) setState('listening'); window.__sammyBarge = (window.__sammyBarge || 0) + 1; window.__sammyBargeWhy = why; return true; }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') bargeIn('esc'); });

  // ── state + button ────────────────────────────────────────────────────────────────────────────
  const btn = $('heyBtn'); let settings = {}, on = false, state = 'off';
  function setState(s) { state = s; if (!btn) return; btn.dataset.state = s; btn.setAttribute('aria-pressed', String(s !== 'off')); btn.title = s === 'off' ? 'Hey Sammy is off — click to turn on voice' : 'Hey Sammy is ON (' + s + ') — click to turn off'; }
  if (btn) btn.onclick = () => sh.setSetting('heySammy', !on);

  // ── transcribe → wake check → run ─────────────────────────────────────────────────────────────
  let followUntil = 0, busyCmd = false, lastCmd = { text: '', at: 0 }; const sent = [];
  const tabAudible = () => { try { return Boolean(window.__sammyState?.()?.tabs?.find((t) => t.id === window.__sammyState().active)?.audible); } catch { return false; } };
  let heard = 0;                                                       // speech-like segments the detector has cut (for tuning/tests)
  async function handleAudio(wav, force, t0 = Date.now()) {
    const now = Date.now(); while (sent.length && now - sent[0] > 60_000) sent.shift();
    if (!force && sent.length >= (tabAudible() ? 6 : 14)) return { dropped: 'rate' };               // keeps a noisy room / video from burning speech quota
    sent.push(now); setState('thinking');
    const body = JSON.stringify({ audio: b64(wav), mimeType: 'audio/wav' });
    const post = () => fetch('/api/stt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }).then((x) => x.json()).catch(() => ({ error: 'network' }));
    let r = await post(); if (!r.text && r.error) r = await post();                                // one retry on a transient speech-service error (not on "no speech")
    if (!r.text && r.error) {                                                                      // free cloud speech unavailable (no key / rate limit / offline): transcribe on this PC instead
      const l = await fetch('/api/v3/stt/local', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }).then((x) => x.json()).catch(() => ({ error: 'network' }));
      if (l.text) { r = l; localUsed++; }
    }
    if (on) setState('listening');
    lastStt = Date.now() - t0;
    return handleText(String(r.text || ''), t0);
  }
  let lastStt = 0, localUsed = 0;
  async function handleText(text, t0) {
    if (isEchoOf(text, lastSpoken) && Date.now() - bargedAt > 1500 && Date.now() < followUntil + 4000) return { ignored: 'echo' };   // our own reply coming back through the mic
    const p = parseWake(text); const inFollow = Date.now() < followUntil;
    if (!p.wake && !inFollow) return { ignored: text };
    let cmd = p.wake ? p.command : text.trim().replace(/[.!?]+$/, '');
    if (p.wake && !cmd) { followUntil = Date.now() + 8000; say('Yes? I’m listening…', 'listen', 8000); return { wake: true, command: '' }; }
    followUntil = 0; if (!cmd) return { ignored: text };
    if (isStop(cmd)) { speechSynthesis.cancel(); document.getElementById('stop')?.click(); say('Stopped.', 'done', 2500); return { stopped: true }; }
    if (cmd === lastCmd.text && Date.now() - lastCmd.at < 8000) return { ignored: 'duplicate' };     // the same words twice in a row = an echo or a repeat, not two orders
    lastCmd = { text: cmd, at: Date.now() };
    if (busyCmd) { say('Still working on the last one — say “Hey Sammy, stop” to cancel it.', 'warn', 4000); return { busy: true }; }
    busyCmd = true; say(`“${cmd}”`, 'work'); let answer = '';
    try { answer = await window.sammyRunCommand(cmd); } catch (e) { answer = 'That did not work: ' + (e?.message || e); }
    busyCmd = false; answer = String(answer || 'Done.');
    const total = t0 ? ` · ${((Date.now() - t0) / 1000).toFixed(1)}s (heard ${(lastStt / 1000).toFixed(1)}s)` : '';          // the real time from the end of your sentence
    say(answer.slice(0, 150) + total, 'done', 7000); speak(answer); return { ran: cmd, answer, ms: t0 ? Date.now() - t0 : null };
  }

  // ── microphone + voice-activity detection ─────────────────────────────────────────────────────
  let stream = null, ctx = null, proc = null, src = null, floor = 0.01, speakingNow = false, voiced = 0, silentMs = 0, buf = [], pre = [];
  async function start() {
    if (on) return; on = true; setState('starting');
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false, channelCount: 1 } });
      ctx = new AudioContext({ sampleRate: SR }); await ctx.audioWorklet.addModule('/browser-voice-worklet.js');   // (a ScriptProcessor froze this Electron once real mic audio flowed)
      src = ctx.createMediaStreamSource(stream); proc = new AudioWorkletNode(ctx, 'sammy-mic-tap');
      proc.port.onmessage = (e) => onFrame(e.data);          // never connected to the speakers: the mic is analysed, never played back
      src.connect(proc); await ctx.resume(); setState('listening');
      if (!sessionStorage.getItem('heyNotice')) { sessionStorage.setItem('heyNotice', '1'); say('Always listening for “Hey Sammy”. Only speech is sent to Sammy’s speech service. Click the mic to turn it off.', 'listen', 6000); }
    } catch (e) { on = false; setState('off'); say('I could not use the microphone: ' + (e?.message || e), 'warn', 6000); sh.setSetting('heySammy', false); }
  }
  function stop() { on = false; try { proc && (proc.port.onmessage = null); src && src.disconnect(); proc && proc.disconnect(); ctx && ctx.close(); stream && stream.getTracks().forEach((t) => t.stop()); } catch { /* closing */ } stream = ctx = proc = src = null; speakingNow = false; buf = []; pre = []; setState('off'); }
  function onFrame(x) {
    let s = 0; for (let i = 0; i < x.length; i++) s += x[i] * x[i]; const rms = Math.sqrt(s / x.length);
    if (speaking) {                                                    // Sammy is talking: normal capture is off (no echo-triggered commands) but loud sustained speech interrupts
      const b = bargeStep(bargeCount, rms, floor); bargeCount = b.count;
      pre.push(x); if (pre.length > 8) pre.shift();                    // keep the start of what the user is saying
      if (b.barge) { bargeIn('voice'); speakingNow = true; buf = [...pre]; silentMs = 0; voiced = 3; setState('hearing'); }
      return;
    }
    const thr = Math.max(0.03, floor * 4) * (tabAudible() ? 1.6 : 1);
    if (!speakingNow) {
      pre.push(x); if (pre.length > 5) pre.shift();
      if (rms > thr) { if (++voiced >= 3) { speakingNow = true; buf = [...pre]; silentMs = 0; setState('hearing'); } } else { voiced = 0; floor = floor * 0.98 + rms * 0.02; }
    } else {
      buf.push(x); if (rms > thr * 0.7) silentMs = 0; else silentMs += FRAME_MS;
      if (silentMs >= 650 || buf.length * FRAME_MS > 10000) { const frames = buf; buf = []; speakingNow = false; voiced = 0; setState('listening'); if (frames.length * FRAME_MS >= 600) { heard++; const tEnd = Date.now() - silentMs; handleAudio(encodeWav(frames.slice(0, Math.max(5, frames.length - Math.floor((silentMs - 160) / FRAME_MS)))), false, tEnd).catch(() => {}); } }
    }
  }

  // ── settings drive it ─────────────────────────────────────────────────────────────────────────
  // Always-on means it must stay on: if the mic is unplugged/changed or the audio engine is suspended, bring it back.
  setInterval(() => {
    if (!on) return;
    if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
    if (!stream || stream.getAudioTracks().every((t) => t.readyState === 'ended') || (ctx && ctx.state === 'closed')) { stop(); start(); }
  }, 4000);
  // Phase 18: pause / mic-off / quiet hours (tray) override the toggle; the mic light the tray shows is this report, not the setting.
  let mayListen = true;
  let inBackground = false;   // the laptop's background listener already answers "Hey Sammy": a second one here ran commands twice
  const reportMic = () => fetch('/api/listen/report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ active: Boolean(on && stream && stream.getAudioTracks().some((t) => t.readyState === 'live')) }) }).catch(() => {});
  const pollListen = async () => {
    const s = await fetch('/api/listen/state').then((x) => x.json()).catch(() => null);
    if (s && s.ok !== false) {
      mayListen = s.allowedBrowser !== false; inBackground = s.background === true;
      if (inBackground) { if (on) stop(); }
      else if (!mayListen && on) { stop(); say('Microphone paused (' + (s.reason || 'by you') + ').', 'warn', 4000); } else if (mayListen && settings.heySammy && !on) start();
    }
    if (!inBackground) reportMic();
  };
  setInterval(pollListen, 5000);
  const apply = (s) => { settings = s || {}; if (s && s.heySammy && !on && mayListen && !inBackground) start(); else if (s && !s.heySammy && on) stop(); };
  // Warm the speech service once (first request pays connection + key setup: ~2.5 s measured), so your first "Hey Sammy" is as fast as the rest.
  fetch('/api/stt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ audio: b64(encodeWav([new Float32Array(SR / 4)])), mimeType: 'audio/wav' }) }).catch(() => {});
  pollListen().then(() => sh.settings().then(apply)); sh.onSettings(apply); setState('off');
  window.__sammyVoice = { onFrame, parseWake, isStop, isEchoOf, pickLang, bargeStep, bargeIn, speak, isSpeaking: () => speaking, followOpen: () => Date.now() < followUntil, localUsed: () => localUsed, encodeWav, handleText, handleAudio, start, stop, heard: () => heard, state: () => ({ on, state, settings }) };   // test hooks
})();
