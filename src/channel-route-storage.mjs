import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

export const BACKUP_ID = /^\d{8}T\d{6}Z-[a-f0-9]{6}$/;
export const SERVICE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const execute = promisify(execFile);
const unavailable = () => Object.assign(new Error("Channel route storage is unavailable."), { code: "ROUTE_STORAGE_UNAVAILABLE" });
export const routeStoragePath = root => path.resolve(root, ".runtime", "channel-routes");

const windowsCheck = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  $plan = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__PLAN__')))
  $owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
  function Plain($file, $directory) {
    $attributes = [IO.File]::GetAttributes($file)
    if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or
        (($attributes -band [IO.FileAttributes]::Directory) -ne 0) -ne $directory) { throw 'invalid' }
  }
  function Private($file, $directory) {
    Plain $file $directory
    $security = if ($directory) { [IO.Directory]::GetAccessControl($file) } else { [IO.File]::GetAccessControl($file) }
    $rules = @($security.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    $inheritance = if ($directory) { 3 } else { 0 }
    if ($security.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $owner.Value -or
        -not $security.AreAccessRulesProtected -or $rules.Count -ne 1 -or
        $rules[0].IdentityReference.Value -ne $owner.Value -or $rules[0].IsInherited -or
        $rules[0].AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or
        $rules[0].FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or
        [int]$rules[0].InheritanceFlags -ne $inheritance -or [int]$rules[0].PropagationFlags -ne 0) { throw 'invalid' }
  }
  foreach ($directory in $plan.directories) {
    if ([IO.Directory]::Exists($directory.path) -or [IO.File]::Exists($directory.path)) {
      if ($directory.exclusive) { throw 'exists' }
    } elseif ($directory.create -and $directory.private) {
      $security = New-Object Security.AccessControl.DirectorySecurity
      $security.SetOwner($owner)
      $security.SetAccessRuleProtection($true, $false)
      $rule = New-Object Security.AccessControl.FileSystemAccessRule($owner, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
      $security.AddAccessRule($rule)
      [void][IO.Directory]::CreateDirectory($directory.path, $security)
    }
    if ($directory.private) { Private $directory.path $true } else { Plain $directory.path $true }
  }
  foreach ($file in $plan.files) {
    Plain $file.path $false
    if ($file.protect) {
      if ((New-Object IO.FileInfo($file.path)).Length -ne 0) { throw 'not empty' }
      $security = New-Object Security.AccessControl.FileSecurity
      $security.SetOwner($owner)
      $security.SetAccessRuleProtection($true, $false)
      $rule = New-Object Security.AccessControl.FileSystemAccessRule($owner, 'FullControl', 'Allow')
      $security.AddAccessRule($rule)
      [IO.File]::SetAccessControl($file.path, $security)
    }
    Private $file.path $false
  }
  [Console]::Out.Write('ok')
} catch { exit 1 }
`;

async function checkWindows(directories, files = []) {
  const plan = Buffer.from(JSON.stringify({ directories, files })).toString("base64");
  const script = Buffer.from(windowsCheck.replace("__PLAN__", plan), "utf16le").toString("base64");
  const powershell = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    const { stdout } = await execute(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", script],
      { windowsHide: true, timeout: 10000, maxBuffer: 4096 });
    if (stdout.trim() !== "ok") throw unavailable();
  } catch { throw unavailable(); }
}

function directoriesFor(root, relative, create = false, exclusive = false) {
  const segments = relative ? relative.split("/") : [];
  if (segments.length > 2 || segments.length && segments[0] !== "backups" || segments.length === 2 && !BACKUP_ID.test(segments[1])) throw unavailable();
  const runtime = path.resolve(root, ".runtime"), directory = routeStoragePath(root);
  const paths = [path.resolve(root), runtime, directory];
  for (const segment of segments) paths.push(path.join(paths.at(-1), segment));
  return paths.map((file, index) => ({ path: file, private: index >= 2, create: create && index > 0, exclusive: exclusive && index === paths.length - 1 }));
}

async function inspectDirectory(file, privateDirectory) {
  const info = await lstat(file, { bigint: true });
  if (!info.isDirectory() || info.isSymbolicLink()) throw unavailable();
  if (privateDirectory && process.platform !== "win32" && (info.uid !== BigInt(process.getuid()) || (info.mode & 0o777n) !== 0o700n)) throw unavailable();
  return info;
}

export async function routeStorageDirectory(root, relative = "", { create = false, exclusive = false } = {}) {
  try {
    const directories = directoriesFor(root, relative, create, exclusive);
    for (const directory of directories) {
      try {
        await inspectDirectory(directory.path, directory.private);
        if (directory.exclusive) throw unavailable();
      } catch (error) {
        if (error.code !== "ENOENT" || !directory.create) throw error;
        if (process.platform === "win32" && directory.private) break;
        await mkdir(directory.path, { mode: 0o700 });
        await inspectDirectory(directory.path, directory.private);
      }
    }
    if (process.platform === "win32") await checkWindows(directories);
    for (const directory of directories) await inspectDirectory(directory.path, directory.private);
    return directories.at(-1).path;
  } catch { throw unavailable(); }
}

function fileLocation(root, relative) {
  const segments = relative.split("/"), name = segments.at(-1);
  const state = name.split(".");
  const stateFile = segments.length === 1 && SERVICE_ID.test(state[0]) && state[1] === "json"
    && (state.length === 2 || state.length === 4 && SERVICE_ID.test(state[2]) && state[3] === "tmp");
  const backupFile = segments.length === 3 && segments[0] === "backups" && BACKUP_ID.test(segments[1])
    && ["cc-switch.db", "config.toml", "complete.json"].includes(name);
  if (!stateFile && !backupFile) throw unavailable();
  return { file: path.join(routeStoragePath(root), ...segments), directory: segments.slice(0, -1).join("/") };
}

function inspectFile(info) {
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) throw unavailable();
  if (process.platform !== "win32" && (info.uid !== BigInt(process.getuid()) || (info.mode & 0o777n) !== 0o600n)) throw unavailable();
}
const sameFile = (before, after) => before.dev === after.dev && before.ino === after.ino;

export async function openRouteStorageFile(root, relative, { create = false } = {}) {
  let handle;
  try {
    const { file, directory } = fileLocation(root, relative);
    let before;
    if (!create) { before = await lstat(file, { bigint: true }); inspectFile(before); }
    if (create) await routeStorageDirectory(root, directory);
    else for (const entry of directoriesFor(root, directory)) await inspectDirectory(entry.path, entry.private);
    handle = await open(file, (create ? constants.O_CREAT | constants.O_EXCL | constants.O_RDWR : constants.O_RDONLY) | (constants.O_NOFOLLOW ?? 0), 0o600);
    const opened = await handle.stat({ bigint: true });
    inspectFile(opened);
    if (before && !sameFile(before, opened) || create && opened.size !== 0n) throw unavailable();
    const linked = await lstat(file, { bigint: true });
    inspectFile(linked);
    if (!sameFile(opened, linked)) throw unavailable();
    if (process.platform === "win32") await checkWindows(directoriesFor(root, directory), [{ path: file, protect: create }]);
    const verified = await lstat(file, { bigint: true });
    inspectFile(verified);
    if (!sameFile(opened, verified)) throw unavailable();
    return { file, handle };
  } catch {
    await handle?.close().catch(() => {});
    throw unavailable();
  }
}

export async function readRouteStorageFile(root, relative, maxBytes) {
  const { handle } = await openRouteStorageFile(root, relative);
  try {
    if ((await handle.stat({ bigint: true })).size > BigInt(maxBytes)) throw unavailable();
    return await handle.readFile();
  } catch { throw unavailable(); }
  finally { await handle.close(); }
}

export async function writeRouteStorageFile(root, relative, bytes) {
  const { handle } = await openRouteStorageFile(root, relative, { create: true });
  try { await handle.writeFile(bytes); await handle.sync(); }
  catch { throw unavailable(); }
  finally { await handle.close(); }
}
