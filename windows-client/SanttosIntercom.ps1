Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class SanttosWindow {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
}
"@

$createdNew = $false
$singleInstance = [System.Threading.Mutex]::new($true, 'Local\SanttosIntercomDesktopController', [ref]$createdNew)
if (-not $createdNew) { exit 0 }

$script:baseDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$script:urlFile = Join-Path $script:baseDir 'server-url.txt'
$script:profileDir = Join-Path $env:LOCALAPPDATA 'SanttosIntercom\BrowserProfile'
$script:closing = $false

function Find-Browser {
  $candidates = @(
    (Join-Path $env:PROGRAMFILES 'Google\Chrome\Application\chrome.exe'),
    (Join-Path ${env:PROGRAMFILES(X86)} 'Google\Chrome\Application\chrome.exe'),
    (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe'),
    (Join-Path ${env:PROGRAMFILES(X86)} 'Microsoft\Edge\Application\msedge.exe'),
    (Join-Path $env:PROGRAMFILES 'Microsoft\Edge\Application\msedge.exe')
  )
  foreach ($candidate in $candidates) { if ($candidate -and (Test-Path -LiteralPath $candidate)) { return $candidate } }
  return $null
}

function Get-IntercomWindow {
  $profileMarker = $script:profileDir.ToLowerInvariant()
  $processIds = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    ($_.Name -eq 'chrome.exe' -or $_.Name -eq 'msedge.exe') -and
    $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains($profileMarker)
  } | Select-Object -ExpandProperty ProcessId

  foreach ($processId in $processIds) {
    $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
    if ($process -and $process.MainWindowHandle -ne [IntPtr]::Zero) { return $process }
  }
  return $null
}

function Start-IntercomWindow {
  if (Get-IntercomWindow) { return }
  $browserPath = Find-Browser
  if (-not $browserPath) {
    [System.Windows.Forms.MessageBox]::Show('Instale o Google Chrome ou o Microsoft Edge para usar o Santtos Intercom.', 'Santtos Intercom') | Out-Null
    $script:closing = $true; [System.Windows.Forms.Application]::Exit(); return
  }
  $url = (Get-Content -LiteralPath $script:urlFile -Raw).Trim()
  if ($url -notmatch '^https?://') {
    [System.Windows.Forms.MessageBox]::Show('O endereco do servidor e invalido. Apague windows-client\server-url.txt e inicie novamente.', 'Santtos Intercom') | Out-Null
    $script:closing = $true; [System.Windows.Forms.Application]::Exit(); return
  }
  New-Item -ItemType Directory -Path $script:profileDir -Force | Out-Null
  $arguments = @("--app=$url", "--user-data-dir=$script:profileDir", "--unsafely-treat-insecure-origin-as-secure=$url", '--no-first-run', '--disable-session-crashed-bubble')
  Start-Process -FilePath $browserPath -ArgumentList $arguments | Out-Null
}

function Bring-IntercomToFront {
  $window = Get-IntercomWindow
  if (-not $window) { return }
  $handle = $window.MainWindowHandle
  [SanttosWindow]::ShowWindow($handle, 9) | Out-Null
  [SanttosWindow]::SetWindowPos($handle, [IntPtr](-1), 0, 0, 0, 0, 0x0003) | Out-Null
  [SanttosWindow]::SetForegroundWindow($handle) | Out-Null
  [SanttosWindow]::SetWindowPos($handle, [IntPtr](-2), 0, 0, 0, 0, 0x0003) | Out-Null
}

function Show-IntercomWindow {
  $window = Get-IntercomWindow
  if (-not $window) {
    Start-IntercomWindow
    for ($attempt = 0; $attempt -lt 20 -and -not (Get-IntercomWindow); $attempt++) { Start-Sleep -Milliseconds 100 }
  }
  Bring-IntercomToFront
}

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$openItem = $menu.Items.Add('Abrir Santtos Intercom')
$exitItem = $menu.Items.Add('Sair')
$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Text = 'Santtos Intercom'
$tray.Icon = [System.Drawing.SystemIcons]::Information
$tray.ContextMenuStrip = $menu
$tray.Visible = $true
$tray.Add_DoubleClick({ Show-IntercomWindow })
$openItem.Add_Click({ Show-IntercomWindow })
$exitItem.Add_Click({
  $script:closing = $true
  $window = Get-IntercomWindow
  if ($window) { $window.CloseMainWindow() | Out-Null }
  $tray.Visible = $false; $tray.Dispose(); [System.Windows.Forms.Application]::Exit()
})

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 500
$timer.Add_Tick({
  if ($script:closing) { return }
  $window = Get-IntercomWindow
  if ($window -and $window.MainWindowTitle -like 'CHAMADA SANTTOS*') { Bring-IntercomToFront }
})

Start-IntercomWindow
$timer.Start()
[System.Windows.Forms.Application]::Run()
$timer.Stop(); $tray.Dispose(); $singleInstance.ReleaseMutex(); $singleInstance.Dispose()
