@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo JamCast needs Node.js 20 or newer.
  echo Install it from https://nodejs.org/ and run this launcher again.
  pause
  exit /b 1
)
if not exist "node_modules\express\package.json" (
  echo Installing dependencies...
  call npm install
  if errorlevel 1 (
    echo Could not install dependencies.
    pause
    exit /b 1
  )
)
node host.js %*
if errorlevel 1 pause
