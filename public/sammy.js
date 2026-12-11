// ═════════════════════════════════════════════════════════════════════════════
// SAMMY — shell, router and chat.
//
// External file, not inline: this server sends a strict CSP (script-src 'self'),
// so an inline <script> is blocked outright — the page renders and nothing runs.
// Found by running it, not by reading the header.
//
// ── THE ONE RULE ────────────────────────────────────────────────────────────
//
// Every word and every animation is driven by a REAL event from the mission
// runtime, or by a real response from a real endpoint. No timed fake progress,
// no shimmer while nothing is happening, no status not backed by something the
// backend actually said. When this says "Read 3 sources — all current",
// research_topic returned exactly that.
// ═════════════════════════════════════════════════════════════════════════════

const $ = (id) => document.getElementById(id);

// ── Icons ───────────────────────────────────────────────────────────────────
// One line-icon family: the <symbol> sprite at the top of sammy.html, drawn as
// <svg class="ic"><use href="#i-NAME"/></svg>. Stroke/size come from CSS (.ic),
// so every icon themes and animates the same way and nothing waits on a font.
function icon(name, cls) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', cls ? `ic ${cls}` : 'ic');
  svg.setAttribute('aria-hidden', 'true');
  const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  u.setAttribute('href', '#i-' + (document.getElementById('i-' + name) ? name : 'dashboard'));
  svg.appendChild(u);
  return svg;
}

// ── Sections. `render` is the panel; chat is special-cased (it owns the dock).
// Grouped for a calm sidebar: three daily items, three themed groups, and a
// collapsible "More" for the system/diagnostic panels. `sep` rows are headings;
// `sep` + `more` is the collapsible group (auto-opens when it holds the
// current section). Section ids / hash routes are unchanged.
const SECTIONS = [
  { id: 'dashboard', label: 'Home', icon: 'dashboard', title: 'Home',
    sub: '', render: (h) => (Panels.home ? Panels.home(h) : Panels.dashboard(h)) },
  { id: 'chat', label: 'Ask Sammy', icon: 'chat', title: 'Ask Sammy',
    sub: 'tell it what you want', chat: true },
  { id: 'history', label: 'Missions', icon: 'history', title: 'Missions',
    sub: 'every goal you gave Sammy', render: (h) => (Panels.missions ? Panels.missions(h) : Panels.history(h)) },
  { sep: 'Your day' },
  { id: 'brief', label: 'Brief', icon: 'summary', title: 'Daily brief',
    sub: 'your day in one glance', render: (h) => Panels.brief(h) },
  { id: 'reminders', label: 'Reminders', icon: 'reminders', title: 'Reminders',
    sub: 'still waiting on you', render: (h) => Panels.alarmsPanel(h, { onlyPending: true }) },
  { id: 'schedule', label: 'Scheduler', icon: 'schedule', title: 'Scheduler',
    sub: 'everything with a time on it', render: (h) => Panels.alarmsPanel(h, { onlyPending: false }) },
  { id: 'modes', label: 'Workflows', icon: 'modes', title: 'Workflows',
    sub: 'named sequences Sammy can run', render: (h) => Panels.modes(h) },
  { sep: 'Sammy\'s world' },
  { id: 'notes', label: 'Memory', icon: 'notes', title: 'Memory',
    sub: 'what Sammy knows about you', render: (h) => Panels.notes(h) },
  { id: 'files', label: 'Files', icon: 'files', title: 'Files',
    sub: 'what Sammy can find', render: (h) => Panels.files(h) },
  { id: 'browser', label: 'Browser', icon: 'browser', title: 'Browser',
    sub: 'Sammy\'s own browser, live', full: true, render: (h) => Panels.browser(h) },
  { id: 'control', label: 'Computer', icon: 'control', title: 'Computer',
    sub: 'what Sammy may and may not do', render: (h) => Panels.control(h) },
  { sep: 'More', more: true },
  { id: 'summary', label: 'Summary', icon: 'files', title: 'Summary',
    sub: 'what actually happened', render: (h) => Panels.summary(h) },
  { id: 'insights', label: 'Insights', icon: 'insights', title: 'Insights',
    sub: 'measured, not estimated', render: (h) => Panels.insights(h) },
  { id: 'tools', label: 'Tools', icon: 'tools', title: 'Tools',
    sub: 'the actions Sammy can take', render: (h) => Panels.tools(h) },
  { id: 'remote', label: 'Remote', icon: 'remote', title: 'Remote',
    sub: 'use Sammy from your phone', render: (h) => Panels.remote(h) },
  { id: 'settings', label: 'Settings', icon: 'settings', title: 'Settings',
    sub: 'identity, voice, models, data', render: (h) => settings(h), hidden: true },
];

// ── Build the nav ───────────────────────────────────────────────────────────
let navTarget = $('nav');
let navMoreToggle = null;
const NAV_MORE_KEY = 'sammy-nav-more';
function setNavMore(open, persist) {
  const grp = document.getElementById('navMore');
  if (!grp || !navMoreToggle) return;
  grp.hidden = !open;
  navMoreToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  navMoreToggle.classList.toggle('open', open);
  if (persist) { try { localStorage.setItem(NAV_MORE_KEY, open ? '1' : '0'); } catch { /* ignore */ } }
}
for (const s of SECTIONS) {
  if (s.sep && s.more) {
    // Collapsible group: a real button so it works with the keyboard.
    const t = Panels.el('button', 'nav-sep nav-more-toggle');
    t.type = 'button';
    t.setAttribute('aria-controls', 'navMore');
    t.append(Panels.el('span', null, s.sep), icon('chevron-down', 'nav-more-chev'));
    t.onclick = () => setNavMore(document.getElementById('navMore').hidden, true);
    $('nav').appendChild(t);
    navMoreToggle = t;
    const grp = Panels.el('div', 'nav-more');
    grp.id = 'navMore';
    $('nav').appendChild(grp);
    navTarget = grp;
    continue;
  }
  if (s.sep) { navTarget = $('nav'); $('nav').appendChild(Panels.el('div', 'nav-sep', s.sep)); continue; }
  if (s.hidden) continue; // reachable from the gear / hash route, not the list
  const b = Panels.el('button', 'nav-item');
  b.dataset.id = s.id;
  b.append(icon(s.icon), Panels.el('span', null, s.label));
  b.onclick = () => go(s.id);
  navTarget.appendChild(b);
}
{
  let open = false;
  try { open = localStorage.getItem(NAV_MORE_KEY) === '1'; } catch { /* ignore */ }
  setNavMore(open, false);
}

// ── Router ──────────────────────────────────────────────────────────────────
let current = null;

// Route through the View Transition helper (sammy-fx.js) when it is there; it
// falls back to an immediate swap, so navigation never depends on it.
function go(id) {
  if (window.SammyFx?.transition) window.SammyFx.transition(() => goNow(id));
  else goNow(id);
}

function goNow(id) {
  const s = SECTIONS.find((x) => x.id === id) || SECTIONS[0];
  current = s.id;
  location.hash = s.id;
  document.body.classList.remove('nav-open');

  for (const b of document.querySelectorAll('.nav-item')) b.classList.toggle('active', b.dataset.id === s.id);
  document.body.dataset.section = s.id;
  // Keep the active item visible: open "More" when the section lives there.
  if (document.querySelector(`#navMore .nav-item[data-id="${s.id}"]`)) setNavMore(true, false);
  $('title').textContent = s.title;
  const sub = Panels.el('span', 'sub', s.sub || '');
  $('title').appendChild(sub);

  const view = $('view');
  Panels.unmountBrowser?.(); // stop the live-frame polling of a panel being left
  view.replaceChildren();

  if (s.chat) { $('dock').hidden = false; mountChat(view); return; }
  $('dock').hidden = true;

  // A full-bleed panel (the browser) owns the whole view — no padded column.
  if (s.full) {
    const fill = Panels.el('div', 'fill');
    view.appendChild(fill);
    Promise.resolve(s.render(fill)).catch((e) => fill.appendChild(Panels.errBox(e)));
    return;
  }

  const pad = Panels.el('div', 'pad' + (['tools', 'control', 'insights', 'files'].includes(s.id) ? ' wide' : ''));
  if (s.id === 'dashboard' && _pendingGreeting) {
    const banner = Panels.el('div', 'panel');
    banner.style.cssText = 'margin-bottom:12px;border-color:var(--accent)';
    banner.textContent = _pendingGreeting;
    pad.appendChild(banner);
    _pendingGreeting = null;
  }
  view.appendChild(pad);
  // Skeleton placeholders until the panel appends its first real content (or
  // fails). Removed on the first child, on error, or after a 20s safety cap.
  const dropSkeleton = window.SammyFx?.skeleton?.(pad);
  view.scrollTop = 0;
  // Panels are async. A thrown fetch shows the endpoint that failed, never a
  // blank screen that reads as "nothing here".
  let settled = false;
  setTimeout(() => {
    if (settled || !pad.isConnected) return;
    const n = Panels.el('p', 'slow-note', 'Still loading. Sammy’s server is slow to answer right now; this will fill in when it does.');
    n.setAttribute('role', 'status'); pad.prepend(n);
  }, 6000);
  Promise.resolve(s.render(pad)).catch((e) => pad.appendChild(Panels.errBox(e))).finally(() => { settled = true; pad.querySelector(':scope > .slow-note')?.remove(); dropSkeleton?.(); });
}

Panels.reload = () => go(current);
Panels.runGoal = (goal) => { go('chat'); setTimeout(() => send({ goal }), 60); };

window.addEventListener('hashchange', () => {
  const id = location.hash.slice(1);
  if (id && id !== current) go(id);
});

// ── Theme ───────────────────────────────────────────────────────────────────
try {
  const saved = localStorage.getItem('sammy-theme');
  if (saved) document.documentElement.setAttribute('data-theme', saved);
  // ?theme=light|dark previews a theme for this tab only (not saved).
  const q = new URLSearchParams(location.search).get('theme');
  if (q === 'light' || q === 'dark') document.documentElement.setAttribute('data-theme', q);
} catch { /* private mode: follow the system */ }

$('theme').onclick = (e) => {
  // Circular reveal via the View Transition API when available (sammy-fx.js).
  if (window.SammyFx?.toggleTheme) { window.SammyFx.toggleTheme(e); return; }
  const cur = document.documentElement.getAttribute('data-theme');
  const systemDark = matchMedia('(prefers-color-scheme: dark)').matches;
  const next = cur ? (cur === 'dark' ? 'light' : 'dark') : (systemDark ? 'light' : 'dark');
  document.documentElement.setAttribute('data-theme', next);
  try { localStorage.setItem('sammy-theme', next); } catch { /* ignore */ }
};
$('navToggle').onclick = () => document.body.classList.toggle('nav-open');

// ── Auto-collapsing sidebar (desktop only — see the media query in CSS) ────
// Expands the instant the pointer is near it, collapses the instant it
// leaves. A small linger delay on close only, so moving the mouse across the
// rail toward a nav item doesn't flicker collapsed between the rail and the
// hover-zone strip.
(function setupSidebarHover() {
  const app = document.querySelector('.app');
  const side = $('side');
  let closeTimer = null;

  const expand = () => { clearTimeout(closeTimer); app.classList.add('side-expanded'); };
  const scheduleCollapse = () => {
    clearTimeout(closeTimer);
    // A pinned sidebar (button in the sidebar header) stays open.
    closeTimer = setTimeout(() => { if (!app.classList.contains('pinned')) app.classList.remove('side-expanded'); }, 220);
  };

  side.addEventListener('mouseenter', expand);
  side.addEventListener('mouseleave', scheduleCollapse);

  // A slim always-present hover strip at the screen edge, so a user does not
  // have to already be over the (currently narrow) rail to trigger it.
  const zone = document.createElement('div');
  zone.className = 'side-hover-zone';
  document.body.appendChild(zone);
  zone.addEventListener('mouseenter', expand);
  zone.addEventListener('mouseleave', () => {
    // Only collapse from here if the pointer did not land on the sidebar
    // itself (which owns its own enter/leave pair above).
    setTimeout(() => { if (!side.matches(':hover')) scheduleCollapse(); }, 30);
  });
})();

$('settingsGear').onclick = () => go('settings');

// ── Interactive logomark ─────────────────────────────────────────────────────
// The spark inside the sidebar mark leans toward the real cursor position —
// a genuine, bounded parallax computed from actual mousemove events, capped
// to a small radius so it reads as "alive" rather than as a tracking gimmick.
// This lives entirely on this page and reacts to the user's own pointer; it
// is not, and must never be confused with, a simulation of Sammy's actions
// elsewhere on the screen.
(function setupLogomark() {
  const mark = $('logomark');
  const spark = $('lgSpark');
  if (!mark || !spark) return;
  const MAX = 6; // px — how far the spark may lean off-center
  let raf = null;

  const onMove = (e) => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = null;
      const r = mark.getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      const dx = e.clientX - cx, dy = e.clientY - cy;
      const dist = Math.hypot(dx, dy) || 1;
      const scale = Math.min(MAX, dist / 14) / dist;
      spark.style.transform = `translate(-50%,-50%) translate(${dx * scale}px,${dy * scale}px)`;
    });
  };
  document.addEventListener('mousemove', onMove, { passive: true });
})();

// ── Status chips + identity ─────────────────────────────────────────────────
async function refreshStatus() {
  try {
    const j = await (await fetch('/api/v3/status')).json();
    chip('c-browser', j.browser?.open, j.browser?.open ? 'browser ready' : 'browser closed');
    chip('c-model', j.models?.structuredAvailable, j.models?.structuredAvailable ? 'model ready' : 'no model');
    const pct = j.headroom?.stats?.reductionPct;
    chip('c-headroom', j.headroom?.available,
      j.headroom?.available ? (pct ? `saving ${pct}%` : 'compression on') : 'compression off');
  } catch {
    chip('c-browser', false, 'browser'); chip('c-model', false, 'offline'); chip('c-headroom', false, 'compression');
  }
}
function chip(id, on, label) {
  const el = $(id);
  el.className = 'chip ' + (on ? 'on' : 'off');
  el.querySelector('span').textContent = label;
}

(async function identity() {
  try {
    const p = await (await fetch('/api/profile')).json();
    const name = p.profile?.name || 'You';
    $('who-name').textContent = name;
    $('avatar').textContent = String(name).trim().charAt(0).toUpperCase() || 'S';
    $('who-sub').textContent = p.profile?.companion_name ? `with ${p.profile.companion_name}` : 'local install';
  } catch { $('who-name').textContent = 'Local'; }
})();
$('who').onclick = () => go('settings');

refreshStatus();
setInterval(refreshStatus, 6000);

// ── Alarm ring + guardian nudges ─────────────────────────────────────────────
// GAP FOUND (2026-09-17): the old frontend (public/app.js) polled
// /api/alarms/due and /api/guardian/nudge to actually surface a fired
// reminder or a guardian check-in; this newer frontend never did. A reminder
// created here (create_reminder, or the settings "guardian check-ins" list)
// would sit correctly in the store and show up if you opened the Reminders
// panel, but nothing ever told you it was time — the backend fired it into a
// queue nobody was reading. Ports that same real polling here so a reminder
// this app creates is one it can also actually deliver.
function toast(text, ms = 7000) {
  const stack = $('toastStack');
  if (!stack || !text) return;
  const t = Panels.el('div', 'toast', text);
  t.onclick = () => dismissToast(t);
  stack.appendChild(t);
  setTimeout(() => dismissToast(t), ms);
}
function dismissToast(t) {
  if (!t.isConnected) return;
  t.classList.add('out');
  setTimeout(() => t.remove(), 260);
}

let _ringingAlarmId = null;
async function pollAlarmsDue() {
  try {
    const d = await (await fetch('/api/alarms/due')).json();
    if (d.alarm && d.alarm.id !== _ringingAlarmId) {
      _ringingAlarmId = d.alarm.id;
      $('alarmLabel').textContent = d.alarm.label || 'Reminder';
      $('alarmRing').hidden = false;
    }
  } catch { /* a missed poll tick just tries again next interval */ }
}
$('alarmDismiss').onclick = async () => {
  $('alarmRing').hidden = true;
  const id = _ringingAlarmId; _ringingAlarmId = null;
  if (id) await fetch('/api/alarms/dismiss', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) }).catch(() => {});
};
$('alarmSnooze').onclick = async () => {
  $('alarmRing').hidden = true;
  const id = _ringingAlarmId; _ringingAlarmId = null;
  if (id) await fetch('/api/alarms/snooze', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, minutes: 10 }) }).catch(() => {});
};

async function pollGuardianNudge() {
  try {
    const d = await (await fetch('/api/guardian/nudge')).json();
    if (d.nudge?.text) toast(d.nudge.text, 9000);
  } catch { /* a missed poll tick just tries again next interval */ }
}

// DEMO MODE (2026-09-17): reminder popups and guardian toasts switched off at the
// user's request ("make it stop those reminders"). Re-enable by restoring these three lines.
// pollAlarmsDue();
// setInterval(pollAlarmsDue, 20_000);
// setInterval(pollGuardianNudge, 45_000);

// ── SETTINGS panel (lives here — it touches shell state like the theme) ─────
async function settings(host) {
  const [prof, keys, voices, dev, resid] = await Promise.allSettled([
    Panels.get('/api/profile'), Panels.get('/api/keys/status'),
    Panels.get('/api/voices'), Panels.get('/api/device/profile'), Panels.get('/api/data/residency'),
  ]);
  const P = prof.status === 'fulfilled' ? prof.value?.profile : null;
  const K = keys.status === 'fulfilled' ? keys.value : null;
  const V = voices.status === 'fulfilled' ? voices.value : null;
  const D = dev.status === 'fulfilled' ? dev.value : null;
  const R = resid.status === 'fulfilled' ? resid.value : null;

  if (P) {
    const p = Panels.panel('You');
    p.appendChild(Panels.row('Name', P.name || '—'));
    p.appendChild(Panels.row('Sammy calls itself', P.companion_name || 'Sammy'));
    p.appendChild(Panels.row('Language', P.language || '—'));
    p.appendChild(Panels.row('Onboarded', P.onboarded ? 'yes' : 'no',
      [Panels.tag(P.onboarded ? 'complete' : 'incomplete', P.onboarded ? 't-ok' : 't-warn')]));
    host.appendChild(p);
  }

  const pa = Panels.panel('Appearance');
  const trow = Panels.row('Theme', 'Follows your system unless you pick one', [
    Panels.btn('System', () => { document.documentElement.removeAttribute('data-theme'); try { localStorage.removeItem('sammy-theme'); } catch {} }),
    Panels.btn('Light', () => { document.documentElement.setAttribute('data-theme', 'light'); try { localStorage.setItem('sammy-theme', 'light'); } catch {} }),
    Panels.btn('Dark', () => { document.documentElement.setAttribute('data-theme', 'dark'); try { localStorage.setItem('sammy-theme', 'dark'); } catch {} }),
  ]);
  pa.appendChild(trow);
  // Shared palettes (public/sammy-themes.json), when that file exists.
  const pals = window.SammyFx?.palettes?.() || [];
  if (pals.length) {
    const active = window.SammyFx.activePalette();
    const buttons = [Panels.btn('Carbon', () => { window.SammyFx.setPalette(null); Panels.reload(); }, active ? 'btn sm' : 'btn sm solid')];
    for (const t of pals) buttons.push(Panels.btn(t.name || t.label || t.id, () => { window.SammyFx.setPalette(t.id); Panels.reload(); }, active === t.id ? 'btn sm solid' : 'btn sm'));
    pa.appendChild(Panels.row('Palette', 'Colour set for dark mode', buttons));
  }
  host.appendChild(pa);

  if (K) {
    const p = Panels.panel('Model pool', K.poolAvailable ? 'shared free tier available' : 'shared pool down');
    p.appendChild(Panels.el('div', 'hint',
      'Sammy ships with a shared free pool (Groq, Gemini, OpenRouter). It is always tried FIRST. When it is capped, add your own key below from any provider and Sammy keeps going on your quota — paste as many as you want, from as many providers as you want.'));
    p.appendChild(Panels.row('Shared pool', K.poolAvailable ? 'available' : 'unavailable',
      [Panels.tag(K.poolAvailable ? 'ok' : 'down', K.poolAvailable ? 't-ok' : 't-bad')]));
    host.appendChild(p);
  }
  await autonomyPanel(host);
  await displayWorkingPanel(host);
  await browsersPanel(host);
  await Panels.widgetsSettingsPanel(host);
  await byokPanel(host);
  await historyLockPanel(host);
  await yourVoicePanel(host);

  if (V?.voices?.length) {
    const p = Panels.panel('Voice', `${V.voices.length} available`);
    // BUG FOUND (2026-09-17): this posted {id} to /api/voice/use, which is
    // actually the voice-CLONE on/off toggle — it reads req.body.enabled,
    // which was never sent, so `!!undefined` is false: picking ANY preset
    // voice silently disabled an enrolled clone and never selected the voice
    // you clicked. The route that actually persists a chosen preset voice is
    // /api/voice/select with {voice}. Fixed to call that one, and to reflect
    // the real current selection so the list doesn't lie about what's active.
    const renderVoiceRow = (v) => {
      const row = Panels.row(v.label || v.id, [v.tone, v.accent].filter(Boolean).join(' · '), [
        v.id === V.selected
          ? Panels.tag('selected', 't-ok')
          : Panels.btn('Use', async (ev) => {
              ev.target.disabled = true;
              const r = await fetch('/api/voice/select', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ voice: v.id }),
              }).then((x) => x.json()).catch((e) => ({ error: String(e) }));
              if (r.error) { alert('Could not select that voice: ' + r.error); ev.target.disabled = false; return; }
              Panels.reload();
            }),
      ]);
      return row;
    };
    for (const v of V.voices.slice(0, 8)) p.appendChild(renderVoiceRow(v));
    host.appendChild(p);
  }

  if (D) {
    const p = Panels.panel('This install');
    p.appendChild(Panels.row('Installation ID', D.installationId || '—'));
    p.appendChild(Panels.row('Platform', D.platform || '—'));
    if (R) p.appendChild(Panels.row('Data residency', R.residency || R.mode || 'local disk'));
    host.appendChild(p);
  }

  const pd = Panels.panel('Your data');
  pd.appendChild(Panels.el('div', 'hint',
    'Everything Sammy knows lives on this machine. Export takes a copy; delete is permanent and is not undone by an export you took earlier.'));
  pd.appendChild(Panels.row('Export everything', 'a JSON copy of memory, settings and history', [
    Panels.btn('Download', () => { window.location.href = '/api/backup/export'; }),
  ]));
  pd.appendChild(Panels.row('Delete everything', 'memory, conversations, missions, integrations', [
    // BUG FOUND (2026-09-17): this sent {confirm: true}; the route requires
    // the exact phrase {confirmation: "DELETE MY DATA"} and rejects anything
    // else with 400 — so this button could never actually delete anything,
    // no matter how many confirm() dialogs were clicked through. Fixed to
    // send the field the route actually checks, and — since this is truly
    // irreversible — upgraded from two clickable dialogs to typing the exact
    // phrase, so a reflex double-click can't trigger it either.
    Panels.btn('Delete…', async () => {
      const typed = prompt('This permanently deletes ALL Sammy data on this machine — memory, conversations, missions, integrations. This cannot be undone.\n\nType DELETE MY DATA to confirm:');
      if (typed !== 'DELETE MY DATA') { if (typed !== null) alert('Did not match — nothing was deleted.'); return; }
      const r = await fetch('/api/data/delete', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'everything', confirmation: 'DELETE MY DATA' }),
      }).then((x) => x.json()).catch((e) => ({ error: String(e) }));
      alert(r.error ? 'Failed: ' + r.error : 'Deleted.');
      Panels.reload();
    }, 'btn sm danger'),
  ]));
  host.appendChild(pd);
}

// ── Your voice — record or drop a sample, then Sammy speaks in it ───────────
// The browser does the audio work (decode → mono 24 kHz → 16-bit WAV) so the
// server needs no ffmpeg; /api/voice/enroll just stores the WAV. The clone runs
// on a local engine on this machine — the sample never leaves it.
function encodeWav(samples, sampleRate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(buf);
}

async function toVoiceWav(arrayBuffer, maxSec = 40) {
  const AC = window.AudioContext || window.webkitAudioContext;
  const ac = new AC();
  let decoded;
  try { decoded = await ac.decodeAudioData(arrayBuffer.slice(0)); } finally { try { ac.close(); } catch {} }
  const sr = 24000;
  const len = Math.max(1, Math.floor(Math.min(decoded.duration, maxSec) * sr));
  const off = new OfflineAudioContext(1, len, sr);
  const src = off.createBufferSource();
  src.buffer = decoded; src.connect(off.destination); src.start(0);
  const data = (await off.startRendering()).getChannelData(0);
  let sum = 0; for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
  return { wav: encodeWav(data, sr), seconds: data.length / sr, rms: Math.sqrt(sum / data.length) };
}

function bytesToBase64(u8) {
  let s = ''; const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
  return btoa(s);
}

async function yourVoicePanel(host) {
  let st = null;
  try { st = await Panels.get('/api/voice/status'); } catch { /* panel still useful without it */ }
  const p = Panels.panel('Your voice', st?.enrolled ? 'enrolled' : 'not set up');
  p.appendChild(Panels.el('div', 'hint',
    'Record 20–40 seconds of your own voice, or drop an audio file. Sammy then speaks in it. It runs on a local engine on this machine, so the sample never leaves it. Use a quiet room and one speaker.'));

  // Consent gate — the clone must be of the person using this, or someone who agreed.
  const consentRow = Panels.el('label', 'hint');
  consentRow.style.cssText = 'display:flex;gap:8px;align-items:center;cursor:pointer;margin:6px 0 10px';
  const consent = document.createElement('input'); consent.type = 'checkbox';
  consentRow.appendChild(consent);
  consentRow.appendChild(document.createTextNode('This is my own voice.'));
  p.appendChild(consentRow);

  const status = Panels.el('div', 'hint', '');
  const preview = document.createElement('audio'); preview.controls = true; preview.hidden = true; preview.style.cssText = 'width:100%;margin:8px 0';
  let pending = null; // { wav: Uint8Array, seconds }

  const saveBtn = Panels.btn('Save as my voice', async (ev) => {
    if (!pending) return;
    ev.target.disabled = true; status.textContent = 'Saving…';
    const r = await fetch('/api/voice/enroll', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audio: bytesToBase64(pending.wav) }),
    }).then((x) => x.json()).catch((e) => ({ error: String(e) }));
    if (r.error) { status.textContent = 'Could not save: ' + (r.message || r.error); ev.target.disabled = false; return; }
    status.textContent = 'Saved. Turn on "Speak in my voice" below.';
    Panels.reload();
  });
  saveBtn.hidden = true;

  const load = async (arrayBuffer) => {
    status.textContent = 'Preparing audio…';
    try {
      const { wav, seconds, rms } = await toVoiceWav(arrayBuffer);
      if (seconds < 10) { status.textContent = `Only ${seconds.toFixed(0)}s of audio — use at least 20s for a good clone.`; return; }
      if (rms < 0.005) { status.textContent = 'That audio is almost silent. Check the mic or the file and try again.'; return; }
      pending = { wav, seconds };
      preview.src = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }));
      preview.hidden = false; saveBtn.hidden = false;
      status.textContent = `Ready: ${seconds.toFixed(0)}s${seconds < 20 ? ' (20s+ sounds better)' : ''}. Play it, then save.`;
    } catch (e) {
      status.textContent = 'Could not read that audio. Try a WAV, MP3 or M4A file.';
    }
  };

  // Record from the mic
  let rec = null, chunks = [], tick = null, startedAt = 0;
  const recBtn = Panels.btn('● Record', async () => {
    if (rec) { rec.stop(); return; }
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: true } }); }
    catch { status.textContent = 'Microphone blocked. Allow the mic for this page and try again.'; return; }
    chunks = []; rec = new MediaRecorder(stream);
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    rec.onstop = async () => {
      clearInterval(tick); stream.getTracks().forEach((t) => t.stop());
      const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
      rec = null; recBtn.textContent = '● Record'; refresh();
      await load(await blob.arrayBuffer());
    };
    startedAt = Date.now(); rec.start();
    recBtn.textContent = '■ Stop';
    tick = setInterval(() => {
      const s = (Date.now() - startedAt) / 1000;
      status.textContent = `Recording… ${s.toFixed(0)}s (aim for 20–40s)`;
      if (s >= 40 && rec) rec.stop();
    }, 250);
  });

  // Drop or pick a file
  const fileIn = document.createElement('input'); fileIn.type = 'file'; fileIn.hidden = true;
  fileIn.accept = 'audio/*,video/mp4,.wav,.mp3,.m4a,.ogg,.webm,.mp4';
  fileIn.onchange = async () => { const f = fileIn.files?.[0]; if (f) await load(await f.arrayBuffer()); fileIn.value = ''; };
  const pickBtn = Panels.btn('Choose a file', () => fileIn.click());

  const drop = Panels.el('div', 'hint', 'Drop an audio file here');
  drop.style.cssText = 'border:1.5px dashed var(--accent);border-radius:12px;padding:18px;text-align:center;margin:8px 0;opacity:.9';
  drop.ondragover = (e) => { e.preventDefault(); drop.style.opacity = '1'; };
  drop.ondragleave = () => { drop.style.opacity = '.9'; };
  drop.ondrop = async (e) => {
    e.preventDefault(); drop.style.opacity = '.9';
    if (!consent.checked) { status.textContent = 'Tick the box above first.'; return; }
    const f = e.dataTransfer?.files?.[0]; if (f) await load(await f.arrayBuffer());
  };

  const refresh = () => { const ok = consent.checked; recBtn.disabled = !ok && !rec; pickBtn.disabled = !ok; };
  consent.onchange = refresh; refresh();

  const actions = Panels.el('div', 'row');
  actions.appendChild(recBtn); actions.appendChild(pickBtn); actions.appendChild(fileIn);
  p.appendChild(actions); p.appendChild(drop); p.appendChild(preview); p.appendChild(saveBtn); p.appendChild(status);

  if (st?.enrolled) {
    p.appendChild(Panels.row('Speak in my voice',
      st.cloneServerUp ? 'voice engine is running' : 'voice engine is not running yet — replies use the normal voice until it is',
      [Panels.btn(st.enabled ? 'Turn off' : 'Turn on', async (ev) => {
        ev.target.disabled = true;
        const r = await fetch('/api/voice/use', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !st.enabled }),
        }).then((x) => x.json()).catch((e) => ({ error: String(e) }));
        if (r.error) { alert(r.message || r.error); ev.target.disabled = false; return; }
        Panels.reload();
      })]));
  }
  host.appendChild(p);
}

// ── Autonomy mode — how much Sammy does without asking ──────────────────────
async function autonomyPanel(host) {
  let st;
  try { st = await Panels.get('/api/v3/mode'); } catch (e) { host.appendChild(Panels.errBox(e)); return; }
  const INFO = {
    observe: ['Observe', 'Looks, reads, researches and plans. Changes nothing on your computer.'],
    assist: ['Assist', 'Does ordinary work. Asks before anything risky: replacing a file, writing outside its folder, reading your screen, commands.'],
    autonomous: ['Autonomous', 'Carries multi-step work through. May create new files in your own folders and read the windows it works in without asking. Deleting, overwriting, commands and anything sent to other people still ask.'],
  };
  const p = Panels.panel('How much Sammy does on its own', INFO[st.mode]?.[0] || st.mode);
  for (const id of st.modes || []) {
    const [name, what] = INFO[id] || [id, ''];
    p.appendChild(Panels.row(name, what, [
      id === st.mode ? Panels.tag('current', 't-ok') : Panels.btn('Use', async (ev) => {
        ev.target.disabled = true;
        const r = await fetch('/api/v3/mode', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: id }) })
          .then((x) => x.json()).catch((e) => ({ error: String(e) }));
        if (r.error) { alert('Could not change the mode: ' + r.error); ev.target.disabled = false; return; }
        Panels.reload();
      }),
    ]));
  }
  p.appendChild(Panels.el('div', 'hint', 'Applies from the next thing you ask. A mission already running keeps the mode it started in.'));
  host.appendChild(p);
}

// ── Display working — force opened apps to the foreground, or leave them ────
async function displayWorkingPanel(host) {
  let st;
  try { st = await Panels.get('/api/v3/display-working'); } catch (e) { host.appendChild(Panels.errBox(e)); return; }

  const p = Panels.panel('Show Sammy working');
  p.appendChild(Panels.el('div', 'hint',
    'When on, an app Sammy opens is actively brought to the front so you can watch it happen. When off, it opens without stealing focus from what you\'re doing — the result still shows up in chat either way.'));

  const row = Panels.el('div', 'row');
  row.appendChild(Panels.el('div', 't', st.enabled ? 'Showing Sammy work' : 'Working quietly'));
  const label = document.createElement('label');
  label.className = 'toggle';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = st.enabled;
  cb.onchange = async () => {
    await fetch('/api/v3/display-working', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: cb.checked }),
    }).catch(() => {});
    Panels.reload();
  };
  const tr = document.createElement('span'); tr.className = 'tr';
  label.append(cb, tr);
  const right = Panels.el('div', 'right'); right.appendChild(label);
  row.appendChild(right);
  p.appendChild(row);
  host.appendChild(p);
}

// ── Browsers — real detection, per-user priority ────────────────────────────
// Fixes the reported bug: Sammy could only ever find Chrome/Edge, so a user
// whose actual browser is JioSphere or Comet saw it "only work in Chrome".
// Detection is real (agent/v3/browserDetect.js checks actual install paths);
// this panel just lets each user pick their own order.
async function browsersPanel(host) {
  let data;
  try { data = await Panels.get('/api/v3/browsers'); } catch (e) { host.appendChild(Panels.errBox(e)); return; }

  const p = Panels.panel('Browsers', `${data.installed.length} found on this machine`);
  p.appendChild(Panels.el('div', 'hint',
    'Sammy opens whichever of these is first in your list. Different people have different browsers installed — Chrome, JioSphere, Comet, Edge — so this is per-device, not hardcoded.'));

  const order = data.priority.length ? data.priority : data.installed.filter((b) => b.controllable).map((b) => b.id);
  const byId = new Map(data.installed.map((b) => [b.id, b]));

  const list = Panels.el('div');
  list.style.marginTop = '10px';
  function redraw() {
    list.replaceChildren();
    order.forEach((id, i) => {
      const b = byId.get(id);
      if (!b) return;
      const row = Panels.el('div', 'row');
      row.appendChild(Panels.el('div', 't', `${i + 1}. ${b.label}`));
      const right = Panels.el('div', 'right');
      if (i > 0) right.appendChild(Panels.btn('↑', () => { [order[i - 1], order[i]] = [order[i], order[i - 1]]; save(); }));
      if (i < order.length - 1) right.appendChild(Panels.btn('↓', () => { [order[i], order[i + 1]] = [order[i + 1], order[i]]; save(); }));
      row.appendChild(right);
      list.appendChild(row);
    });
    const notInstalled = data.installed.filter((b) => !order.includes(b.id));
    for (const b of notInstalled) {
      const row = Panels.el('div', 'row');
      row.appendChild(Panels.el('div', 't', b.label));
      const tags = [];
      if (!b.controllable) tags.push(Panels.tag('cannot control yet', 't-warn'));
      else tags.push(Panels.btn('Add to priority', () => { order.push(b.id); save(); }, 'btn sm solid'));
      const right = Panels.el('div', 'right'); tags.forEach((t) => right.appendChild(t));
      row.appendChild(right);
      list.appendChild(row);
    }
  }
  async function save() {
    redraw();
    await fetch('/api/v3/browsers/priority', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ order }),
    }).catch(() => {});
  }
  redraw();
  p.appendChild(list);

  const uncontrollable = data.installed.filter((b) => !b.controllable);
  if (uncontrollable.length) {
    p.appendChild(Panels.el('div', 'hint',
      `Also detected: ${uncontrollable.map((b) => b.label).join(', ')} — installed, but Sammy cannot control ${uncontrollable.length > 1 ? 'these' : 'this'} yet (different automation protocol, not Chromium-based).`));
  }
  host.appendChild(p);
}

// ── BYOK panel — bring your own key, any of six providers, unlimited keys ──
// Works inside the installed desktop app: no prompt()/alert()/confirm() (Electron does not support them) — an inline field instead.
const PROVIDER_META = {
  groq:       { label: 'Groq',       url: 'https://console.groq.com/keys',                   free: true,  hint: 'gsk_… — free tier, very fast. Best place to start.' },
  gemini:     { label: 'Google Gemini', url: 'https://aistudio.google.com/apikey',           free: true,  hint: 'AIza… — free tier from Google AI Studio.' },
  openrouter: { label: 'OpenRouter', url: 'https://openrouter.ai/keys',                      free: true,  hint: 'sk-or-… — many free and paid models behind one key.' },
  openai:     { label: 'OpenAI',     url: 'https://platform.openai.com/api-keys',            free: false, hint: 'sk-… — GPT models (paid).' },
  anthropic:  { label: 'Anthropic',  url: 'https://console.anthropic.com/settings/keys',     free: false, hint: 'sk-ant-… — Claude models (paid).' },
  deepseek:   { label: 'DeepSeek',   url: 'https://platform.deepseek.com/api_keys',          free: false, hint: 'sk-… — DeepSeek models (low cost).' },
};

async function byokPanel(host) {
  let data;
  try { data = await Panels.get('/api/v3/keys'); }
  catch (e) { host.appendChild(Panels.errBox(e)); return; }

  const total = data.providers.reduce((n, p) => n + ((data.keys[p] || {}).count || 0), 0);
  const p = Panels.panel('Your own API keys', total ? `${total} key${total === 1 ? '' : 's'} saved` : 'needed to start');
  p.appendChild(Panels.el('div', 'hint', total
    ? 'Sammy uses your key to think. Add more than one for backup; if one is rate-limited Sammy moves to the next.'
    : 'Sammy runs on your own computer and uses an AI key that belongs to you. Pick any provider below, create a free key on their site (about two minutes), paste it here, and Sammy is ready.'));
  const note = Panels.el('div', 'hint'); note.style.margin = '6px 0 2px'; p.appendChild(note);
  const say = (t, bad) => { note.textContent = t; note.style.color = bad ? 'var(--bad)' : 'var(--ok)'; };

  for (const provider of data.providers.slice().sort((x, y) => (PROVIDER_META[y]?.free ? 1 : 0) - (PROVIDER_META[x]?.free ? 1 : 0))) {
    const meta = PROVIDER_META[provider]; if (!meta) continue;
    const info = data.keys[provider] || { count: 0, preview: [] };
    const row = Panels.el('div', 'row'); row.style.alignItems = 'flex-start'; row.style.flexWrap = 'wrap';
    const box = Panels.el('div'); box.style.cssText = 'min-width:0;flex:1 1 220px';
    const title = Panels.el('div', 't', meta.label); if (meta.free) title.append(' ', Panels.tag('free tier', 't-ok'));
    box.append(title, Panels.el('div', 's', meta.hint));
    const link = document.createElement('a'); link.href = meta.url; link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = 'Get a key ↗'; link.style.cssText = 'font-size:12.5px;color:var(--accent);margin-top:4px;display:inline-block';
    box.appendChild(link);
    if (info.preview.length) { const chips = Panels.el('div'); chips.style.cssText = 'display:flex;gap:5px;flex-wrap:wrap;margin-top:6px'; for (const prev of info.preview) { const ch = Panels.el('span', 'mono', prev); ch.style.fontSize = '11px'; chips.appendChild(ch); } box.appendChild(chips); }
    row.appendChild(box);

    const right = Panels.el('div', 'right'); right.style.cssText = 'display:flex;gap:8px;align-items:center;flex-wrap:wrap';
    right.appendChild(Panels.tag(`${info.count} key${info.count === 1 ? '' : 's'}`, info.count ? 't-ok' : 't-mute'));
    const input = document.createElement('input'); input.type = 'password'; input.autocomplete = 'off'; input.spellcheck = false; input.placeholder = 'Paste key'; input.setAttribute('aria-label', `${meta.label} API key`);
    input.style.cssText = 'width:190px;height:34px;padding:0 12px;border-radius:10px;border:1px solid var(--line-hi);background:var(--carbon-2);color:var(--fg);font:13px var(--mono)';
    const save = Panels.btn('Save', async () => {
      const keys = input.value.split(/[\n,\s]+/).map((s) => s.trim()).filter(Boolean); if (!keys.length) { say('Paste a key first.', true); return; }
      save.disabled = true;
      const r = await fetch('/api/v3/keys', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider, keys }) }).then((x) => x.json()).catch((e) => ({ ok: false, error: String(e) }));
      save.disabled = false;
      if (!r.ok) { say('Could not save: ' + (r.error || 'unknown error'), true); return; }
      input.value = '';
      say(r.added ? `Saved ${r.added} ${meta.label} key${r.added === 1 ? '' : 's'}.` + (r.rejected ? ` ${r.rejected} did not look valid.` : '') + ' Sammy is ready.' : 'That did not look like a valid ' + meta.label + ' key.', !r.added);
      if (r.added) setTimeout(() => Panels.reload(), 900);
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save.click(); } });
    right.append(input, save);
    if (info.count) {
      let armed = false;
      const clear = Panels.btn('Remove all', async () => {
        if (!armed) { armed = true; clear.textContent = 'Click again to confirm'; setTimeout(() => { armed = false; clear.textContent = 'Remove all'; }, 4000); return; }
        await fetch(`/api/v3/keys/${provider}`, { method: 'DELETE' }).catch(() => {}); Panels.reload();
      }, 'btn sm danger');
      right.appendChild(clear);
    }
    row.appendChild(right);
    p.appendChild(row);
  }
  p.appendChild(Panels.el('div', 'hint', 'Your keys stay on this computer, are never shown back in full, and are never sent to the AI — they are only used to sign requests to the provider you chose.'));
  host.appendChild(p);
}

// ── Chat history encryption ──────────────────────────────────────────────────
async function historyLockPanel(host) {
  let st;
  try { st = await Panels.get('/api/v3/history/lock'); } catch (e) { host.appendChild(Panels.errBox(e)); return; }

  const p = Panels.panel('Chat history', st.enabled ? (st.unlocked ? 'locked, unlocked now' : 'locked') : 'not locked');
  p.appendChild(Panels.el('div', 'hint',
    'This is a Sammy-specific passphrase you set — not your Google or Windows password. '
    + 'Nothing outside this browser can check either of those, so nothing here claims to. '
    + 'When locked, your history file is deleted and rewritten as AES-256-GCM ciphertext; '
    + 'the passphrase is never stored anywhere — a wrong one fails to decrypt, which is the whole check.'));

  if (!st.enabled) {
    const row = Panels.el('div', 'row');
    row.appendChild(Panels.btn('Set a passphrase and lock it', async () => {
      const pass = prompt('Choose a passphrase to encrypt your chat history (at least 4 characters). Write it down — there is no recovery.');
      if (!pass) return;
      const r = await fetch('/api/v3/history/lock', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ passphrase: pass }),
      }).then((x) => x.json()).catch((e) => ({ ok: false, error: String(e) }));
      if (!r.ok) { alert('Could not enable: ' + (r.error || 'unknown')); return; }
      alert('History is now encrypted.');
      Panels.reload();
    }, 'btn solid'));
    p.appendChild(row);
  } else {
    p.appendChild(Panels.row('Status', st.unlocked ? 'unlocked for this server session' : 'locked — needs the passphrase to read',
      [Panels.tag(st.unlocked ? 'unlocked' : 'locked', st.unlocked ? 't-warn' : 't-ok')]));
    const row = Panels.el('div', 'row');
    const right = Panels.el('div', 'right');
    if (st.unlocked) {
      right.appendChild(Panels.btn('Lock now', async () => {
        await fetch('/api/v3/history/lock-again', { method: 'POST' }).catch(() => {});
        Panels.reload();
      }));
    }
    right.appendChild(Panels.btn('Turn off encryption', async () => {
      const pass = prompt('Enter your passphrase to decrypt and turn off encryption:');
      if (!pass) return;
      const r = await fetch('/api/v3/history/disable-lock', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ passphrase: pass }),
      }).then((x) => x.json()).catch((e) => ({ ok: false, error: String(e) }));
      if (!r.ok) { alert('Wrong passphrase, or: ' + (r.error || 'unknown')); return; }
      alert(`Decrypted and restored ${r.restored} mission(s) as plain storage.`);
      Panels.reload();
    }, 'btn sm danger'));
    row.appendChild(right);
    p.appendChild(row);
  }
  host.appendChild(p);
}

// ── The unlock screen shown in place of chat when history is locked ─────────
async function historyLocked() {
  try { const st = await Panels.get('/api/v3/history/lock'); return st.enabled && !st.unlocked; }
  catch { return false; }
}

function lockScreen() {
  const wrap = Panels.el('div', 'pad');
  wrap.style.cssText = 'max-width:420px;margin:80px auto;text-align:center';
  const lockBadge = Panels.el('div', 'lock-badge');
  lockBadge.appendChild(icon('lock'));
  wrap.append(lockBadge, Panels.el('h2', null, 'Chat history is locked'));
  wrap.appendChild(Panels.el('p', 'hint', 'Enter your passphrase to unlock it for this session.'));
  const inp = document.createElement('input');
  inp.type = 'password';
  inp.placeholder = 'Passphrase';
  inp.setAttribute('aria-label', 'Passphrase');
  inp.style.cssText = 'width:100%;margin:16px 0;text-align:center;font-size:15px;padding:12px';
  const go = Panels.btn('Unlock', async () => {
    const r = await fetch('/api/v3/history/unlock', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ passphrase: inp.value }),
    }).then((x) => x.json()).catch((e) => ({ ok: false, error: String(e) }));
    if (!r.ok) { inp.value = ''; inp.placeholder = 'Wrong passphrase — try again'; inp.focus(); return; }
    Panels.reload();
  }, 'btn solid');
  go.style.width = '100%';
  inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') go.click(); });
  wrap.append(inp, go);
  setTimeout(() => inp.focus(), 50);
  return wrap;
}

// ═══════════════════════════════════════════════════════════════════════════
// CHAT
// ═══════════════════════════════════════════════════════════════════════════
let missionId = null;
let running = false;
let lastGoal = '';
let deepResearch = false;
let attachments = [];       // { name, size, kind, text? }
let allowTools = null;      // null = every tool Sammy has

// Loaded once per page load from the REAL on-disk store (core/missionStore.js
// writes memory/v3_missions.json — this device, this Sammy install, survives a
// restart). Not localStorage: the ask was history that lives with "Sammy's
// files", and the backend already durably persists every finished mission.
let historyLoaded = false;

async function mountChat(view) {
  const thread = Panels.el('div', 'thread');
  thread.id = 'thread';
  view.appendChild(thread);

  if (!historyLoaded) {
    historyLoaded = true;
    if (await historyLocked()) {
      view.replaceChildren();
      view.appendChild(lockScreen(view));
      return;
    }
    // Quiet placeholder while the saved conversation loads (never a blank page).
    const loading = Panels.el('div', 'thread-loading');
    loading.setAttribute('role', 'status');
    loading.append(Panels.el('i'), Panels.el('i'), Panels.el('i'));
    loading.setAttribute('aria-label', 'Loading your conversation');
    thread.appendChild(loading);
    try { await loadHistory(thread); } finally { loading.remove(); }
  }
  if (!thread.querySelector('.turn')) hero(thread);
  renderAttachments();
  updateCtxNote();
  toBottom(true);
}

async function loadHistory(thread) {
  let data;
  try { data = await Panels.get('/api/v3/missions/history'); } catch { return; }
  const missions = (data?.missions || []).slice().reverse(); // oldest first, matching a real conversation
  for (const m of missions) replayMission(thread, m);
}

/** Render a PAST mission exactly like a live one, minus the live activity line. */
function replayMission(thread, m) {
  const turn = Panels.el('div', 'turn');
  const bubble = Panels.el('div', 'bubble', m.goal || '(no goal recorded)');
  turn.appendChild(bubble);

  const reply = Panels.el('div', 'reply');
  const box = Panels.el('div', 'answer' + (m.state === 'cancelled' ? ' stopped' : m.report?.succeeded ? '' : ' failed'));
  renderMarkdown(m.report?.summary || '(no answer recorded)', box);
  const research = (m.steps || []).find((s) => s.tool === 'research_topic' && s.result?.sources?.length);
  if (research) box.appendChild(sourceList(research.result.sources));
  reply.appendChild(box);

  const verified = (m.steps || []).filter((s) => s.verification === 'verified').length;
  reply.appendChild(details(m.steps || [], { modelCalls: m.modelCalls }, verified));

  if (m.startedAt) {
    const when = Panels.el('div', 'hint', new Date(m.startedAt).toLocaleString());
    when.style.marginTop = '8px';
    reply.appendChild(when);
  }
  turn.appendChild(reply);
  thread.appendChild(turn);
}

// One icon per capability category — matches the "why" line so a glance at
// the badge already tells you what kind of work that example does.
const HERO_ICON = {
  research: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
  browser: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  computer: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  memory: '<path d="M12 2a5 5 0 0 0-5 5v1H6a3 3 0 0 0 0 6h1v3a3 3 0 0 0 6 0v-1h1a3 3 0 0 0 0-6h-1V7a5 5 0 0 0-5-5z"/>',
};
function hero(thread) {
  const h = Panels.el('div', 'hero');
  h.id = 'hero';
  const glow = Panels.el('div', 'hero-glow');
  const t = Panels.el('h2', null, 'What do you want done?');
  const p = Panels.el('p', null,
    "Say it in your own words. I'll work out the steps, use my browser and your computer to do it, then show you exactly what I verified.");
  const cards = Panels.el('div', 'cards');
  const CARDS = [
    ['Find the best laptops under ₹1 lakh right now for coding and AI, compare three current options and tell me which to buy.',
     "Research · checks every source's publication date", 'research'],
    ['Research the best budget laptops this year and save a comparison as an Excel sheet.',
     'Browser · reads real pages · verifies where it landed', 'browser'],
    ['Open Notepad on my computer.', 'Computer control · confirms the window actually opened', 'computer'],
    ['Remember that my preferred code editor is Zed.', 'Memory · reads it back to prove it saved', 'memory'],
  ];
  CARDS.forEach(([text, why, kind], i) => {
    const b = Panels.el('button', 'card');
    b.style.animationDelay = `${i * 70}ms`;
    const badge = Panels.el('div', 'card-icon');
    badge.innerHTML = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${HERO_ICON[kind] || ''}</svg>`;
    b.append(badge, Panels.el('b', null, text), Panels.el('span', null, why));
    b.addEventListener('pointermove', (e) => {
      const r = b.getBoundingClientRect();
      b.style.setProperty('--mx', `${e.clientX - r.left}px`);
      b.style.setProperty('--my', `${e.clientY - r.top}px`);
    });
    b.onclick = () => send({ goal: text });
    cards.appendChild(b);
  });
  h.append(glow, t, p, cards);
  thread.appendChild(h);
}

// ── Composer extras ─────────────────────────────────────────────────────────
$('btn-deep').onclick = () => {
  deepResearch = !deepResearch;
  $('btn-deep').classList.toggle('on', deepResearch);
  updateCtxNote();
};

$('btn-attach').onclick = () => $('filepick').click();

$('filepick').onchange = async (e) => {
  for (const f of e.target.files) {
    const isText = /^(text\/|application\/(json|javascript|xml))/.test(f.type)
      || /\.(txt|md|json|csv|js|ts|py|html|css|log|yml|yaml)$/i.test(f.name);
    const att = { name: f.name, size: f.size, kind: isText ? 'text' : (f.type.startsWith('image/') ? 'image' : 'binary') };
    if (isText) {
      // Text is INLINED into the goal — that is real: the model reads it.
      att.text = (await f.text()).slice(0, 40000);
    }
    attachments.push(att);
  }
  e.target.value = '';
  renderAttachments();
};

function renderAttachments() {
  const host = $('attached');
  if (!host) return;
  host.replaceChildren();
  attachments.forEach((a, i) => {
    const f = Panels.el('div', 'file');
    const kindIc = icon(a.kind === 'image' ? 'image' : 'file', 'file-ic');
    f.append(kindIc, Panels.el('span', 'file-name', a.name));
    if (a.kind !== 'text') {
      // Say plainly what will and will not happen. An attachment that silently
      // does nothing is a lie told with an icon.
      f.appendChild(Panels.el('span', 'file-warn', a.kind === 'image' ? 'name only' : 'not readable'));
    }
    const x = Panels.el('button', 'file-x');
    x.type = 'button';
    x.setAttribute('aria-label', `Remove ${a.name}`);
    x.appendChild(icon('x'));
    x.onclick = () => { attachments.splice(i, 1); renderAttachments(); };
    f.appendChild(x);
    host.appendChild(f);
  });
}

// Tool picker — the model is only ever offered what is ticked here.
$('btn-tools').onclick = async (ev) => {
  document.querySelectorAll('.menu').forEach((m) => m.remove());
  let data;
  try { data = await Panels.get('/api/v3/tools'); } catch { return; }

  const menu = Panels.el('div', 'menu');
  const r = ev.currentTarget.getBoundingClientRect();
  menu.style.left = `${Math.max(12, r.left)}px`;
  menu.style.bottom = `${window.innerHeight - r.top + 8}px`;
  menu.style.maxHeight = '58vh';
  menu.style.overflowY = 'auto';
  menu.appendChild(Panels.el('small', null, 'Sammy is only offered the tools you tick. Unticked tools are not withheld politely — they are never sent.'));

  const all = Panels.el('button');
  all.type = 'button';
  all.append(Panels.el('span', 'tick-slot'), Panels.el('span', null, allowTools ? 'Allow every tool' : 'Every tool allowed'));
  if (!allowTools) all.firstChild.appendChild(icon('check'));
  all.onclick = () => { allowTools = null; menu.remove(); updateCtxNote(); };
  menu.append(all, Panels.el('div', 'sep'));

  for (const t of data.tools) {
    const b = Panels.el('button');
    b.type = 'button';
    const on = !allowTools || allowTools.includes(t.id);
    const slot = Panels.el('span', 'tick-slot');
    if (on) slot.appendChild(icon('check'));
    b.append(slot, Panels.el('span', null, t.id));
    b.setAttribute('role', 'menuitemcheckbox');
    b.setAttribute('aria-checked', on ? 'true' : 'false');
    if (t.requiresConfirmation) b.appendChild(Panels.el('span', 'k', 'asks first'));
    b.onclick = (e) => {
      e.stopPropagation();
      if (!allowTools) allowTools = data.tools.map((x) => x.id);
      allowTools = allowTools.includes(t.id) ? allowTools.filter((x) => x !== t.id) : [...allowTools, t.id];
      if (allowTools.length === data.tools.length) allowTools = null;
      menu.remove(); updateCtxNote();
    };
    menu.appendChild(b);
  }
  document.body.appendChild(menu);
  setTimeout(() => document.addEventListener('click', function off() {
    menu.remove(); document.removeEventListener('click', off);
  }, { once: true }), 0);
};

// Dictation uses the browser's own recogniser where present, and says so when
// it is absent rather than showing a mic that does nothing.
//
// TOGGLE, not push-to-talk: click once to start listening CONTINUOUSLY — it
// keeps listening through pauses in speech, live-updating the input — and it
// only stops when clicked again. Chrome's recognizer still auto-ends a
// "continuous" session after a silence timeout even when told not to; the
// original one-shot version surfaced that as the mic quietly switching off
// mid-sentence. While the user has NOT asked to stop, an unexpected `onend` is
// treated as that timeout and the session is restarted.
//
// TWO REAL BUGS FOUND LIVE (reported: "it was continuing and transcribing
// that some where around 10-15 times... it was not going ahead"):
//
//   1. NO RESTART GUARD. onend called startMicSession() immediately and
//      synchronously, with no minimum delay and no cap. If the mic hiccups
//      (a device conflict, a permission re-prompt, a driver glitch) the
//      recogniser can end the instant it starts, producing a tight
//      start/end/start/end loop — the "10-15 times" is exactly what that
//      loop looks like, and enough rapid SpeechRecognition churn can starve
//      the event loop other UI interactions (Send, Enter) run on, matching
//      "it was not going ahead" while it kept transcribing.
//   2. MIC STAYED ON DURING A MISSION. Nothing stopped dictation when a
//      message was sent, so it kept listening and overwriting the input
//      while a mission was already streaming — of no use and a source of
//      exactly this kind of confusion.
let micRec = null;
let micWantsListening = false;
let micBaseText = '';
let micRestartCount = 0;
let micSessionStartedAt = 0;
const MIC_MAX_FAST_RESTARTS = 4;   // consecutive near-instant restarts = a real problem, not silence
const MIC_FAST_RESTART_MS = 800;   // an onend faster than this after onstart is NOT a normal pause
const MIC_RESTART_DELAY_MS = 350;  // floor between sessions — the fix for the tight loop

$('btn-mic').onclick = () => {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { alert('This browser has no speech recognition. Chrome and Edge do.'); return; }

  if (micWantsListening) { stopMic(); return; }

  // A browser runs one recogniser at a time — dictation takes the mic from
  // the wake listener, and stopMic() hands it back.
  wakePause();
  micWantsListening = true;
  micRestartCount = 0;
  micBaseText = $('input').value ? $('input').value + ' ' : '';
  $('btn-mic').classList.add('on');
  startMicSession(SR);
};

function stopMic() {
  micWantsListening = false;
  $('btn-mic').classList.remove('on');
  try { micRec?.stop(); } catch { /* already stopped */ }
  wakeResumeSoon();
}

// A mission starting is not the moment to keep listening — see bug 2 above.
function stopMicIfListening() { if (micWantsListening) stopMic(); }

function startMicSession(SR) {
  const rec = new SR();
  micRec = rec;
  micSessionStartedAt = Date.now();
  rec.lang = 'en-IN';
  rec.continuous = true;
  rec.interimResults = true;

  rec.onresult = (e) => {
    micRestartCount = 0; // real audio arrived — the loop-guard above is for false starts, not this
    let finalText = '', interim = '';
    for (let i = 0; i < e.results.length; i++) {
      const t = e.results[i][0].transcript;
      if (e.results[i].isFinal) finalText += t; else interim += t;
    }
    if (finalText) micBaseText += finalText + ' ';
    $('input').value = micBaseText + interim;
    $('input').dispatchEvent(new Event('input'));
  };
  rec.onerror = (e) => {
    // 'no-speech' is normal silence, not a failure — let onend's restart logic
    // handle it. Anything else (permission denied, no mic) is a real failure.
    if (e.error !== 'no-speech' && micWantsListening) {
      stopMic();
      if (e.error === 'not-allowed') alert('Microphone access was denied.');
    }
  };
  rec.onend = () => {
    if (!micWantsListening) return;
    // Guard against the tight restart loop: an onend within MIC_FAST_RESTART_MS
    // of onstart is a false start, not a natural pause. A few in a row means
    // something is genuinely wrong with the mic, not that the user is quiet.
    if (Date.now() - micSessionStartedAt < MIC_FAST_RESTART_MS) {
      micRestartCount += 1;
      if (micRestartCount > MIC_MAX_FAST_RESTARTS) {
        stopMic();
        alert('Your microphone keeps stopping immediately — this usually means another app has it open, or the browser permission needs re-granting. Dictation has been turned off.');
        return;
      }
    } else {
      micRestartCount = 0; // it ran for a real stretch — reset the guard
    }
    setTimeout(() => { if (micWantsListening) startMicSession(SR); }, MIC_RESTART_DELAY_MS);
  };
  try { rec.start(); } catch { /* a stray double-start on some browsers — ignore */ }
}

// ── "Hey Sammy" wake word ────────────────────────────────────────────────────
// Always-on listening while this page is open: say "Hey Sammy, open YouTube"
// and it runs as if typed. "Hey Sammy" alone opens an 8-second window for the
// command. Uses the browser's own speech recognition (Chrome/Edge), so nothing
// is recorded or sent anywhere Sammy controls — and it only ever acts on a
// sentence that starts with the wake phrase, so ordinary talk in the room is
// ignored. On by default; the topbar button turns it off, remembered per browser.
const WAKE_RE = /\b(?:hey|hi|hello|ok|okay|hay)[\s,]+(?:sammy|sammie|sammi|sami|samy|samey|summy|semmy|sam)\b[\s,.!?]*/i;
const WAKE_WINDOW_MS = 8000;
let wakeRec = null;
let wakeOn = false;          // the user wants wake-word listening
let wakePaused = false;      // temporarily yielded the mic to dictation
let wakeAwaitUntil = 0;      // heard "Hey Sammy" alone — next sentence is the command
let wakeFastStarts = 0;
let wakeStartedAt = 0;

function wakeSetUi(state) {
  const b = $('wakeBtn');
  if (!b) return;
  if (wakeInBackground) state = listenAllowed ? 'on' : 'off';   // the button mirrors the laptop's own listener
  b.classList.toggle('on', state !== 'off');
  b.classList.toggle('awake', state === 'awake');
  b.setAttribute('aria-pressed', String(state !== 'off'));
  $('wakeLabel').textContent = state === 'awake' ? 'Listening…' : state === 'off' ? `Hey Sammy (${(wakeInBackground && listenWhy) || 'off'})` : !listenAllowed ? `Hey Sammy (${listenWhy || 'not listening'})` : 'Hey Sammy';
}

function wakeRun(command) {
  const goal = String(command || '').trim();
  wakeAwaitUntil = 0;
  wakeSetUi('on');
  if (goal.length < 3) return;
  // "Explain this" and "I'm stuck…" are about the SCREEN, so they go to the
  // side panel, which sits beside whatever the user is looking at — not to
  // this dashboard, which may not even be visible.
  const assistKind = /^(explain|what('?s| is) (this|that|on (my|the) screen)|help me understand|what am i looking at)\b/i.test(goal) ? 'explain'
    : /\b(i('?m| am) stuck|take me (to|there)|how do i (get|go) to|where (is|do i find)|show me where)\b/i.test(goal) ? 'do' : null;
  if (assistKind) {
    toast(`Heard: "${goal}" — opening the side panel`, 4000);
    fetch('/api/v3/assist/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: assistKind, text: assistKind === 'explain' ? goal.replace(/^explain( this| that)?\s*/i, '') : goal }) })
      .catch(() => toast('Could not open the side panel.'));
    return;
  }
  if (running) { toast('Sammy is still working on the last one — say it again in a moment.'); return; }
  toast(`Heard: "${goal}"`, 4000);
  _nextFromWake = true;
  send({ goal });
}
// A spoken request's LONG answer also goes to the side panel: the user who
// spoke may not be looking at this dashboard at all.
let _nextFromWake = false;

function wakeHandleFinal(text) {
  const t = String(text || '').trim();
  if (!t) return;
  const m = WAKE_RE.exec(t);
  if (m) {
    const rest = t.slice(m.index + m[0].length).trim();
    if (rest.length >= 3) { wakeRun(rest); return; }
    wakeAwaitUntil = Date.now() + WAKE_WINDOW_MS;
    wakeSetUi('awake');
    setTimeout(() => { if (wakeAwaitUntil && Date.now() >= wakeAwaitUntil) { wakeAwaitUntil = 0; if (wakeOn) wakeSetUi('on'); } }, WAKE_WINDOW_MS + 50);
    return;
  }
  if (wakeAwaitUntil && Date.now() < wakeAwaitUntil) wakeRun(t);
}

// Phase 18: the tray / first-run consent / pause / mic-off / quiet hours decide whether the mic MAY open (voice/listenState.js).
// Until the first answer from the server nothing opens; the mic light the tray shows is what this page reports below, not what it hopes.
let listenAllowed = false;
let listenWhy = '';
// The laptop's background listener is already hearing "Hey Sammy". A second ear in this page ran every command twice.
let wakeInBackground = false;
const LISTEN_WHY = { not_asked: 'ask first', declined: 'off', paused: 'paused', mic_off: 'mic off', quiet: 'quiet hours' };
// "Open" means the recogniser's audio actually started (audiostart) — rec.start() not throwing proves nothing (Electron has no speech service).
let wakeMicOpen = false;
let wakeLastReport = { active: null, at: 0 };
function wakeReport(force) {
  const active = Boolean(wakeRec && wakeMicOpen);
  if (!force && active === wakeLastReport.active && Date.now() - wakeLastReport.at < 8000) return;   // only changes (and an 8 s heartbeat) leave the page
  wakeLastReport = { active, at: Date.now() };
  fetch('/api/listen/report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ active: Boolean(wakeRec && wakeMicOpen) }) }).catch(() => {}); }
async function listenPoll() {
  let s = null;
  try { s = await fetch('/api/listen/state').then((r) => r.json()); } catch { return; }
  if (!s || s.ok === false) return;
  if (!s.consent.asked) {   // plain-browser first run (the desktop app asks before its window opens)
    const startWin = confirm('Start Sammy with Windows?\n\n(OK = yes, Cancel = no. You can change this later.)');
    const listen = confirm('Listen for "Hey Sammy" with the microphone?\n\n(OK = yes, Cancel = no. Nothing listens until you say yes.)');
    await fetch('/api/listen/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'consent', startWithWindows: startWin, listen }) }).catch(() => {});
    return listenPoll();
  }
  listenAllowed = s.allowed; listenWhy = LISTEN_WHY[s.reason] || ''; wakeInBackground = s.background === true;
  if ((!listenAllowed || wakeInBackground) && wakeRec) wakeStop();
  else if (listenAllowed && wakeOn && !wakeRec) wakeStart();
  wakeSetUi(wakeOn ? (wakeAwaitUntil ? 'awake' : 'on') : 'off');
  if (!wakeInBackground) wakeReport();   // the background listener reports its own mic
}
setInterval(listenPoll, 5000); listenPoll();

function wakeStart() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR || !wakeOn || wakePaused || wakeRec || !listenAllowed || wakeInBackground) return;
  const rec = new SR();
  wakeRec = rec;
  wakeStartedAt = Date.now();
  rec.lang = 'en-IN';
  rec.continuous = true;
  rec.interimResults = false;
  rec.onresult = (e) => {
    wakeFastStarts = 0;
    for (let i = e.resultIndex; i < e.results.length; i++) {
      if (e.results[i].isFinal) wakeHandleFinal(e.results[i][0].transcript);
    }
  };
  rec.onaudiostart = () => { wakeMicOpen = true; wakeReport(); };
  rec.onerror = (e) => {
    wakeMicOpen = false; wakeReport();
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
      wakeSetEnabled(false);
      toast('Microphone permission is blocked, so "Hey Sammy" is off. Allow the mic for this page to use it.', 9000);
    }
  };
  rec.onend = () => {
    wakeRec = null; wakeMicOpen = false; wakeReport();
    if (!wakeOn || wakePaused) return;
    // Same guard as dictation: a recogniser that dies the instant it starts
    // must not become a tight restart loop.
    if (Date.now() - wakeStartedAt < MIC_FAST_RESTART_MS) {
      if (++wakeFastStarts > MIC_MAX_FAST_RESTARTS) {
        wakeSetEnabled(false);
        toast('The microphone keeps stopping (another app may be using it), so "Hey Sammy" is off.', 9000);
        return;
      }
    } else wakeFastStarts = 0;
    setTimeout(wakeStart, MIC_RESTART_DELAY_MS);
  };
  try { rec.start(); wakeReport(); } catch { wakeRec = null; }
}

function wakeStop() {
  const r = wakeRec;
  wakeRec = null; wakeMicOpen = false;
  try { r?.abort(); } catch { /* already stopped */ }
  wakeReport();
}

function wakePause() { wakePaused = true; wakeStop(); }
function wakeResumeSoon() {
  wakePaused = false;
  if (wakeOn) setTimeout(wakeStart, MIC_RESTART_DELAY_MS);
}

function wakeSetEnabled(on) {
  wakeOn = Boolean(on);
  try { localStorage.setItem('sammy-wake', wakeOn ? 'on' : 'off'); } catch { /* per-browser convenience only */ }
  wakeSetUi(wakeOn ? 'on' : 'off');
  if (wakeOn) wakeStart(); else { wakeAwaitUntil = 0; wakeStop(); }
}

(function setupWake() {
  const btn = $('wakeBtn');
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!btn) return;
  if (!SR) { btn.hidden = true; return; } // this browser can't do it — don't show a dead button
  btn.onclick = async () => {
    if (!wakeInBackground) return wakeSetEnabled(!wakeOn);
    // Background listener: the button turns the real microphone off and on.
    const r = await fetch('/api/listen/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: listenAllowed ? 'mic_off' : 'mic_on' }) }).catch(() => null);
    if (!r || !r.ok) toast('Change the microphone from the laptop itself.');
    listenPoll();
  };
  let saved = 'on';
  try { saved = localStorage.getItem('sammy-wake') || 'on'; } catch { /* default on */ }
  wakeSetEnabled(saved !== 'off');
})();

function updateCtxNote() {
  const bits = [];
  if (deepResearch) bits.push('deep research');
  if (allowTools) bits.push(`${allowTools.length} tools`);
  $('ctxnote').textContent = bits.join(' · ');
}

// ── Send ────────────────────────────────────────────────────────────────────
function send(opts = {}) {
  const raw = opts.goal ?? $('input').value.trim();
  if (!raw || running) return;
  stopMicIfListening(); // a running mission is not the moment to keep transcribing over it
  if (current !== 'chat') { go('chat'); }

  // Build the real goal string. Everything added here is visible to the user in
  // the bubble, so nothing is smuggled into the prompt behind their back.
  let goal = raw;
  if (deepResearch && !opts.confirm) {
    goal += '\n\nThis is a DEEP research request: use research_topic with sources set to 8-12 for '
      + 'each distinct subject (a separate call per subject if comparing more than one — never a '
      + 'combined query). State each source\'s publication date and say plainly if the most recent '
      + 'one is not current. In your final answer, list every source you actually read as a link, '
      + 'and separately list every other source research_topic found but did not open, so I can '
      + 'open any of them myself.';
  }
  const textFiles = attachments.filter((a) => a.kind === 'text' && a.text);
  for (const a of textFiles) goal += `\n\n--- attached file: ${a.name} ---\n${a.text}`;
  const named = attachments.filter((a) => a.kind !== 'text');
  if (named.length) goal += `\n\n(The user also attached: ${named.map((a) => a.name).join(', ')} — you have not been given their contents.)`;

  lastGoal = raw;
  $('input').value = '';
  $('input').style.height = 'auto';
  const shown = attachments.slice();
  attachments = [];
  renderAttachments();
  $('hero')?.remove();
  run(goal, raw, shown, Boolean(opts.confirm));
}

function run(goal, shownText, shownAttachments, confirmed) {
  running = true;
  document.body.classList.add('busy');
  $('send').disabled = true;
  $('stop').hidden = false;
  if ($('pause')) { $('pause').hidden = false; setPaused(false); }
  missionId = null;

  const thread = $('thread') || (() => { mountChat($('view')); return $('thread'); })();

  // Avatar-based message rows: the user's own bubble on the right next to
  // their initial (the same mark shown in the sidebar), Sammy's reply on the
  // left next to its mark — so a scan down the thread reads like a real
  // conversation between two named parties, not an anonymous card under
  // an anonymous bubble.
  const turn = Panels.el('div', 'turn');

  const userRow = Panels.el('div', 'msg-row user');
  const bubbleCol = Panels.el('div', 'bubble-col');
  const bubble = Panels.el('div', 'bubble');
  bubble.textContent = confirmed ? `${shownText}\nConfirmed` : shownText;
  bubbleCol.appendChild(bubble);
  if (shownAttachments?.length) {
    const strip = Panels.el('div', 'attach-strip');
    for (const a of shownAttachments) {
      const chip = Panels.el('span', 'att');
      chip.append(icon(a.kind === 'image' ? 'image' : 'file'), document.createTextNode(a.name));
      strip.appendChild(chip);
    }
    bubbleCol.appendChild(strip);
  }
  const userAvatar = Panels.el('div', 'avatar mini', $('avatar')?.textContent || 'Y');
  userRow.append(bubbleCol, userAvatar);
  turn.appendChild(userRow);

  const assistantRow = Panels.el('div', 'msg-row assistant');
  const sammyAvatar = Panels.el('div', 'avatar mini', 'S');
  const reply = Panels.el('div', 'reply');

  // ── Phase strip ─────────────────────────────────────────────────────────
  // Not decoration: these four segments are the mission's REAL loop states
  // (agent/v3/mission.js's STATE enum), lit up exactly as the backend enters
  // each one via the 'state' SSE event. Verify used to happen silently on the
  // backend with no matching UI event at all — added one line there so this
  // strip is never showing a state that isn't genuinely happening right now.
  const phaseStrip = Panels.el('div', 'phase-strip');
  for (const p of PHASE_ORDER) phaseStrip.appendChild(Panels.el('span', 'phase', p.label));
  reply.appendChild(phaseStrip);

  const activity = Panels.el('div', 'activity');
  const tick = Panels.el('span', 'tick');
  tick.append(icon('check', 'tick-ok'), icon('x', 'tick-bad'));
  activity.append(Panels.el('span', 'think-orb'), tick);
  const label = Panels.el('span', 'act-text', 'Working out how to do that…');
  activity.appendChild(label);
  reply.appendChild(activity);
  // Live step list — one row per REAL step_started / step_finished event.
  const live = Panels.el('div', 'livesteps');
  live.hidden = true;
  reply.appendChild(live);
  const meta = Panels.el('div', 'run-meta'); meta.hidden = true; meta.setAttribute('aria-label', 'Model and time');
  reply.appendChild(meta);
  assistantRow.append(sammyAvatar, reply);
  turn.appendChild(assistantRow);
  thread.appendChild(turn);
  toBottom(true); // a message the user just sent must always be revealed

  const ctx = { label, activity, reply, phaseStrip, live, meta, needsCard: null, liveRows: [], steps: [], t0: Date.now(), viaWake: _nextFromWake };
  _nextFromWake = false;

  const body = { goal, confirm: confirmed, stream: true };
  if (allowTools) body.allowTools = allowTools;
  if (ctx.viaWake) body.source = 'voice';   // spoken request: the server asks for a short, speakable reply (agent/v3/answerIntent.js)

  fetch('/api/v3/mission', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).then(async (res) => {
    if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const parts = buf.split('\n\n'); buf = parts.pop();
      for (const p of parts) {
        const dl = p.split('\n').find((l) => l.startsWith('data: '));
        if (!dl) continue;
        let ev; try { ev = JSON.parse(dl.slice(6)); } catch { continue; }
        handle(ev, ctx);
      }
    }
  }).catch((e) => {
    setLabel(ctx, 'I lost the connection to my own backend — ' + e.message);
    ctx.activity.classList.add('done', 'bad');
  }).finally(() => {
    running = false;
    document.body.classList.remove('busy');
    $('send').disabled = false;
    $('stop').hidden = true;
    if ($('pause')) $('pause').hidden = true;
    ctx.activity.classList.add('done');
    // A step still marked "running" when the stream ends was not confirmed
    // finished by the backend — say so rather than leave it spinning.
    for (const r of ctx.liveRows) if (r.dataset.state === 'running') liveSetState(r, 'unknown', 'no result reported');
    refreshStatus();
    window.SammyFx?.refreshBadges?.();
  });
}

// ── Live step rows ──────────────────────────────────────────────────────────
// Honest status vocabulary (same as the step cards): verified / unverified /
// failed, plus "running" while the backend has started a step and not yet
// reported on it, and "waiting" while it needs the user's OK.
const LIVE_ICON = { running: 'loader', verified: 'check', unknown: 'minus-circle', failed: 'x', waiting: 'hourglass', skipped: 'minus-circle' };
const LIVE_WORD = { running: 'running', verified: 'verified', unknown: 'unverified', failed: 'failed', waiting: 'waiting for you', skipped: 'skipped' };
function liveSetState(row, state, evidence) {
  row.dataset.state = state;
  row.className = 'liverow lv-' + state;
  const ic = row.querySelector('.lv-ic');
  ic.replaceChildren(icon(LIVE_ICON[state] || 'minus-circle'));
  row.querySelector('.lv-state').textContent = LIVE_WORD[state] || state;
  if (evidence != null) row.querySelector('.lv-ev').textContent = trim(evidence, 90);
}
function liveStart(ctx, ev) {
  ctx.live.hidden = false;
  const row = Panels.el('div', 'liverow lv-running');
  row.dataset.tool = ev.tool || '';
  row.dataset.state = 'running';
  const ic = Panels.el('span', 'lv-ic'); ic.appendChild(icon('loader'));
  const main = Panels.el('div', 'lv-main');
  const top = Panels.el('div', 'lv-top');
  top.append(Panels.el('span', 'lv-tool', ev.tool || 'step'), Panels.el('span', 'lv-state', LIVE_WORD.running));
  const ev2 = Panels.el('div', 'lv-ev', trim(narrate(ev.tool, ev.args || {}), 90));
  const bar = Panels.el('div', 'lv-bar'); bar.appendChild(document.createElement('i'));
  main.append(top, ev2, bar);
  row.append(ic, main);
  ctx.live.appendChild(row);
  ctx.liveRows.push(row);
  return row;
}
function liveFinish(ctx, ev) {
  // Match the oldest still-running row for this tool (steps run in order).
  const row = ctx.liveRows.find((r) => (r.dataset.state === 'running' || r.dataset.state === 'waiting') && r.dataset.tool === (ev.tool || '')) || liveStart(ctx, ev);
  const v = (ev.status === 'failed' || ev.status === 'denied') ? 'failed' : (ev.verification === 'verified' ? 'verified' : 'unknown');
  liveSetState(row, v, ev.evidence || ev.error || (v === 'unknown' ? 'finished — could not be checked' : ''));
  const bar = row.querySelector('.lv-bar');
  if (bar && ev.durationMs != null) bar.title = `${ev.durationMs}ms`;
}

function setLabel(ctx, text) {
  if (ctx.label.textContent === text) return;
  ctx.label.classList.add('swap');
  setTimeout(() => { ctx.label.textContent = text; ctx.label.classList.remove('swap'); }, 130);
}

// The mission's real loop, in the order it actually happens (mission.js's
// STATE enum). "Understand" and "Plan" only ever fire once, on step 1; "Act"
// and "Verify" repeat every step — see setPhase() for why that's still a
// clean forward-then-reset animation rather than a one-shot progress bar.
const PHASE_ORDER = [
  { state: 'understanding', label: 'Understand' },
  { state: 'planning', label: 'Plan' },
  { state: 'acting', label: 'Act' },
  { state: 'verifying', label: 'Verify' },
];
function setPhase(ctx, state) {
  const idx = PHASE_ORDER.findIndex((p) => p.state === state);
  if (idx < 0 || !ctx.phaseStrip) return; // recovering/awaiting_confirmation etc. don't move the strip
  [...ctx.phaseStrip.children].forEach((el, i) => {
    el.classList.toggle('active', i === idx);
    el.classList.toggle('done', i < idx);
  });
}

function handle(ev, ctx) {
  if (ev.missionId) missionId = ev.missionId;
  switch (ev.type) {
    case 'mission_started': setPhase(ctx, 'understanding'); break;
    case 'state':
      setPhase(ctx, ev.state);
      if (ev.state === 'understanding') setLabel(ctx, 'Understanding what you need…');
      if (ev.state === 'planning') setLabel(ctx, 'Working out how to do that…');
      if (ev.state === 'recovering') setLabel(ctx, 'That did not work — trying another way…');
      break;
    case 'step_started': setLabel(ctx, narrate(ev.tool, ev.args) + '…'); liveStart(ctx, ev); break;
    case 'step_finished': {
      ctx.steps.push(ev);
      liveFinish(ctx, ev);
      if (ev.status === 'failed') setLabel(ctx, `${narrate(ev.tool, ev.args || {})} didn't work — trying another way…`);
      else { const d = narrateDone(ev); if (d) setLabel(ctx, d); }
      break;
    }
    case 'recovering': setLabel(ctx, 'That did not work — trying another way…'); break;
    case 'empty_model_turn': setLabel(ctx, 'My model returned nothing — retrying on another one…'); break;
    case 'model_failed': setLabel(ctx, 'Model unavailable — ' + ev.error); break;
    case 'injection_detected':
      ctx.reply.appendChild(notice('That page tried to give me instructions of its own. I ignored them and carried on with what you asked.'));
      break;
    case 'confirmation_required':
      // The mission is WAITING at this step. The answer goes to the running
      // mission (POST …/decision); nothing is re-run and the yes covers only
      // this one action.
      if (ev.interactive) {
        setLabel(ctx, 'Waiting for your OK on this step');
        const wait = ctx.liveRows.find((r) => r.dataset.state === 'running' && r.dataset.tool === (ev.tool || ''));
        if (wait) liveSetState(wait, 'waiting');
        ctx.reply.appendChild(approveCard(ev, ctx));
      }
      break;
    case 'confirmation_resolved': {
      setLabel(ctx, ev.approved ? 'Approved — carrying on…' : (ev.reason === 'approval_timed_out' ? 'No answer — I left that step undone' : 'Okay — skipping that step'));
      const waiting = ctx.liveRows.find((r) => r.dataset.state === 'waiting');
      if (waiting) { if (ev.approved) liveSetState(waiting, 'running'); else liveSetState(waiting, 'skipped', 'not done — it was not approved'); }
      break;
    }
    case 'paused': setLabel(ctx, 'Paused — nothing more happens until you resume'); setPaused(true); break;
    case 'model_turn':                       // Phase 20: the model + time, small and mono, under the steps
      if (ctx.meta) { ctx.meta.hidden = false; ctx.meta.textContent = `${ev.model || 'model'} · ${ev.ms != null ? (ev.ms / 1000).toFixed(1) + 's' : ''} · step ${ev.step ?? ''}`.replace(/ · +·/g, ' ·'); }
      break;
    case 'needs_user':                       // Phase 9: a login wall. The mission waits; the user logs in, then Continue.
      setLabel(ctx, ev.message || 'Waiting for you');
      ctx.needsCard = needsUserCard(ev);
      ctx.reply.appendChild(ctx.needsCard);
      document.title = '● Sammy needs you';
      break;
    case 'resumed':
      if (ev.kind === 'login') {
        setLabel(ctx, ev.loggedIn ? 'You are logged in — carrying on…' : 'Still not logged in — I will see what I can do without it…');
        resolveNeedsCard(ctx, ev.loggedIn ? 'Logged in — carrying on.' : 'Carrying on without logging in.');
      } else { setLabel(ctx, 'Resumed…'); setPaused(false); }
      break;
    case 'next_step': if (ev.chip) ctx.nextChip = ev.chip; break;   // Phase 31: shown after the answer (see finish)
    case 'done': finish(ev, ctx); if (ctx.nextChip) ctx.reply.appendChild(nextStepChip(ctx.nextChip)); break;
    case 'error': setLabel(ctx, 'Something went wrong: ' + ev.error); ctx.activity.classList.add('bad'); break;
  }
  toBottom();
}

// The "needs you" card must not outlive the wait: once the mission carries on (or ends) it collapses to a one-line receipt.
function resolveNeedsCard(ctx, text) {
  document.title = document.title.replace(/^● Sammy needs you$/, 'Sammy');
  const c = ctx.needsCard; if (!c || !c.isConnected) return;
  ctx.needsCard = null;
  const v = Panels.el('div', 'confirm-verdict yes'); v.append(icon('check-circle'), document.createTextNode(text));
  c.replaceChildren(v);
}

function setPaused(on) {
  const b = $('pause'); if (!b) return;
  b.dataset.paused = on ? '1' : '';
  b.textContent = on ? 'Resume' : 'Pause';
}

function approveCard(ev, ctx) {
  const d = Panels.el('div', 'confirm');
  d.setAttribute('role', 'group');
  d.setAttribute('aria-label', 'Approval needed');
  const h4 = Panels.el('h4');
  h4.append(icon('shield-alert'), document.createTextNode('OK to do this?'));
  d.appendChild(h4);
  const p = Panels.el('p', null, ev.explain || 'This step needs your approval.');
  d.appendChild(p);
  if (ev.args && Object.keys(ev.args).length) {
    const det = Panels.el('details', 'detail');
    det.appendChild(Panels.el('summary', null, 'Exactly what will run'));
    det.appendChild(Panels.el('code', null, `${ev.tool}(${JSON.stringify(ev.args)})`));
    d.appendChild(det);
  }
  const row = Panels.el('div', 'rowb');
  const answer = async (approve) => {
    yes.disabled = no.disabled = true;
    const r = await fetch(`/api/v3/mission/${ev.missionId}/decision`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ approve }),
    }).then((x) => x.json()).catch((e) => ({ ok: false, error: String(e) }));
    if (!r.ok) { p.textContent = 'I could not pass that on: ' + (r.error || 'unknown error') + '. The mission may have ended.'; return; }
    const verdict = Panels.el('div', 'confirm-verdict ' + (approve ? 'yes' : 'no'));
    verdict.append(icon(approve ? 'check-circle' : 'x-circle'), document.createTextNode(approve ? 'You approved this step.' : 'You declined this step — it was not done.'));
    d.replaceChildren(verdict);
  };
  const yes = Panels.el('button', 'btn solid', 'Yes, do it');
  const no = Panels.el('button', 'btn', 'No, skip it');
  yes.onclick = () => answer(true); no.onclick = () => answer(false);
  row.append(yes, no);
  d.appendChild(row);
  return d;
}

function needsUserCard(ev) {
  const d = Panels.el('div', 'confirm');
  d.setAttribute('role', 'alert');
  const h4 = Panels.el('h4');
  h4.append(icon('shield-alert'), document.createTextNode(`${ev.site || 'This site'} needs you to log in`));
  d.appendChild(h4);
  const p = Panels.el('p', null, 'Log in yourself in Sammy Browser (I never type passwords), then press Continue. I will carry on from where I stopped.');
  d.appendChild(p);
  const row = Panels.el('div', 'rowb');
  const go = Panels.el('button', 'btn solid', 'Continue');
  go.onclick = async () => {
    go.disabled = true;
    const r = await fetch(`/api/v3/mission/${ev.missionId}/continue`, { method: 'POST' }).then((x) => x.json()).catch((e) => ({ ok: false, error: String(e) }));
    if (!r.ok || !r.resumed) { p.textContent = 'I could not pass that on' + (r.error ? ': ' + r.error : '') + '. The task may have ended.'; go.disabled = false; return; }
    const v = Panels.el('div', 'confirm-verdict yes'); v.append(icon('check-circle'), document.createTextNode('Continuing — checking the page again.'));
    d.replaceChildren(v);
  };
  row.append(go);
  d.appendChild(row);
  return d;
}

// Phase 31: one suggest-only next step. Tapping sends its text as a normal request (so every usual confirmation still applies);
// "Not now" tells Sammy, and a kind dismissed twice in a row stops being offered.
function nextStepChip(chip) {
  const d = Panels.el('div', 'rowb next-step');
  const feedback = (action) => fetch('/api/v3/proactive/chip', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: chip.kind, action }) }).catch(() => {});
  const yes = Panels.el('button', 'btn solid sm', chip.label || 'Next step');
  yes.title = chip.why ? `Suggested because ${chip.why}` : '';
  const no = Panels.el('button', 'btn ghost sm', 'Not now');
  yes.onclick = () => { feedback('accept'); d.remove(); send({ goal: chip.prompt }); };
  no.onclick = () => { feedback('dismiss'); d.remove(); };
  d.append(yes, no);
  return d;
}

function notice(text) {
  const d = Panels.el('div', 'notice');
  d.setAttribute('role', 'alert');
  d.append(icon('alert'), Panels.el('span', null, text));
  return d;
}

function finish(ev, ctx) {
  resolveNeedsCard(ctx, 'This task has ended.');
  // Freeze the strip as a small receipt of the real loop that ran, rather
  // than leaving the last segment pulsing after there is nothing left to do.
  if (ctx.phaseStrip) [...ctx.phaseStrip.children].forEach((el) => { el.classList.remove('active'); el.classList.add('done'); });
  const secs = ((Date.now() - ctx.t0) / 1000).toFixed(1);
  const verified = ctx.steps.filter((s) => s.verification === 'verified').length;
  ctx.activity.classList.add('done');
  // The expandable "How I did this" list below replaces the live rows.
  if (ctx.live && !ev.report?.awaitingConfirmation) ctx.live.hidden = true;

  if (ev.report?.awaitingConfirmation) {
    setLabel(ctx, 'This one needs your say-so');
    ctx.reply.appendChild(confirmCard(ev.report));
    toBottom();
    return;
  }

  if (ev.state === 'cancelled') setLabel(ctx, `Stopped after ${secs}s`);
  else if (ev.succeeded) setLabel(ctx, `Done in ${secs}s`);
  else { setLabel(ctx, `Couldn't finish this — ${secs}s`); ctx.activity.classList.add('bad'); }

  const summaryText = String(ev.report?.summary || '');
  if (ctx.viaWake && summaryText.length > 600) {
    fetch('/api/v3/assist/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'show', text: summaryText }) }).catch(() => {});
  }
  // A quick or brain result carries a card (agent/v3/cards.js): live data and device state are drawn, not written out.
  // The same drawing as the voice HUD (public/sammy-cards.js). Plain answers, questions and errors stay as text below.
  const card = ev.card && window.SammyCards?.has(ev.card.type) && /^(weather|quote|list|media|level|toggle|steps)$/.test(ev.card.type) ? ev.card : null;
  if (card) {
    try {
      ctx.reply.appendChild(window.SammyCards.chat(card, summaryText.replace(/\s*[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]\uFE0F?/gu, '').trim()));
      ctx.reply.appendChild(details(ctx.steps, ev, verified));
      toBottom();
      return;
    } catch { /* a card that cannot be drawn falls back to the text answer */ }
  }
  const box = Panels.el('div', 'answer' + (ev.state === 'cancelled' ? ' stopped' : ev.succeeded ? '' : ' failed'));
  renderMarkdown(ev.report?.summary || '(no answer)', box);

  const research = ctx.steps.find((s) => s.tool === 'research_topic' && s.result?.sources?.length);
  if (research) box.appendChild(sourceList(research.result.sources));

  ctx.reply.appendChild(box);
  ctx.reply.appendChild(details(ctx.steps, ev, verified));
  toBottom();
}

function sourceList(sources) {
  const wrap = Panels.el('div', 'sources');
  sources.forEach((s, i) => {
    const a = Panels.el('a', 'src');
    a.href = s.url; a.target = '_blank'; a.rel = 'noopener noreferrer';
    a.style.animationDelay = `${i * 60}ms`;
    a.append(
      Panels.el('span', 't', trim(s.title || s.host, 58)),
      Panels.el('span', 'h', s.host || ''),
      Panels.tag(s.publishedDate ? `${s.freshness} · ${s.publishedDate}` : (s.freshness || 'undated'), 't-' + (s.freshness || 'undated')),
    );
    wrap.appendChild(a);
  });
  return wrap;
}

function confirmCard(report) {
  const d = Panels.el('div', 'confirm');
  d.setAttribute('role', 'group');
  d.setAttribute('aria-label', 'Confirmation needed');
  const h4 = Panels.el('h4');
  h4.append(icon('shield-alert'), document.createTextNode('This needs your say-so'));
  d.appendChild(h4);
  const p = Panels.el('p', null, report.summary || 'This action cannot be undone.');
  if (report.pending?.args) {
    const c = Panels.el('code', null, `${report.pending.tool}(${JSON.stringify(report.pending.args)})`);
    p.append(document.createElement('br'), c);
  }
  const row = Panels.el('div', 'rowb');
  const yes = Panels.el('button', 'btn solid', 'Yes, do it');
  // Re-runs the SAME goal with confirm:true. The confirmation travels with the
  // request and the backend's policy engine decides again from scratch — this
  // UI cannot mark anything authorised by itself.
  yes.onclick = () => { d.remove(); send({ goal: lastGoal, confirm: true }); };
  const no = Panels.el('button', 'btn', 'No, cancel');
  no.onclick = () => d.replaceChildren(document.createTextNode('Cancelled — I did not do it.'));
  row.append(yes, no);
  d.append(p, row);
  return d;
}

// ── Step cards ────────────────────────────────────────────────────────────
// Each mission step renders as a small "tool invocation" card: a state icon
// (not a text pill), the tool name, and — on click — its full arguments and
// evidence/result, which used to be silently truncated with no way to read
// the rest (`.ev{...white-space:nowrap;text-overflow:ellipsis}`). Collapsed
// by default so a long mission stays scannable; expanding one is real data,
// not decoration.
const STEP_ICON = { verified: 'check', unknown: 'minus-circle', failed: 'x' };
const STEP_WORD = { verified: 'verified', unknown: 'unverified', failed: 'failed' };
function details(steps, ev, verified) {
  const det = Panels.el('details', 'detail');
  const sum = Panels.el('summary', null,
    `How I did this — ${steps.length} steps · ${verified} verified · ${ev.modelCalls || 0} model calls`);
  det.appendChild(sum);
  const list = Panels.el('div', 'steps');
  // Each step's bar is its REAL share of the slowest step's duration — a
  // measured comparison, not a decorative progress animation.
  const maxMs = Math.max(1, ...steps.map((s) => Number(s.durationMs) || 0));
  steps.forEach((s, i) => {
    const v = (s.status === 'failed' || s.status === 'denied') ? 'failed' : (s.verification || 'unknown');
    const card = Panels.el('div', 'stepcard sc-' + v);
    card.style.animationDelay = `${i * 30}ms`;

    const head = Panels.el('button', 'stepcard-head');
    head.type = 'button';
    head.setAttribute('aria-label', `${s.tool}, ${STEP_WORD[v] || v}, ${s.durationMs ?? 0} milliseconds`);
    const scIcon = Panels.el('span', 'sc-icon');
    scIcon.appendChild(icon(STEP_ICON[v] || 'minus-circle'));
    const bar = Panels.el('span', 'sc-bar');
    const fill = document.createElement('i');
    fill.style.setProperty('--w', `${Math.max(4, Math.round(((Number(s.durationMs) || 0) / maxMs) * 100))}%`);
    bar.appendChild(fill);
    head.append(
      scIcon,
      Panels.el('span', 'sc-tool', s.tool),
      Panels.el('span', 'sc-ev', s.evidence || s.error || ''),
      Panels.el('span', 'sc-ms', (s.durationMs ?? 0) + 'ms'),
      bar,
    );

    const body = Panels.el('div', 'stepcard-body');
    if (s.args && Object.keys(s.args).length) {
      body.appendChild(Panels.el('div', 'sc-label', 'Arguments'));
      body.appendChild(Panels.el('pre', 'sc-code', JSON.stringify(s.args, null, 2)));
    }
    const resultText = s.evidence || s.error;
    if (resultText) {
      body.appendChild(Panels.el('div', 'sc-label', s.error ? 'Error' : 'Result'));
      body.appendChild(Panels.el('pre', 'sc-code', resultText));
    }
    head.onclick = () => card.classList.toggle('open');

    card.append(head, body);
    list.appendChild(card);
  });
  det.appendChild(list);
  return det;
}

// ── Narration ───────────────────────────────────────────────────────────────
function narrate(tool, a = {}) {
  switch (tool) {
    case 'browser_open':          return 'Opening my browser';
    case 'browser_search':        return `Searching for “${trim(a.query, 60)}”`;
    case 'research_topic':        return `Researching “${trim(a.question, 60)}” across several sources`;
    case 'browser_open_result':   return `Opening result #${a.index}`;
    case 'browser_navigate':      return `Opening ${hostOf(a.url)}`;
    case 'browser_read_page':     return 'Reading the page';
    case 'browser_extract':       return 'Pulling out the part you asked for';
    case 'browser_click':         return `Clicking “${trim(a.target, 40)}”`;
    case 'browser_type':          return `Typing into “${trim(a.target, 40)}”`;
    case 'browser_back':          return 'Going back';
    case 'browser_tabs':          return 'Checking my open tabs';
    case 'computer_open_app':     return `Opening ${a.name}`;
    case 'computer_list_windows': return 'Looking at what you have open';
    case 'computer_focus_window': return `Switching to ${trim(a.title, 40)}`;
    case 'computer_look_at_screen': return 'Looking at your screen';
    case 'memory_remember':       return 'Saving that to memory';
    case 'memory_recall':         return 'Checking what I know about you';
    case 'file_list':             return `Listing ${fileOf(a.path) || 'that folder'}`;
    case 'file_read':             return `Reading ${fileOf(a.path)}`;
    case 'file_write':            return `Writing ${fileOf(a.path)}`;
    case 'file_search':           return `Looking for files matching “${trim(a.pattern, 40)}”`;
    case 'file_delete':           return `Deleting ${fileOf(a.path)}`;
    case 'execute_command':       return 'Running a command';
    case 'write_code':            return `Writing ${a.language || 'code'} to ${fileOf(a.path)}`;
    case 'finish':                return 'Writing up what I found';
    case 'create_document':       return `Creating ${({ docx: 'a Word document', xlsx: 'an Excel sheet', pptx: 'a presentation', pdf: 'a PDF', csv: 'a CSV file', md: 'a Markdown file', txt: 'a text file' })[a.format] || 'a document'}${a.filename ? ` “${trim(a.filename, 40)}”` : ''}`;
    case 'read_document':         return `Reading ${fileOf(a.path)}`;
    case 'file_info':             return `Checking ${fileOf(a.path)}`;
    case 'file_make_folder':      return `Creating the folder ${fileOf(a.path)}`;
    case 'file_copy':             return `Copying ${fileOf(a.from)}`;
    case 'file_move':             return `Moving ${fileOf(a.from)}`;
    case 'computer_read_window':  return `Reading the ${trim(a.window, 30)} window`;
    case 'computer_click':        return `Clicking “${trim(a.element, 40)}” in ${trim(a.window, 30)}`;
    case 'computer_type':         return `Typing into ${trim(a.window, 30)}`;
    case 'computer_press_keys':   return `Pressing ${a.keys} in ${trim(a.window, 30)}`;
    case 'browser_scroll':        return `Scrolling ${a.direction}`;
    case 'browser_new_tab':       return `Opening ${hostOf(a.url)} in a new tab`;
    case 'browser_switch_tab':    return 'Switching tabs';
    case 'browser_close_tab':     return 'Closing a tab';
    case 'browser_screenshot':    return 'Taking a screenshot of the page';
    case 'live_data':             return `Getting live ${a.kind || 'data'}`;
    case 'create_reminder':       return `Setting a reminder${a.label ? ` — ${trim(a.label, 40)}` : ''}`;
    case 'run_mode':              return `Starting your ${trim(a.name, 30)} mode`;
    default:                      return tool.replace(/_/g, ' ');
  }
}

function narrateDone(ev) {
  if (ev.status === 'failed' || ev.status === 'denied') return null;
  const m = String(ev.evidence || '');
  switch (ev.tool) {
    case 'research_topic': {
      const h = m.match(/read (\d+) source\(s\), (\d+) confirmed current/);
      if (!h) return 'Finished reading sources';
      return h[1] === h[2] ? `Read ${h[1]} sources — all current` : `Read ${h[1]} sources — ${h[2]} confirmed current`;
    }
    case 'browser_search': {
      const h = m.match(/(\d+) usable results \((\d+) adverts filtered\)/);
      if (!h) return 'Search done';
      return `Found ${h[1]} results${Number(h[2]) ? ` · skipped ${h[2]} ads` : ''}`;
    }
    case 'browser_open_result':
    case 'browser_navigate': return /^(landed|now on)/.test(m) ? 'Page open — confirmed it is the right one' : null;
    case 'browser_read_page': { const h = m.match(/read "(.+?)"/); return h ? `Read “${trim(h[1], 55)}”` : null; }
    case 'computer_open_app': return m.startsWith('window observed') ? 'It opened — I can see the window' : null;
    case 'memory_remember': return m.includes('read back') ? 'Saved, and read back to be sure' : null;
    case 'computer_list_windows': { const h = m.match(/(\d+) windows/); return h ? `${h[1]} windows open` : null; }
    default: return null;
  }
}

const trim = (s, n) => { const t = String(s ?? ''); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return trim(u, 40); } };
const fileOf = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || '';

// ── Safe markdown ───────────────────────────────────────────────────────────
// Model output is UNTRUSTED. Never assigned to innerHTML — every node is built
// explicitly, so a summary containing "<img onerror=…>" renders as characters.
function renderMarkdown(md, host) {
  const lines = String(md || '').split('\n');
  let list = null, table = null;
  const flushList = () => { if (list) { host.appendChild(list); list = null; } };
  const flushTable = () => {
    if (!table) return;
    const w = Panels.el('div', 'tablewrap'); w.appendChild(table); host.appendChild(w); table = null;
  };
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
      if (!table) table = document.createElement('table');
      const tr = document.createElement('tr');
      const head = table.rows.length === 0;
      for (const c of cells) { const cell = document.createElement(head ? 'th' : 'td'); inline(cell, c); tr.appendChild(cell); }
      table.appendChild(tr);
      continue;
    }
    flushTable();
    if (!line.trim()) { flushList(); continue; }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) { flushList(); const e = Panels.el('h3'); inline(e, h[2]); host.appendChild(e); continue; }
    const li = line.match(/^\s*([-*•]|\d+[.)])\s+(.*)$/);
    if (li) {
      const ordered = /\d/.test(li[1]);
      if (!list || (list.tagName === 'OL') !== ordered) { flushList(); list = document.createElement(ordered ? 'ol' : 'ul'); }
      const item = document.createElement('li'); inline(item, li[2]); list.appendChild(item);
      continue;
    }
    flushList();
    const p = Panels.el('p'); inline(p, line); host.appendChild(p);
  }
  flushList(); flushTable();
}

function inline(el, text) {
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*\n]+\*)/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) el.appendChild(document.createTextNode(text.slice(last, m.index)));
    const tok = m[0];
    let node;
    if (tok.startsWith('**')) { node = document.createElement('strong'); node.textContent = tok.slice(2, -2); }
    else if (tok.startsWith('`')) { node = document.createElement('code'); node.textContent = tok.slice(1, -1); }
    else { node = document.createElement('em'); node.textContent = tok.slice(1, -1); }
    el.appendChild(node);
    last = m.index + tok.length;
  }
  if (last < text.length) el.appendChild(document.createTextNode(text.slice(last)));
}

// Sticky auto-scroll: follow the conversation as it grows, exactly like a
// real chat app, but stop the instant the user scrolls up to read something
// earlier — and resume automatically once they scroll back to the bottom
// themselves, or send a new message.
//
// A fixed "close enough to the bottom" pixel window (the previous version)
// drifts wrong when a mission's steps or a long answer render faster than the
// window during a single frame — content can jump past the threshold in one
// paint. Tracking INTENT via the scroll event itself is exact: our own
// programmatic scrolls always land exactly at the bottom, so they can never
// accidentally clear the flag; only the user moving away from the bottom can.
let stuckToBottom = true;
$('view').addEventListener('scroll', () => {
  const v = $('view');
  stuckToBottom = (v.scrollHeight - v.scrollTop - v.clientHeight) < 48;
});

function toBottom(force = false) {
  const v = $('view');
  if (force || stuckToBottom) {
    v.scrollTop = v.scrollHeight;
    stuckToBottom = true;
  }
}

// ── Composer wiring ─────────────────────────────────────────────────────────
const ta = $('input');
ta.addEventListener('input', () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 180) + 'px'; });
ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
$('send').onclick = () => send();
$('stop').onclick = async () => {
  if (!missionId) return;
  $('stop').textContent = 'Stopping…';
  await fetch(`/api/v3/mission/${missionId}/cancel`, { method: 'POST' }).catch(() => {});
  $('stop').textContent = 'Stop';
};
if ($('pause')) $('pause').onclick = async () => {
  if (!missionId) return;
  // Pause takes effect between actions ? the step in flight finishes first.
  const resume = $('pause').dataset.paused === '1';
  if (!resume) $('pause').textContent = 'Pausing?';
  await fetch(`/api/v3/mission/${missionId}/${resume ? 'resume' : 'pause'}`, { method: 'POST' }).catch(() => {});
};
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && running && missionId) $('stop').click();
  // Ctrl/Cmd+K opens the command palette (sammy-fx.js handles it in the capture
  // phase, so this only runs if that file failed to load). "Start a new chat
  // message" lives in the palette's Actions group.
  if ((e.metaKey || e.ctrlKey) && e.key === 'k' && !window.SammyFx?.openPalette) { e.preventDefault(); go('chat'); setTimeout(() => ta.focus(), 50); }
});

// ═══════════════════════════════════════════════════════════════════════════
// AUTH GATE + SMART ONBOARDING
//
// Reuses public/backup.js — the REAL, already-working Google/GitHub/email
// sign-in over Supabase Auth. Nothing here reimplements OAuth: signIn(provider)
// calls Supabase's own signInWithOAuth, exactly as the existing backup UI does.
//
// HONEST BOUNDARY: which of Google/GitHub actually work depends on a toggle in
// this project's Supabase dashboard (client id/secret registered there) — a
// console setting, not something any code here can switch on. If Supabase
// itself is not configured at all (no SUPABASE_URL/ANON_KEY in .env), the gate
// does not appear — Sammy runs local-only, which is the documented default.
// ═══════════════════════════════════════════════════════════════════════════

// Attach the signed-in session to every same-origin API call, exactly like the
// existing public/app.js already does — reused here rather than re-derived, so
// server.js's req.ctx resolves to authMode 'authenticated' the same way it
// already does for the rest of the product.
const _rawFetch = window.fetch.bind(window);
window.fetch = (input, init = {}) => {
  const token = window.SammyBackup?.getAccessToken?.();
  if (token) init = { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` } };
  return _rawFetch(input, init);
};

const GICON = '<svg viewBox="0 0 24 24"><path fill="#4285F4" d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.5h6.5c-.3 1.5-1.1 2.7-2.4 3.6v3h3.9c2.3-2.1 3.5-5.2 3.5-8.8Z"/><path fill="#34A853" d="M12 24c3.2 0 5.9-1.1 7.9-2.9l-3.9-3c-1.1.7-2.4 1.2-4 1.2-3.1 0-5.7-2.1-6.6-4.9H1.4v3.1C3.4 21.3 7.4 24 12 24Z"/><path fill="#FBBC05" d="M5.4 14.4c-.2-.7-.4-1.4-.4-2.4s.1-1.7.4-2.4V6.5H1.4C.5 8.2 0 10 0 12s.5 3.8 1.4 5.5l4-3.1Z"/><path fill="#EA4335" d="M12 4.8c1.8 0 3.3.6 4.6 1.8l3.4-3.4C17.9 1.2 15.2 0 12 0 7.4 0 3.4 2.7 1.4 6.5l4 3.1c.9-2.8 3.5-4.8 6.6-4.8Z"/></svg>';
const HICON = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 .5C5.7.5.5 5.7.5 12c0 5 3.3 9.3 7.9 10.8.6.1.8-.3.8-.6v-2.2c-3.2.7-3.9-1.5-3.9-1.5-.5-1.3-1.3-1.7-1.3-1.7-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.8 1.3 3.4 1 .1-.8.4-1.3.8-1.6-2.6-.3-5.3-1.3-5.3-5.8 0-1.3.5-2.3 1.2-3.1-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2a11.4 11.4 0 0 1 6 0c2.3-1.5 3.3-1.2 3.3-1.2.6 1.7.2 2.9.1 3.2.8.8 1.2 1.9 1.2 3.1 0 4.5-2.7 5.5-5.3 5.8.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A11.5 11.5 0 0 0 23.5 12C23.5 5.7 18.3.5 12 .5Z"/></svg>';

function showGate() {
  document.body.classList.add('gate-active');
  const wrap = document.createElement('div');
  wrap.className = 'gate';
  wrap.id = 'gate';
  const card = document.createElement('div');
  card.className = 'gate-card';
  card.innerHTML = `
    <div class="orb" aria-hidden="true">S</div>
    <h2>Welcome to Sammy</h2>
    <p>Sign in to sync across your devices, or keep everything local to this machine.</p>
    <button class="gate-btn" id="g-google">${GICON}<span>Continue with Google</span></button>
    <button class="gate-btn" id="g-github">${HICON}<span>Continue with GitHub</span></button>
    <div class="gate-or">or use email</div>
    <div class="gate-email"><input type="email" id="g-email" placeholder="you@example.com"><button class="btn solid" id="g-email-go">Send link</button></div>
    <button class="gate-skip" id="g-skip">Continue without an account →</button>
    <div class="gate-note">Google/GitHub availability depends on this Sammy's own configuration. Your data stays on this device either way — signing in only adds encrypted sync.</div>
  `;
  wrap.appendChild(card);
  document.body.appendChild(wrap);

  $('g-google').onclick = () => window.SammyBackup.signIn('google');
  $('g-github').onclick = () => window.SammyBackup.signIn('github');
  $('g-email-go').onclick = async () => {
    const email = $('g-email').value.trim();
    if (!email) return;
    try {
      await window.SammyBackup.signInWithEmail(email);
      $('g-email-go').textContent = 'Check your email!';
      $('g-email-go').disabled = true;
    } catch (e) { alert(e.message); }
  };
  $('g-skip').onclick = () => {
    try { localStorage.setItem('sammy-skip-auth', '1'); } catch { /* ignore */ }
    closeGate();
    afterAuthResolved();
  };
}

function closeGate() {
  document.body.classList.remove('gate-active');
  $('gate')?.remove();
}

function showOnboarding(greeting) {
  document.body.classList.add('gate-active');
  const wrap = document.createElement('div');
  wrap.className = 'gate';
  wrap.id = 'onboard';
  const card = document.createElement('div');
  card.className = 'gate-card';
  card.style.maxWidth = '440px';
  card.innerHTML = `
    <div class="orb" aria-hidden="true">S</div>
    <h2>Let's set you up</h2>
    <p>Thirty seconds — then I'll actually remember this.</p>
    <div style="text-align:left">
      <label class="field"><span>Your name</span><input type="text" id="ob-name" placeholder="What should I call you?"></label>
      <label class="field"><span>What are you working on right now?</span><input type="text" id="ob-goal" placeholder="e.g. finishing a college project, learning to code…"></label>
      <label class="field"><span>Anything I should know about you?</span><input type="text" id="ob-about" placeholder="e.g. Mechatronics student, night owl…"></label>
    </div>
    <button class="btn solid" id="ob-go" style="width:100%;margin-top:6px">Let's go</button>
    <button class="gate-skip" id="ob-skip">Skip for now</button>
  `;
  wrap.appendChild(card);
  document.body.appendChild(wrap);

  const finish = async (skip) => {
    $('ob-go').disabled = true;
    let greetingText = null;
    if (!skip) {
      const body = { name: $('ob-name').value.trim(), goal: $('ob-goal').value.trim(), about: $('ob-about').value.trim() };
      try {
        const r = await fetch('/api/onboarding/save', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        }).then((x) => x.json());
        greetingText = r.greeting;
      } catch { /* onboarding is best-effort; the app still works without it */ }
    }
    wrap.remove();
    document.body.classList.remove('gate-active');
    afterAuthResolved(greetingText);
  };
  $('ob-go').onclick = () => finish(false);
  $('ob-skip').onclick = () => finish(true);
}

let _pendingGreeting = null;
function afterAuthResolved(greeting) {
  _pendingGreeting = greeting || null;
  go(location.hash.slice(1) || 'dashboard');
}

async function checkOnboarding() {
  let profile;
  try { profile = await Panels.get('/api/profile'); } catch { afterAuthResolved(); return; }
  if (profile?.profile?.onboarded) afterAuthResolved();
  else showOnboarding();
}

async function boot() {
  // backup.js is a module script; it registers window.SammyBackup asynchronously
  // relative to this classic script, so wait for it rather than assuming order.
  for (let i = 0; i < 60 && !window.SammyBackup; i++) await new Promise((r) => setTimeout(r, 50));
  const SB = window.SammyBackup;
  if (!SB) { go(location.hash.slice(1) || 'dashboard'); return; } // backup.js failed to load — proceed local-only

  // DEMO MODE (2026-09-17): sign-in gate forced off at the user's explicit
  // request ahead of a live demo — "remove that entrance for now". Local-only
  // use was always a legitimate path (the gate's own "Continue without an
  // account" link), so this isn't disabling a security boundary, just
  // skipping an onboarding screen unconditionally instead of per-browser via
  // localStorage. Revert by restoring the localStorage check below.
  let skippedBefore = true;
  // try { skippedBefore = localStorage.getItem('sammy-skip-auth') === '1'; } catch { /* ignore */ }

  await new Promise((resolve) => {
    let settled = false;
    SB.init((state) => {
      if (settled) return; // ignore later auth-state changes here; the gate handles them live
      settled = true;
      if (!state.ready || skippedBefore) { go(location.hash.slice(1) || 'dashboard'); resolve(); return; }
      if (state.signedIn) { checkOnboarding().then(resolve); return; }
      showGate();
      resolve();
    });
  });
}

boot();
