// ─────────────────────────────────────────────────────────────────────────────
// Sammy companion — vanilla JS, zero deps. Talks to the local server (same origin).
// Everything real: streams the brain (SSE), runs the hands, speaks in a switchable
// or cloned voice, and personalises itself from the first-login interview.
// ─────────────────────────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);
// Per-browser device identity (2026-08-11 fix): a stable random ID, generated
// once and persisted, sent on every API call so the server can tell THIS
// browser/device apart from any other one hitting the same running Sammy
// instance. Real bug this closes: server.js's storageKeyForCtx() used to map
// EVERY unauthenticated request to one fixed identity, no matter who was
// actually asking — found live while trying to test a fresh onboarding
// experience on a friend's laptop over the same WiFi, which would have shown
// them the founder's own existing memory/history instead of a blank slate.
const DEVICE_ID_KEY = 'sammy-device-id-v1';
function getDeviceId() {
  try {
    let id = localStorage.getItem(DEVICE_ID_KEY);
    if (!id) { id = crypto.randomUUID(); localStorage.setItem(DEVICE_ID_KEY, id); }
    return id;
  } catch { return null; } // localStorage unavailable (private mode etc.) — falls back to server's pre-existing shared-identity behavior, never crashes
}
const api = (p, opts = {}) => {
  const deviceId = getDeviceId();
  // Attach the signed-in Supabase session's access token, when there is one,
  // so the server can resolve req.ctx.authMode to 'authenticated' (server.js
  // verifySession()). Without this every call was silently 'local-only' even
  // when the user was signed in via Google/GitHub/email in this same
  // browser — installation claim/link, the devices list, and anything else
  // gated on real identity was unreachable from the UI. Checked at call
  // time (not module-load time) since backup.js's module script initializes
  // after this file runs.
  const token = window.SammyBackup?.getAccessToken?.();
  const headers = {
    ...(opts.headers || {}),
    ...(deviceId ? { 'X-Sammy-Device': deviceId } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  return fetch(p, { ...opts, headers });
};
let PROFILE = {};
let COMPANION = 'Sammy';
let history = [];
let speakOn = true;
let cloneOn = false;
let selectedVoice = '';

// ── orb mood control (shared) ────────────────────────────────────────────────
const MOODS = { idle:{h:212,s:'4s'}, listening:{h:150,s:'1.4s'}, thinking:{h:212,s:'.9s'}, speaking:{h:190,s:'1.2s'}, happy:{h:175,s:'1.6s'} };
function setOrb(id, mood){ const o=$(id); if(!o)return; const m=MOODS[mood]||MOODS.idle; o.style.setProperty('--orb-hue',m.h); o.style.setProperty('--orb-speed',m.s); hbGlobal(mood); }
function setStatus(t){ const s=$('app-status'); if(s) s.textContent=t; }

// ── HEARTBEAT — the signature "Sammy is alive" ECG line ─────────────────────
// One reusable inline-SVG component. pathLength=180 makes the dash math exact
// regardless of geometry; the bright trace sweeps the line like a heart monitor.
// States (data-state → CSS vars in app.css): idle | listening | thinking | speaking.
const HB_POINTS='0,12 14,12 20,12 25,5 30,19 34,12 42,12 47,9.5 51,12 62,12 67,2 72,22 76,12 86,12 100,12';
function heartbeatEl(state='idle', cls=''){
  const s=document.createElement('span');
  s.className='hb'+(cls?' '+cls:''); s.dataset.state=state; s.setAttribute('aria-hidden','true');
  s.innerHTML=`<svg viewBox="0 0 100 24" preserveAspectRatio="none">
    <polyline class="hb-base" points="${HB_POINTS}" pathLength="180"/>
    <polyline class="hb-trace" points="${HB_POINTS}" pathLength="180"/></svg>`;
  return s;
}
// orb moods → heartbeat states (happy is a calm idle pulse)
const HB_MAP={ idle:'idle', listening:'listening', thinking:'thinking', speaking:'speaking', happy:'idle' };
function hbGlobal(mood){
  const st=HB_MAP[mood]||'idle';
  document.querySelectorAll('.hb-global').forEach(h=>{ if(h.dataset.state!==st) h.dataset.state=st; });
}
function mountHeartbeats(){
  // hero — under the orb, above the status pill
  const wrap=document.querySelector('.hero-orb-wrap');
  if(wrap && !wrap.querySelector('.hb')) wrap.insertBefore(heartbeatEl('idle','hb-global hb-hero'), $('hero-pill'));
  // sidebar Voice Command row — tiny trace that goes "listening" when mic is hot
  const sv=$('sb-voice-btn');
  if(sv && !sv.querySelector('.hb')) sv.appendChild(heartbeatEl('idle','hb-global hb-side'));
}

// eyes track cursor
window.addEventListener('mousemove',(e)=>{
  document.querySelectorAll('.orb-eyes').forEach(eyes=>{
    const o=eyes.closest('.orb'); if(!o)return; const r=o.getBoundingClientRect();
    const dx=(e.clientX-(r.left+r.width/2))/r.width, dy=(e.clientY-(r.top+r.height/2))/r.height;
    eyes.style.transform=`translate(${Math.max(-3,Math.min(3,dx*5))}px,${Math.max(-2,Math.min(2,dy*4))}px)`;
  });
},{passive:true});

// Found live (UX polish pass, 2026-08-01): toast() faded IN via .toast's
// `animation:toast-in` keyframe, but disappeared with a hard `hidden=true`
// instant cut — no matching fade-out. Every dismissed toast (there are many:
// footer links, bell, quick actions, control-grid feedback, etc.) ended with
// a visible "pop" instead of a "fade" — asymmetric and, once you notice it,
// the single most-repeated rough edge in the whole app. Mirrors the existing
// toast-in keyframe with a reversed toast-out, so the exit reads as smooth
// and intentional as the entrance already did.
// Live progress bar (2026-08-14) — "Sammy is doing X" above the chat input
// while a multi-step action streams `step` SSE events (server.js). Separate
// from the chat bubble text on purpose: a live tool-trace and a clean final
// answer are two different audiences, same split a coding agent's own UI has
// between its activity feed and its actual reply.
let _liveStatusHideTimer=null;
function showLiveStatus(text){
  const el=$('live-status'); if(!el) return;
  clearTimeout(_liveStatusHideTimer);
  el.hidden=false;
  $('live-status-text').textContent=text;
}
function hideLiveStatus(){
  const el=$('live-status'); if(!el) return;
  // Small delay so the LAST step doesn't just vanish the instant `done`
  // fires — long enough to register as "finished," short enough to never
  // feel stuck.
  clearTimeout(_liveStatusHideTimer);
  _liveStatusHideTimer=setTimeout(()=>{ el.hidden=true; },500);
}
function toast(msg,ms=2600){
  const t=$('toast');
  clearTimeout(toast._t); clearTimeout(toast._t2);
  t.classList.remove('hide');
  t.textContent=msg; t.hidden=false;
  toast._t=setTimeout(()=>{
    t.classList.add('hide');
    toast._t2=setTimeout(()=>{ t.hidden=true; t.classList.remove('hide'); },180);
  },ms);
}

// ── TTS (switchable + clone), low-latency ────────────────────────────────────
// A single sequential queue drives the one <audio> element: sentences streamed
// from the brain are spoken in order, no overlap. `speak()` is a convenience alias.
const audio = $('tts-audio');
let _q=[], _qPlaying=false;
function enqueueSpeak(text,opts={}){ if(!speakOn||!text) return; _q.push({text,...opts}); if(!_qPlaying) drainQueue(); }
function speak(text,opts={}){ enqueueSpeak(text,opts); }
// Reply emotion detection (2026-07-23) — the TTS emotion presets (excited/
// warm/gentle/calm/reflective prosody, /api/tts) existed but nothing ever
// actually chose one: every call site below omitted `emotion`, so every
// reply — celebratory or comforting — was spoken in the same flat "warm"
// tone, silently defeating the whole point of having presets. Real signal
// pulled from Sammy's OWN reply text (not the user's message) — her words
// already carry the tone that should shape how she says them.
function detectReplyEmotion(text){
  const t=(text||'').toLowerCase();
  const bangs=(text.match(/!/g)||[]).length;
  // ORDER MATTERS (2026-07-24 audit fix): comfort/calm are checked BEFORE the
  // exclamation-count shortcut. The old code had `|| bangs>=2` in the FIRST
  // (excited) branch, so "I'm so sorry! That's really tough!" (2 exclamation
  // marks) was spoken in the hyped 1.18-rate/+2st excited voice on a
  // condolence — the exact "a friend doesn't sound the same celebrating and
  // comforting" failure the emotion system exists to prevent. Gentle/calm now
  // win over raw punctuation; exclamation marks only imply "excited" when the
  // text isn't clearly comforting.
  if(/\b(i'?m (?:so |really |truly )?sorry|that'?s (?:really |so )?(?:hard|tough|rough)|i know (?:that|it) (?:hurts|sucks)|it'?s okay (?:to|if you)|take (?:your time|it easy)|rest (?:up|now)|i'?m here (?:for you|with you)|that sounds (?:exhausting|draining|painful|awful)|proud of you (?:for|even))\b/.test(t)) return 'gentle';
  if(/\b(take a (?:breath|beat|second)|let'?s slow down|one thing at a time|it'?s going to be (?:okay|fine|alright)|no need to panic|breathe|deep breath|we'?ll figure (?:it|this) out|nothing'?s on fire)\b/.test(t)) return 'calm';
  if(/\b(congrat(?:s|ulations)?|amazing|awesome|incredible|let'?s go|woo+hoo+|nice work|you did it|crushed it|killed it|so proud|fantastic|great news|hell yeah|yess+)\b/.test(t) || bangs>=2) return 'excited';
  if(/\b(remember when|looking back|over the (?:months|years|past)|it'?s been a while since|thinking about how far|come a long way|used to)\b/.test(t)) return 'reflective';
  return 'warm';
}
// Founder's rule: a voice fallback must be TOLD to the user, never silent.
// Found via overnight audit (2026-07-12): clone→Edge and total TTS failure
// were both completely invisible — the user just heard a different voice (or
// nothing) with zero signal. Toast once per queue-drain, not per sentence —
// a whole reply is usually many sentences and re-toasting each one is noise.
let _voiceFallbackToasted=false, _voiceFailToasted=false;
async function fetchTtsBlob(item){
  const {text,fast=false,emotion='warm'}=item;
  try{
    const r=await api('/api/tts',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({text,emotion,voice:selectedVoice,fast: fast||!cloneOn})});
    if(!r.ok) return {ok:false};
    const voiceMode=r.headers?.get?.('X-Sammy-Voice');
    const blob=await r.blob();
    return {ok:true,blob,voiceMode};
  }catch{ return {ok:false,networkError:true}; }
}
async function drainQueue(){
  _qPlaying=true; setOrb('bar-orb','speaking');
  // PIPELINE (2026-07-23): generate the NEXT sentence's audio while the
  // CURRENT one plays, mirroring voice/tts.js's CLI TTSController (which
  // already does this). Before this fix, the web app awaited each sentence
  // fully sequentially — fetch, THEN play, THEN fetch the next — leaving an
  // audible silent gap between every sentence equal to that sentence's TTS
  // generation time (~400-900ms). The CLI voice never had this gap; only the
  // web app did, because it never got the same prefetch pattern.
  let pending = _q.length ? fetchTtsBlob(_q.shift()) : null;
  while(pending){
    const res = await pending;
    pending = _q.length ? fetchTtsBlob(_q.shift()) : null; // kick off the next fetch immediately
    if(res.ok){
      if(res.voiceMode==='fallback' && !_voiceFallbackToasted){ _voiceFallbackToasted=true; toast('Voice clone unavailable right now — using the backup voice instead 🔊',3600); }
      audio.src=URL.createObjectURL(res.blob);
      await new Promise((r)=>{ audio.onended=r; audio.onerror=r; audio.play().catch(r); });
    } else if(!_voiceFailToasted){ _voiceFailToasted=true; toast("Voice's down right now — replying in text only.",3600); }
    // A sentence may have arrived mid-playback after we prefetched nothing.
    if(!pending && _q.length) pending = fetchTtsBlob(_q.shift());
  }
  _qPlaying=false; setOrb('bar-orb','idle');
  // Echo guard (2026-07-24): a short window after Sammy stops talking where the
  // mic is likely still hearing the tail of his own TTS — in AWAKE mode that
  // must not be treated as a command (feedback loop). See micLikelyEcho().
  speakEchoGuardUntil=Date.now()+700;
  // FOLLOW-UP WINDOW (2026-07-22): with wake-word listening on, give a short
  // window right after Sammy finishes talking where the NEXT thing you say
  // doesn't need "Sammy" again. In AWAKE mode this is redundant (already
  // listening for everything) so only open it when ASLEEP.
  if(ambientOn && ambientRec && !awake){ conversationUntil=Date.now()+FOLLOWUP_MS; }
}
function stopSpeak(){ _q=[]; _qPlaying=false; speakEchoGuardUntil=Date.now()+300; try{audio.pause();audio.currentTime=0;}catch{} }

// ═════════════════════ ONBOARDING — Phase 2: Permissions ════════════════════
// Founder Vision rebuild (2026-07-17): sequential, one-at-a-time capability
// requests BEFORE the interview starts — Accessibility, Screen Recording,
// File System explicitly named, each with a plain-language reason, Allow/
// Skip per item, nothing forced. Reuses the SAME onb-card chrome (orb,
// progress bar, onb-body swap) the interview/voice-picker phases already
// use, not a new screen — this file's existing pattern for multi-phase
// onboarding, just one more phase ahead of it.
const PERMISSION_DEFS=[
  {id:'accessibility',label:'Accessibility',desc:"Lets me see and control apps on your screen — type, click, navigate — when you ask me to do something in one."},
  {id:'screen_recording',label:'Screen Recording',desc:"Lets me look at your screen so I can figure out apps and situations I haven't seen before, instead of just guessing."},
  {id:'file_system',label:'File System',desc:"Lets me find and open your files, folders, and projects by name."},
  {id:'microphone',label:'Microphone',desc:"Lets you talk to me instead of typing."},
  {id:'notifications',label:'Notifications',desc:"Lets me remind you about things and alert you when something needs attention."},
  {id:'calendar',label:'Calendar',desc:"Lets me see your schedule so I can help plan around it."},
];
let permIndex=0, permChoices={};

function permStart(){
  permIndex=0; permChoices={};
  $('onb-skip').style.visibility='hidden';
  $('onb-next').style.visibility='hidden';
  renderPermStep();
}
function renderPermStep(){
  const def=PERMISSION_DEFS[permIndex];
  setOrb('onb-orb','idle');
  $('onb-bar').style.width=`${Math.round((permIndex/PERMISSION_DEFS.length)*100)}%`;
  $('onb-question').textContent=def.label;
  $('onb-sub').textContent=def.desc;
  $('onb-body').innerHTML=`<div class="onb-perm-actions"><button id="onb-perm-skip" class="btn-linky">Not now</button><button id="onb-perm-allow" class="btn btn-primary">Allow</button></div>`;
  $('onb-perm-allow').addEventListener('click',()=>permAnswer(true));
  $('onb-perm-skip').addEventListener('click',()=>permAnswer(false));
}
async function permAnswer(allowed){
  permChoices[PERMISSION_DEFS[permIndex].id]=allowed;
  permIndex++;
  if(permIndex>=PERMISSION_DEFS.length){
    try{ await api('/api/onboarding/permissions',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({permissions:permChoices})}); }catch{ /* the interview must still proceed even if this save hiccups */ }
    $('onb-skip').style.visibility='visible';
    $('onb-next').style.visibility='visible';
    onbStart();
    return;
  }
  renderPermStep();
}

// ═════════════════════ ONBOARDING — Phase 4: streamed background scan ═══════
// Founder Vision rebuild (2026-07-17): fires AFTER the interview + voice pick,
// before the dashboard loads. Real per-indexer counts streamed live from
// /api/onboarding/scan (server: entityResolver.js's warmAll(), the SAME
// indexers backgroundRefresh.js already scans periodically) — never a fake
// progress bar. Reuses the onb-card chrome exactly like the permissions
// phase above.
const SCAN_LABELS={app:'Apps & shortcuts',file:'Files & documents',dev:'Projects & repos',bookmark:'Bookmarks',browserdata:'Browser downloads',drive:'Other drives'};
const SCAN_TOTAL_INDEXERS=Object.keys(SCAN_LABELS).length;
function runScan(){
  return new Promise((resolve)=>{
    setOrb('onb-orb','thinking');
    $('onb-skip').style.visibility='hidden';
    $('onb-next').style.visibility='hidden';
    $('onb-question').textContent='Getting to know your machine…';
    $('onb-sub').textContent='Scanning your apps, files, and projects — nothing leaves your machine.';
    $('onb-bar').style.width='0%';
    $('onb-body').innerHTML='<div class="onb-scan-log" id="onb-scan-log"></div>';
    const log=$('onb-scan-log');
    let seen=0, es;
    const finish=(result)=>{ try{es&&es.close();}catch{} $('onb-bar').style.width='100%'; resolve(result||{}); };
    try{
      es=new EventSource('/api/onboarding/scan');
    }catch{ finish({error:true}); return; }
    es.onmessage=(ev)=>{
      let d; try{ d=JSON.parse(ev.data); }catch{ return; }
      if(d.done){ finish(d); return; }
      seen++;
      $('onb-bar').style.width=`${Math.min(100,Math.round((seen/SCAN_TOTAL_INDEXERS)*100))}%`;
      const line=document.createElement('div');
      line.className='onb-scan-line';
      // A "fresh"-skip (already-warm cache) still has a real current count —
      // only a permission-declined skip should read as genuinely excluded.
      line.textContent = d.reason==='permission_declined'
        ? `${SCAN_LABELS[d.id]||d.id} — skipped (permission declined)`
        : `${SCAN_LABELS[d.id]||d.id} — found ${d.count}`;
      log.appendChild(line);
    };
    es.onerror=()=>finish({error:true});
    // Belt-and-suspenders: never let a stalled scan strand the user on this
    // screen forever — the app is still fully usable without a completed
    // scan, so a hard cap just moves on rather than blocking first use.
    setTimeout(()=>finish({timedOut:true}),20000);
  });
}

// ═════════════════════ ONBOARDING — Phase 5: Memory confirmation ════════════
// Founder Vision rebuild (2026-07-17): a clean summary of what the scan
// found, with a real, working per-folder exclusion toggle — every root here
// comes from /api/onboarding/scan-roots (the ACTUAL paths fileIndexer.js/
// driveIndexer.js scan on this machine), never a hardcoded guess. Unchecking
// a root and hitting "Looks good" calls /api/onboarding/exclusions, which
// really re-scans and drops that folder's contents from the index — not a
// cosmetic toggle.
function runMemoryConfirmation(){
  return new Promise(async (resolve)=>{
    setOrb('onb-orb','idle');
    // The persistent #onb-next/#onb-skip already carry onbNext's own click
    // listener from module load — reusing them here would double-fire it.
    // Same safe pattern the permissions phase already uses: hide them, put
    // OWN one-off buttons inside the injected onb-body HTML instead.
    $('onb-skip').style.visibility='hidden';
    $('onb-next').style.visibility='hidden';
    $('onb-question').textContent="Here's what I found";
    $('onb-sub').textContent="Uncheck anything you'd rather I not look at — you can always change this later in Settings.";
    $('onb-bar').style.width='100%';
    let roots=[];
    try{ const r=await(await api('/api/onboarding/scan-roots')).json(); roots=r.roots||[]; }catch{}
    if(!roots.length){ resolve(); return; } // nothing to confirm on this machine — skip straight through
    const body=$('onb-body');
    const rowsHtml=roots.map((r,i)=>`<label class="onb-mem-row"><input type="checkbox" checked id="onb-mem-${i}" data-path="${r.path.replace(/"/g,'&quot;')}"><span>${escapeHtml(r.label)}</span></label>`).join('');
    body.innerHTML=`<div class="onb-mem-list">${rowsHtml}</div><div class="onb-perm-actions"><button id="onb-mem-next" class="btn btn-primary">Looks good →</button></div>`;
    const nextBtn=$('onb-mem-next');
    nextBtn.addEventListener('click',async ()=>{
      nextBtn.disabled=true; nextBtn.textContent='Setting up…';
      const excludeDirs=[...body.querySelectorAll('input[type=checkbox]')].filter(c=>!c.checked).map(c=>c.dataset.path);
      try{ await api('/api/onboarding/exclusions',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({excludeDirs})}); }catch{ /* proceed regardless — this is a refinement, not a blocker */ }
      resolve();
    });
  });
}

// ═════════════════════ ONBOARDING — Phase 6: Live demo ══════════════════════
// Founder Vision rebuild (2026-07-17): guided REAL execution — not a
// scripted/canned response — proving the product instead of describing it.
// Both buttons hit /api/onboarding/demo, which really runs a screen-vision
// call or reads the real most-recent project from the already-scanned
// indexers. "Continue" is always available — this is a demo, not a gate.
function runLiveDemo(){
  return new Promise((resolve)=>{
    setOrb('onb-orb','happy');
    $('onb-skip').style.visibility='hidden';
    $('onb-next').style.visibility='hidden';
    $('onb-question').textContent='Let me show you, not just tell you';
    $('onb-sub').textContent='Two real things I can already do — try them.';
    $('onb-bar').style.width='100%';
    const body=$('onb-body');
    body.innerHTML=`
      <div class="onb-demo-list">
        <div class="onb-demo-row">
          <button id="onb-demo-vision" class="btn-linky">👁️ What's on my screen?</button>
          <div class="onb-demo-result" id="onb-demo-vision-result"></div>
        </div>
        <div class="onb-demo-row">
          <button id="onb-demo-project" class="btn-linky">📁 Find my latest project</button>
          <div class="onb-demo-result" id="onb-demo-project-result"></div>
        </div>
      </div>
      <div class="onb-perm-actions"><button id="onb-demo-continue" class="btn btn-primary">Continue →</button></div>`;
    const runDemo=async (task, btnId, resultId)=>{
      const btn=$(btnId), out=$(resultId);
      btn.disabled=true; out.textContent='Working on it…';
      try{
        const r=await(await api('/api/onboarding/demo',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({task})})).json();
        out.textContent=r.message||(r.ok?'Done.':"Couldn't do that just now.");
      }catch{ out.textContent="Couldn't reach Sammy for that just now."; }
      btn.disabled=false;
    };
    $('onb-demo-vision').addEventListener('click',()=>runDemo('vision','onb-demo-vision','onb-demo-vision-result'));
    $('onb-demo-project').addEventListener('click',()=>runDemo('project','onb-demo-project','onb-demo-project-result'));
    $('onb-demo-continue').addEventListener('click',()=>resolve());
  });
}

// ═════════════════════ ONBOARDING — Phase 7: Knowledge graph ════════════════
// Founder Vision rebuild (2026-07-17): "a pure presentation layer" over data
// /api/onboarding/knowledge-graph already assembled from the real indexers —
// this function only computes a deterministic radial LAYOUT (angles/
// positions) and draws real SVG for it. No node here is invented client-side.
function knowledgeGraphSVG(nodes, edges){
  const W=440,H=440,cx=W/2,cy=H/2;
  const pos={ root:{x:cx,y:cy} };
  const hubs=nodes.filter(n=>n.type==='hub');
  const R1=130;
  hubs.forEach((h,i)=>{
    const a=(i/Math.max(1,hubs.length))*2*Math.PI - Math.PI/2;
    pos[h.id]={x:cx+R1*Math.cos(a), y:cy+R1*Math.sin(a)};
  });
  hubs.forEach((h)=>{
    const children=nodes.filter(n=>edges.some(e=>e.from===h.id && e.to===n.id));
    const hp=pos[h.id];
    const R2=48;
    children.forEach((c,j)=>{
      const a=(j/Math.max(1,children.length))*2*Math.PI;
      pos[c.id]={x:hp.x+R2*Math.cos(a), y:hp.y+R2*Math.sin(a)};
    });
  });
  const lines=edges.map(e=>{
    const a=pos[e.from], b=pos[e.to];
    if(!a||!b) return '';
    return `<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="var(--border-strong)" stroke-width="1"/>`;
  }).join('');
  const dots=nodes.map(n=>{
    const p=pos[n.id]; if(!p) return '';
    const r = n.type==='root' ? 22 : n.type==='hub' ? 15 : 6;
    const fill = n.type==='root' ? 'var(--accent)' : n.type==='hub' ? 'var(--accent-2)' : 'var(--accent-3)';
    const labelY = n.type==='entity' ? p.y+14 : p.y+r+13;
    const fontSize = n.type==='entity' ? 8 : n.type==='root' ? 11 : 9.5;
    const label=String(n.label||'').slice(0, n.type==='entity'?14:20);
    return `<g><circle cx="${p.x}" cy="${p.y}" r="${r}" fill="${fill}" opacity="${n.type==='entity'?0.85:1}"/>`
      + `<text x="${p.x}" y="${labelY}" font-size="${fontSize}" text-anchor="middle" fill="var(--ink-sub)">${label.replace(/[<>&]/g,'')}</text></g>`;
  }).join('');
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" height="340">${lines}${dots}</svg>`;
}

function runKnowledgeGraph(){
  return new Promise(async (resolve)=>{
    setOrb('onb-orb','happy');
    $('onb-skip').style.visibility='hidden';
    $('onb-next').style.visibility='hidden';
    $('onb-question').textContent='This is what I already know';
    $('onb-sub').textContent="Everything you just let me scan, mapped out — it only grows from here.";
    $('onb-bar').style.width='100%';
    const body=$('onb-body');
    let data={nodes:[],edges:[],totalIndexed:0};
    try{ data=await(await api('/api/onboarding/knowledge-graph')).json(); }catch{}
    if(!data.nodes||data.nodes.length<=1){
      body.innerHTML=`<div class="onb-demo-row">Nothing indexed yet — that's okay, I'll build this up as you use me.</div><div class="onb-perm-actions"><button id="onb-graph-continue" class="btn btn-primary">Continue →</button></div>`;
    }else{
      body.innerHTML=knowledgeGraphSVG(data.nodes,data.edges)+`<div class="onb-perm-actions"><button id="onb-graph-continue" class="btn btn-primary">Continue →</button></div>`;
    }
    $('onb-graph-continue').addEventListener('click',()=>resolve());
  });
}

// ═════════════════════ ONBOARDING — adaptive AI interview ════════════════════
// A real ~2-min getting-to-know-you conversation. Every question is generated by
// Sammy's brain from the user's previous answers (server: onboardingEngine.js),
// and structured personality data is pulled from each answer as they go.
let onbHistory=[];      // [{role:'assistant'|'user', content}]
let onbExtract={};      // accumulated structured facts about them
let onbDone=false, onbBusy=false, _finishing=false;

async function onbStart(){
  onbHistory=[]; onbExtract={}; onbDone=false; _finishing=false;
  $('onb-sub').textContent=''; $('onb-body').innerHTML=''; $('onb-question').textContent='…';
  await onbAsk();
}

async function onbAsk(){
  onbBusy=true; setOrb('onb-orb','thinking');
  let step;
  try{ step=await(await api('/api/onboarding/reply',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({history:onbHistory})})).json(); }
  catch{ step={say:"Tell me a bit more about you?",extract:{},done:false,progress:0.5}; }
  for(const k in (step.extract||{})){ const v=step.extract[k]; if(v && String(v).toLowerCase()!=='null' && String(v).trim()) onbExtract[k]=v; }
  onbHistory.push({role:'assistant',content:step.say});
  onbDone=!!step.done;
  renderOnb(step);
  onbBusy=false;
}

function renderOnb(step){
  setOrb('onb-orb','happy');
  $('onb-bar').style.width=`${Math.round((step.progress||0)*100)}%`;
  $('onb-question').textContent=step.say;
  if(step.say) speak(step.say,{fast:true});
  // Found dead (overnight audit 2026-07-13): this was ALWAYS hidden with no
  // click handler anywhere — a permanently invisible, non-functional "skip"
  // promise. Now genuinely works: visible during the Q&A steps (not on the
  // final voice-picker screen, which already has its own Finish button),
  // jumps straight to finishOnboarding() with whatever's been gathered so
  // far — /api/onboarding/save handles partial/empty fields fine.
  $('onb-skip').style.visibility = onbDone ? 'hidden' : 'visible';
  const body=$('onb-body');
  if(onbDone){
    $('onb-bar').style.width='100%';
    $('onb-sub').textContent='Last thing — pick my voice (tap one to hear it).';
    body.innerHTML='<div class="onb-voices" id="onb-voices"></div>';
    loadVoicePicker($('onb-voices'), true);
    $('onb-next').textContent='Finish ✨';
  }else{
    $('onb-sub').textContent='Answer in your own words — I adapt to you.';
    body.innerHTML=`<div class="onb-input-row"><input id="onb-input" type="text" autocomplete="off" placeholder="type your answer…"><button id="onb-mic" class="icon-btn" title="Speak"><svg viewBox="0 0 24 24"><use href="#i-mic"/></svg></button></div>`;
    const inp=$('onb-input'); inp.focus();
    inp.addEventListener('keydown',(e)=>{ if(e.key==='Enter'){e.preventDefault();onbNext();}});
    $('onb-mic').addEventListener('click',()=>micToInput(inp));
    $('onb-next').textContent='Next →';
  }
}

async function onbNext(){
  if(onbBusy) return;
  if(onbDone){ finishOnboarding(); return; }
  const v=($('onb-input')?.value||'').trim();
  if(!v){ $('onb-sub').textContent="Tell me a little — even a few words 🙂"; $('onb-input')?.focus(); return; }
  onbHistory.push({role:'user',content:v});
  $('onb-question').textContent='…'; $('onb-body').innerHTML='';
  await onbAsk();
}
$('onb-next').addEventListener('click',onbNext);
$('onb-skip').addEventListener('click',()=>{ if(onbBusy||onbDone) return; finishOnboarding(); });

async function finishOnboarding(){
  if(_finishing) return; _finishing=true;
  $('chat').innerHTML='';
  $('onb-bar').style.width='100%'; setOrb('onb-orb','thinking'); $('onb-question').textContent='Setting you up…'; $('onb-sub').textContent=''; $('onb-body').innerHTML='';
  try{
    if(selectedVoice) api('/api/voice/select',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({voice:selectedVoice})}).catch(()=>{});
    const r=await api('/api/onboarding/save',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(onbExtract)});
    const d=await r.json();
    PROFILE=d.profile||{}; COMPANION=PROFILE.companion_name||'Sammy';
    await runScan();
    await runMemoryConfirmation();
    await runLiveDemo();
    await runKnowledgeGraph();
    $('onboarding').hidden=true; $('app').hidden=false;
    const greet=d.greeting||`Alright ${PROFILE.name||'friend'} — I'm yours now.`;
    addBubble('sammy',greet); speak(greet,{fast:true});
    initApp();
  }catch{ toast("Couldn't save — but let's continue."); $('onboarding').hidden=true; $('app').hidden=false; initApp(); }
}

// ═════════════════════ CHAT HISTORY PERSISTENCE ═════════════════════════════
// `history` used to be memory-only — any reload wiped it, so Sammy would
// honestly (but jarringly) say "I'm not retaining past conversations, each
// time is a new session." Persisting to localStorage + re-rendering the
// bubbles on load fixes the actual gap instead of just explaining it away.
const HISTORY_KEY='sammy-chat-history-v1';
function saveHistory(){ try{ localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(-20))); }catch{} }
function loadHistory(){ try{ const raw=localStorage.getItem(HISTORY_KEY); const arr=JSON.parse(raw||'[]'); return Array.isArray(arr)?arr:[]; }catch{ return []; } }
function restoreHistoryUI(){
  const saved=loadHistory(); if(!saved.length) return;
  history=saved;
  // turn.at may be missing on history saved before this fix — falls back to
  // "now" for those old entries only (no worse than before), while every
  // turn saved from here on carries its own real timestamp.
  for(const turn of saved){ addBubble(turn.role==='user'?'you':'sammy', turn.content, '', turn.at); }
}

// ═════════════════════ CHAT (streaming, low-latency) ════════════════════════
// Timestamp on every bubble (founder request, 2026-07-20 — "add it so I can
// show u how many sec and min it was taking really"): with a real HH:MM:SS on
// both the sent message and the reply, real latency is something you can
// point at, not something you have to argue about from memory.
function timeNow(at){
  // Real bug found live (2026-08-10, a pasted transcript where ~13 messages
  // in a row all showed the IDENTICAL timestamp): restoreHistoryUI() below
  // replays every saved turn through addBubble() on page load, and addBubble
  // always called timeNow() with no arguments — stamping every RESTORED
  // message with the CURRENT wall-clock time at reload, not when it actually
  // happened. `at` (epoch ms) lets a caller stamp a bubble with its real,
  // saved time; omitting it keeps the old "now" behavior for a fresh message.
  const d=at?new Date(at):new Date();
  return d.toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
}
function addBubble(who,text='',cls='',at){
  const b=document.createElement('div'); b.className=`bubble ${who}${cls?' '+cls:''}`;
  b.innerHTML=`<span class="tag">${who==='you'?'you':COMPANION}</span><span class="txt"></span><span class="ts">${timeNow(at)}</span>`;
  b.querySelector('.txt').textContent=text;
  $('chat').appendChild(b); $('chat').scrollTop=$('chat').scrollHeight;
  return b.querySelector('.txt');
}
function showTyping(){ const b=document.createElement('div'); b.className='bubble sammy'; b.id='typing';
  b.innerHTML=`<span class="tag">${COMPANION}</span>`;
  b.appendChild(heartbeatEl('thinking','hb-typing'));   // signature pulse instead of dots
  $('chat').appendChild(b); $('chat').scrollTop=$('chat').scrollHeight; }
function killTyping(){ $('typing')?.remove(); }



// ── V3 MISSION PANEL ────────────────────────────────────────────────────────
// Real-time visualization of the V3 agent loop's progress. Shows each state
// transition (thinking → planning → acting → verifying) and each tool call
// as it happens, with verification badges.
let v3MissionActive = false;
let v3MissionEl = null;
let v3StepsEl = null;
let v3StateEl = null;
let v3ReportEl = null;
let v3StopBtn = null;
let v3MissionId = null;
let v3MissionT0 = 0;
const V3_STATE_TEXT = {
  understanding: '🧠 Understanding your request…',
  planning: '📋 Planning the approach…',
  acting: '⚡ Executing…',
  observing: '👁️ Observing the result…',
  verifying: '✅ Verifying it worked…',
  recovering: '🔄 Recovering from a failure…',
  awaiting_confirmation: '⏸️ Waiting for your confirmation…',
  completed: '✅ Completed',
  failed: '❌ Failed',
  cancelled: '⏹️ Stopped',
};
const V3_TOOL_NAMES = {
  browser_open: '🌐 Opening browser',
  browser_search: '🔍 Searching the web',
  browser_open_result: '📖 Opening result',
  browser_navigate: '🌐 Navigating to URL',
  browser_read_page: '📄 Reading page',
  browser_click: '👆 Clicking',
  browser_type: '⌨️ Typing',
  browser_back: '⬅️ Going back',
  browser_extract: '📋 Extracting content',
  browser_tabs: '📑 Listing tabs',
  research_topic: '🔬 Researching',
  computer_open_app: '💻 Opening app',
  computer_list_windows: '🪟 Listing windows',
  computer_focus_window: '🪟 Focusing window',
  computer_look_at_screen: '👁️ Looking at screen',
  memory_remember: '🧠 Remembering',
  memory_recall: '🧠 Recalling',
  file_list: '📁 Listing files',
  file_read: '📄 Reading file',
  file_write: '📝 Writing file',
  file_search: '🔍 Searching files',
  execute_command: '💻 Running command',
  write_code: '💻 Writing code',
  file_delete: '🗑️ Deleting file',
  finish: '🏁 Finishing',
};

function createV3Panel(goal) {
  const el = document.createElement('div');
  el.className = 'bubble sammy v3-mission';
  el.innerHTML = `
    <span class="tag">Sammy</span>
    <div class="v3-panel">
      <div class="v3-goal-row">
        <div class="v3-goal"></div>
        <button class="v3-stop-btn" title="Stop mission">⏹ Stop</button>
      </div>
      <div class="v3-state"></div>
      <div class="v3-steps"></div>
      <div class="v3-report"></div>
    </div>
  `;
  el.querySelector('.v3-goal').textContent = '🎯 ' + goal;
  v3StepsEl = el.querySelector('.v3-steps');
  v3StateEl = el.querySelector('.v3-state');
  v3ReportEl = el.querySelector('.v3-report');
  v3StopBtn = el.querySelector('.v3-stop-btn');
  v3ReportEl.hidden = true;
  v3MissionT0 = Date.now();
  v3MissionId = null;

  // Wire stop button
  v3StopBtn.addEventListener('click', async () => {
    if (!v3MissionId) return;
    v3StopBtn.disabled = true;
    v3StopBtn.textContent = '⏹ Stopping…';
    try {
      await fetch('/api/v3/mission/' + v3MissionId + '/cancel', { method: 'POST' });
    } catch { /* best effort */ }
  });

  return el;
}

function handleV3Event(ev) {
  if (!v3MissionEl) return;
  if (ev.type === 'v3') {
    // Track mission ID for stop button
    if (ev.missionId && !v3MissionId) {
      v3MissionId = ev.missionId;
    }
    handleV3MissionEvent(ev);
  }
}

function handleV3MissionEvent(ev) {
  if (!v3StepsEl) return;
  switch (ev.type) {
    case 'state':
      if (ev.state && v3StateEl) {
        v3StateEl.textContent = V3_STATE_TEXT[ev.state] || ev.state;
        if (ev.state === 'recovering') v3StateEl.className = 'v3-state v3-recovering';
        else if (ev.state === 'failed') v3StateEl.className = 'v3-state v3-failed';
        else v3StateEl.className = 'v3-state';
      }
      // Hide stop button when mission ends
      if (ev.state === 'completed' || ev.state === 'failed' || ev.state === 'cancelled') {
        if (v3StopBtn) v3StopBtn.hidden = true;
      }
      break;
    case 'step_started': {
      const toolLabel = V3_TOOL_NAMES[ev.tool] || ev.tool;
      const argsStr = ev.args ? JSON.stringify(ev.args).slice(0, 80) : '';
      const row = document.createElement('div');
      row.className = 'v3-step';
      row.id = 'v3-step-' + ev.step;
      row.innerHTML = '<span class="v3-step-badge v3-running">…</span><span class="v3-step-tool">' + toolLabel + '</span><span class="v3-step-args">' + argsStr + '</span>';
      v3StepsEl.appendChild(row);
      $('chat').scrollTop = $('chat').scrollHeight;
      break;
    }
    case 'step_finished': {
      const row = $('v3-step-' + ev.step);
      if (!row) break;
      const badge = row.querySelector('.v3-step-badge');
      if (ev.status === 'failed') {
        badge.className = 'v3-step-badge v3-failed';
        badge.textContent = '✗';
      } else if (ev.verification === 'verified') {
        badge.className = 'v3-step-badge v3-verified';
        badge.textContent = '✓';
      } else if (ev.verification === 'unverified') {
        badge.className = 'v3-step-badge v3-unverified';
        badge.textContent = '?';
      } else {
        badge.className = 'v3-step-badge v3-unknown';
        badge.textContent = '…';
      }
      if (ev.evidence) {
        const evEl = document.createElement('span');
        evEl.className = 'v3-step-evidence';
        evEl.textContent = ev.evidence;
        row.appendChild(evEl);
      }
      if (ev.error) {
        const errEl = document.createElement('span');
        errEl.className = 'v3-step-error';
        errEl.textContent = ev.error;
        row.appendChild(errEl);
      }
      if (ev.uiResult && ev.uiResult.sources) {
        const srcEl = document.createElement('div');
        srcEl.className = 'v3-sources';
        for (const src of ev.uiResult.sources) {
          const freshness = src.freshness === 'current' ? '🟢' : src.freshness === 'recent' ? '🟡' : src.freshness === 'stale' ? '🔴' : '⚪';
          const srcRow = document.createElement('div');
          srcRow.className = 'v3-source';
          srcRow.innerHTML = '<span>' + freshness + '</span><span class="v3-source-title">' + (src.title || '(untitled)') + '</span><span class="v3-source-date">' + (src.publishedDate || '') + '</span>';
          srcEl.appendChild(srcRow);
        }
        row.appendChild(srcEl);
      }
      $('chat').scrollTop = $('chat').scrollHeight;
      break;
    }
    case 'recovering': {
      if (v3StateEl) v3StateEl.textContent = '🔄 Recovering: ' + ev.tool + ' failed, trying another way…';
      break;
    }
    case 'injection_detected': {
      if (v3StateEl) v3StateEl.textContent = '🛡️ A page tried to give me instructions — ignoring it';
      break;
    }
    case 'model_failed': {
      if (v3StateEl) v3StateEl.textContent = '⚠️ Model unavailable: ' + (ev.error || 'unknown');
      break;
    }
  }
}

function finishV3Panel(ev) {
  if (!v3ReportEl || !v3MissionEl) return;
  v3ReportEl.hidden = false;
  if (v3StopBtn) v3StopBtn.hidden = true;
  const verified = (ev.steps || []).filter(function(s) { return s.verification === 'verified'; }).length;
  const total = ev.steps ? ev.steps.length : 0;
  const succeeded = ev.succeeded;
  v3ReportEl.className = 'v3-report ' + (succeeded ? 'v3-report-success' : 'v3-report-fail');
  var elapsed = Math.round((Date.now() - v3MissionT0) / 1000);
  v3ReportEl.innerHTML =
    '<div class="v3-report-title">' + (succeeded ? '✅ Mission Complete' : ev.state === 'cancelled' ? '⏹️ Stopped' : '❌ Mission Failed') + '</div>' +
    '<div class="v3-report-summary">' + (ev.summary || '(no summary)') + '</div>' +
    '<div class="v3-report-meta">' + total + ' steps · ' + verified + ' verified · ' + elapsed + 's</div>';
  // Speak the summary
  if (ev.summary) enqueueSpeak(ev.summary, { emotion: succeeded ? 'excited' : 'calm' });
  // Update history
  history.push({ role: 'assistant', content: ev.summary || 'Mission completed.', at: Date.now() });
  saveHistory();
  $('chat').scrollTop = $('chat').scrollHeight;
}

let sending=false;
// Found live (2026-07-29 UX audit): this fetch had NO client-side timeout at
// all — if the server ever hung (crash mid-request, a stuck connection, the
// process wedged before it could even start streaming), "Thinking…"/the
// typing indicator just sat there forever with zero feedback, the exact
// "unclear loading state with no timeout/error shown" pattern from the
// server-crash investigations. Mirrors core/ai.js's own makeAborter()
// idle+hard-cap shape so the UI can never get stuck silently: an idle timer
// that resets on every chunk actually received (so a normal, slow-but-alive
// stream is never cut off), plus an absolute hard cap above the server's own
// 45s per-attempt ceiling to allow for its real multi-provider fallback chain.
// CHAT_HARD_MS raised 90000->240000 (2026-07-29, docs/sammy-build/49, strict
// adversarial pass): this 90s figure was picked against ordinary chat/tool-
// call latency (core/ai.js's 45s per-attempt cap) with no knowledge of deep
// research's own real, measured latency profile — docs/sammy-build/44 §2d
// documented a REAL, live deep-research call that took 201 seconds under a
// genuine DDG degradation and still finished honestly (no fabrication, just
// slow). A hard 90s ceiling on ALL streamed chat responses — deep research
// included, since it shares this same SSE code path — would have silently
// killed that exact real, working request at 90s, well before it could
// finish, wasting the search/LLM cost already spent and confusingly telling
// the user to "try again" (which would spend it again). Server-side
// (server.js's withSseKeepalive) now also keeps the 20s IDLE timer from
// tripping mid-multiSearch(); this hard-cap raise separately covers the
// case where the connection legitimately stays alive and productive but
// simply needs more than 90s end to end. 240s gives real margin above the
// documented 201s worst case without being unbounded — a truly wedged
// connection is still caught, just at a larger, evidence-based ceiling
// instead of one picked blind. Applies to every streamed chat response
// (not just deep research), which is a deliberate, low-risk side benefit
// for the vision loop's own occasionally-many-step goals too.
const CHAT_IDLE_MS=20000, CHAT_HARD_MS=240000;
async function send(text){
  text=(text||'').trim(); if(!text) return;
  // Round-2 live transcript (docs/sammy-build/51): rapid back-to-back sends
  // (typing/voice fired several times before the first reply landed) were
  // silently dropped right here with ZERO feedback — no bubble, no toast,
  // nothing — because this guard used to `return` before addBubble ever ran.
  // Investigated live: this IS the in-flight debounce working as intended
  // (never queue/fire two chat requests at once — the backend and voice
  // pipeline aren't built for that), but silently eating a message the user
  // visibly typed/spoke is a real friendliness gap even though it's not a
  // correctness bug. Now at least tells the user their message didn't go
  // through, instead of leaving them wondering why Sammy never replied.
  if(sending){ toast("Still working on your last message — one sec…"); return; }
  sending=true; addBubble('you',text); $('msg').value='';
  history.push({role:'user',content:text,at:Date.now()}); history=history.slice(-20); saveHistory();
  setOrb('bar-orb','thinking'); setStatus('thinking…'); showTyping(); stopSpeak();

  const ac=new AbortController();
  let idleTimer=setTimeout(()=>ac.abort(),CHAT_IDLE_MS);
  const hardTimer=setTimeout(()=>ac.abort(),CHAT_HARD_MS);
  const resetIdle=()=>{ clearTimeout(idleTimer); idleTimer=setTimeout(()=>ac.abort(),CHAT_IDLE_MS); };
  const clearChatTimers=()=>{ clearTimeout(idleTimer); clearTimeout(hardTimer); };

  try{
    const r=await api('/api/chat?stream=1',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({message:text,history:history.slice(0,-1),stream:true}),signal:ac.signal});
    resetIdle();
    const ct=r.headers.get('content-type')||'';
    // HANDS / briefing / clarify come back as JSON; brain streams SSE.
    if(ct.includes('application/json')){
      const d=await r.json(); killTyping();
      const msg=d.message||d.reply||'…';
      const bubbleTxt=addBubble('sammy',msg, d.source==='hands'?'hands':'');
      // Honest-verifier badge (P0.7): only ever rendered when the mission
      // record itself says every completed goal was independently verified
      // (d.evidence comes straight from summarizeGoalGraphState() server-side,
      // never guessed here) — a mission that finished with unverified or
      // failed goals gets no badge at all, same "absence is the honest
      // signal" rule the rest of this app already uses for empty states.
      if(d.evidence && d.evidence.total>0 && d.evidence.phase==='complete' && d.evidence.unverifiedCount===0 && d.evidence.failedCount===0){
        const bubble=bubbleTxt.closest('.bubble');
        if(bubble){
          const eb=document.createElement('span'); eb.className='evidence-badge'; eb.textContent=`✓ Verified ${d.evidence.doneCount}/${d.evidence.total}`;
          bubble.insertBefore(eb, bubbleTxt);
        }
      }
      // Priority item #8 (2026-08-14): a compound request's real per-step
      // results (server.js's runSteps()/executeOneStep() already return
      // { id, ok, message } per step) existed in every API response but was
      // silently discarded here — the user only ever saw the one final
      // summary line, never which of several requested things actually
      // happened vs. failed. "ask -> doing -> progress -> evidence" was true
      // on the backend and invisible on the frontend. Only rendered for a
      // REAL compound request (>=2 steps) — a single-action reply stays
      // exactly as before, zero visual change for the overwhelming majority
      // of turns.
      if(Array.isArray(d.results) && d.results.length>=2){
        const bubble=bubbleTxt.closest('.bubble');
        if(bubble){
          const list=document.createElement('div'); list.className='step-breakdown';
          for(const step of d.results){
            const row=document.createElement('div'); row.className='step-row'+(step.ok?'':' step-failed');
            row.innerHTML=`<span class="step-icon">${step.ok?'✓':'✗'}</span><span class="step-msg"></span>`;
            row.querySelector('.step-msg').textContent=step.message||step.id||'';
            list.appendChild(row);
          }
          bubble.insertBefore(list, bubbleTxt.nextSibling);
        }
      }
      history.push({role:'assistant',content:msg,at:Date.now()}); saveHistory();
      speak(msg,{fast:true,emotion:detectReplyEmotion(msg)});
      afterReply(); clearChatTimers();
      // if a real device action ran, refresh the side panels
      if(d.source==='hands') { loadSchedule(); }
      return;
    }
    // SSE stream — render tokens as they land (low latency), speaking each
    // finished sentence as it completes so voice keeps pace AND is complete.
    killTyping(); hbGlobal('speaking'); // answer is landing — strong spikes
    const txt=addBubble('sammy',''); let full=''; let spokenUpto=0;
    const reader=r.body.getReader(); const dec=new TextDecoder(); let buf='';
    const speakReady=()=>{ // speak any complete sentence(s) we haven't voiced yet
      const m=full.slice(spokenUpto).match(/^([\s\S]*?[.!?])(\s|$)/);
      if(m && (full.length-spokenUpto>14)){ const chunk=full.slice(spokenUpto,spokenUpto+m[1].length).trim(); spokenUpto+=m[1].length; if(chunk) enqueueSpeak(chunk,{emotion:detectReplyEmotion(full)}); }
    };
    while(true){
      const {value,done}=await reader.read(); if(done) break;
      resetIdle(); // real data just arrived — this stream is alive, push the idle deadline back out
      buf+=dec.decode(value,{stream:true}); let nl;
      while((nl=buf.indexOf('\n'))>=0){
        const line=buf.slice(0,nl).trim(); buf=buf.slice(nl+1);
        if(!line.startsWith('data:')) continue;
        const data=line.slice(5).trim(); if(data==='[DONE]') continue;
        try{ const j=JSON.parse(data);
          if(j.step){ showLiveStatus(j.step); continue; } // live tool-trace only — never enters the chat bubble
          if(j.token){ full+=j.token; txt.textContent=full; $('chat').scrollTop=$('chat').scrollHeight; speakReady(); }
          if(j.done){
            hideLiveStatus();
            setStatus(j.source==='ratelimited'?'running a bit slow':'ready');
            // Founder autonomy directive (2026-07-17): a user must clearly
            // FEEL the difference between a normal answer, research, and deep
            // research — source is only known once streaming completes, so
            // the badge/border is applied retroactively onto the bubble that
            // was already streaming (same "hands" tag pattern already used
            // for real device actions, just two more source values).
            const badge={'mind-research':'🔍 Research','mind-deepresearch':'🔬 Deep Research'}[j.source];
            if(badge){
              const bubble=txt.closest('.bubble');
              if(bubble){
                bubble.classList.add(j.source==='mind-research'?'research':'deepresearch');
                const b=document.createElement('span'); b.className='research-badge'; b.textContent=badge;
                bubble.insertBefore(b, txt);
              }
            }
          }
          // ── V3 MISSION EVENTS ────────────────────────────────────────────────
          // The V3 agent loop emits structured events through the same SSE stream.
          // We detect them by type and render a real-time mission panel.
          if(j.type==='v3_start' && j.goal){
            // A V3 mission just started. Show a mission panel in the chat.
            v3MissionActive=true;
            v3MissionEl=createV3Panel(j.goal);
            $('chat').appendChild(v3MissionEl);
            $('chat').scrollTop=$('chat').scrollHeight;
            showLiveStatus('Starting mission…');
            continue;
          }
          if(j.type==='v3' && v3MissionActive){
            // V3 mission event — update the panel
            handleV3Event(j);
            continue;
          }
          if(j.type==='v3_done' && v3MissionActive){
            // Mission finished — show the report
            v3MissionActive=false;
            finishV3Panel(j);
            hideLiveStatus();
            setStatus('ready');
            continue;
          }
          if(j.type==='v3_error' && v3MissionActive){
            v3MissionActive=false;
            finishV3Panel({succeeded:false,summary:'Mission failed: '+(j.error||'unknown error')});
            hideLiveStatus();
            setStatus('ready');
            continue;
          }
        }catch{}
      }
    }
    full=full.trim()||'…'; txt.textContent=full;
    history.push({role:'assistant',content:full,at:Date.now()}); saveHistory();
    const tail=full.slice(spokenUpto).trim(); if(tail) enqueueSpeak(tail,{emotion:detectReplyEmotion(full)}); // speak the remainder
    afterReply(); clearChatTimers();
  }catch(e){
    clearChatTimers(); killTyping(); hideLiveStatus(); // never leave a stale "Sammy is doing X" up after a failed/aborted stream
    // A real abort (our own idle/hard-cap timers) reads differently from a
    // normal network hiccup — say so honestly instead of the generic line,
    // so a genuinely stuck request never just looks like "Thinking…" forever.
    const msg = e?.name==='AbortError'
      ? "That's taking way longer than it should — something's stuck. Try again?"
      : "My connection hiccuped — say that again?";
    addBubble('sammy',msg); afterReply();
  }
}
function afterReply(){ sending=false; setOrb('bar-orb','idle'); setStatus('ready'); scheduleAutoBackup(); }

// ═════════════════════ VOICE (mic → STT) ════════════════════════════════════
let mediaRec=null, chunks=[];

// Real voice-activity auto-stop (2026-07-22, founder: "it was like turn mic
// on and off, not like auto detect — we need speak"). Before this, the web
// app's mic was a manual click-to-start/click-to-stop toggle — the ONLY
// voice input path Sammy actually has for the dashboard (voice/recorder.js's
// recordAmbient() already does real auto-stop-on-silence, but that's the
// server-side/CLI mic path via Windows MCI — a completely different capture
// mechanism from this browser getUserMedia/MediaRecorder path, so it never
// helped here). Same discipline as recordAmbient(): once real speech is
// heard, a stretch of trailing silence ends the recording automatically —
// "just speak" instead of hunting for a second click. Manual click-to-stop
// still works too (overrides/ends it early any time).
let vadRAF=null, vadCtx=null;
function startVAD(stream){
  try{
    const Ctx=window.AudioContext||window.webkitAudioContext;
    if(!Ctx) return;
    vadCtx=new Ctx();
    const src=vadCtx.createMediaStreamSource(stream);
    const analyser=vadCtx.createAnalyser(); analyser.fftSize=2048;
    src.connect(analyser);
    const data=new Uint8Array(analyser.fftSize);
    let spoke=false, silenceStartAt=0;
    const SPEECH_RMS=18;     // time-domain RMS (0-128 scale) that counts as real speech, not room noise
    const SILENCE_MS=1200;   // trailing silence before auto-stop, once speech was actually heard
    const MAX_MS=15000;      // hard ceiling even if speech never stops/VAD never fires
    const startedAt=Date.now();
    const tick=()=>{
      if(!mediaRec||mediaRec.state!=='recording'){ vadRAF=null; return; }
      analyser.getByteTimeDomainData(data);
      let sum=0; for(let i=0;i<data.length;i++){ const v=data[i]-128; sum+=v*v; }
      const rms=Math.sqrt(sum/data.length);
      const now=Date.now();
      if(rms>SPEECH_RMS){ spoke=true; silenceStartAt=0; }
      else if(spoke){ if(!silenceStartAt) silenceStartAt=now; else if(now-silenceStartAt>=SILENCE_MS){ mediaRec.stop(); return; } }
      if(now-startedAt>=MAX_MS){ mediaRec.stop(); return; }
      vadRAF=requestAnimationFrame(tick);
    };
    vadRAF=requestAnimationFrame(tick);
  }catch{ /* VAD is best-effort — manual click-to-stop below still always works */ }
}
function stopVAD(){
  if(vadRAF) cancelAnimationFrame(vadRAF); vadRAF=null;
  try{ vadCtx?.close(); }catch{}
  vadCtx=null;
}

async function recordOnce(onText,orbId='bar-orb',onStop){
  try{
    // echoCancellation kills the "Sammy hears his own voice from the speakers"
    // loop; noiseSuppression + autoGainControl pull a quiet/distant voice out of
    // room noise (fan, traffic) before it ever reaches Whisper.
    const stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
    mediaRec=new MediaRecorder(stream); chunks=[];
    mediaRec.ondataavailable=(e)=>{ if(e.data.size) chunks.push(e.data); };
    mediaRec.onstop=async()=>{
      stopVAD();
      stream.getTracks().forEach(t=>t.stop());
      const blob=new Blob(chunks,{type:mediaRec.mimeType||'audio/webm'});
      const b64=await blobToB64(blob); setStatus('hearing you…');
      try{ const r=await api('/api/stt',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({audio:b64,mimeType:blob.type})});
        const d=await r.json(); const txt=(d.text||'').trim();
        if(txt) onText(txt); else toast("Didn't catch that.");
      }catch{ toast('Transcription failed.'); } finally{ setStatus('ready'); setOrb(orbId,'idle'); onStop?.(); }
    };
    setOrb(orbId,'listening'); setStatus('listening…'); mediaRec.start();
    startVAD(stream);
    return true;
  }catch{ toast('Mic blocked — allow microphone access.'); return false; }
}
function blobToB64(b){ return new Promise(res=>{ const r=new FileReader(); r.onloadend=()=>res(String(r.result).split(',')[1]); r.readAsDataURL(b); }); }

// Click to start; then either just STOP TALKING (auto-detected above) or
// click again to force an early stop. UI state resets on EVERY real stop
// (found live: the old version only reset micActive/the button's "rec" class
// inside onText, so a stop with no transcribable text — increasingly common
// now that silence can end things automatically — left the mic button stuck
// showing "recording" until another click).
let micActive=false;
async function toggleMic(btn,onText,orbId){
  if(micActive){ micActive=false; btn.classList.remove('rec'); mediaRec?.state==='recording'&&mediaRec.stop(); return; }
  const resetUI=()=>{ micActive=false; btn.classList.remove('rec'); };
  const ok=await recordOnce(onText, orbId, resetUI);
  if(ok){ micActive=true; btn.classList.add('rec'); }
}
async function micToInput(inp){
  const fakeBtn={classList:{add(){},remove(){}}};
  await recordOnce((t)=>{ inp.value=t; }, 'onb-orb');
}

// ═════════════════ AMBIENT WAKE WORD ("Sammy") ══════════════════════════════
// Founder feedback (2026-07-22): "I need to press mic... not like that man,
// 24/7 listen — when user says 'hi sammy' or anything with sammy in it,
// Sammy should wake up and listen." Two different recognizers doing two
// different jobs, on purpose:
//   1. The browser's OWN free SpeechRecognition (webkitSpeechRecognition) runs
//      continuously in the background, ONLY to catch the word "sammy" — ₹0,
//      no Whisper quota spent listening to a room full of ordinary
//      conversation that was never meant for Sammy at all.
//   2. Once "sammy" is heard, the REAL command still goes through the exact
//      same accurate Whisper pipeline (recordOnce, with the voice-activity
//      auto-stop already built) — the free recognizer only ever decides
//      WHEN to listen, never what was actually said.
// Honest tradeoff, not hidden: a true wake-word system transcribes everything
// in earshot to find the trigger word, the same way "Hey Siri"/"Alexa" do —
// this is why it's an explicit opt-in toggle (Settings → Voice), not silently
// always-on, and the toggle's own label always shows on/off at a glance.
let ambientOn=false, ambientRec=null, ambientRestartTimer=null;
let ambientFailStreak=0, ambientStartedAt=0;
const AMBIENT_KEY='sammy-ambient-on';
// WATCHDOG (2026-08-01): every lifecycle path above (onend/onerror → restart
// timer) assumes Chrome always eventually fires SOME event on the recognizer.
// It's a documented real-world Web Speech API failure mode that it sometimes
// doesn't — the object goes silently "zombie" (no onresult/onerror/onend ever
// again) after things like a laptop sleep/resume cycle, an audio-device
// change, or just a long continuous-mode run, and every restart path here is
// gated on an event that will never come. That's exactly the "founder has to
// manually re-toggle it" failure the whole rewrite above was fighting — this
// closes the one remaining path event-driven recovery can't reach. Heartbeat
// is touched on every real lifecycle event (start/result/error/end); if
// ambientOn has been true for longer than the stale window with NO heartbeat
// at all, the recognizer is presumed dead and force-recreated. Cheap to be
// wrong about — recreating a recognizer that was actually fine just costs one
// object churn, not a dropped wake word.
let ambientLastHeartbeatAt=0;
const AMBIENT_STALE_MS=120000; // 2min — well under any real silent-room session length
// Follow-up window (see drainQueue's end) — 0 means closed/consumed.
let conversationUntil=0;
const FOLLOWUP_MS=7000;

// ── SLEEP/WAKE CONVERSATION STATE (2026-07-24, founder: "listen 24/7 when
// wake word heard, and when told 'bye' go back to sleep; 'hi sammy' wakes it
// again, stays awake until he leaves") ─────────────────────────────────────
// ASLEEP (awake=false): the ambient recognizer runs 24/7 but ONLY a wake word
// ("sammy"/"hi sammy"/any phrase with sammy) does anything — every other
// utterance is ignored. On a wake word → AWAKE.
// AWAKE (awake=true): a true conversation — EVERY utterance is a command, no
// "sammy" prefix needed, continuously, until a sleep phrase ("bye", "go to
// sleep", "that's all", "stop listening"…) drops it back to ASLEEP. The wake
// word wakes it again. This is a persistent state, NOT the old 7s follow-up
// timeout — it stays awake as long as you're talking to it.
let awake=false;
// Echo guard: while Sammy is speaking (or just after), mic input is almost
// certainly Sammy's own TTS bleeding back in — in AWAKE mode that would form a
// feedback loop (Sammy hears himself → treats it as a command → replies →
// hears that…). Suppress command-handling during that window. Barge-in
// (onspeechstart→stopSpeak) still lets the user cut Sammy off deliberately.
let speakEchoGuardUntil=0;
function micLikelyEcho(){ return _qPlaying || Date.now() < speakEchoGuardUntil; }
// Phrases that put Sammy back to sleep. Kept tight and direct-address so
// ordinary conversation doesn't accidentally trip it.
const SLEEP_RE=/\b(?:bye(?:\s+sammy)?|goodbye|good\s?night|go\s+to\s+sleep|sleep\s+now|go\s+sleep|that'?s\s+all|stop\s+listening|that\s+is\s+all|i'?m\s+done|we'?re\s+done|dismiss|sammy\s+stop|stop\s+sammy|nap\s+time)\b/i;
function isSleepPhrase(t){ const s=String(t||'').trim(); return s.length<40 && SLEEP_RE.test(s); }

// Founder feedback round 2 (2026-07-22): "many problems, delay and
// execution... it was just not listening full even I kept it on... not
// working full time and background." Chrome's continuous SpeechRecognition
// is well-documented as flaky on its own terms — it silently ends (engine
// timeout, a backgrounded/hidden tab getting throttled, a transient network
// hiccup since Chrome's recognizer is cloud-based, not local) and the
// previous version's fix for that (a flat 300ms restart) had no way to tell
// "normal end, just restart" apart from "this is actually broken and
// hammering in a loop", and gave zero visible feedback either way — so it
// LOOKED completely dead even on the runs where it was silently recovering.
// This version: (1) tracks real listening/restarting/error STATE and shows
// it right on the toggle label, not just an on/off flag; (2) tells a normal
// engine-timeout end (lived a while) apart from a real failure loop (died
// within 1.5s of starting) and only backs off on the latter; (3) gives up
// and says so honestly after repeated rapid failures instead of burning
// battery/CPU forever; (4) treats a real permission denial as a hard stop,
// not something to keep retrying against; (5) explicitly restarts when the
// tab becomes visible again, instead of trusting a background tab's onend
// to have fired reliably at all.
function setAmbientStatus(state){ // 'listening' | 'awake' | 'restarting' | 'stopped' | 'error'
  const btn=$('ambient-toggle'); if(!btn) return;
  if(!ambientOn){ btn.textContent='👂 Wake word: off'; btn.classList.remove('on','awake'); return; }
  // AWAKE = actively in a conversation (no "sammy" needed until "bye").
  if(state==='awake' || awake){
    btn.textContent='👂 Awake — listening 🔵';
    btn.classList.add('on','awake');
    btn.title='In conversation — just talk; say "bye" to sleep';
    return;
  }
  const dot = state==='listening' ? ' 🟢' : state==='restarting' ? ' 🟡' : state==='error' ? ' 🔴' : '';
  btn.textContent='👂 Wake word: on'+dot;
  btn.classList.add('on'); btn.classList.remove('awake');
  btn.title = state==='listening' ? 'Sleeping — say "Sammy" to wake me'
    : state==='error' ? 'Stopped — mic permission or repeated failures, see toast'
    : state==='restarting' ? 'Recognizer restarting…' : 'Always listen for "Sammy"';
}

function extractWakeCommand(transcript){
  // Explicit alternation, not a loose pattern — covers the common phonetic
  // mishears of this short name (found live: bare "samm?y" missed "sami"
  // entirely) without the false-positive risk of a vague regex swallowing
  // unrelated short words.
  const WAKE_RE = /\b(?:sammy|sammie|samy|sami)\b/gi;
  const matches = [...transcript.matchAll(WAKE_RE)];
  if(matches.length){
    // Take the LAST wake mention as the real one, not the first. Found live
    // (2026-07-22, screen recording): a continuous ambient session captured
    // "Hey Samy, play this song. Hey Samy, play the top 3 right side first
    // result. Hey Samy, play the top 3 right side first result." as ONE
    // transcript (the user repeating themselves when unsure Sammy heard —
    // same instinct already handled server-side for detectActions()'s
    // duplicate-action dedupe). Using the FIRST "Samy" meant "before"/"after"
    // split at the WRONG point, and the two later "Hey Samy" repeats got
    // swept into the command text itself — literally playing a search for
    // "...and Hey Samy". The most recent utterance is what the user actually
    // meant right now, not an accumulation of every earlier attempt.
    const last = matches[matches.length-1];
    const after = transcript.slice(last.index+last[0].length).replace(/^[,.!?\s]+/,'').trim();
    if(after.length>2) return after;
    // Nothing meaningful after the LAST mention (e.g. a trailing bare
    // "...Sammy") — use only the segment between the PREVIOUS wake mention
    // (if any) and this one, never the whole transcript prefix back to the
    // very first "Sammy" said in this batch.
    const prevEnd = matches.length>1 ? matches[matches.length-2].index+matches[matches.length-2][0].length : 0;
    return transcript.slice(prevEnd, last.index).replace(/[,.!?\s]+$/,'').trim();
  }
  // "semi" is DELIBERATELY not in the main alternation above even though
  // it's a real live mishearing ("Semi, good morning.") — unlike "sami"/
  // "samy"/"sammie" (essentially never real English words on their own),
  // "semi" is a genuine common word (semi-final, semi-truck) and would
  // misfire constantly. Only counted as a wake word when immediately
  // followed by a comma — "Semi, good morning" has that natural
  // direct-address pause; "I drove a semi truck" doesn't. Single-shot only
  // (repeated "semi," batches are rare enough not to warrant the same
  // last-mention handling above).
  const m = transcript.match(/^(.*?)\bsemi\b\s*,(.*)$/i);
  if(!m) return null;
  const before=m[1].replace(/[,.!?\s]+$/,'').trim();
  const after=m[2].replace(/^[,.!?\s]+/,'').trim();
  return after.length>=before.length ? after : before;
}

async function handleWake(command){
  if(command && command.length>2){ send(command); return; }
  // Bare wake ("sammy", "hi sammy") — pause the ambient recognizer first so
  // it doesn't ALSO hear the real command and fire a second, conflicting
  // wake event while Whisper is busy transcribing the same utterance.
  if(ambientRestartTimer){ clearTimeout(ambientRestartTimer); ambientRestartTimer=null; }
  if(ambientRec){ try{ ambientRec.onend=null; ambientRec.stop(); }catch{} ambientRec=null; }
  toast('Listening…'); setOrb('bar-orb','listening'); setStatus('listening…');
  // DOUBLE-CAPTURE FIX (2026-07-24 audit): recordOnce() resolves the moment
  // recording BEGINS (its `return true` fires right after mediaRec.start()),
  // NOT when Whisper finishes. Re-arming the ambient recognizer right after
  // the await therefore restarted the wake-word listener WHILE the command was
  // still being recorded — it then heard the same utterance and could fire a
  // second wake / barge-in stopSpeak. Resume ONLY in recordOnce's onStop
  // callback (runs in its onstop finally, after transcription). If the mic
  // fails to start, onStop never fires, so resume immediately in that case.
  const started = await recordOnce((t)=>{ if(t) send(t); }, 'bar-orb', ()=>{ if(ambientOn) startAmbientListening(); });
  if(!started && ambientOn) startAmbientListening();
}

function startAmbientListening(){
  const SR=window.SpeechRecognition||window.webkitSpeechRecognition;
  if(!SR){ toast("Wake word needs Chrome/Edge — this browser doesn't support it."); ambientOn=false; setAmbientStatus('error'); return; }
  if(ambientRec) return; // already running
  if(ambientRestartTimer){ clearTimeout(ambientRestartTimer); ambientRestartTimer=null; }
  let rec;
  try{ rec=new SR(); }catch{ setAmbientStatus('error'); ambientRestartTimer=setTimeout(startAmbientListening,1000); return; }
  // interimResults:true (not false) — some Chrome builds are noticeably more
  // reliable about firing ANY result event at all in continuous mode when
  // interim results are requested; still only ACTS on isFinal below, so this
  // doesn't change what triggers a wake, only how promptly the engine tells
  // us about it.
  rec.continuous=true; rec.interimResults=true; rec.lang='en-US';
  // BARGE-IN (2026-07-22): the Web Speech API fires onspeechstart the instant
  // its own energy-based VAD detects the user has started talking — well
  // before any transcript is ready, so this is the lowest-latency signal
  // available for "stop talking, I'm talking now." Only wired while the
  // ambient recognizer is already running (no extra mic stream); the
  // tradeoff is the same one the wake-word feature itself already accepted —
  // occasional room noise can look like speech-start and cut Sammy off a
  // beat early, same as barge-in on any real voice assistant.
  rec.onspeechstart=()=>{ if(_qPlaying) stopSpeak(); };
  rec.onresult=(e)=>{
    ambientLastHeartbeatAt=Date.now();
    for(let i=e.resultIndex;i<e.results.length;i++){
      const r=e.results[i];
      if(!r?.isFinal) continue;
      const transcript=(r[0]?.transcript||'').trim();
      if(!transcript) continue;

      if(awake){
        // ── AWAKE: continuous conversation, no wake word needed ──
        // ECHO GUARD FIRST — while Sammy is speaking (or just after), the mic
        // is hearing his own TTS. This MUST come before the sleep-phrase check:
        // if Sammy's reply happens to contain "goodbye"/"bye", its echo would
        // otherwise falsely put him to sleep. Real barge-in still works via
        // onspeechstart→stopSpeak (which clears _qPlaying).
        if(micLikelyEcho()) continue;
        // A sleep phrase ("bye", "go to sleep", "that's all"…) ends the
        // session and returns to wake-word-only listening.
        if(isSleepPhrase(transcript)){
          awake=false; conversationUntil=0;
          setAmbientStatus('listening');
          toast('Going to sleep 😴 — say "Sammy" to wake me.');
          speak('Okay, I\'ll go quiet. Say Sammy whenever you need me.',{fast:true});
          continue;
        }
        // Strip a leading "sammy," if the user still says it out of habit,
        // then treat the whole utterance as a command.
        const cmd=transcript.replace(/^(?:hey\s+|hi\s+|ok\s+)?(?:sammy|sammie|samy|sami)\b[,.\s]*/i,'').trim();
        if(cmd.length>1){ conversationUntil=0; send(cmd); }
        continue;
      }

      // ── ASLEEP: only a wake word does anything ──
      const command=extractWakeCommand(transcript);
      if(command!==null){
        awake=true; conversationUntil=0;
        setAmbientStatus('awake');
        if(command.length>2){
          // "Sammy, do X" in one breath — wake AND run it now.
          toast('Awake 👂 — I\'ll keep listening. Say "bye" when done.');
          send(command);
        } else {
          // Bare "Sammy" / "hi Sammy" — just wake up and invite the command.
          toast('I\'m listening 👂 — talk to me, say "bye" when done.');
          speak('Yeah? I\'m listening.',{fast:true});
        }
        continue;
      }
      // No wake word while asleep — but honour the legacy short follow-up
      // window (opened right after Sammy speaks) so a quick reply to Sammy's
      // own question still lands even before the user has re-woken it.
      if(conversationUntil && Date.now()<conversationUntil && transcript.length>2 && !micLikelyEcho()){
        conversationUntil=0;
        send(transcript);
      }
    }
  };
  rec.onstart=()=>{ ambientStartedAt=Date.now(); ambientLastHeartbeatAt=Date.now(); setAmbientStatus('listening'); };
  // Founder feedback round 3 (2026-07-22): "it was always turning off... I
  // need to click again and again... no matter what Sammy should listen...
  // do not again turn on every time like this." The earlier "give up after
  // repeated failures" circuit breaker was solving the WRONG problem — it
  // read as "the feature keeps disabling itself," exactly what this
  // complains about. Once the user has turned this on, NOTHING here may
  // ever flip ambientOn back off by itself again — not a permission error,
  // not a run of rapid restarts. The ONLY way this stops is the user
  // clicking the toggle. A real, unfixable error (permission denied, no
  // browser support) still shows honestly via setAmbientStatus('error') —
  // that's a visible truth, not a silent give-up — and it keeps retrying
  // underneath so it starts working the instant the real problem clears
  // (permission granted, network back), with no click required.
  rec.onerror=(e)=>{
    ambientLastHeartbeatAt=Date.now();
    const err=e?.error;
    if(err==='not-allowed'||err==='service-not-allowed'){
      setAmbientStatus('error');
      // Retry on a slow, fixed cadence — hammering a real permission wall
      // instantly is pointless, but this must self-heal the moment the user
      // grants it via the browser's own UI, with zero click from Sammy's
      // side. onend (below) still fires after this and schedules it.
    }
    // 'no-speech' / 'aborted' / 'network' (Chrome's recognizer is
    // cloud-based, so a network blip surfaces here too) are routine —
    // onend below always restarts regardless of which error this was.
  };
  rec.onend=()=>{
    ambientLastHeartbeatAt=Date.now();
    ambientRec=null;
    if(!ambientOn) return; // stopAmbientListening() already turned this off — the only real "off"
    const aliveMs=Date.now()-ambientStartedAt;
    // Still track a fail streak — but ONLY to pick a retry delay, never to
    // give up. A session that died within 1.5s (bad mic state, a permission
    // race, back-to-back starts) gets a slightly longer pause before
    // retrying so it isn't hammering in a tight CPU-burning loop; one that
    // lived a while first was just the engine's own normal continuous-mode
    // timeout and restarts immediately, no gap in coverage.
    if(aliveMs<1500) ambientFailStreak=Math.min(ambientFailStreak+1,8); else ambientFailStreak=0;
    setAmbientStatus(ambientFailStreak>2?'error':'restarting');
    const delay = ambientFailStreak>0 ? Math.min(4000, 300*ambientFailStreak) : 40;
    ambientRestartTimer=setTimeout(startAmbientListening, delay);
  };
  try{ rec.start(); ambientRec=rec; }catch{ ambientRec=null; setAmbientStatus('error'); ambientRestartTimer=setTimeout(startAmbientListening,500); }
}
function stopAmbientListening(){
  ambientOn=false; awake=false; conversationUntil=0; // turning it off ends any conversation too
  if(ambientRestartTimer){ clearTimeout(ambientRestartTimer); ambientRestartTimer=null; }
  if(ambientRec){ try{ ambientRec.onend=null; ambientRec.stop(); }catch{} ambientRec=null; }
  setAmbientStatus('stopped');
}
// Watchdog (see ambientLastHeartbeatAt comment above) — catches the case
// event-driven recovery structurally can't: a recognizer object that stopped
// firing ANY event at all. Checked on a slow, cheap cadence (this is a
// last-resort safety net, not the primary recovery path). Also covers a
// theoretical "on but nothing scheduled" state (ambientOn true, no rec, no
// pending restart timer) defensively, in case a future code path forgets to
// arm one.
setInterval(()=>{
  if(!ambientOn) return;
  const stuckNoEvents = ambientRec && (Date.now()-ambientLastHeartbeatAt > AMBIENT_STALE_MS);
  const stuckNothingRunning = !ambientRec && !ambientRestartTimer;
  if(!stuckNoEvents && !stuckNothingRunning) return;
  if(ambientRec){ try{ ambientRec.onend=null; ambientRec.onerror=null; ambientRec.onresult=null; ambientRec.abort(); }catch{} ambientRec=null; }
  if(ambientRestartTimer){ clearTimeout(ambientRestartTimer); ambientRestartTimer=null; }
  ambientFailStreak=0; // this isn't a rapid-restart loop — don't punish the next attempt with backoff
  startAmbientListening();
}, 30000);
// Chrome can silently throttle/kill an active recognizer on a hidden tab —
// force a real restart check the moment the tab is visible again instead of
// trusting onend to have fired reliably while backgrounded (this is exactly
// the reported "not working full time and background").
document.addEventListener('visibilitychange',()=>{
  if(document.visibilityState==='visible' && ambientOn && !ambientRec){
    startAmbientListening();
  }
});
(function initAmbientToggle(){
  const btn=$('ambient-toggle'); if(!btn) return;
  ambientOn=localStorage.getItem(AMBIENT_KEY)==='1';
  setAmbientStatus(ambientOn?'listening':'stopped');
  if(ambientOn) startAmbientListening();
  btn.addEventListener('click',()=>{
    ambientOn=!ambientOn;
    localStorage.setItem(AMBIENT_KEY, ambientOn?'1':'0');
    ambientFailStreak=0;
    setAmbientStatus(ambientOn?'listening':'stopped');
    if(ambientOn) startAmbientListening(); else stopAmbientListening();
  });
})();

// ═════════════════════ VOICE PICKER ═════════════════════════════════════════
async function loadVoicePicker(container,isOnboard){
  try{
    const d=await(await api('/api/voices')).json();
    selectedVoice=selectedVoice||d.selected||'';
    if(isOnboard&&container){
      container.innerHTML='';
      d.voices.forEach(v=>{
        const el=document.createElement('button'); el.className='onb-voice'+(v.id===selectedVoice?' sel':'');
        el.innerHTML=`<b>${v.label}</b><span>${v.accent} · ${v.tone.split(' · ')[0]}</span>`;
        el.addEventListener('click',()=>{ selectedVoice=v.id; container.querySelectorAll('.onb-voice').forEach(x=>x.classList.remove('sel')); el.classList.add('sel'); speak(`Hey ${answers.name||'there'}, this is me.`,{fast:true}); });
        container.appendChild(el);
      });
    }
    const sel=$('voice-select');
    if(sel){ sel.innerHTML=''; d.voices.forEach(v=>{ const o=document.createElement('option'); o.value=v.id; o.textContent=`${v.label} · ${v.accent}`; if(v.id===selectedVoice)o.selected=true; sel.appendChild(o); }); }
  }catch{}
}

// ═════════════════════ SIDE PANELS ══════════════════════════════════════════
// Ask the browser for the user's REAL location (permission prompt), send it to the
// server so weather/news are theirs. Re-checks periodically so it auto-updates when
// they move — no confirmation nag. Falls back silently to server-side IP detection.
function requestLocation(){
  if(!navigator.geolocation) return;
  navigator.geolocation.getCurrentPosition(async (pos)=>{
    const {latitude:lat, longitude:long}=pos.coords;
    // Browser geolocation only gives coords — reverse-geocode client-side (free,
    // no key, CORS-enabled) so Sammy states the REAL city name, not a stale IP guess.
    let city='', country='', countryCode='';
    try{
      const r = await fetch(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${long}&localityLanguage=en`);
      const d = await r.json();
      city = d?.city || d?.locality || '';
      country = d?.countryName || '';
      countryCode = d?.countryCode || '';
    }catch{/* best-effort — server still gets accurate coords either way */}
    try{ await api('/api/location',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({lat,long,city,country,countryCode})}); loadBriefing(); }catch{}
  }, ()=>{/* denied → server IP fallback already handles it */}, { enableHighAccuracy:false, timeout:8000, maximumAge:600000 });
}

let LAST_BRIEFING=null;
async function loadBriefing(){
  try{ const d=await(await api('/api/briefing')).json();
    LAST_BRIEFING=d;
    renderHeroGreeting(d);
  }catch{ /* dashboard module shows its own honest fallback */ }
}
async function loadSchedule(){
  try{ const key=`schedule-${new Date().toLocaleDateString('en-CA')}`;
    const d=await(await api('/api/store/'+key)).json(); const list=Array.isArray(d.value)?d.value:[];
    renderTimelines(list);
  }catch{ renderTimelines([]); }
}
async function loadMemory(){
  // memory chips no longer shown on the dashboard directly, but keep the fetch
  // available for other panels (e.g. future "What I know" surface) without
  // touching removed DOM.
  try{ return await(await api('/api/memory')).json(); }catch{ return null; }
}

// ═════════════════════ ALARM RINGTONE ENGINE (WebAudio, ₹0, no files) ═══════
// Four synthesized tones, each a tiny WebAudio graph scheduled one cycle at a
// time. The master gain starts at ~10% of max and ramps linearly to max over a
// configurable number of seconds — gentle waking, loops until dismissed/snoozed.
const ALARM_TONES={
  classic:{ label:'Classic', sub:'gentle chime arpeggio',
    cycle:2.6, play(ctx,dest,t0){ // C5-E5-G5-C6 bell arpeggio, soft decay
      [523.25,659.25,783.99,1046.5].forEach((f,i)=>{
        const o=ctx.createOscillator(), g=ctx.createGain(); o.type='sine'; o.frequency.value=f;
        const t=t0+i*0.34; g.gain.setValueAtTime(0.0001,t); g.gain.exponentialRampToValueAtTime(0.6,t+0.03); g.gain.exponentialRampToValueAtTime(0.0001,t+0.9);
        // faint octave shimmer makes it bell-like instead of a raw sine
        const o2=ctx.createOscillator(), g2=ctx.createGain(); o2.type='sine'; o2.frequency.value=f*2;
        g2.gain.setValueAtTime(0.0001,t); g2.gain.exponentialRampToValueAtTime(0.12,t+0.03); g2.gain.exponentialRampToValueAtTime(0.0001,t+0.6);
        o.connect(g).connect(dest); o2.connect(g2).connect(dest);
        o.start(t); o.stop(t+1); o2.start(t); o2.stop(t+0.7);
      }); } },
  beep:{ label:'Beep', sub:'the classic triple beep',
    cycle:1.8, play(ctx,dest,t0){
      for(let i=0;i<3;i++){
        const o=ctx.createOscillator(), g=ctx.createGain(); o.type='triangle'; o.frequency.value=880;
        const t=t0+i*0.24; g.gain.setValueAtTime(0.0001,t); g.gain.linearRampToValueAtTime(0.55,t+0.015); g.gain.setValueAtTime(0.55,t+0.13); g.gain.linearRampToValueAtTime(0.0001,t+0.16);
        o.connect(g).connect(dest); o.start(t); o.stop(t+0.18);
      } } },
  rise:{ label:'Rise', sub:'soft pad sweeping up',
    cycle:3.2, play(ctx,dest,t0){
      const o=ctx.createOscillator(), o2=ctx.createOscillator(), f=ctx.createBiquadFilter(), g=ctx.createGain();
      o.type='sawtooth'; o2.type='sawtooth'; o2.detune.value=8;
      o.frequency.setValueAtTime(220,t0); o.frequency.exponentialRampToValueAtTime(440,t0+2.4);
      o2.frequency.setValueAtTime(220,t0); o2.frequency.exponentialRampToValueAtTime(440,t0+2.4);
      f.type='lowpass'; f.frequency.setValueAtTime(500,t0); f.frequency.exponentialRampToValueAtTime(2200,t0+2.4); f.Q.value=1.2;
      g.gain.setValueAtTime(0.0001,t0); g.gain.linearRampToValueAtTime(0.35,t0+0.9); g.gain.setValueAtTime(0.35,t0+2.2); g.gain.linearRampToValueAtTime(0.0001,t0+3.0);
      o.connect(f); o2.connect(f); f.connect(g).connect(dest);
      o.start(t0); o2.start(t0); o.stop(t0+3.05); o2.stop(t0+3.05); } },
  urgent:{ label:'Urgent', sub:'fast insistent pulse',
    cycle:1.28, play(ctx,dest,t0){
      for(let i=0;i<6;i++){
        const o=ctx.createOscillator(), g=ctx.createGain(); o.type='square'; o.frequency.value=i%2?1250:1000;
        const t=t0+i*0.16; g.gain.setValueAtTime(0.0001,t); g.gain.linearRampToValueAtTime(0.4,t+0.008); g.gain.setValueAtTime(0.4,t+0.07); g.gain.linearRampToValueAtTime(0.0001,t+0.09);
        o.connect(g).connect(dest); o.start(t); o.stop(t+0.1);
      } } },
};
const ALARM_PREF_DEFAULTS={ tone:'classic', rampSec:30, maxVol:1 };
let ALARM_PREFS={...ALARM_PREF_DEFAULTS};
async function loadAlarmPrefs(){
  try{ const d=await(await api('/api/store/alarm-sound-prefs')).json();
    if(d.value && typeof d.value==='object') ALARM_PREFS={...ALARM_PREF_DEFAULTS,...d.value};
  }catch{}
  return ALARM_PREFS;
}
function saveAlarmPrefs(){
  api('/api/store/alarm-sound-prefs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({value:ALARM_PREFS})}).catch(()=>{});
}
let _alCtx=null, _alGain=null, _alTimer=null;
function alarmAudioCtx(){ if(!_alCtx) _alCtx=new (window.AudioContext||window.webkitAudioContext)(); if(_alCtx.state==='suspended') _alCtx.resume().catch(()=>{}); return _alCtx; }
function startAlarmSound(prefs){
  stopAlarmSound();
  const ctx=alarmAudioCtx();
  const tone=ALARM_TONES[prefs.tone]||ALARM_TONES.classic;
  const max=Math.max(0.05,Math.min(1,prefs.maxVol??1));
  const ramp=Math.max(1,prefs.rampSec??30);
  _alGain=ctx.createGain(); _alGain.connect(ctx.destination);
  // gentle wake: start at 10% of max, linear ramp to max over `ramp` seconds
  _alGain.gain.setValueAtTime(max*0.1, ctx.currentTime);
  _alGain.gain.linearRampToValueAtTime(max, ctx.currentTime+ramp);
  const loop=()=>{ if(!_alGain) return; tone.play(ctx,_alGain,ctx.currentTime+0.05); _alTimer=setTimeout(loop, tone.cycle*1000); };
  loop();
}
function stopAlarmSound(){
  clearTimeout(_alTimer); _alTimer=null;
  if(_alGain){ try{ _alGain.gain.cancelScheduledValues(0); _alGain.disconnect(); }catch{} _alGain=null; }
}
let _pvTimer=null, _pvGain=null;
function previewAlarmTone(name){ // ~1 cycle at a comfortable fixed volume
  const ctx=alarmAudioCtx(); const tone=ALARM_TONES[name]||ALARM_TONES.classic;
  if(_pvGain){ try{_pvGain.disconnect();}catch{} } clearTimeout(_pvTimer);
  _pvGain=ctx.createGain(); _pvGain.gain.value=0.5*(ALARM_PREFS.maxVol??1); _pvGain.connect(ctx.destination);
  tone.play(ctx,_pvGain,ctx.currentTime+0.03);
  _pvTimer=setTimeout(()=>{ try{_pvGain?.disconnect();}catch{} _pvGain=null; }, (tone.cycle+1.2)*1000);
}

// ═════════════════════ ALARMS + GUARDIAN polling ════════════════════════════
let ringing=null;
async function pollAlarms(){
  try{ const d=await(await api('/api/alarms/due')).json();
    if(d.alarm && d.alarm.id!==ringing){ ringing=d.alarm.id;
      $('alarm-label').textContent=d.alarm.label||'Alarm'; $('alarm-ring').hidden=false;
      const prefs=await loadAlarmPrefs();      // read saved sound prefs at fire time
      startAlarmSound(prefs);                  // ramps 10%→max, loops until handled
      speak(`${d.alarm.label||'Alarm'}. It's time.`,{fast:true});
    }
  }catch{}
}
$('alarm-dismiss')?.addEventListener('click',()=>{ stopAlarmSound(); if(ringing){ api('/api/alarms/dismiss',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:ringing})}); } $('alarm-ring').hidden=true; ringing=null; });
$('alarm-snooze')?.addEventListener('click',()=>{ stopAlarmSound(); if(ringing){ api('/api/alarms/snooze',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:ringing,minutes:5})}); } $('alarm-ring').hidden=true; ringing=null; });

// ── alarm sound settings UI (settings drawer) ───────────────────────────────
function renderAlarmSoundUI(){
  const grid=$('tone-grid'); if(!grid) return;
  grid.innerHTML='';
  for(const [id,t] of Object.entries(ALARM_TONES)){
    const b=document.createElement('div'); b.className='tone-btn'+(id===ALARM_PREFS.tone?' sel':''); b.dataset.tone=id;
    b.innerHTML=`<span class="tone-txt"><b>${t.label}</b><em>${t.sub}</em></span><button class="tone-play" title="Preview">▶</button>`;
    b.addEventListener('click',(e)=>{
      if(e.target.closest('.tone-play')){ previewAlarmTone(id); return; }
      ALARM_PREFS.tone=id; saveAlarmPrefs(); renderAlarmSoundUI();
    });
    grid.appendChild(b);
  }
  const ramp=$('alarm-ramp'), vol=$('alarm-maxvol');
  if(ramp){ ramp.value=ALARM_PREFS.rampSec; $('ramp-val').textContent=`${ALARM_PREFS.rampSec}s`; }
  if(vol){ vol.value=Math.round((ALARM_PREFS.maxVol??1)*100); $('maxvol-val').textContent=`${Math.round((ALARM_PREFS.maxVol??1)*100)}%`; }
}
$('alarm-ramp')?.addEventListener('input',function(){ ALARM_PREFS.rampSec=+this.value; $('ramp-val').textContent=`${this.value}s`; });
$('alarm-ramp')?.addEventListener('change',saveAlarmPrefs);
$('alarm-maxvol')?.addEventListener('input',function(){ ALARM_PREFS.maxVol=+this.value/100; $('maxvol-val').textContent=`${this.value}%`; });
$('alarm-maxvol')?.addEventListener('change',saveAlarmPrefs);
async function pollGuardian(){
  try{ const d=await(await api('/api/guardian/nudge')).json();
    if(d.nudge?.text){ toast(d.nudge.text,6000); addBubble('sammy',d.nudge.text); speak(d.nudge.text,{fast:true,emotion:detectReplyEmotion(d.nudge.text)}); bumpBell(); }
  }catch{}
  // Phase-4 proactive brain: focus prompts, deadline pressure, peak-hour hints,
  // evening reflection invites — Sammy speaks up WITHOUT being asked.
  try{ const p=await(await api('/api/proactive/nudge')).json();
    if(p.nudge?.line){ toast(p.nudge.line,6000); addBubble('sammy',p.nudge.line); const nudgeText=p.nudge.speak||p.nudge.line; speak(nudgeText,{fast:true,emotion:detectReplyEmotion(nudgeText)}); loadBriefing(); bumpBell(); }
  }catch{}
}

// ═════════════════════ SETTINGS ═════════════════════════════════════════════
function openSettingsDrawer(){
  $('settings').hidden=false; $('set-name').value=PROFILE.name||''; $('set-city').value=PROFILE.city||''; refreshKeyStatus();
  loadAlarmPrefs().then(renderAlarmSoundUI);
  loadTrustKnow(); loadTrustActivity(); loadVuor(); loadTrustToggles(); loadProactiveMode();
}
$('settings-btn')?.addEventListener('click',openSettingsDrawer);
$('settings-close')?.addEventListener('click',()=>$('settings').hidden=true);

// ── TRUST PANEL (Sammy Book Part T) — real data only, never a summary. ───────
function escHtml(s){ return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
async function loadTrustKnow(){
  const out=$('trust-know-out'); if(!out) return; out.textContent='Loading…';
  try{
    const d=await(await api('/api/memory')).json();
    const rows=[];
    if(d.profile?.name) rows.push(['Name',d.profile.name]);
    if(d.profile?.city) rows.push(['City',d.profile.city]);
    if(d.profile?.dream) rows.push(['Dream',d.profile.dream]);
    if(d.profile?.shipDate) rows.push(['Ship date',new Date(d.profile.shipDate).toLocaleDateString()]);
    rows.push(['Goals tracked',(d.goals||[]).length]);
    rows.push(['Facts learned',(d.facts||[]).length]);
    rows.push(['People known',Object.keys(d.people||{}).length]);
    rows.push(['Promises pending',(d.promises||[]).length]);
    out.innerHTML=rows.map(([k,v])=>`<div class="t-row"><span class="t-k">${escHtml(k)}</span><span class="t-v">${escHtml(v)}</span></div>`).join('')||'<span class="muted">Nothing stored yet.</span>';
  }catch{ out.textContent='Could not load — try refresh.'; }
}
async function loadTrustActivity(){
  const out=$('trust-activity-out'); if(!out) return; out.textContent='Loading…';
  try{
    const d=await(await api('/api/trust/activity?days=7')).json();
    const entries=(d.entries||[]).slice(0,25);
    out.innerHTML=entries.map(e=>{
      const t=new Date(e.ts).toLocaleString(undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
      return `<div class="t-row"><span class="t-k">${escHtml(t)}</span><span class="t-v">${escHtml(e.user)} → ${escHtml(e.sammy)}</span></div>`;
    }).join('')||'<span class="muted">No activity logged yet.</span>';
  }catch{ out.textContent='Could not load — try refresh.'; }
}
// S1 — the honest scorecard: renders straight from /api/vuor's real,
// hash-stamped mission records. `vuor===null` (no missions recorded yet) is
// shown as its own distinct state — never collapsed into "0%", which would
// be a different, false claim.
async function loadVuor(){
  const out=$('vuor-out'); if(!out) return; out.textContent='Loading…';
  try{
    const d=await(await api('/api/vuor')).json();
    if(d.vuor===null){ out.innerHTML='<span class="muted">No missions completed yet — nothing to measure.</span>'; return; }
    const b=d.buckets||{DECLINED:0,ATTEMPTED_FAILED:0,VERIFIED:0};
    const rows=(d.recent||[]).slice(0,8).map(r=>{
      const t=new Date(r.timestamp).toLocaleString(undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
      const tag=r.verified==='true'?'✓ verified':r.verified==='unverifiable'?'~ unverifiable':'✗ not verified';
      return `<div class="t-row"><span class="t-k">${escHtml(t)}</span><span class="t-v">${escHtml(r.mission)} — ${tag}</span></div>`;
    }).join('');
    out.innerHTML=`<div class="t-row"><span class="t-k">VUOR</span><span class="t-v">${d.vuor}% (verified ${b.VERIFIED} of ${d.total-b.DECLINED} attempted)</span></div>`
      +`<div class="t-row"><span class="t-k">Breakdown</span><span class="t-v">${b.VERIFIED} verified · ${b.ATTEMPTED_FAILED} attempted-failed · ${b.DECLINED} declined (no capability/auth/info)</span></div>${rows}`;
  }catch{ out.textContent='Could not load — try refresh.'; }
}
$('vuor-refresh')?.addEventListener('click',loadVuor);
async function loadTrustToggles(){
  const out=$('trust-toggles-out'); if(!out) return; out.textContent='Loading…';
  try{
    const d=await(await api('/api/store/guardian-checks')).json();
    const checks=Array.isArray(d.value)?d.value:[];
    if(!checks.length){ out.innerHTML='<span class="muted">Using sane defaults — nothing customized yet.</span>'; return; }
    out.innerHTML=checks.map(c=>`
      <div class="trust-toggle-row">
        <div><div>${escHtml(c.title||c.id)}</div>${c.note?`<div class="t-note">${escHtml(c.note)}</div>`:''}</div>
        <label class="chip-toggle${c.enabled?' on':''}" data-check-id="${escHtml(c.id)}" style="cursor:pointer">
          <input type="checkbox" ${c.enabled?'checked':''} style="display:none">${c.enabled?'On':'Off'}
        </label>
      </div>`).join('');
    out.querySelectorAll('[data-check-id]').forEach(label=>{
      label.addEventListener('click',async()=>{
        const id=label.dataset.checkId;
        const cur=await(await api('/api/store/guardian-checks')).json();
        const list=Array.isArray(cur.value)?cur.value:[];
        const item=list.find(c=>c.id===id);
        if(item){ item.enabled=!item.enabled; await api('/api/store/guardian-checks',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({value:list})}); loadTrustToggles(); }
      });
    });
  }catch{ out.textContent='Could not load — try refresh.'; }
}
$('trust-know-refresh')?.addEventListener('click',loadTrustKnow);

// ── proactive-nudge mode (2026-07-28: founder gap — no UI existed to see or
// change this at all; the GET/POST /api/proactive/mode routes already
// existed server-side but nothing in the frontend ever called them). Off
// ('quiet') by default per insights/proactiveEngine.js's getProactiveMode()
// fix — this panel is how a user opts INTO balanced/active, not how they
// opt out of an on-by-default behavior.
async function loadProactiveMode(){
  const row=$('proactive-mode-row'); if(!row) return;
  try{
    const d=await(await api('/api/proactive/mode')).json();
    const mode=d.mode||'quiet';
    row.querySelectorAll('[data-mode]').forEach(b=>b.classList.toggle('on',b.dataset.mode===mode));
  }catch{ /* leave buttons unhighlighted — never blocks settings drawer */ }
}
$('proactive-mode-row')?.addEventListener('click', async (e)=>{
  const btn=e.target.closest('[data-mode]'); if(!btn) return;
  const mode=btn.dataset.mode;
  try{
    await api('/api/proactive/mode',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mode})});
    loadProactiveMode();
  }catch{ toast('Could not save — try again.'); }
});
$('trust-activity-refresh')?.addEventListener('click',loadTrustActivity);
async function refreshKeyStatus(){ try{ const d=await(await api('/api/keys/status')).json();
  $('key-status').textContent=d.usingOwnKeys?`✓ using your own private access (${d.userKeyCount})`:'using Sammy’s default capacity'; }catch{} }
$('key-save')?.addEventListener('click',async()=>{
  const groq=[$('key1').value.trim(),$('key2').value.trim()].filter(Boolean);
  const d=await(await api('/api/keys',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({groq})})).json();
  toast(d.saved?.groq?`Saved ${d.saved.groq}. You're on your own capacity now.`:'Nothing valid — check what you pasted.'); refreshKeyStatus();
});
$('profile-save')?.addEventListener('click',async()=>{
  const body={name:$('set-name').value.trim(),city:$('set-city').value.trim()};
  const d=await(await api('/api/profile',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})).json();
  if(d.profile){ PROFILE=d.profile; toast('Saved.'); loadBriefing(); }
});
$('enroll-btn')?.addEventListener('click',async function(){
  if(this.classList.contains('rec')){ mediaRec?.state==='recording'&&mediaRec.stop(); this.classList.remove('rec'); this.textContent='● Record voice'; return; }
  const stream=await navigator.mediaDevices.getUserMedia({audio:true}).catch(()=>null);
  if(!stream){ toast('Mic blocked.'); return; }
  mediaRec=new MediaRecorder(stream); chunks=[]; mediaRec.ondataavailable=e=>e.data.size&&chunks.push(e.data);
  mediaRec.onstop=async()=>{ stream.getTracks().forEach(t=>t.stop()); const blob=new Blob(chunks,{type:mediaRec.mimeType}); const b64=await blobToB64(blob);
    $('enroll-status').textContent='saving…';
    const d=await(await api('/api/voice/enroll',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({audio:b64})})).json();
    $('enroll-status').textContent=d.ok?'✓ voice saved':(d.message||'too short'); };
  mediaRec.start(); this.classList.add('rec'); this.textContent='■ Stop (record ~30s)';
  $('enroll-status').textContent='recording…';
});

// ═════════════════════ HEADER CONTROLS ══════════════════════════════════════
$('speak-toggle')?.addEventListener('click',function(){ speakOn=!speakOn; this.classList.toggle('on',speakOn); this.textContent=speakOn?'🔊 On':'🔇 Off'; if(!speakOn) stopSpeak(); });
$('clone-toggle')?.addEventListener('click',async function(){
  cloneOn=!cloneOn; const d=await(await api('/api/voice/use',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled:cloneOn})})).json().catch(()=>({}));
  if(d.error==='not_enrolled'){ cloneOn=false; toast('Record your voice first (Settings → Clone your voice).'); return; }
  this.classList.toggle('on',cloneOn); this.textContent=cloneOn?'Clone: on':'Clone: off';
});
$('voice-select')?.addEventListener('change',function(){ selectedVoice=this.value; api('/api/voice/select',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({voice:selectedVoice})}); speak('This is my voice now.',{fast:true}); });
$('send-btn')?.addEventListener('click',()=>send($('msg').value));
$('msg')?.addEventListener('keydown',(e)=>{ if(e.key==='Enter'){e.preventDefault();send($('msg').value);} });
$('mic-btn')?.addEventListener('click',function(){ toggleMic(this,(t)=>send(t),'bar-orb'); });
// Found live (2026-07-29 UX audit): the paperclip "Attach" button next to the
// message box had NO click handler anywhere in this file (or backup.js/
// config.js) — it renders with the exact same .icon-btn styling as every
// other real button in the bar (mic, send), so it looks fully functional but
// silently did nothing on click. No file-upload endpoint exists server-side
// (grepped server.js — no /api/upload or multipart route), so this is
// genuinely not-yet-built, not just unwired. Honest placeholder instead of a
// silent dead click, same convention as the theme toggle / window controls.
$('attach-btn')?.addEventListener('click',()=>toast("Can't attach files yet — tell me what's in it, or ask me to open a file I can already see on your machine.",4200));

// ═════════════════════ CLOUD BACKUP + RECOVERY ══════════════════════════════
let _autoBkTimer=null;
function bkStatus(t){ const s=$('bk-status'); if(s) s.textContent=t; }
function renderBackup(st){
  const out=$('bk-out'), inn=$('bk-in'); if(!out||!inn) return;
  const devGroup=$('devices-group');
  if(!st.ready){ out.innerHTML='<span class="muted">Cloud backup not configured yet (SUPABASE_ANON_KEY in config.js).</span>'; inn.style.display='none'; if(devGroup) devGroup.style.display='none'; return; }
  out.style.display=st.signedIn?'none':''; inn.style.display=st.signedIn?'':'none';
  if(devGroup) devGroup.style.display=st.signedIn?'':'none';
  if(st.signedIn){ const e=$('bk-email'); if(e) e.textContent=st.email||'you';
    window.SammyBackup?.lastBackup?.().then(t=>{ if(t) bkStatus('Last backup: '+new Date(t).toLocaleString()); }).catch(()=>{});
    loadDevices(); }
}

// ═════════════════════ DEVICES (claimed desktop installations) ═════════════
// Backed by real, already-working endpoints (server.js): GET
// /api/account/claimed-installations lists them, DELETE
// /api/account/claimed-installations/:id revokes a specific one (ownership
// re-checked server-side — see claimLink.js unlinkInstallation). Only shows
// up once api()'s Authorization header wiring (above) lets req.ctx actually
// resolve to 'authenticated'.
function shortDeviceId(id){ return id ? id.slice(0,8) : '?'; }
async function loadDevices(){
  const box=$('devices-out'); if(!box) return;
  box.textContent='Loading…';
  try{
    const r=await api('/api/account/claimed-installations');
    if(!r.ok){ box.textContent = r.status===403 ? 'Sign in to see your linked devices.' : 'Could not load devices right now.'; return; }
    const d=await r.json();
    const list=d.claimedInstallations||[];
    if(!list.length){ box.innerHTML='<div class="muted">No desktop installs linked yet — use "Link this PC" below.</div>'; return; }
    box.innerHTML = list.map((dv) => {
      const label = dv.isThisRequest ? `${shortDeviceId(dv.installationId)} — this PC` : shortDeviceId(dv.installationId);
      const statusTxt = dv.status==='active' ? '🟢 linked' : '⚪ unlinked';
      const when = dv.linkedAt ? new Date(dv.linkedAt).toLocaleDateString() : '—';
      const unlinkBtn = dv.status==='active' ? `<button class="btn-linky sm device-unlink" data-id="${dv.installationId}">unlink</button>` : '';
      return `<div class="set-row" style="justify-content:space-between;align-items:center">
        <span>${escapeHtml(label)} <span class="muted">· ${statusTxt} · since ${when}</span></span>
        ${unlinkBtn}
      </div>`;
    }).join('');
    box.querySelectorAll('.device-unlink').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id=btn.dataset.id;
        if(!confirm('Unlink this device? It loses access to your Sammy account until re-linked.')) return;
        btn.disabled=true; btn.textContent='unlinking…';
        try{
          const rr=await api(`/api/account/claimed-installations/${encodeURIComponent(id)}`,{method:'DELETE'});
          if(!rr.ok) throw new Error('unlink failed');
          toast('Device unlinked.');
          loadDevices();
        }catch{ toast('Could not unlink — try again.'); btn.disabled=false; btn.textContent='unlink'; }
      });
    });
  }catch(e){ console.error('[devices] load failed:', e); box.textContent='Could not load devices right now.'; }
}
$('devices-refresh')?.addEventListener('click',loadDevices);
$('devices-link-this')?.addEventListener('click',()=>linkThisPC().then(loadDevices));
// Auth completion (Founder Vision rebuild, 2026-07-17): honest feedback when
// the auto-restore in backup.js's init() actually fires — never silent.
function onAutoRestore(r){
  if(!r?.restored) return;
  toast(`Welcome back — restored ${r.written} item(s) from your last backup 🔒`);
  setTimeout(()=>location.reload(),1500);
}
async function initBackup(tries=0){
  if(!window.SammyBackup){ if(tries<40) return setTimeout(()=>initBackup(tries+1),150); return; }
  await window.SammyBackup.init(renderBackup, onAutoRestore);
  $('bk-signin')?.addEventListener('click',()=>window.SammyBackup.signIn('google'));
  $('bk-signin-github')?.addEventListener('click',()=>window.SammyBackup.signIn('github'));
  $('bk-signin-email')?.addEventListener('click',async()=>{
    const email=$('bk-email-input')?.value?.trim();
    try{ const r=await window.SammyBackup.signInWithEmail(email); if(r?.sent) toast(`Check ${r.email} for a sign-in link ✉️`); }
    catch(e){ console.error('[backup] sign-in link failed:', e); toast('Could not send link — check the email and try again.'); }
  });
  $('bk-signout')?.addEventListener('click',()=>window.SammyBackup.signOut());
  $('bk-backup')?.addEventListener('click',async()=>{ bkStatus('backing up…');
    try{ const r=await window.SammyBackup.backupNow($('bk-pin')?.value?.trim()); bkStatus('✓ backed up '+new Date(r.at).toLocaleTimeString()); toast('Encrypted backup saved to your account 🔒'); }
    catch(e){ console.error('[backup] backup failed:', e); bkStatus('backup failed — try again in a moment'); } });
  $('bk-restore')?.addEventListener('click',async()=>{
    if(!confirm('Restore from your cloud backup? This replaces the data on this machine.')) return;
    bkStatus('restoring…');
    try{ const r=await window.SammyBackup.restoreNow($('bk-pin')?.value?.trim());
      if(!r.restored){ bkStatus(r.reason||'nothing to restore'); return; }
      toast(`Restored ${r.written} items — reloading…`); setTimeout(()=>location.reload(),1200);
    }catch(e){ console.error('[backup] restore failed:', e); bkStatus('restore failed — try again in a moment'); } });
}
function scheduleAutoBackup(){
  if(!window.SammyBackup?.state?.().signedIn) return;
  if($('bk-auto') && !$('bk-auto').checked) return;
  clearTimeout(_autoBkTimer);
  _autoBkTimer=setTimeout(()=>{ window.SammyBackup.backupNow($('bk-pin')?.value?.trim()||'')
    .then(()=>bkStatus('auto-backed up '+new Date().toLocaleTimeString())).catch(()=>{}); }, 8000);
}
initBackup();

// ═════════════════════ BOOT ═════════════════════════════════════════════════
async function initApp(){
  const nameEl=$('sb-user-name'); if(nameEl) nameEl.textContent=(PROFILE.name||'SAMMY_ME').toUpperCase();
  const avEl=$('sb-avatar'); if(avEl) avEl.textContent=(PROFILE.name||'S').trim()[0].toUpperCase();
  mountHeartbeats();                 // signature ECG line: hero + sidebar
  loadAlarmPrefs();                  // warm the alarm-sound prefs cache
  await loadVoicePicker(null,false);
  requestLocation();                 // get their real location for weather/news
  loadBriefing(); loadSchedule(); loadMemory();
  setInterval(requestLocation, 15*60000); // auto-update location as they move
  setOrb('hero-orb','idle'); setStatus('ready');
  if(!$('chat').children.length){
    restoreHistoryUI(); // real continuity across reloads instead of a fresh "new session" every time
  }
  if(!$('chat').children.length){
    const h=new Date().getHours(); const greet=h<12?'Morning':h<17?'Afternoon':h<21?'Evening':'Hey';
    addBubble('sammy',`${greet} ${PROFILE.name||''}! I'm right here. What's on your mind?`);
  }
  setInterval(pollAlarms,15000); setInterval(pollGuardian,60000);
  setInterval(loadSchedule,30000); pollAlarms();
  initDashboard(); // new dashboard module: pages, modes, control, market, summary, quick actions
  // One-time mic sanity: if Windows' default RECORDING device is a loopback
  // ("Stereo Mix"), Sammy hears the laptop instead of the user — warn loudly.
  try{ const mc=await(await api('/api/voice/mic-check')).json();
    if(mc?.warning){ toast('⚠️ '+mc.warning, 15000); addBubble('sammy','⚠️ '+mc.warning); }
  }catch{/* diagnostics never block boot */}
}

// ═════════════════════ DASHBOARD REBUILD ═════════════════════════════════════
// Everything below wires the new Jarvis-style dashboard to REAL endpoints only.
// Rule Zero: no fabricated numbers/headlines/prices — missing data renders an
// honest empty/disabled state (see comments per panel).

// ── page routing (sidebar + quick-nav + "View All" links all use data-page) ──
const PAGES=['dashboard','chat','schedule','reminders','modes','summary','tools','insights','control','files','notes','settings-page'];
function showPage(name){
  if(!PAGES.includes(name)) return;
  for(const p of PAGES){ const el=$('page-'+p); if(el) el.hidden=(p!==name); }
  document.querySelectorAll('.sb-item').forEach(b=>b.classList.toggle('active', b.dataset.page===name));
  if(name==='schedule') loadScheduleFull();
  if(name==='modes') loadModesFull();
  if(name==='summary') loadSummaryFull();
  if(name==='insights') loadMarketFull();
  if(name==='control') loadControlFull();
  if(name==='notes') loadNotes();
  if(name==='files') loadFilesAccess();
  if(name==='chat') $('msg')?.focus();
}
document.addEventListener('click',(e)=>{
  const btn=e.target.closest('[data-page]');
  if(btn){ showPage(btn.dataset.page); $('sidebar')?.classList.remove('open'); }
});
$('open-settings-drawer')?.addEventListener('click',openSettingsDrawer);
$('sb-user-btn')?.addEventListener('click',openSettingsDrawer);

// ── mobile nav — the sidebar collapses to an icon rail with no room for
// labels below 860px (see app.css); this hamburger is the only way back in.
// Found live (2026-07-22, full frontend pass) that this was previously
// missing entirely — the old CSS already had a `.sidebar.open` rule but
// nothing anywhere ever added that class, so mobile users had zero way to
// reach 8 of the app's 12 destinations. Toggle + outside-tap-to-close.
$('menu-toggle')?.addEventListener('click',(e)=>{ e.stopPropagation(); $('sidebar')?.classList.toggle('open'); });
document.addEventListener('click',(e)=>{
  const sb=$('sidebar');
  if(sb && sb.classList.contains('open') && !sb.contains(e.target) && e.target.id!=='menu-toggle'){
    sb.classList.remove('open');
  }
});

// ── theme toggle (visual only — dark is the only theme wired; honest no-op) ──
$('theme-toggle')?.addEventListener('click',function(){
  toast('SAMMY is dark-mode only for now.');
});

// ── window controls — this is a browser tab, not a real OS window; be honest ─
document.querySelectorAll('.wc').forEach(b=>b.addEventListener('click',()=>toast('Running in your browser — no native window controls here.')));

// ── footer links — Found live (2026-07-29 UX audit): these were dead
// `<a href="#" onclick="return false">` — styled/hoverable like real links,
// clicked and did literally nothing, not even a toast. No Privacy/Terms/
// Support page exists in this app. Same "say so honestly" convention as the
// theme toggle / window controls above, instead of a silent dead link.
const FOOTER_MSG={ privacy:"No privacy policy page yet — most of what Sammy does runs locally on your machine; nothing here is sent anywhere except the connections you configure in Settings.", terms:"No terms-of-service page yet — Sammy is early and still evolving.", support:"No support page yet — for now, reach out via getsammy.in." };
document.querySelectorAll('.footer-link-btn').forEach(b=>b.addEventListener('click',()=>toast(FOOTER_MSG[b.dataset.footer]||"Not available yet.",4200)));

// ── notification bell — real count comes from guardian/proactive nudges only.
// Found live (2026-07-29 UX audit): bumpBell() existed but was NEVER called
// anywhere — the badge could physically never show anything but hidden/"0",
// so the bell looked like a live notification feature but was pure decoration.
// pollGuardian() below already receives real nudges from /api/guardian/nudge
// and /api/proactive/nudge; it now also bumps this badge so a nudge you
// missed (toast faded, tab was in the background) still shows as unread.
let bellCount=0;
function bumpBell(){ bellCount++; const b=$('bell-badge'); if(b){ b.hidden=false; b.textContent=String(Math.min(bellCount,9)); } }
$('bell-btn')?.addEventListener('click',()=>{
  const had=bellCount; bellCount=0; const b=$('bell-badge'); if(b) b.hidden=true;
  toast(had>0 ? `Cleared ${had} nudge${had>1?'s':''}.` : 'No unread nudges.');
});

// ── global search — routes to chat with a "search_web"-style command ────────
$('global-search')?.addEventListener('keydown',(e)=>{
  if(e.key==='Enter'){
    const q=e.target.value.trim(); if(!q) return;
    showPage('chat'); send(`search for ${q}`); e.target.value='';
  }
});

// ── hero greeting (time-of-day aware, REAL profile name) ─────────────────────
function renderHeroGreeting(briefing){
  const h=new Date().getHours();
  const part = h<5?'Night':h<12?'Morning':h<17?'Afternoon':h<21?'Evening':'Night';
  const name=(PROFILE.name||'friend').toUpperCase();
  const g=$('hero-greet'); if(g) g.textContent=`Good ${part}, ${name} 👋`;
  const pill=$('hero-pill');
  if(pill) pill.textContent = sending ? 'Thinking…' : (micActive ? 'Listening…' : 'Ready');
  // Found dead (overnight audit 2026-07-13): this function took `briefing` as
  // a parameter and never referenced it — weather, clothes rec, today's focus,
  // and "continue yesterday" were all fetched by loadBriefing() and just sat
  // in LAST_BRIEFING unused. This is exactly the "early morning briefing,
  // recommend clothes based on weather" behavior from the original product
  // spec — the backend was fully built, just never shown. Real data only,
  // same Rule Zero as everywhere else: a brand-new user with no weather/focus
  // yet gets the original static line, never a fabricated placeholder.
  const sub=$('hero-sub');
  if(sub && briefing){
    const bits=[];
    if(briefing.weather?.temp!=null){
      const w=briefing.weather;
      let line=`${Math.round(w.temp)}°C in ${briefing.city||'your area'}${w.desc?`, ${w.desc}`:''}`;
      // Show AQI right in the hero line when it's notable — a Good AQI isn't
      // worth the clutter, but Moderate-and-worse is exactly the kind of thing
      // you want surfaced without asking (2026-07-24).
      if(briefing.airQuality?.usAqi!=null && briefing.airQuality.usAqi>50){
        line+=` · AQI ${briefing.airQuality.usAqi} (${briefing.airQuality.band})`;
      }
      if(briefing.clothes) line+=` — ${briefing.clothes.split(';')[0]}`;
      bits.push(line);
    }
    if(briefing.todaysFocus) bits.push(`Today: ${briefing.todaysFocus}`);
    else if(briefing.continueYesterday?.hasData) bits.push(briefing.continueYesterday.summary);
    if(bits.length) sub.textContent=bits.join(' · ');
  }
}
setInterval(()=>renderHeroGreeting(LAST_BRIEFING), 5000);

// ── schedule timeline (dashboard preview + full page) — REAL /api/store data ──
function timelineHTML(list){
  if(!list.length) return '<div class="empty-state">Nothing on today\'s schedule yet — say "add gym at 6pm" in chat, or add one below.</div>';
  const nowMins=new Date().getHours()*60+new Date().getMinutes();
  return list.map(t=>{
    const isDone = t.status==='done';
    const isCurrent = !isDone && typeof t.mins==='number' && t.mins<9999 && Math.abs(t.mins-nowMins)<=20;
    const cls = isDone?'done':(isCurrent?'current':'');
    return `<div class="tl-item ${cls}">
      <div class="tl-rail"><span class="tl-dot"></span><span class="tl-line"></span></div>
      <div class="tl-body"><span class="tl-time">${t.mins<9999?t.time:'Anytime'}</span><span class="tl-title">${escapeHtml(t.title)}</span></div>
    </div>`;
  }).join('');
}
function escapeHtml(s){ return String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function renderTimelines(list){
  const dateStr=new Date().toLocaleDateString('en-US',{weekday:'short',month:'short',day:'numeric'});
  const d1=$('sched-date'); if(d1) d1.textContent=dateStr;
  const d2=$('sched-date-2'); if(d2) d2.textContent=dateStr;
  const body=$('timeline-body'); if(body) body.innerHTML=timelineHTML(list.slice(0,5));
  const full=$('timeline-full'); if(full) full.innerHTML=timelineHTML(list);
}
async function loadScheduleFull(){ await loadSchedule(); }
$('sched-add-btn')?.addEventListener('click', async ()=>{
  const v=$('sched-add-input').value.trim(); if(!v) return;
  $('sched-add-input').value='';
  await sendSilent(`add ${v} to my schedule`);
  loadSchedule();
});
$('sched-add-input')?.addEventListener('keydown',(e)=>{ if(e.key==='Enter'){ e.preventDefault(); $('sched-add-btn').click(); } });

// ── send a command through the real chat/action pipeline WITHOUT opening the
// chat page or rendering bubbles — used by dashboard buttons that just need
// the underlying hands/brain pipeline to run (schedule adds, quick actions).
async function sendSilent(text){
  try{
    const r=await api('/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:text,history:history.slice(-10)})});
    const d=await r.json();
    return d;
  }catch{ return null; }
}

// ── MODES / SCENES — real CRUD via /api/scenes; "run" via /api/action ───────
const MODE_META = {
  study:  { label:'Study Mode',   sub:'Focus & Study',    icon:'i-book' },
  build:  { label:'Focus Mode',   sub:'Deep Work',        icon:'i-focus' },
  chill:  { label:'Movie Mode',   sub:'Relax & Enjoy',    icon:'i-film' },
  gaming: { label:'Gaming Mode',  sub:'Performance Boost',icon:'i-gamepad' },
  weekend:{ label:'Weekend Mode', sub:'Relax & Unwind',   icon:'i-weekend' },
  peace:  { label:'Peace Mode',   sub:'Calm & Peaceful',  icon:'i-peace' },
};
function metaFor(name){
  return MODE_META[name] || { label: name.charAt(0).toUpperCase()+name.slice(1)+' Mode', sub: 'Custom scene', icon:'i-modes' };
}
async function fetchScenes(){
  try{ const d=await(await api('/api/scenes')).json(); return d.scenes||{}; }catch{ return {}; }
}
function modeCardHTML(name){
  const m=metaFor(name);
  return `<button class="mode-card" data-run-scene="${escapeHtml(name)}">
    <svg viewBox="0 0 24 24"><use href="#${m.icon}"/></svg>
    <span><strong>${escapeHtml(m.label)}</strong><em>${escapeHtml(m.sub)}</em></span>
  </button>`;
}
async function loadModes(){
  const scenes=await fetchScenes();
  const names=Object.keys(scenes);
  const grid=$('modes-grid');
  if(grid) grid.innerHTML = names.length ? names.slice(0,6).map(modeCardHTML).join('') : '<div class="empty-state">No scenes yet — create one in Modes.</div>';
}
async function loadModesFull(){
  const scenes=await fetchScenes();
  const names=Object.keys(scenes);
  const grid=$('modes-grid-full');
  if(grid) grid.innerHTML = names.length ? names.map(modeCardHTML).join('') : '<div class="empty-state">No scenes yet. Tell Sammy in Chat: "create scene focus with open vscode, volume 30".</div>';
}
async function runScene(name){
  toast(`Starting "${name}" mode…`);
  try{
    const r=await api('/api/action',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({command:`${name} mode`,confirm:true})});
    const d=await r.json();
    toast(d.message||(d.ok?'Done.':'Could not start that mode.'));
  }catch{ toast('Scene run failed.'); }
}
document.addEventListener('click',(e)=>{
  const b=e.target.closest('[data-run-scene]');
  if(b) runScene(b.dataset.runScene);
});
$('mode-quick')?.addEventListener('click', async ()=>{
  // "Quick Mode" has no dedicated scene by default — try running it as a real
  // scene; if none exists, say so honestly instead of pretending it worked.
  const scenes=await fetchScenes();
  if(scenes.quick){ runScene('quick'); }
  else toast('No "quick" scene saved yet — create one in Modes to enable Quick Mode.');
});

// ── SYSTEM CONTROL — reuses the SAME /api/action pipeline as chat "hands" ────
async function runControlCommand(cmd, needsConfirm){
  try{
    const r=await api('/api/action',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({command:cmd,confirm:!!needsConfirm})});
    const d=await r.json();
    if(d.type==='confirm'){
      if(confirm(d.message||'Confirm this action?')){
        const r2=await api('/api/action',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({command:cmd,confirm:true})});
        const d2=await r2.json(); toast(d2.message||'Done.');
      }
      return;
    }
    toast(d.message||(d.ok?'Done.':'That action failed.'));
  }catch{ toast('Action failed.'); }
}
function wireControlGrid(root){
  root?.querySelectorAll('.ctrl-btn').forEach(btn=>{
    if(btn.dataset.linkPc){ btn.addEventListener('click',linkThisPC); return; }
    if(btn.dataset.unavailable) { btn.addEventListener('click',()=>toast('Not wired to a real system action yet — honestly unavailable.')); return; }
    btn.addEventListener('click',()=>runControlCommand(btn.dataset.cmd, btn.dataset.confirm==='1'));
  });
}
// "Link Phone" — reuses the SAME tested "link this pc" chat command (server.js's
// /api/chat handler → core/claimLink.js). Real endpoint, real result: it will
// either link this PC to your account, say it's already linked, or honestly say
// "sign in first" (linking a device needs an account to link it TO). Once linked
// + signed in on your phone at getsammy.in, your phone's commands dispatch here.
async function linkThisPC(){
  toast('Linking this PC to your account…');
  try{
    const r=await api('/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({message:'link this pc'})});
    const d=await r.json();
    const msg=d.message||d.reply||'No response from Sammy.';
    toast(msg,7000);
    addBubble('sammy',msg,'hands');
  }catch{ toast('Could not reach Sammy to link this PC — is the app running?'); }
}
wireControlGrid($('ctrl-grid'));
function loadControlFull(){
  const full=$('ctrl-grid-full');
  if(full && !full.dataset.built){
    full.innerHTML = $('ctrl-grid').innerHTML;
    full.dataset.built='1';
    wireControlGrid(full);
  }
}

// ── MARKET & PRICES — real crypto (CoinGecko via /api/crypto) + real
// NIFTY/SENSEX (Yahoo via /api/live-data "markets") when available. Agriculture
// has NO real data source in this app — honestly marked unavailable, never faked.
function sparkSVG(up){
  const stroke = up ? 'var(--good)' : 'var(--bad)';
  const pts = up ? '0,16 8,12 16,13 24,7 32,9 44,2' : '0,4 8,8 16,6 24,12 32,10 44,17';
  return `<svg class="mkt-spark" viewBox="0 0 44 20"><polyline points="${pts}" fill="none" stroke="${stroke}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}
function mktRow(sym, price, pct){
  const up = pct>=0;
  return `<div class="mkt-row"><span class="mkt-sym">${escapeHtml(sym)}</span>${sparkSVG(up)}<span class="mkt-price">${price}</span><span class="mkt-chg ${up?'up':'down'}">${up?'+':''}${pct}%</span></div>`;
}
async function stocksHTML(){
  try{
    const d=await(await api('/api/live-data')).json();
    const m=d.markets;
    if(!m || (!m.nifty && !m.sensex)) return '<div class="empty-state">Index data unavailable right now (Yahoo Finance did not respond) — not shown rather than faked.</div>';
    const rows=[];
    if(m.nifty) rows.push(mktRow('NIFTY 50', m.nifty.price, m.nifty.pct));
    if(m.sensex) rows.push(mktRow('SENSEX', m.sensex.price, m.sensex.pct));
    return rows.join('');
  }catch{ return '<div class="empty-state">Index data unavailable right now.</div>'; }
}
async function cryptoHTML(){
  try{
    const d=await(await api('/api/crypto')).json();
    const list=d.crypto||[];
    if(!list.length) return '<div class="empty-state">Crypto data unavailable right now.</div>';
    return list.map(c=>mktRow(c.id.toUpperCase(), `$${c.usd}`, c.change24h ?? 0)).join('');
  }catch{ return '<div class="empty-state">Crypto data unavailable right now.</div>'; }
}
function agriHTML(){
  return '<div class="empty-state">Agriculture price data isn\'t connected yet — no real source is wired, so nothing fake is shown here.</div>';
}
async function renderMarketTab(tab, target){
  target.innerHTML='<div class="empty-state">Loading…</div>';
  if(tab==='stocks') target.innerHTML=await stocksHTML();
  else if(tab==='crypto') target.innerHTML=await cryptoHTML();
  else target.innerHTML=agriHTML();
}
function wireMarketTabs(tabsRoot, bodyEl){
  tabsRoot?.querySelectorAll('.tab').forEach(t=>{
    t.addEventListener('click',()=>{
      tabsRoot.querySelectorAll('.tab').forEach(x=>x.classList.remove('active'));
      t.classList.add('active');
      renderMarketTab(t.dataset.tab, bodyEl);
    });
  });
}
wireMarketTabs($('market-tabs'), $('market-tab-body'));
wireMarketTabs($('market-tabs-full'), $('market-tab-body-full'));
async function loadMarket(){ await renderMarketTab('stocks', $('market-tab-body')); }
async function loadMarketFull(){ await renderMarketTab('stocks', $('market-tab-body-full')); }

// ── 3-HOUR SUMMARY (Mails/WhatsApp/Telegram tabs) ───────────────────────────
// CONNECTOR-HONESTY FIX (2026-07-30, docs/sammy-build/53-CONNECTOR-HONESTY-
// AUDIT.md): this used to render a hardcoded "no inbox integration exists
// server-side" string for every tab, forever, regardless of real state — it
// never called GET /api/connectors (which has always existed and reports the
// real per-user connected status). Two real problems with that: (1) it's a
// false "doesn't exist" claim once real connectors DO exist server-side
// (gmail/whatsapp/telegram connectors are real, just not connected on this
// install), the same shape of bug as the founder's "I'm not capable of
// browsing the internet" finding; (2) it would keep lying even after a user
// actually connected one — the tile never re-checked anything. Fixed by
// fetching real status once and rendering from it, honestly distinguishing
// "not connected yet" (temporary, fixable) from "no such capability" (never
// claimed unless genuinely true), and never fabricating inbox/message content
// this dashboard doesn't actually fetch.
const CONNECTOR_TAB_MAP = { mail: 'gmail', whatsapp: 'whatsapp', telegram: 'telegram' };
let CONNECTOR_STATUS = {}; // connectorId -> {connected, name, ...} from /api/connectors
let CONNECTOR_STATUS_LOAD_FAILED = false;
function summaryTabText(tabKey){
  const cid = CONNECTOR_TAB_MAP[tabKey];
  const c = cid && CONNECTOR_STATUS[cid];
  if (!c) return CONNECTOR_STATUS_LOAD_FAILED ? 'Couldn\'t check connection status right now — try again shortly.' : 'Checking connection…';
  if (c.connected) return `${c.name} is connected — Sammy can use it in chat (e.g. "check my gmail"). This tile doesn't show a live inbox/message preview yet.`;
  return `${c.name} isn't connected yet — connecting it will let Sammy actually use it. This isn't a missing feature, just not authorized for this account yet.`;
}
function renderSummaryTab(tabKey){
  const body = $('summary-tab-body');
  if (body) body.innerHTML = `<div class="empty-state">${summaryTabText(tabKey)}</div>`;
}
async function loadConnectorStatus(){
  try{
    const d = await (await api('/api/connectors')).json();
    (d.connectors||[]).forEach(c=>{ CONNECTOR_STATUS[c.id] = c; });
  }catch{ CONNECTOR_STATUS_LOAD_FAILED = true; }
  const active = $('summary-tabs')?.querySelector('.tab.active')?.dataset?.tab || 'mail';
  renderSummaryTab(active);
}
function wireSummaryTabs(){
  $('summary-tabs')?.querySelectorAll('.tab').forEach(t=>{
    t.addEventListener('click',()=>{
      $('summary-tabs').querySelectorAll('.tab').forEach(x=>x.classList.remove('active'));
      t.classList.add('active');
      renderSummaryTab(t.dataset.tab);
    });
  });
}
wireSummaryTabs();
function relTime(iso){
  if(!iso) return '';
  const diffMs = Date.now() - new Date(iso).getTime();
  if(!isFinite(diffMs) || diffMs<0) return '';
  const mins=Math.round(diffMs/60000);
  if(mins<1) return 'just now';
  if(mins<60) return `${mins}m ago`;
  const hrs=Math.round(mins/60);
  if(hrs<24) return `${hrs}h ago`;
  return `${Math.round(hrs/24)}d ago`;
}
function updatesHTML(news){
  if(!news?.length) return '<div class="empty-state">No live news available right now.</div>';
  return news.slice(0,8).map(n=>`<div class="update-item"><span class="update-title">${escapeHtml(n.title)}</span><span class="update-time">${relTime(n.published)||'recent'}</span></div>`).join('');
}
// Use /api/live-data (not the raw /api/news) — it already has the server's
// real keyed→keyless news fallback (see server.js getLiveData), so "no news"
// is only ever shown when BOTH real sources genuinely came up empty.
async function loadUpdates(){
  try{
    const d=await(await api('/api/live-data')).json();
    const html=updatesHTML(d.news);
    const el=$('updates-list'); if(el) el.innerHTML=html;
  }catch{ const el=$('updates-list'); if(el) el.innerHTML='<div class="empty-state">News unavailable right now.</div>'; }
}
async function loadSummaryFull(){
  try{
    const d=await(await api('/api/live-data')).json();
    const el=$('updates-list-full'); if(el) el.innerHTML=updatesHTML(d.news);
  }catch{ const el=$('updates-list-full'); if(el) el.innerHTML='<div class="empty-state">News unavailable right now.</div>'; }
}

// ── in-app input modal — replaces window.prompt() (flagged in report 47 as a
// jarring native-OS dialog that breaks the dark-glass theme). Same shape as
// the browser prompt() it replaces: resolves the typed string, or null on
// cancel/Escape/backdrop-click/empty submit, so every call site below only
// needed prompt(...) swapped for await promptModal(...).
function promptModal(title, placeholder){
  return new Promise(resolve=>{
    const modal=$('qa-modal'), input=$('qa-modal-input'), ok=$('qa-modal-ok'), cancel=$('qa-modal-cancel');
    if(!modal||!input){ resolve(null); return; }
    $('qa-modal-title').textContent=title;
    input.value=''; input.placeholder=placeholder||'';
    modal.hidden=false;
    setTimeout(()=>input.focus(),10);
    function cleanup(val){
      modal.hidden=true;
      ok.removeEventListener('click',onOk);
      cancel.removeEventListener('click',onCancel);
      input.removeEventListener('keydown',onKey);
      modal.removeEventListener('mousedown',onBackdrop);
      resolve(val);
    }
    function onOk(){ cleanup(input.value.trim()||null); }
    function onCancel(){ cleanup(null); }
    function onKey(e){ if(e.key==='Enter'){ e.preventDefault(); onOk(); } else if(e.key==='Escape'){ e.preventDefault(); onCancel(); } }
    function onBackdrop(e){ if(e.target===modal) onCancel(); }
    ok.addEventListener('click',onOk);
    cancel.addEventListener('click',onCancel);
    input.addEventListener('keydown',onKey);
    modal.addEventListener('mousedown',onBackdrop);
  });
}

// ── QUICK ACTIONS — real natural-language commands through the chat/action
// pipeline (same one "hands" already uses). Each maps to a real intent.
const QA_COMMANDS = {
  open_site: async ()=>{ const site=await promptModal('Which website?','e.g. youtube.com'); return site?`open ${site}`:null; },
  play_music: async ()=>{ const q=await promptModal('Play what?','song, artist, or playlist'); return q?`play ${q}`:null; },
  search_web: async ()=>{ const q=await promptModal('Search for?','anything…'); return q?`search for ${q}`:null; },
  send_message: async ()=>{ showPage('chat'); $('msg')?.focus(); return null; },
  voice_note: async ()=>{ showPage('chat'); toggleMic($('mic-btn'), (t)=>send(t), 'hero-orb'); return null; },
  create_note: async ()=>{ showPage('notes'); $('note-add-input')?.focus(); return null; },
};
document.querySelectorAll('.qa-btn').forEach(btn=>{
  btn.addEventListener('click', async ()=>{
    const fn=QA_COMMANDS[btn.dataset.qa];
    if(!fn) return;
    const cmd=await fn();
    if(cmd){
      toast('Working on it…');
      const d=await sendSilent(cmd);
      toast(d?.message||d?.reply||'Done.');
      loadSchedule();
    }
  });
});

// ── NOTES — real GET/POST /api/store/notes ───────────────────────────────────
// Phase 8 (Founder Vision rebuild, 2026-07-17): "populate dashboard widgets
// immediately using Phase 3/4 context." Replaces the old static "no
// file-browser endpoint exists yet" placeholder with the REAL indexed
// data — same lazy-load-on-page-view pattern loadNotes()/loadScheduleFull()
// etc. already use.
async function loadFilesAccess(){
  const el=$('files-access-list'); if(!el) return;
  el.className='empty-state'; el.textContent='Loading what I\'ve indexed…';
  try{
    const d=await(await api('/api/files-access')).json();
    const categories=Array.isArray(d.categories)?d.categories:[];
    if(!categories.length){ el.className='empty-state'; el.textContent="Nothing indexed yet — I'll pick things up as you use your machine."; return; }
    el.className='files-access-grid';
    el.innerHTML=categories.map(c=>`
      <div class="files-access-cat">
        <div class="files-access-cat-head">${escapeHtml(c.label)} <span>${c.total}</span></div>
        ${c.recent.map(r=>`<div class="files-access-item" title="${escapeHtml(r.path||'')}">${escapeHtml(r.name||r.path||'')}</div>`).join('')}
      </div>`).join('');
  }catch{ el.className='empty-state'; el.textContent='Could not load your indexed files right now.'; }
}

async function loadNotes(){
  try{
    const d=await(await api('/api/store/notes')).json();
    const list=Array.isArray(d.value)?d.value:[];
    const el=$('notes-list');
    if(!el) return;
    el.innerHTML = list.length ? list.map(n=>`<div class="note-item">${escapeHtml(n.text||'')}</div>`).join('') : '<div class="empty-state">No notes yet.</div>';
  }catch{ const el=$('notes-list'); if(el) el.innerHTML='<div class="empty-state">Notes unavailable right now.</div>'; }
}
$('note-add-btn')?.addEventListener('click', async ()=>{
  const v=$('note-add-input').value.trim(); if(!v) return;
  $('note-add-input').value='';
  try{
    const cur=await(await api('/api/store/notes')).json();
    const list=Array.isArray(cur.value)?cur.value:[];
    list.push({text:v, at:new Date().toISOString()});
    await api('/api/store/notes',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({value:list})});
    loadNotes();
  }catch{ toast('Could not save note.'); }
});
$('note-add-input')?.addEventListener('keydown',(e)=>{ if(e.key==='Enter'){ e.preventDefault(); $('note-add-btn').click(); } });

// ── sidebar voice-command button — same mic pipeline as the chat bar ────────
$('sb-voice-btn')?.addEventListener('click', function(){
  showPage('chat');
  toggleMic(this, (t)=>send(t), 'hero-orb');
});

function initDashboard(){
  loadModes();
  loadMarket();
  loadUpdates();
  loadConnectorStatus();
  showPage('dashboard');
}

// ═════════════════════ BOOT ═════════════════════════════════════════════════
async function boot(){
  try{
    const d=await(await api('/api/profile')).json();
    PROFILE=d.profile||{}; COMPANION=PROFILE.companion_name||'Sammy';
    if(d.needsOnboarding){ $('onboarding').hidden=false; permStart(); }
    else{ $('app').hidden=false; initApp(); }
  }catch{ $('app').hidden=false; initApp(); }
}
boot();

// Installable-app support only — never gates core functionality. A browser
// without service-worker support (or a registration failure) must load and
// run exactly the same as before this existed. External file, not inline —
// this page's CSP has no 'unsafe-inline' for script-src by design.
if('serviceWorker' in navigator){
  window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').catch(() => {}); });
}
