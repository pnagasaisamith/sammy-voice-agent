// ── Test/production data isolation — THE single seam every file-backed store ─
// (memoryManager, profile, installation, recall, uiStore, sessionState,
// sessionLogger) resolves its path through. Exists because a Tier 1 test run
// once wrote directly into the real memory/ directory (an overwritten profile
// field, restored immediately, but it should have been structurally
// impossible). This module makes it structurally impossible going forward.
//
// SAMMY_ENV=test requires SAMMY_DATA_DIR to point at an isolated directory.
// If the resolved test directory is (or contains, or is contained by) the
// real production memory/ directory, this throws immediately — the process
// that imported it never gets far enough to touch a single file.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dir, '..');
export const PRODUCTION_MEMORY_DIR = path.resolve(path.join(REPO_ROOT, 'memory'));

let _resolved = null;

export function isTestEnv() {
  return process.env.SAMMY_ENV === 'test';
}

function overlaps(a, b) {
  return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
}

export function resolveMemoryDir() {
  if (_resolved) return _resolved;

  if (isTestEnv()) {
    const dataDir = process.env.SAMMY_DATA_DIR;
    if (!dataDir) {
      throw new Error(
        'FATAL: SAMMY_ENV=test requires SAMMY_DATA_DIR to be set to an isolated ' +
        'temporary directory. Refusing to guess a path — that is exactly how a ' +
        'test run could end up touching real data.'
      );
    }
    const resolved = path.resolve(dataDir);
    if (overlaps(resolved, PRODUCTION_MEMORY_DIR)) {
      throw new Error(
        `FATAL: SAMMY_ENV=test resolved data dir "${resolved}" overlaps the real ` +
        `production memory directory "${PRODUCTION_MEMORY_DIR}". Aborting before ` +
        'touching anything. Point SAMMY_DATA_DIR at a directory completely ' +
        'outside the repo (e.g. an OS temp dir).'
      );
    }
    fs.mkdirSync(resolved, { recursive: true });
    _resolved = resolved;
    return _resolved;
  }

  // Non-test: SAMMY_DATA_DIR may still be used deliberately (e.g. a second
  // local installation on the same machine) — allowed, just not required.
  _resolved = process.env.SAMMY_DATA_DIR
    ? path.resolve(process.env.SAMMY_DATA_DIR)
    : PRODUCTION_MEMORY_DIR;
  return _resolved;
}
