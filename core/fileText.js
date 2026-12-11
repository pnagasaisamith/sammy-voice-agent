// ─────────────────────────────────────────────────────────────────────────────
// core/fileText.js — READ, for files, universally.
//
// READ is a primitive. A file format is not a capability, it is a decoding, and
// the difference matters: the moment "read a PDF" and "read a spreadsheet"
// become separate capabilities, the agent needs to be taught every format that
// will ever exist, and the ones nobody taught it fail as mysteries.
//
// So this has exactly one job: given a path, return the text, or say honestly
// why not — and when it cannot decode something itself, name the modality that
// CAN rather than declining flat. An image is not unreadable; it is unreadable
// BY THIS RUNG, and vision reads it. Audio is unreadable here and transcription
// reads it. Turning "I can't" into "not by me, by that" is what keeps the
// ladder working instead of dead-ending.
//
// ── TWO DESIGN CHOICES WORTH THE WORDS ──────────────────────────────────────
//
// SNIFF FIRST, EXTENSION SECOND. What a file IS beats what it is CALLED. A .txt
// that is really a PDF, a screenshot saved as .dat, a download whose extension
// was lost — all of these read correctly if you look at the bytes, and all fail
// confusingly if you trust the name. Extension is used only to break ties the
// bytes cannot (a .csv and a .md are both just text).
//
// NO NEW DEPENDENCIES. DOCX, XLSX, PPTX and ODT are ZIP archives full of XML,
// and Node ships zlib, so a small central-directory reader plus inflateRaw
// covers all of them for nothing. That matters because this product runs at
// zero cost by rule, and "install a parser per format" is how that rule dies.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';

/** What a file turned out to be. Reported so a caller can explain itself. */
export const FILE_KIND = Object.freeze({
  TEXT: 'text',
  JSON: 'json',
  CSV: 'csv',
  PDF: 'pdf',
  DOCUMENT: 'document',       // .docx / .odt — prose
  SPREADSHEET: 'spreadsheet', // .xlsx / .ods — cells
  SLIDES: 'slides',           // .pptx / .odp
  ARCHIVE: 'archive',         // .zip and friends — listed, never auto-extracted
  IMAGE: 'image',
  AUDIO: 'audio',
  VIDEO: 'video',
  BINARY: 'binary',
  UNKNOWN: 'unknown',
});

/**
 * The rung that CAN read this, when this one cannot. Naming it is the
 * difference between a dead end and a ladder.
 */
export const NEEDS = Object.freeze({
  VISION: 'vision',           // an image — pixels, so a vision model reads it
  TRANSCRIPTION: 'transcription', // audio — speech-to-text reads it
  NOTHING: null,
});

// Magic numbers, in the order they must be tested. Deliberately data, not a
// chain of ifs, so adding a format is one line and cannot introduce control
// flow bugs.
const SIGNATURES = [
  { kind: FILE_KIND.PDF, test: (b) => b.length > 4 && b.toString('latin1', 0, 5) === '%PDF-' },
  { kind: 'zip', test: (b) => b.length > 4 && b[0] === 0x50 && b[1] === 0x4B && (b[2] === 3 || b[2] === 5 || b[2] === 7) },
  { kind: FILE_KIND.IMAGE, test: (b) => b.length > 8 && b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG' },
  { kind: FILE_KIND.IMAGE, test: (b) => b.length > 3 && b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF },
  { kind: FILE_KIND.IMAGE, test: (b) => b.length > 4 && b.toString('latin1', 0, 4) === 'GIF8' },
  { kind: FILE_KIND.IMAGE, test: (b) => b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' },
  { kind: FILE_KIND.IMAGE, test: (b) => b.length > 2 && b[0] === 0x42 && b[1] === 0x4D },           // BMP
  { kind: FILE_KIND.AUDIO, test: (b) => b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WAVE' },
  { kind: FILE_KIND.AUDIO, test: (b) => b.length > 3 && b.toString('latin1', 0, 3) === 'ID3' },
  // Raw MP3 frame sync: eleven set bits. Deliberately the LAST audio test and
  // deliberately never reached for BOM'd text — see textBom() below. Its mask
  // is only three bits wide on the second byte, so it collides with real
  // things: 0xFF 0xFE is a UTF-16LE byte-order mark, and 0xFE & 0xE0 is 0xE0,
  // so a perfectly ordinary UTF-16 text file matched this and was reported as
  // audio. Found by the suite, not by reading the table.
  { kind: FILE_KIND.AUDIO, test: (b) => b.length > 2 && b[0] === 0xFF && (b[1] & 0xE0) === 0xE0 },
  { kind: FILE_KIND.AUDIO, test: (b) => b.length > 4 && b.toString('latin1', 0, 4) === 'fLaC' },
  { kind: FILE_KIND.AUDIO, test: (b) => b.length > 4 && b.toString('latin1', 0, 4) === 'OggS' },
  { kind: FILE_KIND.VIDEO, test: (b) => b.length > 12 && b.toString('latin1', 4, 8) === 'ftyp' },   // MP4/MOV family
  { kind: FILE_KIND.VIDEO, test: (b) => b.length > 4 && b[0] === 0x1A && b[1] === 0x45 && b[2] === 0xDF && b[3] === 0xA3 }, // Matroska/WebM
  { kind: FILE_KIND.ARCHIVE, test: (b) => b.length > 2 && b[0] === 0x1F && b[1] === 0x8B },         // gzip
  { kind: FILE_KIND.ARCHIVE, test: (b) => b.length > 6 && b.toString('latin1', 0, 6) === '7z\xBC\xAF\x27\x1C' },
  { kind: FILE_KIND.ARCHIVE, test: (b) => b.length > 4 && b.toString('latin1', 0, 4) === 'Rar!' },
  { kind: FILE_KIND.ARCHIVE, test: (b) => b.length > 6 && b.toString('latin1', 0, 6) === 'ustar\0' },
  { kind: FILE_KIND.BINARY, test: (b) => b.length > 4 && b[0] === 0x7F && b.toString('latin1', 1, 4) === 'ELF' },
  { kind: FILE_KIND.BINARY, test: (b) => b.length > 2 && b[0] === 0x4D && b[1] === 0x5A },          // PE/EXE
];

// ── A minimal ZIP reader ────────────────────────────────────────────────────
// Central-directory based, because the local headers can lie about sizes when
// data descriptors are used — the central directory is the authoritative index
// and reading it is the difference between "works on files I made" and "works
// on files real software wrote".
function readZipEntries(buf) {
  // End of central directory: scan back for its signature. The comment field is
  // variable-length, so there is no fixed offset to jump to.
  let eocd = -1;
  const from = Math.max(0, buf.length - 66_000);
  for (let i = buf.length - 22; i >= from; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;

  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count && off + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const rawSize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    entries.push({ name, method, compSize, rawSize, localOff });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries.length ? { entries, buf } : null;
}

function extractZipEntry(zip, name) {
  const e = zip.entries.find((x) => x.name === name);
  if (!e) return null;
  const buf = zip.buf;
  // The local header's own name/extra lengths are what locate the data; the
  // central directory's copies can differ.
  if (buf.readUInt32LE(e.localOff) !== 0x04034b50) return null;
  const nameLen = buf.readUInt16LE(e.localOff + 26);
  const extraLen = buf.readUInt16LE(e.localOff + 28);
  const start = e.localOff + 30 + nameLen + extraLen;
  const data = buf.subarray(start, start + (e.compSize || e.rawSize));
  try {
    if (e.method === 0) return Buffer.from(data);          // stored
    if (e.method === 8) return zlib.inflateRawSync(data);  // deflate
  } catch { return null; }
  return null;                                             // some other method
}

// XML → readable text. Not a parser: OOXML's text lives in leaf elements and
// everything else is formatting, so stripping tags and restoring the handful of
// break elements as whitespace gets the CONTENT out without pretending to
// understand the schema.
function xmlToText(xml) {
  return String(xml)
    .replace(/<w:tab\b[^>]*\/?>/g, '\t')
    .replace(/<(w:br|w:cr)\b[^>]*\/?>/g, '\n')
    .replace(/<\/(w:p|a:p|text:p)>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// A spreadsheet's cell text is pooled in sharedStrings.xml and referenced by
// index from the sheet, so reading only the sheet yields numbers and nothing
// else. Both parts are needed for the result to mean anything.
function xlsxText(zip) {
  const shared = [];
  const ss = extractZipEntry(zip, 'xl/sharedStrings.xml');
  if (ss) {
    for (const m of ss.toString('utf8').matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      shared.push(xmlToText(m[1].replace(/<\/t>/g, '</t> ')));
    }
  }
  const sheets = zip.entries.filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const out = [];
  for (const sheet of sheets) {
    const xml = extractZipEntry(zip, sheet.name);
    if (!xml) continue;
    const rows = [];
    for (const rowM of xml.toString('utf8').matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      for (const cM of rowM[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const isShared = /\bt="s"/.test(cM[1]);
        const v = cM[2].match(/<v>([\s\S]*?)<\/v>/)?.[1]
          ?? cM[2].match(/<t[^>]*>([\s\S]*?)<\/t>/)?.[1] ?? '';
        cells.push(isShared ? (shared[Number(v)] ?? '') : xmlToText(v));
      }
      // A row of nothing but empty cells is layout, not data.
      if (cells.some((c) => String(c).trim())) rows.push(cells.join('\t'));
    }
    if (rows.length) out.push(rows.join('\n'));
  }
  return out.join('\n\n');
}

function pptxText(zip) {
  const slides = zip.entries.filter((e) => /^ppt\/slides\/slide\d+\.xml$/.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const out = [];
  for (const s of slides) {
    const xml = extractZipEntry(zip, s.name);
    if (!xml) continue;
    const text = xmlToText(xml.toString('utf8').replace(/<\/a:t>/g, '</a:t>\n'));
    if (text) out.push(text);
  }
  return out.join('\n\n');
}

/**
 * A byte-order mark, if there is one.
 *
 * Checked BEFORE the magic-number table, because a BOM is a far more specific
 * claim than any of those signatures: it is a deliberate marker meaning "this
 * is text, in this encoding", where a signature like the MP3 frame sync is
 * three bits of coincidence. Sniffing generally beats extensions, but between
 * two sniffed signals the more specific one has to win, or the vaguer one
 * silently steals files from the more precise one — which is exactly what
 * happened here: every UTF-16LE file was read as audio.
 */
function textBom(buf) {
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) return 'utf16le';
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) return 'utf16be';
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) return 'utf8';
  return null;
}

/** Does this look like text a human wrote, rather than bytes a program wrote? */
function looksTextual(buf) {
  if (!buf.length) return true;                      // an empty file IS readable
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  let control = 0;
  for (const b of sample) {
    if (b === 0) return false;                       // a NUL rules it out outright
    if (b < 9 || (b > 13 && b < 32)) control++;
  }
  return control / sample.length < 0.05;
}

function decodeText(buf) {
  // BOM-aware. A UTF-16 file read as UTF-8 comes back as interleaved NULs,
  // which then looks like a binary file — so this has to happen before the
  // textual check, not after.
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) return buf.toString('utf16le', 2);
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    const swapped = Buffer.from(buf.subarray(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) return buf.toString('utf8', 3);
  return buf.toString('utf8');
}

/**
 * Read any file as text, or say honestly why not.
 *
 * @returns {Promise<{ok:boolean, kind:string, text?:string, chars?:number,
 *   evidence:string, reason?:string, needs?:string|null, path:string, bytes:number}>}
 */
export async function readFileAsText(filePath, { maxChars = 200_000, maxBytes = 64 * 1024 * 1024 } = {}) {
  const p = String(filePath || '');
  const base = { path: p, kind: FILE_KIND.UNKNOWN, bytes: 0, needs: NEEDS.NOTHING };

  let stat;
  try { stat = fs.statSync(p); } catch (e) {
    return { ...base, ok: false, reason: 'not_found', evidence: `no file at ${p}: ${String(e.code || e.message)}` };
  }
  if (stat.isDirectory()) {
    return { ...base, ok: false, reason: 'is_a_directory', bytes: 0, evidence: `${p} is a directory, not a file` };
  }
  base.bytes = stat.size;
  if (stat.size === 0) {
    return { ...base, ok: true, kind: FILE_KIND.TEXT, text: '', chars: 0, evidence: 'the file is empty (0 bytes)' };
  }

  // ── Sniff from a HEADER, decide, and only then read the rest ──────────────
  // The first version read the whole file before working out what it was, so
  // pointing this at a 5GB video loaded 5GB into memory in order to reply "that
  // is a video". maxChars bounded the OUTPUT and nothing bounded the READ.
  //
  // Every signature in the table lives in the first handful of bytes, so a
  // small header answers the question, and the formats that genuinely need the
  // whole file (text, PDF, ZIP) are exactly the ones worth spending memory on.
  const HEAD = 64 * 1024;
  let head;
  try {
    const fd = fs.openSync(p, 'r');
    try {
      head = Buffer.alloc(Math.min(HEAD, stat.size));
      fs.readSync(fd, head, 0, head.length, 0);
    } finally { fs.closeSync(fd); }
  } catch (e) {
    return { ...base, ok: false, reason: 'unreadable', evidence: `could not read ${p}: ${String(e.code || e.message)}` };
  }

  const ext = path.extname(p).toLowerCase();
  // A byte-order mark settles it: the file has declared itself to be text, and
  // no magic-number guess should be allowed to override an explicit statement.
  const bom = textBom(head);
  const sniffed = bom ? null
    : SIGNATURES.find((s) => { try { return s.test(head); } catch { return false; } })?.kind || null;

  // Kinds that are answered from the header alone never touch the rest of the
  // file. This is what makes pointing the reader at a video safe.
  const HEADER_ONLY = new Set([FILE_KIND.IMAGE, FILE_KIND.AUDIO, FILE_KIND.VIDEO, FILE_KIND.BINARY, FILE_KIND.ARCHIVE]);

  let buf = head;
  if (!HEADER_ONLY.has(sniffed) && stat.size > head.length) {
    // Refuse rather than exhaust memory. An honest "too big" naming the real
    // size is a better answer than an out-of-memory crash, and a crash here
    // would take the whole agent down over one oversized file.
    if (stat.size > maxBytes) {
      return { ...base, ok: false, kind: sniffed === 'zip' ? FILE_KIND.ARCHIVE : (sniffed || FILE_KIND.UNKNOWN),
        reason: 'too_large',
        evidence: `${(stat.size / 1024 / 1024).toFixed(1)}MB is past the ${(maxBytes / 1024 / 1024).toFixed(0)}MB reading limit — not read, to avoid exhausting memory` };
    }
    try { buf = fs.readFileSync(p); } catch (e) {
      return { ...base, ok: false, reason: 'unreadable', evidence: `could not read ${p}: ${String(e.code || e.message)}` };
    }
  }
  const clip = (t) => (t.length > maxChars ? t.slice(0, maxChars) + '\n…[truncated]' : t);
  const done = (kind, text, evidence) => ({ ...base, ok: true, kind, text: clip(text), chars: text.length, evidence });

  // ── PDF ───────────────────────────────────────────────────────────────────
  if (sniffed === FILE_KIND.PDF) {
    try {
      const { PDFParse } = await import('pdf-parse');
      const parser = new PDFParse({ data: buf });
      try {
        const r = await parser.getText();
        const text = r?.text || '';
        // A PDF of scanned pages parses fine and yields nothing. That is not a
        // failure to read the file, it is a file whose content is pixels — so
        // it goes to vision rather than being reported as empty.
        if (!text.trim()) {
          return { ...base, ok: false, kind: FILE_KIND.PDF, reason: 'no_extractable_text', needs: NEEDS.VISION,
            evidence: 'the PDF parsed but contains no text layer — most likely scanned pages, which vision can read' };
        }
        return done(FILE_KIND.PDF, text, `extracted ${text.length} characters of text from the PDF`);
      } finally { await parser.destroy?.().catch(() => {}); }
    } catch (e) {
      return { ...base, ok: false, kind: FILE_KIND.PDF, reason: 'pdf_parse_failed', evidence: `pdf parser failed: ${String(e.message).slice(0, 120)}` };
    }
  }

  // ── ZIP-based: OOXML, OpenDocument, or a plain archive ────────────────────
  if (sniffed === 'zip') {
    const zip = readZipEntries(buf);
    if (!zip) {
      return { ...base, ok: false, kind: FILE_KIND.ARCHIVE, reason: 'unreadable_archive',
        evidence: 'the file starts like a ZIP but has no readable central directory' };
    }
    const names = zip.entries.map((e) => e.name);
    const has = (re) => names.some((n) => re.test(n));

    if (has(/^word\/document\.xml$/)) {
      const xml = extractZipEntry(zip, 'word/document.xml');
      const text = xml ? xmlToText(xml.toString('utf8')) : '';
      return text
        ? done(FILE_KIND.DOCUMENT, text, `read word/document.xml out of the .docx container (${zip.entries.length} parts)`)
        : { ...base, ok: false, kind: FILE_KIND.DOCUMENT, reason: 'no_text_found', evidence: 'the .docx contained no readable paragraph text' };
    }
    if (has(/^xl\/workbook\.xml$/)) {
      const text = xlsxText(zip);
      return text
        ? done(FILE_KIND.SPREADSHEET, text, `read ${names.filter((n) => /^xl\/worksheets\//.test(n)).length} sheet(s) out of the .xlsx container`)
        : { ...base, ok: false, kind: FILE_KIND.SPREADSHEET, reason: 'no_cells_found', evidence: 'the .xlsx contained no non-empty cells' };
    }
    if (has(/^ppt\/slides\/slide\d+\.xml$/)) {
      const text = pptxText(zip);
      return text
        ? done(FILE_KIND.SLIDES, text, `read ${names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).length} slide(s) out of the .pptx container`)
        : { ...base, ok: false, kind: FILE_KIND.SLIDES, reason: 'no_text_found', evidence: 'the .pptx slides contained no text' };
    }
    if (has(/^content\.xml$/)) {                       // OpenDocument
      const xml = extractZipEntry(zip, 'content.xml');
      const text = xml ? xmlToText(xml.toString('utf8')) : '';
      const kind = ext === '.ods' ? FILE_KIND.SPREADSHEET : ext === '.odp' ? FILE_KIND.SLIDES : FILE_KIND.DOCUMENT;
      return text
        ? done(kind, text, 'read content.xml out of the OpenDocument container')
        : { ...base, ok: false, kind, reason: 'no_text_found', evidence: 'the OpenDocument file contained no readable text' };
    }
    // A plain archive is LISTED, never auto-extracted. Unpacking someone's
    // archive because they asked what is in it is a side effect they did not
    // ask for, and a zip bomb is a real thing.
    const listing = names.slice(0, 200).join('\n');
    return { ...base, ok: true, kind: FILE_KIND.ARCHIVE, text: clip(listing), chars: listing.length,
      evidence: `archive listing only — ${names.length} entries, not extracted` };
  }

  // ── Formats another rung reads ────────────────────────────────────────────
  if (sniffed === FILE_KIND.IMAGE) {
    return { ...base, ok: false, kind: FILE_KIND.IMAGE, reason: 'not_text', needs: NEEDS.VISION,
      evidence: `an image (${stat.size} bytes) — there is no text to extract, but vision can describe or read it` };
  }
  if (sniffed === FILE_KIND.AUDIO) {
    return { ...base, ok: false, kind: FILE_KIND.AUDIO, reason: 'not_text', needs: NEEDS.TRANSCRIPTION,
      evidence: `audio (${stat.size} bytes) — transcription can turn it into text` };
  }
  if (sniffed === FILE_KIND.VIDEO) {
    return { ...base, ok: false, kind: FILE_KIND.VIDEO, reason: 'not_text', needs: NEEDS.TRANSCRIPTION,
      evidence: `video (${stat.size} bytes) — its audio track can be transcribed; the picture would need vision frame by frame` };
  }
  if (sniffed === FILE_KIND.ARCHIVE) {
    return { ...base, ok: false, kind: FILE_KIND.ARCHIVE, reason: 'compressed_archive',
      evidence: `a compressed archive (${stat.size} bytes) in a format this cannot list without extracting it` };
  }
  if (sniffed === FILE_KIND.BINARY) {
    return { ...base, ok: false, kind: FILE_KIND.BINARY, reason: 'executable_or_binary',
      evidence: `an executable or compiled binary (${stat.size} bytes) — nothing here is meant to be read as text` };
  }

  // ── Plain text, and the shapes of it worth naming ─────────────────────────
  const text = decodeText(buf);
  // looksTextual() rejects anything containing a NUL, and UTF-16 is half NULs
  // by construction — so a BOM'd file must bypass that check or it fails as
  // "unrecognised binary" immediately after being correctly identified as text.
  if (!bom && !looksTextual(buf) && !/^[\s{[]/.test(text)) {
    return { ...base, ok: false, kind: FILE_KIND.UNKNOWN, reason: 'unrecognised_binary',
      evidence: `${stat.size} bytes matching no known signature, and the content is not textual` };
  }

  if (ext === '.json' || /^\s*[{[]/.test(text)) {
    try {
      const parsed = JSON.parse(text);
      const pretty = JSON.stringify(parsed, null, 2);
      return done(FILE_KIND.JSON, pretty, `valid JSON (${Array.isArray(parsed) ? `${parsed.length} items` : `${Object.keys(parsed || {}).length} keys`})`);
    } catch {
      // Malformed JSON is still text, and returning the raw content is more
      // useful than refusing — the caller asked what is in the file.
      return done(FILE_KIND.TEXT, text, `${ext || 'text'} that looks like JSON but does not parse — returned as raw text`);
    }
  }
  if (ext === '.csv' || ext === '.tsv') {
    const lines = text.split(/\r?\n/).filter(Boolean);
    return done(FILE_KIND.CSV, text, `${lines.length} row(s) of delimited text`);
  }
  return done(FILE_KIND.TEXT, text, `${stat.size} bytes of plain text${ext ? ` (${ext})` : ''}`);
}
