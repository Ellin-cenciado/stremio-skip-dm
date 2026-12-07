# Removes Stremio Download Manager shortcuts, daemons and (optionally) data.
# Usage: powershell -ExecutionPolicy Bypass -File uninstall-windows.ps1 [-Purge]
param(
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\stremio-dm'),
  [switch]$Purge
)

$ErrorActionPreference = 'Stop'

$stateDir = Join-Path $env:LOCALAPPDATA 'stremio-dm'
$configDir = Join-Path $env:APPDATA 'stremio-dm'

foreach ($pidFile in @((Join-Path $stateDir 'injector.pid'), (Join-Path $stateDir 'daemon.pid'))) {
  if (Test-Path $pidFile) {
    $processId = (Get-Content $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($processId -match '^\d+$') {
      Stop-Process -Id ([int]$processId) -Force -ErrorAction SilentlyContinue
    }
  }
}

$desktop = [Environment]::GetFolderPath('Desktop')
$programs = [Environment]::GetFolderPath('Programs')
foreach ($shortcut in @(
    (Join-Path $desktop 'Stremio (Download Manager).lnk'),
    (Join-Path $desktop 'Stremio Downloads.lnk')
  )) {
  Remove-Item $shortcut -Force -ErrorAction SilentlyContinue
}
Remove-Item (Join-Path $programs 'Stremio Download Manager') -Recurse -Force -ErrorAction SilentlyContinue

if ($Purge) {
  Remove-Item $stateDir -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item $configDir -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host 'Removed shortcuts, state, configuration and the program.'
} else {
  Write-Host 'Removed shortcuts and stopped the daemons. Downloads and state were kept.'
}

# Delete the program directory once this process has exited.
$marker = Join-Path $InstallDir 'app\bin\stremio-dm.js'
if (Test-Path $marker) {
  Start-Process -FilePath $env:ComSpec -ArgumentList '/c', "timeout /t 3 >nul & rmdir /s /q `"$InstallDir`"" -WindowStyle Hidden
}
