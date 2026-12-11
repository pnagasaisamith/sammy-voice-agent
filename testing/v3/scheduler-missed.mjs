import * as S from '../../agent/v3/scheduler.js';
const K = 'sched-selftest'; let ran = 0; const run = async () => { ran++; return { succeeded: true, summary: 'ran' }; };
const at = new Date(Date.now() + 3600e3).toISOString();
const a = await S.addJob(K, { goal: 'late-within-grace', kind: 'once', at });
const b = await S.addJob(K, { goal: 'way-too-late', kind: 'once', at: new Date(Date.now() + 3601e3).toISOString() });
const c = await S.addJob(K, { goal: 'daily-missed-then-next', kind: 'daily', time: '03:00' });
// 2 h after the due time of a and b's grace is 12 h: simulate "Sammy was off", now = due + 2h  -> a runs late
let f = await S.tick(K, run, new Date(Date.now() + 3 * 3600e3));
console.log('within grace  :', f.filter(x => x.job.id === a.id || x.job.id === b.id).map(x => `${x.job.goal} -> ${x.rec.result}${x.rec.late ? ' (late)' : ''}`).join(' | '), '| runs:', ran);
// again immediately: nothing may run twice
const before = ran; await S.tick(K, run, new Date(Date.now() + 3 * 3600e3)); console.log('second tick ran nothing new:', ran === before);
// now a job a full day+ late: missed, not run
const d = await S.addJob(K, { goal: 'off-all-night', kind: 'once', at: new Date(Date.now() + 3600e3).toISOString() });
const r0 = ran; f = await S.tick(K, run, new Date(Date.now() + 30 * 3600e3));
console.log('30h late      :', f.filter(x => x.job.id === d.id).map(x => `${x.job.goal} -> ${x.rec.result}: ${x.rec.summary}`).join(' | '), '| ran:', ran - r0);
const dm = f.find(x => x.job.id === c.id); console.log('daily missed  :', dm ? `${dm.rec.result}, next=${dm.job.next}` : '(not due)');
for (const j of await S.listJobs(K)) await S.removeJob(K, j.id);
process.exit(0);
