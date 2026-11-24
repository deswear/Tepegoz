@echo off
title ARGUS v6.1 Otomasyon Asistani
cd /d "%~dp0"
if "%ARGUS_PORT%"=="" set "ARGUS_PORT=4545"

curl.exe -sf --max-time 1 "http://localhost:%ARGUS_PORT%/api/status" >nul 2>&1
if %ERRORLEVEL%==0 (
  echo ARGUS zaten calisiyor - http://localhost:%ARGUS_PORT% - tarayici aciliyor...
  start "" "http://localhost:%ARGUS_PORT%"
  exit /b 0
)

start "" /b node server.js
timeout /t 2 /nobreak >nul
start "" "http://localhost:%ARGUS_PORT%"
