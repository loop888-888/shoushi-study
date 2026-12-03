@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo   [ERROR] Node.js not found, cannot stop the server.
  pause
  exit /b 1
)

node --no-warnings scripts\stop.mjs

echo.
pause
