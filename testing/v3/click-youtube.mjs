import { spawn } from 'child_process';
const p = spawn('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', ['--headless=new', '--remote-debugging-port=9333', '--user-data-dir=' + process.env.TEMP + '\\sammy-clicktest-prof', '--window-size=1280,900', '--mute-audio', 'https://www.youtube.com/results?search_query=lofi+study'], { stdio: 'ignore' });
await new Promise(r => setTimeout(r, 7000));
process.env.SAMMY_CDP_PORT = '9333';
const { clickWhatIMean } = await import('../../agent/v3/pointAt.js');
const { cdpEvaluate } = await import('../../agent/computer/cdpAutomation.js');
const { MAP_PAGE, parseRef, rank } = await import('../../agent/v3/pointAt.js'); const mm = await cdpEvaluate(MAP_PAGE); console.log('map', mm.items.length, rank(mm, parseRef('open the first video')).length);
for (const say of ['open the first video', 'click the top left icon']) {
  const t0 = Date.now(); const r = await clickWhatIMean(say);
  await new Promise(r => setTimeout(r, 1500));
  console.log(`${Date.now() - t0}ms "${say}" -> ${JSON.stringify(r)} | now: ${await cdpEvaluate('() => location.href')}`);
}
p.kill(); process.exit(0);


