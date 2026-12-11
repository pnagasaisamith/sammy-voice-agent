// ─────────────────────────────────────────────────────────────────────────────
// brain/sqliteRead.js — a tiny READ-ONLY SQLite table reader in pure JS (no native build, no WASM, no new dependency; Node 20.18 has no
// node:sqlite). Used for Phase 24 to read a COPY of Chrome/Edge's `History` file. It walks the table b-tree of one table and returns only
// the columns the caller names — so cookies / logins / form data are never even decoded, because they live in other tables and files.
// Supports: UTF-8 databases, table b-trees (leaf + interior), overflow pages, INTEGER PRIMARY KEY rowid aliases. Not a general SQL engine.
// ─────────────────────────────────────────────────────────────────────────────

function varint(buf, pos) {
  let v = 0n;
  for (let i = 0; i < 9; i++) {
    const b = buf[pos + i];
    if (i === 8) { v = (v << 8n) | BigInt(b); return { v: Number(v), len: 9 }; }
    v = (v << 7n) | BigInt(b & 0x7f);
    if (!(b & 0x80)) return { v: Number(v), len: i + 1 };
  }
  return { v: Number(v), len: 9 };
}

function decodeRecord(payload) {
  const hdr = varint(payload, 0);
  const types = [];
  let p = hdr.len;
  while (p < hdr.v) { const t = varint(payload, p); types.push(t.v); p += t.len; }
  const out = [];
  let q = hdr.v;
  for (const t of types) {
    if (t === 0) out.push(null);
    else if (t >= 1 && t <= 6) {
      const n = [0, 1, 2, 3, 4, 6, 8][t];
      let v = 0n; for (let i = 0; i < n; i++) v = (v << 8n) | BigInt(payload[q + i]);
      const bits = BigInt(n * 8); if (v >> (bits - 1n)) v -= 1n << bits;     // two's complement
      out.push(Number(v)); q += n;
    } else if (t === 7) { out.push(payload.readDoubleBE(q)); q += 8; }
    else if (t === 8) out.push(0);
    else if (t === 9) out.push(1);
    else if (t >= 12 && t % 2 === 0) { const n = (t - 12) / 2; out.push(payload.subarray(q, q + n)); q += n; }
    else if (t >= 13) { const n = (t - 13) / 2; out.push(payload.toString('utf8', q, q + n)); q += n; }
    else out.push(null);
  }
  return out;
}

/** Returns an iterator-free reader over a database Buffer. */
function openDb(buf) {
  if (buf.length < 100 || buf.toString('latin1', 0, 15) !== 'SQLite format 3') throw new Error('not a SQLite database');
  let pageSize = buf.readUInt16BE(16); if (pageSize === 1) pageSize = 65536;
  const reserved = buf[20];
  const U = pageSize - reserved;
  const page = (n) => buf.subarray((n - 1) * pageSize, n * pageSize);

  function cellPayload(pg, off, isLeafTable) {
    const sz = varint(pg, off); let p = off + sz.len;
    const row = varint(pg, p); p += row.len;
    const P = sz.v, X = U - 35;
    if (P <= X) return { rowid: row.v, payload: pg.subarray(p, p + P) };
    const M = Math.floor(((U - 12) * 32) / 255) - 23;
    const K = M + ((P - M) % (U - 4));
    const local = K <= X ? K : M;
    const parts = [pg.subarray(p, p + local)];
    let next = pg.readUInt32BE(p + local), left = P - local, guard = 0;
    while (next && left > 0 && guard++ < 100000) {
      const op = page(next); const take = Math.min(left, U - 4);
      parts.push(op.subarray(4, 4 + take)); left -= take; next = op.readUInt32BE(0);
    }
    return { rowid: row.v, payload: Buffer.concat(parts) };
  }

  function* walk(rootPage) {
    const stack = [rootPage]; let guard = 0;
    while (stack.length && guard++ < 1e6) {
      const n = stack.pop(); const pg = page(n); const base = n === 1 ? 100 : 0;
      const type = pg[base]; const cells = pg.readUInt16BE(base + 3);
      if (type === 0x0d) {
        for (let i = 0; i < cells; i++) { const off = pg.readUInt16BE(base + 8 + i * 2); yield cellPayload(pg, off, true); }
      } else if (type === 0x05) {
        const kids = [];
        for (let i = 0; i < cells; i++) { const off = pg.readUInt16BE(base + 12 + i * 2); kids.push(pg.readUInt32BE(off)); }
        kids.push(pg.readUInt32BE(base + 8));
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);       // stack: leftmost child popped first
      }
    }
  }

  return { walk, page };
}

function splitColumns(sql) {
  const body = sql.slice(sql.indexOf('(') + 1, sql.lastIndexOf(')'));
  const parts = []; let depth = 0, cur = '';
  for (const ch of body) { if (ch === '(') depth++; if (ch === ')') depth--; if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch; }
  if (cur.trim()) parts.push(cur);
  return parts.map((s) => s.trim()).filter((s) => !/^(primary|unique|foreign|check|constraint)\b/i.test(s))
    .map((s) => { const m = s.match(/^["`[]?([A-Za-z0-9_]+)["`\]]?\s*(.*)$/s); return { name: m[1], rowidAlias: /integer\s+primary\s+key/i.test(m[2]) }; });
}

/**
 * Read ONLY the named columns of one table from a SQLite database held in `buf`.
 * @returns {object[]} rows like { url, title, last_visit_time }
 */
export function readSqliteTable(buf, table, columns, { maxRows = 200000 } = {}) {
  const db = openDb(buf);
  let root = 0, sql = '';
  for (const { payload } of db.walk(1)) {
    const r = decodeRecord(payload);                                    // type, name, tbl_name, rootpage, sql
    if (r[0] === 'table' && r[1] === table) { root = r[3]; sql = r[4]; break; }
  }
  if (!root) throw new Error(`no table "${table}"`);
  const cols = splitColumns(sql);
  const idx = columns.map((c) => cols.findIndex((x) => x.name === c));
  if (idx.some((i) => i < 0)) throw new Error(`table "${table}" lacks column(s): ${columns.filter((_, k) => idx[k] < 0).join(', ')}`);
  const rows = [];
  for (const { rowid, payload } of db.walk(root)) {
    const rec = decodeRecord(payload);
    const row = {};
    columns.forEach((c, k) => { const i = idx[k]; row[c] = cols[i].rowidAlias ? rowid : (rec[i] ?? null); });
    rows.push(row);
    if (rows.length >= maxRows) break;
  }
  return rows;
}
