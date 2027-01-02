import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { applyProjectRename, inspectRenamePath, snapshotProjectRenameTree } from "./project-rename-backup.mjs";
import { inspectProjectStorage, planProjectRename, preflightProjectRename } from "./project-rename-preflight.mjs";

const fixtures = new WeakMap(), busy = new WeakSet();
const fail = (code, details) => { throw Object.assign(new Error(code), { code }, details); };
const requireSynthetic = () => fail("synthetic_root_required");

async function directoryIds({ root, dataRoot, backupRoot }) {
  if (path.dirname(root) !== path.resolve(tmpdir()) || !/^cli-link-rename-synthetic-[a-zA-Z0-9]{6}$/.test(path.basename(root)))
    requireSynthetic();
  const ids = [];
  for (const dir of [root, dataRoot, backupRoot]) {
    const info = await inspectRenamePath(dir);
    if (!info?.isDirectory()) requireSynthetic();
    ids.push([info.dev, info.ino]);
  }
  return ids;
}

// Rehearsals are capabilities issued for fresh, empty fixtures in this process.
// Even a lookalike path under tmpdir or a caller-provided backup root is not an
// execution target. The caller populates dataRoot offline and owns cleanup.
export async function createSyntheticRenameRoot() {
  const parent = path.resolve(tmpdir());
  if (!(await inspectRenamePath(parent))?.isDirectory()) requireSynthetic();
  const root = await mkdtemp(path.join(parent, "cli-link-rename-synthetic-"));
  const fixture = Object.freeze({ root, dataRoot: path.join(root, "data"), backupRoot: path.join(root, "backups") });
  await mkdir(fixture.dataRoot, { mode: 0o700 });
  await mkdir(fixture.backupRoot, { mode: 0o700 });
  fixtures.set(fixture, await directoryIds(fixture));
  return fixture;
}

async function checkFixture(fixture) {
  if (!fixtures.has(fixture) || !isDeepStrictEqual(await directoryIds(fixture), fixtures.get(fixture))) requireSynthetic();
}

async function verifyTarget(dataRoot, projects, plan) {
  // Re-read through the normal validators as well as checking every byte in
  // the transaction. The probe is never created; the old name is now guarded.
  const { fromProject, toProject } = plan;
  const after = await inspectProjectStorage(dataRoot);
  const target = await preflightProjectRename(dataRoot, { fromProject: toProject, toProject: "probe-" + randomUUID() });
  const expected = new Map(projects.map(({ project, ...row }) => [project === fromProject ? toProject : project, row]));
  const actual = new Map(after.projects.map(({ project, ...row }) => [project, row]));
  if (after.blockers.length || target.blockers.length || !isDeepStrictEqual(actual, expected)
    || !isDeepStrictEqual(target.directories.map(row => [row.kind, row.from]), plan.directories.map(row => [row.kind, row.to]))
    || !isDeepStrictEqual(target.receiptCounts, plan.receiptCounts) || !isDeepStrictEqual(target.runtimeCounts, plan.runtimeCounts)
    || !isDeepStrictEqual(target.shared, plan.shared)) fail("project_rename_verification_failed");
}

// No CLI entry point. Never accept a stored plan, replacement body or path
// from the caller. The only hook is for offline fault injection.
export async function executeSyntheticProjectRename(fixture, { fromProject, toProject } = {}, { afterStep } = {}) {
  if (!fixtures.has(fixture)) requireSynthetic();
  if (busy.has(fixture)) fail("project_rename_busy");
  busy.add(fixture);
  try {
    await checkFixture(fixture);
    const { dataRoot, backupRoot } = fixture;
    const inspected = await inspectProjectStorage(dataRoot);
    if (inspected.blockers.length) fail("project_rename_blocked", { blockers: inspected.blockers });
    const plan = await planProjectRename(dataRoot, { fromProject, toProject });
    if (plan.blockers.length) fail("project_rename_blocked", { blockers: plan.blockers });
    const fullSnapshot = await snapshotProjectRenameTree(dataRoot);
    await checkFixture(fixture);
    const { status, migration, backupPath, steps } = await applyProjectRename(dataRoot, plan, {
      backupRoot, fullSnapshot, afterStep,
      verifyCompleted: () => verifyTarget(dataRoot, inspected.projects, plan),
    });
    return { status, migration, backupPath, steps, report: plan.toJSON() };
  } finally { busy.delete(fixture); }
}
