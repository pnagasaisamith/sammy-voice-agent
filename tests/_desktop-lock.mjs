// Cross-process lock for tests that start the real screen-capture helper (a PowerShell process each). `npm test` runs test files in
// parallel; on a RAM-starved PC three helpers at once starve each other and time out. Take the lock first, release it in test.after.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const DIR = path.join(os.tmpdir(), 'sammy-desktop-helper-test.lock');
export async function takeDesktopLock(maxWaitMs = 600_000) {
  const end = Date.now() + maxWaitMs;
  for (;;) {
    try { fs.mkdirSync(DIR); return; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(DIR).mtimeMs > 600_000) { fs.rmdirSync(DIR); continue; } } catch { /* raced */ }
      if (Date.now() > end) throw new Error('could not get the desktop-helper test lock');
      await new Promise((r) => setTimeout(r, 400));
    }
  }
}
export function releaseDesktopLock() { try { fs.rmdirSync(DIR); } catch { /* not held */ } }
