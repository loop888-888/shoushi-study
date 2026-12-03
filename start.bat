@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   [ERROR] Node.js not found.
  echo   This project needs Node.js 22.5+ ^(uses built-in node:sqlite^).
  echo   Download: https://nodejs.org/
  echo.
  pause
  exit /b 1
)

node --no-warnings scripts\launch.mjs

echo.
pause
