// ─────────────────────────────────────────────────────────────────────────────
// core/fileQuery.js — files have attributes, not just names.
//
// ── THE DEFECT THIS EXISTS TO REMOVE ────────────────────────────────────────
// Measured live, before this existed:
//
//   "find the largest files"            -> search_files(query="largest files")
//   "find duplicates in downloads"      -> search_files(query="duplicates in downloads")
//   "find all my pdfs"                  -> search_files(query="all my pdfs")
//   "show me files from last week"      -> read_file_text("files from last week")
//   "what are the biggest files"        -> disk()   — free space, not files
//   "organize these files by type"      -> nothing matched at all
//
// Six of eight wrong, and every one of them the same mistake: the request was
// about an ATTRIBUTE — size, age, type, duplication — and the only file
// capability that existed matched NAMES. So "largest" was looked for inside
// filenames, which is a sentence that cannot be true of anything.
//
// The one case that already worked, "the pdf I downloaded yesterday", proves the
// machinery was never the problem. It had a hand-built action of its own. The
// missing thing was the CATEGORY: a query over what files actually are.
//
// ── WHAT IS AND IS NOT A VOCABULARY HERE ────────────────────────────────────
// "Largest", "yesterday", "pdf" and "duplicate" describe files. They are not
// product names, and no list of applications appears in this file. Extensions
// come from the request itself, so a format nobody anticipated is queryable on
// the day it appears.
//
// ── WHY THE SCAN IS BOUNDED, AND SAYS SO ────────────────────────────────────
// "The largest files" over a whole disk is a minutes-long walk of hundreds of
// thousands of entries. This scans the places a person's own files actually
// live, to a bounded depth, with a file ceiling and a deadline — and REPORTS
// when it stopped early. A truncated answer presented as a complete one is the
// kind of quiet wrongness that is worse than a slow answer: "your largest file
// is X" is false if the scan gave up before reaching the big ones.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const MAX_FILES = Number(process.env.FILEQ_MAX_FILES || 20000);
const MAX_DEPTH = Number(process.env.FILEQ_MAX_DEPTH || 6);
const DEADLINE_MS = Number(process.env.FILEQ_DEADLINE_MS || 6000);
const HASH_BYTES = 64 * 1024;          // enough to separate same-size files

/** Where a person's own files live. Never the whole disk, never system trees. */
export function defaultScopes() {
  const home = os.homedir();
  return ['Downloads', 'Documents', 'Desktop', 'Pictures', 'Videos', 'Music']
    .map((d) => path.join(home, d))
    .filter((p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } });
}

// Folder words a person uses, mapped to the folder itself. Locations, not apps.
const NAMED_SCOPE = /\b(downloads?|documents?|desktop|pictures?|photos?|videos?|music)\b/i;
const SCOPE_DIR = {
  download: 'Downloads', downloads: 'Downloads',
  document: 'Documents', documents: 'Documents',
  desktop: 'Desktop',
  picture: 'Pictures', pictures: 'Pictures', photo: 'Pictures', photos: 'Pictures',
  video: 'Videos', videos: 'Videos', music: 'Music',
};

// Attribute vocabulary. Every word here describes a FILE.
const BIGGEST = /\b(largest|biggest|heaviest|hugest|most space|taking up (?:the )?most|space hogs?)\b/i;
const SMALLEST = /\b(smallest|tiniest|littlest)\b/i;
// "last" is a SORT word in "the last file I saved" and a TIME word in "last
// week". Without the lookahead, "show me files from last week" was read as
// "newest first", and "files from last month" lost its time window entirely —
// the sort word swallowed the "last" and no month rule existed to catch the
// rest. Silently answering a different question than the one asked.
const NEWEST = /\b(?:newest|latest|most recent|recent|last(?!\s+(?:week|month|year|\d)))\b/i;
const OLDEST = /\b(oldest|earliest)\b/i;
const DUPLICATES = /\b(duplicate|duplicates|dupes?|copies|identical|same file)\b/i;
const BY_TYPE = /\b(?:by|group(?:ed)? by|sort(?:ed)? by|organi[sz]e[d]?\s+by)\s+(?:file\s+)?(type|kind|extension|format)\b/i;
const EXT_IN_TEXT = /\b(?:\.)?(pdfs?|docx?s?|xlsx?s?|pptx?s?|txts?|mds?|csvs?|pngs?|jpe?gs?|gifs?|webps?|avifs?|heics?|svgs?|mp3s?|wavs?|flacs?|mp4s?|mkvs?|movs?|avis?|zips?|rars?|7zs?|epubs?|psds?|exes?)\b/i;

const DAY_MS = 86_400_000;
const TIME_WINDOW = [
  [/\btoday\b/i, () => ({ from: startOfDay(0), label: 'today' })],
  [/\byesterday\b/i, () => ({ from: startOfDay(1), to: startOfDay(0), label: 'yesterday' })],
  [/\bthis week\b/i, () => ({ from: Date.now() - 7 * DAY_MS, label: 'this week' })],
  [/\blast week\b/i, () => ({ from: Date.now() - 14 * DAY_MS, to: Date.now() - 7 * DAY_MS, label: 'last week' })],
  [/\bthis month\b/i, () => ({ from: Date.now() - 30 * DAY_MS, label: 'this month' })],
  // Absent until a test asked for "files from last month" and got no time
  // window at all — the sort word had taken the "last" and nothing caught the
  // rest, so the answer covered every file ever instead of one month.
  [/\blast month\b/i, () => ({ from: Date.now() - 60 * DAY_MS, to: Date.now() - 30 * DAY_MS, label: 'last month' })],
  [/\bthis year\b/i, () => ({ from: Date.now() - 365 * DAY_MS, label: 'this year' })],
  [/\blast (\d{1,2}) days?\b/i, (m) => ({ from: Date.now() - Number(m[1]) * DAY_MS, label: `the last ${m[1]} days` })],
];

function startOfDay(daysAgo) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime() - daysAgo * DAY_MS;
}

/**
 * Turn a request into a structured query over file attributes.
 *
 * @returns {null|{sort, order, ext, time, scopes, duplicates, groupByType, limit, evidence}}
 */
export function parseFileQuery(text) {
  const t = String(text || '');
  if (!t) return null;

  // A filename, not merely "some word chars, a dot, an extension". Requiring a
  // word character immediately before the dot is exactly what Windows itself
  // does NOT produce: "notes (1).pdf" and "resume (final).docx" — the standard
  // duplicate-naming pattern this OS creates constantly — have a closing paren
  // before the dot, and that first version silently misrouted both into a TYPE
  // query instead of opening the named file. Found by adversarial testing on
  // this session's own new surface: a hostile path with a PowerShell payload
  // spliced in front of a bare ".txt" hit the same gap from the other side. The
  // class below allows the punctuation a real filename actually contains
  // (spaces, parens, apostrophes, hyphens, underscores); a semicolon or other
  // shell metacharacter breaks the run, so neither case matches by accident.
  const FILENAME_TOKEN = /[\w][\w\s()'_-]{0,80}\.[a-z0-9]{1,5}\b/i;

  // It must be about files at all. Without this the parser would claim
  // "find the largest room" and every other sentence containing "largest".
  const namesAFileEarly = FILENAME_TOKEN.test(t);
  const aboutFiles = /\bfiles?\b|\bfolders?\b|\bdocuments?\b/i.test(t)
    || (!namesAFileEarly && EXT_IN_TEXT.test(t))
    || DUPLICATES.test(t) || /\bspace\b/i.test(t);
  if (!aboutFiles) return null;

  const q = { sort: null, order: 'desc', ext: null, time: null, scopes: null,
    duplicates: false, groupByType: false, limit: 10, evidence: [] };

  if (DUPLICATES.test(t)) { q.duplicates = true; q.evidence.push('duplicates'); }
  if (BY_TYPE.test(t)) { q.groupByType = true; q.evidence.push('grouped by type'); }

  if (BIGGEST.test(t)) { q.sort = 'size'; q.order = 'desc'; q.evidence.push('largest first'); }
  else if (SMALLEST.test(t)) { q.sort = 'size'; q.order = 'asc'; q.evidence.push('smallest first'); }
  else if (NEWEST.test(t)) { q.sort = 'mtime'; q.order = 'desc'; q.evidence.push('newest first'); }
  else if (OLDEST.test(t)) { q.sort = 'mtime'; q.order = 'asc'; q.evidence.push('oldest first'); }

  // A CONCRETE FILENAME IS NOT A TYPE. "open notes.txt" names one file and
  // belongs to whatever opens files; "find all my txt files" is a query over a
  // type. Both contain "txt", and the difference is whether a name precedes the
  // dot. Without this, "open notes.txt" was claimed as an attribute query and
  // would have listed every .txt file in the user's folders instead of opening
  // the one they asked for.
  const namesAFile = FILENAME_TOKEN.test(t);

  const ext = namesAFile ? null : t.match(EXT_IN_TEXT);
  if (ext) {
    // Singular, dotted, from the request itself — no table of known formats.
    const raw = ext[1].toLowerCase().replace(/s$/, '');
    q.ext = `.${raw}`;
    q.evidence.push(q.ext);
  }

  for (const [re, build] of TIME_WINDOW) {
    const m = t.match(re);
    if (m) { q.time = build(m); q.evidence.push(q.time.label); break; }
  }

  const scope = t.match(NAMED_SCOPE);
  if (scope) {
    const dir = SCOPE_DIR[scope[1].toLowerCase()];
    if (dir) {
      const full = path.join(os.homedir(), dir);
      try { if (fs.statSync(full).isDirectory()) { q.scopes = [full]; q.evidence.push(`in ${dir}`); } }
      catch { /* the folder is not there; fall back to the default scopes */ }
    }
  }

  const n = t.match(/\b(?:top|first)\s+(\d{1,3})\b/i) || t.match(/\b(\d{1,3})\s+(?:largest|biggest|newest|oldest|files)\b/i);
  if (n) q.limit = Math.min(100, Math.max(1, Number(n[1])));

  // A query with no attribute at all is a NAME search, which already exists.
  if (!q.sort && !q.ext && !q.time && !q.duplicates && !q.groupByType) return null;
  if (!q.scopes) q.scopes = defaultScopes();
  return q;
}

/**
 * Walk the scopes and answer the query from real stat data.
 *
 * Reports `truncated` whenever the walk hit its ceiling or its deadline, so a
 * partial answer can never be presented as a complete one.
 */
export async function runFileQuery(q) {
  if (!q) return { ok: false, reason: 'not_a_file_query' };
  const started = Date.now();
  const files = [];
  let scanned = 0;
  let truncated = false;

  const walk = (dir, depth) => {
    if (truncated || depth > MAX_DEPTH) return;
    if (Date.now() - started > DEADLINE_MS || scanned >= MAX_FILES) { truncated = true; return; }
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (truncated) return;
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { walk(full, depth + 1); continue; }
      if (!e.isFile()) continue;
      scanned += 1;
      if (scanned >= MAX_FILES) { truncated = true; return; }
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      files.push({ path: full, name: e.name, ext: path.extname(e.name).toLowerCase(), size: st.size, mtime: st.mtimeMs });
    }
  };

  for (const scope of q.scopes) walk(scope, 0);

  let out = files;
  if (q.ext) out = out.filter((f) => f.ext === q.ext);
  if (q.time) {
    out = out.filter((f) => f.mtime >= q.time.from && (!q.time.to || f.mtime < q.time.to));
  }

  // ── Duplicates: cheap first, exact second ───────────────────────────────
  // Same size is necessary but not sufficient, so size groups the candidates
  // and a hash of the first 64KB separates them. Hashing every file would be
  // minutes of I/O to answer a question about a handful of them.
  if (q.duplicates) {
    const bySize = new Map();
    for (const f of out) {
      if (f.size === 0) continue;                 // every empty file matches every other
      if (!bySize.has(f.size)) bySize.set(f.size, []);
      bySize.get(f.size).push(f);
    }
    const groups = [];
    for (const [, group] of bySize) {
      if (group.length < 2) continue;
      const byHash = new Map();
      for (const f of group) {
        let h = null;
        try {
          const fd = fs.openSync(f.path, 'r');
          const buf = Buffer.alloc(Math.min(HASH_BYTES, f.size));
          fs.readSync(fd, buf, 0, buf.length, 0);
          fs.closeSync(fd);
          h = crypto.createHash('sha1').update(buf).digest('hex');
        } catch { continue; }
        if (!byHash.has(h)) byHash.set(h, []);
        byHash.get(h).push(f);
      }
      for (const [, same] of byHash) if (same.length > 1) groups.push(same);
    }
    groups.sort((a, b) => (b[0].size * b.length) - (a[0].size * a.length));
    const reclaimable = groups.reduce((n, g) => n + g[0].size * (g.length - 1), 0);
    return {
      ok: true, kind: 'duplicates', groups: groups.slice(0, q.limit),
      groupCount: groups.length, reclaimable, scanned, truncated,
      scopes: q.scopes, evidence: q.evidence,
    };
  }

  // ── Grouped by type ─────────────────────────────────────────────────────
  if (q.groupByType) {
    const byExt = new Map();
    for (const f of out) {
      const k = f.ext || '(no extension)';
      if (!byExt.has(k)) byExt.set(k, { ext: k, count: 0, bytes: 0, examples: [] });
      const g = byExt.get(k);
      g.count += 1; g.bytes += f.size;
      if (g.examples.length < 3) g.examples.push(f.name);
    }
    const groups = [...byExt.values()].sort((a, b) => b.bytes - a.bytes);
    return { ok: true, kind: 'by_type', groups, total: out.length, scanned, truncated, scopes: q.scopes, evidence: q.evidence };
  }

  // ── Sorted list ─────────────────────────────────────────────────────────
  if (q.sort) {
    out = [...out].sort((a, b) => (q.order === 'desc' ? b[q.sort] - a[q.sort] : a[q.sort] - b[q.sort]));
  }
  return {
    ok: true, kind: 'list', files: out.slice(0, q.limit), total: out.length,
    scanned, truncated, scopes: q.scopes, evidence: q.evidence,
  };
}

/** Human-readable size, for a reply somebody has to read. */
export function humanSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/**
 * The answer as a sentence, with the scan's limits stated rather than implied.
 */
export function describeFileQuery(r) {
  if (!r?.ok) return null;
  const caveat = r.truncated
    ? ` (stopped after ${r.scanned} files, so there may be more I haven't seen)`
    : '';

  if (r.kind === 'duplicates') {
    if (!r.groupCount) return `No duplicates among the ${r.scanned} files I checked${caveat}.`;
    const lines = r.groups.map((g) => `  ${g.length}× ${humanSize(g[0].size)} — ${g.map((f) => f.name).slice(0, 3).join(', ')}`);
    return `Found ${r.groupCount} set(s) of identical files, about ${humanSize(r.reclaimable)} recoverable${caveat}:\n${lines.join('\n')}\n`
      + `I haven't deleted anything — tell me which set to remove.`;
  }
  if (r.kind === 'by_type') {
    const lines = r.groups.slice(0, 10).map((g) => `  ${g.ext} — ${g.count} file(s), ${humanSize(g.bytes)}`);
    return `${r.total} file(s) by type${caveat}:\n${lines.join('\n')}`;
  }
  if (!r.files.length) return `Nothing matched among the ${r.scanned} files I checked${caveat}.`;
  const lines = r.files.map((f, i) => `  ${i + 1}. ${f.name} — ${humanSize(f.size)}`);
  // "721 match(es)" above a list of five reads as though five is all there
  // was. Say which is which, or the count and the list contradict each other.
  const shown = r.files.length < r.total
    ? `Showing ${r.files.length} of ${r.total}`
    : `${r.total} match(es)`;
  return `${shown}${caveat}:\n${lines.join('\n')}`;
}
