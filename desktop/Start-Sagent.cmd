@echo off
setlocal
set "SAGENT_ELECTRON=%~dp0node_modules\electron\dist\electron.exe"
if exist "%SAGENT_ELECTRON%" (
  start "" "%SAGENT_ELECTRON%" "%~dp0."
  exit /b
)
call npm --prefix "%~dp0." start
if errorlevel 1 pause
