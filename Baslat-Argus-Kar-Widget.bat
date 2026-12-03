@echo off
chcp 65001 >nul
title TEPEGOZ Kar Canli Widget
cd /d "%~dp0"

if exist ".env.bat" call ".env.bat"
if "%ARGUS_PORT%"=="" set "ARGUS_PORT=4545"

where pythonw >nul 2>&1
if %ERRORLEVEL%==0 (
  start "" pythonw "scripts\argus_kar_widget.py" --url "http://127.0.0.1:%ARGUS_PORT%/api/trader/widget"
  exit /b 0
)

where python >nul 2>&1
if %ERRORLEVEL%==0 (
  start "" /b python "scripts\argus_kar_widget.py" --url "http://127.0.0.1:%ARGUS_PORT%/api/trader/widget"
  exit /b 0
)

echo Python bulunamadi; tarayicida mini widget aciliyor...
start "" "http://127.0.0.1:%ARGUS_PORT%/widget"
