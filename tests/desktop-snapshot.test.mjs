// Lane D / Phase 15: numbered desktop snapshot, "#n" clicks, and typed system actions.
//
// WHAT THIS PROVES: pure logic only. A recorded UI Automation tree is parsed and numbered; "#7" resolves to the right control (or is
// REFUSED when the window changed, the read is stale, the control is disabled or its name is not unique); every system action
// validates its arguments before anything runs, asks for confirmation when it should, and is only reported done when the state was
// read back. All PC access goes through fakes: NOTHING here touches wifi, bluetooth, the clipboard, apps or Settings.
// WHAT IT DOES NOT PROVE: that live UI Automation, the WinRT radio calls or CloseMainWindow behave on a real PC. That is the head's
// live demo. The PowerShell text is syntax-checked separately (parser only) and exercised here only as strings.
import test from 'node:test';
import assert from 'node:assert/strict';

const S = await import('../agent/v3/desktopSnapshot.js');
const Y = await import('../agent/v3/systemActions.js');
const { makeLaneDTools } = await import('../agent/v3/tools/laneD.js');
const { TOOLS } = await import('../agent/v3/toolRegistry.js');
const { EFFECT } = await import('../core/risk.js');
const { composePrompt } = await import('../agent/v3/prompt.js');
const { groupsFor } = await import('../agent/v3/toolSelect.js');

const T = (...cols) => cols.join('\t');
// A recorded-style read of Notepad (Win11) plus a Save dialog where "Save" and "Save as" exist and "Cancel" appears twice.
const NOTEPAD = [
  T('Untitled - Notepad', 'title bar', 'True'),
  T('File', 'menu item', 'True'), T('Edit', 'menu item', 'True'), T('View', 'menu item', 'True'),
  T('Text editor', 'edit', 'True'), T('Save', 'button', 'True'), T('Save as', 'button', 'True'),
  T('Print', 'button', 'False'), T('Cancel', 'button', 'True'), T('Cancel', 'button', 'True'),
  T('', 'pane', 'True'), T('Status bar', 'text', 'True'),
].join('\r\n');

const snapOf = (title = 'Notepad', now = 1_000) => S.buildSnapshot(title, S.parseUiaRows(NOTEPAD), { now });

test('a recorded UIA tree is parsed and numbered in order, with roles normalised', () => {
  const rows = S.parseUiaRows(NOTEPAD);
  assert.equal(rows.length, 12, 'the nameless pane is dropped at parse time');
  assert.equal(rows.find((r) => r.name === 'Print').enabled, false);
  const snap = snapOf();
  assert.equal(snap.count, 11, 'and the title bar is dropped when numbering');
  assert.equal(snap.window, 'Notepad');
  assert.deepEqual(snap.items.map((i) => i.n), snap.items.map((_, i) => i + 1));
  assert.ok(!snap.items.some((i) => i.role === 'titlebar'), 'the title bar is noise, not a control');
  assert.equal(snap.items[0].name, 'File');
  assert.equal(snap.items[0].role, 'menuitem');
  assert.match(snap.text, /^\[1\] menuitem "File"/);
  assert.match(snap.text, /\[\d+\] button "Print" \(disabled\)/);
  assert.match(snap.text, /button "Cancel" \(name not unique\)/);
});

test('the snapshot is capped at 60 and never lists a nameless control', () => {
  const many = Array.from({ length: 200 }, (_, i) => ({ name: `Item ${i}`, role: 'button' }));
  const snap = S.buildSnapshot('Big', [{ name: '', role: 'button' }, ...many]);
  assert.equal(snap.count, 60);
  assert.equal(snap.items.at(-1).n, 60);
  assert.equal(S.buildSnapshot('Empty', []).count, 0);
  assert.equal(S.buildSnapshot('Null', null).count, 0);
});

test('only "#n" is a reference: a control literally named "7" stays a name', () => {
  for (const ok of ['#7', ' #7 ', '# 12', '#1', '#60']) assert.ok(S.parseRef(ok) > 0, ok);
  for (const no of ['7', 'seven', '#0', '#', '#a', '#1.5', 'Save', '', null, undefined, '#1234', '7 #']) assert.equal(S.parseRef(no), null, String(no));
});

test('#n resolves against the last read of THAT window, and refuses rather than guessing', () => {
  const snap = snapOf('Untitled - Notepad', 1_000);
  const save = snap.items.find((i) => i.name === 'Save').n;
  const ok = S.resolveRef(snap, `#${save}`, { windowTitle: 'notepad', now: 5_000 });
  assert.equal(ok.ok, true);
  assert.equal(ok.item.name, 'Save', '"Save" is unique even though "Save as" contains it: the matcher prefers the exact name');

  assert.match(S.resolveRef(null, '#1', {}).error, /read computer_read_window|Call computer_read_window first/i);
  assert.match(S.resolveRef(snap, '#1', { windowTitle: 'Calculator', now: 2_000 }).error, /belongs to .*Notepad.*not .*Calculator/);
  assert.match(S.resolveRef(snap, '#1', { windowTitle: 'notepad', now: 1_000 + S.SNAPSHOT_TTL_MS + 1 }).error, /old.*Read it again/);
  assert.match(S.resolveRef(snap, '#99', { windowTitle: 'notepad', now: 2_000 }).error, /no #99.*#1 to #\d+/);
  assert.match(S.resolveRef(snap, 'Save', {}).error, /not a control number/);
});

test('a disabled control and a not-unique name are refused, and the refusal names the numbers involved', () => {
  const snap = snapOf();
  const print = snap.items.find((i) => i.name === 'Print');
  const dis = S.resolveRef(snap, `#${print.n}`, { windowTitle: 'Notepad', now: 2_000 });
  assert.equal(dis.ok, false); assert.match(dis.error, /disabled/);
  const cancels = snap.items.filter((i) => i.name === 'Cancel');
  const amb = S.resolveRef(snap, `#${cancels[0].n}`, { windowTitle: 'Notepad', now: 2_000 });
  assert.equal(amb.ok, false); assert.equal(amb.ambiguous, true);
  assert.ok(amb.error.includes(`#${cancels[0].n}`) && amb.error.includes(`#${cancels[1].n}`));
});

test('snapshots are kept per window, survive a retitle, and can be cleared', () => {
  S.clearSnapshots();
  S.rememberSnapshot('notepad', snapOf('Untitled - Notepad'));
  assert.ok(S.recallSnapshot('Notepad'));
  assert.ok(S.recallSnapshot('untitled - notepad'), 'a longer title still finds it');
  assert.equal(S.recallSnapshot('calculator'), null);
  S.clearSnapshots();
  assert.equal(S.recallSnapshot('notepad'), null);
});

// ── typed system actions ────────────────────────────────────────────────────────────────────────────────
test('every action validates its arguments before anything runs', () => {
  for (const a of Y.SYSTEM_ACTIONS) assert.ok(Y.validateArgs(a, { level: 50, page: 'display', app: 'notepad', text: 'hi' }).ok, a);
  assert.equal(Y.validateArgs('format_c', {}).ok, false);
  for (const bad of [undefined, null, '', 'abc', -1, 101, NaN]) assert.equal(Y.validateArgs('volume_set', { level: bad }).ok, false, `volume ${bad}`);
  assert.equal(Y.validateArgs('brightness_set', { level: '40' }).args.level, 40);
  assert.equal(Y.validateArgs('settings_open', { page: 'nightlight' }).ok, true);
  assert.equal(Y.validateArgs('settings_open', { page: 'registry-editor' }).ok, false);
  assert.equal(Y.validateArgs('clipboard_write', { text: '' }).ok, false);
  assert.equal(Y.validateArgs('clipboard_write', { text: 'x'.repeat(4001) }).ok, false);
});

test('app_close accepts plain app names only and never a protected process', () => {
  for (const ok of ['notepad', 'WhatsApp', 'Word 2019', 'vlc.exe', 'my-app_1']) assert.equal(Y.validateArgs('app_close', { app: ok }).ok, true, ok);
  const injections = ["x'; Remove-Item C:\\ -Recurse #", '$(calc)', 'a|b', 'a&b', '*', 'a"b', '..\\evil', '', ' ', 'a'.repeat(61)];
  for (const bad of injections) assert.equal(Y.validateArgs('app_close', { app: bad }).ok, false, JSON.stringify(bad));
  for (const prot of ['explorer', 'Explorer.exe', 'electron', 'node', 'Sammy', 'Sammy Browser', 'claude', 'Claude Desktop', 'svchost', 'winlogon', 'powershell', 'WindowsTerminal']) {
    const r = Y.validateArgs('app_close', { app: prot });
    assert.equal(r.ok, false, prot); assert.match(r.error, /protected/);
  }
});

test('app_close can only ever close by PROGRAM name: a title match lists windows and closes nothing', () => {
  const s = Y.buildScript('app_close', { app: 'whatsapp' });
  const [beforeClose, afterClose] = s.split('foreach ($p in $procs) { try { [void]$p.CloseMainWindow()');
  assert.ok(afterClose !== undefined && s.split('CloseMainWindow').length === 2, 'exactly one close site');
  assert.ok(/\$procs = @\(\$wins \| Where-Object \{ \$_\.ProcessName\.ToLower\(\) -eq \$name \}\)/.test(s), 'the closed set is chosen by process name equality');
  assert.ok(!/MainWindowTitle/.test(afterClose), 'nothing after the close site looks at titles');
  const titleBranch = beforeClose.slice(beforeClose.indexOf('$hits'));
  assert.ok(titleBranch.includes('MainWindowTitle') && /exit/.test(titleBranch) && !titleBranch.includes('CloseMainWindow'), 'the title branch only lists, then exits');
  const r = Y.parseClose('whatsapp', 'TITLE|chrome|77|WhatsApp Web - Google Chrome\nTITLE|msedge|88|WhatsApp - Edge');
  assert.equal(r.ok, false); assert.equal(r.needsChoice, true); assert.equal(r.closed, 0);
  assert.deepEqual(r.candidates.map((c) => c.app), ['chrome', 'msedge']);
  assert.match(r.error, /closed nothing.*program name/);
  assert.equal(Y.parseClose('whatsapp', 'CLOSED|whatsapp|5').ok, true);
});

test('only closing an app and switching Wi-Fi off ask first; everything else runs without a question', () => {
  const asks = Y.SYSTEM_ACTIONS.filter((a) => Y.confirmFor(a, { app: 'notepad' }));
  assert.deepEqual(asks.sort(), ['app_close', 'wifi_off']);
  assert.match(Y.confirmFor('app_close', { app: 'notepad' }), /notepad.*unsaved/i);
  assert.match(Y.confirmFor('wifi_off', {}), /phone link/i);
});

test('scripts are fixed text: user text only ever appears base64-encoded or as a validated name', () => {
  const evil = "'; Remove-Item C:\\Users -Recurse -Force; '";
  const w = Y.buildScript('clipboard_write', { text: evil });
  assert.ok(!w.includes('Remove-Item'), 'the text is not spliced into the script');
  assert.ok(w.includes(Buffer.from(evil).toString('base64')));
  const c = Y.buildScript('app_close', { app: 'notepad' });
  assert.ok(c.includes("$name = ('notepad'.ToLower()"));
  assert.ok(c.includes('CloseMainWindow') && !/Stop-Process|taskkill|\.Kill\(/i.test(c), 'a polite close, never a kill');
  assert.ok(/'explorer'/.test(c) && /'electron'/.test(c) && /sammy/.test(c), 'the script has its own protected list as a second guard');
  for (const a of Y.SYSTEM_ACTIONS) {
    const s = Y.buildScript(a, { app: 'notepad', text: 'x' });
    if (['wifi_on', 'wifi_off', 'wifi_status', 'bluetooth_on', 'bluetooth_off', 'bluetooth_status', 'apps_list', 'audio_devices_list', 'clipboard_read', 'clipboard_write', 'app_close'].includes(a)) assert.ok(s && s.length > 20, a);
    else assert.equal(s, null, `${a} is delegated, not scripted`);
  }
  assert.ok(Y.buildScript('wifi_off').includes("SetStateAsync('Off')") && Y.buildScript('bluetooth_on').includes("SetStateAsync('On')"));
  assert.ok(/Kind -eq 'WiFi'/.test(Y.buildScript('wifi_on')) && /Kind -eq 'Bluetooth'/.test(Y.buildScript('bluetooth_on')));
});

test('recorded outputs parse into honest results', () => {
  assert.equal(Y.parseRadio('wifi', 'Off', 'SET|Allowed\nSTATE|WiFi|Off').ok, true);
  const stuck = Y.parseRadio('bluetooth', 'Off', 'SET|Allowed\nSTATE|Bluetooth|On');
  assert.equal(stuck.ok, false); assert.match(stuck.error, /still reports on/);
  assert.match(Y.parseRadio('wifi', 'On', 'ACCESS|DeniedByUser').error, /did not allow/);
  assert.match(Y.parseRadio('bluetooth', 'On', 'NORADIO').error, /no Bluetooth radio/);
  assert.match(Y.parseRadio('wifi', 'On', '').error, /Could not read/);
  assert.equal(Y.parseRadio('wifi', null, 'STATE|WiFi|On').result, 'Wi-Fi is on.');

  assert.deepEqual(Y.parseApps('APP|notepad|412|Untitled - Notepad\nAPP|chrome|99|a|b - Chrome\nnoise'), [
    { app: 'notepad', pid: 412, title: 'Untitled - Notepad' }, { app: 'chrome', pid: 99, title: 'a|b - Chrome' }]);

  assert.equal(Y.parseClose('notepad', 'CLOSED|notepad|412').ok, true);
  assert.match(Y.parseClose('notepad', 'STILLOPEN|notepad|412').error, /still open.*save/i);
  assert.match(Y.parseClose('notepad', 'NONE').error, /No open window/);
  assert.equal(Y.parseClose('notepad', '').ok, false);

  const b64 = (s) => 'TEXT|' + Buffer.from(s).toString('base64');
  assert.equal(Y.parseClipboard('EMPTY').empty, true);
  assert.equal(Y.parseClipboard(b64('meeting at 5\r\n'), { expect: 'meeting at 5' }).matches, true);
  assert.equal(Y.parseClipboard(b64('other'), { expect: 'meeting at 5' }).matches, false);
});

test('clipboard text shown to the model has secrets redacted', () => {
  const r = Y.redactSecrets('key sk-abcdefghijklmnopqrstuvwx and card 4111 1111 1111 1111 and password: hunter2 and ghp_ABCDEFGHIJKLMNOPQRSTU');
  assert.ok(!/abcdefghijkl|4111|hunter2|ABCDEFGHIJKLMN/.test(r), r);
  assert.equal(Y.redactSecrets('call amma at 6 pm, room 204'), 'call amma at 6 pm, room 204');
});

const fakeSys = (over = {}) => {
  const calls = { script: [], engine: [], settings: [] };
  return { calls, deps: {
    async runScript(s) { calls.script.push(s); return over.script ?? ''; },
    async runEngine(id, p) { calls.engine.push([id, p]); return over.engine ?? { ok: true, message: 'done' }; },
    async openSettings(u) { calls.settings.push(u); return over.settings ?? { ok: true, windowFound: true }; },
  } };
};

test('runSystemAction: radios are read back, and a state that did not change is reported as a failure', async () => {
  const good = fakeSys({ script: 'SET|Allowed\nSTATE|WiFi|Off' });
  assert.match((await Y.runSystemAction('wifi_off', {}, good.deps)).result, /now off \(read back/);
  const stuck = fakeSys({ script: 'SET|Allowed\nSTATE|WiFi|On' });
  const r = await Y.runSystemAction('wifi_off', {}, stuck.deps);
  assert.equal(r.ok, false); assert.match(r.error, /still reports on/);
});

test('runSystemAction: validation failures never reach the PC', async () => {
  const f = fakeSys();
  for (const [a, args] of [['volume_set', { level: 500 }], ['app_close', { app: 'explorer' }], ['settings_open', { page: 'nope' }], ['clipboard_write', {}], ['nuke', {}]]) {
    assert.equal((await Y.runSystemAction(a, args, f.deps)).ok, false, a);
  }
  assert.deepEqual([f.calls.script.length, f.calls.engine.length, f.calls.settings.length], [0, 0, 0]);
});

test('runSystemAction: the old volume/brightness actions still map to the same engine calls', async () => {
  const f = fakeSys();
  await Y.runSystemAction('volume_set', { level: 30 }, f.deps);
  await Y.runSystemAction('volume_up', {}, f.deps);
  await Y.runSystemAction('unmute', {}, f.deps);
  await Y.runSystemAction('dnd_on', {}, f.deps);
  await Y.runSystemAction('battery_status', {}, f.deps);
  assert.deepEqual(f.calls.engine, [['volume_set', { level: 30 }], ['volume_dir', { dir: 'up', steps: 5 }], ['mute', { wantMute: false }], ['notifications_toggle', { on: false }], ['battery', {}]]);
});

test('runSystemAction: settings pages open honestly, and night light / sound say what is NOT scriptable', async () => {
  const f = fakeSys();
  const n = await Y.runSystemAction('settings_open', { page: 'nightlight' }, f.deps);
  assert.equal(n.ok, true); assert.equal(n.handoff, true); assert.match(n.result, /no supported script.*computer_click/);
  assert.deepEqual(f.calls.settings, ['ms-settings:nightlight']);
  const plain = await Y.runSystemAction('settings_open', { page: 'display' }, f.deps);
  assert.equal(plain.handoff, false);
  const none = await Y.runSystemAction('settings_open', { page: 'sound' }, fakeSys({ settings: { ok: true, windowFound: false } }).deps);
  assert.equal(none.ok, false); assert.match(none.error, /no Settings window was observed/);
});

test('runSystemAction: app_close, clipboard and lists report what really happened; a throwing PC is an error, not a crash', async () => {
  assert.equal((await Y.runSystemAction('app_close', { app: 'notepad' }, fakeSys({ script: 'CLOSED|notepad|1' }).deps)).ok, true);
  assert.equal((await Y.runSystemAction('app_close', { app: 'notepad' }, fakeSys({ script: 'STILLOPEN|notepad|1' }).deps)).ok, false);
  const cw = await Y.runSystemAction('clipboard_write', { text: 'meeting at 5' }, fakeSys({ script: 'TEXT|' + Buffer.from('meeting at 5').toString('base64') }).deps);
  assert.equal(cw.ok, true);
  const cwBad = await Y.runSystemAction('clipboard_write', { text: 'meeting at 5' }, fakeSys({ script: 'EMPTY' }).deps);
  assert.equal(cwBad.ok, false);
  const cr = await Y.runSystemAction('clipboard_read', {}, fakeSys({ script: 'TEXT|' + Buffer.from('my password: abc123xyz').toString('base64') }).deps);
  assert.ok(!cr.result.includes('abc123xyz'));
  const apps = await Y.runSystemAction('apps_list', {}, fakeSys({ script: 'APP|notepad|1|Untitled' }).deps);
  assert.equal(apps.count, 1);
  const boom = await Y.runSystemAction('wifi_status', {}, { runScript: async () => { throw new Error('powershell exploded'); } });
  assert.equal(boom.ok, false); assert.match(boom.error, /exploded/);
});

// ── the tools the model actually calls ──────────────────────────────────────────────────────────────────
const fakeDesk = () => {
  const calls = { read: [], click: [], type: [] };
  return { calls, deps: {
    async windowControls(w) { calls.read.push(w); return { ok: true, window: 'Untitled - Notepad', controls: S.parseUiaRows(NOTEPAD).map((r) => ({ name: r.name, role: r.role, enabled: r.enabled })), focusedText: null }; },
    async clickElement(w, name) { calls.click.push([w, name]); return { ok: true, clicked: name, window: w, method: 'invoke' }; },
    async typeInto(w, text) { calls.type.push([w, text]); return { ok: true, window: w, typedChars: text.length, readBack: true }; },
  } };
};
const tools = (desk, sys = fakeSys()) => makeLaneDTools(async () => desk.deps, () => sys.deps);
const numberOf = (text, name) => Number(new RegExp(`\\[(\\d+)\\] \\w+ "${name}"`).exec(text)[1]);

test('computer_read_window numbers the controls and computer_click "#n" clicks that exact control', async () => {
  S.clearSnapshots();
  const d = fakeDesk(); const t = tools(d);
  const r = await t.computer_read_window.handler({ window: 'notepad' });
  assert.equal(r.ok, true); assert.ok(r.count > 5); assert.match(r.snapshot, /\[\d+\] edit "Text editor"/);
  assert.equal((await t.computer_read_window.verify({}, r)).verified, true);
  const save = numberOf(r.snapshot, 'Save');
  const c = await t.computer_click.handler({ window: 'notepad', element: `#${save}` });
  assert.equal(c.ok, true); assert.match(c.control, /button "Save"/);
  assert.deepEqual(d.calls.click, [['notepad', 'Save']]);
});

test('computer_click never clicks when the reference is wrong, stale, disabled or ambiguous', async () => {
  S.clearSnapshots();
  const d = fakeDesk(); const t = tools(d);
  assert.match((await t.computer_click.handler({ window: 'notepad', element: '#3' })).error, /read computer_read_window first|Call computer_read_window first/i);
  const r = await t.computer_read_window.handler({ window: 'notepad' });
  assert.equal((await t.computer_click.handler({ window: 'notepad', element: `#${numberOf(r.snapshot, 'Print')}` })).ok, false);
  assert.equal((await t.computer_click.handler({ window: 'notepad', element: `#${numberOf(r.snapshot, 'Cancel')}` })).ambiguous, true);
  assert.equal((await t.computer_click.handler({ window: 'calculator', element: '#1' })).ok, false);
  assert.equal((await t.computer_click.handler({ window: 'notepad', element: '#99' })).ok, false);
  assert.deepEqual(d.calls.click, [], 'not one of those reached the PC');
});

test('a name that is just digits is clicked as a name; an unknown name returns the numbered list to choose from', async () => {
  S.clearSnapshots();
  const d = fakeDesk(); const t = tools(d);
  await t.computer_click.handler({ window: 'calculator', element: '7' });
  assert.deepEqual(d.calls.click, [['calculator', '7']]);
  await t.computer_read_window.handler({ window: 'notepad' });
  d.deps.clickElement = async () => ({ ok: false, error: 'no control named "Savee" was found' });
  const miss = await t.computer_click.handler({ window: 'notepad', element: 'Savee' });
  assert.equal(miss.ok, false); assert.match(miss.error, /\[\d+\] button "Save"/); assert.match(miss.error, /computer_do/);
});

test('computer_type into "#n" focuses that field first, and refuses a bad "into"', async () => {
  S.clearSnapshots();
  const d = fakeDesk(); const t = tools(d);
  const r = await t.computer_read_window.handler({ window: 'notepad' });
  const edit = numberOf(r.snapshot, 'Text editor');
  const ok = await t.computer_type.handler({ window: 'notepad', text: 'hello', into: `#${edit}` });
  assert.equal(ok.ok, true);
  assert.deepEqual(d.calls.click, [['notepad', 'Text editor']]); assert.deepEqual(d.calls.type, [['notepad', 'hello']]);
  assert.equal((await t.computer_type.verify({}, ok)).verified, true);
  assert.equal((await t.computer_type.handler({ window: 'notepad', text: 'x', into: 'Text editor' })).ok, false);
  assert.equal((await t.computer_type.handler({ window: 'notepad', text: 'x' })).ok, true, 'into is optional');
});

test('computer_type with a guessed "#n" and no window read still types into the focused control (Lane H)', async () => {
  S.clearSnapshots();
  const d = fakeDesk(); const t = tools(d);
  const r = await t.computer_type.handler({ window: 'Untitled - Notepad', text: 'hello', into: '#15' });
  assert.equal(r.ok, true); assert.deepEqual(d.calls.type, [['Untitled - Notepad', 'hello']]); assert.deepEqual(d.calls.click, []);
});

test('a window with no readable controls is reported as such, never as success', async () => {
  S.clearSnapshots();
  const d = fakeDesk(); d.deps.windowControls = async () => ({ ok: true, window: 'SomeGame', controls: [] });
  const t = tools(d);
  const r = await t.computer_read_window.handler({ window: 'somegame' });
  assert.equal(r.empty, true); assert.match(r.note, /computer_do/);
  assert.equal((await t.computer_read_window.verify({}, r)).verified, false);
  d.deps.windowControls = async () => ({ ok: false, error: 'no open window matches "x"' });
  assert.equal((await t.computer_read_window.handler({ window: 'x' })).ok, false);
});

test('system_control: the policy gate sees app_close and wifi_off as confirm-first, and nothing else', () => {
  const sc = tools(fakeDesk()).system_control;
  const eff = (a) => sc.effectFor(a);
  assert.equal(eff({ action: 'app_close', app: 'notepad' }).confirm, true);
  assert.equal(eff({ action: 'wifi_off' }).confirm, true);
  assert.match(sc.confirmText({ action: 'app_close', app: 'notepad' }), /Close "notepad"/);
  for (const a of ['volume_set', 'wifi_on', 'bluetooth_off', 'dnd_on', 'settings_open', 'clipboard_write', 'brightness_set']) assert.equal(eff({ action: a, level: 10, page: 'display', text: 'x' }).confirm, false, a);
  assert.equal(eff({ action: 'clipboard_read' }).effect, EFFECT.OBSERVE_PRIVATE);
  assert.equal(eff({ action: 'battery_status' }).effect, EFFECT.INFORMATIONAL);
  assert.equal(eff({ action: 'app_close', app: 'explorer' }).confirm, false, 'invalid call: nothing will run, validation rejects it in the handler');
});

test('system_control handler goes through validation and the fake PC only', async () => {
  const sys = fakeSys({ script: 'CLOSED|notepad|1' });
  const sc = tools(fakeDesk(), sys).system_control;
  assert.equal((await sc.handler({ action: 'app_close', app: 'notepad' })).ok, true);
  assert.equal((await sc.handler({ action: 'app_close', app: 'explorer' })).ok, false);
  assert.equal(sys.calls.script.length, 1, 'only the valid call reached the fake PC');
  assert.equal(sc.verify({}, { ok: true, result: 'x' }).verified, true);
});

test('the live registry uses the Lane D versions, with the typed action list', () => {
  assert.ok(TOOLS.system_control.schema.properties.action.enum.includes('wifi_off'));
  assert.ok(TOOLS.system_control.schema.properties.action.enum.includes('volume_set'), 'old actions kept');
  assert.equal(typeof TOOLS.system_control.effectFor, 'function');
  assert.match(TOOLS.computer_click.schema.properties.element.description, /#7/);
  assert.ok(TOOLS.computer_type.schema.properties.into);
  for (const id of ['computer_read_window', 'computer_click', 'computer_type', 'system_control']) assert.ok(TOOLS[id].handler, id);
});

test('routing: the desktop section is added for desktop requests and is safe prompt text', async () => {
  const p = composePrompt({ goal: 'open notepad and write a shopping list' });
  assert.ok(p.includes('settings_open nightlight') && p.includes('"#7"') && p.includes('name not unique'));
  assert.ok(!composePrompt({ goal: 'who is the president of France' }).includes('settings_open'), 'not sent when the request clearly has nothing to do with the desktop');
  const { DESKTOP_ROUTING } = await import('../agent/v3/tools/laneD.prompt.js');
  assert.ok(!/`/.test(DESKTOP_ROUTING), 'no backticks: they would break template-literal prompt code');
  for (const g of ['turn on night light', 'enable do not disturb', 'switch the sound output to my headphones', 'list apps open right now', 'which apps are running']) assert.ok(groupsFor(g).has('computer'), g);
});
