import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const testsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'tests');
const testFiles = [];

function collectTests(directory) {
  for (const entry of readdirSync(directory)) {
    const file = path.join(directory, entry);
    if (statSync(file).isDirectory()) collectTests(file);
    else if (/\.test\.(?:js|mjs|cjs)$/.test(entry)) testFiles.push(file);
  }
}

try {
  collectTests(testsRoot);
} catch (error) {
  console.error(`Could not discover project tests under ${testsRoot}: ${error.message}`);
  process.exitCode = 1;
}

if (process.exitCode !== 1) {
  if (!testFiles.length) {
    console.error(`No project test files found under ${testsRoot}.`);
    process.exitCode = 1;
  } else {
    testFiles.sort();
    const result = spawnSync(process.execPath, ['--test', ...testFiles], { stdio: 'inherit' });
    if (result.error) {
      console.error(`Could not start the Node.js test runner: ${result.error.message}`);
      process.exitCode = 1;
    } else {
      process.exitCode = result.status ?? 1;
    }
  }
}
