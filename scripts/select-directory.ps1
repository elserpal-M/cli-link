$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$dialog = $null
$owner = $null
try {
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.Application]::EnableVisualStyles()
    $dialog = [System.Windows.Forms.FolderBrowserDialog]::new()
    $dialog.Description = $env:KELIVO_BRIDGE_DIRECTORY_TITLE
    $dialog.ShowNewFolderButton = $false
    $initial = $env:KELIVO_BRIDGE_DIRECTORY_INITIAL
    if (-not [System.IO.Directory]::Exists($initial)) {
        $initial = $env:USERPROFILE
    }
    # This PC lists drive roots directly. UNC paths use the Desktop namespace.
    if ($initial -notlike '\\*') {
        $dialog.RootFolder = [System.Environment+SpecialFolder]::MyComputer
    }
    $dialog.SelectedPath = $initial

    # A transparent owner keeps the folder dialog above the browser without a console window.
    $owner = [System.Windows.Forms.Form]::new()
    $owner.Text = 'CLI Link'
    $owner.ShowInTaskbar = $false
    $owner.TopMost = $true
    $owner.Opacity = 0
    $owner.Size = [System.Drawing.Size]::new(1, 1)
    $owner.StartPosition = 'CenterScreen'
    $owner.Show()
    $owner.Activate()
    if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
        @{ cancelled = $false; path = $dialog.SelectedPath } | ConvertTo-Json -Compress
    } else {
        @{ cancelled = $true; path = $null } | ConvertTo-Json -Compress
    }
} catch {
    '{"error":"directory_picker_failed"}'
    exit 1
} finally {
    if ($null -ne $dialog) { $dialog.Dispose() }
    if ($null -ne $owner) { $owner.Dispose() }
}
