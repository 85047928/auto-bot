@echo off
cd /d %~dp0

REM Crear accounts.json si no existe
if not exist accounts.json (
    echo [> accounts.json
    echo   {"name": "Cuenta 1", "user": "", "password": ""},>> accounts.json
    echo   {"name": "Cuenta 2", "user": "", "password": ""}>> accounts.json
    echo ]>> accounts.json
)

where node >nul 2>nul
if %errorlevel% neq 0 (
    echo Instalando Node.js...
    powershell -Command "Start-Process 'https://nodejs.org/dist/v22.17.0/node-v22.17.0-x64.msi' -Wait"
)
call npm install
call npx playwright install
call node bot.js
pause