# Registers Sammy Browser with Windows as a web browser for THIS user (HKCU, no admin),
# so it appears in Settings > Default apps. Windows requires the user to pick the
# default there; no app may set it silently.
#   powershell -ExecutionPolicy Bypass -File scripts\register-default-browser.ps1            # register + open Settings
#   powershell -ExecutionPolicy Bypass -File scripts\register-default-browser.ps1 -Unregister
param([switch]$Unregister)

$root    = Split-Path -Parent $PSScriptRoot
$name    = 'Sammy Browser'
$key     = 'SammyBrowser'
$progId  = 'SammyBrowserHTML'
$icon    = Join-Path $root 'build\icon.ico'
$launch  = '"' + "$env:WINDIR\System32\wscript.exe" + '" "' + (Join-Path $root 'launch-sammy-browser.vbs') + '"'

$clients = "HKCU:\Software\Clients\StartMenuInternet\$key"
$classes = "HKCU:\Software\Classes\$progId"

if ($Unregister) {
  Remove-Item $clients -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $classes -Recurse -Force -ErrorAction SilentlyContinue
  Remove-ItemProperty 'HKCU:\Software\RegisteredApplications' -Name $name -ErrorAction SilentlyContinue
  Write-Output 'Sammy Browser unregistered.'
  exit 0
}

function Set-Default($path, $value) { New-Item -Path $path -Force | Out-Null; Set-ItemProperty -Path $path -Name '(default)' -Value $value }

# The document type Windows hands links and pages to.
Set-Default $classes 'Sammy Browser Document'
Set-Default "$classes\DefaultIcon" "$icon,0"
Set-Default "$classes\shell\open\command" "$launch `"%1`""
New-Item "$classes\Application" -Force | Out-Null
Set-ItemProperty "$classes\Application" -Name ApplicationName -Value $name
Set-ItemProperty "$classes\Application" -Name ApplicationIcon -Value "$icon,0"
Set-ItemProperty "$classes\Application" -Name ApplicationDescription -Value 'The browser with an operator built in.'

# The browser entry and what it can handle.
Set-Default $clients $name
Set-Default "$clients\DefaultIcon" "$icon,0"
Set-Default "$clients\shell\open\command" $launch
New-Item "$clients\Capabilities" -Force | Out-Null
Set-ItemProperty "$clients\Capabilities" -Name ApplicationName -Value $name
Set-ItemProperty "$clients\Capabilities" -Name ApplicationDescription -Value 'The browser with an operator built in.'
Set-ItemProperty "$clients\Capabilities" -Name ApplicationIcon -Value "$icon,0"
New-Item "$clients\Capabilities\URLAssociations" -Force | Out-Null
foreach ($p in 'http', 'https') { Set-ItemProperty "$clients\Capabilities\URLAssociations" -Name $p -Value $progId }
New-Item "$clients\Capabilities\FileAssociations" -Force | Out-Null
foreach ($e in '.htm', '.html', '.shtml', '.xhtml', '.svg', '.pdf') { Set-ItemProperty "$clients\Capabilities\FileAssociations" -Name $e -Value $progId }
New-Item "$clients\Capabilities\StartMenu" -Force | Out-Null
Set-ItemProperty "$clients\Capabilities\StartMenu" -Name StartMenuInternet -Value $key

New-Item 'HKCU:\Software\RegisteredApplications' -Force | Out-Null
Set-ItemProperty 'HKCU:\Software\RegisteredApplications' -Name $name -Value "Software\Clients\StartMenuInternet\$key\Capabilities"

Write-Output 'Sammy Browser registered. Opening Default apps - click "Set default" there.'
Start-Process ('ms-settings:defaultapps?registeredAppUser=' + [uri]::EscapeDataString($name))
