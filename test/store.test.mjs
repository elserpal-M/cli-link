import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs, { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { temporaryDirectory } from "./support/temporary-directory.mjs";

import {
  acceptStateUpdate,
  atomicWrite,
  getPacket,
  getProjectState,
  listPackets,
  proposeStateUpdate,
  publishPacket,
} from "../src/store.mjs";

async function withRenameFixture(renameStub, operation) {
  const temporaryRoot = path.resolve(os.tmpdir());
  const root = await mkdtemp(path.join(temporaryRoot, "bridge-atomic-write-"));
  const file = path.join(root, "state.json");
  const originalRename = fs.rename;
  const calls = [];
  try {
    await writeFile(file, "old");
    await writeFile(path.join(root, "unrelated.txt"), "keep");
    fs.rename = async (source, destination) => {
      if (destination !== file) return originalRename(source, destination);
      calls.push(source);
      return renameStub({ source, destination, calls, originalRename });
    };
    syncBuiltinESMExports();
    await operation({ root, file, calls });
  } finally {
    fs.rename = originalRename;
    syncBuiltinESMExports();
    assert.equal(path.dirname(path.resolve(root)), temporaryRoot);
    await rm(root, { recursive: true, force: true });
  }
}

test("atomic replacement retries temporary Windows EPERM using the same prepared file", { skip: process.platform !== "win32" }, async () => {
  await withRenameFixture(async ({ source, destination, calls, originalRename }) => {
    assert.equal(await readFile(destination, "utf8"), "old");
    assert.equal(await readFile(source, "utf8"), "new");
    if (calls.length < 3) throw Object.assign(new Error("Synthetic reader holds the destination"), { code: "EPERM" });
    return originalRename(source, destination);
  }, async ({ root, file, calls }) => {
    await atomicWrite(file, "new");
    assert.equal(calls.length, 3);
    assert.equal(new Set(calls).size, 1);
    assert.equal(await readFile(file, "utf8"), "new");
    assert.equal(await readFile(path.join(root, "unrelated.txt"), "utf8"), "keep");
    assert.deepEqual((await readdir(root)).sort(), ["state.json", "unrelated.txt"]);
  });
});

test("Windows replacement survives repeated reader collisions without rewriting the temporary file", { skip: process.platform !== "win32" }, async () => {
  await withRenameFixture(async ({ source, destination, calls, originalRename }) => {
    assert.equal(await readFile(destination, "utf8"), "old");
    assert.equal(await readFile(source, "utf8"), "new");
    if (calls.length <= 9) throw Object.assign(new Error("Synthetic sustained reader contention"), { code: "EPERM" });
    return originalRename(source, destination);
  }, async ({ root, file, calls }) => {
    await atomicWrite(file, "new");
    assert.equal(calls.length, 10);
    assert.equal(new Set(calls).size, 1);
    assert.equal(await readFile(file, "utf8"), "new");
    assert.equal(await readFile(path.join(root, "unrelated.txt"), "utf8"), "keep");
    assert.deepEqual((await readdir(root)).sort(), ["state.json", "unrelated.txt"]);
  });
});

test("persistent Windows EPERM stops after ten retries and preserves the old value", { skip: process.platform !== "win32", timeout: 10000 }, async () => {
  const failure = Object.assign(new Error("Synthetic persistent reader"), { code: "EPERM" });
  await withRenameFixture(async ({ source, destination }) => {
    assert.equal(await readFile(destination, "utf8"), "old");
    assert.equal(await readFile(source, "utf8"), "new");
    throw failure;
  }, async ({ root, file, calls }) => {
    await assert.rejects(atomicWrite(file, "new"), (error) => error === failure);
    assert.equal(calls.length, 11);
    assert.equal(new Set(calls).size, 1);
    assert.equal(await readFile(file, "utf8"), "old");
    assert.equal(await readFile(path.join(root, "unrelated.txt"), "utf8"), "keep");
    assert.deepEqual((await readdir(root)).sort(), ["state.json", "unrelated.txt"]);
  });
});

test("cancelling a Windows rename retry preserves the old value and discards its prepared file", { skip: process.platform !== "win32" }, async () => {
  const controller = new AbortController();
  await withRenameFixture(async ({ calls }) => {
    if (calls.length === 2) controller.abort();
    throw Object.assign(new Error("Synthetic reader contention"), { code: "EPERM" });
  }, async ({ root, file, calls }) => {
    await assert.rejects(atomicWrite(file, "new", { signal: controller.signal }), { name: "AbortError" });
    assert.equal(calls.length, 2);
    assert.equal(await readFile(file, "utf8"), "old");
    assert.deepEqual((await readdir(root)).sort(), ["state.json", "unrelated.txt"]);
  });
});

test("atomic replacement propagates other rename errors without retrying", async () => {
  for (const code of ["EACCES", "EBUSY", "ENOENT"]) {
    const failure = Object.assign(new Error("Synthetic non-retryable rename"), { code });
    await withRenameFixture(async () => { throw failure; }, async ({ root, file, calls }) => {
      await assert.rejects(atomicWrite(file, "new"), (error) => error === failure);
      assert.equal(calls.length, 1, code);
      assert.equal(await readFile(file, "utf8"), "old");
      assert.deepEqual((await readdir(root)).sort(), ["state.json", "unrelated.txt"]);
    });
  }
});

test("publishes and reads packets without path traversal", async () => {
  const root = await temporaryDirectory("kelivo-bridge-");
  await assert.rejects(() => getProjectState(root, "../escape"), /unsupported characters/);
  await assert.rejects(() => getProjectState(root, "游戏试开发"), /unsupported characters.*ASCII project ID/);

  const packet = await publishPacket(root, {
    project: "demo",
    kind: "review_request",
    title: "Review the change",
    body: "Evidence and risks",
    sender: "codex",
  });
  assert.equal((await getPacket(root, "demo", packet.id)).body, "Evidence and risks");
  const listed = await listPackets(root, "demo", { limit: 10 });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].bodyPreview, "Evidence and risks");
  assert.equal("body" in listed[0], false);
});

test("state changes require confirmation and reject stale proposals", async () => {
  const root = await temporaryDirectory("kelivo-bridge-");
  const proposal = await proposeStateUpdate(root, {
    project: "demo",
    title: "Set baseline",
    proposedState: "# Project State\n\nAccepted baseline.\n",
    reason: "User accepted the baseline",
    sender: "codex",
  });

  await assert.rejects(
    () => acceptStateUpdate(root, { project: "demo", packetId: proposal.id, confirmation: "no" }),
    /USER_CONFIRMED/,
  );
  await acceptStateUpdate(root, {
    project: "demo",
    packetId: proposal.id,
    confirmation: "USER_CONFIRMED",
  });
  assert.match((await getProjectState(root, "demo")).content, /Accepted baseline/);
  assert.match(await readFile(path.join(root, "demo", "project-state.md"), "utf8"), /Accepted baseline/);

  const stale = await proposeStateUpdate(root, {
    project: "demo",
    title: "Stale proposal",
    proposedState: "stale",
    reason: "test",
    sender: "kelivo",
  });
  const newer = await proposeStateUpdate(root, {
    project: "demo",
    title: "Newer proposal",
    proposedState: "newer",
    reason: "test",
    sender: "kelivo",
  });
  await acceptStateUpdate(root, {
    project: "demo",
    packetId: newer.id,
    confirmation: "USER_CONFIRMED",
  });
  await assert.rejects(
    () => acceptStateUpdate(root, { project: "demo", packetId: stale.id, confirmation: "USER_CONFIRMED" }),
    /changed after this proposal/,
  );
});
