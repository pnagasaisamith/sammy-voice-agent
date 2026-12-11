#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// clean-dist.mjs — Remove non-production artifacts from dist-sammy.
//
// Run AFTER prepare-dist.mjs and BEFORE electron-builder packages the app.
// Removes: source maps, TypeScript declarations, non-Windows ONNX binaries,
//          model cache, personal asset dirs, dev-only files.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';

const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist-sammy');

let removed = 0;

function rmGlob(dir, predicate) {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) {
      rmGlob(full, predicate);
    } else if (predicate(name, full)) {
      fs.unlinkSync(full);
      removed++;
    }
  }
}

function rmDir(dir) {
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
    removed++;
  }
}

// 1. Source maps — not needed at runtime
console.log('  🧹 Removing source maps...');
rmGlob(DIR, (n) => n.endsWith('.map'));

// 2. TypeScript declarations — Sammy V0 is pure JS at runtime
console.log('  🧹 Removing .d.ts files...');
rmGlob(DIR, (n) => n.endsWith('.d.ts') || n.endsWith('.d.mts') || n.endsWith('.d.cts'));

// 3. Non-Windows ONNX binaries (darwin + linux) — we only ship for Windows
const onnxNapi = path.join(DIR, 'node_modules', 'onnxruntime-node', 'bin', 'napi-v3');
if (fs.existsSync(onnxNapi)) {
  console.log('  🧹 Removing non-Windows ONNX binaries...');
  rmDir(path.join(onnxNapi, 'darwin'));
  rmDir(path.join(onnxNapi, 'linux'));
}

// 4. @xenova/transformers model cache — downloaded on first use
const xenovaCache = path.join(DIR, 'node_modules', '@xenova', 'transformers', '.cache');
if (fs.existsSync(xenovaCache)) {
  console.log('  🧹 Removing @xenova model cache...');
  rmDir(xenovaCache);
}

// 5. Personal asset directories
const logoDir = path.join(DIR, 'new sammy logo final blue');
if (fs.existsSync(logoDir)) {
  console.log('  🧹 Removing personal asset directory...');
  rmDir(logoDir);
}

// 6. Dev-only files
const devFiles = ['.env.example', '.gitignore', '.mcp.json', 'README.md', 'package-lock.json'];
for (const f of devFiles) {
  const full = path.join(DIR, f);
  if (fs.existsSync(full)) {
    fs.unlinkSync(full);
    removed++;
  }
}

// 7. Clean dist-sammy/package.json — remove fields electron-builder doesn't want
const pkgPath = path.join(DIR, 'package.json');
if (fs.existsSync(pkgPath)) {
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  let changed = false;
  for (const key of ['build', 'devDependencies', 'allowScripts']) {
    if (pkg[key]) { delete pkg[key]; changed = true; }
  }
  if (changed) {
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
    console.log('  🧹 Cleaned dist-sammy/package.json');
  }
}

console.log(`\n  ✅ dist-sammy cleaned — ${removed} items removed.`);

try {
  const sizeKB = parseInt(execSync(`du -sk "${DIR}"`, { encoding: 'utf8' }).trim().split('\t')[0], 10);
  console.log(`  📁 dist-sammy size: ~${Math.round(sizeKB / 1024)}MB\n`);
} catch { /* du not available on all platforms */ }
