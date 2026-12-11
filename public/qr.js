// ═════════════════════════════════════════════════════════════════════════════
// qr.js — a real QR encoder, in-page.
//
// ── WHY NOT AN IMAGE SERVICE ────────────────────────────────────────────────
//
// The obvious implementation is <img src="https://some-qr-api/?data=THE_URL">.
// The URL we encode contains a LIVE PAIRING TOKEN that grants control of this
// machine. Putting it in a query string to a third-party host would hand that
// token to them, and to every proxy in between, in exchange for saving an
// afternoon. So it is generated here.
//
// Byte mode, error-correction level L, versions 1–10 (up to ~230 bytes, which
// covers any LAN pairing URL comfortably). All eight masks are scored by the
// standard penalty rules and the best is chosen, so real scanners lock on.
// ═════════════════════════════════════════════════════════════════════════════

(function (global) {
  // ── Galois field GF(256) for Reed–Solomon ─────────────────────────────────
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  (function initGF() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;          // primitive polynomial
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  })();
  const mul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

  function rsGenerator(deg) {
    let poly = [1];
    for (let i = 0; i < deg; i++) {
      const next = new Array(poly.length + 1).fill(0);
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= mul(poly[j], EXP[i]);
        next[j + 1] ^= poly[j];
      }
      poly = next;
    }
    return poly;
  }

  function rsEncode(data, ecLen) {
    const gen = rsGenerator(ecLen);
    const res = new Array(ecLen).fill(0);
    for (const byte of data) {
      const factor = byte ^ res[0];
      res.shift();
      res.push(0);
      for (let i = 0; i < gen.length - 1; i++) res[i] ^= mul(gen[i + 1], factor);
    }
    return res;
  }

  // ── Version tables, error-correction level L only ─────────────────────────
  // [ total codewords, ec codewords per block, blocks in group 1, blocks in group 2 ]
  const VER_L = {
    1:  [26, 7, 1, 0],   2:  [44, 10, 1, 0],  3:  [70, 15, 1, 0],
    4:  [100, 20, 1, 0], 5:  [134, 26, 1, 0], 6:  [172, 18, 2, 0],
    7:  [196, 20, 2, 0], 8:  [242, 24, 2, 0], 9:  [292, 30, 2, 0],
    10: [346, 18, 2, 2],
  };
  const ALIGN = {
    1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30],
    6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50],
  };

  const dataCapacity = (v) => {
    const [total, ecPer, g1, g2] = VER_L[v];
    return total - ecPer * (g1 + g2);
  };

  function pickVersion(byteLen) {
    for (let v = 1; v <= 10; v++) {
      const cap = dataCapacity(v);
      const lenBits = v < 10 ? 8 : 16;                 // byte mode, versions 1–9 use 8 bits
      const needed = Math.ceil((4 + lenBits + byteLen * 8) / 8);
      if (needed <= cap) return v;
    }
    throw new Error('qr: payload too long for version 10');
  }

  // ── Bit stream ────────────────────────────────────────────────────────────
  function buildData(bytes, version) {
    const bits = [];
    const push = (val, len) => { for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1); };

    push(0b0100, 4);                                    // byte mode
    push(bytes.length, version < 10 ? 8 : 16);
    for (const b of bytes) push(b, 8);

    const capBits = dataCapacity(version) * 8;
    for (let i = 0; i < 4 && bits.length < capBits; i++) bits.push(0);   // terminator
    while (bits.length % 8) bits.push(0);

    const out = [];
    for (let i = 0; i < bits.length; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
      out.push(byte);
    }
    const pads = [0xec, 0x11];
    let k = 0;
    while (out.length < dataCapacity(version)) out.push(pads[k++ % 2]);
    return out;
  }

  /** Split into blocks, RS-encode each, then interleave — the spec's order. */
  function buildCodewords(data, version) {
    const [, ecPer, g1, g2] = VER_L[version];
    const totalBlocks = g1 + g2;
    const shortLen = Math.floor(data.length / totalBlocks);

    const blocks = [];
    const ecBlocks = [];
    let pos = 0;
    for (let i = 0; i < totalBlocks; i++) {
      const len = i < g1 ? shortLen : shortLen + 1;
      const block = data.slice(pos, pos + len);
      pos += len;
      blocks.push(block);
      ecBlocks.push(rsEncode(block, ecPer));
    }

    const out = [];
    const maxLen = Math.max(...blocks.map((b) => b.length));
    for (let i = 0; i < maxLen; i++) for (const b of blocks) if (i < b.length) out.push(b[i]);
    for (let i = 0; i < ecPer; i++) for (const b of ecBlocks) out.push(b[i]);
    return out;
  }

  // ── Matrix ────────────────────────────────────────────────────────────────
  function makeMatrix(version) {
    const n = version * 4 + 17;
    const m = Array.from({ length: n }, () => new Array(n).fill(null));   // null = free

    const finder = (r, c) => {
      for (let y = -1; y <= 7; y++) for (let x = -1; x <= 7; x++) {
        const yy = r + y, xx = c + x;
        if (yy < 0 || yy >= n || xx < 0 || xx >= n) continue;
        const onEdge = (y >= 0 && y <= 6 && (x === 0 || x === 6)) || (x >= 0 && x <= 6 && (y === 0 || y === 6));
        const core = y >= 2 && y <= 4 && x >= 2 && x <= 4;
        m[yy][xx] = onEdge || core ? 1 : 0;
      }
    };
    finder(0, 0); finder(0, n - 7); finder(n - 7, 0);

    for (let i = 8; i < n - 8; i++) {                    // timing
      const v = i % 2 === 0 ? 1 : 0;
      if (m[6][i] === null) m[6][i] = v;
      if (m[i][6] === null) m[i][6] = v;
    }

    const centers = ALIGN[version];                      // alignment
    for (const r of centers) for (const c of centers) {
      if (m[r][c] !== null) continue;
      for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) {
        const edge = Math.max(Math.abs(y), Math.abs(x));
        m[r + y][c + x] = edge === 1 ? 0 : 1;
      }
    }

    m[n - 8][8] = 1;                                     // dark module
    return m;
  }

  function reserveFormat(m, n) {
    const res = [];
    for (let i = 0; i < 9; i++) {
      if (m[8][i] === null) { m[8][i] = 0; res.push([8, i]); }
      if (m[i][8] === null) { m[i][8] = 0; res.push([i, 8]); }
    }
    for (let i = n - 8; i < n; i++) {
      if (m[8][i] === null) { m[8][i] = 0; res.push([8, i]); }
      if (m[i][8] === null) { m[i][8] = 0; res.push([i, 8]); }
    }
    return res;
  }

  function placeData(m, n, codewords, reserved) {
    const isReserved = new Set(reserved.map(([r, c]) => `${r},${c}`));
    const free = (r, c) => m[r][c] === null && !isReserved.has(`${r},${c}`);
    const bits = [];
    for (const cw of codewords) for (let i = 7; i >= 0; i--) bits.push((cw >> i) & 1);

    let bi = 0, up = true;
    for (let col = n - 1; col > 0; col -= 2) {
      if (col === 6) col--;                              // skip the timing column
      for (let k = 0; k < n; k++) {
        const row = up ? n - 1 - k : k;
        for (const c of [col, col - 1]) {
          if (!free(row, c)) continue;
          m[row][c] = bi < bits.length ? bits[bi++] : 0;
        }
      }
      up = !up;
    }
  }

  const MASKS = [
    (r, c) => (r + c) % 2 === 0,
    (r) => r % 2 === 0,
    (r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
  ];

  function penalty(m, n) {
    let p = 0;
    // Rule 1: runs of five or more
    for (let r = 0; r < n; r++) {
      for (const horiz of [true, false]) {
        let run = 1;
        for (let i = 1; i < n; i++) {
          const a = horiz ? m[r][i] : m[i][r];
          const b = horiz ? m[r][i - 1] : m[i - 1][r];
          if (a === b) { run++; } else { if (run >= 5) p += 3 + (run - 5); run = 1; }
        }
        if (run >= 5) p += 3 + (run - 5);
      }
    }
    // Rule 2: 2×2 blocks
    for (let r = 0; r < n - 1; r++) for (let c = 0; c < n - 1; c++) {
      const v = m[r][c];
      if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) p += 3;
    }
    // Rule 3: finder-like patterns
    const pat = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
    for (let r = 0; r < n; r++) for (let c = 0; c + 11 <= n; c++) {
      let h = true, v = true;
      for (let i = 0; i < 11; i++) {
        if (m[r][c + i] !== pat[i]) h = false;
        if (m[c + i][r] !== pat[i]) v = false;
      }
      if (h) p += 40;
      if (v) p += 40;
    }
    // Rule 4: dark/light balance
    let dark = 0;
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (m[r][c]) dark++;
    p += Math.floor(Math.abs((dark * 100) / (n * n) - 50) / 5) * 10;
    return p;
  }

  function formatBits(maskIdx) {
    // ECC level L = 01, then BCH(15,5) with the standard XOR mask.
    let data = (0b01 << 3) | maskIdx;
    let rem = data;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ (((rem >> 9) & 1) * 0b10100110111);
    return (((data << 10) | rem) ^ 0b101010000010010);
  }

  function applyFormat(m, n, maskIdx) {
    const bits = formatBits(maskIdx);
    const bit = (i) => (bits >> i) & 1;
    for (let i = 0; i <= 5; i++) { m[8][i] = bit(i); m[n - 1 - i][8] = bit(i); }
    m[8][7] = bit(6); m[8][8] = bit(7); m[7][8] = bit(8);
    m[n - 7][8] = bit(6);
    for (let i = 9; i <= 14; i++) m[14 - i][8] = bit(i);
    for (let i = 8; i <= 14; i++) m[8][n - 15 + i] = bit(i);
  }

  /** @returns {number[][]} square matrix of 0/1 */
  function qrMatrix(text) {
    const bytes = Array.from(new TextEncoder().encode(String(text)));
    const version = pickVersion(bytes.length);
    const n = version * 4 + 17;

    const data = buildData(bytes, version);
    const codewords = buildCodewords(data, version);

    let best = null, bestScore = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      const m = makeMatrix(version);
      const reserved = reserveFormat(m, n);
      placeData(m, n, codewords, reserved);
      // Mask only the data area — function patterns are never masked.
      const fixed = makeMatrix(version);
      const resSet = new Set(reserveFormat(fixed, n).map(([r, c]) => `${r},${c}`));
      for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
        if (fixed[r][c] !== null || resSet.has(`${r},${c}`)) continue;
        if (MASKS[mask](r, c)) m[r][c] ^= 1;
      }
      applyFormat(m, n, mask);
      const score = penalty(m, n);
      if (score < bestScore) { bestScore = score; best = m; }
    }
    return best;
  }

  global.qrMatrix = qrMatrix;
})(window);
