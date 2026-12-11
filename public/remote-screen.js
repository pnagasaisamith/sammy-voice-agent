// public/remote-screen.js — Phase 33 (live screen on the phone): the parts of the UI that keep screen sharing honest.
// Kept in its own file so the dashboard redesign can restyle it without touching phone logic.
//   1. A fixed "Your screen is being shared" bar with a Stop button, shown on the dashboard whenever a phone is watching.
//      (A native always-on-top bar on the PC does the same even when this page is closed; see agent/v3/screenShareBanner.js.)
//   2. SammyRemoteScreen.extra(): in Settings → "Use Sammy from your phone": who can reach this (LAN / Tailscale / PUBLIC internet),
//      a Stop button next to "a phone is watching", and "Pair a phone" for LAN/Tailscale (the screen only goes to a paired phone).
(function () {
  'use strict';
  var bar = null;
  function mkBar() {
    bar = document.createElement('div');
    bar.id = 'sammy-share-bar';
    bar.setAttribute('role', 'alert');
    bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483000;display:none;align-items:center;justify-content:center;gap:14px;padding:7px 12px;background:#b01c1c;color:#fff;font:600 14px system-ui,sans-serif';
    var t = document.createElement('span'); t.id = 'sammy-share-bar-text';
    var b = document.createElement('button'); b.textContent = 'Stop sharing';
    b.style.cssText = 'background:#fff;color:#b01c1c;border:0;border-radius:8px;padding:5px 12px;font:700 13px system-ui,sans-serif;cursor:pointer';
    b.onclick = function () { b.disabled = true; stop().then(function () { b.disabled = false; poll(); }); };
    bar.appendChild(t); bar.appendChild(b); document.body.appendChild(bar);
  }
  function stop() { return fetch('/api/remote/stop-sharing', { method: 'POST' }).then(function (r) { return r.json(); }).catch(function () { return { ok: false }; }); }
  function poll() {
    fetch('/api/remote/status').then(function (r) { return r.json(); }).then(function (s) {
      var on = !!(s && s.sharing && s.sharing.active);
      if (!bar) mkBar();
      bar.style.display = on ? 'flex' : 'none';
      if (on) document.getElementById('sammy-share-bar-text').textContent = 'Your screen is being shared with ' + (s.sharing.viewer || 'your phone');
    }).catch(function () { /* server restarting */ });
  }
  function start() { poll(); setInterval(poll, 3000); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();

  window.SammyRemoteScreen = {
    stop: stop,
    // rs = /api/remote/status; p1 = the phone-access panel; h = { el, row, tag, btn, qrSvg, reload }
    extra: function (rs, p1, h) {
      if (!rs || !rs.enabled) return;
      var pub = rs.exposure === 'public';
      var n = h.el('div', 'hint', (pub ? '⚠ ' : '') + (rs.exposureText || ''));
      n.style.cssText = 'margin:12px 0;padding:10px 12px;border-radius:10px;font-weight:600;' + (pub ? 'background:rgba(240,119,106,.16);border:1px solid #f0776a' : 'background:rgba(95,208,138,.12);border:1px solid #5fd08a');
      p1.insertBefore(n, p1.children[1] || null);
      if (rs.sharing && rs.sharing.active) {
        var r0 = h.row('Right now', 'Your screen is being shared with ' + (rs.sharing.viewer || 'a phone'), [h.tag('live', 't-warn')]);
        r0.appendChild(h.btn('Stop sharing', async function (ev) { ev.target.disabled = true; await stop(); h.reload(); }, 'btn danger'));
        p1.appendChild(r0);
      } else if (rs.desktop) {
        p1.appendChild(h.row('Screen sharing', 'enabled for paired phones; nothing is shown until a phone opens the Screen tab', [h.tag('ready', 't-mute')]));
      }
      if (!rs.tunnelMode) {                                  // LAN / Tailscale: pairing works here too (the tunnel block has its own)
        var tb = h.el('div'); tb.style.cssText = 'margin-top:14px';
        tb.appendChild(h.el('div', 'hint', 'The screen, mouse/keyboard and files go only to a PAIRED phone. Press "Pair a phone", then open the link (or scan the code) on the phone, on the same network.'));
        var box = h.el('div'); box.style.cssText = 'margin:10px 0';
        box.appendChild(h.btn('Pair a phone', async function (ev) {
          ev.target.disabled = true;
          var r = await fetch('/api/remote/pair', { method: 'POST' }).then(function (x) { return x.json(); }).catch(function (e) { return { ok: false, error: String(e) }; });
          ev.target.disabled = false;
          var old = box.querySelector('.pairres'); if (old) old.remove();
          var res = h.el('div', 'pairres'); res.style.marginTop = '10px';
          if (!r.ok) { res.appendChild(h.el('div', 'err', r.explain || r.error || 'Could not make a code')); box.appendChild(res); return; }
          var code = h.el('div', 'mono', r.display); code.style.cssText = 'font-size:28px;letter-spacing:.2em;font-weight:700;margin:6px 0';
          var q = h.el('div', 'qr'); q.appendChild(h.qrSvg(r.link));
          res.appendChild(h.el('div', 'hint', 'Code (works once, expires ' + new Date(r.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + '): ')); res.appendChild(code); res.appendChild(q);
          res.appendChild(h.el('div', 'mono', r.link));
          box.appendChild(res);
          var before = (rs.devices || []).length;
          var tm = setInterval(async function () { var s = await fetch('/api/remote/status').then(function (x) { return x.json(); }).catch(function () { return null; }); if (!s || !box.isConnected) { clearInterval(tm); return; } if ((s.devices || []).length !== before) { clearInterval(tm); h.reload(); } }, 2500);
        }, 'btn solid'));
        tb.appendChild(box);
        tb.appendChild(h.el('div', 'hint', 'Paired phones' + ((rs.devices || []).length ? '' : ': none yet')));
        (rs.devices || []).forEach(function (d) {
          var r1 = h.row(d.name, 'paired ' + new Date(d.createdAt).toLocaleString() + (d.lastSeenAt ? ' · last seen ' + new Date(d.lastSeenAt).toLocaleTimeString() : ''), []);
          r1.appendChild(h.btn('Remove', async function (ev) { ev.target.disabled = true; await fetch('/api/remote/phones/revoke', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: d.id }) }).catch(function () {}); h.reload(); }, 'btn danger'));
          tb.appendChild(r1);
        });
        p1.appendChild(tb);
      }
    },
  };
})();
