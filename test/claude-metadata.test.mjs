import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sessionMetadataFromFile } from "../src/claude-history.mjs";

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "bridge-metadata-"));
  t.after(() => { assert.equal(path.dirname(directory), path.resolve(os.tmpdir())); return rm(directory, { recursive: true, force: true }); });
  return { file: path.join(directory, "session.jsonl"), id: randomUUID() };
}

test("concurrent metadata consumers share a cold read and a changed version refreshes the native title", async t => {
  const { file, id } = await fixture(t);
  const body = [JSON.stringify({ sessionId: id, cwd: "synthetic-project" }),
    ...Array.from({ length: 12 }, () => JSON.stringify({ type: "progress", data: "PRIVATE_BODY".repeat(20000) })),
    JSON.stringify({ type: "custom-title", sessionId: id, customTitle: "Original title" })].join("\n") + "\n";
  await writeFile(file, body);
  const results = await Promise.all(Array.from({ length: 8 }, () => sessionMetadataFromFile(file, id, "first")));
  assert.ok(results.every(value => value === results[0]), "one shared metadata result for the same cold file version");
  assert.equal(results[0].title, "Original title");
  assert.doesNotMatch(JSON.stringify(results), /PRIVATE_BODY/);
  await appendFile(file, JSON.stringify({ type: "custom-title", sessionId: id, customTitle: "Updated title" }));
  assert.equal((await sessionMetadataFromFile(file, id, "second")).title, "Updated title");
  assert.ok((await readFile(file, "utf8")).startsWith(body));
});

test("metadata handles CR, LF, split CRLF and split UTF-8 across stream buffers without truncating titles", async t => {
  const { file, id } = await fixture(t);
  const identityPrefix = '{"sessionId":' + JSON.stringify(id) + ',"cwd":"synthetic","padding":"';
  const identity = identityPrefix + "x".repeat(65535 - Buffer.byteLength(identityPrefix) - 2) + '"}';
  assert.equal(Buffer.byteLength(identity), 65535);
  let body = identity + "\r\n" + "{}\r".repeat(10);
  const titlePrefix = '{"type":"custom-title","sessionId":' + JSON.stringify(id) + ',"padding":"';
  const beforeTitle = '","customTitle":"';
  const padding = (65535 - ((Buffer.byteLength(body + titlePrefix + beforeTitle)) % 65536) + 65536) % 65536;
  body += titlePrefix + "x".repeat(padding) + beforeTitle + '中文🙂标题"}\n';
  body += JSON.stringify({ type: "ai-title", sessionId: id, aiTitle: "Later automatic title" });
  await writeFile(file, body);
  const value = await sessionMetadataFromFile(file, id, "mixed-newlines");
  assert.equal(value.valid, true); assert.equal(value.cwd, "synthetic");
  assert.equal(value.title, "中文🙂标题"); assert.equal(value.titleSource, "custom");
});

test("late identity and title-looking message content do not become native metadata", async t => {
  const { file, id } = await fixture(t);
  await writeFile(file, "{}\n".repeat(10) + JSON.stringify({ sessionId: id, type: "user", message: { type: "custom-title", customTitle: "Not metadata" } }) + "\n");
  const value = await sessionMetadataFromFile(file, id, "late-identity");
  assert.equal(value.valid, false); assert.equal(value.title, null);
});

test("a failed shared read does not retain a rejected promise for the next attempt", async t => {
  const { file, id } = await fixture(t);
  const failures = await Promise.allSettled([sessionMetadataFromFile(file, id, "retry"), sessionMetadataFromFile(file, id, "retry")]);
  assert.ok(failures.every(value => value.status === "rejected" && value.reason.code === "ENOENT"));
  await writeFile(file, JSON.stringify({ sessionId: id }) + "\n");
  assert.equal((await sessionMetadataFromFile(file, id, "retry")).valid, true);
});
