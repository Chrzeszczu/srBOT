@echo off
setlocal
REM Uruchamia srBOT i otwiera panel sterowania w przegladarce.
REM Port z config.json (albo SRBOT_PORT, albo domyslnie 8080).
set "PORT="
for /f "usebackq delims=" %%i in (`powershell -NoProfile -Command "try { (Get-Content -Raw 'config.json' | ConvertFrom-Json).port } catch { $null }"`) do set "PORT=%%i"
if "%PORT%"=="" set "PORT=8080"
start "srBOT - konsola" cmd /k "node node_modules\tsx\dist\cli.mjs src\index.ts --port %PORT%"
timeout /t 2 /nobreak >nul
start "" "http://localhost:%PORT%"
endlocal
