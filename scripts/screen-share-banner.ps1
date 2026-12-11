# screen-share-banner.ps1 — the always-on-top "your screen is being shared" bar (Lane W / Phase 33).
# Shown by agent/v3/screenShareBanner.js ONLY while a phone is watching this PC. It records nothing and talks to nothing:
# its only output is the single line "STOP" on stdout when the user clicks the button; the parent process then ends the stream.
# It also exits by itself if the parent Sammy process disappears, so it can never be left behind.
param([int]$ParentPid = 0, [string]$Who = 'your phone')
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$who = ($Who -replace '[^\w .''-]', '').Trim(); if (-not $who) { $who = 'your phone' }
$f = New-Object System.Windows.Forms.Form
$f.FormBorderStyle = 'None'; $f.TopMost = $true; $f.ShowInTaskbar = $false; $f.StartPosition = 'Manual'
$f.BackColor = [System.Drawing.Color]::FromArgb(176, 28, 28); $f.Size = New-Object System.Drawing.Size(560, 40)
$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$f.Location = New-Object System.Drawing.Point(([int]($wa.X + ($wa.Width - 560) / 2)), ($wa.Y + 4))
$l = New-Object System.Windows.Forms.Label
$l.Text = "  Your screen is being shared with $who"; $l.ForeColor = [System.Drawing.Color]::White
$l.Font = New-Object System.Drawing.Font('Segoe UI', 11, [System.Drawing.FontStyle]::Bold)
$l.AutoSize = $false; $l.Size = New-Object System.Drawing.Size(400, 40); $l.Location = New-Object System.Drawing.Point(0, 0); $l.TextAlign = 'MiddleLeft'
$b = New-Object System.Windows.Forms.Button
$b.Text = 'Stop sharing'; $b.Size = New-Object System.Drawing.Size(140, 30); $b.Location = New-Object System.Drawing.Point(410, 5)
$b.FlatStyle = 'Flat'; $b.BackColor = [System.Drawing.Color]::White; $b.ForeColor = [System.Drawing.Color]::FromArgb(176, 28, 28)
$b.Font = New-Object System.Drawing.Font('Segoe UI', 10, [System.Drawing.FontStyle]::Bold)
$b.Add_Click({ [Console]::Out.WriteLine('STOP'); [Console]::Out.Flush(); $f.Close() })
$f.Controls.AddRange(@($l, $b))
$t = New-Object System.Windows.Forms.Timer; $t.Interval = 1500
$t.Add_Tick({ if ($ParentPid -gt 0 -and -not (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue)) { $f.Close() } })
$t.Start()
[void][System.Windows.Forms.Application]::Run($f)
