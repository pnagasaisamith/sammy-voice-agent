import { spawn } from 'child_process';
const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const prof = process.env.TEMP + '\\sammy-clicktest-prof';
const p = spawn(chrome, ['--headless=new', '--remote-debugging-port=9333', '--user-data-dir=' + prof, '--window-size=1200,800', 'file:///' + process.argv[2].replace(/\\/g, '/')], { stdio: 'ignore' });
await new Promise(r => setTimeout(r, 2500));
process.env.SAMMY_CDP_PORT = '9333';
const { clickWhatIMean } = await import('../../agent/v3/pointAt.js');
const { cdpEvaluate } = await import('../../agent/computer/cdpAutomation.js');
const cases = [
  ['click the top left icon', 'menu'], ['click the search icon on the right', 'search'], ['press the red button', 'subscribe'],
  ['press the blue button', 'ASK'], ['2', 'share'], ['click the third option', 'option three'], ['open the second option', 'option two'],
  ['check the agree box', 'agree true'], ['click settings', 'settings'], ['click the purple button', 'NONE'],
];
let pass = 0;
for (const [say, want] of cases) {
  const t0 = Date.now();
  const r = await clickWhatIMean(say);
  const out = await cdpEvaluate(`() => document.getElementById('out').textContent`);
  const got = r.ask ? 'ASK' : !r.handled ? 'NONE' : out.replace('clicked: ', '');
  const ok = got === want; pass += ok;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${String(Date.now() - t0).padStart(4)}ms  "${say}" -> ${got}${ok ? '' : ' (wanted ' + want + ')'}  | ${r.message || ''}`);
  await new Promise(r => setTimeout(r, 300));
}
console.log(`${pass}/${cases.length} passed`);
p.kill(); process.exit(pass === cases.length ? 0 : 1);
