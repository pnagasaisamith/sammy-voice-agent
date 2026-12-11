// Read-only extraction of Chrome's own WebUI design tokens (chrome://settings, chrome://profile-picker) from an
// ISOLATED throw-away Chrome (temporary profile, headless). Your real Chrome profiles are never opened.
//   node testing/v3/chrome-tokens.mjs <outDir>
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import WebSocket from 'ws';
const out = process.argv[2] || '.'; fs.mkdirSync(out, { recursive: true });
const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-chrome-inspect-'));
const PORT = 9344;
const chrome = spawn('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${prof}`, '--no-first-run', '--no-default-browser-check', '--window-size=1280,900', '--force-dark-mode', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lst = async () => (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json());
for (let i = 0; i < 30; i++) { try { await lst(); break; } catch { await sleep(300); } }
const conn = async (u) => { const ws = new WebSocket(u); await new Promise((r) => ws.on('open', r)); let id = 0; const p = new Map(); ws.on('message', (m) => { const d = JSON.parse(m); if (p.has(d.id)) { p.get(d.id)(d); p.delete(d.id); } }); const send = (method, params = {}) => new Promise((r) => { const i = ++id; p.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); }); return { send, ev: async (e) => (await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true })).result?.result?.value }; };
const page = (await lst()).find((t) => t.type === 'page'); const c = await conn(page.webSocketDebuggerUrl);
await c.send('Page.enable'); await c.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
const report = {};
for (const [name, url] of [['settings', 'chrome://settings/'], ['profile-picker', 'chrome://profile-picker/']]) {
  await c.send('Page.navigate', { url }); await sleep(4500);
  report[name] = JSON.parse(await c.ev(`(() => {
    const cs = getComputedStyle(document.documentElement);
    const vars = {}; for (const sheet of document.styleSheets) { try { for (const r of sheet.cssRules) { const t = r.cssText || ''; for (const m of t.matchAll(/(--[a-z0-9-]+)\\s*:/gi)) vars[m[1]] = cs.getPropertyValue(m[1]).trim(); } } catch (e) {} }
    // also walk shadow roots for deeper custom properties
    const seen = new Set(); const walk = (root) => { for (const el of root.querySelectorAll('*')) { if (el.shadowRoot && !seen.has(el.shadowRoot)) { seen.add(el.shadowRoot); for (const s of el.shadowRoot.adoptedStyleSheets || []) { try { for (const r of s.cssRules) for (const m of (r.cssText || '').matchAll(/(--[a-z0-9-]+)\\s*:/gi)) vars[m[1]] = getComputedStyle(el).getPropertyValue(m[1]).trim(); } catch (e) {} } for (const s of el.shadowRoot.styleSheets || []) { try { for (const r of s.cssRules) for (const m of (r.cssText || '').matchAll(/(--[a-z0-9-]+)\\s*:/gi)) vars[m[1]] = getComputedStyle(el).getPropertyValue(m[1]).trim(); } catch (e) {} } walk(el.shadowRoot); } } }; walk(document);
    const body = getComputedStyle(document.body);
    return JSON.stringify({ title: document.title, bodyBg: body.backgroundColor, bodyColor: body.color, font: body.fontFamily, fontSize: body.fontSize, varCount: Object.keys(vars).length, vars });
  })()`));
  const shot = await c.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, `chrome-${name}-dark.png`), Buffer.from(shot.result.data, 'base64'));
}
fs.writeFileSync(path.join(out, 'chrome-tokens.json'), JSON.stringify(report, null, 1));
for (const [k, v] of Object.entries(report)) console.log(k, '| vars:', v.varCount, '| body:', v.bodyBg, v.bodyColor, '|', v.font.slice(0, 40), v.fontSize);
chrome.kill(); await sleep(500); try { fs.rmSync(prof, { recursive: true, force: true }); } catch { /* temp */ }
process.exit(0);
