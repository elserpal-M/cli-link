import path from "node:path";
import { parseArgs } from "node:util";
import { fail } from "../src/portable-package.mjs";
import { readExistingConfiguration } from "../src/portable-state.mjs";
import { inspectProjectStorage, preflightProjectRename } from "../src/project-rename-preflight.mjs";

const usage = [
  "node scripts/cli-link-project.mjs inspect --install-root <directory>",
  "node scripts/cli-link-project.mjs migrate --dry-run --install-root <directory> --from <project> --to <project>",
].join("\n");

async function main([command, ...args]) {
  if (!["inspect", "migrate"].includes(command)) throw fail("invalid_project_arguments");
  const required = command === "inspect" ? ["install-root"] : ["install-root", "from", "to"];
  const options = Object.fromEntries(required.map(name => [name, { type: "string" }]));
  if (command === "migrate") options["dry-run"] = { type: "boolean" };
  const { values, tokens } = parseArgs({ args, options, tokens: true });
  if (required.some(name => !values[name]?.trim()) || tokens.length !== Object.keys(values).length
    || command === "migrate" && values["dry-run"] !== true)
    throw fail("invalid_project_arguments");

  const installRoot = path.resolve(values["install-root"]);
  const { project: defaultProject, dataRoot } = await readExistingConfiguration(installRoot);
  if (command === "migrate") return { dryRun: true, defaultProject,
    ...await preflightProjectRename(dataRoot, { fromProject: values.from, toProject: values.to }) };

  const relative = path.relative(installRoot, dataRoot);
  const dataLocation = relative === "data" || relative.startsWith(`data${path.sep}`) ? "internal" : "external";
  return { defaultProject, dataLocation, ...await inspectProjectStorage(dataRoot) };
}

try {
  const result = await main(process.argv.slice(2));
  console.log(JSON.stringify(result, null, 2));
  if (result.blockers.length) process.exitCode = 2;
} catch (error) {
  const invalid = error.code?.startsWith("ERR_PARSE_ARGS_") || error.code === "invalid_project_arguments";
  console.error(invalid ? `invalid_project_arguments\n${usage}` : error.code ?? "project_command_failed");
  process.exitCode = 1;
}
