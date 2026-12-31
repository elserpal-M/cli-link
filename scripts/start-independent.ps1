param(
  [Parameter(Mandatory=$true)][string]$CommandLine,
  [Parameter(Mandatory=$true)][string]$WorkingDirectory
)
$ErrorActionPreference = 'Stop'
try {
  # WMI also places children in a provider Job unless breakaway is explicit.
  $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0; CreateFlags = [uint32]0x01000000 }
  $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine = $CommandLine
    CurrentDirectory = $WorkingDirectory
    ProcessStartupInformation = $startup
  }
  [pscustomobject]@{ returnValue = [int]$created.ReturnValue; pid = [int]$created.ProcessId } | ConvertTo-Json -Compress
  if ($created.ReturnValue -ne 0) { exit 1 }
} catch {
  # Do not print the command line, environment, or an unsanitized system error.
  [Console]::Error.WriteLine('Independent panel launch failed.')
  exit 1
}
