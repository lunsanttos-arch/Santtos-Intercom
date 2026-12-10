$ErrorActionPreference = 'Stop'
$taskName = 'Santtos Intercom Server'
$firewallName = 'Santtos Intercom - Porta 8080'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Start-Process powershell.exe -Verb RunAs -Wait -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',('"' + $MyInvocation.MyCommand.Path + '"'))
  exit $LASTEXITCODE
}

try {
  $nodeCommand = Get-Command node.exe -ErrorAction Stop
  $nodePath = $nodeCommand.Source
  if (-not (Test-Path -LiteralPath $nodePath)) { throw 'Node.js não encontrado.' }
} catch {
  Write-Host 'ERRO: instale o Node.js LTS antes de instalar o servidor automático.' -ForegroundColor Red
  exit 1
}

$nodeFile = Join-Path $PSScriptRoot 'node-path.txt'
[IO.File]::WriteAllText($nodeFile, $nodePath, [Text.UTF8Encoding]::new($false))
New-Item -ItemType Directory -Path (Join-Path $root 'data\logs') -Force | Out-Null

$runner = Join-Path $PSScriptRoot 'ExecutarServidor.ps1'
$arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $runner + '"'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arguments -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtStartup
$taskPrincipal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries

if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
}
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $taskPrincipal -Settings $settings -Description 'Servidor local do Santtos Intercom' | Out-Null

if (Get-NetFirewallRule -DisplayName $firewallName -ErrorAction SilentlyContinue) {
  Remove-NetFirewallRule -DisplayName $firewallName
}
New-NetFirewallRule -DisplayName $firewallName -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8080 -Profile Private | Out-Null

# Servidor de mídia (áudio): 40000 = rede local, 40001 = internet (encaminhar no roteador).
foreach ($protocol in @('UDP', 'TCP')) {
  $mediaRule = "Santtos Intercom - Audio $protocol"
  if (Get-NetFirewallRule -DisplayName $mediaRule -ErrorAction SilentlyContinue) { Remove-NetFirewallRule -DisplayName $mediaRule }
  New-NetFirewallRule -DisplayName $mediaRule -Direction Inbound -Action Allow -Protocol $protocol -LocalPort 40000-40001 -Profile Private,Domain,Public | Out-Null
}

Start-ScheduledTask -TaskName $taskName
Start-Sleep -Seconds 2
try {
  $health = Invoke-RestMethod -Uri 'http://127.0.0.1:8080/api/health' -TimeoutSec 5
  if (-not $health.ok) { throw 'Resposta inválida.' }
  [IO.File]::WriteAllText((Join-Path $root 'windows-client\server-url.txt'), 'http://localhost:8080', [Text.UTF8Encoding]::new($false))
  Write-Host ''
  Write-Host 'SANTTOS INTERCOM INSTALADO COM SUCESSO' -ForegroundColor Green
  Write-Host 'O servidor está funcionando oculto e iniciará junto com o Windows.'
  Write-Host 'Não mova nem apague esta pasta enquanto o servidor estiver instalado.'
} catch {
  Write-Host ''
  Write-Host 'O serviço foi instalado, mas ainda não respondeu na porta 8080.' -ForegroundColor Yellow
  Write-Host 'Execute 2-STATUS-DO-SERVIDOR.bat para consultar o diagnóstico.'
}
