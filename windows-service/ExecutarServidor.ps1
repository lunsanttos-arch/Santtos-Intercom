$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$nodeFile = Join-Path $PSScriptRoot 'node-path.txt'
$logDir = Join-Path $root 'data\logs'
$logFile = Join-Path $logDir 'servidor.log'

New-Item -ItemType Directory -Path $logDir -Force | Out-Null
if (-not (Test-Path -LiteralPath $nodeFile)) { throw 'Caminho do Node.js não configurado.' }
$nodePath = (Get-Content -LiteralPath $nodeFile -Raw).Trim()
if (-not (Test-Path -LiteralPath $nodePath)) { throw 'Node.js não encontrado no caminho configurado.' }

Set-Location -LiteralPath $root
$timestamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
Add-Content -LiteralPath $logFile -Value "[$timestamp] Iniciando Santtos Intercom"

& $nodePath (Join-Path $root 'server.js') 2>&1 | ForEach-Object {
  Add-Content -LiteralPath $logFile -Value $_
}
exit $LASTEXITCODE
