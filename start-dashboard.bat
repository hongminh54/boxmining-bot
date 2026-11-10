@echo off
setlocal EnableExtensions
title BoxMining Bot - Dashboard
cd /d "%~dp0"

rem ================== SETTINGS ==================
rem Dashboard port (or pass as 1st argument)
set "DEFAULT_DASHBOARD_PORT=3000"
rem Open dashboard in browser automatically (1 = yes, 0 = no)
set "OPEN_BROWSER=0"
rem ===============================================

set "DASHBOARD_PORT=%~1"
if "%DASHBOARD_PORT%"=="" set "DASHBOARD_PORT=%DEFAULT_DASHBOARD_PORT%"

node --version >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js not found. Install Node.js 22+ and try again.
    pause
    exit /b 1
)

call pnpm --version >nul 2>&1
if errorlevel 1 (
    echo [ERROR] pnpm not found. Install it with: npm install -g pnpm
    pause
    exit /b 1
)

rem Auto-install dependencies if node_modules is missing (pnpm)
if not exist "node_modules" (
    echo Dependencies not found, running "pnpm install"...
    call pnpm install --frozen-lockfile
    if errorlevel 1 (
        echo [ERROR] pnpm install failed. Check your network and try again.
        pause
        exit /b 1
    )
)

rem Daemon da chay roi thi chi mo browser, khong start process thu 2.
call node src/cli.js ping --port %DASHBOARD_PORT% --quiet
if not errorlevel 1 (
    echo ================================================================
    echo   BoxMining Bot da chay san tren port %DASHBOARD_PORT%
    echo   Dashboard : http://127.0.0.1:%DASHBOARD_PORT%
    echo   Khong start them process moi.
    echo ================================================================
    if "%OPEN_BROWSER%"=="1" start "" "http://127.0.0.1:%DASHBOARD_PORT%"
    pause
    exit /b 0
)

echo ================================================================
echo   BoxMining Bot - Dashboard
echo   Dashboard : http://127.0.0.1:%DASHBOARD_PORT%
echo   Stop      : Ctrl+C twice, or stop-dashboard.bat %DASHBOARD_PORT%
echo   Usage     : start-dashboard.bat        (port 3000)
echo               start-dashboard.bat 3000   (custom port)
echo   Note      : dashboard does not auto-start bots,
echo               press Start / Start All on the web UI,
echo               hoac dung start-bot.bat de dieu khien bang lenh.
echo ================================================================

if "%OPEN_BROWSER%"=="1" (
    start "" "http://127.0.0.1:%DASHBOARD_PORT%"
)

set "PORT=%DASHBOARD_PORT%"
node src/server.js

echo.
echo BoxMining Bot dashboard stopped.
pause
