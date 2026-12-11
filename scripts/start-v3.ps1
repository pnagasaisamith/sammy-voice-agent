# ─────────────────────────────────────────────────────────────────────────────
# scripts/start-v3.ps1 — BRING UP EVERYTHING THE V3 AGENT LOOP NEEDS.
#
#   powershell -ExecutionPolicy Bypass -File scripts\start-v3.ps1
#
# Starts three things, each DETACHED and each checked for readiness rather than
# assumed. Detached matters: a browser or proxy spawned as a child of the shell
# that launched it dies when that shell exits, which looks exactly like "the
# integration is broken".
#
#   1. Headroom proxy   127.0.0.1:8791   token compression (optional)
#   2. Sammy Browser    CDP on :9222     dedicated Chromium, isolated profile
#   3. Sammy server     127.0.0.1:8787   /api/v3/* + Mission Console
#
# Headroom is pinned to 8791 ON PURPOSE. Its client defaults to 8787 — Sammy's
# own port — and left at the default it POSTs /v1/compress into Sammy's Express
# app and gets a 404 that looks like a Headroom bug.
# ─────────────────────────────────────────────────────────────────────────────

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Test-Port([int]$Port) {
  $null -ne (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
}

function Wait-Url([string]$Url, [int]$Seconds = 40, [string]$Label = 'service') {
  for ($i = 0; $i -lt $Seconds; $i++) {
    try { Invoke-WebRequest -Uri $Url -TimeoutSec 2 -UseBasicParsing | Out-Null; return $true } catch {}
    Start-Sleep -Seconds 1
  }
  Write-Host "  ! $Label did not become ready at $Url" -ForegroundColor Yellow
  return $false
}

Write-Host "`n  Sammy v3 — starting`n" -ForegroundColor Cyan

# ── 1. Headroom proxy (optional: Sammy runs fine without it, just uses more tokens)
if (Test-Port 8791) {
  Write-Host "  = headroom proxy already on :8791" -ForegroundColor DarkGray
} else {
  $hr = Get-Command headroom -ErrorAction SilentlyContinue
  if ($hr) {
    Start-Process -FilePath $hr.Source -ArgumentList "proxy","--port","8791","--host","127.0.0.1" -WindowStyle Hidden | Out-Null
    if (Wait-Url "http://127.0.0.1:8791/health" 45 "headroom") { Write-Host "  + headroom proxy   :8791" -ForegroundColor Green }
  } else {
    Write-Host "  - headroom not installed (pip install `"headroom-ai[all]`") — running without compression" -ForegroundColor DarkGray
  }
}

# ── 2. Sammy Browser
if (Test-Port 9222) {
  Write-Host "  = Sammy Browser already on :9222" -ForegroundColor DarkGray
} else {
  $chrome = @(
    "C:\Program Files\Google\Chrome\Application\chrome.exe",
    "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
    "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
  ) | Where-Object { Test-Path $_ } | Select-Object -First 1

  if ($chrome) {
    $prof = Join-Path $env:TEMP "sammy-browser-profile"
    New-Item -ItemType Directory -Force $prof | Out-Null
    Start-Process -FilePath $chrome -ArgumentList `
      "--remote-debugging-port=9222","--user-data-dir=$prof","--no-first-run",`
      "--no-default-browser-check","--disable-features=Translate","--new-window","about:blank" | Out-Null
    if (Wait-Url "http://127.0.0.1:9222/json/version" 30 "Sammy Browser") {
      Write-Host "  + Sammy Browser    :9222  (isolated profile: $prof)" -ForegroundColor Green
    }
  } else {
    Write-Host "  ! no Chrome or Edge found — browser missions cannot run" -ForegroundColor Red
  }
}

# ── 3. Sammy server
if (Test-Port 8787) {
  Write-Host "  = Sammy server already on :8787" -ForegroundColor DarkGray
} else {
  Start-Process -FilePath "node" -ArgumentList "server.js" -WindowStyle Hidden `
    -RedirectStandardOutput "sammy-v3-out.log" -RedirectStandardError "sammy-v3-err.log" | Out-Null
  if (Wait-Url "http://127.0.0.1:8787/api/health" 60 "Sammy server") {
    Write-Host "  + Sammy server     :8787" -ForegroundColor Green
  }
}

Write-Host ""
try {
  $s = Invoke-RestMethod -Uri "http://127.0.0.1:8787/api/v3/status" -TimeoutSec 6
  Write-Host "  browser open : $($s.browser.open)"
  Write-Host "  model ready  : $($s.models.structuredAvailable)"
  Write-Host "  headroom     : $($s.headroom.available)"
  Write-Host "  tools        : $($s.tools.Count)"
} catch { Write-Host "  ! /api/v3/status unreachable: $_" -ForegroundColor Yellow }

Write-Host "`n  Mission Console -> http://127.0.0.1:8787/mission.html`n" -ForegroundColor Cyan
