// scripts/repo-graph.mjs — mechanical repository reachability analysis.
// Builds the real import graph from source and reports which runtime modules
// are actually reachable from the production entry points. Evidence, not
// assumption: "the file exists" and "the file runs" are different claims.
import { readFileSync, readdirSync, statSync, existsSync, writeFileSync } from 'fs';
import path from 'path';

const ROOT = process.cwd();
const RUNTIME_DIRS = ['agent', 'core', 'live', 'connectors', 'memory', 'guardian', 'automation', 'insights', 'voice', 'notion', 'utils', 'testing'];
const ENTRY_POINTS = ['server.js', 'index.js'];
const EXCLUDE = /node_modules|dist-sammy|memory-backup|[\\/]build[\\/]|[\\/]release[\\/]/;

function walk(dir, out = []) {
  let entries;
  try { entries = readdirSync(dir); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e);
    if (EXCLUDE.test(full)) continue;
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) walk(full, out);
    else if (/\.(js|mjs)$/.test(e)) out.push(path.relative(ROOT, full).replace(/\\/g, '/'));
  }
  return out;
}

const allFiles = [];
for (const d of RUNTIME_DIRS) walk(path.join(ROOT, d), allFiles);
for (const e of ENTRY_POINTS) if (existsSync(path.join(ROOT, e))) allFiles.push(e);

// Parse static + dynamic imports.
const IMPORT_RE = /(?:^|\s)import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
const DYNAMIC_RE = /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const REQUIRE_RE = /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

function resolveSpec(fromFile, spec) {
  if (!spec.startsWith('.')) return null; // package import
  const base = path.dirname(path.join(ROOT, fromFile));
  let p = path.resolve(base, spec);
  const cands = [p, p + '.js', p + '.mjs', path.join(p, 'index.js')];
  for (const c of cands) {
    try { if (statSync(c).isFile()) return path.relative(ROOT, c).replace(/\\/g, '/'); } catch { /* next */ }
  }
  return null;
}

const graph = new Map();   // file -> Set(importedFiles)
const importers = new Map(); // file -> Set(filesThatImportIt)
for (const f of allFiles) {
  let src = '';
  try { src = readFileSync(path.join(ROOT, f), 'utf8'); } catch { continue; }
  const deps = new Set();
  for (const re of [IMPORT_RE, DYNAMIC_RE, REQUIRE_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(src))) {
      const r = resolveSpec(f, m[1]);
      if (r) deps.add(r);
    }
  }
  graph.set(f, deps);
  for (const d of deps) {
    if (!importers.has(d)) importers.set(d, new Set());
    importers.get(d).add(f);
  }
}

// Reachability from production entry points.
const reachable = new Set();
const queue = ENTRY_POINTS.filter((e) => existsSync(path.join(ROOT, e)));
while (queue.length) {
  const cur = queue.shift();
  if (reachable.has(cur)) continue;
  reachable.add(cur);
  for (const d of graph.get(cur) || []) if (!reachable.has(d)) queue.push(d);
}

const runtimeFiles = allFiles.filter((f) => !ENTRY_POINTS.includes(f));
const unreachable = runtimeFiles.filter((f) => !reachable.has(f));
const reachableCount = runtimeFiles.length - unreachable.length;

// Fan-in ranking: which modules are most depended upon (architectural hubs).
const fanIn = [...importers.entries()]
  .map(([f, s]) => ({ file: f, importers: s.size }))
  .filter((x) => !EXCLUDE.test(x.file))
  .sort((a, b) => b.importers - a.importers);

// Fan-out: which modules import the most (god objects).
const fanOut = [...graph.entries()]
  .map(([f, s]) => ({ file: f, imports: s.size }))
  .sort((a, b) => b.imports - a.imports);

const report = {
  generatedAt: new Date().toISOString(),
  entryPoints: ENTRY_POINTS.filter((e) => existsSync(path.join(ROOT, e))),
  totals: { runtimeModules: runtimeFiles.length, reachable: reachableCount, unreachable: unreachable.length },
  unreachable,
  topFanIn: fanIn.slice(0, 20),
  topFanOut: fanOut.slice(0, 20),
};

writeFileSync(path.join(ROOT, 'reports/repo-graph.json'), JSON.stringify(report, null, 2));

console.log(`RUNTIME MODULES: ${runtimeFiles.length}`);
console.log(`REACHABLE from ${report.entryPoints.join(', ')}: ${reachableCount}`);
console.log(`UNREACHABLE: ${unreachable.length}`);
console.log('\n--- UNREACHABLE MODULES (candidates: dead / test-only / orphaned) ---');
for (const u of unreachable) console.log('  ' + u);
console.log('\n--- TOP FAN-IN (architectural hubs) ---');
for (const x of fanIn.slice(0, 12)) console.log(`  ${x.importers}  <- ${x.file}`);
console.log('\n--- TOP FAN-OUT (god objects) ---');
for (const x of fanOut.slice(0, 12)) console.log(`  ${x.imports}  -> ${x.file}`);
console.log('\nWrote reports/repo-graph.json');
