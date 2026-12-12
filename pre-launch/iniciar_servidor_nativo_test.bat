@echo off
title Talk-Me Native Audio Test (TALKME_NATIVE_AUDIO=1)
cd /d "%~dp0"
cd ..

echo [STABILIZER] Limpiando sesiones previas y liberando puerto 3000...
taskkill /f /im whisper-server.exe >nul 2>&1
taskkill /f /im talkme-audio-daemon.exe >nul 2>&1
for /f "tokens=5" %%a in ('netstat -aon ^| findstr :3000 ^| findstr LISTENING') do taskkill /f /pid %%a >nul 2>&1

set TALKME_NATIVE_AUDIO=1
echo [NATIVE-AUDIO] TALKME_NATIVE_AUDIO=%TALKME_NATIVE_AUDIO%
echo Abriendo navegador en https://localhost:3000 ...
start https://localhost:3000

echo Iniciando servidor principal Talk.me (server.js)...
node server.js

echo.
echo [STABILIZER] Limpiando procesos al salir...
taskkill /f /im whisper-server.exe >nul 2>&1
taskkill /f /im talkme-audio-daemon.exe >nul 2>&1
pause
