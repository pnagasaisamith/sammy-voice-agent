// "Draw X in Paint" and "draw this picture on screen in Paint". Paint's canvas has no controls, so the screen helper could
// only give up ("no canvas control is listed"), and a model dragging the mouse would be inaccurate and take the user's
// cursor. Instead the picture is made first and then opened in Paint:
//   a named subject -> a free model writes it as SVG (exact shapes and colours) -> headless Edge renders it to PNG;
//   "this picture"  -> a vision model finds it on a screenshot and that area is copied pixel for pixel.
// The picture is then drawn stroke by stroke with a synthetic pen (penDraw.ps1): the user watches Sammy's pointer press the
// colour buttons and draw. Nothing moves the mouse, and an existing file is never touched: each drawing is a new file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ── understanding the request (pure) ────────────────────────────────────────
const LEAD = /^(?:(?:hey|hi|okay|ok)\s+sammy\b[\s,]*)?(?:(?:please|can you|could you|will you|now)\b[\s,]*)*(?:(?:open|go to)\s+(?:ms\s*)?paint\s*(?:app)?\s*(?:and|then|,|\.)\s*)?(?:(?:in|on)\s+(?:ms\s*)?paint\s*[,]?\s*)?/i;
// "paint open chesi X draw cheyyi", "paint kholo aur X banao": opening Paint is part of the job, not part of the subject.
const OPEN_FIRST = /^(?:ms\s*)?paint\s+(?:app\s+)?(?:open\s+(?:chesi|chesthe|karke|kar ke|karo(?:\s+aur)?)|teru?vu|teeyi|kholo(?:\s+(?:aur|or))?|khol\s*(?:ke|kar))\b[\s,]*/i;
const ENGLISH = /^(?:draw|sketch|make a drawing of|create a drawing of)\s+(.+)$/i;
const TAIL_VERB = /^(?:(?:ms\s*)?paint\s+(?:lo|mein|me|main)\s+)?(.+?)\s+(?:draw\s+(?:cheyyi|cheyi|chey|karo|kar do|kardo)|geeyi|geyyi|gee(?:yu|ya)?|banao|bana do|banado)$/i;
const WHERE = /\s*(?:,?\s*\b(?:in|on|into|using|inside)\s+(?:the\s+)?(?:ms\s*)?paint(?:\s+app)?\b|\s+(?:ms\s*)?paint\s+(?:lo|mein|me)\b)/gi;
const SCREEN = /\b(?:this|that|the)\b[^.]*\b(?:pic|pics|picture|image|photo|logo|drawing|thing)\b[^.]*\bscreen\b|\b(?:this|that)\s+(?:exact\s+|same\s+)?(?:pic|picture|image|photo)\b|\bwhat(?:'s| is)? on (?:my |the )?screen\b|\b(?:pic|picture|image|photo)\s+on\s+(?:my |the )?screen\b/i;

/** { subject, fromScreen } for a drawing request, else null. */
export function drawRequest(raw) {
  const text = String(raw || '').trim().replace(/[.!?]+$/, '');
  const body = text.replace(LEAD, '').replace(OPEN_FIRST, '');
  const m = ENGLISH.exec(body) || TAIL_VERB.exec(body);
  if (!m) return null;
  const subject = m[1].replace(WHERE, '').replace(/^me\s+/i, '').replace(/\s+here$/i, '').replace(/\b(?:for me|please)\b/gi, '').replace(/\s{2,}/g, ' ').trim().replace(/[,.]+$/, '');
  if (!subject || /^(?:the\s+)?(?:curtains?|line under|conclusion|attention|money|cash)\b/i.test(subject)) return null;
  return { subject, fromScreen: SCREEN.test(m[1]) || /^(?:this|that|it|the same)(?:\s+(?:one|exactly))?$/i.test(subject) };
}

// ── a named subject: SVG from a model, made safe, rendered by Edge ──────────
const SIZE = 1000;
const ARTIST = `You are a precise vector illustrator.
First write a short specification in plain words: every part of the subject, where it sits as seen by the viewer (top-left,
top-right, bottom-left, bottom-right, on which ring), its colour as hex, and any lettering and how it is placed. Recall the
real design carefully; do not mirror or swap parts. Then write ONE complete SVG document that matches the specification.
- viewBox="0 0 ${SIZE} ${SIZE}", white background, the subject centred and filling most of the canvas.
- For a real logo, flag or symbol, reproduce its actual geometry, proportions, official colours (hex) and lettering as faithfully as you can.
- Build shapes from circle, ellipse, rect, polygon, line, path and text. Compute coordinates carefully so parts meet exactly.
- Text uses font-family="Arial, Helvetica, sans-serif". Letters on a ring must be placed and rotated to follow the ring.
- No scripts, no images, no external references, no animation.`;

/** The model's reply -> one safe, self-contained SVG, or null. */
export function cleanSvg(reply) {
  const m = String(reply || '').match(/<svg[\s\S]*<\/svg>/i);
  if (!m || m[0].length > 200_000) return null;
  let svg = m[0]
    .replace(/<(script|foreignObject|iframe|image|object|embed|animate\w*|set)\b[\s\S]*?(?:<\/\1\s*>|\/>)/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*')/gi, '')
    .replace(/\s(?:xlink:)?href\s*=\s*("(?!#)[^"]*"|'(?!#)[^']*')/gi, '')
    .replace(/url\(\s*(?!["']?#)[^)]*\)/gi, 'none')
    .replace(/@import[^;<]*;?/gi, '');
  if (!/<(circle|ellipse|rect|polygon|polyline|line|path|text)\b/i.test(svg)) return null;
  svg = svg.replace(/<svg\b([^>]*)>/i, (_, attrs) => {
    const kept = attrs.replace(/\s(?:width|height)\s*=\s*("[^"]*"|'[^']*')/gi, '');
    const box = /viewBox\s*=/i.test(kept) ? '' : ` viewBox="0 0 ${SIZE} ${SIZE}"`;
    const ns = /\sxmlns\s*=/i.test(kept) ? '' : ' xmlns="http://www.w3.org/2000/svg"';
    return `<svg${ns}${kept}${box} width="${SIZE}" height="${SIZE}">`;
  });
  return svg;
}

const EDGE = [process.env.SAMMY_EDGE, `${process.env['ProgramFiles(x86)']}\\Microsoft\\Edge\\Application\\msedge.exe`, `${process.env.ProgramFiles}\\Microsoft\\Edge\\Application\\msedge.exe`];
const POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const run = (file, args, timeout) => new Promise((res, rej) => execFile(file, args, { timeout, windowsHide: true, maxBuffer: 40 * 1024 * 1024 }, (e, out) => (e ? rej(e) : res(String(out)))));

/** SVG -> PNG file, with a throwaway browser profile so the user's own Edge is never touched. */
export async function renderSvg(svg, outFile) {
  const edge = EDGE.find((p) => p && fs.existsSync(p));
  if (!edge) throw new Error('Microsoft Edge was not found');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-draw-'));
  try {
    const page = path.join(dir, 'p.html');
    fs.writeFileSync(page, `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>html,body{margin:0;background:#fff;overflow:hidden}svg{display:block}</style>${svg}`);
    await run(edge, ['--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars', '--force-device-scale-factor=1', `--user-data-dir=${path.join(dir, 'profile')}`, `--window-size=${SIZE},${SIZE}`, `--screenshot=${outFile}`, pathToFileURL(page).href], 30_000);
    if (!fs.existsSync(outFile)) throw new Error('the picture was not rendered');
    return outFile;
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Edge may still hold its profile for a moment */ } }
}

// ── "this picture on screen": find it, copy exactly that area ───────────────
/** Vision reply -> { x, y, w, h } as fractions of the screenshot, or null. Gemini boxes are [ymin,xmin,ymax,xmax] in 0-1000. */
export function parseBox(reply) {
  const m = String(reply || '').match(/\[\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*\]/);
  if (!m) return null;
  const [y1, x1, y2, x2] = m.slice(1).map((n) => Number(n) / 1000);
  if (!(x2 > x1 + 0.02 && y2 > y1 + 0.02) || x2 > 1.001 || y2 > 1.001) return null;
  const r = (n) => Math.round(n * 1e4) / 1e4;
  return { x: r(x1), y: r(y1), w: r(x2 - x1), h: r(y2 - y1) };
}

async function cropPng(b64, box, outFile) {
  const src = path.join(os.tmpdir(), `sammy-shot-${Date.now()}.png`);
  fs.writeFileSync(src, Buffer.from(b64, 'base64'));
  const q = (s) => `'${s.replace(/'/g, "''")}'`;
  const script = `Add-Type -AssemblyName System.Drawing; $s=[System.Drawing.Image]::FromFile(${q(src)}); `
    + `$r=New-Object System.Drawing.Rectangle ([int]($s.Width*${box.x})),([int]($s.Height*${box.y})),([int][Math]::Floor($s.Width*${box.w})),([int][Math]::Floor($s.Height*${box.h})); `
    + `$c=$s.Clone($r,$s.PixelFormat); $c.Save(${q(outFile)},[System.Drawing.Imaging.ImageFormat]::Png); $c.Dispose(); $s.Dispose()`;
  try { await run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', script], 20_000); }
  finally { try { fs.unlinkSync(src); } catch { /* gone */ } }
  return outFile;
}

// ── the artist: free Gemini models, strongest first (compared on the same requests 2026-12-07; the small Groq models drew
// broken shapes, so a busy service is reported instead of showing rubbish) ──
const ARTISTS = ['gemini-3.5-flash', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-flash-lite-latest'];
const geminiKeys = () => [...new Set([process.env.SAMMY_BRAIN_GEMINI_KEY, process.env.GEMINI_API_KEY_1, process.env.GEMINI_API_KEY_2, process.env.GEMINI_API_KEY].filter((k) => k && !k.startsWith('your_')))];

export async function writeSvg(messages, { budgetMs = 90_000, get = fetch } = {}) {
  const t0 = Date.now();
  for (const model of ARTISTS) {
    for (const key of geminiKeys()) {
      const left = budgetMs - (Date.now() - t0);
      if (left < 5000) return '';
      const r = await get('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages, temperature: 0.2, max_tokens: 20000, reasoning_effort: 'low' }), signal: AbortSignal.timeout(Math.min(45_000, left)) }).catch(() => null);
      if (r?.ok) { const text = (await r.json())?.choices?.[0]?.message?.content || ''; if (cleanSvg(text)) return text; break; }
      if (r?.status !== 429) break;                            // busy or broken model: the next model, not the next key
    }
  }
  return '';
}

/** Finds a picture on a screenshot. The newer model gave the exact box where the old vision chain had no quota left. */
export async function seePicture(prompt, b64, { get = fetch } = {}) {
  for (const model of ['gemini-3.5-flash', 'gemini-3.6-flash']) {
    for (const key of geminiKeys()) {
      const r = await get(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: 'image/png', data: b64 } }] }], generationConfig: { temperature: 0 } }), signal: AbortSignal.timeout(25_000) }).catch(() => null);
      if (r?.ok) return (await r.json())?.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') || '';
      if (r?.status !== 429) break;
    }
  }
  return '';
}

// ── doing it ────────────────────────────────────────────────────────────────
export const drawingsDir = () => path.join(os.homedir(), 'Pictures', 'Sammy');
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'drawing';
function openInPaint(file) {
  const alias = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps', 'mspaint.exe');
  const child = spawn(fs.existsSync(alias) ? alias : 'mspaint.exe', [file], { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

/** Draws the picture stroke by stroke in a new Paint window with Sammy's own pen and pointer (penDraw.ps1). */
export async function paintLive(art, canvas, { maxSeconds = 200 } = {}) {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'penDraw.ps1');
  const out = await run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script, '-Art', art, '-Canvas', canvas, '-MaxSeconds', String(maxSeconds)], (maxSeconds + 60) * 1000);
  return JSON.parse(out.trim().split(/\r?\n/).pop());
}

/** Live drawing first. When that cannot start, the finished picture is opened and the user is told so. */
async function putInPaint(art, file, done, { paint, open }) {
  const r = await paint(art, file).catch((e) => ({ ok: false, reason: String(e.message || e).split('\n')[0].slice(0, 120) }));
  if (r.ok) {
    const off = r.match !== undefined && r.match < 0.9 ? ' Some strokes did not come out right.' : '';
    return { ok: true, file, message: `${done} It took ${r.seconds} seconds.${off}${r.saved === false ? ' It is not saved yet.' : ''}` };
  }
  if (r.started) return { ok: false, file, message: `I stopped drawing because ${r.reason}. What I drew is still in Paint.` };
  fs.copyFileSync(art, file);
  open(file);
  return { ok: false, file, message: `I could not draw it by hand (${r.reason}), so I opened the finished picture in Paint instead.` };
}

/**
 * @param {{subject: string, fromScreen?: boolean}} request
 * @param {{ write: (messages: object[]) => Promise<string>, see?: (prompt: string, b64: string) => Promise<string>,
 *   capture?: () => Promise<string>, open?: (file: string) => void, dir?: string }} io
 */
export async function drawPicture({ subject, fromScreen = false }, { write = writeSvg, see = seePicture, capture, open = openInPaint, paint = paintLive, dir = drawingsDir() } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${slug(fromScreen ? 'screen picture' : subject)}-${Date.now()}.png`);
  const art = path.join(os.tmpdir(), `sammy-art-${Date.now()}.png`);
  if (fromScreen) {
    const b64 = await capture();                                  // before Paint opens and covers it
    if (!b64) return { ok: false, message: 'I could not take a picture of the screen.' };
    const box = parseBox(await see('Find the main picture, photo or logo the user is looking at on this screenshot (not the browser toolbars, taskbar or app chrome). '
      + 'Reply with only its bounding box as [ymin, xmin, ymax, xmax] on a 0-1000 scale. If there is no picture, reply NONE.', b64).catch(() => ''));
    if (!box) return { ok: false, message: 'I could not find a picture on the screen to copy. Open the picture and ask again.' };
    await cropPng(b64, box, art);
    return putInPaint(art, file, 'I drew the picture from your screen in Paint, using Paint\'s colours.', { paint, open });
  }
  const svg = cleanSvg(await write([{ role: 'system', content: ARTIST }, { role: 'user', content: `Draw: ${String(subject).slice(0, 300)}` }]).catch(() => ''));
  if (!svg) return { ok: false, message: `I could not make a drawing of ${subject} just now. Try again in a minute.` };
  await renderSvg(svg, art);
  return putInPaint(art, file, `I drew ${subject} in Paint from memory, so check the details.`, { paint, open });
}
