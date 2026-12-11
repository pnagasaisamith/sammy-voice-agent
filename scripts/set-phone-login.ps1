# Set the email and password for the Sammy phone app. You type the password here yourself; it is hidden while you
# type, sent only to Sammy on this PC, stored there only as a hash, and never written to a file or log by this script.
$ErrorActionPreference = 'Stop'
$base = 'http://127.0.0.1:8787/api/remote/account'
try { $now = Invoke-RestMethod $base -TimeoutSec 10 }
catch { Write-Host 'Sammy is not running on this PC. Start Sammy, then run this again.'; Read-Host 'Press Enter to close'; exit 1 }

$email = Read-Host ("Email" + $(if ($now.email) { " (press Enter to keep $($now.email))" }))
if (-not $email) { $email = $now.email }

function Read-Secret($prompt) {
  $s = Read-Host $prompt -AsSecureString
  $p = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
  try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($p) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p) }
}
while ($true) {
  $a = Read-Secret 'New password (10+ characters, not shown while you type)'
  if ($a -cne (Read-Secret 'Type it again')) { Write-Host 'They did not match. Try again.'; continue }
  $body = [Text.Encoding]::UTF8.GetBytes((@{ email = $email; password = $a } | ConvertTo-Json -Compress))
  try {
    Invoke-RestMethod $base -Method Post -ContentType 'application/json; charset=utf-8' -Body $body -TimeoutSec 20 | Out-Null
    Write-Host ''
    Write-Host "Done. On your phone sign in with $email and the new password."
    break
  } catch {
    $why = try { ($_.ErrorDetails.Message | ConvertFrom-Json).error } catch { $_.Exception.Message }
    Write-Host "Not saved: $why"
  }
}
$a = $null
Read-Host 'Press Enter to close'
