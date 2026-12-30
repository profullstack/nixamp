<#
.SYNOPSIS
  nixamp installer for Windows.

.DESCRIPTION
  irm https://nixamp.com/install.ps1 | iex

  Installs the app and the CLI under %LOCALAPPDATA%\nixamp. No administrator
  rights, no registry, nothing outside your profile. The CLI runs on the Node
  inside the app bundle, so no system Node is needed.

  Updating is `nixamp update` and removing is `nixamp uninstall`, which runs a
  script this installer leaves behind.

.PARAMETER CliOnly
  Never install the app. The CLI then needs Node 24 or newer on PATH.

.PARAMETER Version
  Install a specific release instead of the latest.

.PARAMETER Prefix
  Install root. Defaults to $env:LOCALAPPDATA\nixamp.

.EXAMPLE
  & ([scriptblock]::Create((irm https://nixamp.com/install.ps1))) -CliOnly
#>
[CmdletBinding()]
param(
  [switch]$CliOnly,
  [string]$Version = $env:NIXAMP_VERSION,
  [string]$Prefix = $(if ($env:NIXAMP_PREFIX) { $env:NIXAMP_PREFIX } else { Join-Path $env:LOCALAPPDATA 'nixamp' })
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Repo = 'profullstack/nixamp'
$Site = if ($env:NIXAMP_SITE) { $env:NIXAMP_SITE } else { 'https://nixamp.com' }

function Fail($message) {
  Write-Error "nixamp: $message"
  exit 1
}

# arm64 Windows exists and Electron ships for it, so do not assume x64.
$Arch = switch ($env:PROCESSOR_ARCHITECTURE) {
  'AMD64' { 'x64' }
  'ARM64' { 'arm64' }
  'x86'   { Fail 'nixamp does not ship a 32-bit build.' }
  default { 'x64' }
}

$pinned = [bool]$Version
if (-not $Version) {
  try {
    $latest = Invoke-RestMethod "https://api.github.com/repos/$Repo/releases/latest"
    $Version = $latest.tag_name -replace '^v', ''
  } catch {
    Fail "could not determine the latest version. Pass -Version, or see $Site"
  }
}

# A release can be the CLI's alone, with the desktop builds to follow. The app
# then comes from the newest release that has it, and the CLI is the latest
# either way.
$appVersion = $Version
if (-not $CliOnly -and -not $pinned -and -not $env:NIXAMP_RELEASE_BASE) {
  try {
    # nixamp.com knows. GitHub's API is the second choice: it answers an address
    # 60 times an hour, and an office or a phone network shares one.
    $found = $null
    try {
      if ("$(Invoke-RestMethod "$Site/download/versions")" -match "(?m)^win-$Arch (\d+\.\d+\.\d+)\r?$") { $found = $Matches[1] }
    } catch { }
    if (-not $found) { $found = Invoke-RestMethod "https://api.github.com/repos/$Repo/releases?per_page=30" | ForEach-Object { $_ } |
      Where-Object { $_.tag_name -match '^v\d+\.\d+\.\d+$' -and ($_.assets.name -contains "nixamp-$($_.tag_name.Substring(1))-win-$Arch.zip") } |
      ForEach-Object { [version]$_.tag_name.Substring(1) } | Sort-Object -Descending | Select-Object -First 1 }
    if ($found) { $appVersion = "$found" }
  } catch {
    # Not known: the latest is tried, and what happens then is said below.
  }
}

$Base = if ($env:NIXAMP_RELEASE_BASE) {
  $env:NIXAMP_RELEASE_BASE
} else {
  "https://github.com/$Repo/releases/download/v$Version"
}
$AppBase = if ($env:NIXAMP_RELEASE_BASE) { $Base } else { "https://github.com/$Repo/releases/download/v$appVersion" }

$Bin = Join-Path $Prefix 'bin'
$Share = Join-Path $Prefix 'share'

Write-Host "nixamp $Version"
Write-Host "  platform:  windows-$Arch"
Write-Host "  desktop:   $(if ($CliOnly) { 'no' } else { 'yes' })"
Write-Host "  prefix:    $Prefix"
Write-Host ""

$work = Join-Path ([System.IO.Path]::GetTempPath()) ("nixamp-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $work, $Bin, $Share | Out-Null

$paths = New-Object System.Collections.Generic.List[string]
$paths.Add((Join-Path $Bin 'nixamp.cmd'))
$paths.Add($Share)
$method = 'cli-tarball'
$appDir = Join-Path $Share 'app'
$cliDir = $null
$runtime = $null
$keep = $false

# --- the CLI bundle -----------------------------------------------------------

# Pure JavaScript, so one bundle runs everywhere a Node does. Fetched first and
# for everybody: an app install gets it too, in place of the CLI the app was
# packed with. That one is as old as the app and, up to and including 0.82.1, is
# missing packages: the `nixamp` command stopped at its first import.
$asset = "nixamp-cli-$Version.tar.gz"
Write-Host 'Downloading the CLI...'
$tarball = Join-Path $work 'cli.tar.gz'
try {
  Invoke-WebRequest "$Base/$asset" -OutFile $tarball
} catch {
  Fail "could not download $Base/$asset"
}

function Put-Cli($dir) {
  if (Test-Path $dir) { Remove-Item -Recurse -Force $dir }
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  # bsdtar has shipped in Windows since 1809 and reads gzip, so there is no
  # third-party unpacker to ask for.
  tar -xzf $tarball -C $dir --strip-components=1
  if ($LASTEXITCODE -ne 0) { Fail 'could not unpack the CLI.' }
}

# --- the app ------------------------------------------------------------------

if (-not $CliOnly) {
  $asset = "nixamp-$appVersion-win-$Arch.zip"
  Write-Host "Downloading the app ($appVersion)..."
  try {
    try {
      Invoke-WebRequest "$AppBase/$asset" -OutFile (Join-Path $work 'app.zip')
    } catch {
      # Somebody who has the app and updates it is not left with a CLI in its
      # place because a download failed: nothing has been replaced yet.
      if (Test-Path (Join-Path $appDir 'nixamp.exe')) { $keep = $true }
      throw
    }
    if (Test-Path $appDir) { Remove-Item -Recurse -Force $appDir }
    New-Item -ItemType Directory -Force -Path $appDir | Out-Null
    Expand-Archive -Path (Join-Path $work 'app.zip') -DestinationPath $appDir -Force
    $method = 'windows-app'
    $cliDir = Join-Path $appDir 'resources\cli'
    $runtime = Join-Path $appDir 'nixamp.exe'
    Put-Cli $cliDir

    # A Start menu shortcut, which is what the NSIS installer would give you,
    # done without touching anything outside the profile.
    $menu = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\nixamp.lnk'
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut($menu)
    $link.TargetPath = $runtime
    $link.WorkingDirectory = $appDir
    $link.Description = "It really whips the terminal's ass."
    $link.Save()
    $paths.Add($menu)
  } catch {
    if ($keep) { Fail "could not get the app for windows-$Arch at $appVersion; nothing was changed. Try again later, or pass -CliOnly for the CLI alone." }
    Write-Host "  the app could not be installed ($($_.Exception.Message)); installing the CLI only."
    $CliOnly = $true
    $method = 'cli-tarball'
  }
}

# --- the CLI ------------------------------------------------------------------

if ($method -eq 'cli-tarball') {
  # Nothing of a half-finished app install is used.
  $runtime = $null
  $cliDir = Join-Path $Share 'cli'
  Put-Cli $cliDir

  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host '  note: no app was installed, so the CLI needs Node 24 or newer. It was not found.'
  }
}

# The shim, written here because only the installer knows which of the two
# runtimes this machine ended up with.
$entry = Join-Path $cliDir 'bin\nixamp.mjs'
$shim = Join-Path $Bin 'nixamp.cmd'
if ($runtime) {
  @"
@echo off
rem nixamp. Runs on the Node inside the app, so no system Node is required.
rem Written by the installer; ``nixamp uninstall`` removes it.
set NIXAMP_HOME=$Share
set ELECTRON_RUN_AS_NODE=1
"$runtime" "$entry" %*
"@ | Set-Content -Path $shim -Encoding ASCII
} else {
  @"
@echo off
rem nixamp. Written by the installer; ``nixamp uninstall`` removes it.
set NIXAMP_HOME=$Share
node "$entry" %*
"@ | Set-Content -Path $shim -Encoding ASCII
}

# --- what was installed, and how to remove it ---------------------------------

$manifest = [ordered]@{
  version     = $Version
  method      = $method
  installer   = "$Site/install.ps1"
  installedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  prefix      = $Prefix
  desktop     = ($method -eq 'windows-app')
  paths       = $paths.ToArray()
}
$manifest | ConvertTo-Json | Set-Content -Path (Join-Path $Share 'manifest.json') -Encoding UTF8

$removals = ($paths | ForEach-Object { "Remove-Item -Recurse -Force -ErrorAction SilentlyContinue '$_'" }) -join "`n"
@"
# Removes nixamp. Written by the installer, which knew exactly what it created.
# Your music is NOT touched.
$removals
Write-Host 'nixamp removed.'
"@ | Set-Content -Path (Join-Path $Share 'uninstall.ps1') -Encoding UTF8

Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue

# --- PATH ---------------------------------------------------------------------

$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if ($userPath -notlike "*$Bin*") {
  [Environment]::SetEnvironmentVariable('Path', "$userPath;$Bin", 'User')
  Write-Host ""
  Write-Host "Added $Bin to your PATH. Open a new terminal for it to take effect."
}

Write-Host ""
Write-Host "Installed nixamp $Version"
Write-Host "  $(if ($method -eq 'windows-app') { 'app and CLI' } else { 'CLI only' })"

# ffmpeg decodes every track. Saying so now beats a confusing failure on first
# use, when the playlist loads and nothing comes out of the speakers.
if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue)) {
  Write-Host ""
  Write-Host '  ffmpeg was not found, and nixamp decodes with ffmpeg.'
  Write-Host '  winget install Gyan.FFmpeg'
}

Write-Host ""
Write-Host 'Try:  nixamp %USERPROFILE%\Music'
Write-Host 'Update with `nixamp update`, remove with `nixamp uninstall`.'
Write-Host "Docs: $Site"
