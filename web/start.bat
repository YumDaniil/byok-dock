@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Не найден Node.js. Установите Node.js 22+ и повторите запуск.
  pause
  exit /b 1
)
node bin\byokdock.mjs serve --port %BYOKDOCK_PORT% %*
if errorlevel 1 pause
