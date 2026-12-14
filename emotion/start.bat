@echo off
rem ============================================================
rem  emotion-service  START
rem  All paths are derived from this file's own location (%~dp0),
rem  so the whole emotion\ folder can be moved or packaged as-is.
rem ============================================================
chcp 65001 >nul
setlocal
cd /d "%~dp0"
if not exist "%~dp0data" mkdir "%~dp0data"

rem port: read from config.json if possible, else 7788
set "PORT=7788"
for /f "usebackq delims=" %%p in (`powershell -NoProfile -Command "try{ $c=Get-Content -LiteralPath '%~dp0config.json' -Raw | ConvertFrom-Json; if($c.port){ $c.port } else { 7788 } }catch{ 7788 }"`) do set "PORT=%%p"

echo ==========================================
echo  emotion-service  START
echo  dir  : %~dp0
echo  http : 127.0.0.1:%PORT%
echo ==========================================
echo.

start "emotion-service" /min /d "%~dp0" cmd /c "node "%~dp0emotion-service.js" >> "%~dp0data\service.log" 2>&1"

echo [start] launched in background (minimized). waiting 6s for health check...
ping -n 7 127.0.0.1 >nul 2>&1
powershell -NoProfile -Command "try{ $h=Invoke-RestMethod -Uri ('http://127.0.0.1:%PORT%/health') -TimeoutSec 6; Write-Host ('  OK  ready=' + $h.ready + '  port=' + $h.port + '  pluginPort=' + $h.pluginPort + '  modelLoadMs=' + $h.modelLoadMs + '  anchorMs=' + $h.anchorMs + '  avgInferMs=' + $h.avgInferMs) }catch{ Write-Host '  NOT READY - see data\service.log' }"

echo.
echo Endpoints:
echo   curl http://127.0.0.1:%PORT%/health
echo   curl -X POST http://127.0.0.1:%PORT%/emotion/classify -H "Content-Type: application/json" -d "{\"text\":\"ni zhen bang\"}"
echo   curl http://127.0.0.1:%PORT%/emotion/state
echo.
echo Stop: run stop.bat
echo.
echo REMOVE COMPLETELY:
echo   run stop.bat, then delete the whole emotion\ directory.
echo   The pet plugin itself is never touched - nothing to restore.
echo.
endlocal
