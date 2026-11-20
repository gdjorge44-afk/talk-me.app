@echo off
setlocal
chcp 65001 >nul
title Talk-me - Prueba LAN Fase 1 (Con Captura de Logs)

cd /d "%~dp0\.."

echo ========================================================
echo  TALK-ME - PRUEBA REAL EN LAN (FASE 1 + LOGS)
echo ========================================================
echo.

echo [1/4] Purgando procesos previos y liberando puerto 3000 (Regla 10)...
taskkill /f /im Talk-me.exe >nul 2>&1
taskkill /f /im madlad-translator.exe >nul 2>&1
taskkill /f /im whisper-server.exe >nul 2>&1
for /f "tokens=5" %%a in ('netstat -aon ^| findstr :3000 ^| findstr LISTENING') do taskkill /f /pid %%a >nul 2>&1

echo [2/4] Detectando IP de red local (LAN)...
set "MYIP=localhost"
for /f "delims=" %%a in ('powershell -NoProfile -Command "(Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.InterfaceAlias -notmatch 'Loopback' -and $_.IPAddress -notmatch '^169\.254\.' } | Select-Object -First 1).IPAddress"') do set "MYIP=%%a"

if not exist "00dev-backups\26-11-19" mkdir "00dev-backups\26-11-19"
set "LOGFILE=00dev-backups\26-11-19\lan_test_logs.txt"

echo.
echo   URL en este PC       : http://localhost:3000
echo   URL 2o equipo / movil: http://%MYIP%:3000
echo   Archivo de logs      : %LOGFILE%
echo.
echo [3/4] Abriendo navegador en http://%MYIP%:3000 ...
start "" "http://%MYIP%:3000"

echo [4/4] Iniciando server.js (pulsa Ctrl+C para terminar y ver resumen)...
echo ========================================================
echo.

powershell -NoProfile -Command "Add-Content -Path '%LOGFILE%' -Value ('`n=== INICIO PRUEBA LAN FASE 1: ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ===') -Encoding UTF8"
powershell -NoProfile -Command "$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(); node server.js 2>&1 | Tee-Object -FilePath '%LOGFILE%' -Append"

echo.
echo ========================================================
echo  RESUMEN POST-PRUEBA LAN (FASE 1)
echo ========================================================
powershell -NoProfile -Command "$left = @(Get-Process -Name 'madlad-translator' -ErrorAction SilentlyContinue).Count; Write-Host ('Procesos madlad-translator.exe huerfanos: ' + $left)"
echo.
echo --- Eventos clave detectados en %LOGFILE% ---
powershell -NoProfile -Command "Select-String -Path '%LOGFILE%' -Pattern 'MADLAD-|BABEL-FALLBACK|ANTI-LOOP|BABEL.*Trad\. entregada' | Select-Object -Last 40 | ForEach-Object { $_.Line }"
echo.
echo Log completo guardado en: %LOGFILE%
echo ========================================================
pause
endlocal
