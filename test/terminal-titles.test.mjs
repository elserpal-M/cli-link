import assert from "node:assert/strict";
import test from "node:test";
import { defaultTerminalTitle, terminalDisplayTitle } from "../src/terminal-titles.mjs";

test("an existing window keeps the same name while its separately displayed channel changes", () => {
  const record = { agentType: "codex", title: "示例项目 搜读接线 · 渠道甲", titleSource: "custom",
    cwd: "D:\\fixture\\workspace\\phone-tools-01", recordedChannel: { name: "渠道甲" } };
  for (const name of ["chat", "渠道乙", "channel-b", "渠道甲"]) {
    assert.equal(terminalDisplayTitle({ ...record, channelSwitch: { channel: { name } } }), "示例项目 搜读接线");
  }
  assert.equal(record.title, "示例项目 搜读接线 · 渠道甲", "a read does not rewrite the saved record");
});

test("legacy names still resolve after several launches and retain channel words inside the task name", () => {
  const record = { agentType: "codex", title: "渠道甲接入排查 · 渠道甲", titleSource: "custom", recordedChannel: { name: "channel-b" },
    history: [{ event: "channel_prepared", channel: { name: "渠道甲" } }] };
  assert.equal(terminalDisplayTitle(record), "渠道甲接入排查");
  assert.equal(terminalDisplayTitle({ ...record, title: "渠道甲接入排查 · 第二阶段" }), "渠道甲接入排查 · 第二阶段");
  assert.equal(terminalDisplayTitle({ ...record, title: "排查 · 陌生渠道" }), "排查 · 陌生渠道");
});

test("default names describe the directory and are independent from channel selection", () => {
  const record = { agentType: "codex", cwd: "D:\\fixture\\sample-project\\", titleSource: "default" };
  assert.equal(defaultTerminalTitle(record), "Codex CLI · sample-project");
  assert.equal(terminalDisplayTitle({ ...record, title: "Codex CLI · channel-b", recordedChannel: { name: "channel-b" } }), "Codex CLI · sample-project");
  assert.equal(defaultTerminalTitle({ agentType: "claude", cwd: "/tmp/project" }), "Claude Code · project");
});

test("Claude native renames use the same resolution while explicit window names retain precedence over AI titles", () => {
  const record = { agentType: "claude", title: "Stable window", titleSource: "custom", recordedChannel: { name: "channel-b" } };
  assert.equal(terminalDisplayTitle(record, { title: "Generated title", titleSource: "ai" }), "Stable window");
  assert.equal(terminalDisplayTitle(record, { title: "Renamed · channel-b", titleSource: "custom" }), "Renamed");
  assert.equal(terminalDisplayTitle({ ...record, titleSource: "default" }, { title: "Generated title", titleSource: "ai" }), "Generated title");
});
