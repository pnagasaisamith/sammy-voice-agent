// Generic Windows UI Automation (agent/v3/uia.js) and the planner's app_ui tool (agent/v3/tools/uiaTool.js).
//
// WHAT THIS PROVES: pure logic only. The Start-menu app scorer picks the right installed app (and refuses a tie), text is escaped so
// SendKeys types it literally, key names map to SendKeys, the tree is printed compactly, app_ui asks first before a click that could
// send/delete/call/pay, before Enter in a messaging app and before closing a window, and the tool is registered and offered for
// desktop requests. All PC access in the handler tests goes through fakes.
// WHAT IT DOES NOT PROVE: that live UI Automation works on this PC. That was checked by hand with node scripts (Notepad type/read/
// close-tab, Calculator 12*7); the one live check below is read-only and runs only with SAMMY_LIVE_UIA=1.
import test from 'node:test';
import assert from 'node:assert/strict';

const U = await import('../agent/v3/uia.js');
const T = await import('../agent/v3/tools/uiaTool.js');
const { TOOLS } = await import('../agent/v3/toolRegistry.js');
const { selectToolNames } = await import('../agent/v3/toolSelect.js');

const APPS = [
  { name: 'Calculator', appId: 'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App' },
  { name: 'Notepad', appId: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App' },
  { name: 'WhatsApp', appId: '5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App' },
  { name: 'Git CMD', appId: 'C:\\Program Files\\Git\\git-cmd.exe' },
  { name: 'Microsoft Edge', appId: 'MSEdge' },
  { name: 'Paint', appId: 'Microsoft.Paint_8wekyb3d8bbwe!App' },
  { name: 'Paint 3D', appId: 'Microsoft.MSPaint_8wekyb3d8bbwe!Microsoft.MSPaint' },
  { name: 'Uninstall Foo', path: 'C:\\x\\Uninstall Foo.lnk' },
  { name: 'Foo', path: 'C:\\x\\Foo.lnk' },
  { name: 'Alpha Tool', appId: 'a1' },
  { name: 'Alpha Kits', appId: 'a2' },
];

test('scoreApp resolves what is installed, by exact name first', () => {
  assert.equal(U.scoreApp('calculator', APPS).best.name, 'Calculator');
  assert.equal(U.scoreApp('the calculator app', APPS).best.name, 'Calculator');
  assert.equal(U.scoreApp('WhatsApp', APPS).best.appId, '5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App');
  assert.equal(U.scoreApp('edge', APPS).best.name, 'Microsoft Edge', 'vendor prefix is optional');
  assert.equal(U.scoreApp('paint', APPS).best.name, 'Paint', 'exact beats a longer name');
  assert.equal(U.scoreApp('foo', APPS).best.name, 'Foo', 'an uninstaller never wins');
  assert.equal(U.scoreApp('zzzz', APPS).best, null);
  assert.equal(U.scoreApp('', APPS).best, null);
});

test('scoreApp refuses to guess between two equally good apps', () => {
  const r = U.scoreApp('alpha', APPS);
  assert.equal(r.best, null);
  assert.equal(r.ambiguous, true);
  assert.deepEqual(r.candidates.slice(0, 2).map((c) => c.name).sort(), ['Alpha Kits', 'Alpha Tool']);
});

test('escapeSendKeys types every SendKeys metacharacter literally', () => {
  assert.equal(U.escapeSendKeys('a+b (c) {d} [e] 50% ^ ~\nx\ty'), 'a{+}b {(}c{)} {{}d{}} {[}e{]} 50{%} {^} {~}{ENTER}x{TAB}y');
  assert.equal(U.escapeSendKeys('"q" $HOME `t` \'s\''), '"q" $HOME `t` \'s\'');
  assert.equal(U.escapeSendKeys('l1\r\nl2'), 'l1{ENTER}l2');
});

test('toSendKeys maps key names and refuses anything else', () => {
  assert.equal(U.toSendKeys('ctrl+s'), '^s');
  assert.equal(U.toSendKeys('alt+f4'), '%{F4}');
  assert.equal(U.toSendKeys('Enter'), '{ENTER}');
  assert.equal(U.toSendKeys('ctrl+shift+t'), '^+t');
  assert.equal(U.toSendKeys('ctrl+x+y'), null);
  assert.equal(U.toSendKeys('{F4}%'), null);
});

test('formatTree prints a compact, indented control list', () => {
  const text = U.formatTree([
    { d: 0, type: 'Window', name: 'Calculator' },
    { d: 1, type: 'Button', name: 'Seven', id: 'num7Button', invoke: true },
    { d: 1, type: 'Button', name: 'Night light', toggle: 'Off' },
    { d: 2, type: 'Edit', name: 'Search', value: 'hello', disabled: true },
  ]);
  assert.equal(text, 'Window "Calculator"\n  Button "Seven" #num7Button [invoke]\n  Button "Night light" [toggle=Off]\n    Edit "Search" = "hello" [disabled]');
});

test('app_ui asks first before anything that sends, deletes, calls, pays or closes', () => {
  const asks = (a) => T.appUiEffect(a).confirm === true;
  assert.ok(asks({ action: 'click', window: 'WhatsApp', name: 'Send' }));
  assert.ok(asks({ action: 'click', window: 'WhatsApp', automationId: 'SendButton' }));
  assert.ok(asks({ action: 'click', window: 'WhatsApp', name: 'Voice call' }));
  assert.ok(asks({ action: 'click', name: 'Delete' }));
  assert.ok(asks({ action: 'click', name: 'Don\u2019t save' }));
  assert.ok(asks({ action: 'keys', window: 'Notepad', keys: 'alt+f4' }));
  assert.ok(asks({ action: 'keys', window: 'Notepad', keys: 'ctrl+w' }));
  assert.ok(asks({ action: 'keys', window: 'WhatsApp', keys: 'enter' }));
  assert.ok(asks({ action: 'type', window: 'WhatsApp', text: 'hi\n' }));
  assert.ok(asks({ action: 'close', hwnd: 123 }));
  // Target by hwnd or "foreground" cannot be checked synchronously: Enter there is treated as possibly sending.
  assert.ok(asks({ action: 'keys', hwnd: 3213144, keys: 'enter' }));
  assert.ok(asks({ action: 'type', hwnd: 3213144, text: 'hi\n' }));
  assert.ok(asks({ action: 'keys', keys: 'enter' }));
  assert.ok(asks({ action: 'type', text: 'hi\n' }));
  assert.ok(!asks({ action: 'type', hwnd: 3213144, text: 'no newline' }));
  assert.ok(!asks({ action: 'click', window: 'Calculator', automationId: 'num7Button' }));
  assert.ok(!asks({ action: 'click', window: 'Settings', name: 'Night light' }));
  assert.ok(!asks({ action: 'keys', window: 'Notepad', keys: 'enter' }));
  assert.ok(!asks({ action: 'type', window: 'Notepad', text: 'line 1\nline 2' }));
  assert.ok(!asks({ action: 'tree' }) && !asks({ action: 'windows' }) && !asks({ action: 'read' }));
});

test('app_ui handler routes to the right UIA call and refuses incomplete calls', async () => {
  const calls = [];
  const fake = new Proxy({}, { get: (_t, k) => async (...args) => { calls.push([k, ...args]); return { ok: true, windows: [], rows: [], text: '' }; } });
  assert.equal((await T.runAppUi({ action: 'click', window: 'Calculator' }, fake)).ok, false);
  assert.equal((await T.runAppUi({ action: 'close', window: 'Calculator' }, fake)).ok, false);
  assert.equal((await T.runAppUi({ action: 'type', window: 'Notepad' }, fake)).ok, false);
  assert.equal((await T.runAppUi({ action: 'nope' }, fake)).ok, false);
  assert.equal(calls.length, 0, 'nothing ran for an incomplete call');
  await T.runAppUi({ action: 'click', hwnd: 42, automationId: 'num7Button' }, fake);
  await T.runAppUi({ action: 'type', window: 'Notepad', text: 'hi' }, fake);
  assert.deepEqual(calls[0].slice(0, 2), ['clickControl', { hwnd: 42 }]);
  assert.equal(calls[0][2].automationId, 'num7Button');
  assert.deepEqual(calls[1].slice(0, 3), ['typeInto', { window: 'Notepad' }, 'hi']);
  assert.equal(calls[1][3].method, 'keys');
});

test('app_ui verification needs evidence: typed text must be read back', () => {
  assert.equal(T.verifyAppUi({ action: 'type', text: 'hello' }, { ok: true, control: { type: 'Document', name: 'Text editor', text: 'xx hello' } }).verified, true);
  assert.equal(T.verifyAppUi({ action: 'type', text: 'hello' }, { ok: true, control: { type: 'Custom', name: 'x' } }).verified, 'unknown');
  assert.equal(T.verifyAppUi({ action: 'click' }, { ok: true, method: 'invoke' }).verified, 'unknown');
  assert.equal(T.verifyAppUi({ action: 'click' }, { ok: true, method: 'toggle', control: { name: 'Night light', toggle: 'On' } }).verified, true);
  assert.equal(T.verifyAppUi({ action: 'click' }, { ok: false, error: 'no control' }).verified, false);
});

test('app_ui is registered and offered for desktop-app requests', () => {
  assert.ok(TOOLS.app_ui, 'in the registry');
  assert.equal(TOOLS.app_ui.schema.properties.action.enum.join(','), 'windows,focus,tree,click,type,keys,read,close');
  assert.ok(selectToolNames('open calculator and multiply 12 by 7').has('app_ui'));
  assert.ok(selectToolNames('turn on night light in settings').has('app_ui'));
});

test('live, read-only: the window list comes back (SAMMY_LIVE_UIA=1 only)', { skip: process.platform !== 'win32' || !process.env.SAMMY_LIVE_UIA }, async () => {
  const r = await U.listWindows();
  assert.equal(r.ok, true, r.error);
  assert.ok(r.windows.length > 0);
  assert.ok(r.windows.every((w) => Number.isFinite(w.hwnd) && typeof w.title === 'string'));
});
