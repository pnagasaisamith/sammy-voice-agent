// tests/login-wall.test.mjs — Phase 9: notice a login wall, park the mission, continue after the user logs in.
//
// Part 1: the in-page fact reader (LOGIN_FACTS_JS) + classifyLoginWall on 10 local fixture pages of generic shapes, in a throwaway
//         headless Chrome on a random port (skipped when Chrome is missing). Proves the detector on these shapes, not on any real site.
// Part 2: the real mission loop with a FAKE model and an injected wall check: interactive → needs_user + parked + Continue resumes
//         the SAME mission; non-interactive → an honest "log in, then ask again", never success. No browser, no network, temp data.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-login-test-'));
process.env.SAMMY_DATA_DIR = tmp; process.env.SAMMY_CONVO_FILE = path.join(tmp, 'conversation.json');
const PORT = await new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
process.env.SAMMY_CDP_PORT = String(PORT);
for (const k of Object.keys(process.env)) if (/^(GROK|GROQ|GEMINI|OPENROUTER|ANTHROPIC|OPENAI|DEEPSEEK)_/.test(k)) delete process.env[k];
process.env.GROK_API_KEY_1 = 'gsk_fake_1';

const LW = await import('../agent/v3/loginWall.js');
const cdp = await import('../agent/computer/cdpAutomation.js');
const { runMission, resumeMission } = await import('../agent/v3/mission.js');

// ── Part 1: fixtures ────────────────────────────────────────────────────────
const page = (body, title = 'page') => `<!doctype html><meta charset=utf-8><title>${title}</title><style>body{font:16px sans-serif}input,button{display:block;margin:6px}</style>${body}`;
const FIX = {
  '/classic': [true, page('<form><h2>Log in</h2><input type=email name=email><input type=password name=pw><button>Log in</button></form>')],
  '/twostep': [true, page('<form><h1>Sign in</h1><input type=email autocomplete=username placeholder="Email or phone"><button>Next</button></form>')],
  '/otp': [true, page('<form aria-label="Login"><h2>Login with mobile</h2><input type=tel name=mobile placeholder="Mobile number"><button>Get OTP</button></form>')],
  '/modal': [true, page('<main><h1>Watch the show</h1><p>Episode list</p></main><div role=dialog aria-modal=true><h2>Sign in to continue</h2><input type=text name=username><input type=password><button>Sign in</button></div>')],
  '/google-only': [false, page('<div role=dialog><h2>Log in</h2><button>Continue with Google</button></div>')],     // no field to type: nothing to wait on
  '/settings': [false, page('<h1>Account settings</h1><form><h2>Profile</h2><input name=displayname value=Sam><button>Save</button></form>', 'Account')],
  '/signup': [false, page('<form><h2>Create an account</h2><input type=email name=email><button>Sign up</button></form>')],
  '/search': [false, page('<form><input type=search name=q><button>Search</button></form><a href=/login>Log in</a>')],
  '/hidden-pw': [false, page('<form style="display:none"><input type=password></form><h1>Home</h1>')],
  '/article': [false, page('<article><h1>How to sign in to your bank safely</h1><p>Tips…</p></article>')],
};
const chromePath = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => p && fs.existsSync(p));
const skip = chromePath ? false : 'Chrome is not installed here';
let srv, chrome, profile, base;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test.before(async () => {
  if (skip) return;
  srv = http.createServer((q, res) => { res.setHeader('Content-Type', 'text/html'); res.end(FIX[q.url]?.[1] || page('<h1>?</h1>')); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${srv.address().port}`;
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sammy-login-chrome-'));
  chrome = spawn(chromePath, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=1000,700', 'about:blank'], { stdio: 'ignore' });
  for (let i = 0; i < 80; i++) { try { await fetch(`http://127.0.0.1:${PORT}/json/version`); break; } catch { await sleep(250); } }
});
test.after(async () => {
  try { chrome?.kill(); } catch { /* */ } try { srv?.close(); } catch { /* */ }
  await sleep(300); for (const d of [profile, tmp]) { try { if (d) fs.rmSync(d, { recursive: true, force: true }); } catch { /* */ } }
});

test('10 page shapes: walls are walls, look-alikes are not (decided from what is visible, not the URL)', { skip }, async () => {
  const wrong = [];
  for (const [p, [expect]] of Object.entries(FIX)) {
    await cdp.cdpNavigate(`${base}${p}`); await sleep(150);
    const r = await LW.checkLoginWall(cdp.cdpEvaluate);
    if (r.wall !== expect) wrong.push(`${p}: expected ${expect}, got ${r.wall} (${r.why})`);
  }
  assert.deepEqual(wrong, []);
});

test('pure: a URL with "login" or "account" alone is never a wall; unreadable pages are never a wall', async () => {
  assert.equal(LW.classifyLoginWall({ url: 'https://x.com/account/login', passwords: 0, boxes: [] }).wall, false);
  assert.equal(LW.classifyLoginWall(null).wall, false);
  assert.equal((await LW.checkLoginWall(async () => { throw new Error('no page'); })).wall, false);
  assert.equal(LW.siteName('https://www.jiohotstar.com/in/home'), 'jiohotstar.com');
});

// ── Part 2: the real loop, fake model ───────────────────────────────────────
const call = (name, args) => ({ id: 'c' + Math.random().toString(36).slice(2, 8), type: 'function', function: { name, arguments: JSON.stringify(args) } });
function fakeModel(script) {
  const bodies = []; let i = 0;
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes('groq.com')) return new Response('{}', { status: 500 });
    const body = JSON.parse(init.body); bodies.push(body);
    const s = script[Math.min(i++, script.length - 1)];
    return new Response(JSON.stringify({ choices: [{ message: { content: '', tool_calls: [call(s.name, s.args)] } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200 });
  };
  return bodies;
}

test('interactive: a wall parks the mission (needs_user), Continue resumes the SAME mission, and the model is told', async () => {
  const realFetch = globalThis.fetch;
  try {
    const bodies = fakeModel([{ name: 'wait', args: { seconds: 0.1 } }, { name: 'finish', args: { summary: 'Playing it now.', succeeded: true } }]);
    let walled = true, resumedReply = null; const events = [];
    const p = runMission({ goal: 'play the show on that site', actor: { storageKey: 'lw', id: 'lw' }, mode: 'assist', interactive: true,
      loginCheckAfter: new Set(['wait']), loginCheck: async () => (walled ? { wall: true, site: 'example.com', url: 'https://example.com/login', why: 'a password field is showing' } : { wall: false }),
      onEvent: (e) => {
        events.push(e);
        if (e.type === 'needs_user') setTimeout(() => { walled = false; resumedReply = resumeMission(e.missionId); }, 150);   // the route passes the RESOLVED actor key; here: no owner check
      } });
    const out = await p;
    assert.equal(resumedReply?.resumed, true, `Continue reply: ${JSON.stringify(resumedReply)} / events: ${events.map((e) => e.type).join(',')}`);
    const nu = events.find((e) => e.type === 'needs_user');
    assert.ok(nu, 'the UI is told'); assert.equal(nu.kind, 'login'); assert.equal(nu.site, 'example.com');
    assert.ok(events.find((e) => e.type === 'resumed' && e.kind === 'login' && e.loggedIn === true));
    assert.ok(bodies.some((b) => JSON.stringify(b.messages).includes('The user has logged in to example.com')), 'the model hears it');
    assert.equal(out.succeeded, true, JSON.stringify(out.report));
  } finally { globalThis.fetch = realFetch; }
});

test('non-interactive: a wall ends honestly (log in, then ask again) and is never a success', async () => {
  const realFetch = globalThis.fetch;
  try {
    fakeModel([{ name: 'wait', args: { seconds: 0.1 } }, { name: 'finish', args: { summary: 'done', succeeded: true } }]);
    const out = await runMission({ goal: 'play the show', actor: { storageKey: 'lw2', id: 'lw2' }, mode: 'assist', interactive: false,
      loginCheckAfter: new Set(['wait']), loginCheck: async () => ({ wall: true, site: 'example.com', url: 'https://example.com/login', why: 'a password field is showing' }) });
    assert.equal(out.succeeded, false);
    assert.match(out.report.summary, /example\.com is asking you to log in .*never type passwords/i);
    assert.equal(out.report.blocker, 'login');
  } finally { globalThis.fetch = realFetch; }
});
