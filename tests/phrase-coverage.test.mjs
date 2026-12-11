import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
process.env.SAMMY_QUIET_WAKE = '1';
const { previewCommand } = await import('../agent/v3/quick.js');
const rows = JSON.parse(fs.readFileSync(new URL('../testing/train/corpus-offline.json', import.meta.url), 'utf8'));

// Spoken commands in English, Telugu and Hindi: what the quick lane does with each (decided, not run). A booking or an order
// must never be taken by a quick rule: it is the planner's job, and the payment step is the user's.
for (const cat of [...new Set(rows.map((r) => r.cat))]) {
  test(`phrasing coverage: ${cat}`, () => {
    const bad = [];
    for (const r of rows.filter((x) => x.cat === cat)) {
      const got = previewCommand(r.say);
      const kindOk = r.kind.split('|').includes(got.kind);
      const hay = `${got.name || ''} ${got.url || ''} ${got.query || ''}`.toLowerCase();
      const nameOk = !r.name || !kindOk || got.kind === 'brain' || got.kind === 'chain' || new RegExp(r.name, 'i').test(hay);
      if (!kindOk || !nameOk) bad.push(`${JSON.stringify(r.say)} -> ${got.kind} ${got.name || ''} (wanted ${r.kind} ${r.name})`);
    }
    assert.deepEqual(bad, []);
  });
}
