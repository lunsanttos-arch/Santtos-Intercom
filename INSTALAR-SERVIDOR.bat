@echo off
cd /d "%~dp0"
if not exist "%~dp0node_modules\mediasoup\worker\out\Release\mediasoup-worker.exe" set SANTTOS_REINSTALL=1
if not exist "%~dp0node_modules\ws\index.js" set SANTTOS_REINSTALL=1
if defined SANTTOS_REINSTALL (
  echo Instalando dependencias do servidor...
  call npm install --omit=dev
  if errorlevel 1 (
    echo.
    echo Nao foi possivel instalar as dependencias.
    pause
    exit /b 1
  )
)
if not exist "%~dp0cloudflared.exe" call "%~dp0BAIXAR-CLOUDFLARED.bat"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0windows-service\InstalarServidor.ps1"
if errorlevel 1 (
  echo.
  echo A instalacao nao foi concluida.
  pause
  exit /b 1
)
call "%~dp0SANTTOS-INTERCOM.bat"
