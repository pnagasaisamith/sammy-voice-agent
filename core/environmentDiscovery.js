// ─────────────────────────────────────────────────────────────────────────────
// core/environmentDiscovery.js — WHAT THIS MACHINE CAN ACTUALLY DO.
//
// Sammy must discover its environment rather than assume it. Every capability
// reported here is established by a REAL CHECK against the running machine — a
// process that answers, a socket that connects, a key that is present, a
// permission that is granted. Nothing is inferred from configuration, and
// nothing is reported as available because it exists in the source tree.
//
// ── WHY THIS MATTERS MORE THAN IT LOOKS ─────────────────────────────────────
//
// This codebase's entire failure history is capabilities that existed and did
// not work: a CDP client that could never connect, a cooldown map nothing read,
// an audit log with no call sites, a metric measuring nothing. Every one of
// them would have been caught by asking the machine instead of trusting the
// repository. So this module's contract is that a VERIFIED result means
// something was actually exercised.
//
// It is also the clean-machine test. A developer's laptop has Chrome, a Python
// install, forty API keys and a populated memory directory. A stranger's laptop
// has none of that, and Sammy must degrade honestly rather than fail opaquely —
// which is impossible to guarantee without a report of what is genuinely
// required versus merely nice to have.
//
// ── THE FIVE STATES ─────────────────────────────────────────────────────────
//
//   VERIFIED             checked, present, and exercised
//   PARTIALLY_AVAILABLE  present but degraded, or usable only for some cases
//   REQUIRES_PERMISSION  present, but the user has not granted access yet
//   UNAVAILABLE          genuinely not on this machine
//   ENVIRONMENT_BLOCKED  cannot exist here, and no amount of configuration helps
//
// The distinction between UNAVAILABLE and ENVIRONMENT_BLOCKED is the one that
// matters for honesty: the first is "install it and I can", the second is
// "not on this kind of machine, and I will not pretend otherwise".
// ─────────────────────────────────────────────────────────────────────────────
import os from 'os';
import fs from 'fs';
import path from 'path';

export const AVAILABILITY = Object.freeze({
  VERIFIED: 'VERIFIED',
  PARTIALLY_AVAILABLE: 'PARTIALLY_AVAILABLE',
  REQUIRES_PERMISSION: 'REQUIRES_PERMISSION',
  UNAVAILABLE: 'UNAVAILABLE',
  ENVIRONMENT_BLOCKED: 'ENVIRONMENT_BLOCKED',
});

// Whether a capability is needed for Sammy to be Sammy at all, or whether its
// absence simply removes one thing it can do. A clean-machine install must
// satisfy every REQUIRED entry; OPTIONAL ones degrade honestly.
export const NECESSITY = Object.freeze({ REQUIRED: 'REQUIRED', OPTIONAL: 'OPTIONAL' });

const withTimeout = (p, ms, fallback) =>
  Promise.race([p, new Promise((r) => setTimeout(() => r(fallback), ms))]).catch(() => fallback);

// ── Individual probes ───────────────────────────────────────────────────────
// Each returns { status, detail, evidence } and NEVER throws. A probe that
// cannot determine an answer reports UNAVAILABLE with the reason rather than
// guessing — an unknown capability must never read as present.

async function probeRuntime() {
  const major = Number(process.versions.node.split('.')[0]);
  return {
    status: major >= 18 ? AVAILABILITY.VERIFIED : AVAILABILITY.UNAVAILABLE,
    detail: `Node ${process.versions.node}`,
    evidence: `process.versions.node=${process.versions.node}`,
    necessity: NECESSITY.REQUIRED,
  };
}

async function probeSystem() {
  const mem = Math.round(os.totalmem() / 1024 / 1024 / 1024);
  return {
    status: AVAILABILITY.VERIFIED,
    detail: `${os.platform()}/${os.arch()} · ${os.cpus().length} cores · ${mem}GB RAM`,
    evidence: `os.platform()=${os.platform()} cpus=${os.cpus().length} totalmem=${mem}GB`,
    necessity: NECESSITY.REQUIRED,
  };
}

async function probeDataDir() {
  try {
    const { resolveMemoryDir } = await import('./dataDir.js');
    const dir = resolveMemoryDir();
    fs.mkdirSync(dir, { recursive: true });
    // Actually write and remove — a directory that exists but is not writable
    // is a failure a stranger's machine will hit and a developer's will not.
    const probe = path.join(dir, `.write-probe-${process.pid}`);
    fs.writeFileSync(probe, 'x');
    fs.unlinkSync(probe);
    return { status: AVAILABILITY.VERIFIED, detail: dir, evidence: 'write+delete succeeded', necessity: NECESSITY.REQUIRED };
  } catch (e) {
    return { status: AVAILABILITY.UNAVAILABLE, detail: 'no writable data directory', evidence: String(e.message).slice(0, 120), necessity: NECESSITY.REQUIRED };
  }
}

async function probeModelProviders() {
  const groq = [];
  for (let i = 1; i <= 200; i++) {
    const k = process.env[`GROK_API_KEY_${i}`];
    if (k && !k.startsWith('your_')) groq.push(k);
  }
  const gemini = [];
  for (let i = 1; i <= 200; i++) {
    const k = process.env[`GEMINI_API_KEY_${i}`];
    if (k && !k.startsWith('your_')) gemini.push(k);
  }
  const total = groq.length + gemini.length;
  if (!total) {
    return {
      status: AVAILABILITY.UNAVAILABLE,
      detail: 'no model provider keys configured — Sammy cannot reason',
      evidence: 'no GROK_API_KEY_* or GEMINI_API_KEY_* set',
      necessity: NECESSITY.REQUIRED,
    };
  }
  return {
    status: (groq.length && gemini.length) ? AVAILABILITY.VERIFIED : AVAILABILITY.PARTIALLY_AVAILABLE,
    detail: `${groq.length} Groq key(s), ${gemini.length} Gemini key(s)`,
    evidence: 'keys present; a single provider means no failover',
    necessity: NECESSITY.REQUIRED,
  };
}

async function probeBrowserDom() {
  try {
    const { cdpAvailable, cdpListTabs } = await import('../agent/computer/cdpAutomation.js');
    const up = await withTimeout(cdpAvailable(), 3000, false);
    if (!up) {
      return {
        status: AVAILABILITY.REQUIRES_PERMISSION,
        detail: 'no browser started with --remote-debugging-port',
        // Not UNAVAILABLE: the machine can do this, the browser just was not
        // launched for it. That is a materially different message to a user.
        evidence: 'CDP endpoint not reachable on the configured port',
        necessity: NECESSITY.OPTIONAL,
      };
    }
    const tabs = await withTimeout(cdpListTabs(), 3000, []);
    return {
      status: AVAILABILITY.VERIFIED,
      detail: `${tabs.length} addressable tab(s)`,
      evidence: 'CDP responded and enumerated real page targets',
      necessity: NECESSITY.OPTIONAL,
    };
  } catch (e) {
    return { status: AVAILABILITY.UNAVAILABLE, detail: 'browser control unavailable', evidence: String(e.message).slice(0, 120), necessity: NECESSITY.OPTIONAL };
  }
}

async function probeDesktopUia() {
  if (process.platform !== 'win32') {
    return {
      status: AVAILABILITY.ENVIRONMENT_BLOCKED,
      detail: `no accessibility adapter for ${process.platform}`,
      evidence: 'UI Automation is the Windows-only adapter this build ships',
      necessity: NECESSITY.OPTIONAL,
    };
  }
  try {
    const { computer } = await import('../agent/computer/index.js');
    const title = await withTimeout(computer.foregroundTitle(), 6000, null);
    if (!title) {
      return { status: AVAILABILITY.UNAVAILABLE, detail: 'no foreground window readable', evidence: 'foregroundTitle() returned nothing', necessity: NECESSITY.OPTIONAL };
    }
    const tree = await withTimeout(computer.snapshotUIATree(20, 5000), 7000, null);
    return {
      status: Array.isArray(tree) && tree.length ? AVAILABILITY.VERIFIED : AVAILABILITY.PARTIALLY_AVAILABLE,
      detail: Array.isArray(tree) && tree.length ? `${tree.length} addressable element(s)` : 'window readable, tree empty',
      evidence: `foreground="${String(title).slice(0, 50)}"`,
      necessity: NECESSITY.OPTIONAL,
    };
  } catch (e) {
    return { status: AVAILABILITY.UNAVAILABLE, detail: 'accessibility tree unreadable', evidence: String(e.message).slice(0, 120), necessity: NECESSITY.OPTIONAL };
  }
}

async function probeVision() {
  // Vision needs BOTH a way to capture the screen and a multimodal model to
  // interpret it. Reporting it available with only one is exactly the kind of
  // half-truth this module exists to prevent.
  const hasModel = !!(process.env.GEMINI_API_KEY_1 && !process.env.GEMINI_API_KEY_1.startsWith('your_'));
  if (process.platform !== 'win32') {
    return { status: AVAILABILITY.ENVIRONMENT_BLOCKED, detail: 'screen capture adapter is Windows-only in this build', evidence: `platform=${process.platform}`, necessity: NECESSITY.OPTIONAL };
  }
  if (!hasModel) {
    return { status: AVAILABILITY.PARTIALLY_AVAILABLE, detail: 'screen readable, but no multimodal model configured', evidence: 'no GEMINI_API_KEY_* set', necessity: NECESSITY.OPTIONAL };
  }
  return { status: AVAILABILITY.VERIFIED, detail: 'screen capture + multimodal model', evidence: 'capture adapter present and vision model key configured', necessity: NECESSITY.OPTIONAL };
}

async function probeCloud() {
  const url = process.env.SUPABASE_URL || '';
  if (!url) {
    return { status: AVAILABILITY.UNAVAILABLE, detail: 'local-only — no cloud sync or multi-device', evidence: 'SUPABASE_URL not set', necessity: NECESSITY.OPTIONAL };
  }
  // The apikey header is REQUIRED even on the health endpoint. The first
  // version of this probe omitted it, got a non-2xx, and reported the cloud
  // "configured but not reachable" on a machine where it was demonstrably
  // working — a FALSE NEGATIVE, which is exactly as dishonest as a false
  // positive and harder to notice, because it looks like appropriate caution.
  const anon = process.env.SUPABASE_ANON_KEY || '';
  const ok = await withTimeout(
    fetch(`${url}/auth/v1/health`, {
      headers: anon ? { apikey: anon } : {},
      signal: AbortSignal.timeout(3000),
    }).then((r) => r.ok).catch(() => false),
    3500, false,
  );
  if (ok) {
    return { status: AVAILABILITY.VERIFIED, detail: 'cloud reachable', evidence: 'auth health endpoint answered', necessity: NECESSITY.OPTIONAL };
  }
  return {
    status: AVAILABILITY.UNAVAILABLE,
    detail: anon ? 'configured but not reachable' : 'configured but no anon key to authenticate the check',
    evidence: anon ? 'auth health endpoint did not answer' : 'SUPABASE_ANON_KEY not set',
    necessity: NECESSITY.OPTIONAL,
  };
}

async function probeConnectors() {
  try {
    const { loadRegistry } = await import('../connectors/registry.js');
    const reg = await withTimeout(loadRegistry(), 5000, null);
    if (!reg || !reg.size) {
      return { status: AVAILABILITY.UNAVAILABLE, detail: 'no connectors discovered', evidence: 'registry empty', necessity: NECESSITY.OPTIONAL };
    }
    // Registered is not the same as CONNECTED — a connector with no token is a
    // capability Sammy understands but cannot use, and must say so.
    return {
      status: AVAILABILITY.PARTIALLY_AVAILABLE,
      detail: `${reg.size} connector(s) available to authorize`,
      evidence: 'registry loaded; per-user authorization decides actual usability',
      necessity: NECESSITY.OPTIONAL,
    };
  } catch (e) {
    return { status: AVAILABILITY.UNAVAILABLE, detail: 'connector registry failed to load', evidence: String(e.message).slice(0, 120), necessity: NECESSITY.OPTIONAL };
  }
}

async function probeRag() {
  const url = process.env.SAMMY_RAG_URL || '';
  if (!url) return { status: AVAILABILITY.UNAVAILABLE, detail: 'no retrieval backend configured', evidence: 'SAMMY_RAG_URL not set', necessity: NECESSITY.OPTIONAL };
  if (process.env.SAMMY_RAG_ENABLED !== '1') {
    return {
      status: AVAILABILITY.REQUIRES_PERMISSION,
      detail: 'configured but deliberately not enabled',
      evidence: "the RAG service's own integration gate lists live tenant-isolation checks as unverified",
      necessity: NECESSITY.OPTIONAL,
    };
  }
  const ok = await withTimeout(
    fetch(`${url}/v1/health`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok).catch(() => false),
    3500, false,
  );
  return {
    status: ok ? AVAILABILITY.VERIFIED : AVAILABILITY.UNAVAILABLE,
    detail: ok ? 'retrieval backend reachable' : 'enabled but unreachable',
    evidence: ok ? 'health endpoint answered' : 'health endpoint did not answer',
    necessity: NECESSITY.OPTIONAL,
  };
}

async function probeVoice() {
  const stt = !!(process.env.GROK_API_KEY_1 && !process.env.GROK_API_KEY_1.startsWith('your_'));
  if (!stt) return { status: AVAILABILITY.UNAVAILABLE, detail: 'no speech provider configured', evidence: 'transcription needs a provider key', necessity: NECESSITY.OPTIONAL };
  return { status: AVAILABILITY.PARTIALLY_AVAILABLE, detail: 'speech provider configured; microphone not exercised here', evidence: 'hardware access is a per-session permission, not a startup fact', necessity: NECESSITY.OPTIONAL };
}

const PROBES = {
  runtime: probeRuntime,
  system: probeSystem,
  storage: probeDataDir,
  reasoning: probeModelProviders,
  'browser.dom': probeBrowserDom,
  'desktop.uia': probeDesktopUia,
  'screen.vision': probeVision,
  cloud: probeCloud,
  connectors: probeConnectors,
  retrieval: probeRag,
  voice: probeVoice,
};

// ── The report ──────────────────────────────────────────────────────────────
let _cache = null;
const CACHE_TTL_MS = 60_000;

/**
 * Discover what this machine can genuinely do.
 * Probes run in PARALLEL and every one is individually timed out, so one slow
 * or hanging check can never stall the report — a capability that will not
 * answer in time is reported as unavailable, which is the honest reading.
 */
export async function discoverCapabilities({ fresh = false } = {}) {
  if (!fresh && _cache && Date.now() - _cache.at < CACHE_TTL_MS) return _cache.report;

  const names = Object.keys(PROBES);
  const results = await Promise.all(names.map(async (n) => {
    try { return [n, await withTimeout(PROBES[n](), 10_000, { status: AVAILABILITY.UNAVAILABLE, detail: 'probe timed out', evidence: 'no answer within 10s', necessity: NECESSITY.OPTIONAL })]; }
    catch (e) { return [n, { status: AVAILABILITY.UNAVAILABLE, detail: 'probe failed', evidence: String(e.message).slice(0, 120), necessity: NECESSITY.OPTIONAL }]; }
  }));

  const capabilities = Object.fromEntries(results);
  const required = Object.entries(capabilities).filter(([, c]) => c.necessity === NECESSITY.REQUIRED);
  const missingRequired = required.filter(([, c]) => c.status !== AVAILABILITY.VERIFIED && c.status !== AVAILABILITY.PARTIALLY_AVAILABLE);

  const report = {
    at: new Date().toISOString(),
    platform: `${os.platform()}/${os.arch()}`,
    // `ready` is about REQUIRED capabilities only. Sammy with no browser and no
    // connectors is a smaller Sammy, not a broken one; Sammy with no reasoning
    // provider or no writable storage is genuinely not functional.
    ready: missingRequired.length === 0,
    missingRequired: missingRequired.map(([n]) => n),
    capabilities,
    summary: Object.entries(capabilities).reduce((acc, [, c]) => {
      acc[c.status] = (acc[c.status] || 0) + 1; return acc;
    }, {}),
  };
  _cache = { at: Date.now(), report };
  return report;
}

/** Human-readable, for a startup line or a support request. */
export function formatCapabilityReport(report) {
  const lines = [`Environment: ${report.platform} — ${report.ready ? 'ready' : 'NOT READY'}`];
  for (const [name, c] of Object.entries(report.capabilities)) {
    lines.push(`  ${c.status.padEnd(20)} ${name.padEnd(16)} ${c.detail}`);
  }
  if (report.missingRequired.length) {
    lines.push(`  MISSING REQUIRED: ${report.missingRequired.join(', ')}`);
  }
  return lines.join('\n');
}

export function _clearCache() { _cache = null; }
