@echo off
setlocal EnableExtensions
title BoxMining Bot - Daemon
cd /d "%~dp0"

rem ================== SETTINGS ==================
rem So bot mac dinh khi chay khong tham so
set "DEFAULT_BOT_COUNT=1"
rem Account bat dau mac dinh
set "DEFAULT_BOT_START_INDEX=2"
rem Port API noi bo (CLI goi vao day)
set "DEFAULT_DASHBOARD_PORT=3000"
rem So lan auto-reset process toi da trong 1 phien (chong vong lap)
set "AUTO_RESET_COUNT=0"
rem ===============================================

set "DASHBOARD_PORT=%BOXMINING_PORT%"
if "%DASHBOARD_PORT%"=="" set "DASHBOARD_PORT=%DEFAULT_DASHBOARD_PORT%"

rem Cho phep: start-bot.bat --port 3001 <lenh>
if /I "%~1"=="--port" goto set_port
goto after_port

:set_port
if "%~2"=="" (
    echo [ERROR] --port can gia tri, vi du: --port 3000
    pause
    exit /b 1
)
set "DASHBOARD_PORT=%~2"
shift
shift

:after_port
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

set "ARG1=%~1"

if "%ARG1%"=="" goto daemon_default
if /I "%ARG1%"=="help" goto usage
if /I "%ARG1%"=="--help" goto usage
if /I "%ARG1%"=="-h" goto usage

rem Tham so dau tien la so -> giu tuong thich cu: start-bot.bat <count> [startIndex]
echo %ARG1%| findstr /R "^[0-9][0-9]*$" >nul
if not errorlevel 1 goto legacy_start

goto cli

:daemon_default
set "BOT_COUNT=%DEFAULT_BOT_COUNT%"
set "BOT_START_INDEX=%DEFAULT_BOT_START_INDEX%"
goto run_daemon

:legacy_start
set "LEGACY=1"
set "BOT_COUNT=%~1"
set "BOT_START_INDEX=%~2"
if "%BOT_START_INDEX%"=="" set "BOT_START_INDEX=%DEFAULT_BOT_START_INDEX%"
goto run_daemon

:run_daemon
rem Daemon da chay thi khong start trung gay loi port.
call node src/cli.js ping --port %DASHBOARD_PORT% --quiet
if not errorlevel 1 (
    if defined LEGACY (
        echo Daemon da chay tren port %DASHBOARD_PORT%; start them %BOT_COUNT% bot tu account %BOT_START_INDEX%...
        call node src/cli.js start-range %BOT_COUNT% %BOT_START_INDEX% --port %DASHBOARD_PORT%
        pause
        exit /b 0
    )
    echo Daemon da chay tren port %DASHBOARD_PORT%. Khong start them.
    echo.
    call node src/cli.js status --port %DASHBOARD_PORT%
    pause
    exit /b 0
)

echo ================================================================
echo   BoxMining Bot - Daemon (console, khong can mo web)
echo   Dashboard : http://127.0.0.1:%DASHBOARD_PORT%
echo   Bots      : %BOT_COUNT% (bat dau tu account %BOT_START_INDEX%)
echo   Stop      : Ctrl+C, hoac start-bot.bat shutdown
echo.
echo   Dieu khien bang lenh (cua so khac):
echo     start-bot.bat status
echo     start-bot.bat start 1 / stop 1 / flow 1 / daily 1
echo     start-bot.bat send 1 /bal
echo     start-bot.bat target 1 100 64 -200
echo     start-bot.bat config set flow.moveTimeoutMs 90000
echo     start-bot.bat logs -f
echo     start-bot.bat help
echo ================================================================

set "BOXMINING_AUTOSTART=true"
set "BOT_COUNT=%BOT_COUNT%"
set "BOT_START_INDEX=%BOT_START_INDEX%"
set "PORT=%DASHBOARD_PORT%"

:daemon_loop
node src/server.js
set "NODE_EXIT=%ERRORLEVEL%"
if not "%NODE_EXIT%"=="42" goto daemon_done

rem Auto-reset: bot yeu cau reset process (exit 42) - supervisor tu mo lai sau vài giay.
set /a AUTO_RESET_COUNT+=1
if %AUTO_RESET_COUNT% GEQ 5 goto reset_limit
echo.
echo [AUTO-RESET] Process duoc yeu cau reset (exit 42). Khoi dong lai sau 5 giay... (lan %AUTO_RESET_COUNT%/5)
timeout /t 5 /nobreak >nul
goto daemon_loop

:reset_limit
echo.
echo [AUTO-RESET] Da 5 lan reset process lien tiep trong phien nay - DUNG lai de tranh vong lap.
echo Kiem tra Discord / logs truoc khi mo lai bang tay.
pause
exit /b 1

:daemon_done
echo.
echo BoxMining Bot daemon stopped.
pause
exit /b 0

:cli
call node src/cli.js %* --port %DASHBOARD_PORT%
set "CLI_EXIT=%ERRORLEVEL%"
if not "%CLI_EXIT%"=="0" pause
exit /b %CLI_EXIT%

:usage
echo ================================================================
echo   BoxMining Bot - dieu khien bang lenh
echo ================================================================
call node src/cli.js help
exit /b 0
