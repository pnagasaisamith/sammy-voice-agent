// ─────────────────────────────────────────────────────────────────────────────
// brain/activity.js — PHASE 24, THE ACTIVITY BRAIN: "how much time did I spend on X" and "what was I doing".
//
// What is recorded (only when the user switched the `activity` source ON): every ~15 s, the foreground app name, its window title and (for
// browsers) a domain. Time away from the keyboard (no input for 2 min) is not counted. NEVER recorded: keystrokes, screenshots, clipboard,
// cookies, passwords, page contents. Private / incognito windows and password managers are recorded as the app only — the title is dropped.
// `GetLastInputInfo` is used only for "seconds since ANY input" (one number) — it cannot see what was typed.
//
// Samples are appended to activity.jsonl; roll-ups (segments, per-day totals) are computed from them, so a crash loses at most a sample.
// Browsing history (browsing.jsonl) is the second half: Chrome/Edge `History` is COPIED to a temp file (it is locked while the browser
// runs) and only url + title + last visit are read — see sqliteRead.js. Both are optional and OFF by default.
// ─────────────────────────────────────────────────────────────────────────────

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { brainDir, queryTokens, parseSince, defaultEmbedder } from './fileIndex.js';
import { readSqliteTable } from './sqliteRead.js';
import { isOn, readLines, appendLines, writeLines, clip, DAY } from './personal.js';
import { redactSecrets } from '../agent/v3/skills.js';

export const SAMPLE_MS = 15_000;
export const IDLE_MS = 120_000;
const GAP_MS = SAMPLE_MS * 2.5;            // a gap longer than this means "not there": the sample before it only counts one interval
const KEEP_DAYS = 90;
const FILE = 'activity.jsonl';
const HFILE = 'browsing.jsonl';

// ── What a sample is ────────────────────────────────────────────────────────
const BROWSERS = /^(chrome|msedge|firefox|brave|opera|vivaldi|sammy ?browser|sammy|electron|arc)$/i;
const SENSITIVE_APPS = /keepass|bitwarden|1password|lastpass|dashlane|authenticator|veracrypt/i;
const PRIVATE_TITLE = /\b(incognito|inprivate|private browsing|private window)\b/i;
const SITE_HINTS = [
  [/instagram/i, 'instagram.com'], [/youtube music/i, 'music.youtube.com'], [/youtube/i, 'youtube.com'], [/whatsapp/i, 'web.whatsapp.com'], [/facebook/i, 'facebook.com'],
  [/\bx\b.*\/ x|twitter/i, 'x.com'], [/reddit/i, 'reddit.com'], [/netflix/i, 'netflix.com'], [/hotstar|jiohotstar/i, 'hotstar.com'], [/gmail|inbox \(/i, 'mail.google.com'],
  [/linkedin/i, 'linkedin.com'], [/github/i, 'github.com'], [/stack overflow/i, 'stackoverflow.com'], [/amazon/i, 'amazon.in'], [/flipkart/i, 'flipkart.com'],
  [/chatgpt/i, 'chatgpt.com'], [/claude/i, 'claude.ai'], [/spotify/i, 'open.spotify.com'], [/wikipedia/i, 'wikipedia.org'], [/google search|- google search/i, 'google.com'],
];
const HOST_IN_TITLE = /\b((?:[a-z0-9-]+\.)+(?:com|in|org|net|io|ai|dev|co|edu|gov|app|tv|me))\b/i;
export const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; } };

/** Clean a raw reading into a stored sample. Pure. `domain` may be supplied by a CDP resolver (exact); otherwise it is inferred from the title. */
export function sanitiseSample(raw, now = Date.now()) {
  const app = clip(String(raw?.app || '').replace(/\.exe$/i, ''), 60);
  if (!app) return null;
  const idleMs = Number(raw?.idleMs) || 0;
  if (idleMs >= IDLE_MS) return { idle: true, t: raw.t || now };
  let title = clip(raw?.title, 120), domain = raw?.domain ? String(raw.domain).toLowerCase().replace(/^www\./, '') : null;
  let private_ = false;
  if (SENSITIVE_APPS.test(app) || SENSITIVE_APPS.test(title) || PRIVATE_TITLE.test(title)) { title = ''; domain = null; private_ = true; }
  else if (/password|otp|one[- ]time|sign in|log ?in|bank|upi|card number/i.test(title)) { title = ''; }     // never keep titles of credential / payment screens
  title = redactSecrets(title);
  if (!domain && !private_ && BROWSERS.test(app)) {
    const hint = SITE_HINTS.find(([re]) => re.test(title)); domain = hint ? hint[1] : (title.match(HOST_IN_TITLE)?.[1]?.toLowerCase() || null);
  }
  return { t: raw.t || now, app, title, domain, ...(private_ ? { private: true } : {}) };
}

// ── Recording ───────────────────────────────────────────────────────────────
/** Append one sample (no-op when the source is off or the user was idle). Returns what was stored, or null. */
export function recordSample(raw, now = Date.now()) {
  if (!isOn('activity')) return null;
  const s = sanitiseSample(raw, now);
  if (!s || s.idle) return null;
  appendLines(FILE, [s]);
  return s;
}
export function pruneActivity(now = Date.now()) {
  const rows = readLines(FILE); const keep = rows.filter((r) => r.t >= now - KEEP_DAYS * DAY);
  if (keep.length !== rows.length) writeLines(FILE, keep);
  return rows.length - keep.length;
}

// The one long-lived PowerShell that prints the foreground window every interval. `Add-Type` is paid once, not every 15 s.
const PS_SCRIPT = (ms) => `
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices; using System.Text;
public static class SammyFg {
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
  [StructLayout(LayoutKind.Sequential)] struct LII { public uint cb; public uint t; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LII l);
  public static uint IdleMs() { LII l = new LII(); l.cb = 8; GetLastInputInfo(ref l); return (uint)Environment.TickCount - l.t; }
  public static string Title(out uint pid) { IntPtr h = GetForegroundWindow(); pid = 0; if (h == IntPtr.Zero) return null; GetWindowThreadProcessId(h, out pid); var sb = new StringBuilder(256); GetWindowText(h, sb, 256); return sb.ToString(); }
}
"@
while ($true) {
  try {
    $pid2 = [uint32]0; $t = [SammyFg]::Title([ref]$pid2)
    if ($pid2 -ne 0) { $p = Get-Process -Id $pid2 -ErrorAction SilentlyContinue; if ($p) { [Console]::Out.WriteLine((@{ app = $p.ProcessName; title = $t; idleMs = [SammyFg]::IdleMs() } | ConvertTo-Json -Compress)) } }
  } catch {}
  Start-Sleep -Milliseconds ${ms}
}`;

/** Exact domain for Sammy Browser's active tab via its debug port (:9222): matches the window title to a tab title. Never reads page contents. */
export async function cdpDomainFor(title, { port = 9222, fetchImpl = fetch } = {}) {
  try {
    const r = await fetchImpl(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(800) });
    const tabs = (await r.json()).filter((t) => t.type === 'page' && t.title);
    const hit = tabs.find((t) => title && title.includes(t.title));
    return hit ? hostOf(hit.url) : null;
  } catch { return null; }
}

let tracker = null;
/** Start the background tracker (idempotent). `sampler` is injectable for tests: it receives onSample(raw). Returns {stop}. */
export function startActivityTracker({ intervalMs = SAMPLE_MS, spawnImpl = spawn, resolveDomain = cdpDomainFor, onRecord } = {}) {
  if (tracker) return tracker;
  if (process.platform !== 'win32') return { ok: false, error: 'activity tracking is Windows-only' };
  const script = path.join(os.tmpdir(), 'sammy-fg-sampler.ps1');
  fs.writeFileSync(script, PS_SCRIPT(intervalMs), 'utf-8');
  // Full path: a bare "powershell.exe" fails on machines whose PATH lost System32\WindowsPowerShell (same trap desktopHelper.js documents).
  const PS_EXE = process.env.SystemRoot ? `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` : 'powershell.exe';
  const child = spawnImpl(PS_EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  let buf = '';
  child.stdout.on('data', async (d) => {
    buf += d.toString(); let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line || !isOn('activity')) continue;
      try {
        const raw = JSON.parse(line);
        if (/sammy|electron/i.test(raw.app) && !PRIVATE_TITLE.test(raw.title || '')) raw.domain = await resolveDomain(raw.title);
        const s = recordSample(raw); if (s && onRecord) onRecord(s);
      } catch { /* a bad line is skipped */ }
    }
  });
  child.on('error', () => { tracker = null; });                     // never crash the server because the sampler could not start
  child.on('exit', () => { tracker = null; });
  try { pruneActivity(); } catch { /* best effort */ }
  tracker = { ok: true, stop() { try { child.kill(); } catch { /* gone */ } tracker = null; } };
  return tracker;
}
export const activityTrackerRunning = () => !!tracker;
export function stopActivityTracker() { if (tracker?.stop) tracker.stop(); return { ok: true }; }
/** Call once at server start: begins sampling only if the user switched app usage ON. */
export function ensureActivityTracker(opts) { return isOn('activity') ? startActivityTracker(opts) : { ok: false, reason: 'activity is off' }; }

// ── Roll-ups (pure) ─────────────────────────────────────────────────────────
/** samples → segments {app, domain, title, start, end}. Consecutive samples with the same app+domain+title merge; idle gaps end a segment. */
export function buildSegments(samples, { now = Date.now(), gapMs = GAP_MS, intervalMs = SAMPLE_MS } = {}) {
  const s = samples.filter((x) => x && x.t && x.app).sort((a, b) => a.t - b.t);
  const segs = [];
  for (let i = 0; i < s.length; i++) {
    const cur = s[i], next = s[i + 1];
    const end = cur.t + (next && next.t - cur.t <= gapMs ? next.t - cur.t : Math.min(intervalMs, Math.max(0, now - cur.t) || intervalMs));
    const last = segs[segs.length - 1];
    if (last && last.app === cur.app && last.domain === (cur.domain || null) && last.title === (cur.title || '') && cur.t - last.end <= 1) last.end = end;
    else segs.push({ app: cur.app, domain: cur.domain || null, title: cur.title || '', start: cur.t, end });
  }
  return segs;
}
const midnight = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
const dayKey = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
/** Split segments at local midnight so each piece belongs to exactly one day. */
export function splitByDay(segs) {
  const out = [];
  for (const g of segs) {
    let start = g.start;
    while (midnight(start) + DAY < g.end) { const cut = midnight(start) + DAY; out.push({ ...g, start, end: cut }); start = cut; }
    out.push({ ...g, start, end: g.end });
  }
  return out;
}
function lateNightMs(seg) {                         // overlap with 22:00–24:00 and 00:00–05:00 of that day
  const m = midnight(seg.start); const ov = (a, b) => Math.max(0, Math.min(seg.end, m + b) - Math.max(seg.start, m + a));
  const H = 3600_000; return ov(0, 5 * H) + ov(22 * H, 24 * H);
}
/** { 'YYYY-MM-DD': { totalMs, byApp:{}, bySite:{}, lateNightMs } } */
export function dailyTotals(samples, opts) {
  const days = {};
  for (const g of splitByDay(buildSegments(samples, opts))) {
    const k = dayKey(g.start); const d = (days[k] ||= { totalMs: 0, byApp: {}, bySite: {}, lateNightMs: 0 }); const ms = g.end - g.start;
    d.totalMs += ms; d.byApp[g.app] = (d.byApp[g.app] || 0) + ms; if (g.domain) d.bySite[g.domain] = (d.bySite[g.domain] || 0) + ms; d.lateNightMs += lateNightMs(g);
  }
  return days;
}

// ── Questions ───────────────────────────────────────────────────────────────
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
/** "today" | "yesterday" | "this week" | "last week" | "this month" | "3d" | "12h" | "monday" → {from,to,label}. */
export function resolveRange(range, now = Date.now()) {
  const t = String(range || 'today').trim().toLowerCase();
  const m0 = midnight(now);
  if (t === 'today' || t === '') return { from: m0, to: now, label: 'today' };
  if (t === 'yesterday') return { from: m0 - DAY, to: m0, label: 'yesterday' };
  if (/^(this|past|last 7|7 days|week)/.test(t) && /week|7/.test(t) && !/^last week/.test(t)) return { from: m0 - 6 * DAY, to: now, label: 'the last 7 days' };
  if (/^last\s+week$/.test(t)) return { from: m0 - 13 * DAY, to: m0 - 6 * DAY, label: 'the 7 days before that' };
  if (/month/.test(t)) return { from: m0 - 29 * DAY, to: now, label: 'the last 30 days' };
  const wd = WEEKDAYS.findIndex((w) => t === w || t === 'on ' + w || t === 'last ' + w);
  if (wd >= 0) { let back = (new Date(now).getDay() - wd + 7) % 7; if (back === 0) back = 7; return { from: m0 - back * DAY, to: m0 - back * DAY + DAY, label: WEEKDAYS[wd] }; }
  const since = parseSince(t, now); if (since != null) return { from: since, to: now, label: `since ${t}` };
  return null;
}
const top = (obj, n = 6) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, ms]) => ({ name, ms, minutes: Math.round(ms / 60000) }));
export const fmtDur = (ms) => { const m = Math.round(ms / 60000); return m < 1 ? 'under a minute' : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60 ? (m % 60) + ' min' : ''}`.trim(); };

function matchApp(seg, q) { const x = q.toLowerCase(); return seg.app.toLowerCase().includes(x) || (seg.domain || '').includes(x) || seg.title.toLowerCase().includes(x); }
function window_(samples, from, to, app, now) {
  const segs = splitByDay(buildSegments(samples, { now })).map((g) => ({ ...g, start: Math.max(g.start, from), end: Math.min(g.end, to) })).filter((g) => g.end > g.start);
  const use = app ? segs.filter((g) => matchApp(g, app)) : segs;
  const byApp = {}, bySite = {}; let total = 0, late = 0;
  for (const g of use) { const ms = g.end - g.start; total += ms; byApp[g.app] = (byApp[g.app] || 0) + ms; if (g.domain) bySite[g.domain] = (bySite[g.domain] || 0) + ms; late += lateNightMs(g); }
  return { total, byApp, bySite, late, segs: use };
}

/**
 * Screen-time answer for a range, optionally for one app/site ("instagram", "chrome", "youtube.com"), with the previous equal period.
 * `samples` is injectable for tests.
 */
export function activitySummary({ range = 'today', app, now = Date.now(), samples } = {}) {
  if (samples === undefined && !isOn('activity')) return { ok: false, error: 'Activity tracking is off. Switch on "app usage" in Settings → What Sammy can know and I will start counting from then.' };
  const r = resolveRange(range, now);
  if (!r) return { ok: false, error: `I could not read the range "${range}". Try today, yesterday, this week, last week, 3d or a weekday.` };
  const all = samples ?? readLines(FILE);
  const len = r.to - r.from;
  // "today" is compared with the same stretch of yesterday (midnight → this time); any other range with the equal period just before it.
  const pFrom = r.label === 'today' ? r.from - DAY : r.from - len;
  const cur = window_(all, r.from, r.to, app, now), prev = window_(all, pFrom, pFrom + len, app, now);
  const firstT = all.length ? Math.min(...all.map((s) => s.t)) : null;
  const coverage = firstT == null ? 'no data recorded yet' : firstT > r.from ? `tracking only began ${new Date(firstT).toLocaleString()}` : null;
  const nonEmpty = cur.total > 0;
  return {
    ok: true, range: r.label, from: new Date(r.from).toISOString(), to: new Date(r.to).toISOString(), app: app || null,
    totalMs: cur.total, total: fmtDur(cur.total), topApps: top(cur.byApp), topSites: top(cur.bySite),
    lateNightMs: cur.late, lateNight: fmtDur(cur.late),
    previous: { totalMs: prev.total, total: fmtDur(prev.total), deltaMs: cur.total - prev.total, delta: Math.abs(cur.total - prev.total) < 60_000 ? 'about the same' : (cur.total >= prev.total ? '+' : '-') + fmtDur(Math.abs(cur.total - prev.total)), topApps: top(prev.byApp, 3) },
    ...(coverage ? { coverage } : {}), ...(nonEmpty ? {} : { note: app ? `Nothing recorded for "${app}" in ${r.label}.` : `Nothing recorded for ${r.label}.` }),
  };
}

/** What was I doing around `at`/in range: the segments, newest first, titles only (for "what was I working on yesterday evening"). */
export function recentSegments({ range = 'today', now = Date.now(), samples, limit = 12, minMs = 60_000 } = {}) {
  const r = resolveRange(range, now); if (!r) return [];
  return window_(samples ?? readLines(FILE), r.from, r.to, null, now).segs.filter((g) => g.end - g.start >= minMs).sort((a, b) => b.start - a.start).slice(0, limit)
    .map((g) => ({ app: g.app, domain: g.domain, title: g.title, start: new Date(g.start).toISOString(), minutes: Math.round((g.end - g.start) / 60000) }));
}

/** The "Your day" card: plain data a dashboard can draw. `limits` e.g. { 'instagram': 60 } minutes → nudges. */
export function yourDay({ now = Date.now(), samples, limits = {} } = {}) {
  const s = activitySummary({ range: 'today', now, samples });
  if (!s.ok) return s;
  const nudges = [];
  for (const [name, min] of Object.entries(limits)) { const a = activitySummary({ range: 'today', app: name, now, samples }); if (a.ok && a.totalMs >= min * 60000) nudges.push(`${name}: ${a.total} today (your limit is ${min} min) — want a reminder to stop?`); }
  return { ok: true, total: s.total, topApps: s.topApps.slice(0, 4), topSites: s.topSites.slice(0, 4), lateNight: s.lateNight, vsYesterday: s.previous.delta, nudges };
}

// ── Browsing history ────────────────────────────────────────────────────────
const SKIP_URL = /bank|paytm|phonepe|gpay|netbanking|password|accounts\.google|login\.|signin|sign-in|oauth|checkout|payment|\.local\b/i;
/** Strip query + fragment (they carry tokens and search text) and drop anything not http(s). */
export function cleanUrl(u) { try { const x = new URL(u); if (!/^https?:$/.test(x.protocol)) return null; return x.origin + x.pathname.replace(/\/$/, ''); } catch { return null; } }
const CHROME_EPOCH_US = 11644473600n * 1000000n;
export const chromeTimeToMs = (us) => Number((BigInt(Math.round(us)) - CHROME_EPOCH_US) / 1000n);

export function historyPaths() {
  const L = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return { chrome: path.join(L, 'Google', 'Chrome', 'User Data', 'Default', 'History'), edge: path.join(L, 'Microsoft', 'Edge', 'User Data', 'Default', 'History') };
}

/** Pure: Chrome-format `urls` rows → stored browsing entries. Drops sensitive hosts; keeps url (no query), title, host, visit time. */
export function rowsToBrowsing(rows, source) {
  const out = [];
  for (const r of rows) {
    const u = cleanUrl(r.url || ''); if (!u || SKIP_URL.test(u)) continue;
    const v = chromeTimeToMs(r.last_visit_time || 0); if (!(v > 0)) continue;
    out.push({ u, d: hostOf(u), t: redactSecrets(clip(r.title, 160)), v, src: source });
  }
  return out;
}
/** Copy the (locked) History file to temp, read url/title/last_visit_time only, merge into browsing.jsonl. */
export function importBrowserHistory({ browser = 'chrome', file, sinceDays = 60, now = Date.now() } = {}) {
  if (!isOn('history')) return { ok: false, error: 'Browsing history is off. Switch it on in Settings → What Sammy can know first.' };
  const src = file || historyPaths()[browser]; if (!src) return { ok: false, error: `unknown browser "${browser}" (chrome or edge)` };
  const tmp = path.join(os.tmpdir(), `sammy-history-${process.pid}-${Date.now()}.db`);
  try { fs.copyFileSync(src, tmp); }
  catch (e) { return { ok: false, error: e.code === 'ENOENT' ? `no ${browser} history file found` : `could not copy ${browser}'s history (${e.code || e.message}) — it may be locked; close ${browser} and retry` }; }
  try {
    const rows = readSqliteTable(fs.readFileSync(tmp), 'urls', ['url', 'title', 'last_visit_time']);
    const fresh = rowsToBrowsing(rows, browser).filter((e) => e.v >= now - sinceDays * DAY);
    const have = new Map(readLines(HFILE).filter((e) => e.src !== browser || true).map((e) => [e.u, e]));
    let added = 0; for (const e of fresh) { const o = have.get(e.u); if (!o || o.v < e.v) { if (!o) added++; have.set(e.u, e); } }
    writeLines(HFILE, [...have.values()].sort((a, b) => b.v - a.v).slice(0, 20000));
    return { ok: true, browser, scanned: rows.length, kept: fresh.length, added, total: have.size };
  } catch (e) { return { ok: false, error: 'could not read the history file: ' + e.message }; }
  finally { try { fs.rmSync(tmp, { force: true }); } catch { /* temp */ } }
}
/** Add pages Sammy Browser itself visited (called by whoever knows a navigation happened). */
export function noteVisit({ url, title, at = Date.now() }) {
  if (!isOn('history')) return null; const u = cleanUrl(url); if (!u || SKIP_URL.test(u)) return null;
  const e = { u, d: hostOf(u), t: redactSecrets(clip(title, 160)), v: at, src: 'sammy' }; appendLines(HFILE, [e]); return e;
}

const vecCache = new Map();
/** Meaning search over titles + urls ("that GPU site"). Uses the local embedder when it loads, else honest keyword mode. */
export async function browsingSearch(query, { since, limit = 8, embedder, entries, now = Date.now() } = {}) {
  if (entries === undefined && !isOn('history')) return { ok: false, error: 'Browsing history is off. Switch it on in Settings → What Sammy can know.' };
  const sinceMs = since ? parseSince(since, now) : null; if (since && sinceMs == null) return { ok: false, error: `could not read the date "${since}"` };
  let pool = (entries ?? readLines(HFILE)).filter((e) => !sinceMs || e.v >= sinceMs);
  const dedup = new Map(); for (const e of pool) { const o = dedup.get(e.u); if (!o || o.v < e.v) dedup.set(e.u, e); } pool = [...dedup.values()];
  const tokens = queryTokens(query);
  if (!tokens.length) return { ok: true, mode: 'recent', count: Math.min(limit, pool.length), results: pool.sort((a, b) => b.v - a.v).slice(0, limit).map(shape) };
  const kw = (e) => { const hay = `${e.t} ${e.d} ${e.u}`.toLowerCase(); let s = 0; for (const t of tokens) if (hay.includes(t) || (t.length > 4 && hay.includes(t.slice(0, -1)))) s += 1; return s / tokens.length; };
  let scored = pool.map((e) => ({ e, score: kw(e) }));
  const emb = embedder === undefined ? await defaultEmbedder() : embedder;
  let mode = 'keyword';
  if (emb) {
    try {
      const cand = [...pool].sort((a, b) => b.v - a.v).slice(0, 400);
      const need = cand.filter((e) => !vecCache.has(e.u + '|' + e.t));
      if (need.length) { const vs = await emb(need.map((e) => `${e.t} ${e.d}`)); need.forEach((e, i) => vecCache.set(e.u + '|' + e.t, vs[i])); }
      const [q] = await emb([String(query)]); const nq = norm(q);
      const sem = new Map(cand.map((e) => [e.u, dotp(nq, norm(vecCache.get(e.u + '|' + e.t) || []))]));
      scored = pool.map((e) => ({ e, score: (sem.get(e.u) ?? 0) + 0.5 * kw(e) })).filter((r) => r.score >= 0.3); mode = 'semantic';
    } catch { mode = 'keyword'; }
  }
  if (mode === 'keyword') scored = scored.filter((r) => r.score > 0);
  scored.sort((a, b) => b.score - a.score || b.e.v - a.e.v);
  const results = scored.slice(0, limit).map((r) => ({ ...shape(r.e), score: Math.round(r.score * 1000) / 1000 }));
  return { ok: true, mode, count: results.length, results, ...(mode === 'keyword' ? { note: 'Matched on words only — meaning search is unavailable right now.' } : {}) };
}
const shape = (e) => ({ title: e.t, url: e.u, site: e.d, visited: new Date(e.v).toISOString() });
const norm = (v) => { let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1; return v.map((x) => x / n); };
const dotp = (a, b) => { let s = 0; for (let i = 0; i < Math.min(a.length, b.length); i++) s += a[i] * b[i]; return s; };

export function activityStatus() {
  const rows = isOn('activity') ? readLines(FILE) : []; const hist = isOn('history') ? readLines(HFILE) : [];
  return { activity: { enabled: isOn('activity'), samples: rows.length, since: rows[0]?.t ? new Date(rows[0].t).toISOString() : null, tracking: activityTrackerRunning(), dir: brainDir() }, history: { enabled: isOn('history'), pages: hist.length } };
}
