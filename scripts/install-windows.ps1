# Installs Stremio Download Manager for the current Windows user.
# Usage: powershell -ExecutionPolicy Bypass -File install-windows.ps1 [-InstallDir <path>] [-NoShortcuts]
param(
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\stremio-dm'),
  [switch]$NoShortcuts
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$NodeVersion = '22.23.5'
$NodeZipSha256 = '4A191082E9706866830379D577D2CC8A50C776FCD9436A8D061B063ED0D9A0E3'

$sourceDir = Split-Path $PSScriptRoot -Parent
$appDir = Join-Path $InstallDir 'app'
$runtimeDir = Join-Path $InstallDir 'runtime'
$nodeExe = Join-Path $runtimeDir 'node.exe'

New-Item -ItemType Directory -Force $appDir, $runtimeDir | Out-Null

# Copy the application files when the installer is run from a checkout.
if ((Resolve-Path $sourceDir).Path -ne (Resolve-Path $appDir).Path) {
  foreach ($item in @('package.json', 'LICENSE', 'README.md', 'WINDOWS.md', 'src', 'bin', 'public', 'assets', 'scripts')) {
    $from = Join-Path $sourceDir $item
    $to = Join-Path $appDir $item
    if (Test-Path $from) {
      # Copy-Item nests the source directory inside an existing destination
      # (e.g. app/src/src), so replace the destination outright.
      if (Test-Path $to) { Remove-Item $to -Recurse -Force }
      Copy-Item $from $to -Recurse -Force
    }
  }
}

# Bundle a private Node.js 22 runtime (Stremio's own runtime is Node 18).
if (-not (Test-Path $nodeExe)) {
  Write-Host 'Downloading Node.js 22 runtime...'
  $zip = Join-Path $env:TEMP "node-v$NodeVersion-win-x64.zip"
  $expand = Join-Path $env:TEMP "node-v$NodeVersion-win-x64"
  if (-not (Test-Path $zip)) {
    Invoke-WebRequest -Uri "https://nodejs.org/dist/v$NodeVersion/node-v$NodeVersion-win-x64.zip" -OutFile $zip
  }
  $hash = (Get-FileHash $zip -Algorithm SHA256).Hash
  if ($hash -ne $NodeZipSha256) {
    throw "Node.js download checksum mismatch: $hash"
  }
  if (-not (Test-Path (Join-Path $expand 'node.exe'))) {
    if (Test-Path $expand) { Remove-Item $expand -Recurse -Force }
    Expand-Archive $zip -DestinationPath $expand -Force
  }
  Copy-Item (Join-Path $expand 'node.exe') $nodeExe -Force
}

$version = & $nodeExe --version
Write-Host "Node runtime: $version"

function Write-Shim([string]$name, [string]$command) {
  $path = Join-Path $InstallDir $name
  $lines = @(
    '@echo off',
    'setlocal',
    "`"$nodeExe`" `"$(Join-Path $appDir 'bin\stremio-dm.js')`" $command %*"
  )
  if ($name -ne 'stremio-dm.cmd') {
    $lines += 'if errorlevel 1 pause'
  }
  Set-Content -Path $path -Value $lines -Encoding ASCII
}

Write-Shim 'stremio-dm.cmd' ''
Write-Shim 'launch.cmd' 'launch --restart-if-needed'
Write-Shim 'dashboard.cmd' 'open'

if ($NoShortcuts) {
  Write-Host "Installed to $InstallDir"
  return
}

$icon = Join-Path $env:LOCALAPPDATA 'Programs\Stremio\stremio-shell-ng.exe'
if (-not (Test-Path $icon)) { $icon = "$env:SystemRoot\System32\shell32.dll" }

function New-Shortcut([string]$path, [string]$target, [string]$description) {
  $parent = Split-Path $path -Parent
  New-Item -ItemType Directory -Force $parent | Out-Null
  $shell = New-Object -ComObject WScript.Shell
  $shortcut = $shell.CreateShortcut($path)
  $shortcut.TargetPath = $target
  $shortcut.WorkingDirectory = $InstallDir
  $shortcut.IconLocation = "$icon,0"
  $shortcut.Description = $description
  $shortcut.WindowStyle = 7
  $shortcut.Save()
}

$desktop = [Environment]::GetFolderPath('Desktop')
$programs = [Environment]::GetFolderPath('Programs')
$startMenu = Join-Path $programs 'Stremio Download Manager'

New-Shortcut (Join-Path $desktop 'Stremio (Download Manager).lnk') (Join-Path $InstallDir 'launch.cmd') 'Start Stremio with the Download menu and Skip Intro buttons'
New-Shortcut (Join-Path $desktop 'Stremio Downloads.lnk') (Join-Path $InstallDir 'dashboard.cmd') 'Open the Stremio download dashboard'
New-Shortcut (Join-Path $startMenu 'Stremio (Download Manager).lnk') (Join-Path $InstallDir 'launch.cmd') 'Start Stremio with the Download menu and Skip Intro buttons'
New-Shortcut (Join-Path $startMenu 'Stremio Downloads.lnk') (Join-Path $InstallDir 'dashboard.cmd') 'Open the Stremio download dashboard'

# Keep the normal Stremio icons working through the bridge. Stremio updates
# recreate the Start Menu shortcut and point it at stremio-shell-ng.exe again,
# which starts the app without the DevTools bridge.
$backupDir = Join-Path $InstallDir 'shortcut-backups'
New-Item -ItemType Directory -Force $backupDir | Out-Null
$launchPath = Join-Path $InstallDir 'launch.cmd'
$shell = New-Object -ComObject WScript.Shell
$existingShortcuts = @(
  @{ Link = (Join-Path $desktop 'Stremio.lnk'); Backup = 'Stremio.Desktop.lnk' },
  @{ Link = (Join-Path $programs 'Stremio.lnk'); Backup = 'Stremio.StartMenu.lnk' }
)
foreach ($entry in $existingShortcuts) {
  if (-not (Test-Path $entry.Link)) { continue }
  $shortcut = $shell.CreateShortcut($entry.Link)
  $target = [string]$shortcut.TargetPath
  if (-not $target) { continue }
  if ($target -ieq $launchPath) { continue }
  if ($target -notmatch '(?i)stremio') { continue }
  $backupPath = Join-Path $backupDir $entry.Backup
  if (-not (Test-Path $backupPath)) { Copy-Item $entry.Link $backupPath -Force }
  $shortcut.TargetPath = $launchPath
  $shortcut.Arguments = ''
  $shortcut.WorkingDirectory = $InstallDir
  $shortcut.IconLocation = "$icon,0"
  $shortcut.Description = 'Start Stremio with the Download menu and Skip Intro buttons'
  $shortcut.WindowStyle = 7
  $shortcut.Save()
  Write-Host "Repointed $($entry.Link)"
}
$restoreLines = @('$ErrorActionPreference = ''Stop''', '$backup = $PSScriptRoot')
foreach ($entry in $existingShortcuts) {
  if (Test-Path (Join-Path $backupDir $entry.Backup)) {
    $restoreLines += "Copy-Item (Join-Path `$backup '$($entry.Backup)') -Destination `"$($entry.Link)`" -Force"
  }
}
if ($restoreLines.Count -gt 2) {
  $restoreLines += "Write-Host 'Restored the original Stremio shortcuts.'"
  Set-Content -Path (Join-Path $backupDir 'restore-stremio-shortcuts.ps1') -Value $restoreLines -Encoding ASCII
}

Write-Host ''
Write-Host "Installed to $InstallDir"
Write-Host "CLI: $(Join-Path $InstallDir 'stremio-dm.cmd') status"
Write-Host "Start Stremio from the 'Stremio (Download Manager)' shortcut."
