// ─────────────────────────────────────────────────────────────────────────────
// agent/v3/uia.js — GENERIC WINDOWS UI AUTOMATION: ANY NATIVE APP.
//
// One small PowerShell program (System.Windows.Automation) that can list the
// top-level windows, focus one, read its control tree, click / invoke / toggle /
// select a control, type into a control, send keys, read a control's text, and
// close a window. Nothing here is app-specific: Settings, Explorer, Calculator,
// Notepad and WhatsApp desktop are all just UIA trees.
//
// ── HOW IT RUNS (and why) ───────────────────────────────────────────────────
//   • A FRESH Windows PowerShell 5.1 process per call, started with
//     -EncodedCommand. Not the persistent host in actionEngine.js: its own
//     comments record it stalling indefinitely on UIA queries. 5.1 explicitly,
//     because PowerShell 7 does not ship UIAutomationClient.
//   • The script is FIXED code. -EncodedCommand carries a one-line bootstrap;
//     the program (SAMMY_UIA_PS) and every argument (SAMMY_UIA_ARGS, base64
//     JSON) travel in environment variables and are decoded inside PowerShell,
//     so user text never re-enters the parser — no quoting bugs, no injection,
//     and no 32K command-line limit on long text.
//   • Every window is identified by its hwnd. A title or process name must
//     resolve to exactly ONE window; when several match, the candidates come
//     back instead of the first one being guessed.
//   • Keystrokes and pointer clicks are only sent after the target window is
//     confirmed to be the foreground window.
//
// This file has no import of actionEngine.js, so it can be driven directly by
// a node script with no Sammy server running.
// ─────────────────────────────────────────────────────────────────────────────

import { spawn } from 'child_process';
import path from 'path';
import os from 'os';
import crypto from 'crypto';

const POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

// ── The PowerShell program. Fixed text; arguments arrive in $A. ─────────────
// Kept compact on purpose: it is sent as UTF-16 base64 on the command line.
const PS_UIA = String.raw`
$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Windows.Forms
$A=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:SAMMY_UIA_ARGS))|ConvertFrom-Json
$CS=@'
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
namespace SammyUia { public static class W {
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
[DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
[DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint f);
[DllImport("user32.dll")] public static extern void keybd_event(byte v, byte s, uint f, UIntPtr e);
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, UIntPtr e);
delegate bool EnumProc(IntPtr h, IntPtr l);
[DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
[DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowTextLength(IntPtr h);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
[DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int s);
public static string Row(IntPtr h) {
  int n = GetWindowTextLength(h); var t = new StringBuilder(n + 1); GetWindowText(h, t, t.Capacity);
  var c = new StringBuilder(256); GetClassName(h, c, 256); uint p; GetWindowThreadProcessId(h, out p);
  return h.ToInt64() + "\t" + p + "\t" + c + "\t" + t.ToString().Replace("\t", " "); }
public static List<string> Tops() { var r = new List<string>();
  EnumWindows((h, l) => { if (!IsWindowVisible(h) || GetWindowTextLength(h) == 0) return true;
    int cl; if (DwmGetWindowAttribute(h, 14, out cl, 4) == 0 && cl != 0) return true;
    r.Add(Row(h)); return true; }, IntPtr.Zero); return r; }
} }
'@
# Compiling the helper costs seconds per process, so it is compiled once into a DLL named after its own hash.
$dll=$env:SAMMY_UIA_DLL; $loaded=$false
if($dll -and (Test-Path $dll)){ try{ Add-Type -Path $dll; $loaded=$true }catch{} }
if(-not $loaded -and $dll){ try{ Add-Type -TypeDefinition $CS -OutputAssembly $dll; Add-Type -Path $dll; $loaded=$true }catch{} }
if(-not $loaded){ Add-Type -TypeDefinition $CS }
$AE=[System.Windows.Automation.AutomationElement]; $TS=[System.Windows.Automation.TreeScope]
$WK=[System.Windows.Automation.TreeWalker]::ControlViewWalker
$PN=@{}; Get-Process | ForEach-Object { $PN[[int]$_.Id]=$_.ProcessName }
function Emit($o){ [Console]::Out.Write(($o|ConvertTo-Json -Depth 5 -Compress)); exit 0 }
function Fail($m,$c){ $o=[ordered]@{ok=$false;error=$m}; if($c){$o.candidates=@($c)}; Emit $o }
function Pat($e,$p){ $x=$null; if($e.TryGetCurrentPattern($p,[ref]$x)){return $x}; return $null }
function HRow($s){ $f=$s -split "\t",4; [ordered]@{hwnd=[int64]$f[0];title=$f[3];process=[string]$PN[[int]$f[1]];pid=[int]$f[1];cls=$f[2]} }
function WRow($e){ HRow ([SammyUia.W]::Row([IntPtr][int64]$e.Current.NativeWindowHandle)) }
function Tops { @([SammyUia.W]::Tops()|ForEach-Object{HRow $_}|Where-Object{$_.title -notmatch '^(Program Manager|Default IME|MSCTFIME UI)$'}) }
function TopOf($e){ $h=[IntPtr][int64]$e.Current.NativeWindowHandle; $cur=$e; while($h -eq [IntPtr]::Zero){ $cur=$WK.GetParent($cur); if(-not $cur){break}; $h=[IntPtr][int64]$cur.Current.NativeWindowHandle }; if($h -eq [IntPtr]::Zero){return [IntPtr]::Zero}; return [SammyUia.W]::GetAncestor($h,2) }
function Win {
  if($A.hwnd){ $h=[IntPtr][int64]$A.hwnd; if(-not [SammyUia.W]::IsWindow($h)){ Fail ("no window with hwnd "+$A.hwnd) }; return $AE::FromHandle($h) }
  if(-not $A.window){ $h=[SammyUia.W]::GetForegroundWindow(); if($h -eq [IntPtr]::Zero){Fail 'no foreground window'}; return $AE::FromHandle($h) }
  $q=([string]$A.window).ToLower(); $all=Tops
  foreach($t in 0..3){
    $m=@($all|Where-Object{ $n=$_.title.ToLower(); $p=$_.process.ToLower()
      switch($t){ 0{$n -eq $q} 1{$p -eq $q} 2{$n.Contains($q)} 3{$p.Contains($q)} } })
    if($m.Count -eq 1){ return $AE::FromHandle([IntPtr][int64]$m[0].hwnd) }
    if($m.Count -gt 1){ Fail ("several windows match '"+$A.window+"'; pass hwnd") $m }
  }
  Fail ("no open window matches '"+$A.window+"'")
}
function Front($w){
  $h=[IntPtr][int64]$w.Current.NativeWindowHandle
  if([SammyUia.W]::GetForegroundWindow() -eq $h){return $true}
  if([SammyUia.W]::IsIconic($h)){ [void][SammyUia.W]::ShowWindow($h,9) }
  try{ $w.SetFocus() }catch{}
  if([SammyUia.W]::GetForegroundWindow() -ne $h){ [void][SammyUia.W]::SetForegroundWindow($h) }
  if([SammyUia.W]::GetForegroundWindow() -ne $h){ [SammyUia.W]::keybd_event(0x12,0,0,[UIntPtr]::Zero); [SammyUia.W]::keybd_event(0x12,0,2,[UIntPtr]::Zero); [void][SammyUia.W]::SetForegroundWindow($h) }
  Start-Sleep -Milliseconds 200
  return ([SammyUia.W]::GetForegroundWindow() -eq $h)
}
function Info($e){
  $c=$e.Current; $r=[ordered]@{type=($c.ControlType.ProgrammaticName -replace '^ControlType\.','');name=$c.Name;id=$c.AutomationId}
  if(-not $c.IsEnabled){$r.disabled=$true}
  $v=Pat $e ([System.Windows.Automation.ValuePattern]::Pattern); if($v -and -not $c.IsPassword){ $s=[string]$v.Current.Value; if($s){$r.value=$s.Substring(0,[Math]::Min(120,$s.Length))} }
  $t=Pat $e ([System.Windows.Automation.TogglePattern]::Pattern); if($t){$r.toggle=[string]$t.Current.ToggleState}
  $x=Pat $e ([System.Windows.Automation.ExpandCollapsePattern]::Pattern); if($x){$r.expand=[string]$x.Current.ExpandCollapseState}
  $si=Pat $e ([System.Windows.Automation.SelectionItemPattern]::Pattern); if($si -and $si.Current.IsSelected){$r.selected=$true}
  if(Pat $e ([System.Windows.Automation.InvokePattern]::Pattern)){$r.invoke=$true}
  return $r
}
function Find($root){
  $cs=@()
  if($A.automationId){ $cs=@($root.FindAll($TS::Descendants,(New-Object System.Windows.Automation.PropertyCondition($AE::AutomationIdProperty,[string]$A.automationId)))) }
  elseif($A.name){
    $cs=@($root.FindAll($TS::Descendants,(New-Object System.Windows.Automation.PropertyCondition($AE::NameProperty,[string]$A.name,[System.Windows.Automation.PropertyConditionFlags]::IgnoreCase))))
    if(-not $cs.Count){ $q=([string]$A.name).ToLower(); $script:seen=0; $acc=New-Object System.Collections.ArrayList
      function Scan($e,$d){ if($script:seen -ge 4000 -or $d -gt 30){return}; $ch=$WK.GetFirstChild($e); while($ch){ $script:seen++; if($ch.Current.Name.ToLower().Contains($q)){[void]$acc.Add($ch)}; Scan $ch ($d+1); $ch=$WK.GetNextSibling($ch) } }
      Scan $root 0; $cs=@($acc) }
  } else { $f=$AE::FocusedElement; if($f){$cs=@($f)} }
  if($A.controlType){ $ct=([string]$A.controlType).ToLower(); $cs=@($cs|Where-Object{ ($_.Current.ControlType.ProgrammaticName -replace '^ControlType\.','').ToLower() -eq $ct }) }
  if($cs.Count -gt 1){ $on=@($cs|Where-Object{ $_.Current.IsEnabled -and -not $_.Current.IsOffscreen }); if($on.Count){$cs=$on} }
  if(-not $cs.Count){ Fail ("no control matches "+$(if($A.automationId){"automationId '"+$A.automationId+"'"}elseif($A.name){"name '"+$A.name+"'"}else{'(focused)'})) }
  if($null -ne $A.index){ $i=[int]$A.index; if($i -ge $cs.Count){Fail ("index "+$i+" out of range; "+$cs.Count+" match")}; return $cs[$i] }
  if($cs.Count -gt 1){ Fail ("several controls match; pass index, controlType or automationId") @($cs|Select-Object -First 12|ForEach-Object{Info $_}) }
  return $cs[0]
}
# A named control, else the window's focused control if it holds text, else its first Document / Edit.
function Pick($w){
  if($A.name -or $A.automationId){ return Find $w }
  $f=$AE::FocusedElement; $e=$null
  if($f -and [int64](TopOf $f) -eq [int64]$w.Current.NativeWindowHandle){ $e=$f }
  if($e -and ((Pat $e ([System.Windows.Automation.TextPattern]::Pattern)) -or (Pat $e ([System.Windows.Automation.ValuePattern]::Pattern)))){ return $e }
  foreach($ct in @([System.Windows.Automation.ControlType]::Document,[System.Windows.Automation.ControlType]::Edit)){
    $d=$w.FindFirst($TS::Descendants,(New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty,$ct))); if($d){ return $d } }
  if($e){ return $e }; Fail 'no text control found; pass name or automationId'
}
function ReadEl($e){
  $r=Info $e; $tp=Pat $e ([System.Windows.Automation.TextPattern]::Pattern)
  if($tp){ $r.text=$tp.DocumentRange.GetText([int]$(if($A.maxChars){$A.maxChars}else{4000})) }
  elseif($r.value){ $vp=Pat $e ([System.Windows.Automation.ValuePattern]::Pattern); $r.text=[string]$vp.Current.Value }
  return $r
}
switch([string]$A.action){
 'windows' { $fg=[int64][SammyUia.W]::GetForegroundWindow(); Emit ([ordered]@{ok=$true;foreground=$fg;windows=@(Tops)}) }
 'focus' { $w=Win; $ok=Front $w; $r=WRow $w; Emit ([ordered]@{ok=$ok;window=$r;error=$(if($ok){$null}else{'Windows refused to bring it to the front'})}) }
 'tree' {
  $w=Win; $max=[int]$(if($A.max){$A.max}else{150}); $md=[int]$(if($A.depth){$A.depth}else{8}); $all=[bool]$A.offscreen
  $rows=New-Object System.Collections.ArrayList; $script:trunc=$false
  function Walk($e,$d){
    if($rows.Count -ge $max){$script:trunc=$true;return}
    $c=$e.Current; if($c.IsOffscreen -and -not $all -and $d -gt 0){return}
    $nd=$d; $i=Info $e
    if($c.Name -or $c.AutomationId -or $i.value -or $i.toggle){ $i.d=$d; [void]$rows.Add($i) } else { $nd=$d-1 }
    if($d -ge $md){return}
    $ch=$WK.GetFirstChild($e); while($ch){ Walk $ch ($nd+1); $ch=$WK.GetNextSibling($ch) } }
  Walk $w 0; Emit ([ordered]@{ok=$true;window=(WRow $w);truncated=$script:trunc;rows=@($rows)}) }
 'click' {
  $w=Win; $e=Find $w; $m=[string]$(if($A.mode){$A.mode}else{'auto'}); $how=$null
  $ip=Pat $e ([System.Windows.Automation.InvokePattern]::Pattern); $tp=Pat $e ([System.Windows.Automation.TogglePattern]::Pattern)
  $sp=Pat $e ([System.Windows.Automation.SelectionItemPattern]::Pattern); $xp=Pat $e ([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
  if(-not $how -and $ip -and ($m -eq 'auto' -or $m -eq 'invoke')){ $ip.Invoke(); $how='invoke' }
  if(-not $how -and $tp -and ($m -eq 'auto' -or $m -eq 'toggle')){ $tp.Toggle(); $how='toggle' }
  if(-not $how -and $sp -and ($m -eq 'auto' -or $m -eq 'select')){ $sp.Select(); $how='select' }
  if(-not $how -and $xp -and ($m -eq 'auto' -or $m -eq 'expand')){ if([string]$xp.Current.ExpandCollapseState -eq 'Collapsed'){$xp.Expand();$how='expand'}else{$xp.Collapse();$how='collapse'} }
  if(-not $how -and $m -eq 'focus'){ $e.SetFocus(); $how='focus' }
  if(-not $how -and ($m -eq 'auto' -or $m -eq 'pointer')){
    if(-not (Front $w)){ Fail 'could not bring the window to the front for a pointer click' }
    $pt=New-Object System.Windows.Point; if(-not $e.TryGetClickablePoint([ref]$pt)){ $b=$e.Current.BoundingRectangle; if($b.IsEmpty){Fail 'control has no on-screen position'}; $pt=New-Object System.Windows.Point(($b.Left+$b.Width/2),($b.Top+$b.Height/2)) }
    [void][SammyUia.W]::SetCursorPos([int]$pt.X,[int]$pt.Y); [SammyUia.W]::mouse_event(2,0,0,0,[UIntPtr]::Zero); [SammyUia.W]::mouse_event(4,0,0,0,[UIntPtr]::Zero); $how='pointer' }
  if(-not $how){ Fail ("control does not support mode '"+$m+"'") }
  Start-Sleep -Milliseconds 200; $after=$null; try{ $after=Info $e }catch{}
  Emit ([ordered]@{ok=$true;method=$how;control=$after;window=(WRow $w)}) }
 'type' {
  $w=Win; if(-not ($A.name -or $A.automationId) -and $A.method -ne 'set'){ if(-not (Front $w)){ Fail 'could not bring the window to the front; keys not sent' } }
  $e=Pick $w; $vp=Pat $e ([System.Windows.Automation.ValuePattern]::Pattern); $how=$null
  if($A.method -eq 'set'){ if(-not $vp -or $vp.Current.IsReadOnly){Fail 'control has no writable value; use method keys'}; $vp.SetValue([string]$A.text); $how='set' }
  else {
    if(-not (Front $w)){ Fail 'could not bring the window to the front; keys not sent' }
    try{ $e.SetFocus() }catch{}
    if([int64][SammyUia.W]::GetForegroundWindow() -ne [int64]$w.Current.NativeWindowHandle){ Fail 'focus moved away; keys not sent' }
    [System.Windows.Forms.SendKeys]::SendWait([string]$A.keys); $how='keys' }
  Start-Sleep -Milliseconds 250
  Emit ([ordered]@{ok=$true;method=$how;control=(ReadEl $e);window=(WRow $w)}) }
 'keys' {
  $w=Win; if(-not (Front $w)){ Fail 'could not bring the window to the front; keys not sent' }
  $n=[int]$(if($A.repeat){$A.repeat}else{1}); for($i=0;$i -lt $n;$i++){ [System.Windows.Forms.SendKeys]::SendWait([string]$A.keys) }
  Start-Sleep -Milliseconds 200; $fg=[SammyUia.W]::GetForegroundWindow(); $fr=$null; try{$fr=WRow ($AE::FromHandle($fg))}catch{}
  Emit ([ordered]@{ok=$true;window=(WRow $w);foregroundAfter=$fr}) }
 'read' {
  $w=Win; $e=Pick $w
  Emit ([ordered]@{ok=$true;control=(ReadEl $e);window=(WRow $w)}) }
 'close' {
  if(-not $A.hwnd){ Fail 'close needs the exact hwnd from the windows list' }
  $w=Win; $r=WRow $w; $wp=Pat $w ([System.Windows.Automation.WindowPattern]::Pattern); if(-not $wp){Fail 'window cannot be closed through UI Automation'}
  $wp.Close(); Emit ([ordered]@{ok=$true;closed=$r}) }
 'startapps' {
  $apps=@(); try{ $apps=@(Get-StartApps|ForEach-Object{[ordered]@{name=$_.Name;appId=$_.AppID}}) }catch{}
  $lnk=@(); foreach($p in @("$env:ProgramData\Microsoft\Windows\Start Menu\Programs","$env:APPDATA\Microsoft\Windows\Start Menu\Programs")){ if(Test-Path $p){ $lnk+=@(Get-ChildItem $p -Recurse -Filter *.lnk -ErrorAction SilentlyContinue|ForEach-Object{[ordered]@{name=$_.BaseName;path=$_.FullName}}) } }
  Emit ([ordered]@{ok=$true;apps=$apps;links=$lnk}) }
 default { Fail ("unknown action '"+$A.action+"'") }
}
`;

// The program is ~12K characters; as UTF-16 base64 it would brush the 32,767-
// character command-line limit. So -EncodedCommand carries only a fixed
// bootstrap, and the program itself rides in an environment variable (UTF-8
// base64), exactly like the arguments.
const PS_B64 = Buffer.from(PS_UIA, 'utf8').toString('base64');
const BOOT = "Invoke-Expression ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:SAMMY_UIA_PS)))";
const ENCODED = Buffer.from(BOOT, 'utf16le').toString('base64');
const DLL = path.join(os.tmpdir(), `SammyUia_${crypto.createHash('sha1').update(PS_UIA).digest('hex').slice(0, 10)}.dll`);

/**
 * Run one UIA action. Resolves to the parsed JSON result ({ ok, ... }); never
 * rejects — a timeout or a PowerShell failure comes back as { ok:false, error }.
 */
export function runUia(action, args = {}, { timeoutMs = 25_000 } = {}) {
  const payload = Buffer.from(JSON.stringify({ ...args, action }), 'utf8').toString('base64');
  return new Promise((resolve) => {
    let out = '', err = '', done = false;
    const child = spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', ENCODED], {
      windowsHide: true,
      env: { ...process.env, SAMMY_UIA_PS: PS_B64, SAMMY_UIA_ARGS: payload, SAMMY_UIA_DLL: DLL },
    });
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } finish({ ok: false, error: `uia_timeout after ${timeoutMs}ms (${action})` }); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => finish({ ok: false, error: 'uia_spawn_failed: ' + e.message }));
    child.on('close', () => {
      const text = out.replace(/^\uFEFF/, '').trim();
      try { finish(JSON.parse(text)); }
      catch { finish({ ok: false, error: 'uia_failed: ' + (cleanPsError(err) || text.slice(0, 300) || 'no output') }); }
    });
  });
}

function cleanPsError(s) {
  const t = String(s || '').replace(/#< CLIXML[\s\S]*?<\/Objs>/g, '').trim();
  return t.split(/\r?\n/).filter((l) => l.trim() && !/^\s*(At line|\+|CategoryInfo|FullyQualifiedErrorId)/.test(l)).slice(0, 3).join(' ').slice(0, 300);
}

// ── Keys: a person's names for keys → SendKeys syntax ──────────────────────
const KEY_MAP = {
  enter: '{ENTER}', return: '{ENTER}', tab: '{TAB}', esc: '{ESC}', escape: '{ESC}',
  backspace: '{BACKSPACE}', delete: '{DELETE}', del: '{DELETE}', space: ' ',
  up: '{UP}', down: '{DOWN}', left: '{LEFT}', right: '{RIGHT}',
  home: '{HOME}', end: '{END}', pageup: '{PGUP}', pagedown: '{PGDN}', insert: '{INSERT}',
  f1: '{F1}', f2: '{F2}', f3: '{F3}', f4: '{F4}', f5: '{F5}', f6: '{F6}',
  f7: '{F7}', f8: '{F8}', f9: '{F9}', f10: '{F10}', f11: '{F11}', f12: '{F12}',
};
const MOD_MAP = { ctrl: '^', control: '^', alt: '%', shift: '+' };

/** "ctrl+s", "alt+f4", "enter", "ctrl+shift+t" → SendKeys syntax, or null. */
export function toSendKeys(combo) {
  const parts = String(combo || '').toLowerCase().split('+').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  let mods = '';
  let key = null;
  for (const p of parts) {
    if (MOD_MAP[p]) { mods += MOD_MAP[p]; continue; }
    if (key) return null; // two non-modifier keys is not one combination
    if (KEY_MAP[p]) key = KEY_MAP[p];
    else if (/^[a-z0-9]$/.test(p)) key = p;
    else return null;
  }
  if (!key) return null;
  return mods + (mods && key.length > 1 && !key.startsWith('{') ? `(${key})` : key);
}

/** Literal text → a SendKeys string that types exactly that text. */
export function escapeSendKeys(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').replace(/[+^%~(){}[\]\n\t]/g, (c) => (c === '\n' ? '{ENTER}' : c === '\t' ? '{TAB}' : `{${c}}`));
}

// ── Public API, one function per action ────────────────────────────────────
// `target` is { hwnd } or { window: 'title or process' }; empty = foreground window.
const pick = (t = {}) => {
  const o = {};
  if (t.hwnd) o.hwnd = Number(t.hwnd);
  else if (t.window) o.window = String(t.window);
  return o;
};

export const listWindows = () => runUia('windows', {}, { timeoutMs: 20_000 });
export const focusWindow = (target) => runUia('focus', pick(target));

/** Compact control tree of a window: rows of { d, type, name, id, value?, toggle?, ... }. */
export async function readTree(target = {}, { depth = 8, max = 150, offscreen = false } = {}) {
  const r = await runUia('tree', { ...pick(target), depth: clamp(depth, 1, 20, 8), max: clamp(max, 10, 500, 150), offscreen: Boolean(offscreen) }, { timeoutMs: 40_000 });
  if (r?.ok) r.text = formatTree(r.rows || []);
  return r;
}

export const clickControl = (target, { name, automationId, controlType, index, mode } = {}) =>
  runUia('click', { ...pick(target), ...sel({ name, automationId, controlType, index }), ...(mode ? { mode } : {}) });

/** Type literal text. method 'keys' (default: focus + keystrokes) or 'set' (UIA ValuePattern, replaces the value). */
export function typeInto(target, text, { name, automationId, controlType, index, method = 'keys' } = {}) {
  const s = String(text ?? '');
  const args = { ...pick(target), ...sel({ name, automationId, controlType, index }), method };
  if (method === 'set') args.text = s; else args.keys = escapeSendKeys(s);
  return runUia('type', args, { timeoutMs: 30_000 + Math.min(60_000, s.length * 20) });
}

/** Press a named key combination ("ctrl+s", "enter") — never a raw SendKeys string from a model. */
export function pressKeys(target, combo, { repeat = 1 } = {}) {
  const keys = toSendKeys(combo);
  if (!keys) return Promise.resolve({ ok: false, error: `"${combo}" is not a key I can press — use names like enter, tab, esc, ctrl+s, alt+f4` });
  return runUia('keys', { ...pick(target), keys, repeat: clamp(repeat, 1, 50, 1) });
}

export const readControl = (target, { name, automationId, controlType, index, maxChars } = {}) =>
  runUia('read', { ...pick(target), ...sel({ name, automationId, controlType, index }), ...(maxChars ? { maxChars: clamp(maxChars, 100, 20000, 4000) } : {}) });

export const closeWindow = (hwnd) => runUia('close', { hwnd: Number(hwnd) });

function sel({ name, automationId, controlType, index } = {}) {
  const o = {};
  if (automationId) o.automationId = String(automationId);
  else if (name) o.name = String(name);
  if (controlType) o.controlType = String(controlType);
  if (index !== undefined && index !== null && index !== '') o.index = Number(index);
  return o;
}
function clamp(v, lo, hi, dflt) { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : dflt; }

/** Rows → the compact text the planner reads:  `  Button "Seven" #num7Button [invoke]`. */
export function formatTree(rows) {
  return (rows || []).map((r) => {
    const bits = [];
    if (r.invoke) bits.push('invoke');
    if (r.toggle) bits.push('toggle=' + r.toggle);
    if (r.expand) bits.push(r.expand.toLowerCase());
    if (r.selected) bits.push('selected');
    if (r.disabled) bits.push('disabled');
    const val = r.value && r.value !== r.name ? ` = "${String(r.value).slice(0, 60)}"` : '';
    return `${'  '.repeat(Math.max(0, r.d || 0))}${r.type}${r.name ? ` "${String(r.name).slice(0, 80)}"` : ''}${r.id ? ` #${r.id}` : ''}${val}${bits.length ? ` [${bits.join(', ')}]` : ''}`;
  }).join('\n');
}

// ── "Open app X": Start menu + AppX packages, not a hard-coded list ────────
let _appsCache = null; // { at, apps: [{name, appId?, path?}] }
const APPS_TTL_MS = 10 * 60_000;

/** Every launchable app: Get-StartApps (Win32 + AppX/UWP) plus Start-menu .lnk files. Cached 10 minutes. */
export async function startApps({ refresh = false } = {}) {
  if (!refresh && _appsCache && Date.now() - _appsCache.at < APPS_TTL_MS) return _appsCache.apps;
  const r = await runUia('startapps', {}, { timeoutMs: 30_000 });
  if (!r?.ok) return _appsCache?.apps || [];
  const seen = new Set();
  const apps = [];
  for (const a of r.apps || []) { if (a?.name && a?.appId) { apps.push({ name: a.name, appId: a.appId }); seen.add(a.name.toLowerCase()); } }
  for (const l of r.links || []) { if (l?.name && !seen.has(l.name.toLowerCase())) { apps.push({ name: l.name, path: l.path }); seen.add(l.name.toLowerCase()); } }
  _appsCache = { at: Date.now(), apps };
  return apps;
}

const norm = (s) => String(s || '').toLowerCase().replace(/[®™©]/g, '').replace(/\s+/g, ' ').trim();
const dropVendor = (s) => norm(s).replace(/^(microsoft|windows|google|adobe)\s+/, '');
const NOISE = /\b(uninstall|readme|help|documentation|release notes|website|license|manual|changelog|support)\b/;

/**
 * Pure scorer: which installed app does `query` mean? Returns
 * { best, score, candidates } — best is null when nothing fits, or when the top
 * two are tied (then candidates lists them so the caller can ask).
 */
export function scoreApp(query, apps) {
  const q = norm(query).replace(/^(the|my)\s+/, '').replace(/\s+(app|application|program)$/, '');
  if (!q) return { best: null, score: 0, candidates: [] };
  const qWords = q.split(' ');
  const scored = [];
  for (const a of apps || []) {
    const n = norm(a.name);
    if (!n) continue;
    let s = 0;
    if (n === q) s = 100;
    else if (dropVendor(n) === q || dropVendor(n) === dropVendor(q)) s = 90;
    else if (n.startsWith(q + ' ') || dropVendor(n).startsWith(q + ' ')) s = 75;
    else if (new RegExp(`(^|\\s)${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`).test(n)) s = 60;
    else if (q.length >= 4 && n.split(' ').some((w) => w.startsWith(q))) s = 45;   // a word starting with it, never a mid-word hit (spreadsheet contains "reads")
    else if (qWords.length > 1 && qWords.every((w) => n.split(' ').includes(w))) s = 40;
    if (!s) continue;
    if (NOISE.test(n)) s -= 50;
    s -= Math.min(10, Math.max(0, n.length - q.length) / 4); // prefer the shorter, closer name
    if (a.appId) s += 1; // a Start-menu app beats a stray shortcut of the same name
    if (s > 0) scored.push({ ...a, score: Math.round(s * 10) / 10 });
  }
  scored.sort((x, y) => y.score - x.score);
  const top = scored[0];
  if (!top || top.score < 30) return { best: null, score: top?.score || 0, candidates: scored.slice(0, 5) };
  const second = scored[1];
  if (second && second.score === top.score && norm(second.name) !== norm(top.name)) return { best: null, score: top.score, candidates: scored.slice(0, 5), ambiguous: true };
  return { best: top, score: top.score, candidates: scored.slice(0, 5) };
}

/** Launch a resolved app: AppX/Start-menu app by AppID through shell:AppsFolder, or a .lnk by path. */
export function launchResolved(app) {
  const target = app?.appId ? `shell:AppsFolder\\${app.appId}` : app?.path;
  if (!target) return { ok: false, error: 'nothing to launch' };
  try {
    const c = spawn('explorer.exe', [target], { detached: true, stdio: 'ignore', windowsHide: true });
    c.on('error', () => {});
    c.unref();
    return { ok: true, launched: target };
  } catch (e) {
    return { ok: false, error: 'launch_failed: ' + String(e?.message || e) };
  }
}

/**
 * Wait for a NEW top-level window (an hwnd that was not there before) to appear,
 * preferring one whose title/process matches any of `names`. The evidence that a
 * launch worked — packaged apps live under ApplicationFrameHost, so matching on
 * the process name alone would miss them.
 */
export async function waitForNewWindow(beforeHwnds, names = [], { settleMs = 12_000 } = {}) {
  const before = new Set((beforeHwnds || []).map(Number));
  const wants = names.map(norm).filter(Boolean);
  const deadline = Date.now() + settleMs;
  let fallback = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 700));
    const r = await listWindows();
    if (!r?.ok) continue;
    const fresh = (r.windows || []).filter((w) => !before.has(Number(w.hwnd)));
    const hit = fresh.find((w) => wants.some((n) => norm(w.title).includes(n) || norm(w.process).includes(n.replace(/\s+/g, ''))));
    if (hit) return { window: hit, matched: true };
    if (fresh.length && !fallback) fallback = fresh[0];
  }
  return fallback ? { window: fallback, matched: false } : null;
}
