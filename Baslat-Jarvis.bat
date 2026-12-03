@echo off
title TEPEGOZ v8.0 Otomasyon Asistani & Trader
cd /d "%~dp0"
if "%ARGUS_PORT%"=="" set "ARGUS_PORT=4545"

where git >nul 2>&1
if %ERRORLEVEL%==0 (
  git pull >nul 2>&1
)

curl.exe -sf --max-time 1 "http://localhost:%ARGUS_PORT%/desktop" >nul 2>&1
if %ERRORLEVEL%==0 (
  echo ARGUS zaten calisiyor - http://localhost:%ARGUS_PORT%/desktop - masaustu ekrani aciliyor...
  call "%~dp0Baslat-Masaustu-Trader.bat"
  exit /b 0
)

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "Get-NetTCPConnection -LocalPort %ARGUS_PORT% -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }" >nul 2>&1
if exist ".argus.lock" del /f /q ".argus.lock" >nul 2>&1

start "" /b node server.js
timeout /t 2 /nobreak >nul
call "%~dp0Baslat-Masaustu-Trader.bat"
