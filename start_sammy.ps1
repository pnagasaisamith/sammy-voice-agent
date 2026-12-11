# Launch SAMMY (the real server + dashboard).
#
# 2026-08-22: this used to SendKeys `node index.js` into an existing PowerShell
# window — that started the LEGACY terminal CLI on the pre-understand brain,
# and depended on a hardcoded window handle that broke whenever the PID
# changed. Starts the real server directly now.
#
# Windows PowerShell 5.1 compatible: no ?? / ternary operators.
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$port = $env:PORT
if (-not $port) { $port = "3000" }
Start-Process -FilePath "node" -ArgumentList "server.js" -WorkingDirectory $root
Write-Host "Started Sammy - http://localhost:$port"
