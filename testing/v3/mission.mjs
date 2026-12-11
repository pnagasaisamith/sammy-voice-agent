// Run one real mission against a running server and print what happened.
//   node testing/v3/mission.mjs "play Channa Mereya on YouTube"
const goal = process.argv.slice(2).join(' ');
const base = process.env.SAMMY_URL || 'http://localhost:8787';
const res = await fetch(`${base}/api/v3/mission`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ goal }) });
const text = await res.text();
const evs = text.split('\n\n').map((b) => b.split('\n').find((l) => l.startsWith('data: '))).filter(Boolean).map((l) => { try { return JSON.parse(l.slice(6)); } catch { return null; } }).filter(Boolean);
for (const e of evs) if (e.type === 'step_finished') console.log(`  ${e.step}. ${e.tool} ${JSON.stringify(e.args || {}).slice(0, 90)} -> ${e.status}${e.evidence ? ' | ' + String(e.evidence).slice(0, 100) : ''}`);
const done = evs.find((e) => e.type === 'done') || evs.find((e) => e.type === 'mission_finished');
console.log('SUCCEEDED:', done?.succeeded ?? done?.report?.succeeded, '| STATE:', done?.state);
console.log('SUMMARY:', done?.report?.summary);
if (done?.report?.notConfirmed) console.log('NOT CONFIRMED:', JSON.stringify(done.report.notConfirmed));
if (done?.report?.playbackVerified) console.log('PLAYBACK VERIFIED');
