# Sammy remote-desktop helper (Windows PowerShell 5.1). A LONG-RUNNING process: one process serves many frames and
# input events, because spawning PowerShell per screenshot costs ~2 s and makes a live view impossible.
#
# It is started ONLY by agent/v3/desktopHelper.js, which is only reachable through the token-gated phone bridge after
# the user turned "Allow remote screen and control" on. It reads one command per line on stdin and answers one line
# on stdout:   <id> OK <values...>      or      <id> ERR <message>
# Screen positions are FRACTIONS (0..1) of the primary screen, so the phone never needs to know the DPI or resolution.
#
#   info                       -> OK <screenW> <screenH>
#   frame <maxW> <quality>     -> OK <w> <h> <cursorFx> <cursorFy> <jpegBase64>
#   move|down|up <fx> <fy> [L|R]
#   click <fx> <fy> [L|R|D]    (D = double click)
#   wheel <steps>              (positive = scroll DOWN, one step = one notch)
#   key <combo>                ("enter", "ctrl+c", "alt+tab", "win", "ctrl+shift+esc")
#   text <base64-utf8>         (typed as real Unicode key events; "\n" presses Enter)
#   pos                        -> OK <x> <y>   (physical pixels)
#   quit
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class SammyW {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION u; }
  public static void Unicode(string s) {
    foreach (char c in s) {
      INPUT[] a = new INPUT[2];
      a[0].type = 1; a[0].u.ki.wScan = c; a[0].u.ki.dwFlags = 0x4;
      a[1].type = 1; a[1].u.ki.wScan = c; a[1].u.ki.dwFlags = 0x4 | 0x2;
      SendInput(2, a, Marshal.SizeOf(typeof(INPUT)));
    }
  }
}
'@
[void][SammyW]::SetProcessDPIAware()

$VK = @{
  enter=0x0D; return=0x0D; esc=0x1B; escape=0x1B; tab=0x09; space=0x20; backspace=0x08; delete=0x2E; del=0x2E; insert=0x2D
  home=0x24; end=0x23; pageup=0x21; pagedown=0x22; left=0x25; up=0x26; right=0x27; down=0x28
  win=0x5B; windows=0x5B; ctrl=0x11; control=0x11; shift=0x10; alt=0x12; menu=0x5D; capslock=0x14; printscreen=0x2C
  f1=0x70; f2=0x71; f3=0x72; f4=0x73; f5=0x74; f6=0x75; f7=0x76; f8=0x77; f9=0x78; f10=0x79; f11=0x7A; f12=0x7B
  volumeup=0xAF; volumedown=0xAE; mute=0xAD; playpause=0xB3; nexttrack=0xB0; prevtrack=0xB1
}
$MODS = @('ctrl','control','shift','alt','win','windows')
function SW { [SammyW]::GetSystemMetrics(0) }
function SH { [SammyW]::GetSystemMetrics(1) }
function Px([double]$f, [int]$max) { [int][Math]::Max(0, [Math]::Min($max - 1, [Math]::Round($f * $max))) }
function MoveTo([double]$fx, [double]$fy) { [void][SammyW]::SetCursorPos((Px $fx (SW)), (Px $fy (SH))) }
function Btn([string]$b) { if ($b -eq 'R') { @(0x8, 0x10) } else { @(0x2, 0x4) } }
function VkOf([string]$k) {
  $k = $k.ToLower().Trim()
  if ($VK.ContainsKey($k)) { return [byte]$VK[$k] }
  if ($k.Length -eq 1) { $c = [int][char]$k.ToUpper(); if (($c -ge 65 -and $c -le 90) -or ($c -ge 48 -and $c -le 57)) { return [byte]$c } }
  throw "unknown key '$k'"
}
function Combo([string]$spec) {
  $parts = $spec.ToLower().Split('+') | ForEach-Object { $_.Trim() } | Where-Object { $_ }
  if (-not $parts) { throw 'empty key' }
  $mods = @($parts | Where-Object { $MODS -contains $_ }); $keys = @($parts | Where-Object { $MODS -notcontains $_ })
  if ($keys.Count -gt 1) { throw 'one non-modifier key at most' }
  foreach ($m in $mods) { [SammyW]::keybd_event((VkOf $m), 0, 0, [UIntPtr]::Zero) }
  if ($keys.Count -eq 1) { $v = VkOf $keys[0]; $ext = if (@(0x25,0x26,0x27,0x28,0x21,0x22,0x23,0x24,0x2D,0x2E) -contains $v) { 1 } else { 0 }
    [SammyW]::keybd_event($v, 0, $ext, [UIntPtr]::Zero); [SammyW]::keybd_event($v, 0, ($ext -bor 2), [UIntPtr]::Zero) }
  [Array]::Reverse($mods); foreach ($m in $mods) { [SammyW]::keybd_event((VkOf $m), 0, 2, [UIntPtr]::Zero) }
}
$jpeg = [Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
# Buffers are REUSED between frames: allocating a full-screen bitmap, a Graphics and encoder parameters per frame was most of
# the cost (and made timing jumpy). Scaling uses the fast bilinear mode up to 1280 px wide and high-quality bicubic above it.
$script:full = $null; $script:fg = $null; $script:out = $null; $script:og = $null; $script:ow = 0; $script:oq = ''
$script:ms = New-Object IO.MemoryStream; $script:eps = @{}
$script:cur = [Drawing.Point[]]@((New-Object Drawing.Point 0, 0), (New-Object Drawing.Point 0, 17), (New-Object Drawing.Point 4, 13), (New-Object Drawing.Point 7, 19), (New-Object Drawing.Point 10, 18), (New-Object Drawing.Point 7, 12), (New-Object Drawing.Point 12, 12))
function Frame([int]$maxW, [int]$q) {
  $w = SW; $h = SH
  if (-not $script:full -or $script:full.Width -ne $w -or $script:full.Height -ne $h) {
    if ($script:fg) { $script:fg.Dispose() }; if ($script:full) { $script:full.Dispose() }
    $script:full = New-Object Drawing.Bitmap $w, $h, ([Drawing.Imaging.PixelFormat]::Format32bppRgb)
    $script:fg = [Drawing.Graphics]::FromImage($script:full)
  }
  $script:fg.CopyFromScreen(0, 0, 0, 0, (New-Object Drawing.Size $w, $h))
  $tw = [Math]::Min($maxW, $w); $th = [int][Math]::Round($h * $tw / $w)
  $p = New-Object SammyW+POINT; [void][SammyW]::GetCursorPos([ref]$p)
  $img = $script:full; $g = $script:fg
  if ($tw -lt $w) {
    # Big reductions need the pre-filtering scaler or text turns to jagged mush; near-native sizes can use the fast one.
    $mode = if (($w / $tw) -gt 1.55) { 'HighQualityBilinear' } else { 'Bilinear' }
    if (-not $script:out -or $script:ow -ne $tw -or $script:oq -ne $mode) {
      if ($script:og) { $script:og.Dispose() }; if ($script:out) { $script:out.Dispose() }
      $script:out = New-Object Drawing.Bitmap $tw, $th, ([Drawing.Imaging.PixelFormat]::Format32bppRgb); $script:og = [Drawing.Graphics]::FromImage($script:out)
      $script:og.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::$mode; $script:og.PixelOffsetMode = [Drawing.Drawing2D.PixelOffsetMode]::Half
      $script:ow = $tw; $script:oq = $mode
    }
    $script:og.DrawImage($script:full, 0, 0, $tw, $th); $img = $script:out; $g = $script:og
  }
  # draw the pointer (CopyFromScreen does not include it) so the phone shows exactly where it is
  $k = [Math]::Max(1.0, $tw / 900.0); $px = $p.X * $tw / $w; $py = $p.Y * $th / $h
  $pts = [Drawing.PointF[]]@($script:cur | ForEach-Object { New-Object Drawing.PointF ([single]($px + $_.X * $k)), ([single]($py + $_.Y * $k)) })
  $g.FillPolygon([Drawing.Brushes]::White, $pts); $g.DrawPolygon([Drawing.Pens]::Black, $pts)
  if (-not $script:eps.ContainsKey($q)) { $e = New-Object Drawing.Imaging.EncoderParameters 1; $e.Param[0] = New-Object Drawing.Imaging.EncoderParameter ([Drawing.Imaging.Encoder]::Quality), ([int64]$q); $script:eps[$q] = $e }
  $script:ms.SetLength(0); $img.Save($script:ms, $jpeg, $script:eps[$q])
  "{0} {1} {2:0.0000} {3:0.0000} {4}" -f $tw, $th, ($p.X / $w), ($p.Y / $h), [Convert]::ToBase64String($script:ms.GetBuffer(), 0, [int]$script:ms.Length)
}
function Num($s) { [double]::Parse($s, [Globalization.CultureInfo]::InvariantCulture) }

[Console]::Out.WriteLine('READY'); [Console]::Out.Flush()
while ($true) {
  $line = [Console]::In.ReadLine(); if ($null -eq $line) { break }
  $a = $line.Trim() -split '\s+'; if ($a.Count -lt 2) { continue }
  $id = $a[0]; $cmd = $a[1].ToLower()
  try {
    $res = switch ($cmd) {
      'info'  { "{0} {1}" -f (SW), (SH) }
      'frame' { Frame ([int][Math]::Max(160, [Math]::Min(3840, (Num $a[2])))) ([int][Math]::Max(20, [Math]::Min(95, (Num $a[3])))) }
      'move'  { MoveTo (Num $a[2]) (Num $a[3]); '' }
      'down'  { MoveTo (Num $a[2]) (Num $a[3]); [SammyW]::mouse_event((Btn $a[4])[0], 0, 0, 0, [UIntPtr]::Zero); '' }
      'up'    { MoveTo (Num $a[2]) (Num $a[3]); [SammyW]::mouse_event((Btn $a[4])[1], 0, 0, 0, [UIntPtr]::Zero); '' }
      'click' { MoveTo (Num $a[2]) (Num $a[3]); $b = if ($a[4] -eq 'R') { 'R' } else { 'L' }; $n = if ($a[4] -eq 'D') { 2 } else { 1 }
                for ($i = 0; $i -lt $n; $i++) { [SammyW]::mouse_event((Btn $b)[0], 0, 0, 0, [UIntPtr]::Zero); [SammyW]::mouse_event((Btn $b)[1], 0, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 40 }; '' }
      'rmove' { $p = New-Object SammyW+POINT; [void][SammyW]::GetCursorPos([ref]$p)
                $nx = [int][Math]::Max(0, [Math]::Min((SW) - 1, $p.X + [Math]::Round((Num $a[2]) * (SW)))); $ny = [int][Math]::Max(0, [Math]::Min((SH) - 1, $p.Y + [Math]::Round((Num $a[3]) * (SH))))
                [void][SammyW]::SetCursorPos($nx, $ny); '' }
      'press' { $b = if ($a[2] -eq 'R') { 'R' } else { 'L' }; $n = if ($a[2] -eq 'D') { 2 } else { 1 }
                for ($i = 0; $i -lt $n; $i++) { [SammyW]::mouse_event((Btn $b)[0], 0, 0, 0, [UIntPtr]::Zero); [SammyW]::mouse_event((Btn $b)[1], 0, 0, 0, [UIntPtr]::Zero); Start-Sleep -Milliseconds 40 }; '' }
      'hold'    { [SammyW]::mouse_event((Btn $a[2])[0], 0, 0, 0, [UIntPtr]::Zero); '' }
      'release' { [SammyW]::mouse_event((Btn $a[2])[1], 0, 0, 0, [UIntPtr]::Zero); '' }
      'wheel' { $n = [int][Math]::Max(-30, [Math]::Min(30, (Num $a[2]))); [SammyW]::mouse_event(0x800, 0, 0, (-120 * $n), [UIntPtr]::Zero); '' }
      'key'   { Combo $a[2]; '' }
      'text'  { $t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($a[2])); if ($t.Length -gt 2000) { throw 'text too long' }
                $segs = @($t -split "`n"); for ($i = 0; $i -lt $segs.Count; $i++) { $s = $segs[$i].Replace("`r", ''); if ($s) { [SammyW]::Unicode($s) }; if ($i -lt $segs.Count - 1) { Combo 'enter' } }; '' }
      'pos'   { $p = New-Object SammyW+POINT; [void][SammyW]::GetCursorPos([ref]$p); "{0} {1}" -f $p.X, $p.Y }
      'quit'  { [Console]::Out.WriteLine("$id OK"); [Console]::Out.Flush(); exit 0 }
      default { throw "unknown command '$cmd'" }
    }
    [Console]::Out.WriteLine(("$id OK $res").TrimEnd())
  } catch { [Console]::Out.WriteLine("$id ERR " + ($_.Exception.Message -replace '\s+', ' ')) }
  [Console]::Out.Flush()
}
