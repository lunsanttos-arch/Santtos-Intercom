$ErrorActionPreference = 'Stop'
$taskName = 'Santtos Intercom Server'
$firewallName = 'Santtos Intercom - Porta 8080'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Start-Process powershell.exe -Verb RunAs -Wait -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',('"' + $MyInvocation.MyCommand.Path + '"'))
  exit $LASTEXITCODE
}

if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
}
foreach ($mediaRule in @('Santtos Intercom - Audio UDP', 'Santtos Intercom - Audio TCP')) {
  if (Get-NetFirewallRule -DisplayName $mediaRule -ErrorAction SilentlyContinue) { Remove-NetFirewallRule -DisplayName $mediaRule }
}
if (Get-NetFirewallRule -DisplayName $firewallName -ErrorAction SilentlyContinue) {
  Remove-NetFirewallRule -DisplayName $firewallName
}
Write-Host ''
Write-Host 'Servidor automático removido.' -ForegroundColor Green
Write-Host 'Usuários, permissões e registros foram preservados na pasta data.'
