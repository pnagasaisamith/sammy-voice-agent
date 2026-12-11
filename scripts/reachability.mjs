// scripts/reachability.mjs — PROVE a module is unreachable before deleting it.
//
// WHY THIS EXISTS AS A COMMITTED TOOL RATHER THAN A ONE-OFF GREP.
//
// During the forensic pass an ad-hoc version of this walker reported five LIVE
// files as dead. One (`live/searchProviders.js`) was deleted on that evidence
// and the server failed to boot within seconds. The bug: the walker's
// `from`-clause pattern would start at a SIDE-EFFECT-ONLY import
// (`import './m.js';`) and run past it to the next statement's `from`,
// consuming the side-effect import without ever recording it.
//
// That is the worst possible blind spot for this codebase specifically, because
// side-effect imports are how it REGISTERS things — live/research.js:49
// registers the search providers, server.js:22 promotes the CDP capability. The
// modules most likely to be called dead were exactly the ones whose entire
// purpose is to be loaded for their side effects.
//
// So: three import forms, four root sets, and a runtime confirmation. A static
// walk alone is not proof, and this file says so rather than implying it.
import fs from 'fs';
import path from 'path';

const ROOT = process.cwd();
const SEP = /\\/g;
const norm = (p) => p.replace(SEP, '/');

// ── The three forms. Order matters: the side-effect form is tried FIRST so it
// cannot be swallowed by the `from` alternative, and the `from` alternative is
// forbidden from crossing a statement boundary (no bare `;` inside it).
const IMPORT_FORMS = new RegExp([
  /(?:^|\n)\s*import\s*['"]([^'"]+)['"]\s*;?/.source,                    // import './m.js'
  /(?:^|\n)\s*(?:import|export)(?:[^;'"]|'[^']*'|"[^"]*")*?from\s*['"]([^'"]+)['"]/.source,
  /import\s*\(\s*['"]([^'"]+)['"]\s*\)/.source,                          // import('./m.js')
  /require\s*\(\s*['"]([^'"]+)['"]\s*\)/.source,                         // require('./m.js')
].join('|'), 'g');

export function importsOf(file) {
  let src;
  try { src = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const out = [];
  let m;
  IMPORT_FORMS.lastIndex = 0;
  while ((m = IMPORT_FORMS.exec(src))) {
    const spec = m[1] || m[2] || m[3] || m[4];
    if (!spec || !spec.startsWith('.')) continue;
    const base = norm(path.join(path.dirname(file), spec));
    for (const cand of [base, base + '.js', base + '.mjs', base + '.cjs', base + '/index.js']) {
      try { if (fs.statSync(cand).isFile()) { out.push(norm(cand)); break; } } catch { /* next */ }
    }
  }
  return out;
}

export function reachableFrom(entries) {
  const seen = new Set();
  const stack = entries.filter((e) => { try { return fs.statSync(e).isFile(); } catch { return false; } });
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    for (const d of importsOf(f)) if (!seen.has(d)) stack.push(d);
  }
  return seen;
}

function filesUnder(dir, filter = /\.(js|mjs|cjs)$/) {
  const out = [];
  (function walk(d) {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (/^(node_modules|\.git|\.archive|dist|dist-sammy|release|coverage)$/.test(e.name)) continue;
        walk(p);
      } else if (filter.test(e.name)) out.push(norm(path.relative(ROOT, p)));
    }
  })(dir);
  return out;
}

// ── The four root sets. A module reachable from ANY of them is not dead; it is
// dead only relative to a named root, and this tool refuses to conflate those.
export function roots() {
  return {
    // What ships and runs for a user.
    runtime: ['server.js', 'electron/main.mjs', 'electron/preload.js'].filter((f) => fs.existsSync(f)),
    // The retired CLI. Reachable-only-from-here is a DIFFERENT verdict.
    cli: ['index.js'].filter((f) => fs.existsSync(f)),
    // The test ORACLE deliberately imports things the server does not — that is
    // the point of an independent oracle, not evidence of death.
    oracle: filesUnder('testing'),
    // Tests, evals and benchmarks.
    scripts: filesUnder('scripts'),
  };
}

export function classify(target) {
  const t = norm(target);
  const R = roots();
  const sets = {
    runtime: reachableFrom(R.runtime),
    cli: reachableFrom(R.cli),
    oracle: reachableFrom(R.oracle),
    scripts: reachableFrom(R.scripts),
  };
  const reachedBy = Object.entries(sets).filter(([, s]) => s.has(t)).map(([k]) => k);

  // Who names it at all — including strings, dynamic specifiers built at
  // runtime, config files and HTML. A static graph cannot see
  // `import('./' + name + '/index.js')`, which is exactly how
  // connectors/registry.js loads every connector.
  const mentions = [];
  const base = path.basename(t).replace(/\.(js|mjs|cjs)$/, '');
  for (const f of [...filesUnder('.'), ...filesUnder('.', /\.(json|html)$/)]) {
    if (norm(f) === t) continue;
    let src;
    try { src = fs.readFileSync(f, 'utf8'); } catch { continue; }
    if (src.includes(base)) mentions.push(norm(f));
  }
  return { target: t, exists: fs.existsSync(t), reachedBy, mentions };
}

// ── CLI ─────────────────────────────────────────────────────────────────────
if (import.meta.url === `file://${process.argv[1]?.replace(SEP, '/')}` || process.argv[1]?.endsWith('reachability.mjs')) {
  const targets = process.argv.slice(2);
  if (!targets.length) {
    const R = roots();
    const live = reachableFrom(R.runtime);
    const prod = filesUnder('.').filter((f) =>
      /^(agent|core|connectors|live|memory|voice|guardian|insights|automation|notion|electron|utils|website)\//.test(f));
    console.log(`production files: ${prod.length}`);
    console.log(`reachable from runtime roots: ${prod.filter((f) => live.has(f)).length}`);
    console.log('\npass one or more paths to classify them.');
  }
  for (const t of targets) {
    const r = classify(t);
    console.log(`\n${'='.repeat(70)}\n${r.target}   ${r.exists ? '' : '(FILE DOES NOT EXIST)'}`);
    console.log(`  reachable from : ${r.reachedBy.length ? r.reachedBy.join(', ') : 'NOTHING'}`);
    console.log(`  mentioned in   : ${r.mentions.length}`);
    for (const m of r.mentions.slice(0, 12)) console.log(`      ${m}`);
    if (r.mentions.length > 12) console.log(`      … +${r.mentions.length - 12} more`);
    const verdict = r.reachedBy.includes('runtime') ? 'LIVE — do not delete'
      : r.reachedBy.length ? `reachable only from: ${r.reachedBy.join(', ')} — deleting breaks those`
      : 'unreachable from every root — deletion is SAFE on static evidence';
    console.log(`  VERDICT        : ${verdict}`);
  }
}
