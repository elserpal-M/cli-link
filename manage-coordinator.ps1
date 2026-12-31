param(
    [ValidateSet('start', 'status', 'stop')][string]$Action = 'status',
    [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$')][string]$Project = 'default',
    [string]$Root = (Join-Path $PSScriptRoot '..\shared'),
    [switch]$TerminalOutput,
    [ValidateRange(1, 8)][int]$Parallelism = 1,
    # CLI profiles open visible windows by default; -Headless selects background workers.
    [switch]$Headless,
    [ValidatePattern('^[a-zA-Z]{1,40}$')][string]$NativeEffort,
    [ValidatePattern('^[a-zA-Z]{1,40}$')][string]$NativePermissionMode,
    [ValidateSet('none', 'minimal', 'low', 'medium', 'high', 'xhigh')][string]$NativeCodexEffort,
    [ValidateSet('read-only', 'workspace-write', 'danger-full-access')][string]$NativeSandbox,
    [ValidateSet('never', 'on-request', 'untrusted', 'on-failure')][string]$NativeApprovalPolicy,
    [ValidateRange(100000, 1000000)][int]$NativeAutoCompactTokens,
    [ValidateRange(1, 16)][int]$NativeMaxWindows
)
$ErrorActionPreference = 'Stop'
$bridgeRoot = [IO.Path]::GetFullPath($Root)
$entry = Join-Path $PSScriptRoot 'src\coordinator.mjs'
$ownerPath = Join-Path $bridgeRoot '.coordinator.lock\owner.json'
$runtimePath = Join-Path $bridgeRoot '.runtime'

function Get-BridgeStatus {
    $owner = $null
    if (Test-Path -LiteralPath $ownerPath) {
        $owner = Get-Content -LiteralPath $ownerPath -Raw -Encoding UTF8 | ConvertFrom-Json
    }
    $active = $null
    if ($owner -and $owner.pid) {
        $active = Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$owner.pid)" |
            Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine.Contains($entry) }
    }
    [pscustomobject]@{
        running = [bool]$active
        pid = if ($active) { $active.ProcessId } else { $null }
        project = if ($owner) { $owner.project } else { $null }
        terminalOutput = [bool]($active -and $active.CommandLine -match '--terminal-output(?:\s|$)')
        visibleWindows = [bool]($active -and $active.CommandLine -notmatch '--headless(?:\s|$)')
        root = $bridgeRoot
        log = Join-Path $runtimePath 'coordinator.stdout.log'
    }
}

$current = Get-BridgeStatus
if ($Action -eq 'start' -and -not $current.running) {
    New-Item -ItemType Directory -Path $runtimePath -Force | Out-Null
    $nodePath = (Get-Command node.exe -ErrorAction Stop).Source
    $launchArgs = @('"' + $entry + '"', '--root', '"' + $bridgeRoot + '"', '--project', $Project, '--bootstrap', '--execute', '--watch', '--parallelism', [string]$Parallelism)
    if ($TerminalOutput) { $launchArgs += '--terminal-output' }
    if ($Headless) { $launchArgs += '--headless' }
    if ($NativeEffort) { $launchArgs += @('--native-effort', $NativeEffort) }
    if ($NativePermissionMode) { $launchArgs += @('--native-permission-mode', $NativePermissionMode) }
    if ($NativeCodexEffort) { $launchArgs += @('--native-codex-effort', $NativeCodexEffort) }
    if ($NativeSandbox) { $launchArgs += @('--native-sandbox', $NativeSandbox) }
    if ($NativeApprovalPolicy) { $launchArgs += @('--native-approval-policy', $NativeApprovalPolicy) }
    if ($PSBoundParameters.ContainsKey('NativeAutoCompactTokens')) { $launchArgs += @('--native-auto-compact-tokens', [string]$NativeAutoCompactTokens) }
    if ($PSBoundParameters.ContainsKey('NativeMaxWindows')) { $launchArgs += @('--native-max-windows', [string]$NativeMaxWindows) }
    $started = Start-Process -FilePath $nodePath -ArgumentList $launchArgs -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $runtimePath 'coordinator.stdout.log') -RedirectStandardError (Join-Path $runtimePath 'coordinator.stderr.log')
    for ($attempt = 0; $attempt -lt 10; $attempt++) {
        Start-Sleep -Milliseconds 500
        $current = Get-BridgeStatus
        if ($current.running) { break }
        if ($started.HasExited) { throw "Coordinator did not start. Inspect the runtime stderr log." }
    }
    if (-not $current.running) { throw "Coordinator startup did not establish its process lock." }
}
if ($Action -eq 'stop' -and $current.running) {
    & taskkill.exe /PID ([string]$current.pid) /T /F | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Unable to stop the coordinator process tree." }
    $current = Get-BridgeStatus
}
$current | ConvertTo-Json -Compress
