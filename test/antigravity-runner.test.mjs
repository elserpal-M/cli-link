import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { prepareAntigravityProfile } from "../src/antigravity-profile.mjs";
import { connectAntigravitySession, runAntigravityTask } from "../src/antigravity-runner.mjs";

const sessionId = "00000000-1111-2222-3333-444444444444";
const agentId = `agy-cli-${sessionId}`;

test("managed authentication shares original conversation files without copying login or databases", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "cli-link-agy-profile-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nativeDataDir = path.join(root, "native");
  const profileDir = path.join(root, "managed");
  await mkdir(path.join(nativeDataDir, "conversations"), { recursive: true });
  await mkdir(path.join(nativeDataDir, "brain", sessionId), { recursive: true });
  await writeFile(path.join(nativeDataDir, "conversations", `${sessionId}.db`), "fixture");
  await writeFile(path.join(nativeDataDir, "settings.json"), "original-login-settings");
  const input = { profileDir, nativeDataDir, sessionId };
  await prepareAntigravityProfile(input);
  assert.equal(await realpath(path.join(profileDir, "antigravity-cli", "conversations", `${sessionId}.db`)),
    await realpath(path.join(nativeDataDir, "conversations", `${sessionId}.db`)));
  await writeFile(path.join(profileDir, "antigravity-cli", "brain", sessionId, "marker.txt"), "same-artifact");
  assert.equal(await readFile(path.join(nativeDataDir, "brain", sessionId, "marker.txt"), "utf8"), "same-artifact");
  assert.equal(await readFile(path.join(nativeDataDir, "settings.json"), "utf8"), "original-login-settings");
  await assert.rejects(readFile(path.join(profileDir, "antigravity-cli", "settings.json")), { code: "ENOENT" });
  await prepareAntigravityProfile(input);
  await assert.rejects(prepareAntigravityProfile({ ...input, profileDir: root }), { code: "agy_invalid_profile" });
  const modelSettings = { customModelsConfig: { customModels: { fixture: { modelName: "gemini-api://fixture.invalid/models/custom" } } } };
  await prepareAntigravityProfile({ ...input, modelSettings });
  const file = path.join(profileDir, "antigravity-cli", "settings.json");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), modelSettings);
  await writeFile(file, JSON.stringify({ ...modelSettings, colorScheme: "dark" }));
  await prepareAntigravityProfile({ ...input, modelSettings: { customModelsConfig: { customModels: {} } } });
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { customModelsConfig: { customModels: {} }, colorScheme: "dark" });
  assert.equal(await readFile(path.join(nativeDataDir, "settings.json"), "utf8"), "original-login-settings");
});

test("native runner selects API auth and channel before registering the original identity", async context => {
  const timer = context.mock.method(globalThis, "setInterval");
  const calls = [];
  const channel = { id: "selected", name: "Selected", model: "Chosen Model", protocol: "gemini" };
  let spawned;
  const client = { async load(input) { calls.push("auth-load"); assert.equal(input.authMethod, "gemini-api-key");
    assert.equal(input.sessionId, sessionId); return { sessionId, model: "chosen-id", authMethod: input.authMethod }; },
  async close() { calls.push("close"); } };
  const deps = {
    listAgents: async () => [{ agentId, agentType: "antigravity", runtime: "external", displayName: "Original", capabilities: ["research"] }],
    channel: async () => ({ channel, settings: { customModelsConfig: { customModels: {} } }, authMethod: "gemini-api-key", env: { GEMINI_API_KEY: "synthetic-key" } }),
    prepareProfile: async input => { assert.deepEqual(input.modelSettings, { customModelsConfig: { customModels: {} } }); return { geminiDir: path.resolve("managed") }; },
    start: input => { spawned = input; return client; },
    registerAgent: async (root, input) => { calls.push("register"); assert.equal(input.agentId, agentId); assert.equal(input.model, "chosen-id"); },
    setAgentStatus: async () => { calls.push("unavailable"); },
  };
  const connection = await connectAntigravitySession("fixture", { project: "demo", agentId, sessionId,
    cwd: path.resolve("workspace"), executable: path.resolve("agy.exe") }, deps);
  assert.deepEqual(calls, ["auth-load", "register"]);
  assert.equal(spawned.settings, undefined); assert.equal(spawned.env.GEMINI_API_KEY, "synthetic-key");
  await connection.close(); assert.deepEqual(calls.slice(-2), ["close", "unavailable"]);
  assert.equal(timer.mock.calls.at(-1).arguments[1], 60000);
});

test("account ACP resolves both the native home and Gemini profile to the account directory", async () => {
  const home = path.resolve("managed", "google-account");
  const connection = await connectAntigravitySession("fixture", { project: "demo", agentId, sessionId,
    cwd: path.resolve("workspace"), executable: path.resolve("agy.exe") }, {
    listAgents: async () => [], channel: async () => ({ channel: {}, env: {}, authMethod: "oauth-personal" }),
    prepareProfile: async () => ({ geminiDir: path.join(home, ".gemini") }),
    start: ({ geminiDir, env }) => {
      assert.equal(geminiDir, path.join(home, ".gemini"));
      assert.equal(env.HOME, home); assert.equal(env.USERPROFILE, home);
      return { async load() { return { sessionId }; }, async close() {} };
    },
    registerAgent: async () => {}, setAgentStatus: async () => {},
  });
  await connection.close();
});

test("authentication failure closes the native client without registering a misleading channel", async () => {
  let registered = false, closed = false;
  await assert.rejects(connectAntigravitySession("fixture", { project: "demo", agentId, sessionId,
    cwd: path.resolve("workspace"), executable: path.resolve("agy.exe") }, {
    listAgents: async () => [], channel: async () => ({ channel: {}, env: {}, authMethod: "gemini-api-key" }),
    prepareProfile: async () => ({ geminiDir: path.resolve("managed") }),
    start: () => ({ async load() { throw new Error("auth rejected"); }, async close() { closed = true; } }),
    registerAgent: async () => { registered = true; },
  }), /auth rejected/);
  assert.equal(closed, true); assert.equal(registered, false);
});

test("stale or wrong-owner work is rejected before connecting to a native agent", async () => {
  let connections = 0;
  const deps = { getTask: async () => ({ revision: 2, targetAgentId: agentId, replyToAgentId: "controller",
    status: "in_progress", assignedAgentId: agentId, attempts: 1, maxAttempts: 1 }), connect: async () => { connections++; } };
  await assert.rejects(runAntigravityTask("fixture", { project: "demo", taskId: "one", agentId, expectedRevision: 1 }, deps), { code: "agy_task_unavailable" });
  await assert.rejects(runAntigravityTask("fixture", { project: "demo", taskId: "one", agentId, expectedRevision: 2, expectedAttempt: 2 }, deps), { code: "agy_task_unavailable" });
  assert.equal(connections, 0);
});

