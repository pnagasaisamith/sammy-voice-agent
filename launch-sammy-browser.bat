@echo off
rem Sammy Browser: starts Sammy (if it is not already running), then the browser.
rem Windows runs this (via launch-sammy-browser.vbs) for links once Sammy Browser is the default.
cd /d "%~dp0"
"%SystemRoot%\System32\curl.exe" -s -o nul -m 2 http://localhost:8787/api/v3/mode
if errorlevel 1 (
  start "" /min node server.js
  rem give Sammy a moment; the browser also waits and retries on its own
  "%SystemRoot%\System32\timeout.exe" /t 3 /nobreak >nul
)
set ELECTRON_RUN_AS_NODE=
start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0electron\sammy-browser.mjs" %*
