// Diagnose why a click did nothing: open a page in an isolated headless Chrome (port 9334, throwaway profile), list what the
// page offers under a name, click it the way the mission does, and report what changed. Never the user's browser.
//   node testing/train/diag-click.mjs <url> <control text>
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const [url, ...rest] = process.argv.slice(2); const target = rest.join(' ');
const PORT = 9334; const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-diag-'));
process.env.SAMMY_CDP_PORT = String(PORT); process.env.SAMMY_QUIET_WAKE = '1'; process.env.SAMMY_GLOW = '0'; process.env.SAMMY_DATA_DIR = tmp; process.env.SAMMY_BROWSER_SHELL = '0';
const exe = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].find((p) => fs.existsSync(p));
const chrome = spawn(exe, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${path.join(tmp, 'p')}`, '--window-size=1280,900', '--no-first-run', '--disable-gpu', 'about:blank'], { stdio: 'ignore', windowsHide: true });
process.on('exit', () => { try { chrome.kill(); } catch { /* gone */ } });
for (let i = 0; i < 40; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 250)); }
const B = await import('../../agent/v3/browser.js');
console.log('navigate', JSON.stringify(await B.navigate(url).then((r) => ({ ok: r?.ok, url: r?.url, title: String(r?.title || '').slice(0, 60) })).catch((e) => ({ err: e.message }))));
const { listControls } = await import('../../agent/v3/media.js');
const all = await listControls(600).catch((e) => ({ err: e.message }));
const hits = (all.controls || []).filter((c) => c.label.toLowerCase().includes(target.toLowerCase()));
console.log(`visible controls: ${all.count ?? '?'}; matching "${target}": ${hits.length}`, JSON.stringify(hits.slice(0, 4)));
const r = await B.click(target).catch((e) => ({ err: e.message }));
console.log('click ->', JSON.stringify(r).slice(0, 400));
process.exit(0);
