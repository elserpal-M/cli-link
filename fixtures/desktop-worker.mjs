import { writeFile } from "node:fs/promises";

let prompt = "";
for await (const chunk of process.stdin) prompt += chunk.toString("utf8");
const context = JSON.parse(prompt.slice(prompt.indexOf("{")));
const answer = context.messages.find((message) => message.body === "Use result.txt with the content desktop handoff.");
const result = {
  outcome: answer ? "done" : "needs_input",
  summary: answer ? "Created result.txt from the Desktop answer." : "Which output file and content should I use?",
  verification: "Synthetic CLI fixture only; no model or network request.",
  reviewedSnapshot: "",
};
if (answer) await writeFile("result.txt", "desktop handoff\n", "utf8");
process.stdout.write(JSON.stringify({ type: "result", structured_output: result }));
