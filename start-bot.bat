@echo off
setlocal
title BoxMining Bot - Headless
cd /d "%~dp0"

rem ================== SETTINGS ==================
rem Default bot count (or pass as 1st argument)
set "DEFAULT_BOT_COUNT=2"
rem Start from account index (or pass as 2nd argument)
set "DEFAULT_BOT_START_INDEX=1"
rem ===============================================

set "BOT_COUNT=%~1"
if "%BOT_COUNT%"=="" set "BOT_COUNT=%DEFAULT_BOT_COUNT%"
set "BOT_START_INDEX=%~2"
if "%BOT_START_INDEX%"=="" set "BOT_START_INDEX=%DEFAULT_BOT_START_INDEX%"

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

echo ================================================================
echo   BoxMining Bot - Headless mode (console, no dashboard)
echo   Bots      : %BOT_COUNT% (starting at account index %BOT_START_INDEX%)
echo   Stop      : press Ctrl+C twice
echo   Usage     : start-bot.bat        (2 bots, from account 1)
echo               start-bot.bat 1      (1 bot, from account 1)
echo               start-bot.bat 1 2    (1 bot, from account 2 = OnyxWard)
echo ================================================================

set "BOT_COUNT=%BOT_COUNT%"
set "BOT_START_INDEX=%BOT_START_INDEX%"
node src/index.js

echo.
echo BoxMining Bot stopped.
pause
