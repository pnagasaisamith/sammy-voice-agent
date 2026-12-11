// scripts/sammy-supervisor.mjs — keeps Sammy's server alive (Blueprint Phase 18).
//   node scripts/sammy-supervisor.mjs            run in the foreground (this is what the Startup entry runs, hidden)
//   node scripts/sammy-supervisor.mjs --install  add the per-user Startup entry "Sammy Supervisor.vbs" (no admin, deletable)
//   node scripts/sammy-supervisor.mjs --remove   delete that entry
//   node scripts/sammy-supervisor.mjs --status   is the supervisor/server up?
// Uses agent/v3/watchdog.js: restart with backoff, give up after 5 crashes in 5 min and say so in the log.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createWatchdog } from '../agent/v3/watchdog.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..');
export const SELF = fileURLToPath(import.meta.url);
export const startupDir = () => process.env.SAMMY_STARTUP_DIR || path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
export const startupFile = () => path.join(startupDir(), 'Sammy Supervisor.vbs');
export const logFile = () => process.env.SAMMY_SUPERVISOR_LOG || path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'Sammy', 'supervisor.log');
const LOCK_PORT = () => Number(process.env.SAMMY_SUPERVISOR_PORT || 8796);

/** Hidden-window VBScript that starts the supervisor at sign-in. Pure. */
export function vbsContent(node = process.execPath, script = SELF) {
  if (/["\r\n]/.test(node + script)) throw new Error('Unsupported characters in the install path.');
  return `' Keeps Sammy's server running (restarts it if it crashes). Delete this file to remove it.\r\n`
    + `CreateObject("WScript.Shell").Run """${node}"" ""${script}""", 0, False\r\n`;
}
export function installStartup() { const f = startupFile(); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, vbsContent()); return f; }
export function removeStartup() { fs.rmSync(startupFile(), { force: true }); }

const log = (m) => { const line = `${new Date().toISOString()} ${m}\n`; try { fs.mkdirSync(path.dirname(logFile()), { recursive: true }); fs.appendFileSync(logFile(), line); } catch { /* */ } process.stdout.write(line); };

/** Build the watchdog for `node server.js`. `spawnFn` is injectable for tests. */
export function makeServerWatchdog({ spawnFn = spawn, report = log, policy = {}, port = Number(process.env.PORT || 8787), healthFails = 3, probe } = {}) {
  const check = probe || (async () => { try { return (await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(4000) })).ok; } catch { return false; } });
  return createWatchdog({
    name: 'server', report, policy,
    start(onExit) {
      const c = spawnFn(process.execPath, ['server.js'], { cwd: ROOT, stdio: 'ignore', windowsHide: true, env: process.env });
      let done = false; const fin = (code, signal) => { if (done) return; done = true; clearInterval(hc); onExit({ code, signal }); };
      c.on('exit', fin); c.on('error', (e) => fin(1, null));
      // A hung server (alive but not answering) is killed so the watchdog restarts it. Grace period covers startup.
      let fails = 0, born = Date.now();
      const hc = setInterval(async () => {
        if (Date.now() - born < 45_000) return;
        if (await check()) fails = 0; else if (++fails >= healthFails) { report(`server not answering ${fails}x; killing it`); try { c.kill(); } catch { /* */ } }
      }, 15_000); hc.unref?.();
      return { stop() { clearInterval(hc); try { c.kill(); } catch { /* */ } } };
    },
  });
}

const main = async () => {
  const arg = process.argv[2];
  if (arg === '--install') { console.log('Installed:', installStartup()); return; }
  if (arg === '--remove') { removeStartup(); console.log('Removed', startupFile()); return; }
  if (arg === '--status') {
    const ok = await fetch(`http://127.0.0.1:${process.env.PORT || 8787}/api/health`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok).catch(() => false);
    console.log(JSON.stringify({ serverUp: ok, startupEntry: fs.existsSync(startupFile()), log: logFile() })); return;
  }
  // Single instance: hold a loopback port.
  const lock = net.createServer(); lock.on('error', () => { log('supervisor already running; exiting'); process.exit(0); });
  lock.listen(LOCK_PORT(), '127.0.0.1', () => {
    const dog = makeServerWatchdog();
    const serverUp = () => fetch(`http://127.0.0.1:${process.env.PORT || 8787}/api/health`, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok).catch(() => false);
    // If something else already runs Sammy's server (the desktop app, a manual start), do not fight it for the port: watch, and take over when it dies.
    (async () => {
      if (await serverUp()) { log('a server is already answering; standing by to take over if it goes away'); while (await serverUp()) await new Promise((r) => setTimeout(r, 5000)); log('server went away; taking over'); }
      log('supervisor started'); dog.run();
    })();
    process.on('SIGINT', () => { dog.stop(); process.exit(0); });
  });
};
if (process.argv[1] && path.resolve(process.argv[1]) === SELF) main();
