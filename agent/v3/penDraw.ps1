# Draws a picture live in a new Paint window with Sammy's own pen and pointer (penDraw.cs). The last line of output is JSON.
#   -Art     the picture to draw
#   -Canvas  the new file to draw into (created blank here; an existing file is never overwritten)
#   -PlanOnly writes a preview of the strokes to -Canvas and touches nothing on screen
param([Parameter(Mandatory)][string]$Art, [Parameter(Mandatory)][string]$Canvas, [switch]$PlanOnly, [int]$MaxSeconds = 200)
$ErrorActionPreference = 'Stop'
function Out-Result($h) { $h | ConvertTo-Json -Compress -Depth 4 }

Add-Type -AssemblyName System.Drawing, System.Windows.Forms, UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition (Get-Content (Join-Path $PSScriptRoot 'penDraw.cs') -Raw -Encoding UTF8) -ReferencedAssemblies System.Drawing, System.Windows.Forms
if (-not $PlanOnly) { [void][Hand]::SetProcessDpiAwarenessContext([IntPtr](-4)) }      # screen pixels = canvas pixels

if (Test-Path -LiteralPath $Canvas) { Out-Result @{ ok = $false; reason = 'the drawing file already exists' }; exit 0 }
$screenH = if ($PlanOnly) { 1200 } else { [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Height }
$side = [Math]::Max(300, [Math]::Min(600, $screenH - 520))
$plan = [Plan]::From($Art, $side)
$info = @{ width = $plan.Width; height = $plan.Height; strokes = $plan.Strokes; length = $plan.Length; colors = @($plan.Layers | ForEach-Object { $_.Name }) }
if ($PlanOnly) { $plan.Preview($Canvas); $m = $plan.Compare($Canvas); Out-Result ($info + @{ ok = $true; match = [Math]::Round($m[0], 3); clean = [Math]::Round($m[1], 3) }); exit 0 }
if ($plan.Layers.Count -eq 0) { Out-Result ($info + @{ ok = $false; reason = 'the picture is blank' }); exit 0 }
if ($plan.Length -gt 150000 -or $plan.Strokes -gt 6000) { Out-Result ($info + @{ ok = $false; tooDetailed = $true; reason = 'the picture is too detailed to draw by hand' }); exit 0 }

$blank = New-Object System.Drawing.Bitmap $plan.Width, $plan.Height
$g = [System.Drawing.Graphics]::FromImage($blank); $g.Clear([System.Drawing.Color]::White); $g.Dispose()
$blank.Save($Canvas, [System.Drawing.Imaging.ImageFormat]::Png); $blank.Dispose()

$alias = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\mspaint.exe'
if (-not (Test-Path $alias)) { $alias = 'mspaint.exe' }
Start-Process $alias -ArgumentList "`"$Canvas`""
$title = [IO.Path]::GetFileNameWithoutExtension($Canvas)
$proc = $null
for ($i = 0; $i -lt 60 -and -not $proc; $i++) {
  [Threading.Thread]::Sleep(250)
  $proc = Get-Process mspaint -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -like "*$title*" } | Select-Object -First 1
}
if (-not $proc) { Out-Result ($info + @{ ok = $false; reason = 'Paint did not open' }); exit 0 }
$hwnd = $proc.MainWindowHandle

$AE = [System.Windows.Automation.AutomationElement]
$Scope = [System.Windows.Automation.TreeScope]::Descendants
function Find-By($property, $value, $type) {
  $found = $script:win.FindAll($Scope, (New-Object System.Windows.Automation.PropertyCondition($property, $value)))
  foreach ($e in $found) { if (-not $type -or $e.Current.ControlType.ProgrammaticName -eq "ControlType.$type") { return $e } }
}
function Move-To($el, $tag) {
  $r = $el.Current.BoundingRectangle
  [Hand]::Glide([int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2), 320, $tag)
}
function Invoke-Control($el) {
  $p = $null
  foreach ($kind in 'SelectionItem', 'Invoke', 'Toggle') {
    $pattern = ("System.Windows.Automation.${kind}Pattern" -as [type])::Pattern
    if ($el.TryGetCurrentPattern($pattern, [ref]$p)) { if ($kind -eq 'SelectionItem') { $p.Select() } elseif ($kind -eq 'Invoke') { $p.Invoke() } else { $p.Toggle() }; return $true }
  }
  return $false
}

$result = $null
$watch = [Diagnostics.Stopwatch]::StartNew()
try {
  [Threading.Thread]::Sleep(700)
  [void][Hand]::ShowWindow($hwnd, 3)                                                   # maximised, so the canvas fits
  [Hand]::keybd_event(0x12, 0, 0, 0); [void][Hand]::SetForegroundWindow($hwnd); [Hand]::keybd_event(0x12, 0, 2, 0)
  [void][Hand]::SetWindowPos($hwnd, [IntPtr](-1), 0, 0, 0, 0, 0x43)                    # above other windows while drawing
  [Threading.Thread]::Sleep(900)
  $script:win = $AE::FromHandle($hwnd)

  $zoom = Find-By $AE::AutomationIdProperty 'ZoomSliderControl' $null
  $p = $null
  if ($zoom -and $zoom.TryGetCurrentPattern([System.Windows.Automation.RangeValuePattern]::Pattern, [ref]$p) -and $p.Current.Value -ne 100) { $p.SetValue(100); [Threading.Thread]::Sleep(500) }
  $canvasEl = Find-By $AE::AutomationIdProperty 'image' $null
  if (-not $canvasEl) { throw 'I could not find the drawing area in Paint' }
  $rect = $canvasEl.Current.BoundingRectangle
  if ($rect.Width -lt $plan.Width - 2 -or $rect.Height -lt $plan.Height - 2) { throw 'the whole drawing area is not visible in Paint' }
  $ox = [int]$rect.X; $oy = [int]$rect.Y
  $sizeSlider = $null
  foreach ($name in 'Size') { $sizeSlider = Find-By $AE::NameProperty $name 'Slider' }
  if (-not $sizeSlider) { throw 'I could not find the brush size slider' }
  $range = $null
  if (-not $sizeSlider.TryGetCurrentPattern([System.Windows.Automation.RangeValuePattern]::Pattern, [ref]$range)) { throw 'I could not set the brush size' }

  [Hand]::Start($hwnd, (New-Object System.Drawing.Point ([int]($ox + $plan.Width / 2)), ([int]($oy + $plan.Height / 2))))
  $brush = Find-By $AE::NameProperty 'Brushes' 'RadioButton'
  if ($brush) { Move-To $brush 'Brush'; [Hand]::Press('Brush') }

  foreach ($layer in $plan.Layers) {
    $name = $layer.Name
    $swatch = Find-By $AE::NameProperty $name 'ListItem'
    if (-not $swatch) { $swatch = Find-By $AE::NameProperty ($name -replace 'rey', 'ray') 'ListItem' }
    if (-not $swatch) { throw "I could not find the $name colour button" }
    Move-To $swatch $name; [Hand]::Press($name)
    if (-not (Invoke-Control $swatch)) { throw "the $name colour button could not be pressed" }
    foreach ($pass in $layer.Passes) {
      Move-To $sizeSlider "brush size $($pass.Size)"; [Hand]::Press("brush size $($pass.Size)")
      $range.SetValue($pass.Size); [Threading.Thread]::Sleep(120)
      $tag = if ($pass.Size -ge 10) { "colouring $($name.ToLower())" } else { "drawing in $($name.ToLower())" }
      foreach ($stroke in $pass.Strokes) {
        if ($watch.Elapsed.TotalSeconds -gt $MaxSeconds) { throw 'it was taking too long' }
        if (-not [Hand]::Stroke($stroke, $ox, $oy, $tag)) { throw [Hand]::Stopped }
      }
    }
  }

  $save = Find-By $AE::NameProperty 'Save' 'Button'
  $before = (Get-Item -LiteralPath $Canvas).LastWriteTimeUtc
  $saved = $false
  if ($save) {
    Move-To $save 'Save'; [Hand]::Press('Save'); [void](Invoke-Control $save)
    for ($i = 0; $i -lt 20 -and -not $saved; $i++) { [Threading.Thread]::Sleep(250); $saved = (Get-Item -LiteralPath $Canvas).LastWriteTimeUtc -ne $before }
  }
  $result = $info + @{ ok = $true; saved = $saved; seconds = [int]$watch.Elapsed.TotalSeconds }
  if ($saved) { [Threading.Thread]::Sleep(300); $m = $plan.Compare($Canvas); $result.match = [Math]::Round($m[0], 3); $result.clean = [Math]::Round($m[1], 3) }
} catch {
  $result = $info + @{ ok = $false; started = $true; reason = "$($_.Exception.Message)"; seconds = [int]$watch.Elapsed.TotalSeconds }
} finally {
  try { [Hand]::Stop() } catch { }
  [void][Hand]::SetWindowPos($hwnd, [IntPtr](-2), 0, 0, 0, 0, 0x13)                    # no longer always on top
}
Out-Result $result
