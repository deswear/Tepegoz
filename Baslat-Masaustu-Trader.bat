@echo off
chcp 65001 >nul
title ARGUS Masaustu Trader — Kar / Zarar (PnL) Komuta Terminali
cd /d "%~dp0"

if exist ".env.bat" call ".env.bat"
if "%ARGUS_PORT%"=="" set "ARGUS_PORT=4545"

echo ============================================================================
echo   ARGUS MASAUSTU TRADER - KAR / ZARAR (PnL) UYGULAMASI BASLATILIYOR
echo ============================================================================

:: GitHub uzerinden en guncel surumu otomatik cek (varsa)
where git >nul 2>&1
if %ERRORLEVEL%==0 (
  echo [Guncelleme] GitHub uzerinden son guncellemeler kontrol ediliyor...
  git pull >nul 2>&1
)

:: Masaustune tek tikla acilan yerel uygulama kisayolu (.lnk) ve bagimsiz HTML kopyasi olustur
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$desk = [Environment]::GetFolderPath('Desktop'); ^
   if (Test-Path 'Argus-Masaustu-Kar-Zarar.html') { Copy-Item 'Argus-Masaustu-Kar-Zarar.html' (Join-Path $desk 'ARGUS-Masaustu-Kar-Zarar.html') -Force }; ^
   $lnkPath = Join-Path $desk 'ARGUS Trader Kar-Zarar.lnk'; ^
   $wsh = New-Object -ComObject WScript.Shell; ^
   $sc = $wsh.CreateShortcut($lnkPath); ^
   $sc.TargetPath = '%~f0'; ^
   $sc.WorkingDirectory = '%~dp0'; ^
   $sc.IconLocation = 'shell32.dll,43'; ^
   $sc.Description = 'ARGUS Masaustu Trader Kar/Zarar (PnL) Komuta Terminali'; ^
   $sc.Save()" >nul 2>&1

:: Eger eski bir sunucu calisiyorsa ve /desktop rotasini desteklemiyorsa yeniden baslat
curl.exe -sf --max-time 1 "http://localhost:%ARGUS_PORT%/desktop" >nul 2>&1
if %ERRORLEVEL% NEQ 0 (
  echo [1/3] Eski veya kapali sunucu yenileniyor ^(Port: %ARGUS_PORT%^)...
  powershell -NoProfile -ExecutionPolicy Bypass -Command ^
    "Get-NetTCPConnection -LocalPort %ARGUS_PORT% -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }" >nul 2>&1
  if exist ".argus.lock" del /f /q ".argus.lock" >nul 2>&1
  start "" /b node server.js
  timeout /t 2 /nobreak >nul
) else (
  echo [1/3] ARGUS Trader arka plan motoru aktif.
)

echo [2/3] Canli otonom kazanc dongusu hazirlaniyor...
curl.exe -s -X POST "http://localhost:%ARGUS_PORT%/api/trader" -H "Origin: http://localhost:%ARGUS_PORT%" -H "Content-Type: application/json" -d "{\"action\":\"fast_forward\",\"steps\":24}" >nul 2>&1

set "APP_URL=http://localhost:%ARGUS_PORT%/desktop"
echo [3/3] Masaustu Kar/Zarar Uygulama Penceresi aciliyor: %APP_URL%

:: Microsoft Edge veya Google Chrome Native App (--app) modunda adres cubuksuz masaustu penceresi ac
where msedge >nul 2>&1
if %ERRORLEVEL%==0 (
  start "" msedge --app="%APP_URL%" --window-size=1380,860
  exit /b 0
)

if exist "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" (
  start "" "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe" --app="%APP_URL%" --window-size=1380,860
  exit /b 0
)

if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" (
  start "" "%ProgramFiles%\Google\Chrome\Application\chrome.exe" --app="%APP_URL%" --window-size=1380,860
  exit /b 0
)

if exist "Argus-Masaustu-Kar-Zarar.html" (
  start "" "%~dp0Argus-Masaustu-Kar-Zarar.html"
  exit /b 0
)

start "" "%APP_URL%"
exit /b 0
