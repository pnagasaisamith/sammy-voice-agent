// ─────────────────────────────────────────────────────────────────────────────
// copy-deps-for-dist.mjs — runs right after prepare-dist.mjs, as the second
// half of the predist:win step. prepare-dist.mjs deliberately never copies
// node_modules (it's not personal data, but it's also not something that
// script's own "personal data leak scan" needs to walk — copying thousands of
// third-party files there would only slow that scan down for no safety
// benefit). electron-builder needs dist-sammy/ to be a real, runnable app
// with its own dependencies present, so this copies node_modules straight
// from the already-installed root copy — no network call, no reinstall,
// just a file copy of what's already verified working.
//
// ── THE SHIPPED BUILD WAS BROKEN IN THREE LAYERS (found + fixed 2026-08-25) ──
//
// The symptom every build produced on boot:
//     [rag] Local engine failed to start: Cannot find module …/dist/src/rag/runtime.js
//     [rag] ❌ Local RAG unavailable: init_failed
//
// It had been recorded as an EXTERNAL blocker owned by the RAG stream. It was
// not. All three layers were on SAMMY's side, and the RAG contract was correct
// throughout:
//
//   1. LAYOUT. prepare-dist.mjs flattened `../sammy-rag/dist/src/*` to the
//      package root while copying sammy-rag's package.json verbatim — whose
//      export map points at `./dist/src/…`. Node resolved the map to a path the
//      flattening had removed. (Fixed in prepare-dist.mjs.)
//
//   2. BUILD ORDER — this file. It did `rmSync(dist-sammy/node_modules)` and
//      then copied the ROOT node_modules over the top, DESTROYING the sammy-rag
//      package step 1 had just written. Worse, the root's `node_modules/sammy-rag`
//      is a SYMLINK to an absolute developer path (`C:\Projects\sammy-rag`,
//      because package.json declares `"sammy-rag": "file:../sammy-rag"`), and
//      fs.cpSync copies symlinks AS symlinks by default. So every shipped
//      installer contained a link to a directory that exists on exactly one
//      machine on earth.
//
//   3. TRANSITIVE DEPS. sammy-rag declares 24 production dependencies (pino,
//      cheerio, jsdom, tiktoken, …). Nothing ever copied them, so even a
//      correctly-laid-out package could not load.
//
// Why this went unnoticed: scripts/dist-integrity.test.mjs runs ONLY
// prepare-dist.mjs. The real build is `prepare-dist && copy-deps-for-dist`, so
// the test validated a tree that is not the tree that ships. That gap is closed
// in the test as part of the same change.
// ─────────────────────────────────────────────────────────────────────────────
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'node_modules');
const DEST = path.join(ROOT, 'dist-sammy', 'node_modules');
const RAG_ROOT = path.resolve(ROOT, '..', 'sammy-rag');

if (!fs.existsSync(SRC)) {
  console.error('FATAL: root node_modules not found — run npm install first.');
  process.exit(1);
}

// ── 1. Preserve whatever prepare-dist.mjs vendored before wiping ────────────
// Only sammy-rag today, but written generally: anything prepare-dist puts into
// node_modules is there deliberately and must survive this step.
const VENDORED = ['sammy-rag'];
const stash = path.join(ROOT, 'dist-sammy', '.vendored-tmp');
fs.rmSync(stash, { recursive: true, force: true });
const preserved = [];
for (const name of VENDORED) {
  const from = path.join(DEST, name);
  if (fs.existsSync(from)) {
    fs.mkdirSync(stash, { recursive: true });
    fs.cpSync(from, path.join(stash, name), { recursive: true });
    preserved.push(name);
  }
}

fs.rmSync(DEST, { recursive: true, force: true });

// ── 2. Copy the root deps, but NEVER the file:-dependency symlink ───────────
// `dereference` is deliberately false for everything else (a real npm tree can
// contain legitimate internal links), so the file: link is excluded by name.
//
// BUILD TOOLING MUST NOT SHIP. Measured while fixing the RAG packaging: the
// shipped tree carried `electron` (254MB) and `app-builder-bin` (207MB) —
// 461MB of tooling that builds the installer and has no role inside it.
// electron-builder supplies the Electron runtime to the packaged app itself;
// a copy of Electron *inside* the app payload is pure dead weight, and
// app-builder-bin is electron-builder's own vendored binaries.
//
// Named explicitly rather than derived from devDependencies, because the
// expensive ones (app-builder-bin, 7zip-bin) are TRANSITIVE deps of
// electron-builder and would survive a naive devDependency filter. The
// shipped artifact is booted for real by scripts/dist-integrity.test.mjs, so
// removing something the app actually needs fails loudly rather than silently.
const BUILD_ONLY = new Set([
  'electron', 'electron-builder', 'app-builder-bin', 'app-builder-lib',
  'dmg-builder', '7zip-bin', 'electron-publish', 'png-to-ico',
  'builder-util', 'builder-util-runtime',
  // Sammy's own build inputs. `typescript` and `@types/*` are compiler and
  // type-declaration packages: nothing loads them at runtime, and
  // dist-integrity's "no dev-only tooling" assertion flags them by name.
  'typescript', '@types',
]);

// ── RUNTIME-UNUSED HEAVYWEIGHTS (2026-08-25) ─────────────────────────────────
// `onnxruntime-web` is the BROWSER build of ONNX Runtime (65MB). It appears in
// the tree only because @xenova/transformers declares it for bundlers; in Node
// the library loads `onnxruntime-node` exclusively. Proven, not assumed:
// with this package physically removed from node_modules, createRAGRuntime()
// loaded Xenova/bge-small-en-v1.5 ("Embedding model ready") and completed a
// real ingest+retrieve round-trip through the exact desktop entry point Sammy
// imports (sammy-rag/rag/runtime.js). dist-integrity boots the shipped tree,
// so a future transformers version that starts needing it here fails loudly
// instead of shipping a silently broken artifact.
const NOT_SHIPPED = new Set([
  'onnxruntime-web',
  // Dead dependency chain (2026-08-25): NOTHING in the shipped source imports
  // pdf-parse (RAG ingestion uses sammy-rag's unpdf path). pdfjs-dist exists
  // only as pdf-parse's dependency, and @napi-rs/canvas(+its platform binary)
  // only as pdf-parse/pdfjs-dist's rendering backend — together 90MB of
  // never-loaded bytes in every installer. Verified by import grep over every
  // shipped directory plus a reverse-dependency walk of the bundled tree:
  // the only consumers of each are the other members of this list. Remove
  // 'pdf-parse' from package.json dependencies when convenient; until then it
  // is excluded here so the artifact does not carry what nothing loads.
  'pdf-parse', 'pdfjs-dist', '@napi-rs',
]);

// A vendored package's OWN sample .env must not ship. Harmless in content
// (natural/.env carries POSTGRES_PASSWORD=password), but dist-integrity
// asserts that NO .env reaches a user's disk, and that assertion is worth
// keeping absolute rather than teaching it exceptions — a rule with a
// growing allowlist is the denylist mistake this build already made once.
// Both separators: fs.cpSync hands this NATIVE paths, which on Windows use
// backslashes, so a forward-slash-only class silently matches nothing.
const shipFilter = (src) => !/[\\/]\.env$/.test(src);

fs.mkdirSync(DEST, { recursive: true });
let copiedTop = 0, skippedLinks = [], skippedBuild = [];
for (const name of fs.readdirSync(SRC)) {
  const from = path.join(SRC, name);
  let st;
  try { st = fs.lstatSync(from); } catch { continue; }
  if (st.isSymbolicLink() && VENDORED.includes(name)) { skippedLinks.push(name); continue; }
  if (BUILD_ONLY.has(name)) { skippedBuild.push(name); continue; }
  if (NOT_SHIPPED.has(name)) { skippedBuild.push(name); continue; }
  fs.cpSync(from, path.join(DEST, name), { recursive: true, verbatimSymlinks: false, filter: shipFilter });
  copiedTop++;
}
if (skippedBuild.length) console.log(`  excluded build-only tooling: ${skippedBuild.join(', ')}`);
console.log(`copied ${copiedTop} package(s) into dist-sammy/node_modules/`);
if (skippedLinks.length) console.log(`  skipped developer symlink(s): ${skippedLinks.join(', ')} (vendored as real files instead)`);

// ── 3. Restore the vendored packages ────────────────────────────────────────
for (const name of preserved) {
  fs.rmSync(path.join(DEST, name), { recursive: true, force: true });
  fs.cpSync(path.join(stash, name), path.join(DEST, name), { recursive: true });
  console.log(`  restored vendored package: ${name}`);
}
fs.rmSync(stash, { recursive: true, force: true });

// ── 4. Vendor sammy-rag's OWN dependencies ──────────────────────────────────
// Nested rather than hoisted, on purpose: nesting cannot introduce a version
// conflict with a package Sammy already ships at a different version, and Node
// resolves nested first. The cost is duplication of anything both need, which
// is a real size cost and is reported below rather than hidden.
const ragDest = path.join(DEST, 'sammy-rag');
if (fs.existsSync(ragDest)) {
  let ragDeps = [];
  try { ragDeps = Object.keys(JSON.parse(fs.readFileSync(path.join(RAG_ROOT, 'package.json'), 'utf8')).dependencies || {}); }
  catch { /* no package.json — nothing to vendor */ }

  const ragSrcNm = path.join(RAG_ROOT, 'node_modules');
  const ragDestNm = path.join(ragDest, 'node_modules');

  // COPY THE WHOLE RESOLVED TREE, not just the declared dependencies.
  //
  // The first attempt vendored only the 24 packages sammy-rag DECLARES, and the
  // build then failed one level deeper: `pino` was present but
  // `pino-std-serializers` — pino's own dependency — was not. Walking the
  // dependency graph by hand means re-implementing npm's resolver and getting
  // it wrong at some depth; npm has already computed the correct closure and
  // written it to disk. Copy that.
  //
  // Nested rather than hoisted, deliberately: nesting cannot collide with a
  // different version of the same package at Sammy's top level, and Node
  // resolves nested first. The cost is duplication of anything both projects
  // use, which is a real size cost — measured and printed below rather than
  // hidden, because a 250MB+ installer is itself a launch consideration.
  if (!fs.existsSync(ragSrcNm)) {
    console.warn(`  ⚠️  ${ragSrcNm} does not exist — run npm install in ../sammy-rag.`);
    console.warn('      The shipped build will fail to start its RAG engine.');
  } else {
    // NEST ONLY WHAT IS GENUINELY MISSING OR DIFFERENT.
    //
    // Copying the whole tree unconditionally was correct and unshippable: it
    // took dist-sammy from 259MB to **1.8GB**, because both projects depend on
    // onnxruntime-node and @xenova/transformers (~160MB together) and every
    // shared package was duplicated. The dist budget is 400MB.
    //
    // Node's resolver walks UP from a nested module, so a package that already
    // sits at the top level at the SAME version needs no copy at all. Only an
    // absent package, or one at a different version (a genuine conflict that
    // nesting exists to solve), has to be duplicated.
    const versionOf = (dir) => {
      try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version || null; }
      catch { return null; }
    };
    // sammy-rag's node_modules is its DEVELOPMENT tree — it contains the
    // compiler and the type packages it was built with. Those are build inputs,
    // not runtime dependencies, and shipping them is the same mistake as
    // shipping electron. Caught by dist-integrity's own "bundled dependencies
    // contain no dev-only tooling" assertion, which flagged @types and
    // typescript the first time this vendoring ran.
    const DEV_ONLY = /^(typescript|ts-node|tsx|vite|vitest|jest|mocha|chai|eslint|prettier|nodemon|rimraf|@esbuild\/|esbuild$|@vitest\/|@types\/)/;

    // ── NEST ONLY THE RUNTIME-REACHABLE PRODUCTION CLOSURE (2026-08-25) ──────
    //
    // The previous rule ("copy every package in sammy-rag's resolved tree,
    // minus DEV_ONLY") shipped 428MB of which the majority was never loadable
    // by the desktop app: sammy-rag's package.json declares the union of its
    // THREE runtimes (HTTP API server: express/helmet/multer/cors; CLI:
    // commander; desktop library: the rest), but SAMMY imports exactly one
    // entry point — `sammy-rag/rag/runtime.js`. Measured by walking that
    // entry's real import graph over dist/src: 53 modules, 9 external
    // packages. Everything else sat in users' installers as dead weight and
    // blew the 400MB artifact budget (835MB measured).
    //
    // The set is computed in two stages, both deterministic:
    //   1. ENTRY GRAPH — parse static/dynamic import specifiers out of the
    //      compiled files reachable from dist/src/rag/runtime.js; collect the
    //      bare package names they reference (Node builtins excluded).
    //   2. PROD CLOSURE — from those roots, walk `dependencies` (never
    //      devDependencies/peerDependencies) through the on-disk package.jsons
    //      of sammy-rag's own node_modules. This is npm's RESOLVED tree, so
    //      transitive deps like pino-std-serializers resolve correctly without
    //      re-implementing version resolution.
    //
    // A missed edge (a computed dynamic import specifier) cannot silently
    // ship a broken build: dist-integrity BOOTS this tree and fails on any
    // missing module — the same net that caught the original three-layer bug.
    const NODE_BUILTINS = new Set(['assert','async_hooks','buffer','child_process','cluster','constants','crypto','dgram','dns','domain','events','fs','http','http2','https','inspector','module','net','os','path','perf_hooks','process','punycode','querystring','readline','repl','stream','string_decoder','timers','tls','tty','url','util','v8','vm','worker_threads','zlib']);
    const ragDist = path.join(RAG_ROOT, 'dist');
    const entryFile = path.join(ragDist, 'src', 'rag', 'runtime.js');

    function resolveRelImport(fromFile, spec) {
      let p = path.resolve(path.dirname(fromFile), spec);
      if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
        for (const cand of [path.join(p, 'index.js')]) if (fs.existsSync(cand)) return cand;
        return null;
      }
      if (!p.endsWith('.js')) p += '.js';
      return fs.existsSync(p) ? p : null;
    }

    const entryExternals = new Set();
    const seenFiles = new Set();
    (function visit(f) {
      if (seenFiles.has(f) || !fs.existsSync(f)) return;
      seenFiles.add(f);
      let src = '';
      try { src = fs.readFileSync(f, 'utf8'); } catch { return; }
      // NOTE: the first alternative deliberately allows `{` in its prefix —
      // `import { a, b } from 'x'` must match. Excluding braces here silently
      // matched almost nothing (found by dry-running this exact script: 6 of
      // 53 reachable files, 1 external package).
      const re = /(?:import|export)\s[^;'"]*?from\s*['"]([^'"]+)['"]|import\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
      let m;
      while ((m = re.exec(src))) {
        const spec = m[1] || m[2] || m[3];
        if (!spec) continue;
        if (spec.startsWith('.')) {
          const r = resolveRelImport(f, spec);
          if (r) visit(r);
        } else {
          const parts = spec.split('/');
          const name = parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
          if (!NODE_BUILTINS.has(name)) entryExternals.add(name);
        }
      }
    })(entryFile);

    // Stage 2: production dependency closure over the resolved tree.
    const prodClosure = new Set();
    const closeFrom = (name) => {
      if (prodClosure.has(name)) return;
      const pj = path.join(ragSrcNm, name, 'package.json');
      if (!fs.existsSync(pj)) return; // not installed — resolver will surface it at boot if genuinely needed
      prodClosure.add(name);
      let deps = {};
      try { deps = JSON.parse(fs.readFileSync(pj, 'utf8')).dependencies || {}; } catch { /* unreadable — treat as leaf */ }
      for (const dep of Object.keys(deps)) closeFrom(dep);
    };
    for (const ext of entryExternals) closeFrom(ext);

    const entries = [...prodClosure].filter((rel) => !DEV_ONLY.test(rel));

    let nested = 0, shared = 0;
    for (const rel of entries) {
      // NOT_SHIPPED is absolute — a package excluded from the top level must
      // not sneak back in through the nested sammy-rag tree (onnxruntime-web
      // exists there too, and without this check the version-equality skip
      // would nest it fresh the moment the top-level copy excludes it).
      if (NOT_SHIPPED.has(rel) || NOT_SHIPPED.has(rel.split('/')[0])) continue;
      const from = path.join(ragSrcNm, rel);
      const top = path.join(DEST, rel);
      if (fs.existsSync(top) && versionOf(top) === versionOf(from)) { shared++; continue; }
      fs.mkdirSync(path.dirname(path.join(ragDestNm, rel)), { recursive: true });
      fs.cpSync(from, path.join(ragDestNm, rel), { recursive: true, verbatimSymlinks: false, filter: shipFilter });
      nested++;
    }
    console.log(`  vendored sammy-rag deps: ${nested} nested, ${shared} shared with the top level (${ragDeps.length} declared, ${entries.length} in its resolved tree)`);
  }
}

// electron-builder refuses to run when a "build" config exists in the
// packaged app's OWN package.json (its own rule: that config belongs only
// in the development package.json at the root, never duplicated into the
// app it's packaging) — prepare-dist.mjs copies package.json verbatim
// (correctly, it has no reason to know about electron-builder specifics),
// so this strips just that one key from the copied file, nothing else.
const distPkgPath = path.join(ROOT, 'dist-sammy', 'package.json');
const distPkg = JSON.parse(fs.readFileSync(distPkgPath, 'utf8'));
delete distPkg.build;
delete distPkg.devDependencies; // build-only tooling (electron-builder itself etc.) — not runtime deps of the shipped app
// `"sammy-rag": "file:../sammy-rag"` is a DEVELOPER path. It is vendored as
// real files above, so leaving the file: spec in the shipped manifest would
// only invite a future `npm install` inside the app to try to resolve a
// directory that does not exist on the user's machine.
if (distPkg.dependencies?.['sammy-rag']?.startsWith?.('file:')) {
  distPkg.dependencies['sammy-rag'] = '*';
}
fs.writeFileSync(distPkgPath, JSON.stringify(distPkg, null, 2));
console.log('stripped build config + devDependencies from dist-sammy/package.json');
