// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/artifacts.js — REAL DELIVERABLES, VERIFIED BY REOPENING THEM.
//
// The model writes ONE thing: Markdown. This module turns it into the format
// the user asked for — Word, Excel, PowerPoint, PDF, CSV, Markdown or text —
// and then OPENS THE FILE IT JUST WROTE to confirm the content is in it. "The
// library returned" is not evidence a document exists; a parsed heading is.
//
// Markdown as the single input is deliberate: every model writes it reliably,
// whereas a per-format JSON schema (runs, cells, slide shapes) is exactly the
// kind of nested argument models get subtly wrong.
//
//   # Title            → document title / first slide / sheet name
//   ## Heading         → section / new slide / new sheet
//   - item             → bullet
//   | a | b |          → table (Excel rows, Word/PDF/PowerPoint table)
//   plain line         → paragraph
// ─────────────────────────────────────────────────────────────────────────────

import fs from 'fs';
import path from 'path';
import { writeCheck, readCheck, workspaceDir } from './files.js';

export const FORMATS = ['docx', 'xlsx', 'pptx', 'pdf', 'csv', 'md', 'txt'];

// ── Markdown → blocks ───────────────────────────────────────────────────────
const stripInline = (s) => String(s)
  .replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1')
  .replace(/(?<![*\w])\*(?!\s)(.+?)(?<!\s)\*(?![*\w])/g, '$1')
  .replace(/`([^`]+)`/g, '$1')
  .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '$1 ($2)')
  .trim();

export function parseMarkdown(md) {
  const blocks = [];
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  let para = [];
  let bullets = null;
  let table = null;
  const flush = () => {
    if (para.length) { blocks.push({ type: 'p', text: stripInline(para.join(' ')) }); para = []; }
    if (bullets) { blocks.push({ type: 'bullets', items: bullets }); bullets = null; }
    if (table) { if (table.length) blocks.push({ type: 'table', rows: table }); table = null; }
  };
  for (const raw of lines) {
    const line = raw.trimEnd();
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) { flush(); blocks.push({ type: 'h', level: h[1].length, text: stripInline(h[2]) }); continue; }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      if (para.length || bullets) flush();
      const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => stripInline(c));
      if (cells.every((c) => /^:?-{2,}:?$/.test(c) || c === '')) continue; // the |---|---| separator row
      (table ||= []).push(cells);
      continue;
    }
    const b = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.*)$/);
    if (b) { if (para.length || table) flush(); (bullets ||= []).push(stripInline(b[1])); continue; }
    if (!line.trim()) { flush(); continue; }
    if (bullets || table) flush();
    para.push(line.trim());
  }
  flush();
  return blocks;
}

const firstHeading = (blocks) => blocks.find((b) => b.type === 'h')?.text || null;
const safeName = (s) => String(s || 'Untitled').replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Untitled';
const asCell = (c) => (/^-?\d{1,3}(,\d{3})*(\.\d+)?$|^-?\d+(\.\d+)?$/.test(c) ? Number(c.replace(/,/g, '')) : c);

// ── Writers ─────────────────────────────────────────────────────────────────
async function writeDocx(abs, blocks) {
  const D = await import('docx');
  const kids = [];
  for (const b of blocks) {
    if (b.type === 'h') {
      const level = [D.HeadingLevel.TITLE, D.HeadingLevel.HEADING_1, D.HeadingLevel.HEADING_2, D.HeadingLevel.HEADING_3][Math.min(b.level, 4) - 1];
      kids.push(new D.Paragraph({ text: b.text, heading: level, spacing: { before: 240, after: 120 } }));
    } else if (b.type === 'p') {
      kids.push(new D.Paragraph({ children: [new D.TextRun(b.text)], spacing: { after: 140 } }));
    } else if (b.type === 'bullets') {
      for (const it of b.items) kids.push(new D.Paragraph({ text: it, bullet: { level: 0 } }));
    } else if (b.type === 'table') {
      const cols = Math.max(...b.rows.map((r) => r.length));
      kids.push(new D.Table({
        width: { size: 100, type: D.WidthType.PERCENTAGE },
        rows: b.rows.map((r, ri) => new D.TableRow({
          children: Array.from({ length: cols }, (_, ci) => new D.TableCell({
            children: [new D.Paragraph({ children: [new D.TextRun({ text: String(r[ci] ?? ''), bold: ri === 0 })] })],
          })),
        })),
      }));
      kids.push(new D.Paragraph({ text: '' }));
    }
  }
  const doc = new D.Document({ sections: [{ children: kids.length ? kids : [new D.Paragraph('')] }] });
  fs.writeFileSync(abs, await D.Packer.toBuffer(doc));
}

async function writeXlsx(abs, blocks) {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Sammy';
  let ws = null;
  const used = new Set();
  const sheet = (name) => {
    let n = safeName(name).replace(/[[\]]/g, '').slice(0, 31) || 'Sheet';
    let i = 2; const base = n;
    while (used.has(n.toLowerCase())) n = `${base.slice(0, 27)} ${i++}`;
    used.add(n.toLowerCase());
    ws = wb.addWorksheet(n);
    return ws;
  };
  for (const b of blocks) {
    if (b.type === 'h') { if (!ws || ws.rowCount > 0) sheet(b.text); else ws.name = safeName(b.text).slice(0, 31); continue; }
    if (!ws) sheet(firstHeading(blocks) || 'Sheet1');
    if (b.type === 'table') {
      const start = ws.rowCount ? ws.rowCount + 2 : 1;
      b.rows.forEach((r, ri) => {
        const row = ws.getRow(start + ri);
        r.forEach((c, ci) => { row.getCell(ci + 1).value = ri === 0 ? c : asCell(c); });
        if (ri === 0) row.font = { bold: true };
        row.commit();
      });
    } else if (b.type === 'bullets') {
      for (const it of b.items) ws.addRow([it]);
    } else if (b.type === 'p') {
      ws.addRow([b.text]);
    }
  }
  if (!ws) sheet('Sheet1');
  wb.eachSheet((s) => s.columns.forEach((col) => {
    let w = 10;
    col.eachCell({ includeEmpty: false }, (cell) => { w = Math.max(w, Math.min(60, String(cell.value ?? '').length + 2)); });
    col.width = w;
  }));
  await wb.xlsx.writeFile(abs);
}

async function writePptx(abs, blocks) {
  // pptxgenjs's ESM entry is not loadable from a CommonJS-typed package on
  // Node 20 ("Cannot use import statement outside a module"); its CJS build is.
  const { createRequire } = await import('module');
  const Pptx = createRequire(import.meta.url)('pptxgenjs');
  const pres = new Pptx();
  pres.layout = 'LAYOUT_16x9';
  const INK = '1F2937'; const MUTED = '4B5563'; const ACCENT = '1958C9';
  let slide = null; let y = 1.3;
  const next = (title, isTitle = false) => {
    slide = pres.addSlide();
    slide.background = { color: 'FFFFFF' };
    if (isTitle) slide.addText(title, { x: 0.6, y: 2.0, w: 8.8, h: 1.4, fontSize: 36, bold: true, color: INK, fontFace: 'Calibri', isTextBox: true, margin: 0 });
    else slide.addText(title, { x: 0.5, y: 0.35, w: 9, h: 0.8, fontSize: 26, bold: true, color: ACCENT, fontFace: 'Calibri', isTextBox: true, margin: 0 });
    y = isTitle ? 3.5 : 1.3;
  };
  let seenTitle = false;
  for (const b of blocks) {
    if (b.type === 'h') { next(b.text, b.level === 1 && !seenTitle); seenTitle = true; continue; }
    if (!slide) { next(firstHeading(blocks) || 'Presentation', true); seenTitle = true; }
    const room = 5.3 - y;
    if (room < 0.6) { next('(continued)'); }
    if (b.type === 'bullets') {
      const items = b.items.slice(0, 9);
      const h = Math.min(5.3 - y, 0.42 * items.length + 0.2);
      slide.addText(items.map((t, i) => ({ text: t, options: { bullet: true, breakLine: i < items.length - 1 } })),
        { x: 0.6, y, w: 8.8, h, fontSize: 16, color: INK, fontFace: 'Calibri', paraSpaceAfter: 6, valign: 'top', isTextBox: true, margin: 0 });
      y += h + 0.15;
    } else if (b.type === 'p') {
      const h = Math.min(5.3 - y, Math.max(0.45, Math.ceil(b.text.length / 95) * 0.32));
      slide.addText(b.text, { x: 0.6, y, w: 8.8, h, fontSize: 15, color: MUTED, fontFace: 'Calibri', valign: 'top', isTextBox: true, margin: 0 });
      y += h + 0.12;
    } else if (b.type === 'table') {
      const rows = b.rows.slice(0, 10).map((r, ri) => r.map((c) => ({
        text: String(c ?? ''), options: { bold: ri === 0, color: ri === 0 ? 'FFFFFF' : INK, fill: { color: ri === 0 ? ACCENT : 'F3F4F6' }, fontSize: 12, fontFace: 'Calibri' },
      })));
      slide.addTable(rows, { x: 0.6, y, w: 8.8, border: { type: 'solid', color: 'D1D5DB', pt: 0.75 } });
      y += 0.36 * rows.length + 0.2;
    }
  }
  if (!slide) next('Presentation', true);
  await pres.writeFile({ fileName: abs });
}

async function writePdf(abs, blocks) {
  const PDFDocument = (await import('pdfkit')).default;
  await new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 56, info: { Title: firstHeading(blocks) || 'Document', Creator: 'Sammy' } });
    const out = fs.createWriteStream(abs);
    out.on('finish', resolve); out.on('error', reject); doc.on('error', reject);
    doc.pipe(out);
    const W = doc.page.width - 112;
    for (const b of blocks) {
      if (b.type === 'h') {
        const size = [22, 17, 14, 12][Math.min(b.level, 4) - 1];
        doc.moveDown(b.level === 1 ? 0.2 : 0.6).font('Helvetica-Bold').fontSize(size).fillColor('#111827').text(b.text, { width: W }).moveDown(0.3);
      } else if (b.type === 'p') {
        doc.font('Helvetica').fontSize(11).fillColor('#1F2937').text(b.text, { width: W, lineGap: 2 }).moveDown(0.5);
      } else if (b.type === 'bullets') {
        doc.font('Helvetica').fontSize(11).fillColor('#1F2937').list(b.items, { width: W - 12, bulletRadius: 2, textIndent: 12, lineGap: 2 }).moveDown(0.5);
      } else if (b.type === 'table') {
        const cols = Math.max(...b.rows.map((r) => r.length));
        const cw = W / cols;
        b.rows.forEach((r, ri) => {
          doc.font(ri === 0 ? 'Helvetica-Bold' : 'Helvetica').fontSize(9.5);
          const h = Math.max(...Array.from({ length: cols }, (_, ci) => doc.heightOfString(String(r[ci] ?? ''), { width: cw - 8 }))) + 8;
          if (doc.y + h > doc.page.height - 56) doc.addPage();
          const top = doc.y;
          for (let ci = 0; ci < cols; ci++) {
            const x = 56 + ci * cw;
            doc.rect(x, top, cw, h).fillAndStroke(ri === 0 ? '#E5EDFB' : '#FFFFFF', '#CBD5E1');
            doc.fillColor('#111827').text(String(r[ci] ?? ''), x + 4, top + 4, { width: cw - 8 });
          }
          doc.x = 56; doc.y = top + h;
        });
        doc.moveDown(0.8);
      }
    }
    doc.end();
  });
}

function toCsv(blocks) {
  const rows = [];
  for (const b of blocks) {
    if (b.type === 'table') rows.push(...b.rows);
    else if (b.type === 'bullets') rows.push(...b.items.map((i) => [i]));
  }
  const esc = (c) => (/[",\n]/.test(String(c)) ? `"${String(c).replace(/"/g, '""')}"` : String(c));
  return rows.map((r) => r.map(esc).join(',')).join('\r\n') + (rows.length ? '\r\n' : '');
}

// ── Reading documents back (also the read_document tool) ────────────────────
const xmlText = (xml) => String(xml).replace(/<\/(w:p|a:p|w:tr)>/g, '\n').replace(/<[^>]+>/g, '')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");

export async function readDocument(p, maxChars = 12000) {
  const r = readCheck(p);
  if (!r.ok) return r;
  if (!fs.existsSync(r.abs)) return { ok: false, error: 'no_such_file: ' + r.abs };
  const ext = path.extname(r.abs).toLowerCase().slice(1);
  const size = fs.statSync(r.abs).size;
  if (size > 40_000_000) return { ok: false, error: 'file_too_large: ' + Math.round(size / 1e6) + 'MB' };
  const max = Math.min(40000, Math.max(500, Number(maxChars) || 12000));
  const cut = (t) => { const s = String(t || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(); return { text: s.slice(0, max), truncated: s.length > max, chars: s.length }; };
  try {
    if (ext === 'pdf') {
      // pdf-parse v2 API — the same call core/fileText.js already uses.
      const { PDFParse } = await import('pdf-parse');
      const parser = new PDFParse({ data: fs.readFileSync(r.abs) });
      try {
        const d = await parser.getText();
        const pages = d?.total ?? d?.pages?.length ?? null;
        return { ok: true, path: r.abs, format: 'pdf', pages, ...cut(d?.text || '') };
      } finally { try { await parser.destroy?.(); } catch { /* already released */ } }
    }
    if (ext === 'docx') {
      const JSZip = (await import('jszip')).default;
      const zip = await JSZip.loadAsync(fs.readFileSync(r.abs));
      const xml = await zip.file('word/document.xml')?.async('string');
      if (!xml) return { ok: false, error: 'not a valid Word document (no document body)' };
      return { ok: true, path: r.abs, format: 'docx', ...cut(xmlText(xml)) };
    }
    if (ext === 'pptx') {
      const JSZip = (await import('jszip')).default;
      const zip = await JSZip.loadAsync(fs.readFileSync(r.abs));
      const names = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
        .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
      const parts = [];
      for (const [i, n] of names.entries()) parts.push(`--- Slide ${i + 1} ---\n` + xmlText(await zip.file(n).async('string')).trim());
      return { ok: true, path: r.abs, format: 'pptx', slides: names.length, ...cut(parts.join('\n\n')) };
    }
    if (ext === 'xlsx') {
      const ExcelJS = (await import('exceljs')).default;
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.readFile(r.abs);
      const parts = []; const sheets = [];
      wb.eachSheet((ws) => {
        sheets.push({ name: ws.name, rows: ws.actualRowCount, columns: ws.actualColumnCount });
        const lines = [];
        ws.eachRow({ includeEmpty: false }, (row) => {
          if (lines.length >= 200) return;
          lines.push(row.values.slice(1).map((v) => (v && typeof v === 'object' ? (v.result ?? v.text ?? v.richText?.map((t) => t.text).join('') ?? '') : (v ?? ''))).join(' | '));
        });
        parts.push(`--- Sheet: ${ws.name} ---\n` + lines.join('\n'));
      });
      return { ok: true, path: r.abs, format: 'xlsx', sheets, ...cut(parts.join('\n\n')) };
    }
    if (['csv', 'md', 'txt', 'json', 'log', 'tsv'].includes(ext)) {
      return { ok: true, path: r.abs, format: ext, ...cut(fs.readFileSync(r.abs, 'utf-8')) };
    }
    return { ok: false, error: `I can't read .${ext || '?'} files yet — supported: pdf, docx, xlsx, pptx, csv, md, txt, json` };
  } catch (e) {
    return { ok: false, error: `could not read that ${ext} file: ${String(e?.message || e).slice(0, 160)}` };
  }
}

// ── Create ──────────────────────────────────────────────────────────────────
/** Where a new document will go — resolved BEFORE the policy gate asks about it. */
export function resolveTarget({ format, filename, folder }) {
  const fmt = String(format || '').toLowerCase().replace(/^\./, '');
  let name = String(filename || '').trim();
  let dir = String(folder || '').trim();
  // A filename that is really a full path names its own folder.
  if (name && (path.isAbsolute(name) || /[\\/]/.test(name))) { dir = dir || path.dirname(name); name = path.basename(name); }
  name = safeName(name.replace(new RegExp(`\\.${fmt}$`, 'i'), '')) + '.' + fmt;
  return path.resolve(dir ? (path.isAbsolute(dir) ? dir : path.join(workspaceDir(), dir)) : workspaceDir(), name);
}

export async function createDocument({ format, filename, folder, content }) {
  const fmt = String(format || '').toLowerCase().replace(/^\./, '');
  if (!FORMATS.includes(fmt)) return { ok: false, error: `unsupported format "${format}" — use one of ${FORMATS.join(', ')}` };
  const body = String(content || '');
  if (!body.trim()) return { ok: false, error: 'no content was given to put in the document' };
  const blocks = parseMarkdown(body);
  const target = resolveTarget({ format: fmt, filename: filename || firstHeading(blocks), folder });
  const w = writeCheck(target);
  if (!w.ok) return w;
  fs.mkdirSync(path.dirname(w.abs), { recursive: true });

  if ((fmt === 'xlsx' || fmt === 'csv') && !blocks.some((b) => b.type === 'table' || b.type === 'bullets')) {
    return { ok: false, error: `a ${fmt} file needs rows — give the data as a Markdown table (| col | col |)` };
  }
  if (fmt === 'docx') await writeDocx(w.abs, blocks);
  else if (fmt === 'xlsx') await writeXlsx(w.abs, blocks);
  else if (fmt === 'pptx') await writePptx(w.abs, blocks);
  else if (fmt === 'pdf') await writePdf(w.abs, blocks);
  else if (fmt === 'csv') fs.writeFileSync(w.abs, '﻿' + toCsv(blocks), 'utf-8');
  else fs.writeFileSync(w.abs, body, 'utf-8');

  if (!fs.existsSync(w.abs)) return { ok: false, error: 'the file was not written' };
  return {
    ok: true, path: w.abs, format: fmt, bytes: fs.statSync(w.abs).size, replacedExisting: w.exists,
    // A distinctive phrase the verifier looks for when it reopens the file.
    // CSV holds only the rows, so its probe must come from a row, not a heading.
    probe: ((fmt === 'csv' ? null : blocks.find((b) => b.type === 'h')?.text || blocks.find((b) => b.type === 'p')?.text)
      || blocks.find((b) => b.type === 'table')?.rows?.[0]?.[0] || blocks.find((b) => b.type === 'bullets')?.items?.[0] || '').slice(0, 40),
  };
}

/** Reopen what was written and say what is actually inside it. */
export async function verifyDocument(result) {
  if (!result?.ok || !result.path) return { verified: false, evidence: result?.error || 'nothing was created' };
  if (!fs.existsSync(result.path)) return { verified: false, evidence: 'the file is not on disk' };
  const d = await readDocument(result.path, 40000);
  if (!d.ok) return { verified: false, evidence: `the file exists but could not be reopened: ${d.error}` };
  const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ');
  const found = !result.probe || norm(d.text).includes(norm(result.probe));
  const shape = d.format === 'pdf' ? `${d.pages} page(s)` : d.format === 'pptx' ? `${d.slides} slide(s)`
    : d.format === 'xlsx' ? d.sheets.map((s) => `${s.name}: ${s.rows} row(s)`).join(', ') : `${d.chars} characters`;
  return {
    verified: found && d.chars > 0,
    evidence: found
      ? `reopened ${path.basename(result.path)} — ${shape}, content present (${result.bytes} bytes) at ${result.path}`
      : `reopened ${path.basename(result.path)} (${shape}) but did not find "${result.probe}" inside`,
  };
}
