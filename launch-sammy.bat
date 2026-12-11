@echo off
REM Launch SAMMY (the real server + dashboard) in its own console window.
REM UTF-8 for emojis. Double-click or run.
REM
REM 2026-08-22: this used to run `node index.js` — the LEGACY terminal CLI,
REM which never imports core/reason.js and therefore ran the pre-understand
REM trigger-only brain. Every launcher now boots server.js, the one real
REM Sammy. The old CLI is still available via `npm run cli`.
cd /d "%~dp0"
REM Start the real server in its own console window…
start "SAMMY" cmd /k "chcp 65001 >nul & node server.js"
REM The screen-assistant side panel (Ctrl+Shift+Space). Resident, hidden until asked.
if exist "%~dp0node_modules\electron\dist\electron.exe" start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0electron\assist.mjs"
REM …wait for it to actually answer, then OPEN THE WINDOW on top (2026-09-17:
REM this launcher previously only started the server and never opened any
REM visible window — Sammy appeared to "run in the background").
powershell -NoProfile -ExecutionPolicy Bypass -Command "
  $ok = $false
  foreach ($i in 1..30) {
    try { Invoke-RestMethod -Uri 'http://localhost:8787/api/health' -TimeoutSec 2 | Out-Null; $ok = $true; break } catch { Start-Sleep -Milliseconds 500 }
  }
  if ($ok) {
    Start-Process 'http://localhost:8787'
    Start-Sleep -Seconds 3
    Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class W{[DllImport(\"user32.dll\")]public static extern bool SetForegroundWindow(IntPtr h);[DllImport(\"user32.dll\")]public static extern bool ShowWindow(IntPtr h,int c);[DllImport(\"user32.dll\")]public static extern bool BringWindowToTop(IntPtr h);}'
    $p = Get-Process | Where-Object { $_.MainWindowTitle -match 'Sammy' } | Select-Object -First 1
    if ($p) { [W]::ShowWindow($p.MainWindowHandle, 9) | Out-Null; [W]::BringWindowToTop($p.MainWindowHandle) | Out-Null; [W]::SetForegroundWindow($p.MainWindowHandle) | Out-Null }
  } else { Write-Host 'Sammy server did not come up on 8787.' }
"
