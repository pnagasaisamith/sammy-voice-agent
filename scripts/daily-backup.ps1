# Daily auto-backup: commit + push any changes to GitHub
# Runs automatically every 24 hours via Windows Scheduled Task
# No user interaction needed

$ProjectPath = "C:\Projects\sammy"
$GitExe = "C:\Program Files\Git\cmd\git.exe"

cd $ProjectPath

# Check if there are uncommitted changes
$Status = & $GitExe status --porcelain
if ($Status) {
    Write-Host "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] Changes detected. Auto-committing..." -ForegroundColor Green

    # Stage all changes
    & $GitExe add -A

    # Commit with timestamp
    $CommitMsg = "chore(backup): auto-backup $(Get-Date -Format 'yyyy-MM-dd HH:mm')"
    & $GitExe commit -m $CommitMsg

    # Push to GitHub
    & $GitExe push origin main

    Write-Host "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] Backup complete. Pushed to GitHub." -ForegroundColor Green
} else {
    Write-Host "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] No changes. Skipping backup." -ForegroundColor Gray
}
