@echo off
setlocal EnableExtensions
title BoxMining Bot - Stop Dashboard
cd /d "%~dp0"

rem Port to stop (must match start-bot.bat / start-dashboard.bat)
set "PORT=3000"
set "FORCE="

rem Cu phap: stop-dashboard.bat [port] [--force]
if /I "%~1"=="--force" (
    set "FORCE=1"
    if not "%~2"=="" set "PORT=%~2"
    goto run
)
if not "%~1"=="" set "PORT=%~1"
if /I "%~2"=="--force" set "FORCE=1"

:run
if defined FORCE goto force

echo Stopping BoxMining daemon on port %PORT% (graceful)...
call node src/cli.js shutdown --port %PORT%
if not errorlevel 1 (
    echo BoxMining Bot stopped gracefully.
    pause
    exit /b 0
)

echo.
echo [WARN] Graceful shutdown failed: daemon khong chay hoac khong phan hoi.
echo Chi dung --force neu ban chac process dang listen port %PORT% la BoxMining Bot:
echo     stop-dashboard.bat %PORT% --force
pause
exit /b 1

:force
echo [FORCE] Killing process listening on port %PORT%...
set "FOUND="
for /f "tokens=5" %%a in ('netstat -ano ^| findstr /R /C:":%PORT% " ^| findstr "LISTENING"') do (
    set "FOUND=1"
    taskkill /F /PID %%a >nul 2>&1
)
if defined FOUND (
    echo Force-stopped process on port %PORT%.
) else (
    echo No process found listening on port %PORT%.
)
pause
exit /b 0
