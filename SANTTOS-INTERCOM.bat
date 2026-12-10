@echo off
setlocal
cd /d "%~dp0"
set "URL_FILE=%~dp0windows-client\server-url.txt"
if not exist "%URL_FILE%" (
  echo.
  echo SANTTOS INTERCOM - CONFIGURACAO
  echo No computador servidor use: http://localhost:8080
  echo Em outro computador use o endereco informado na aba Servidor.
  echo Exemplo: http://192.168.1.50:8080
  echo.
  set /p "SANTTOS_SERVER_URL=Endereco do servidor: "
  if not defined SANTTOS_SERVER_URL (
    echo Endereco nao informado.
    pause
    exit /b 1
  )
  powershell -NoProfile -Command "[IO.File]::WriteAllText($env:URL_FILE, $env:SANTTOS_SERVER_URL, [Text.UTF8Encoding]::new($false))"
)
start "" powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "%~dp0windows-client\SanttosIntercom.ps1"
endlocal
