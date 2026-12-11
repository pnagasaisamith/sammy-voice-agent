import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

// A shop page: 70 menu links in the header and nav, then 20 product buttons in the main part. The old list kept the first
// 60 by region and the product buttons never reached the model. Runs in a real headless Chrome on its own port.
const PORT = 59871;
const chromeExe = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'].find((p) => fs.existsSync(p));
process.env.SAMMY_CDP_PORT = String(PORT); process.env.SAMMY_QUIET_WAKE = '1';

test('the main content keeps a share of the numbered list on a menu-heavy page', { skip: !chromeExe, timeout: 60_000 }, async () => {
  let closePage = () => {};
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-snap-'));
  const chrome = spawn(chromeExe, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${tmp}`, '--no-first-run', '--disable-gpu', 'about:blank'], { stdio: 'ignore', windowsHide: true });
  try {
    for (let i = 0; i < 60; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 250)); }
    const html = '<header>' + Array.from({ length: 40 }, (_, i) => `<a href="#h${i}">Menu ${i}</a>`).join(' ') + '</header>'
      + '<nav>' + Array.from({ length: 30 }, (_, i) => `<a href="#n${i}">Nav ${i}</a>`).join(' ') + '</nav>'
      + '<main>' + Array.from({ length: 20 }, (_, i) => `<div><button>Add to cart ${i}</button></div>`).join('') + '</main>';
    const { cdpNavigate } = await import('../agent/computer/cdpAutomation.js');
    const page = http.createServer((_q, res) => { res.setHeader('content-type', 'text/html'); res.end('<html><body style="margin:0;font:8px sans-serif">' + html + '</body></html>'); });
    await new Promise((r) => page.listen(0, '127.0.0.1', r));
    closePage = () => page.close();
    await cdpNavigate(`http://127.0.0.1:${page.address().port}/`);
    const { takeSnapshot } = await import('../agent/v3/snapshot.js');
    const s = await takeSnapshot();
    assert.equal(s.ok, true);
    const mains = s.items.filter((i) => i.region === 'main');
    assert.ok(s.items.length <= 60);
    assert.ok(mains.length >= 20, `only ${mains.length} product buttons reached the list`);
  } finally { closePage(); try { chrome.kill(); } catch { /* gone */ } }
});
