// The phone app. Every button is a plain sentence sent to the laptop, the same as saying it: no separate phone-only behaviour.
var CATALOG = /*ACTIONS*/[];
function $(i) { return document.getElementById(i); }
function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }
function load(k, d) { try { var v = JSON.parse(localStorage.getItem('s2_' + k)); return v === null ? d : v; } catch (e) { return d; } }
function save(k, v) { try { localStorage.setItem('s2_' + k, JSON.stringify(v)); } catch (e) { /* private mode */ } }
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(function () {});

var me = null, tab = 'home';
var prefs = load('prefs', { theme: 'aurora', amoled: false, haptic: true, speak: false, lang: 'en-IN', peek: false });
var favs = load('favs', [['Play / pause', 'pause', '⏯️'], ['Lofi beats', 'play lofi beats', '🌙'], ['YouTube', 'open youtube', '▶️']]);
var custom = load('custom', []), recents = load('recents', []), chat = load('chat', []), apps = load('apps', []);
var QUICK = [['Screenshot', 'take a screenshot', '📸'], ['Desktop', 'show desktop', '🖥️'], ['Mute', 'mute', '🔇'],
  ['Battery', 'battery status', '🔋'], ['On screen?', 'what is on my screen', '👀'], ['Switch', 'press alt tab', '🔀'], ['Full screen', 'full screen', '⛶'], ['Lock', 'lock the computer', '🔒']];
var IDEAS = ['play latest telugu songs', 'what is on my screen', 'open youtube and set volume to 40', 'remind me to drink water in 20 minutes', 'weather today', 'what did I open last'];

function buzz(ms) { if (prefs.haptic && navigator.vibrate) navigator.vibrate(ms || 12); }
function screen(n) { ['pair', 'start'].forEach(function (k) { $(k).classList.toggle('on', k === n); }); $('app').classList.toggle('on', n === 'app'); }
function post(url, body) {
  return fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
    .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); });
}
function toast(title, text, kind, ms) {
  var t = el('div', 't ' + (kind || '')); t.appendChild(el('b', '', title)); if (text) t.appendChild(el('span', '', text));
  $('toast').appendChild(t); while ($('toast').children.length > 3) $('toast').firstChild.remove();
  var timer = ms === 0 ? null : setTimeout(function () { t.remove(); }, ms || 4200);
  return { done: function () { if (timer) clearTimeout(timer); t.remove(); } };
}

// ── running a command ─────────────────────────────────────────────────────────
var running = null;
function bubble(m) {
  var d = el('div', 'msg ' + (m.me ? 'me' : 'it') + (m.bad ? ' bad' : ''), m.text);
  if (m.note) d.appendChild(el('small', '', m.note));
  $('chat').appendChild(d); $('p-ask').scrollTop = $('p-ask').scrollHeight; return d;
}
function remember(m) { chat.push(m); chat = chat.slice(-60); save('chat', chat); }
function run(goal, label) {
  goal = String(goal || '').trim(); if (!goal) return;
  if (running) { toast('Still working', 'Wait for the last one, or press stop.'); return; }
  buzz();
  recents = [[label || goal, goal]].concat(recents.filter(function (r) { return r[1] !== goal; })).slice(0, 10); save('recents', recents); drawRecents();
  var mine = { me: true, text: goal }; remember(mine); bubble(mine);
  var wait = el('div', 'msg it'); var dots = el('span', 'think'); dots.appendChild(el('i')); dots.appendChild(el('i')); dots.appendChild(el('i')); wait.appendChild(dots); $('chat').appendChild(wait);
  var t0 = Date.now(), note = tab === 'ask' ? null : toast(label || goal, 'Working…', '', 0);
  var abort = window.AbortController ? new AbortController() : null;
  running = abort || {}; $('stopBtn').hidden = !abort;
  var finished = false;
  function finish(text, bad, silent) {
    if (finished) return; finished = true; running = null; $('stopBtn').hidden = true; wait.remove(); if (note) note.done();
    if (silent) return;
    var m = { text: text, bad: bad, note: ((Date.now() - t0) / 1000).toFixed(1) + ' s' }; remember(m); bubble(m);
    if (tab !== 'ask') toast(label || goal, text, bad ? 'bad' : 'ok', bad ? 7000 : 4500);
    buzz(bad ? [40, 60, 40] : 18);
    if (prefs.speak && window.speechSynthesis) { speechSynthesis.cancel(); var u = new SpeechSynthesisUtterance(text.slice(0, 300)); u.lang = prefs.lang; speechSynthesis.speak(u); }
  }
  fetch('/mission', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ goal: goal }), signal: abort ? abort.signal : undefined }).then(function (res) {
    if (res.status === 401) { finish('This phone is signed out.', true); boot(); return null; }
    if (!res.ok || !res.body) { finish('Sammy could not take that just now (' + res.status + ').', true); return null; }
    var rd = res.body.getReader(), dec = new TextDecoder(), buf = '';
    function pump() {
      return rd.read().then(function (x) {
        if (x.done) { finish('The connection closed before an answer came.', true); return; }
        buf += dec.decode(x.value, { stream: true });
        var parts = buf.split('\n\n'); buf = parts.pop();
        parts.forEach(function (p) {
          var line = p.split('\n').filter(function (l) { return l.indexOf('data: ') === 0; })[0]; if (!line) return;
          var ev; try { ev = JSON.parse(line.slice(6)); } catch (e) { return; }
          if (ev.type === 'done') {
            if (ev.silent) { finish('', false, true); return; }
            var waiting = ev.state === 'awaiting_confirmation';
            var said = (ev.report && ev.report.summary) || (ev.succeeded ? 'Done.' : 'I could not finish that.');
            finish(waiting ? said + '\n(Approve this on the laptop.)' : said, !ev.succeeded);
          } else if (ev.type === 'error') finish(ev.error || 'Something went wrong.', true);
        });
        return pump();
      });
    }
    return pump();
  }).catch(function (e) { finish(e && e.name === 'AbortError' ? 'Stopped.' : 'Lost the connection to your laptop.', true); });
}
$('stopBtn').onclick = function () { if (running && running.abort) running.abort(); };

// ── buttons ───────────────────────────────────────────────────────────────────
function isFav(goal) { return favs.some(function (f) { return f[1] === goal; }); }
function tile(item) {
  var label = item[0], goal = item[1];
  var b = el('button', 'tile' + (isFav(goal) ? ' pinned' : '')); b.appendChild(el('em', '', item[2] || '⚡')); b.appendChild(el('span', '', label));
  var held = null, long = false, sx = 0, sy = 0;
  b.addEventListener('pointerdown', function (e) { long = false; sx = e.clientX; sy = e.clientY; held = setTimeout(function () { long = true; pin(item); }, 550); });
  b.addEventListener('pointermove', function (e) { if (Math.abs(e.clientX - sx) + Math.abs(e.clientY - sy) > 12) clearTimeout(held); });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (n) { b.addEventListener(n, function () { clearTimeout(held); }); });
  b.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  b.onclick = function () { if (long) return; b.classList.remove('fired'); void b.offsetWidth; b.classList.add('fired'); run(goal, label); };
  return b;
}
function pin(item) {
  buzz([20, 40, 20]);
  var mine = custom.some(function (c) { return c[1] === item[1]; });
  if (isFav(item[1])) {
    favs = favs.filter(function (f) { return f[1] !== item[1]; });
    if (mine && confirm('Delete your button "' + item[0] + '" as well?')) { custom = custom.filter(function (c) { return c[1] !== item[1]; }); save('custom', custom); }
    toast('Unpinned', item[0]);
  } else { favs.push([item[0], item[1], item[2]]); toast('Pinned to Home', item[0], 'ok'); }
  save('favs', favs); drawHome(); drawDeck();
}
function fill(box, items, emptyText) { box.textContent = ''; if (!items.length && emptyText) box.appendChild(el('div', 'empty', emptyText)); items.forEach(function (i) { box.appendChild(tile(i)); }); }
function drawHome() { fill($('quick'), QUICK); fill($('favs'), favs, 'Hold any button to pin it here.'); }
function drawRecents() {
  $('recH').hidden = !recents.length; $('recents').textContent = '';
  recents.forEach(function (r) { var c = el('button', 'chip', r[0]); c.onclick = function () { run(r[1], r[0]); }; $('recents').appendChild(c); });
}

// ── the action deck (built-in actions, your own buttons, every app on the laptop) ──
var cat = 'all';
function groups() {
  var g = [];
  if (custom.length) g.push({ id: 'mine', name: 'Mine', icon: '⭐', items: custom });
  g = g.concat(CATALOG);
  if (apps.length) {
    g.push({ id: 'apps', name: 'Open apps', icon: '🚀', items: apps.map(function (a) { return [a, 'open ' + a, '🚀']; }) });
    g.push({ id: 'close', name: 'Close apps', icon: '🛑', items: apps.filter(function (a) { return !/tailscale|sammy|node|cloudflare/i.test(a); }).map(function (a) { return ['Close ' + a, 'close ' + a, '🛑']; }) });
  }
  return g;
}
function drawDeck() {
  var all = groups(), words = $('q').value.trim().toLowerCase(), total = 0, shown = 0;
  $('cats').textContent = '';
  [{ id: 'all', name: 'All', icon: '✳️' }].concat(all).forEach(function (g) {
    var c = el('button', 'chip' + (g.id === cat ? ' on' : ''), g.icon + ' ' + g.name); c.onclick = function () { cat = g.id; buzz(); drawDeck(); }; $('cats').appendChild(c);
  });
  $('deck').textContent = '';
  all.forEach(function (g) {
    total += g.items.length;
    if (!words && cat !== 'all' && cat !== g.id) return;
    if (!words && cat === 'all' && g.id === 'close') return;             // the same apps twice makes "All" unreadable
    var items = words ? g.items.filter(function (i) { return (i[0] + ' ' + i[1]).toLowerCase().indexOf(words) >= 0; }) : g.items;
    if (!items.length) return;
    shown += items.length;
    $('deck').appendChild(el('h3', '', g.icon + ' ' + g.name));
    var grid = el('div', 'grid g3'); items.forEach(function (i) { grid.appendChild(tile(i)); }); $('deck').appendChild(grid);
  });
  $('count').textContent = words ? shown + ' of ' + total + ' actions match' : total + ' actions';
  if (words && !shown) { var b = el('button', 'go', 'Just ask: "' + words + '"'); b.onclick = function () { run(words); select('ask'); }; $('deck').appendChild(b); }
}
$('q').oninput = drawDeck;
function loadApps() {
  fetch('/apps', { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
    if (j && j.apps && j.apps.length) { apps = j.apps; save('apps', apps); drawDeck(); }
  }).catch(function () {});
}

// ── tabs, screen, preview ─────────────────────────────────────────────────────
function select(t) {
  tab = t;
  ['home', 'deck', 'ask', 'screen', 'more', 'files'].forEach(function (k) { $('p-' + k).classList.toggle('on', k === t); });
  Array.prototype.forEach.call(document.querySelectorAll('.dock [data-tab]'), function (b) { b.classList.toggle('on', b.getAttribute('data-tab') === t); });
  $('composer').style.display = (t === 'home' || t === 'ask' || t === 'deck') ? 'flex' : 'none';
  // The screen only streams while it is the page you are looking at.
  frame('f-screen', t === 'screen' && me && me.desktop ? '/desktop' : '');
  frame('f-files', t === 'files' && me && me.desktop ? '/desktop#files' : '');
  drawOff();
  if (t === 'more') fillSettings();
  if (t === 'deck') drawDeck();
  if (t === 'ask') $('toast').textContent = '';
  if (t === 'ask') $('p-ask').scrollTop = $('p-ask').scrollHeight;
}
function frame(id, want) {
  var f = $(id);
  if (!want) { if (f.getAttribute('data-src')) { f.removeAttribute('data-src'); f.src = 'about:blank'; } return; }
  if (f.getAttribute('data-src') !== want) { f.setAttribute('data-src', want); f.src = want; }
}
function drawOff() {
  var off = tab === 'screen' && me && !me.desktop;
  $('off').classList.toggle('on', Boolean(off));
  if (!off) return;
  $('wakeBtn').hidden = !me.canWake;
  $('offTitle').textContent = me.canWake ? 'Screen is resting' : 'Screen control is off';
  $('offText').textContent = me.canWake ? 'It switched itself off after a while with nobody watching.' : 'It was switched off on the laptop. Turn on "see and control this screen" in Sammy\'s phone settings there.';
}
function wake() {
  return post('/desktop/wake').then(function (x) {
    if (!x.ok || !x.j.ok) { toast('Could not wake the screen', (x.j && x.j.error) || '', 'bad'); return; }
    me.desktop = true; me.canWake = false; select(tab);
  }).catch(function () { toast('Could not reach your laptop', '', 'bad'); });
}
$('wakeBtn').onclick = wake;
Array.prototype.forEach.call(document.querySelectorAll('.dock [data-tab]'), function (b) { b.onclick = function () { buzz(); select(b.getAttribute('data-tab')); }; });
$('openScreen').onclick = function (e) { e.stopPropagation(); select('screen'); };
$('openFiles').onclick = function () { if (me && me.desktop) select('files'); else select('screen'); };
$('filesBack').onclick = function () { select('more'); };
$('searchBtn').onclick = function () { select('deck'); $('q').focus(); };

var peekBusy = false, peekUrl = null;
function drawPeek() {
  var can = me && me.desktop;
  $('screencard').classList.toggle('live', Boolean(can && prefs.peek && peekUrl));
  $('peekTitle').textContent = can ? 'See your laptop screen' : (me && me.canWake ? 'Screen is resting' : 'Screen control is off');
  $('peekNote').textContent = can ? (prefs.peek ? 'Loading…' : 'Tap to show a live preview') : (me && me.canWake ? 'Tap to wake it' : 'Switch it on from the laptop');
}
$('screencard').onclick = function () {
  buzz();
  if (me && !me.desktop) { if (me.canWake) wake().then(function () { prefs.peek = true; save('prefs', prefs); drawPeek(); }); return; }
  prefs.peek = !prefs.peek; save('prefs', prefs); drawPeek();
};
setInterval(function () {
  if (!me || !me.desktop || !prefs.peek || tab !== 'home' || document.hidden || peekBusy || !$('app').classList.contains('on')) return;
  peekBusy = true;
  fetch('/desktop/frame.jpg?w=720&q=55', { credentials: 'same-origin', cache: 'no-store' }).then(function (r) { if (!r.ok) throw new Error('no'); return r.blob(); }).then(function (b) {
    var u = URL.createObjectURL(b), old = peekUrl; peekUrl = u; $('peek').src = u; if (old) URL.revokeObjectURL(old); drawPeek();
  }).catch(function () {}).then(function () { peekBusy = false; });
}, 1500);

// ── sliders, typing, voice ────────────────────────────────────────────────────
[['vol', 'volv', 'set volume to ', 'Volume'], ['bri', 'briv', 'set brightness to ', 'Brightness']].forEach(function (s) {
  var r = $(s[0]);
  function paint() { r.style.setProperty('--p', r.value + '%'); $(s[1]).textContent = r.value; }
  r.value = load(s[0], Number(r.value)); paint();
  r.oninput = paint;
  r.onchange = function () { save(s[0], Number(r.value)); run(s[2] + r.value, s[3] + ' ' + r.value); };
});
Array.prototype.forEach.call(document.querySelectorAll('[data-run]'), function (b) { b.onclick = function () { run(b.getAttribute('data-run'), b.getAttribute('aria-label')); }; });
function sendSay() { var v = $('say').value.trim(); if (!v) return; $('say').value = ''; $('say').blur(); select('ask'); run(v); }
$('sendBtn').onclick = sendSay;
$('say').addEventListener('keydown', function (e) { if (e.key === 'Enter') sendSay(); });
$('say').addEventListener('focus', function () { document.body.classList.add('kb'); });
$('say').addEventListener('blur', function () { document.body.classList.remove('kb'); });

var rec = null;
$('mic').onclick = function () {
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { select('ask'); $('say').focus(); toast('No voice in this browser', 'Use the mic key on your keyboard instead.'); return; }
  if (rec) return;
  buzz(25); rec = new SR(); rec.lang = prefs.lang; rec.interimResults = true;
  var final = '';
  $('heard').textContent = 'Listening…'; $('listen').classList.add('on');
  rec.onresult = function (e) {
    var text = ''; for (var i = 0; i < e.results.length; i++) text += e.results[i][0].transcript;
    $('heard').textContent = text; if (e.results[e.results.length - 1].isFinal) final = text;
  };
  rec.onerror = function (e) { if (e.error === 'not-allowed') toast('Microphone blocked', 'Allow the mic for this page in your browser.', 'bad'); };
  rec.onend = function () { rec = null; $('listen').classList.remove('on'); if (final.trim()) { select('ask'); run(final); } };
  try { rec.start(); } catch (e) { rec = null; $('listen').classList.remove('on'); }
};
$('cancelListen').onclick = function () { if (rec) { var r = rec; rec.onend = null; rec = null; r.abort(); } $('listen').classList.remove('on'); };

// ── files, typing, own buttons, install ───────────────────────────────────────
$('sendFile').onclick = function () { $('file').click(); };
$('file').onchange = function () {
  var f = $('file').files[0]; $('file').value = ''; if (!f) return;
  if (f.size > 18 * 1048576) { toast('Too big', 'Files up to 18 MB can be sent this way.', 'bad'); return; }
  var note = toast('Sending ' + f.name, '', '', 0), fr = new FileReader();
  fr.onload = function () {
    post('/upload', { name: f.name, data: String(fr.result).split(',')[1] || '' }).then(function (x) {
      note.done(); if (x.j && x.j.ok) toast('Saved on your laptop', x.j.savedAs + ' in Downloads\\Sammy', 'ok', 6000); else toast('Could not send it', (x.j && x.j.error) || '', 'bad');
    }).catch(function () { note.done(); toast('Could not send it', 'Lost the connection.', 'bad'); });
  };
  fr.onerror = function () { note.done(); toast('Could not read that file', '', 'bad'); };
  fr.readAsDataURL(f);
};
$('typeBtn').onclick = function () {
  var text = prompt('Type this on the laptop, wherever the cursor is:'); if (!text) return;
  if (!me || !me.desktop) { toast('Screen control is off', 'Open the Screen tab first.', 'bad'); return; }
  post('/desktop/input', { t: 'text', text: text }).then(function (x) { toast(x.ok && x.j.ok ? 'Typed on your laptop' : 'Could not type it', (x.j && x.j.error) || '', x.ok && x.j.ok ? 'ok' : 'bad'); }).catch(function () { toast('Could not reach your laptop', '', 'bad'); });
};
$('addBtn').onclick = function () {
  var goal = prompt('What should the button tell your laptop?\n(for example: open youtube and set volume to 40)'); if (!goal || !goal.trim()) return;
  var label = prompt('Name for the button:', goal.slice(0, 24)); if (!label) return;
  var item = [label.trim().slice(0, 30), goal.trim().slice(0, 200), '⚡'];
  custom.push(item); save('custom', custom); favs.push(item); save('favs', favs); drawHome(); toast('Button made', 'It is pinned on Home.', 'ok');
};
var installEvent = null;
window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); installEvent = e; });
$('installBtn').onclick = function () {
  if (installEvent) { installEvent.prompt(); installEvent = null; return; }
  toast('Add to Home screen', /iPhone|iPad/.test(navigator.userAgent) ? 'Press Share, then Add to Home Screen.' : 'Open the browser menu, then Install app.', '', 7000);
};
$('clearBtn').onclick = function () { chat = []; save('chat', chat); $('chat').textContent = ''; toast('Chat cleared', '', 'ok'); };

// ── look ──────────────────────────────────────────────────────────────────────
var THEMES = { aurora: '#4da3ff,#a06bff', sunset: '#ff8a4d,#ff4d8d', mint: '#3ddc97,#2fb8ff', gold: '#ffcc4d,#ff7a3d', violet: '#b78bff,#ff6bd0', mono: '#e8ecf4,#8d97a8' };
function applyPrefs() {
  document.documentElement.setAttribute('data-theme', prefs.theme); document.documentElement.classList.toggle('amoled', prefs.amoled);
  $('amoled').checked = prefs.amoled; $('haptic').checked = prefs.haptic; $('speak').checked = prefs.speak; $('lang').value = prefs.lang;
  $('swatches').textContent = '';
  Object.keys(THEMES).forEach(function (k) {
    var b = el('button', k === prefs.theme ? 'on' : ''); b.style.background = 'linear-gradient(135deg,' + THEMES[k] + ')'; b.setAttribute('aria-label', k + ' colours');
    b.onclick = function () { prefs.theme = k; save('prefs', prefs); buzz(); applyPrefs(); }; $('swatches').appendChild(b);
  });
}
['amoled', 'haptic', 'speak'].forEach(function (k) { $(k).onchange = function () { prefs[k] = $(k).checked; save('prefs', prefs); applyPrefs(); }; });
$('lang').onchange = function () { prefs.lang = $('lang').value; save('prefs', prefs); };

// ── sign in, pairing, laptop health ───────────────────────────────────────────
function greet() { var h = new Date().getHours(); $('hello').textContent = h < 5 ? 'Up late?' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening'; }
function showLogin() {
  screen('pair'); me = null;
  fetch('/app/auth-info').then(function (r) { return r.json(); }).then(function (j) {
    $('loginBox').style.display = j.account ? 'block' : 'none';
    if (j.account) $('hint').textContent = 'Account: ' + (j.hint || '') + '. Use the password you set on your laptop.';
    $('pairH').textContent = j.account ? 'Or pair with a code' : 'Pair with your laptop';
  }).catch(function () {});
}
function status() {
  $('sub').textContent = me.desktop ? 'laptop online · screen ready' : 'laptop online · screen ' + (me.canWake ? 'resting' : 'off');
  $('dot').classList.remove('bad');
}
function boot() {
  fetch('/app/me', { credentials: 'same-origin', cache: 'no-store' }).then(function (r) { if (r.status === 401) { showLogin(); return null; } if (r.status >= 500) throw new Error('down'); return r.json(); }).then(function (j) {
    if (!j) return; me = j;
    if (j.sammy === false) { showStart(); return; }
    screen('app'); status(); greet(); applyPrefs(); drawHome(); drawRecents(); drawPeek();
    $('chat').textContent = ''; chat.forEach(bubble);
    $('ideas').textContent = ''; IDEAS.forEach(function (i) { var c = el('button', 'chip', i); c.onclick = function () { run(i); }; $('ideas').appendChild(c); });
    select(tab); loadApps();
  }).catch(function () { if (!me) { screen('start'); $('startMsg').textContent = 'Cannot reach your laptop right now. It may be off or offline.'; $('startBtn').style.display = 'none'; } else $('sub').textContent = 'cannot reach laptop'; });
}
// Sammy not running on the laptop: the always-on launcher can start it. We wait for it to come up, then open the app.
function showStart() { screen('start'); $('startBtn').style.display = 'block'; $('startBtn').disabled = false; $('startBtn').textContent = 'Start Sammy on my laptop'; $('startMsg').textContent = "Your laptop is on, but Sammy hasn't been started. Start it from here."; $('serr').textContent = ''; }
$('startBtn').onclick = function () {
  var b = $('startBtn'); b.disabled = true; b.textContent = 'Starting Sammy…'; $('serr').textContent = '';
  function back(msg) { b.disabled = false; b.textContent = 'Start Sammy on my laptop'; $('serr').textContent = msg; }
  post('/launcher/start').then(function (x) {
    if (!x.ok || !x.j.ok) { back((x.j && x.j.error) || 'Could not start Sammy.'); return; }
    var tries = 0, t = setInterval(function () {
      tries++;
      fetch('/app/me', { credentials: 'same-origin', cache: 'no-store' }).then(function (r) { return r.status === 200 ? r.json() : null; }).then(function (j) {
        if (j && j.sammy !== false) { clearInterval(t); boot(); } else if (tries > 45) { clearInterval(t); back((x.j && x.j.note) || 'Sammy started but phone access is not on yet. Turn it on once on the laptop with "Keep it on".'); }
      }).catch(function () {});
    }, 2000);
  }).catch(function () { back('Could not reach your laptop.'); });
};
function deviceName() { var u = navigator.userAgent; return /iPhone/.test(u) ? 'iPhone' : /iPad/.test(u) ? 'iPad' : /Android/.test(u) ? 'Android phone' : 'Phone'; }
function doLogin() {
  var b = $('loginBtn'); b.disabled = true; $('lerr').textContent = '';
  post('/login', { email: $('em').value, password: $('pw').value, name: deviceName() }).then(function (x) {
    b.disabled = false; if (!x.ok || !x.j.ok) { $('lerr').textContent = (x.j && x.j.error) || 'Could not sign in.'; return; } $('pw').value = ''; boot();
  }).catch(function () { b.disabled = false; $('lerr').textContent = 'Could not reach your laptop.'; });
}
$('loginBtn').onclick = doLogin; $('pw').addEventListener('keydown', function (e) { if (e.key === 'Enter') doLogin(); });
function doPair(code) {
  $('pairBtn').disabled = true; $('err').textContent = '';
  post('/pair', { code: code, name: deviceName() }).then(function (x) {
    $('pairBtn').disabled = false; if (!x.ok || !x.j.ok) { $('err').textContent = (x.j && x.j.error) || 'That code did not work.'; return; } history.replaceState(null, '', '/app'); boot();
  }).catch(function () { $('pairBtn').disabled = false; $('err').textContent = 'Could not reach your laptop.'; });
}
$('pairBtn').onclick = function () { doPair($('code').value); };
$('code').addEventListener('keydown', function (e) { if (e.key === 'Enter') doPair($('code').value); });
$('signout').onclick = function () { if (!confirm('Sign out of this phone?\n\nYou will need your email and password (or a new pairing code) to sign in again.')) return; post('/app/unpair').then(function () { me = null; boot(); }); };

function srvStatus() { return fetch('/launcher/status', { credentials: 'same-origin', cache: 'no-store' }).then(function (r) { if (!r.ok) throw new Error('x'); return r.json(); }).then(function (j) { $('sSrv').textContent = j.sammy ? (j.bridge ? 'running' : 'running (phone access starting)') : (j.starting ? 'starting…' : 'not running'); }).catch(function () { $('sSrv').textContent = 'cannot tell'; }); }
$('srvBtn').onclick = function () {
  var b = $('srvBtn'); b.disabled = true; b.textContent = 'Starting…'; $('srvMsg').textContent = '';
  post('/launcher/start').then(function (x) {
    b.disabled = false; b.textContent = 'Start Sammy server';
    $('srvMsg').textContent = !x.ok || !x.j.ok ? ((x.j && x.j.error) || 'Could not start it.') : (x.j.started ? 'Sammy started on your laptop.' : 'Sammy was already running.'); srvStatus();
  }).catch(function () { b.disabled = false; b.textContent = 'Start Sammy server'; $('srvMsg').textContent = 'Could not reach the launcher on your laptop.'; });
};
function fillSettings() { if (!me) return; srvStatus(); $('sName').textContent = me.name || 'this phone'; $('sDesk').textContent = me.desktop ? 'on' : me.canWake ? 'resting' : 'off on the laptop'; $('sAcc').textContent = me.expiresAt ? 'until ' + new Date(me.expiresAt).toLocaleString() : 'until you turn it off'; }

// Keep checking the laptop: a clear "cannot reach it" screen instead of a raw error page, and it reconnects by itself.
var downSince = 0;
function health() {
  fetch('/app/me', { credentials: 'same-origin', cache: 'no-store' }).then(function (r) {
    if (r.status === 401) { if (me) { me = null; boot(); } return null; }
    if (r.status >= 500) throw new Error('down');
    return r.json().then(function (j) {
      if (j.sammy === false) { showStart(); return; }
      var changed = !me || me.desktop !== j.desktop || me.canWake !== j.canWake, back = downSince;
      me = j; downSince = 0; $('down').classList.remove('on'); status();
      if (changed || back) { drawPeek(); select(tab); }
    });
  }).catch(function () {
    if (!downSince) downSince = Date.now();
    $('downMsg').textContent = 'It may be off, asleep or offline. Retrying for ' + Math.round((Date.now() - downSince) / 1000) + ' s.';
    if (me) { $('down').classList.add('on'); $('dot').classList.add('bad'); $('sub').textContent = 'reconnecting…'; }
  });
}
setInterval(function () { if (me && $('app').classList.contains('on') && !document.hidden) health(); }, 4000);
var pairCode = new URLSearchParams(location.search).get('pair'); if (pairCode) { $('code').value = pairCode; history.replaceState(null, '', '/app'); doPair(pairCode); } else boot();
