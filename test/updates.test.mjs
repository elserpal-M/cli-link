import assert from "node:assert/strict";
import test from "node:test";
import { createUpdateService, compareVersions } from "../src/updates.mjs";

const release = (tag = "v1.2.10", extra = {}) => ({ tag_name: tag, draft: false, prerelease: false, body: "Release notes", published_at: "2026-09-22T00:00:00Z", ...extra });
const json = (value) => new Response(JSON.stringify(value), { status: 200 });

test("version ordering compares numbers and prereleases without guessing invalid versions", () => {
  for (const [left, right, expected] of [
    ["v1.2.10", "1.2.9", 1], ["2.0.0", "10.0.0", -1], ["1.2.3+build.2", "v1.2.3", 0],
    ["1.0.0-rc.2", "1.0.0-rc.10", -1], ["1.0.0", "1.0.0-rc.1", 1],
    ["1.0.0-alpha", "1.0.0-alpha.1", -1], ["1.0.0-1", "1.0.0-beta", -1],
    ["1.0.0-beta", "1.0.0-alpha", 1], ["1.0.0-rc.1", "1.0.0-rc.1", 0],
    ["9007199254740993.0.0", "9007199254740992.0.0", 1],
    ["nightly", "1.0.0", null], ["1.02.0", "1.2.0", null], ["1.0.0-01", "1.0.0", null],
    [null, "1.0.0", null], ["1.0.0", "unknown", null],
  ]) assert.equal(compareVersions(left, right), expected, `${left} vs ${right}`);
});

test("an absent or invalid repository never makes a request", async () => {
  for (const repository of [null, "", "https://example.com/owner/repo", "owner/repo/extra", "owner/..", "../repo"]) {
    const service = createUpdateService({ currentVersion: "1.0.0", repository, fetchImpl: () => { throw new Error("must not fetch"); } });
    const result = await service.check();
    assert.equal(result.configured, false);
    assert.equal(result.checkedAt, null);
    assert.equal(result.release, null);
    assert.ok(["not_configured", "invalid_source"].includes(result.status));
    service.close();
  }
});

test("checks use one public GitHub endpoint and build their own release link", async () => {
  let calls = 0;
  const service = createUpdateService({ currentVersion: "1.2.9", repository: "sample/cli-link", fetchImpl: async (url, options) => {
    calls++;
    assert.equal(url, "https://api.github.com/repos/sample/cli-link/releases/latest");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, undefined);
    assert.equal(options.body, undefined);
    return json(release("v1.2.10", { html_url: "javascript:alert(1)", body: '<img src=x onerror="alert(1)">', assets: [{ private: "not part of the panel response" }] }));
  } });
  const result = await service.check();
  assert.equal(calls, 1);
  assert.equal(result.status, "update_available");
  assert.equal(result.release.url, "https://github.com/sample/cli-link/releases/tag/v1.2.10");
  assert.equal(result.release.notes, '<img src=x onerror="alert(1)">');
  assert.doesNotMatch(JSON.stringify(result), /javascript:|not part of the panel response/);
  service.close();
});

test("update checks discover both CLI Link and legacy Windows packages", async () => {
  for (const name of ["cli-link-0.3.110-windows-x64.zip", "agent-bridge-0.3.110-windows-x64.zip"]) {
    const sha256 = "a".repeat(64);
    const assets = [{ name, state: "uploaded", size: 42, digest: "sha256:" + sha256 }];
    const service = createUpdateService({ currentVersion: "0.3.109", repository: "sample/cli-link",
      fetchImpl: async () => json(release("v0.3.110", { assets })) });
    const result = await service.check();
    service.close();
    assert.equal(result.status, "update_available");
    assert.deepEqual(result.release.package, { name, size: 42, sha256,
      url: "https://github.com/sample/cli-link/releases/download/v0.3.110/" + name });
  }
});

test("concurrent checks share one request and repeat clicks respect the cooldown", async () => {
  let now = 1000, calls = 0, finish;
  const service = createUpdateService({ currentVersion: "1.2.9", repository: "sample/cli-link", now: () => now,
    fetchImpl: () => { calls++; return new Promise((resolve) => { finish = resolve; }); } });
  const first = service.check(), second = service.check();
  assert.equal(first, second);
  assert.equal(service.getStatus().status, "checking");
  finish(json(release()));
  await first;
  await service.check();
  assert.equal(calls, 1);
  now += 60001;
  const next = service.check();
  assert.equal(calls, 2);
  finish(json(release()));
  await next;
  service.close();
});

test("same version, development version and newer release produce distinct outcomes", async () => {
  for (const [version, tag, status] of [["1.2.10", "v1.2.10", "up_to_date"], ["1.3.0", "v1.2.10", "ahead"], ["1.2.10-rc.1", "v1.2.10", "update_available"]]) {
    const service = createUpdateService({ currentVersion: version, repository: "sample/cli-link", fetchImpl: async () => json(release(tag)) });
    assert.equal((await service.check()).status, status);
    service.close();
  }
});

test("unavailable, rate-limited and malformed responses never report up-to-date", async () => {
  for (const [response, status] of [
    [() => new Response("private details", { status: 404 }), "release_unavailable"],
    [() => new Response("private details", { status: 429 }), "rate_limited"],
    [() => new Response("private details", { status: 403, headers: { "x-ratelimit-remaining": "0" } }), "rate_limited"],
    [() => new Response("private details", { status: 500 }), "check_failed"],
    [() => new Response("not JSON"), "invalid_release"],
    [() => json(release("nightly")), "invalid_release"],
    [() => json(release("v2.0.0-rc.1")), "invalid_release"],
    [() => json(release("v2.0.0", { draft: true })), "invalid_release"],
    [() => json(release("v2.0.0", { prerelease: true })), "invalid_release"],
    [() => json(null), "invalid_release"],
    [() => { throw new Error("private details"); }, "check_failed"],
  ]) {
    const service = createUpdateService({ currentVersion: "1.0.0", repository: "sample/cli-link", fetchImpl: async () => response() });
    const result = await service.check();
    assert.equal(result.status, status);
    assert.equal(result.release, null);
    assert.doesNotMatch(JSON.stringify(result), /private details/);
    service.close();
  }
});

test("notes are bounded and response-only fields are not exposed", async () => {
  const service = createUpdateService({ repository: "sample/cli-link", fetchImpl: async () => json(release("v1.0.0", { body: "x".repeat(9000), published_at: "invalid", uploader: { token: "private" } })) });
  const result = await service.check();
  assert.equal(result.release.notes.length, 8000);
  assert.equal(result.release.notesTruncated, true);
  assert.equal(result.release.publishedAt, null);
  assert.doesNotMatch(JSON.stringify(result), /uploader|token/);
  service.close();
});

test("closing the service aborts an outstanding check without claiming success", async () => {
  const service = createUpdateService({ repository: "sample/cli-link", fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted private details")), { once: true });
  }) });
  const pending = service.check();
  service.close();
  assert.equal((await pending).status, "check_failed");
});
