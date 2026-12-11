// The voice/chat route must try the instant lane before any model call, and the browser raise must find a HIDDEN window.
// Source-level checks (the live behaviour was verified on the real desktop: "Open YouTube" 0.2-2 s, Sammy Browser raised over Brave).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { raiseScript } from '../agent/v3/browser.js';

test('/api/v3/mission runs quickCommand before understand() and the planner', () => {
  const src = fs.readFileSync('agent/v3/routes.js', 'utf8');
  const route = src.slice(src.indexOf("'/api/v3/mission'"));
  const q = route.indexOf('quickCommand(userGoal');
  assert.ok(q > 0, 'instant lane is wired into the mission route');
  assert.ok(q < route.indexOf('await understand('), 'instant lane runs before the understanding model call');
  assert.ok(q < route.indexOf('runMission('), 'instant lane runs before the planner');
  assert.ok(q < route.indexOf('TASKS.memoryBrief('), 'instant lane does not wait for the memory brief');
});

test('raising the browser: by debugging-port owner (pid cached), hidden windows included, no title guessing', () => {
  const s = raiseScript(9222, 1234);
  assert.match(s, /Get-Process -Id 1234/);
  assert.match(s, /Get-NetTCPConnection -LocalPort 9222/);
  assert.match(s, /SetForegroundWindow/);
  assert.match(s, /keybd_event\(0x12/);                      // the Alt step that lets a background process take the foreground
  assert.doesNotMatch(s, /AppActivate\('YouTube'\)/);         // the old guess that raised the user's own Brave YouTube app
  assert.match(s, /return vis != IntPtr\.Zero \? vis : any/); // falls back to the hidden main window
});
