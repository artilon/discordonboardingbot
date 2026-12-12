@echo off
REM Spotify Now Playing server launcher.
REM Double-click this. Leave the window open while you stream.
REM If it says "node is not recognized", install Node.js LTS from nodejs.org first.

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed or not on PATH.
  echo Get the LTS version from https://nodejs.org then run this again.
  pause
  exit /b 1
)

cd /d "%~dp0"
echo Starting the Spotify now-playing server...
echo Leave this window open. Press Ctrl+C to stop.
echo.
node spotify-server.js
pause
