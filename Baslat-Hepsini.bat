@echo off
chcp 65001 >nul
title ARGUS Trader + Agent-Reach + Gemini 4 Neon (PC & Telefon)
cd /d "%~dp0"

echo ============================================================================
echo   ARGUS TRADER v6.1 - OTOMATIK GUNCELLEME VE CANLI BASLATMA
echo ============================================================================

where git >nul 2>&1
if %ERRORLEVEL%==0 (
  echo [1/3] GitHub master dalindan son guncellemeler cekiliyor...
  git pull origin master
)

if exist ".env.bat" call ".env.bat"
if "%ARGUS_PORT%"=="" set "ARGUS_PORT=4545"
if "%ARGUS_LAN%"=="" set "ARGUS_LAN=1"
if "%ARGUS_HOST%"=="" set "ARGUS_HOST=0.0.0.0"

echo [2/3] Telefonunuzdan ve Masaustunden baglanmak icin adresiniz:
for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /i "IPv4"') do (
  for /f "tokens=* delims= " %%b in ("%%a") do (
    echo       Masaustu Kar/Zarar : http://%%b:%ARGUS_PORT%/desktop
    echo       Masaustu Ana Panel : http://%%b:%ARGUS_PORT%/
    echo       Telefon Mobil PWA  : http://%%b:%ARGUS_PORT%/mobile
  )
)

curl.exe -sf --max-time 1 "http://localhost:%ARGUS_PORT%/api/status" >nul 2>&1
if %ERRORLEVEL%==0 (
  echo [3/3] ARGUS Trader zaten calisiyor - Masaustu Kar/Zarar penceresi aciliyor...
  start "" "http://localhost:%ARGUS_PORT%/desktop"
  start "" "http://localhost:%ARGUS_PORT%/mobile"
  exit /b 0
)

echo [3/3] ARGUS Trader baslatiliyor (Port: %ARGUS_PORT%)...
start "" /b node server.js
timeout /t 2 /nobreak >nul
start "" "http://localhost:%ARGUS_PORT%/desktop"
start "" "http://localhost:%ARGUS_PORT%/mobile"
pause
