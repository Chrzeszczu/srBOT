@echo off
setlocal EnableDelayedExpansion
title srBOT - Instalator
color 0F

echo ============================================
echo    srBOT - Instalator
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

REM --- Krok 1: Sprawdz Node.js ---
echo [1/5] Sprawdzam Node.js...
node --version >nul 2>&1
if %errorlevel% neq 0 (
    echo       Node.js nie jest zainstalowany.
    echo       Probujê zainstalowac przez winget...
    winget install OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements >nul 2>&1
    if %errorlevel% neq 0 (
        echo       Winget niedostepny. Pobieram Node.js z nodejs.org...
        echo       To moze potrwac kilka minut.
        powershell -NoProfile -Command ^
            "Invoke-WebRequest -Uri 'https://nodejs.org/dist/v22.16.0/node-v22.16.0-x64.msi' -OutFile '$env:TEMP\node-installer.msi'; Start-Process msiexec.exe -ArgumentList '/i',$env:TEMP\node-installer.msi,'/quiet','/norestart' -Wait; Remove-Item $env:TEMP\node-installer.msi -ErrorAction SilentlyContinue"
        if %errorlevel% neq 0 (
            echo.
            echo [BLAD] Nie udalo sie zainstalowac Node.js.
            echo Pobierz recznie z: https://nodejs.org
            echo.
            pause
            exit /b 1
        )
        REM Odswiez PATH
        set "PATH=%ProgramFiles%\nodejs;%LocalAppData%\Programs\nodejs;%PATH%"
    )
    REM Sprawdz ponownie po instalacji
    node --version >nul 2>&1
    if %errorlevel% neq 0 (
        echo.
        echo [BLAD] Node.js zainstalowany, ale nie jest widoczny w PATH.
        echo Zamknij ten terminal i otworz ponownie, albo zainstaluj recznie z: https://nodejs.org
        echo.
        pause
        exit /b 1
    )
)
for /f "tokens=*" %%i in ('node --version') do set "NODE_VER=%%i"
echo       OK: Node.js %NODE_VER%

REM --- Krok 2: npm install ---
echo.
echo [2/5] Instaluje zaleznosci (npm install)...
call npm install
if %errorlevel% neq 0 (
    echo.
    echo [BLAD] npm install nie powiodlo sie.
    echo.
    pause
    exit /b 1
)
echo       OK: Zaleznosci zainstalowane.

REM --- Krok 3: Utworz .env ---
echo.
echo [3/5] Konfiguruję .env...
if not exist ".env" (
    copy ".env.example" ".env" >nul
    echo       OK: Utworzono .env z .env.example
    echo       *** UZUPELNIJ DANE W PLIKU .env PRZED URUCHOMIENIEM ***
) else (
    echo       OK: Plik .env juz istnieje.
)

REM --- Krok 4: Utworz config.json ---
echo.
echo [4/5] Konfiguruję config.json...
if not exist "config.json" (
    >"config.json" (
        echo {
        echo   "port": 8080,
        echo   "password": "",
        echo   "pageSizeDefault": 20,
        echo   "backupShuffle": true,
        echo   "backupMinQueueSize": 2
        echo }
    )
    echo       OK: Utworzono config.json z domyslnymi wartosciami.
) else (
    echo       OK: config.json juz istnieje.
)

REM --- Krok 5: Utworz folder history ---
echo.
echo [5/5] Sprawdzam folder history...
if not exist "history" (
    mkdir "history"
    echo       OK: Utworzono folder history/.
) else (
    echo       OK: Folder history/ juz istnieje.
)

REM --- Gotowe ---
echo.
echo ============================================
echo    Instalacja zakonczona pomyslnie!
echo ============================================
echo.
echo Nastepne kroki:
echo   1. Otwórz plik .env i uzupełnij:
echo      - SE_CHANNEL_ID (24 znaki hex)
echo      - SE_JWT (token z StreamElements)
echo   2. Uruchom bota: srBOT-GUI.cmd
echo   3. Otwórz przegladarke: http://localhost:8080
echo.
pause
endlocal
