# Resolve and check the bundled executable before running any release code.
# stdout is captured by MCP.cmd; diagnostics use stderr only.
$ErrorActionPreference = 'Stop'
function Read-LocalJson([string] $File) {
  $item = Get-Item -LiteralPath $File -Force
  if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.Length -gt 4194304) { throw 'invalid_file' }
  return (Get-Content -LiteralPath $File -Raw -Encoding UTF8 | ConvertFrom-Json)
}
function Get-LocalHash([string] $File) {
  # Use .NET directly: a parent PowerShell 7 may supply a PSModulePath that
  # prevents Windows PowerShell from auto-loading Get-FileHash.
  $stream = [IO.File]::OpenRead($File)
  $digest = [Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($digest.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
  finally { $digest.Dispose(); $stream.Dispose() }
}
try {
  $root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
  $marker = Read-LocalJson (Join-Path $root 'install.json')
  if ($marker.product -cne 'agent-bridge-portable' -or $marker.bootstrapVersion -ne 1) { throw 'invalid_installation' }
  $pointer = Read-LocalJson (Join-Path $root 'active.json')
  if ($pointer.releaseId -isnot [string] -or $pointer.releaseId -cnotmatch '^[a-f0-9]{20}$' -or
      $pointer.manifestSha256 -isnot [string] -or $pointer.manifestSha256 -cnotmatch '^[a-f0-9]{64}$' -or
      !$pointer.manifestSha256.StartsWith($pointer.releaseId)) { throw 'invalid_pointer' }
  $release = Join-Path $root ('releases/' + $pointer.releaseId)
  foreach ($folder in @((Join-Path $root 'releases'), $release, (Join-Path $release 'runtime'))) {
    $item = Get-Item -LiteralPath $folder -Force
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'invalid_directory' }
  }
  $manifestFile = Join-Path $release 'release.json'
  $manifest = Read-LocalJson $manifestFile
  if ((Get-LocalHash $manifestFile) -cne $pointer.manifestSha256) { throw 'invalid_manifest' }
  if ($manifest.product -cne 'agent-bridge-portable' -or $manifest.schemaVersion -ne 1 -or
      $manifest.bootstrapVersion -ne 1 -or $manifest.platform -cne 'win32' -or $manifest.arch -cne 'x64') { throw 'incompatible_release' }
  $entries = @($manifest.files | Where-Object { $_.path -ceq 'runtime/node.exe' })
  if ($entries.Count -ne 1 -or $entries[0].sha256 -isnot [string] -or $entries[0].sha256 -cnotmatch '^[a-f0-9]{64}$') { throw 'invalid_runtime_entry' }
  $node = Join-Path $release 'runtime/node.exe'
  $item = Get-Item -LiteralPath $node -Force
  if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.Length -ne $entries[0].size -or
      (Get-LocalHash $node) -cne $entries[0].sha256) { throw 'invalid_runtime' }
  # Pin this snapshot through Node startup, even if an update switches active.json.
  [Console]::Out.WriteLine($pointer.releaseId + ' ' + $pointer.manifestSha256)
} catch {
  [Console]::Error.WriteLine('CLI Link MCP runtime verification failed. Check the installation and active.json.')
  exit 1
}
