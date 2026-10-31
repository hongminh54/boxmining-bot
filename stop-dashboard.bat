@echo off
setlocal
title BoxMining Bot - Stop Dashboard

rem Port to look for (must match start-dashboard.bat DASHBOARD_PORT)
set "PORT=%~1"
if "%PORT%"=="" set "PORT=3000"

echo Looking for BoxMining Bot dashboard process on port %PORT%...
set "FOUND="
for /f "tokens=5" %%a in ('netstat -ano ^| findstr /R /C:":%PORT% " ^| findstr "LISTENING"') do (
    set "FOUND=1"
    taskkill /F /PID %%a >nul 2>&1
)

if defined FOUND (
    echo BoxMining Bot dashboard stopped.
) else (
    echo No process found listening on port %PORT%. Nothing to stop.
)
pause
