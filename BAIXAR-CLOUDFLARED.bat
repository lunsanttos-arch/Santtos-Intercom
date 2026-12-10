@echo off
setlocal
cd /d "%~dp0"

if exist "%~dp0cloudflared.exe" (
  echo cloudflared.exe ja esta instalado.
  exit /b 0
)

echo Baixando Cloudflare Tunnel oficial...
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command ^
  "$ErrorActionPreference='Stop'; Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' -OutFile '%~dp0cloudflared.exe'"

if errorlevel 1 (
  echo.
  echo Nao foi possivel baixar o cloudflared. O servidor local ainda pode funcionar.
  exit /b 1
)

echo cloudflared.exe instalado com sucesso.
exit /b 0
