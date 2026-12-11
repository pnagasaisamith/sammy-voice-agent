// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/tunnel.js — reach the phone bridge from anywhere WITHOUT a VPN, using Cloudflare's free "quick tunnel".
//
// What it is, honestly:
//   • cloudflared (Cloudflare's official program) opens an OUTBOUND connection from this PC to Cloudflare and gives back a
//     public https://<random>.trycloudflare.com address that forwards to the phone bridge on 127.0.0.1. Nothing on this PC
//     listens on the internet, and no router or firewall setting is needed.
//   • Cloudflare terminates the TLS for that address, so Cloudflare's network can see the traffic that passes through it
//     (including screen images when screen control is on). The bridge's own protection is the paired-device credential
//     (see remoteApp.js), not secrecy of the address.
//   • A quick tunnel gets a NEW random address every time it starts. It is free, needs no account, and has no uptime promise.
//
// Sammy never downloads anything silently: ensureCloudflared() only fetches when called with { confirmed: true }, from the
// official GitHub release, and refuses the file unless its SHA-256 matches the digest GitHub publishes for that asset.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { spawn } from 'child_process';

const RELEASE_API = 'https://api.github.com/repos/cloudflare/cloudflared/releases/latest';
const ASSET = process.platform === 'win32' ? 'cloudflared-windows-amd64.exe' : null;

const stateRoot = () => path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Sammy');
export const binDir = () => process.env.SAMMY_BIN_DIR || path.join(stateRoot(), 'bin');
const exeName = () => (process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');

/** Where cloudflared is, or null: SAMMY_CLOUDFLARED, then Sammy's own bin folder, then PATH. */
export function cloudflaredPath() {
  const cands = [process.env.SAMMY_CLOUDFLARED, path.join(binDir(), exeName())].filter(Boolean);
  for (const p of cands) { try { if (fs.statSync(p).isFile()) return p; } catch { /* not there */ } }
  for (const d of String(process.env.PATH || '').split(path.delimiter)) {
    const p = path.join(d, exeName()); try { if (fs.statSync(p).isFile()) return p; } catch { /* not there */ }
  }
  return null;
}

/** What would be downloaded (no download happens): { tag, url, size, sha256 } from the official release. */
export async function releaseInfo() {
  if (!ASSET) throw new Error('Automatic setup of the tunnel program is only available on Windows.');
  const r = await fetch(RELEASE_API, { headers: { 'User-Agent': 'sammy', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`Could not read the release list (HTTP ${r.status}).`);
  const j = await r.json(); const a = (j.assets || []).find((x) => x.name === ASSET);
  const sha = String(a?.digest || '').replace(/^sha256:/i, '').toLowerCase();
  if (!a || !/^[0-9a-f]{64}$/.test(sha)) throw new Error('The release has no checksum for the Windows program, so I will not download it.');
  if (!String(a.browser_download_url).startsWith('https://github.com/cloudflare/cloudflared/releases/download/')) throw new Error('Unexpected download address.');
  return { tag: j.tag_name, url: a.browser_download_url, size: a.size, sha256: sha, name: ASSET };
}

/**
 * Make sure cloudflared exists. Without { confirmed: true } this only reports what it WOULD download.
 * The file is written to a temp name, hashed, compared to GitHub's published SHA-256, and only then moved into place.
 */
export async function ensureCloudflared({ confirmed = false, onProgress } = {}) {
  const have = cloudflaredPath(); if (have) return { ok: true, path: have, downloaded: false };
  const info = await releaseInfo();
  if (!confirmed) return { ok: false, needsDownload: true, ...info };
  fs.mkdirSync(binDir(), { recursive: true });
  const tmp = path.join(binDir(), `${exeName()}.${process.pid}.part`);
  const res = await fetch(info.url, { headers: { 'User-Agent': 'sammy' }, redirect: 'follow', signal: AbortSignal.timeout(10 * 60_000) });
  if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status}).`);
  const hash = crypto.createHash('sha256'); const out = fs.createWriteStream(tmp); let got = 0;
  try {
    for await (const chunk of res.body) { hash.update(chunk); got += chunk.length; if (!out.write(chunk)) await new Promise((r) => out.once('drain', r)); onProgress?.(got, info.size); }
    await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
    const sum = hash.digest('hex');
    if (sum !== info.sha256) throw new Error('The downloaded file did not match the published checksum, so I deleted it.');
    if (info.size && got !== info.size) throw new Error('The download was incomplete, so I deleted it.');
    const dest = path.join(binDir(), exeName()); fs.renameSync(tmp, dest);
    return { ok: true, path: dest, downloaded: true, tag: info.tag, sha256: sum };
  } catch (e) { try { out.destroy(); } catch { /* */ } try { fs.rmSync(tmp, { force: true }); } catch { /* */ } throw e; }
}

// ── Tailscale Funnel: a PERMANENT public https address for this PC (https://<pc>.<tailnet>.ts.net) ───────────────────────────
// Needs nothing on the phone (no Tailscale app, no VPN): Funnel makes a public address that forwards to this PC. TLS ends on
// THIS PC, so Tailscale's relays cannot read the traffic (unlike a Cloudflare tunnel). The address never changes, so paired
// phones keep working across restarts. One-time catch: the tailnet owner must approve Funnel once (a link Tailscale prints).
export function tailscalePath() {
  const c = [process.env.SAMMY_TAILSCALE, process.platform === 'win32' ? 'C:\\Program Files\\Tailscale\\tailscale.exe' : '/usr/bin/tailscale'].filter(Boolean);
  for (const p of c) { try { if (fs.statSync(p).isFile()) return p; } catch { /* not there */ } }
  const n = process.platform === 'win32' ? 'tailscale.exe' : 'tailscale';
  for (const d of String(process.env.PATH || '').split(path.delimiter)) { const p = path.join(d, n); try { if (fs.statSync(p).isFile()) return p; } catch { /* not there */ } }
  return null;
}
/** { url, enableLink } from `tailscale funnel` output. Pure. */
export function parseFunnelOutput(text) {
  const t = String(text || '');
  const link = (t.match(/https:\/\/login\.tailscale\.com\/[^\s"')]+/) || [])[0] || null;
  const url = (t.match(/https:\/\/[a-z0-9][a-z0-9.-]*\.ts\.net(?=[\s/|]|$)/i) || [])[0] || null;
  return { url: url ? url.toLowerCase() : null, enableLink: link };
}
// SAMMY_TAILSCALE may point at a .js file (tests only): it is run with this Node instead of being executed directly.
function runCli(exe, args, { timeoutMs = 20_000, stopWhen } = {}) {
  return new Promise((resolve) => {
    const isJs = /\.m?js$/i.test(exe);
    const c = spawn(isJs ? process.execPath : exe, isJs ? [exe, ...args] : args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', done = false;
    const end = (code) => { if (done) return; done = true; clearTimeout(to); try { c.kill(); } catch { /* gone */ } resolve({ code, out }); };
    const to = setTimeout(() => end(null), timeoutMs);
    const on = (d) => { out += d.toString('utf8'); if (stopWhen && stopWhen(out)) end(null); };
    c.stdout.on('data', on); c.stderr.on('data', on); c.on('error', (e) => { out += String(e.message); end(1); }); c.on('exit', (code) => end(code));
  });
}
export async function funnelInfo() {
  const exe = tailscalePath(); if (!exe) return { installed: false };
  const r = await runCli(exe, ['status', '--json'], { timeoutMs: 8000 });
  let j; try { j = JSON.parse(r.out); } catch { return { installed: true, running: false }; }
  return { installed: true, running: j.BackendState === 'Running', dnsName: String(j.Self?.DNSName || '').replace(/\.$/, ''), httpsReady: Array.isArray(j.CertDomains) && j.CertDomains.length > 0 };
}
let funnelState = { running: false, url: null, port: null };
export const funnelStatus = () => ({ ...funnelState });
/** Publish http://127.0.0.1:<port> at this PC's permanent address. Rejects with .enableLink set when Tailscale needs the owner's approval. */
export async function startFunnel(port, { waitMs = 75_000 } = {}) {
  const exe = tailscalePath(); if (!exe) throw new Error('Tailscale is not installed on this PC.');
  const info = await funnelInfo();
  if (!info.running) throw new Error('Tailscale is not running. Open Tailscale and sign in first.');
  const r = await runCli(exe, ['funnel', '--bg', String(port)], { timeoutMs: 30_000, stopWhen: (o) => { const p = parseFunnelOutput(o); return Boolean(p.url || p.enableLink); } });
  const p = parseFunnelOutput(r.out);
  if (p.enableLink && !p.url) { const e = new Error('Tailscale needs you to approve Funnel for this PC once (one click on the page it opens).'); e.enableLink = p.enableLink; throw e; }
  const url = p.url || (info.dnsName ? `https://${info.dnsName.toLowerCase()}` : null);
  if (!url) throw new Error('Funnel did not report an address: ' + r.out.slice(-200).replace(/\s+/g, ' '));
  // The first use provisions a certificate, which can take a minute: do not call it "ready" until the address actually answers.
  const end = Date.now() + waitMs; let up = false;
  while (Date.now() < end) { try { const x = await fetch(url + '/offline', { signal: AbortSignal.timeout(6000) }); if (x.ok) { up = true; break; } } catch { /* not yet */ } await new Promise((s) => setTimeout(s, 2500)); }
  funnelState = { running: true, url, port, since: new Date().toISOString(), reachable: up };
  if (!up) throw Object.assign(new Error('Funnel is set up but the address is not answering yet (the certificate can take a few minutes the first time). Try again shortly.'), { url });
  return url;
}
export async function stopFunnel() {
  const exe = tailscalePath(); funnelState = { running: false, url: null, port: null };
  if (exe) await runCli(exe, ['funnel', '--https=443', 'off'], { timeoutMs: 10_000 }).catch(() => {});
}

/** The public address in cloudflared's log output, or null. Pure. */
export function parseTunnelUrl(text) {
  const m = String(text || '').match(/https:\/\/([a-z0-9]+(?:-[a-z0-9]+)+)\.trycloudflare\.com\b/i);
  return m ? m[0].toLowerCase() : null;
}

let child = null;
let state = { running: false, url: null, since: null, error: null };
export const tunnelStatus = () => ({ ...state });

/** Start a quick tunnel to http://127.0.0.1:<port>. Resolves with the public https address, or rejects with a plain reason. */
export function startTunnel(port, { timeoutMs = 45_000 } = {}) {
  if (child && state.url) return Promise.resolve(state.url);
  const exe = cloudflaredPath();
  if (!exe) return Promise.reject(new Error('The tunnel program (cloudflared) is not installed yet.'));
  stopTunnel();
  state = { running: true, url: null, since: new Date().toISOString(), error: null };
  return new Promise((resolve, reject) => {
    let done = false, log = '';
    // http2 rather than QUIC: it works on networks that block UDP, which is the common failure on public Wi-Fi.
    child = spawn(exe, ['tunnel', '--url', `http://127.0.0.1:${port}`, '--no-autoupdate', '--protocol', 'http2'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const finish = (err, url) => { if (done) return; done = true; clearTimeout(to); if (err) { state = { running: false, url: null, since: null, error: err.message }; try { child?.kill(); } catch { /* */ } child = null; reject(err); } else resolve(url); };
    const to = setTimeout(() => finish(new Error('The tunnel did not come up within 45 seconds (is this PC online?).')), timeoutMs);
    const onData = (d) => { log = (log + d.toString('utf8')).slice(-6000); const u = parseTunnelUrl(log); if (u && !state.url) { state.url = u; finish(null, u); } };
    child.stdout.on('data', onData); child.stderr.on('data', onData);
    child.on('error', (e) => finish(new Error('Could not start the tunnel program: ' + e.message)));
    child.on('exit', (code) => { const wasUp = Boolean(state.url); state = { running: false, url: null, since: null, error: wasUp ? 'The tunnel closed.' : state.error }; child = null; if (!done) finish(new Error(`The tunnel program stopped (code ${code}).`)); });
  });
}

export function stopTunnel() {
  const c = child; child = null;
  if (c) { try { c.kill(); } catch { /* gone */ } }
  state = { running: false, url: null, since: null, error: null };
}
process.on('exit', () => { try { child?.kill(); } catch { /* */ } });
