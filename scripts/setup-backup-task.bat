@echo off
REM Create Windows Scheduled Task for daily Sammy backup

setlocal enabledelayedexpansion

set TASK_NAME=Sammy Daily Backup
set SCRIPT_PATH=C:\Projects\sammy\scripts\daily-backup.ps1

echo Creating Scheduled Task: %TASK_NAME%
echo Running at: 11:00 PM daily
echo Script: %SCRIPT_PATH%
echo.

REM Delete if exists
schtasks /delete /tn "%TASK_NAME%" /f 2>nul

REM Create new task
schtasks /create /tn "%TASK_NAME%" /tr "powershell -ExecutionPolicy Bypass -File '%SCRIPT_PATH%'" /sc daily /st 23:00 /f

echo.
echo Task created. Verifying...
schtasks /query /tn "%TASK_NAME%"

pause
