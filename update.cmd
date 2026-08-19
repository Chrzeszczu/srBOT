@echo off
setlocal EnableDelayedExpansion
title srBOT - Aktualizator
color 0F

echo ============================================
echo    srBOT - Aktualizator
echo ============================================
echo.

REM --- Sprawdz czy jestesmy w katalogu srBOT ---
if not exist "package.json" (
    echo [BLAD] Nie znaleziono package.json.
    echo Uruchom ten plik z katalogu srBOT.
    echo.
    pause
    exit /b 1
)

REM --- Sprawdz Node.js ---
node --version >nul 2>&1
if %errorlevel% neq 0 (
    echo [BLAD] Node.js nie jest zainstalowany.
    echo Uruchom najpierw install.cmd
    echo.
    pause
    exit /b 1
)

REM --- Krok 1: Pobierz aktualizacje z GitHub ---
echo [1/6] Pobieram aktualizacje z GitHub...
set "ZIP_URL=https://github.com/Chrzeszczu/srBOT/archive/refs/heads/master.zip"
set "ZIP_FILE=%TEMP%\srbot-update.zip"
set "EXTRACT_DIR=%TEMP%\srbot-update"
set "USER_BACKUP=%TEMP%\srbot-user-backup"

REM Cleanup poprzednich prob
if exist "%ZIP_FILE%" del /q "%ZIP_FILE%"
if exist "%EXTRACT_DIR%" rmdir /s /q "%EXTRACT_DIR%"
if exist "%USER_BACKUP%" rmdir /s /q "%USER_BACKUP%"

powershell -NoProfile -Command ^
    "try { " ^
    "  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; " ^
    "  Invoke-WebRequest -Uri '%ZIP_URL%' -OutFile '%ZIP_FILE%' -UseBasicParsing; " ^
    "  Write-Host 'OK'; " ^
    "} catch { " ^
    "  Write-Host 'FAIL:' $_.Exception.Message; " ^
    "  exit 1; " ^
    "}"

if %errorlevel% neq 0 (
    echo.
    echo [BLAD] Nie udalo sie pobrac aktualizacji.
    echo Sprawdz polaczenie z internetem.
    echo.
    pause
    exit /b 1
)
echo       OK: Pobrano archiwum.

REM --- Krok 2: Rozpakuj ---
echo.
echo [2/6] Rozpakowuje archiwum...
powershell -NoProfile -Command ^
    "Expand-Archive -Path '%ZIP_FILE%' -DestinationPath '%EXTRACT_DIR%' -Force"
if %errorlevel% neq 0 (
    echo.
    echo [BLAD] Nie udalo sie rozpakowac archiwum.
    pause
    exit /b 1
)

REM Znajdz folder z rozpakowanym kodem
set "SRC_DIR="
for /d %%d in ("%EXTRACT_DIR%\srBOT-*") do (
    set "SRC_DIR=%%d"
)
if "!SRC_DIR!"=="" (
    echo.
    echo [BLAD] Nie znaleziono rozpakowanego kodu zrodlowego.
    pause
    exit /b 1
)
echo       OK: Rozpakowano do !SRC_DIR!

REM --- Krok 3: Zachowaj pliki uzytkownika ---
echo.
echo [3/6] Zachowuje pliki uzytkownika...
mkdir "%USER_BACKUP%" 2>nul

if exist ".env" copy ".env" "%USER_BACKUP%\.env" >nul
if exist "config.json" copy "config.json" "%USER_BACKUP%\config.json" >nul
if exist "playlist.txt" copy "playlist.txt" "%USER_BACKUP%\playlist.txt" >nul
if exist "playlist.state.json" copy "playlist.state.json" "%USER_BACKUP%\playlist.state.json" >nul
if exist "history" (
    xcopy /s /e /q /i "history" "%USER_BACKUP%\history\" >nul 2>&1
)
echo       OK: Pliki uzytkownika zachowane w kopii tymczasowej.

REM --- Krok 4: Nadpisz pliki zrodlowe ---
echo.
echo [4/6] Aktualizuje pliki zrodlowe...

REM src/
if exist "src" rmdir /s /q "src"
xcopy /s /e /q /i "!SRC_DIR!\src" "src\" >nul 2>&1

REM Pliki z root
copy /y "!SRC_DIR!\package.json" "package.json" >nul
copy /y "!SRC_DIR!\package-lock.json" "package-lock.json" >nul
copy /y "!SRC_DIR!\tsconfig.json" "tsconfig.json" >nul
copy /y "!SRC_DIR!\.env.example" ".env.example" >nul
copy /y "!SRC_DIR!\.gitignore" ".gitignore" >nul
copy /y "!SRC_DIR!\README.md" "README.md" >nul
copy /y "!SRC_DIR!\srBOT-GUI.cmd" "srBOT-GUI.cmd" >nul
copy /y "!SRC_DIR!\install.cmd" "install.cmd" >nul
copy /y "!SRC_DIR!\update.cmd" "update.cmd" >nul

echo       OK: Pliki zrodlowe nadpisane.

REM --- Krok 5: Przywroc pliki uzytkownika ---
echo.
echo [5/6] Przywraca pliki uzytkownika...
if exist "%USER_BACKUP%\.env" copy /y "%USER_BACKUP%\.env" ".env" >nul
if exist "%USER_BACKUP%\config.json" copy /y "%USER_BACKUP%\config.json" "config.json" >nul
if exist "%USER_BACKUP%\playlist.txt" copy /y "%USER_BACKUP%\playlist.txt" "playlist.txt" >nul
if exist "%USER_BACKUP%\playlist.state.json" copy /y "%USER_BACKUP%\playlist.state.json" "playlist.state.json" >nul
if exist "%USER_BACKUP%\history" (
    xcopy /s /e /q /i "%USER_BACKUP%\history" "history\" >nul 2>&1
)
echo       OK: Pliki uzytkownika przywrocone.

REM --- Krok 6: npm install ---
echo.
echo [6/6] Aktualizuje zaleznosci (npm install)...
call npm install
if %errorlevel% neq 0 (
    echo.
    echo [UWAGA] npm install nie powiodlo sie w pelni.
    echo Bot moze dzialac, ale sprawdz logi.
) else (
    echo       OK: Zaleznosci zaktualizowane.
)

REM --- Cleanup ---
if exist "%ZIP_FILE%" del /q "%ZIP_FILE%"
if exist "%EXTRACT_DIR%" rmdir /s /q "%EXTRACT_DIR%"
if exist "%USER_BACKUP%" rmdir /s /q "%USER_BACKUP%"

REM --- Gotowe ---
echo.
echo ============================================
echo    Aktualizacja zakonczona pomyslnie!
echo ============================================
echo.
echo Mozesz uruchomic bota: srBOT-GUI.cmd
echo.
pause
endlocal
