import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readNativePreferences } from "../src/cli-preferences.mjs";

const tracked = new Map(), open = fs.open;
fs.open = async function (file, ...args) {
  const handle = await open.call(this, file, ...args), row = tracked.get(path.resolve(String(file)));
  if (row) {
    const read = handle.read;
    handle.read = async function (...args) {
      const result = await read.apply(this, args);
      row.reads++; row.bytes += result.bytesRead;
      return result;
    };
  }
  return handle;
};
syncBuiltinESMExports();
test.after(() => { fs.open = open; syncBuiltinESMExports(); });

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "cli-link-preferences-read-budget-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(home)), path.resolve(os.tmpdir()));
    tracked.delete(file);
    return fs.rm(home, { recursive: true, force: true });
  });
  const file = path.join(home, "session.jsonl");
  const record = { agentType: "codex", homeDirectory: home, nativeSessionId: "2caf36e0-287d-4040-bede-9ba428c0cf98" };
  const counts = { reads: 0, bytes: 0 }; tracked.set(file, counts);
  const read = () => readNativePreferences(record, { file });
  const context = { model: "test-model", effort: "max", sandbox_policy: { type: "read-only" }, approval_policy: "on-request" };
  const line = payload => JSON.stringify({ type: "turn_context", timestamp: "2026-11-07T00:00:00Z", payload }) + "\n";
  return { file, record, counts, read, context, line };
}

test("a cold read with recent settings avoids scanning old transcript megabytes", async t => {
  const f = await fixture(t);
  await fs.writeFile(f.file, JSON.stringify({ type: "response_item", payload: { text: "private-" + "x".repeat(3 * 1024 * 1024) } })
    + "\n" + f.line(f.context));
  const result = await f.read();
  assert.deepEqual(Object.fromEntries(Object.entries(result).map(([key, value]) => [key, value.value])),
    { model: "test-model", effort: "max", sandbox: "read-only", approvalPolicy: "on-request" });
  assert.ok(f.counts.bytes < 128 * 1024, "recent metadata must not require a megabyte transcript read");
  assert.doesNotMatch(JSON.stringify(result), /private-/);
});

test("crossing the first small read preserves UTF-8, CRLF and all fields", async t => {
  const f = await fixture(t);
  const line = JSON.stringify({ type: "turn_context", timestamp: "2026-11-07T00:00:00Z",
    payload: { ...f.context, instructions: "private-私密" } }) + "\r\n";
  const splitAt = Buffer.byteLength(line.slice(0, line.indexOf("私"))) + 1;
  const prefix = '{"type":"response_item","payload":{"text":"', suffix = '"}}\r\n';
  const tailBytes = 64 * 1024 - Buffer.byteLength(line) + splitAt;
  const history = line + prefix + "x".repeat(tailBytes - Buffer.byteLength(prefix + suffix)) + suffix;
  assert.equal(Buffer.byteLength(history) - 64 * 1024, splitAt);
  await fs.writeFile(f.file, history);
  const result = await f.read();
  assert.equal(result.model.value, "test-model"); assert.equal(result.effort.value, "max");
  assert.equal(result.sandbox.value, "read-only"); assert.equal(result.approvalPolicy.value, "on-request");
  assert.doesNotMatch(JSON.stringify(result), /private-|私密/);
});

test("a recent partial setting still reads older fields beyond a long record", async t => {
  const f = await fixture(t);
  await fs.writeFile(f.file, f.line(f.context) + JSON.stringify({ type: "response_item", payload: {
    text: "private-" + "x".repeat(3 * 1024 * 1024),
  } }) + "\n" + f.line({ model: "new-model" }));
  const result = await f.read();
  assert.equal(result.model.value, "new-model"); assert.equal(result.effort.value, "max");
  assert.equal(result.sandbox.value, "read-only"); assert.equal(result.approvalPolicy.value, "on-request");
  assert.ok(f.counts.bytes > 3 * 1024 * 1024, "missing recent fields must still search the full old history");
  assert.doesNotMatch(JSON.stringify(result), /private-/);
});

for (const tailKiB of [80, 180, 400, 900]) {
  test(`settings ${tailKiB} KiB behind the end use bounded reads and unchanged history is reused`, async t => {
    const f = await fixture(t);
    const unrelated = size => JSON.stringify({ type: "response_item", payload: { text: "private-" + "x".repeat(size) } }) + "\n";
    await fs.writeFile(f.file, unrelated(3 * 1024 * 1024) + f.line(f.context) + unrelated(tailKiB * 1024));
    const observed = await f.read();
    assert.deepEqual(Object.fromEntries(Object.entries(observed).map(([key, item]) => [key, item.value])),
      { model: "test-model", effort: "max", sandbox: "read-only", approvalPolicy: "on-request" });
    assert.ok(f.counts.bytes <= (2 * tailKiB + 64) * 1024, "reading nearby settings must not scan megabytes of unrelated history");
    const firstBytes = f.counts.bytes;
    assert.deepEqual(await f.read(), observed);
    assert.equal(f.counts.bytes, firstBytes, "an unchanged recording reuses its existing small metadata projection");
    await fs.appendFile(f.file, f.line({ ...f.context, model: "new-model", effort: "high" }));
    const latest = await f.read();
    assert.equal(latest.model.value, "new-model"); assert.equal(latest.effort.value, "high");
    assert.ok(f.counts.bytes - firstBytes <= 64 * 1024, "appended settings are discovered from the recent tail");
    assert.doesNotMatch(JSON.stringify(latest), /private-/);
  });
}

test("each growing read boundary preserves split settings, CRLF and multibyte characters", async t => {
  for (const boundary of [192, 448, 960, 1984]) {
    const f = await fixture(t);
    const line = JSON.stringify({ type: "turn_context", payload: { ...f.context, instructions: "private-私密" } }) + "\r\n";
    const splitAt = Buffer.byteLength(line.slice(0, line.indexOf("私"))) + 1;
    const prefix = '{"type":"response_item","payload":{"text":"', suffix = '"}}\r\n';
    const tailBytes = boundary * 1024 - Buffer.byteLength(line) + splitAt;
    await fs.writeFile(f.file, line + prefix + "x".repeat(tailBytes - Buffer.byteLength(prefix + suffix)) + suffix);
    const result = await f.read();
    assert.equal(result.model.value, "test-model"); assert.equal(result.effort.value, "max");
    assert.equal(result.sandbox.value, "read-only"); assert.equal(result.approvalPolicy.value, "on-request");
    assert.doesNotMatch(JSON.stringify(result), /private-|私密/);
  }
});
