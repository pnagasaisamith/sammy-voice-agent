// Sammy Browser — new tab.
document.documentElement.classList.add('js');
// Greeting by time of day; a typed URL opens directly instead of being searched.
const h = new Date().getHours();
document.getElementById('hi').textContent = h < 5 ? 'Up late? What are we doing?' : h < 12 ? 'Good morning. What are we doing today?' : h < 17 ? 'Good afternoon. What next?' : 'Good evening. What are we doing?';
document.getElementById('f').addEventListener('submit', (e) => {
  const v = document.getElementById('q').value.trim();
  if (/^[a-z]+:\/\//i.test(v) || /^[^\s]+\.[a-z]{2,}(\/\S*)?$/i.test(v)) { e.preventDefault(); location.href = /^[a-z]+:\/\//i.test(v) ? v : 'https://' + v; }
});

(() => {
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const input = document.getElementById('q');
  const form0 = document.getElementById('f');

  // ---------- pointer (shared by parallax + core tilt) ----------
  const ptr = { x: 0, y: 0, sx: 0, sy: 0, wx: 0, wy: 0, cx: -9999, cy: -9999, t: 0 };
  if (!reduce) {
    window.addEventListener('pointermove', (e) => {
      ptr.x = (e.clientX / innerWidth) * 2 - 1;
      ptr.y = (e.clientY / innerHeight) * 2 - 1;
      ptr.cx = e.clientX; ptr.cy = e.clientY; ptr.t = performance.now();
    }, { passive: true });
    document.documentElement.addEventListener('pointerleave', () => { ptr.cx = ptr.cy = -9999; });
  }
  // Parallax vars are scoped to the three layers that use them (not :root),
  // and only written when the smoothed pointer actually moves.
  const parallaxEls = [document.querySelector('.atmos'), document.querySelector('.core-wrap'), document.getElementById('f')];
  const writeParallax = () => {
    if (Math.abs(ptr.sx - ptr.wx) < 0.001 && Math.abs(ptr.sy - ptr.wy) < 0.001) return;
    ptr.wx = ptr.sx; ptr.wy = ptr.sy;
    const x = ptr.sx.toFixed(3), y = ptr.sy.toFixed(3);
    for (const el of parallaxEls) { el.style.setProperty('--px', x); el.style.setProperty('--py', y); }
  };

  // ---------- Sammy core: rotating particle sphere on 2D canvas ----------
  const cv = document.getElementById('core');
  const ctx = cv.getContext('2d');
  let W = 0, H = 0, DPR = 1;

  // Palette: signal red #FF354F (Sammy), bright blue #48A6FF / electric #287BFF (intelligence, focus).
  const RED = [255, 53, 79], BLUE = [72, 166, 255], ELECTRIC = [40, 123, 255], WHITE = [255, 240, 244];
  const mix = (a, b, k) => a.map((v, i) => Math.round(v + (b[i] - v) * k));
  const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;

  // Pre-rendered glow sprites, red -> blue in 12 steps (cheap bloom under 'lighter').
  const SPR = 12, SPR_SIZE = 32;
  const sprites = [];
  for (let i = 0; i < SPR; i++) {
    const c = document.createElement('canvas');
    c.width = c.height = SPR_SIZE;
    const g = c.getContext('2d');
    const col = mix(RED, BLUE, i / (SPR - 1));
    const grd = g.createRadialGradient(16, 16, 0, 16, 16, 16);
    grd.addColorStop(0, 'rgba(255,255,255,1)');
    grd.addColorStop(0.18, rgba(col, 0.95));
    grd.addColorStop(0.45, rgba(col, 0.28));
    grd.addColorStop(1, rgba(col, 0));
    g.fillStyle = grd;
    g.fillRect(0, 0, SPR_SIZE, SPR_SIZE);
    sprites.push(c);
  }

  // Points: Fibonacci sphere + two tilted orbital rings (blue = intelligence).
  const pts = [];
  const N = Math.min(640, Math.round(420 + (navigator.hardwareConcurrency || 4) * 28));
  const GA = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < N; i++) {
    const y = 1 - (i / (N - 1)) * 2;
    const r = Math.sqrt(1 - y * y);
    const th = GA * i;
    pts.push({ x: Math.cos(th) * r, y, z: Math.sin(th) * r, s: 0.7 + Math.random() * 0.6, ring: 0, ph: Math.random() * 6.28 });
  }
  const addRing = (count, radius, tiltX, tiltZ, id) => {
    const cx = Math.cos(tiltX), sx = Math.sin(tiltX), cz = Math.cos(tiltZ), sz = Math.sin(tiltZ);
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2;
      let x = Math.cos(a) * radius, y = 0, z = Math.sin(a) * radius;
      let y2 = y * cx - z * sx, z2 = y * sx + z * cx; y = y2; z = z2;
      let x2 = x * cz - y * sz; y2 = x * sz + y * cz; x = x2; y = y2;
      pts.push({ x, y, z, s: 0.55 + Math.random() * 0.4, ring: id, ph: a });
    }
  };
  addRing(120, 1.42, 1.18, 0.38, 1);
  addRing(100, 1.62, 1.32, -0.62, 2);

  // Focus energy: 0 idle -> 1 while the search box is focused. Each keystroke adds a ripple.
  let energy = 0, energyT = document.activeElement === input ? 1 : 0, kick = 0;
  const ripples = [];
  input.addEventListener('focus', () => { energyT = 1; if (reduce) render(); });
  input.addEventListener('blur', () => { energyT = 0; if (reduce) render(); });
  const burst = (amt) => {
    kick = Math.min(1, kick + amt);
    if (!reduce && ripples.length < 6) ripples.push({ age: 0 });
  };
  input.addEventListener('input', () => burst(0.35));

  function size() {
    const r = cv.getBoundingClientRect();
    DPR = Math.min(window.devicePixelRatio || 1, 2);
    W = r.width; H = r.height;
    cv.width = Math.round(W * DPR); cv.height = Math.round(H * DPR);
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  }

  let rot = 0;
  function draw(t, dt) {
    if (reduce) energy = energyT; else energy += (energyT - energy) * Math.min(1, dt * 4);
    kick *= Math.pow(0.04, dt);
    ptr.sx += (ptr.x - ptr.sx) * Math.min(1, dt * 3);
    ptr.sy += (ptr.y - ptr.sy) * Math.min(1, dt * 3);
    rot += dt * (0.26 + energy * 0.5 + kick * 1.2);

    const cx = W / 2, cy = H / 2;
    const breathe = reduce ? 1 : 1 + Math.sin(t * 1.15) * 0.03;
    const R = Math.min(W, H) * 0.27 * breathe * (1 + energy * 0.06 + kick * 0.05);
    const ringScale = 1 + energy * 0.12;
    const tiltY = rot + ptr.sx * 0.55;
    const tiltX = -0.32 + ptr.sy * 0.4;
    const cyR = Math.cos(tiltY), syR = Math.sin(tiltY), cxR = Math.cos(tiltX), sxR = Math.sin(tiltX);
    const F = 6;
    const blueShift = energy * 0.6; // focus pushes the colour bands toward blue

    ctx.clearRect(0, 0, W, H);
    ctx.globalCompositeOperation = 'lighter';

    // outer aura — fades to zero inside the canvas bounds so no edge is visible
    const auraR = Math.min(W / 2, H / 2) - 4;
    const aura = ctx.createRadialGradient(cx, cy, R * 0.2, cx, cy, auraR);
    aura.addColorStop(0, rgba(RED, 0.16 - energy * 0.06));
    aura.addColorStop(0.35, rgba(ELECTRIC, 0.10 + energy * 0.16));
    aura.addColorStop(0.7, rgba(ELECTRIC, 0.03 + energy * 0.05));
    aura.addColorStop(1, rgba(ELECTRIC, 0));
    ctx.fillStyle = aura; ctx.fillRect(0, 0, W, H);

    const proj = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const m = p.ring ? ringScale : 1;
      let x = p.x * m * cyR - p.z * m * syR, z = p.x * m * syR + p.z * m * cyR, y = p.y * m;
      const y2 = y * cxR - z * sxR; z = y * sxR + z * cxR; y = y2;
      const sc = F / (F + z);
      let k = p.ring === 1 ? 1 : p.ring === 2 ? 0.82 : 0.5 + 0.5 * Math.sin(p.y * 2.4 + p.x * 1.3 + t * 0.7);
      k += (1 - k) * blueShift;
      proj.push({ X: cx + x * R * sc, Y: cy + y * R * sc, z, sc, s: p.s, k, ring: p.ring, ph: p.ph });
    }
    proj.sort((a, b) => b.z - a.z);

    const drawPts = (front) => {
      for (const q of proj) {
        if ((q.z < 0) !== front) continue;
        const depth = (1 - q.z / (q.ring ? 1.8 : 1)) / 2; // 0 back .. 1 front
        const tw = reduce ? 1 : 0.75 + 0.25 * Math.sin(t * 2 + q.ph * 3);
        const a = (q.ring ? 0.5 + energy * 0.3 : 0.12 + depth * 0.58) * tw * (0.85 + energy * 0.3);
        const sz = (q.ring ? 5 : 3.6 + depth * 5.2) * q.s * q.sc * (1 + energy * 0.15);
        ctx.globalAlpha = Math.min(1, a);
        ctx.drawImage(sprites[Math.round(q.k * (SPR - 1))], q.X - sz, q.Y - sz, sz * 2, sz * 2);
      }
      ctx.globalAlpha = 1;
    };

    drawPts(false);

    // energy core: hot heart (Sammy red at rest, cooling to blue on focus) with a blue rim
    const pulse = reduce ? 0 : Math.sin(t * 2.3) * 0.5 + 0.5;
    const mid = mix([255, 86, 110], BLUE, energy * 0.55);
    const outer = mix(RED, ELECTRIC, energy * 0.7);
    const heart = ctx.createRadialGradient(cx - R * 0.08, cy - R * 0.1, 0, cx, cy, R * 0.95);
    heart.addColorStop(0, rgba(WHITE, 0.55 + energy * 0.3));
    heart.addColorStop(0.16, rgba(mid, 0.5 + energy * 0.15));
    heart.addColorStop(0.42, rgba(outer, 0.18 + pulse * 0.08 + energy * 0.14));
    heart.addColorStop(0.75, rgba([18, 62, 134], 0.16 + energy * 0.1));
    heart.addColorStop(1, rgba(ELECTRIC, 0));
    ctx.fillStyle = heart;
    ctx.beginPath(); ctx.arc(cx, cy, R * 0.95, 0, Math.PI * 2); ctx.fill();

    const rim = ctx.createRadialGradient(cx, cy, R * 0.8, cx, cy, R * 1.18);
    rim.addColorStop(0, rgba(BLUE, 0));
    rim.addColorStop(0.5, rgba(BLUE, 0.10 + energy * 0.34 + kick * 0.15));
    rim.addColorStop(1, rgba(BLUE, 0));
    ctx.fillStyle = rim;
    ctx.beginPath(); ctx.arc(cx, cy, R * 1.18, 0, Math.PI * 2); ctx.fill();

    drawPts(true);

    // keystroke ripples: short-lived equatorial rings expanding outward
    for (let i = ripples.length - 1; i >= 0; i--) {
      const rp = ripples[i];
      rp.age += dt;
      const life = rp.age / 0.9;
      if (life >= 1) { ripples.splice(i, 1); continue; }
      const rr = R * (1.05 + life * 0.9);
      ctx.globalAlpha = (1 - life) * 0.7;
      ctx.strokeStyle = rgba(BLUE, 1);
      ctx.lineWidth = 1.5 * (1 - life) + 0.5;
      ctx.beginPath(); ctx.ellipse(cx, cy, rr, rr * 0.34, 0, 0, Math.PI * 2); ctx.stroke();
    }

    // specular glint
    ctx.globalAlpha = 0.45 + energy * 0.35;
    ctx.drawImage(sprites[SPR - 1], cx - R * 0.55 - 9, cy - R * 0.55 - 9, 18, 18);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';

    if (!reduce) writeParallax();
  }
  const render = () => draw(2.2, 0); // still frame for reduced motion

  let raf = 0, last = 0;
  const loop = (now) => {
    const t = now / 1000;
    const dt = last ? Math.min(0.05, t - last) : 0.016;
    last = t;
    if (coreOnScreen) draw(t, dt);
    fieldFrame(now, t, dt);
    raf = requestAnimationFrame(loop);
  };
  // One shared rAF loop: runs only while the tab is visible. The core draws only while on screen.
  let coreOnScreen = true;
  const start = () => { if (!raf && !reduce && !document.hidden) { last = 0; raf = requestAnimationFrame(loop); } };
  const stop = () => { cancelAnimationFrame(raf); raf = 0; };

  // ---------- background particle field (cheap: typed arrays, no per-frame allocation) ----------
  const fcv = document.getElementById('field');
  const fctx = fcv.getContext('2d');
  const FMAX = 130;
  const fRn = new Float32Array(FMAX), fTh = new Float32Array(FMAX), fZ = new Float32Array(FMAX), fPh = new Float32Array(FMAX);
  const fOx = new Float32Array(FMAX), fOy = new Float32Array(FMAX), fVx = new Float32Array(FMAX), fVy = new Float32Array(FMAX);
  const fSx = new Float32Array(FMAX), fSy = new Float32Array(FMAX);
  for (let i = 0; i < FMAX; i++) {
    fRn[i] = Math.sqrt(Math.random()); fTh[i] = Math.random() * 6.2832;
    fZ[i] = 0.35 + Math.random() * 0.65; fPh[i] = Math.random() * 6.2832;
  }
  // colour classes by index range: electric blue, bright blue, white, signal red (rare)
  const FCOL = ['#287BFF', '#48A6FF', '#F5F7FC', '#FF354F'];
  let FW = 0, FH = 0, FN = FMAX, fB0 = 0, fB1 = 0, fB2 = 0, FR = 0, fAngle = 0;
  const REPEL = 140, LINK = 118, LINK2 = LINK * LINK;
  let fLast = 0, fAcc = 0, fActive = 0;   // fActive: ms timestamp until which we run at full rate

  function fieldSize() {
    const d = Math.min(window.devicePixelRatio || 1, 2);
    FW = innerWidth; FH = innerHeight;
    fcv.width = Math.round(FW * d); fcv.height = Math.round(FH * d);
    fctx.setTransform(d, 0, 0, d, 0, 0);
    const weak = (navigator.hardwareConcurrency || 4) <= 4;
    const area = Math.min(1, Math.max(0.55, (FW * FH) / (1400 * 800)));
    FN = Math.max(70, Math.round((weak ? 90 : FMAX) * area));
    fB0 = Math.round(FN * 0.4); fB1 = Math.round(FN * 0.8); fB2 = Math.round(FN * 0.94);
    FR = Math.hypot(FW, FH) / 2;
  }

  function fieldBurst(x, y, strength) {
    if (reduce) return;
    for (let i = 0; i < FN; i++) {
      const dx = fSx[i] - x, dy = fSy[i] - y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      if (d > 380) continue;
      const f = (1 - d / 380) * strength * 420;
      fVx[i] += (dx / d) * f; fVy[i] += (dy / d) * f;
    }
    fActive = performance.now() + 2500;
  }

  function fieldFrame(now, t, dt, still) {
    // gentle idle: ~30fps when the pointer has been quiet and no burst is settling
    if (!still) {
      if (now > fActive && now - ptr.t > 2500) {
        fAcc += dt; if (fAcc < 0.032) return; dt = fAcc; fAcc = 0;
      } else fAcc = 0;
      fAngle += dt * 0.03;
    }
    const cx = FW / 2, cy = FH / 2;
    const px = ptr.cx, py = ptr.cy, R2 = REPEL * REPEL;
    const near = !still && px > -9000;
    fctx.clearRect(0, 0, FW, FH);

    // update + project
    for (let i = 0; i < FN; i++) {
      const z = fZ[i];
      const th = fTh[i] + fAngle * (0.4 + 0.6 * z);
      const r = fRn[i] * FR;
      const dr = still ? 0 : 7 * z;
      let x = cx + Math.cos(th) * r + (still ? 0 : Math.sin(t * 0.21 + fPh[i]) * dr) + fOx[i];
      let y = cy + Math.sin(th) * r + (still ? 0 : Math.cos(t * 0.17 + fPh[i] * 1.3) * dr) + fOy[i];
      if (!still) {
        if (near) {
          const dx = x - px, dy = y - py, d2 = dx * dx + dy * dy;
          if (d2 < R2 && d2 > 1) {
            const d = Math.sqrt(d2), f = 1 - d / REPEL;
            // soft push away up close, faint pull in the outer ring
            const k = (d < REPEL * 0.4 ? 1 : -0.3) * f * 220 * dt;
            fVx[i] += (dx / d) * k; fVy[i] += (dy / d) * k;
          }
        }
        fVx[i] += (-fOx[i] * 4 - fVx[i] * 2.4) * dt;
        fVy[i] += (-fOy[i] * 4 - fVy[i] * 2.4) * dt;
        fOx[i] += fVx[i] * dt; fOy[i] += fVy[i] * dt;
      }
      fSx[i] = x; fSy[i] = y;
    }

    // connecting lines (faint; brighten near the cursor)
    fctx.strokeStyle = '#48A6FF'; fctx.lineWidth = 0.8;
    for (let i = 0; i < FN; i++) {
      const xi = fSx[i], yi = fSy[i];
      if (xi < -20 || xi > FW + 20 || yi < -20 || yi > FH + 20) continue;
      for (let j = i + 1; j < FN; j++) {
        const dx = xi - fSx[j], dy = yi - fSy[j], d2 = dx * dx + dy * dy;
        if (d2 > LINK2) continue;
        let a = (1 - Math.sqrt(d2) / LINK) * 0.2 * Math.min(fZ[i], fZ[j]);
        if (near) {
          const mx = (xi + fSx[j]) * 0.5 - px, my = (yi + fSy[j]) * 0.5 - py, md2 = mx * mx + my * my;
          if (md2 < 28900) a *= 1 + 2.6 * (1 - Math.sqrt(md2) / 170);
        }
        fctx.globalAlpha = a;
        fctx.beginPath(); fctx.moveTo(xi, yi); fctx.lineTo(fSx[j], fSy[j]); fctx.stroke();
      }
    }

    // particles, grouped by colour class
    let cls = -1;
    for (let i = 0; i < FN; i++) {
      const c = i < fB0 ? 0 : i < fB1 ? 1 : i < fB2 ? 2 : 3;
      if (c !== cls) { cls = c; fctx.fillStyle = FCOL[c]; }
      const z = fZ[i];
      const tw = still ? 1 : 0.8 + 0.2 * Math.sin(t * 1.3 + fPh[i] * 3);
      let a = (c === 2 ? 0.28 : 0.3 + 0.5 * z) * tw;
      if (near) {
        const dx = fSx[i] - px, dy = fSy[i] - py, d2 = dx * dx + dy * dy;
        if (d2 < R2) a = Math.min(1, a + (1 - Math.sqrt(d2) / REPEL) * 0.35);
      }
      fctx.globalAlpha = a;
      fctx.beginPath(); fctx.arc(fSx[i], fSy[i], 0.55 + 0.7 * z, 0, 6.2832); fctx.fill();
    }
    fctx.globalAlpha = 1;
  }

  size(); fieldSize();
  if (reduce) { render(); fieldFrame(0, 2.2, 0, true); } else start();
  window.addEventListener('resize', () => { size(); fieldSize(); if (reduce) { render(); fieldFrame(0, 2.2, 0, true); } });
  document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()));
  new IntersectionObserver(([en]) => { coreOnScreen = en.isIntersecting; }).observe(cv);
  if (!reduce) {
    input.addEventListener('focus', () => { const r = form0.getBoundingClientRect(); fieldBurst(r.left + r.width / 2, r.top + r.height / 2, 0.8); });
    document.querySelectorAll('.chip, .tile').forEach((el) => el.addEventListener('pointerdown', (e) => fieldBurst(e.clientX, e.clientY, 1)));
  }

  // ---------- scroll: hero recedes as you leave it (rAF-throttled, writes only on change) ----------
  const hero = document.querySelector('.hero');
  if (!reduce) {
    let sTick = false, lastSp = -1;
    const onScroll = () => {
      sTick = false;
      const sp = Math.min(1, Math.max(0, scrollY / (innerHeight * 0.85)));
      if (Math.abs(sp - lastSp) < 0.002) return;
      lastSp = sp;
      hero.style.setProperty('--sp', sp.toFixed(3));
    };
    window.addEventListener('scroll', () => { if (!sTick) { sTick = true; requestAnimationFrame(onScroll); } }, { passive: true });
  }

  // ---------- scroll-triggered reveals ----------
  const reveals = document.querySelectorAll('[data-reveal]');
  document.querySelectorAll('.cards [data-reveal]').forEach((el, i) => el.style.setProperty('--d', (i % 3) * 90 + Math.floor(i / 3) * 60 + 'ms'));
  if (reduce || !('IntersectionObserver' in window)) {
    reveals.forEach((el) => el.classList.add('in'));
  } else {
    const io = new IntersectionObserver((entries) => {
      for (const en of entries) if (en.isIntersecting) { en.target.classList.add('in'); io.unobserve(en.target); }
    }, { rootMargin: '0px 0px -12% 0px', threshold: 0.12 });
    reveals.forEach((el) => io.observe(el));
  }

  // ---------- 3D tilt + magnetic pull + cursor sheen (tiles, cards) ----------
  document.querySelectorAll('[data-tilt]').forEach((el) => {
    const big = el.classList.contains('card');
    const T = big ? 9 : 16, M = big ? 6 : 8;
    el.addEventListener('pointermove', (e) => {
      const r = el.getBoundingClientRect();
      const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
      el.style.setProperty('--mx', (x * 100).toFixed(1) + '%');
      el.style.setProperty('--my', (y * 100).toFixed(1) + '%');
      if (reduce) return;
      el.classList.add('live');
      el.style.setProperty('--rx', ((0.5 - y) * T).toFixed(2) + 'deg');
      el.style.setProperty('--ry', ((x - 0.5) * (T + 2)).toFixed(2) + 'deg');
      el.style.setProperty('--tx', ((x - 0.5) * M).toFixed(1) + 'px');
      el.style.setProperty('--ty', ((y - 0.5) * M * 0.75).toFixed(1) + 'px');
    });
    el.addEventListener('pointerleave', () => {
      el.classList.remove('live');
      ['--rx', '--ry', '--tx', '--ty'].forEach((p) => el.style.removeProperty(p));
    });
  });

  // ---------- magnetic chips ----------
  document.querySelectorAll('.chip').forEach((el) => {
    if (reduce) return;
    el.addEventListener('pointermove', (e) => {
      const r = el.getBoundingClientRect();
      el.classList.add('live');
      el.style.setProperty('--tx', (((e.clientX - r.left) / r.width - 0.5) * 10).toFixed(1) + 'px');
      el.style.setProperty('--ty', (((e.clientY - r.top) / r.height - 0.5) * 6).toFixed(1) + 'px');
    });
    el.addEventListener('pointerleave', () => {
      el.classList.remove('live');
      el.style.removeProperty('--tx'); el.style.removeProperty('--ty');
    });
  });

  // ---------- click ripple on every interactive surface ----------
  if (!reduce) {
    document.querySelectorAll('.fx').forEach((el) => {
      el.addEventListener('pointerdown', (e) => {
        let clip = el.querySelector(':scope > .fx-clip');
        if (!clip) { clip = document.createElement('span'); clip.className = 'fx-clip'; el.prepend(clip); }
        const r = el.getBoundingClientRect();
        const rp = document.createElement('span');
        rp.className = 'ripple';
        rp.style.setProperty('--x', (e.clientX - r.left).toFixed(0) + 'px');
        rp.style.setProperty('--y', (e.clientY - r.top).toFixed(0) + 'px');
        rp.style.setProperty('--s', (Math.max(r.width, r.height) / 5).toFixed(1));
        rp.addEventListener('animationend', () => rp.remove());
        clip.appendChild(rp);
      });
    });
  }

  // ---------- capability chips: prefill an example prompt (no backend calls) ----------
  const form = document.getElementById('f');
  form.addEventListener('animationend', (e) => { if (e.animationName === 'primed') form.classList.remove('primed'); });
  document.querySelectorAll('.chip[data-prompt]').forEach((el) => {
    el.addEventListener('click', () => {
      input.value = el.dataset.prompt;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      form.classList.remove('primed'); void form.offsetWidth; form.classList.add('primed');
      burst(0.8);
    });
  });
})();
