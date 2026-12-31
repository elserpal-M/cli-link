import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { desktopError } from './codex-app-client.mjs';

const execute = promisify(execFile);

function appEnvironment(base, codexHome) {
  const env = { ...base };
  for (const key of Object.keys(env)) {
    if (/^(?:CODEX_|OPENAI_|ANTHROPIC_|CLAUDE_|GEMINI_|GOOGLE_GEMINI_|ANTIGRAVITY_|AGY_|KELIVO_BRIDGE_|CLI_LINK_)/i.test(key)
      || /^(?:CLAUDECODE|GOOGLE_API_KEY|GOOGLE_APPLICATION_CREDENTIALS|NODE_OPTIONS|NODE_PATH|NO_COLOR|FORCE_COLOR|HOME)$/i.test(key)) delete env[key];
  }
  if (codexHome) env.CODEX_HOME = codexHome;
  return env;
}

// An explicit new-chat request may reopen the installed App. Background
// notification/recovery monitors never call this entry.
export async function launchCodexDesktop(threadId, { platform = process.platform, run = execute, env = process.env, codexHome } = {}) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(threadId ?? ''))
    throw desktopError('desktop_target_unavailable');
  if (platform !== 'win32') throw desktopError('desktop_launch_unsupported');
  const script = `
$ErrorActionPreference = 'Stop'
$taskDesktopPackage = Get-AppxPackage -Name 'OpenAI.Codex' | Select-Object -First 1
if ($null -eq $taskDesktopPackage) { throw 'desktop_app_not_installed' }
$taskDesktopManifest = Get-AppxPackageManifest $taskDesktopPackage
$taskDesktopEntry = $taskDesktopManifest.Package.Applications.Application | Where-Object { $_.Id -eq 'App' } | Select-Object -First 1
if ($null -eq $taskDesktopEntry) { throw 'desktop_app_not_installed' }
$taskDesktopAppId = $taskDesktopPackage.PackageFamilyName + '!' + $taskDesktopEntry.Id
$env:USERPROFILE = [Environment]::GetFolderPath('UserProfile')
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CliLinkDesktopActivation {
  [ComImport, Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C")]
  private class ActivationManager { }
  [ComImport, Guid("2E941141-7F97-4756-BA1D-9DECDE894A3D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IActivationManager {
    [PreserveSig] int ActivateApplication([MarshalAs(UnmanagedType.LPWStr)] string appId,
      [MarshalAs(UnmanagedType.LPWStr)] string arguments, uint options, out uint processId);
  }
  public static uint Open(string appId, string arguments) {
    var manager = (IActivationManager)new ActivationManager();
    try {
      uint processId;
      Marshal.ThrowExceptionForHR(manager.ActivateApplication(appId, arguments, 0, out processId));
      return processId;
    } finally { Marshal.ReleaseComObject(manager); }
  }
}
'@
[void][CliLinkDesktopActivation]::Open($taskDesktopAppId, 'codex://threads/${threadId}')
`;
  try {
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 15000, maxBuffer: 64 * 1024, env: appEnvironment(env, codexHome) });
  } catch { throw desktopError('desktop_launch_failed'); }
}

export async function launchAntigravityApp({ platform = process.platform, run = execute, env = process.env } = {}) {
  if (platform !== 'win32') throw desktopError('antigravity_launch_unsupported');
  const script = `
$ErrorActionPreference = 'Stop'
$taskAgyInstall = Get-ItemProperty 'HKCU:/Software/Microsoft/Windows/CurrentVersion/Uninstall/*' | Where-Object { $_.DisplayName -match '^Antigravity(?: [0-9.]+)?$' } | Select-Object -First 1
if ($null -eq $taskAgyInstall) { throw 'antigravity_app_not_installed' }
$taskAgyExecutable = ($taskAgyInstall.DisplayIcon -replace ',[0-9]+$', '').Trim('"')
if (-not (Test-Path -LiteralPath $taskAgyExecutable -PathType Leaf)) { throw 'antigravity_app_not_installed' }
$env:USERPROFILE = [Environment]::GetFolderPath('UserProfile')
Start-Process -FilePath $taskAgyExecutable
`;
  try {
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 15000, maxBuffer: 64 * 1024, env: appEnvironment(env) });
  } catch { throw desktopError('antigravity_launch_failed'); }
}
