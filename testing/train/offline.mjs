// Offline phrasing coverage: what the quick lane would do with each spoken command, decided without doing it.
// No browser, no PC action, no model call, no network: safe to run while the laptop is in use.
//   node testing/train/offline.mjs [category] [--fails]
// corpus-offline.json rows: { cat, lang, say, kind: "a|b" (accepted kinds), name: "regex" (checked against the app/site name) }.
// kind "brain" means the lane must NOT take it (a booking or order is the planner's job).
process.env.SAMMY_QUIET_WAKE = '1';
import fs from 'node:fs';
const { previewCommand } = await import('../../agent/v3/quick.js');
const rows = JSON.parse(fs.readFileSync(new URL('./corpus-offline.json', import.meta.url), 'utf8'));
const only = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : null;
const failsOnly = process.argv.includes('--fails');

const stats = new Map(); let bad = 0, total = 0;
const bump = (k, ok) => { const s = stats.get(k) || { n: 0, ok: 0 }; s.n++; if (ok) s.ok++; stats.set(k, s); };
for (const r of rows) {
  if (only && r.cat !== only) continue;
  let got; try { got = previewCommand(r.say); } catch (e) { got = { kind: 'ERROR', name: String(e.message).slice(0, 60) }; }
  const accepted = r.kind.split('|');
  const kindOk = accepted.includes(got.kind);
  const hay = `${got.name || ''} ${got.url || ''} ${got.query || ''}`.toLowerCase();
  const nameOk = !r.name || !kindOk || got.kind === 'brain' || got.kind === 'chain' || new RegExp(r.name, 'i').test(hay);
  const ok = kindOk && nameOk;
  total++; if (!ok) bad++;
  bump(r.cat, ok); bump(`${r.cat}/${r.lang}`, ok);
  if (!ok || !failsOnly && process.argv.includes('--all')) console.log(`${ok ? 'ok  ' : 'FAIL'} [${r.cat}/${r.lang}] ${JSON.stringify(r.say)} -> ${got.kind}${got.name ? ` (${got.name})` : ''}${got.why ? ` [${got.why}]` : ''}${got.url ? ` ${got.url.slice(0, 50)}` : ''}; wanted ${r.kind}${r.name ? ` ~ /${r.name}/` : ''}`);
}
console.log('');
for (const [k, s] of [...stats].sort()) if (!k.includes('/')) console.log(`${k.padEnd(12)} ${s.ok}/${s.n}  (${Math.round(100 * s.ok / s.n)}%)`);
console.log(`\n${total - bad}/${total} correct`);
process.exit(bad ? 1 : 0);
