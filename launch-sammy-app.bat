@echo off
REM ── Launch Sammy DESKTOP APP (Electron) — fresh, in the FOREGROUND ──────
title Sammy Launcher
cd /d "%~dp0"

REM 1) Kill any stale server/launcher windows from before (fresh start)
taskkill /F /FI "WINDOWTITLE eq SAMMY*" /T >nul 2>&1

REM 2) If a server is already listening on 8787, reuse it — otherwise the
REM    Electron app starts its own. Either way the WINDOW comes up.
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$h = $null; try { $h = Invoke-RestMethod -Uri 'http://localhost:8787/api/health' -TimeoutSec 2 } catch {};" ^
  "if ($h) { Write-Host 'Server already up - opening window on top' } else { Write-Host 'Starting fresh Sammy (server + window)...' }"

REM 3) Start the real Electron app (its main.mjs waits for the server,
REM    opens the window, and force-foregrounds it via showWindow()).
start "Sammy App" cmd /c "npx electron ."

echo.
echo Sammy window should be on your screen now. If anything ever buries it,
echo double-click FORCE_FRONT.bat to yank it back to the front.
timeout /t 3 >nul
