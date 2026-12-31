import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runDoctor } from "../src/doctor.mjs";

test("doctor reports tool versions without model traffic", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-doctor-"));
  try {
    const report = await runDoctor({ root, project: "demo" });
    assert.equal(report.modelTraffic, "none");
    assert.equal(report.project.id, "demo");
    assert.equal(report.project.state.present, false);
    assert.equal(report.project.tasks.length, 0);
    assert.equal(typeof report.checks.node.version, "string");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
