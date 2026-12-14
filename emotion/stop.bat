@echo off
rem ============================================================
rem  emotion-service  STOP
rem  All paths are derived from this file's own location (%~dp0).
rem ============================================================
chcp 65001 >nul
setlocal enabledelayedexpansion
cd /d "%~dp0"

echo ==========================================
echo  emotion-service  STOP
echo  dir  : %~dp0
echo ==========================================
echo.

set "TARGET="
set "FILEPID="
set "CAND="
set "PIDFILE=%~dp0data\service.pid"

set "PORT=7788"
for /f "usebackq delims=" %%p in (`powershell -NoProfile -Command "try{ $c=Get-Content -LiteralPath '%~dp0config.json' -Raw | ConvertFrom-Json; if($c.port){ $c.port } else { 7788 } }catch{ 7788 }"`) do set "PORT=%%p"

if not exist "!PIDFILE!" goto NOPIDFILE
set /p FILEPID=<"!PIDFILE!"
if not defined FILEPID goto NOPIDFILE
echo [pid-file] !PIDFILE! = !FILEPID!
call :VERIFY !FILEPID!
if not errorlevel 1 set "TARGET=!FILEPID!"
goto AFTERPID

:NOPIDFILE
echo [pid-file] no usable data\service.pid

:AFTERPID
if defined TARGET goto DOKILL

echo [port-scan] looking for LISTENING process on port !PORT! ...
set "NETTMP=%TEMP%\emotion_netstat_%RANDOM%.tmp"
netstat -ano >"!NETTMP!" 2>nul
for /f "tokens=5" %%p in ('findstr /r /c:":!PORT! .*LISTENING" "!NETTMP!"') do (
    if not defined CAND set "CAND=%%p"
)
if exist "!NETTMP!" del /f /q "!NETTMP!" >nul 2>&1
if not defined CAND goto NOPORT
echo [port-scan] port !PORT! pid = !CAND!
call :VERIFY !CAND!
if not errorlevel 1 set "TARGET=!CAND!"
goto AFTERPORT

:NOPORT
echo [port-scan] no process is LISTENING on port !PORT!

:AFTERPORT

:DOKILL
if not defined TARGET goto NONE

echo [kill] stopping PID !TARGET! ...
taskkill /PID !TARGET! /T /F
if errorlevel 1 (
    echo [kill] taskkill failed, please check manually
) else (
    echo [kill] stopped PID !TARGET!
)
goto CLEAN

:NONE
echo [kill] nothing to stop

:CLEAN
if exist "!PIDFILE!" (
    del /f /q "!PIDFILE!" >nul 2>&1
    echo [clean] removed data\service.pid
)

echo.
echo Safety note: this script only kills a process whose command line
echo              contains "emotion-service.js". It never touches DSH / Electron.
echo.
endlocal
exit /b 0

rem ---------- helper: verify a PID really belongs to emotion-service.js ----------
:VERIFY
set "VCL="
for /f "usebackq delims=" %%c in (`powershell -NoProfile -Command "try{ (Get-CimInstance Win32_Process -Filter 'ProcessId=%1').CommandLine }catch{ '' }"`) do set "VCL=%%c"
if not defined VCL (
    echo [verify] PID %1 is not running, skip
    exit /b 1
)
echo [verify] PID %1 cmdline: !VCL!
echo("!VCL!"| findstr /i /c:"emotion-service.js" >nul
if errorlevel 1 (
    echo [verify] cmdline does NOT contain emotion-service.js, skip
    exit /b 1
)
echo [verify] PID %1 confirmed as emotion-service.js
exit /b 0
