param(
  [Parameter(Mandatory=$true)][string]$InstallRoot,
  [string]$DesktopDirectory = [Environment]::GetFolderPath('DesktopDirectory'),
  [string]$ProgramsDirectory = [Environment]::GetFolderPath('Programs'),
  [switch]$App
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

try {
  $resolvedRoot = (Resolve-Path -LiteralPath $InstallRoot).ProviderPath
  $startPath = Join-Path $resolvedRoot 'Start.cmd'
  $marker = Get-Content -LiteralPath (Join-Path $resolvedRoot 'install.json') -Raw | ConvertFrom-Json
  if ($marker.product -ne 'agent-bridge-portable' -or $marker.bootstrapVersion -ne 1 -or !(Test-Path -LiteralPath $startPath -PathType Leaf)) {
    throw 'Invalid portable installation.'
  }
  if ([string]::IsNullOrWhiteSpace($DesktopDirectory) -or [string]::IsNullOrWhiteSpace($ProgramsDirectory)) {
    throw 'Shortcut folder unavailable.'
  }

  # Keep the shortcut target outside releases so upgrades and rollback use the
  # same entry point. Only a shipped ICO is used; do not upscale the old PNG.
  $active = Get-Content -LiteralPath (Join-Path $resolvedRoot 'active.json') -Raw | ConvertFrom-Json
  if ($active.releaseId -notmatch '^[a-f0-9]{20}$') { throw 'Invalid active release.' }
  $sourceIcon = Join-Path $resolvedRoot ('releases/' + $active.releaseId + '/app/web/icon.ico')
  $stableIcon = Join-Path $resolvedRoot 'CLI Link.ico'
  $hasIcon = Test-Path -LiteralPath $sourceIcon -PathType Leaf
  if ($hasIcon) {
    # Explorer caches icon images by location. Give changed bytes a new path,
    # outside release folders so release cleanup cannot break the shortcut.
    $sha256 = [Security.Cryptography.SHA256]::Create()
    try {
      $iconHash = [BitConverter]::ToString($sha256.ComputeHash([IO.File]::ReadAllBytes($sourceIcon))).Replace('-', '').ToLowerInvariant()
    } finally { $sha256.Dispose() }
    $shortcutIcon = Join-Path $resolvedRoot ('CLI Link-' + $iconHash.Substring(0, 16) + '.ico')
    Copy-Item -LiteralPath $sourceIcon -Destination $stableIcon -Force
    Copy-Item -LiteralPath $sourceIcon -Destination $shortcutIcon -Force
  }

  $shell = New-Object -ComObject WScript.Shell
  $result = @{ created = 0; updated = 0; skipped = 0 }
  $name = if ($App) { 'CLI Link (App).lnk' } else { 'CLI Link.lnk' }
  foreach ($folder in @($DesktopDirectory, $ProgramsDirectory)) {
    [IO.Directory]::CreateDirectory($folder) | Out-Null
    $shortcutPath = Join-Path $folder $name
    $exists = Test-Path -LiteralPath $shortcutPath
    $shortcut = $shell.CreateShortcut($shortcutPath)
    # Another portable installation may own the same name. Do not silently
    # redirect it; the user can rename that entry before rerunning this command.
    if ($exists -and ![string]::Equals($shortcut.TargetPath, $startPath, [StringComparison]::OrdinalIgnoreCase)) {
      $result.skipped++
      continue
    }
    $shortcut.TargetPath = $startPath
    $shortcut.Arguments = if ($App) { '--app' } else { '' }
    $shortcut.WorkingDirectory = $resolvedRoot
    $shortcut.Description = 'Open CLI Link'
    $shortcut.WindowStyle = 1
    if ($hasIcon) { $shortcut.IconLocation = $shortcutIcon + ',0' }
    $shortcut.Save()
    if ($exists) { $result.updated++ } else { $result.created++ }
  }
  $result | ConvertTo-Json -Compress
} catch {
  [Console]::Error.WriteLine('Unable to create CLI Link shortcuts. Existing panel configuration and history were not changed.')
  exit 1
}
