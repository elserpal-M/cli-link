import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import { backupRoute, readRouteState, writeRouteState } from "../src/channel-route-writes.mjs";
import { BACKUP_ID, openRouteStorageFile, routeStorageDirectory, routeStoragePath, writeRouteStorageFile } from "../src/channel-route-storage.mjs";

const execute = promisify(execFile);
const privateUrl = "https://fixture.invalid/private/path?key=PRIVATE_ROUTE_STORAGE_QUERY";
const secret = "PRIVATE_ROUTE_STORAGE_SYNTHETIC_KEY";
const aclProgram = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$plan = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__PLAN__')))
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
if ($plan.broad) {
  # The fixture already belongs to this user. Reassigning that same owner asks
  # Windows for WRITE_OWNER, which its inherited DACL may not grant.
  $existing = [IO.Directory]::GetAccessControl($plan.paths[0])
  if ($existing.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $owner.Value) { throw 'Fixture owner differs from the current user.' }
  $security = New-Object Security.AccessControl.DirectorySecurity
  $security.SetAccessRuleProtection($true, $false)
  foreach ($identity in @($owner, (New-Object Security.Principal.SecurityIdentifier('S-1-1-0')))) {
    $security.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($identity, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
  }
  [IO.Directory]::SetAccessControl($plan.paths[0], $security)
}
$rows = @()
foreach ($file in $plan.paths) {
  $directory = ([IO.File]::GetAttributes($file) -band [IO.FileAttributes]::Directory) -ne 0
  $security = if ($directory) { [IO.Directory]::GetAccessControl($file) } else { [IO.File]::GetAccessControl($file) }
  $rules = @($security.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  $hash = [Security.Cryptography.SHA256]::Create().ComputeHash($security.GetSecurityDescriptorBinaryForm())
  $rows += [pscustomobject]@{
    digest = [Convert]::ToBase64String($hash)
    ownerMatches = $security.GetOwner([Security.Principal.SecurityIdentifier]).Value -eq $owner.Value
    protected = $security.AreAccessRulesProtected
    rules = $rules.Count
    inherited = @($rules | Where-Object IsInherited).Count
    onlyOwner = $rules.Count -eq 1 -and $rules[0].IdentityReference.Value -eq $owner.Value -and
      $rules[0].AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
      $rules[0].FileSystemRights -eq [Security.AccessControl.FileSystemRights]::FullControl
    inheritance = if ($rules.Count -eq 1) { [int]$rules[0].InheritanceFlags } else { -1 }
  }
}
$reads = @()
if ($plan.probe.Count -gt 0) {
  Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
public static class RouteFixtureRead {
  [StructLayout(LayoutKind.Sequential)]
  public struct SidAttributes { public IntPtr Sid; public uint Attributes; }
  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern bool DuplicateTokenEx(IntPtr token, uint access, IntPtr attributes, int level, int type, out IntPtr duplicate);
  [DllImport("advapi32.dll", SetLastError = true)]
  private static extern bool CreateRestrictedToken(IntPtr token, uint flags, uint disabledCount, IntPtr disabled,
    uint deletedCount, IntPtr deleted, uint restrictedCount, [In] SidAttributes[] restricted, out IntPtr result);
  [DllImport("kernel32.dll")]
  private static extern bool CloseHandle(IntPtr handle);
  public static bool CanRead(string file) {
    IntPtr original = IntPtr.Zero, impersonation = IntPtr.Zero, restricted = IntPtr.Zero, allocated = IntPtr.Zero;
    try {
      var identity = new SecurityIdentifier("S-1-1-0");
      var bytes = new byte[identity.BinaryLength];
      identity.GetBinaryForm(bytes, 0);
      allocated = Marshal.AllocHGlobal(bytes.Length);
      Marshal.Copy(bytes, 0, allocated, bytes.Length);
      if (!OpenProcessToken(Process.GetCurrentProcess().Handle, 10, out original))
        throw new InvalidOperationException("Fixture process token operation failed (" + Marshal.GetLastWin32Error() + ").");
      if (!DuplicateTokenEx(original, 14, IntPtr.Zero, 2, 2, out impersonation))
        throw new InvalidOperationException("Fixture duplicate token operation failed (" + Marshal.GetLastWin32Error() + ").");
      if (!CreateRestrictedToken(impersonation, 1, 0, IntPtr.Zero, 0, IntPtr.Zero, 1,
          new[] { new SidAttributes { Sid = allocated, Attributes = 0 } }, out restricted))
        throw new InvalidOperationException("Fixture restricted token operation failed (" + Marshal.GetLastWin32Error() + ").");
      using (WindowsImpersonationContext context = WindowsIdentity.Impersonate(restricted)) {
        try { using (var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)) { stream.ReadByte(); return true; } }
        catch (UnauthorizedAccessException) { return false; }
      }
    } finally {
      if (restricted != IntPtr.Zero) CloseHandle(restricted);
      if (impersonation != IntPtr.Zero) CloseHandle(impersonation);
      if (original != IntPtr.Zero) CloseHandle(original);
      if (allocated != IntPtr.Zero) Marshal.FreeHGlobal(allocated);
    }
  }
}
'@
  foreach ($file in $plan.probe) { $reads += [RouteFixtureRead]::CanRead($file) }
}
[Console]::Out.Write((ConvertTo-Json -InputObject @{ acl = $rows; reads = $reads } -Depth 6 -Compress))
`;

function withinFixture(directory, file) {
  const relative = path.relative(path.resolve(directory), path.resolve(file));
  assert.ok(relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative), "fixture path escaped its temporary root");
}

async function fixtureAcl(directory, files, { broad = false, probe = [] } = {}) {
  for (const file of [...files, ...probe]) withinFixture(directory, file);
  const plan = Buffer.from(JSON.stringify({ paths: files, broad, probe })).toString("base64");
  const script = Buffer.from(aclProgram.replace("__PLAN__", plan), "utf16le").toString("base64");
  const powershell = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    const { stdout } = await execute(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", script],
      { windowsHide: true, timeout: 15000, maxBuffer: 16384 });
    return JSON.parse(stdout);
  } catch (error) {
    const code = String(error.stderr).match(/Fixture (?:process|duplicate|restricted) token operation failed \(\d+\)/)?.[0];
    throw new Error(code ?? "Synthetic fixture ACL/permission verification failed.");
  }
}

async function fixture(testContext) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cli-link-private-route-fixture-"));
  const root = path.join(directory, "store"), databasePath = path.join(directory, "synthetic.db"), serviceId = randomUUID();
  await mkdir(root, { mode: 0o700 });
  testContext.after(async () => {
    const resolved = await realpath(directory), temporaryRoot = await realpath(os.tmpdir());
    assert.equal(path.dirname(resolved), temporaryRoot, "fixture cleanup escaped the temporary root");
    await rm(resolved, { recursive: true, force: true });
  });
  if (process.platform === "win32") await fixtureAcl(directory, [root], { broad: true });
  const database = new DatabaseSync(databasePath);
  try {
    database.exec("CREATE TABLE synthetic_credentials (value TEXT, url TEXT)");
    database.prepare("INSERT INTO synthetic_credentials VALUES (?, ?)").run(secret, privateUrl);
  } finally { database.close(); }
  const sourceBytes = await readFile(databasePath);
  const activeBytes = Buffer.from(`fixture_key = "${secret}"\nbase_url = "${privateUrl}"\n`);
  const state = { channelId: "fixture-channel", tokenHash: "7".repeat(64), originals: {
    catalog: { baseUrl: privateUrl, websockets: { present: true, value: true } }, endpoints: { 1: privateUrl },
    activeConfig: { providerKey: "fixture", baseUrl: privateUrl, websockets: { present: false, value: null } } }, requests: [] };
  const unchanged = async () => assert.ok(sourceBytes.equals(await readFile(databasePath)), "the synthetic source database changed");
  return { directory, root, databasePath, serviceId, state, activeBytes, unchanged };
}

async function assertPrivate(fixtureData, files) {
  if (process.platform === "win32") {
    const { acl } = await fixtureAcl(fixtureData.directory, files);
    for (const entry of acl) assert.ok(entry.ownerMatches && entry.protected && entry.rules === 1 && entry.inherited === 0 && entry.onlyOwner, "fixture ACL is not owner-only");
  } else {
    for (const file of files) {
      const info = await lstat(file);
      assert.equal(info.uid, process.getuid());
      assert.equal(info.mode & 0o777, info.isDirectory() ? 0o700 : 0o600);
    }
  }
}

const failsPrivately = operation => assert.rejects(operation, error => error.message === "Channel route storage is unavailable."
  || error.code === "ROUTE_STORAGE_UNAVAILABLE");

test("synthetic backups and URL-bearing route state use private files without changing parent permissions", async testContext => {
  const storageFixture = await fixture(testContext);
  const parentBefore = process.platform === "win32" ? (await fixtureAcl(storageFixture.directory, [storageFixture.root])).acl[0].digest : (await lstat(storageFixture.root)).mode;
  const id = await backupRoute(storageFixture.root, { activeBytes: storageFixture.activeBytes }, { databasePath: storageFixture.databasePath });
  assert.match(id, BACKUP_ID);
  await writeRouteState(storageFixture.root, storageFixture.serviceId, storageFixture.state);
  const routes = routeStoragePath(storageFixture.root), backups = path.join(routes, "backups"), directory = path.join(backups, id);
  const stateFile = path.join(routes, storageFixture.serviceId + ".json");
  await assertPrivate(storageFixture, [routes, backups, directory, path.join(directory, "cc-switch.db"), path.join(directory, "config.toml"), path.join(directory, "complete.json"), stateFile]);
  assert.ok(storageFixture.activeBytes.equals(await readFile(path.join(directory, "config.toml"))), "synthetic active config bytes changed");
  const database = new DatabaseSync(path.join(directory, "cc-switch.db"), { readOnly: true });
  try { assert.ok(database.prepare("SELECT value FROM synthetic_credentials").get().value === secret, "synthetic SQLite backup did not round-trip"); }
  finally { database.close(); }
  const read = await readRouteState(storageFixture.root, storageFixture.serviceId, storageFixture.state);
  assert.ok(read.originals?.catalog?.baseUrl === privateUrl, "the private original URL was not retained exactly");
  const marker = path.join(routes, "unrelated.txt");
  await writeFile(marker, "preserve unrelated fixture content", { mode: 0o600 });
  await writeRouteState(storageFixture.root, storageFixture.serviceId, { ...storageFixture.state, tokenHash: "8".repeat(64) });
  assert.equal((await readRouteState(storageFixture.root, storageFixture.serviceId, storageFixture.state)).originals, null);
  assert.equal(await readFile(marker, "utf8"), "preserve unrelated fixture content");
  const parentAfter = process.platform === "win32" ? (await fixtureAcl(storageFixture.directory, [storageFixture.root])).acl[0].digest : (await lstat(storageFixture.root)).mode;
  assert.ok(parentBefore === parentAfter, "the fixture parent permissions changed");
  await storageFixture.unchanged();
});

test("Windows verifies ACLs and restricted-token denial on empty files before writing synthetic secrets", { skip: process.platform !== "win32" }, async testContext => {
  const storageFixture = await fixture(testContext);
  const publicFile = path.join(storageFixture.root, "public.txt");
  await writeFile(publicFile, "public synthetic fixture");
  const id = "20000101T000000Z-abcdef", relative = "backups/" + id;
  const directory = await routeStorageDirectory(storageFixture.root, relative, { create: true, exclusive: true });
  const { file, handle } = await openRouteStorageFile(storageFixture.root, relative + "/config.toml", { create: true });
  try {
    assert.equal((await handle.stat()).size, 0);
    const before = await fixtureAcl(storageFixture.directory, [storageFixture.root, directory, file], { probe: [publicFile, file] });
    assert.equal(before.acl[0].onlyOwner, false, "fixture parent must grant broad access");
    assert.ok(before.acl.slice(1).every(entry => entry.ownerMatches && entry.protected && entry.rules === 1 && entry.inherited === 0 && entry.onlyOwner));
    assert.deepEqual(before.acl.slice(1).map(entry => entry.inheritance), [3, 0]);
    assert.deepEqual(before.reads, [true, false], "restricted token must read the broad fixture but not the empty private file");
    await handle.writeFile(storageFixture.activeBytes); await handle.sync();
  } finally { await handle.close(); }
  const backupId = await backupRoute(storageFixture.root, { activeBytes: storageFixture.activeBytes }, { databasePath: storageFixture.databasePath });
  await writeRouteState(storageFixture.root, storageFixture.serviceId, storageFixture.state);
  const routes = routeStoragePath(storageFixture.root), backup = path.join(routes, "backups", backupId), stateFile = path.join(routes, storageFixture.serviceId + ".json");
  const after = await fixtureAcl(storageFixture.directory, [routes, backup, stateFile], {
    probe: [publicFile, path.join(backup, "cc-switch.db"), path.join(backup, "config.toml"), stateFile] });
  assert.deepEqual(after.reads, [true, false, false, false], "restricted-token reads must be denied for every sensitive fixture");
  assert.ok(storageFixture.activeBytes.equals(await readFile(file)), "owner could not read its private synthetic file");
  await storageFixture.unchanged();
  testContext.diagnostic("Windows fixture: broad parent readable; protected current-owner-only DACLs; restricted-token reads denied before bytes and for SQLite/config/route-state; parent unchanged.");
});

test("an existing broadly readable route directory is rejected without repair, copying or deletion", async testContext => {
  const storageFixture = await fixture(testContext), directory = routeStoragePath(storageFixture.root);
  await mkdir(directory, { recursive: true, mode: 0o755 });
  if (process.platform !== "win32") await chmod(directory, 0o755);
  const marker = path.join(directory, "unrelated.txt");
  await writeFile(marker, "preserve existing fixture content", { mode: 0o600 });
  const before = process.platform === "win32" ? (await fixtureAcl(storageFixture.directory, [directory])).acl[0].digest : (await lstat(directory)).mode;
  await failsPrivately(() => backupRoute(storageFixture.root, { activeBytes: storageFixture.activeBytes }, { databasePath: storageFixture.databasePath }));
  await failsPrivately(() => writeRouteState(storageFixture.root, storageFixture.serviceId, storageFixture.state));
  assert.deepEqual(await readdir(directory), ["unrelated.txt"]);
  assert.equal(await readFile(marker, "utf8"), "preserve existing fixture content");
  const after = process.platform === "win32" ? (await fixtureAcl(storageFixture.directory, [directory])).acl[0].digest : (await lstat(directory)).mode;
  assert.ok(before === after, "an existing insecure fixture directory was repaired or replaced");
  await storageFixture.unchanged();
});

test("malformed or foreign existing state is preserved, not silently replaced", async testContext => {
  const storageFixture = await fixture(testContext);
  await writeRouteState(storageFixture.root, storageFixture.serviceId, storageFixture.state);
  const file = path.join(routeStoragePath(storageFixture.root), storageFixture.serviceId + ".json");
  for (const bytes of ["not JSON: PRIVATE_SYNTHETIC_ERROR", JSON.stringify({ schemaVersion: 1, serviceId: storageFixture.serviceId,
    channelId: "foreign-fixture", originals: null, requests: [] })]) {
    await writeFile(file, bytes);
    await failsPrivately(() => writeRouteState(storageFixture.root, storageFixture.serviceId, storageFixture.state));
    assert.ok((await readFile(file, "utf8")) === bytes, "unrecognized state was overwritten");
  }
  await storageFixture.unchanged();
});

test("route storage rejects directory links and junctions without following or deleting their targets", async testContext => {
  for (const location of [".runtime", ".runtime/channel-routes", ".runtime/channel-routes/backups"]) await testContext.test(location, async child => {
    const storageFixture = await fixture(child), outside = path.join(storageFixture.directory, "outside"), target = path.join(storageFixture.root, ...location.split("/"));
    await mkdir(outside, { mode: 0o700 });
    await writeFile(path.join(outside, "keep.txt"), "preserve linked fixture target", { mode: 0o600 });
    if (location.endsWith("backups")) await routeStorageDirectory(storageFixture.root, "", { create: true });
    else if (location !== ".runtime") await mkdir(path.dirname(target), { mode: 0o700 });
    await symlink(outside, target, process.platform === "win32" ? "junction" : "dir");
    await failsPrivately(() => backupRoute(storageFixture.root, { activeBytes: storageFixture.activeBytes }, { databasePath: storageFixture.databasePath }));
    assert.equal((await lstat(target)).isSymbolicLink(), true);
    assert.deepEqual(await readdir(outside), ["keep.txt"]);
    assert.equal(await readFile(path.join(outside, "keep.txt"), "utf8"), "preserve linked fixture target");
    await storageFixture.unchanged();
  });
});

test("hard-linked route state is neither read nor replaced", async testContext => {
  const storageFixture = await fixture(testContext);
  await writeRouteState(storageFixture.root, storageFixture.serviceId, storageFixture.state);
  const file = path.join(routeStoragePath(storageFixture.root), storageFixture.serviceId + ".json"), alias = path.join(storageFixture.directory, "linked-state.json");
  const before = await readFile(file);
  await link(file, alias);
  assert.deepEqual(await readRouteState(storageFixture.root, storageFixture.serviceId, storageFixture.state), { originals: null, requests: [] });
  await failsPrivately(() => writeRouteState(storageFixture.root, storageFixture.serviceId, storageFixture.state));
  assert.ok(before.equals(await readFile(file)) && before.equals(await readFile(alias)), "hard-linked state was changed");
  assert.equal((await lstat(file)).nlink, 2);
});

test("invalid storage identifiers cannot address files outside route storage", async testContext => {
  const storageFixture = await fixture(testContext);
  await failsPrivately(() => writeRouteState(storageFixture.root, "../outside", storageFixture.state));
  await failsPrivately(() => routeStorageDirectory(storageFixture.root, "backups/../../outside", { create: true }));
  await failsPrivately(() => openRouteStorageFile(storageFixture.root, "../outside.json", { create: true }));
  assert.deepEqual(await readdir(storageFixture.root), []);
  await storageFixture.unchanged();
});

test("backup retention removes only marked private backups and preserves unexpected content and links", async testContext => {
  const storageFixture = await fixture(testContext);
  const owned = [];
  for (let index = 0; index < 11; index++) {
    const id = "20000101T000000Z-" + index.toString(16).padStart(6, "0"), relative = "backups/" + id;
    owned.push(id);
    await routeStorageDirectory(storageFixture.root, relative, { create: true, exclusive: true });
    await writeRouteStorageFile(storageFixture.root, relative + "/cc-switch.db", "synthetic previous backup");
    await writeRouteStorageFile(storageFixture.root, relative + "/complete.json", JSON.stringify({ schemaVersion: 1, kind: "channel-route-backup", backupId: id, files: ["cc-switch.db"] }));
  }
  const unmarked = "19900101T000000Z-000000", unexpected = "19900101T000000Z-000001", linked = "19900101T000000Z-000002";
  for (const id of [unmarked, unexpected, linked]) await routeStorageDirectory(storageFixture.root, "backups/" + id, { create: true, exclusive: true });
  const backups = path.join(routeStoragePath(storageFixture.root), "backups");
  await writeFile(path.join(backups, unmarked, "keep.txt"), "unmarked fixture backup", { mode: 0o600 });
  for (const id of [unexpected, linked]) {
    await writeRouteStorageFile(storageFixture.root, "backups/" + id + "/cc-switch.db", "preserve anomalous fixture backup");
    await writeRouteStorageFile(storageFixture.root, "backups/" + id + "/complete.json", JSON.stringify({ schemaVersion: 1, kind: "channel-route-backup", backupId: id, files: ["cc-switch.db"] }));
  }
  await writeFile(path.join(backups, unexpected, "keep.txt"), "unexpected fixture backup content", { mode: 0o600 });
  const alias = path.join(storageFixture.directory, "outside-backup.db");
  await link(path.join(backups, linked, "cc-switch.db"), alias);
  const before = await readFile(alias);
  const newest = await backupRoute(storageFixture.root, {}, { databasePath: storageFixture.databasePath });
  const names = await readdir(backups);
  assert.ok(!names.includes(owned[0]) && !names.includes(owned[1]));
  assert.equal(names.filter(name => owned.includes(name) || name === newest).length, 10);
  assert.ok([unmarked, unexpected, linked].every(name => names.includes(name)), "an unrecognized fixture backup was deleted");
  assert.ok(before.equals(await readFile(alias)) && before.equals(await readFile(path.join(backups, linked, "cc-switch.db"))), "linked backup content changed");
  assert.equal(await readFile(path.join(backups, unexpected, "keep.txt"), "utf8"), "unexpected fixture backup content");
  await storageFixture.unchanged();
});
