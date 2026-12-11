// ─────────────────────────────────────────────────────────────────────────────
// core/atomicFile.js — ONE durable file write, used by everything that persists.
//
// ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
//
// Ten modules had independently written the same four lines:
//
//     const tmp = file + '.tmp';
//     fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
//     fs.renameSync(tmp, file);
//
// — uiStore, memoryManager, profile, permissions, auditLog, taskRuntime,
// installation, tokenVault, scenes, fileManagementEngine. Between them they
// hold OAuth tokens, standing permission grants, mission records, the audit
// log and every user preference.
//
// The pattern has two defects, and they were found by chasing a flaky test
// rather than by reading the code (scripts/mission-durability.test.mjs failed
// 3 runs out of 5, with 1, 0, 2, 7 and 0 failures — different assertions each
// time, which is the signature of corrupted state rather than a code change).
//
// ── DEFECT 1: A FIXED TEMP NAME. Proven, reproducible. ──────────────────────
//
// `file + '.tmp'` is the SAME path for every writer of that file. Sammy has
// several concurrent writers by construction: the chat request path, the
// device-dispatch poller (every 3s), the automation scheduler, and the
// background world-state and indexer ticks. Two of them writing one store
// interleave like this:
//
//     A: write tmp        B: write tmp (clobbers A's bytes)
//     A: rename tmp->file (publishes B's content as A's write)
//     B: rename tmp->file (ENOENT — the file it wrote is already gone)
//
// Measured (.audit/probe-atomicwrite.mjs): with two writers and 300 renames,
// one rename found its own temp file already renamed away. A write was
// silently lost. On tokenVault or permissions that is a security-relevant
// loss, not a cosmetic one.
//
// FIX: a temp name unique per process AND per call. Two writers can no longer
// share a scratch path, so neither can publish or destroy the other's bytes.
//
// ── DEFECT 2: renameSync CAN THROW ON WINDOWS. Observed, intermittent. ──────
//
// Rename-over-an-existing-file is not reliably atomic on Windows: a transient
// handle (antivirus, the search indexer, another Sammy process, a backup
// agent) makes it fail with EPERM/EBUSY/EACCES. Observed once during probing
// and NOT reproduced across 600 sequential writes, so it is recorded here as
// intermittent rather than as a reliable repro — but an intermittent write
// failure on the OAuth token store is not something to leave to luck.
//
// FIX: bounded retry with a short backoff. Deliberately NOT infinite — a
// genuinely unwritable location (permissions, full disk, read-only volume)
// must still surface as an error rather than hang. A caller that cannot
// persist needs to know.
//
// ── WHAT THIS DELIBERATELY DOES NOT DO ──────────────────────────────────────
//
// It does not swallow failures. Several call sites currently wrap writes in
// try/catch and continue; that is their decision to make and this layer must
// not make it for them by silently returning. A write that did not happen and
// reported success is the same false-success class the whole project is
// organised against, applied to disk.
// ─────────────────────────────────────────────────────────────────────────────

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);
const MAX_ATTEMPTS = 5;
const BACKOFF_MS = [0, 4, 12, 30, 60]; // total worst case ~106ms, then throw

let _seq = 0;

/** A scratch path no other writer can be using: pid + monotonic counter + entropy. */
function tempPathFor(file) {
  const unique = `${process.pid}.${++_seq}.${crypto.randomBytes(4).toString('hex')}`;
  return `${file}.${unique}.tmp`;
}

function sleepSync(ms) {
  if (ms <= 0) return;
  // Synchronous by necessity: all nine call sites are synchronous, and making
  // them async would change ordering guarantees each of them relies on.
  //
  // KNOWN LIMIT, established by a test that failed on it rather than by
  // reasoning: this BLOCKS THIS PROCESS'S EVENT LOOP. So the retry cannot
  // outlast a lock held by *this* process — an in-process handle released by a
  // timer will never get the chance to run.
  //
  // That is acceptable because it is not the real case. The handle that blocks
  // a rename in practice belongs to ANOTHER process (antivirus, the search
  // indexer, a backup agent, a second Sammy install), whose release does not
  // depend on our event loop at all. If a future call site needs to survive an
  // in-process lock, it needs an async writer, not a longer sleep here.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Write `text` to `file` atomically and durably.
 * Throws if the write genuinely cannot be completed.
 */
export function atomicWriteFileSync(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = tempPathFor(file);
  fs.writeFileSync(tmp, text, 'utf8');

  let lastErr = null;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      lastErr = e;
      if (!RETRYABLE.has(e.code)) break;
      sleepSync(BACKOFF_MS[attempt] ?? 60);
    }
  }
  // Never leave a scratch file behind — a directory slowly filling with
  // orphaned .tmp files is its own bug, and one of them could later be
  // mistaken for real data by a directory scan.
  try { fs.unlinkSync(tmp); } catch { /* already gone */ }
  throw lastErr;
}

/** The JSON form every current call site actually wants. */
export function atomicWriteJsonSync(file, obj, { pretty = true } = {}) {
  atomicWriteFileSync(file, JSON.stringify(obj, null, pretty ? 2 : 0));
}

/** Verification only — lets a test assert temp paths are genuinely unique. */
export function _tempPathFor(file) { return tempPathFor(file); }
