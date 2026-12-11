@echo off
REM ── EMERGENCY: force the Sammy window to the FRONT ─────────────────────
REM Double-click this any time Sammy is stuck in the background.
REM Works on the Electron window OR a browser tab with "Sammy" in the title.
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
 "Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class W{[DllImport(\"\"user32.dll\"\")]public static extern bool SetForegroundWindow(IntPtr h);[DllImport(\"\"user32.dll\"\")]public static extern bool ShowWindow(IntPtr h,int c);[DllImport(\"\"user32.dll\"\")]public static extern bool BringWindowToTop(IntPtr h);}' ; " ^
 "$p = Get-Process | Where-Object { $_.MainWindowTitle -match 'Sammy' } | Select-Object -First 1 ; " ^
 "if ($p) { [W]::ShowWindow($p.MainWindowHandle, 9) | Out-Null; [W]::BringWindowToTop($p.MainWindowHandle) | Out-Null; [W]::SetForegroundWindow($p.MainWindowHandle) | Out-Null; Write-Host ('FORCED FRONT: ' + $p.MainWindowTitle) } else { Write-Host 'No window with Sammy in the title found.' }"
timeout /t 2 >nul
