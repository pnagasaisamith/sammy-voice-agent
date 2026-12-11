// The brain's tools only produce phrases the verified actions underneath understand. If someone renames a reflex or an
// action pattern, these fail instead of the brain silently doing nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReflex } from '../agent/v3/reflex.js';
import { detectActions } from '../agent/actionEngine.js';
import { TOOLS, SITES_ENUM, buildMessages, isBareList } from '../agent/v3/brain.js';
import { SEARCH_URL } from '../agent/v3/quick.js';
import { parseRadio } from '../agent/v3/radio.js';

test('browser-side phrases the brain sends are all reflexes', () => {
  for (const p of ['pause', 'resume', 'next', 'previous', 'full screen', 'exit full screen', 'forward 10 seconds', 'rewind 10 seconds', 'like it',
    'scroll down', 'scroll up', 'scroll to top', 'scroll to bottom', 'go back', 'go forward', 'reload', 'close this tab']) {
    assert.ok(parseReflex(p), `reflex does not parse "${p}"`);
  }
});

test('PC-side phrases the brain sends are all actions', () => {
  const want = { 'pause': 'media_playpause', 'resume': 'media_playpause', 'next track': 'media_next', 'previous track': 'media_prev', 'volume up': 'volume_dir',
    'volume down': 'volume_dir', 'mute': 'mute', 'unmute': 'mute', 'set volume to 40': 'volume_set', 'brightness up': 'brightness', 'brightness down': 'brightness',
    'set brightness to 60': 'brightness', 'take a screenshot': 'screenshot', 'lock the computer': 'lock', 'show desktop': 'show_desktop',
    'minimize this window': 'win_minimize', 'maximize this window': 'win_maximize', 'close notepad': 'close_window', 'open notepad': 'open_app' };
  for (const [p, id] of Object.entries(want)) assert.equal(detectActions(p)[0]?.action.id, id, p);
});

test('pc_command examples the brain is told about are all actions', () => {
  const want = { 'set an alarm for 6 am': 'set_alarm', 'set a timer for 10 minutes': 'set_alarm', 'remind me to drink water in 20 minutes': 'set_alarm',
    'type hello world': 'type_text', 'press enter': 'press_keys', 'open downloads folder': 'open_folder', 'switch to chrome': 'switch_window',
    'turn on dark mode': 'theme_toggle', 'battery status': 'battery', 'new tab': 'browser_new_tab' };
  for (const [p, id] of Object.entries(want)) assert.equal(detectActions(p)[0]?.action.id, id, p);
});

test('Wi-Fi / Bluetooth switch phrases (English and Hinglish); questions about Wi-Fi are not switches', () => {
  const want = { 'wifi on': ['wifi', 'on'], 'wifi band kar do': ['wifi', 'off'], 'turn off wifi': ['wifi', 'off'], 'bluetooth chalu karo': ['bluetooth', 'on'],
    'turn on bluetooth': ['bluetooth', 'on'], 'bluetooth off': ['bluetooth', 'off'] };
  for (const [p, [device, state]] of Object.entries(want)) assert.deepEqual(parseRadio(p), { device, state }, p);
  for (const p of ['what is my wifi', 'wifi password kya hai', 'is bluetooth connected']) assert.equal(parseRadio(p), null, p);
});

test('a bare list of names heard from a video is not a command; real lists of commands are', () => {
  for (const t of ['Sotify, YouTube, Netflix, Discord, Teregram.', 'Spotify, YouTube, Netflix', 'Amazon Prime, Hotstar, Zee5, Sony Liv'])
    assert.equal(isBareList(t), true, t);
  for (const t of ['open spotify, youtube, netflix', 'pause, next', 'spotify aur youtube kholo', 'play kesariya', 'volume up, brightness down, mute karo', 'volume up, volume up, volume up', 'pause, mute, lock'])
    assert.equal(isBareList(t), false, t);
});

test('every search site the model may pick has a URL', () => {
  for (const s of SITES_ENUM) assert.match(SEARCH_URL[s]('x y'), /^https:\/\//);
});

test('tool schemas are well formed and names are unique', () => {
  const names = TOOLS.map((t) => t.function.name);
  assert.equal(new Set(names).size, names.length);
  for (const t of TOOLS) assert.equal(t.function.parameters.type, 'object');
});

test('messages carry recent turns and the request last', () => {
  const m = buildMessages('play it again', { turns: [{ goal: 'play kesariya', summary: 'Playing Kesariya.' }], screen: 'Sammy Browser: open.' });
  assert.equal(m[0].role, 'system');
  assert.equal(m.at(-1).content, 'play it again');
  assert.ok(m.some((x) => x.content === 'play kesariya'));
});
