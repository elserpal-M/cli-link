import "./support/test-temp.mjs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("MCP write mutations support opt-in compact receipts without changing persisted work", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "kelivo-mcp-write-receipts-"));
  const client = new Client({ name: "mcp-write-receipts", version: "1.0.0" });
  const env = { ...process.env, KELIVO_BRIDGE_ROOT: root, KELIVO_BRIDGE_PROJECT: "", KELIVO_BRIDGE_AGENT_ID: "", CLI_LINK_CLIENT: "" };
  delete env.KELIVO_BRIDGE_TERMINAL_ID;
  delete env.KELIVO_BRIDGE_RUN_ID;
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve("src/server.mjs")],
    cwd: root,
    env,
  }));
  const call = async (name, input = {}) => {
    const result = await client.callTool({ name, arguments: { project: "receipts", ...input } });
    assert.notEqual(result.isError, true, result.content?.[0]?.text);
    return result.structuredContent.result;
  };
  const rawCall = (name, input = {}) => client.callTool({ name, arguments: { project: "receipts", ...input } });

  try {
    for (const agentId of ["worker", "controller", "controller-next", "reviewer"])
      await call("cli_link_register_agent", { agentId, agentType: "codex", runtime: "external" });

    const checkpointTask = await call("cli_link_create_task", {
      taskId: "checkpoint-receipt", title: "Checkpoint receipt", goal: "A synthetic checkpoint goal.",
      targetAgentId: "worker", replyToAgentId: "controller", maxAttempts: 4,
    });
    const claimed = await call("cli_link_claim_task", { taskId: checkpointTask.id, agentId: "worker", expectedRevision: checkpointTask.revision });
    const checkpointReceipt = await call("cli_link_save_checkpoint", {
      taskId: checkpointTask.id, agentId: "worker", expectedRevision: claimed.revision, attempt: claimed.attempts,
      summary: "Saved synthetic progress.", verification: "Local fixture only.", nextAction: "Continue synthetic work.", projection: "summary",
    });
    assert.equal(checkpointReceipt.projection, "summary");
    assert.equal(checkpointReceipt.receiptType, "checkpoint");
    assert.equal(checkpointReceipt.task.id, checkpointTask.id);
    assert.equal(checkpointReceipt.task.project, "receipts");
    assert.equal(checkpointReceipt.task.status, "in_progress");
    assert.equal(checkpointReceipt.task.revision, claimed.revision);
    assert.equal(checkpointReceipt.task.attempts, claimed.attempts);
    assert.equal(checkpointReceipt.task.maxAttempts, 4);
    assert.equal(checkpointReceipt.task.assignedAgentId, "worker");
    assert.equal(checkpointReceipt.task.targetAgentId, "worker");
    assert.equal(checkpointReceipt.task.replyToAgentId, "controller");
    assert.equal(checkpointReceipt.task.checkpoint.summary, "Saved synthetic progress.");
    assert.equal(checkpointReceipt.task.goal, undefined);
    const explicitFullCheckpoint = await call("cli_link_save_checkpoint", {
      taskId: checkpointTask.id, agentId: "worker", expectedRevision: claimed.revision, attempt: claimed.attempts,
      summary: "Saved synthetic progress again.", projection: "full",
    });
    assert.equal(explicitFullCheckpoint.projection, undefined);
    assert.equal(explicitFullCheckpoint.goal, "A synthetic checkpoint goal.");
    assert.equal(explicitFullCheckpoint.checkpoint.summary, "Saved synthetic progress again.");
    const checkpointFull = await call("cli_link_get_task", { taskId: checkpointTask.id });
    assert.deepEqual(explicitFullCheckpoint.checkpoint, checkpointFull.checkpoint);
    assert.match(checkpointFull.goal, /synthetic checkpoint goal/);

    const longSummary = "synthetic result ".repeat(1100);
    const longVerification = "synthetic verification ".repeat(500);
    const updateTask = await call("cli_link_create_task", {
      taskId: "update-receipt", title: "Update receipt", goal: "A synthetic update goal.",
      targetAgentId: "worker", replyToAgentId: "controller", maxAttempts: 3,
    });
    const updateClaim = await call("cli_link_claim_task", { taskId: updateTask.id, agentId: "worker", expectedRevision: updateTask.revision });
    const updateReceipt = await call("cli_link_update_task", {
      taskId: updateTask.id, expectedRevision: updateClaim.revision, status: "completed",
      summary: longSummary, verification: longVerification, projection: "summary",
    });
    assert.equal(updateReceipt.projection, "summary");
    assert.equal(updateReceipt.receiptType, "update");
    assert.equal(updateReceipt.task.id, updateTask.id);
    assert.equal(updateReceipt.task.status, "completed");
    assert.equal(updateReceipt.task.revision, updateClaim.revision + 1);
    assert.equal(updateReceipt.task.attempts, updateClaim.attempts);
    assert.equal(updateReceipt.task.maxAttempts, 3);
    assert.equal(updateReceipt.task.assignedAgentId, "worker");
    assert.equal(updateReceipt.task.replyToAgentId, "controller");
    assert.equal(updateReceipt.task.nextAction, null);
    assert.equal(updateReceipt.task.needsInput, false);
    assert.equal(updateReceipt.task.lastPacketId, updateReceipt.packet.id);
    assert.equal(updateReceipt.packet.body, undefined);
    assert.equal(updateReceipt.packet.metadata.summary, undefined);
    assert.equal(updateReceipt.packet.metadata.verification, undefined);
    assert.equal(updateReceipt.packet.id, updateReceipt.task.lastPacketId);
    assert.equal(updateReceipt.activatedReview, null);
    assert.ok(Buffer.byteLength(JSON.stringify(updateReceipt), "utf8") < 5000);

    const updateFull = await call("cli_link_get_task", { taskId: updateTask.id });
    assert.equal(updateFull.summary, longSummary);
    assert.equal(updateFull.verification, longVerification);
    assert.equal(updateFull.lastPacketId, updateReceipt.packet.id);
    const state = JSON.parse(await readFile(path.join(root, "receipts", "workflow-state.json"), "utf8"));
    const storedPacket = state.packets.find(packet => packet.id === updateReceipt.packet.id);
    assert.equal(storedPacket.body, `${longSummary}\n\nVerification: ${longVerification}`);
    assert.equal(storedPacket.metadata.summary, longSummary);
    assert.equal(storedPacket.metadata.verification, longVerification);

    const nestedSummary = "nested external summary ".repeat(65);
    const nestedVerification = "nested external verification ".repeat(120);
    const externalTask = await call("cli_link_create_task", {
      taskId: "nested-external", title: "Nested external receipt", goal: "Keep nested external data compact.", replyToAgentId: "controller",
    });
    const externalReceived = await call("cli_link_receive_external_result", {
      taskId: externalTask.id, expectedRevision: externalTask.revision, requestId: "nested-external-result",
      controllerAgentId: "controller", agentType: "claude", sessionId: "11111111-1111-4111-8111-111111111111",
      evidencePath: path.join(root, "nested-manifest.json"), evidenceSha256: "b".repeat(64),
      summary: nestedSummary, verification: nestedVerification,
    });
    const nestedReceipt = await call("cli_link_update_task", {
      taskId: externalTask.id, expectedRevision: externalReceived.task.revision, status: "completed",
      summary: "Settled nested external result.", projection: "summary",
    });
    assert.equal(nestedReceipt.packet.metadata.externalResult, undefined);
    assert.doesNotMatch(JSON.stringify(nestedReceipt), /nested external summary|nested external verification/);
    const nestedFull = await call("cli_link_get_task", { taskId: externalTask.id });
    assert.equal(nestedFull.externalResult.summary, nestedSummary);
    assert.equal(nestedFull.externalResult.verification, nestedVerification);
    const nestedState = JSON.parse(await readFile(path.join(root, "receipts", "workflow-state.json"), "utf8"));
    const nestedStoredPacket = nestedState.packets.find(packet => packet.id === nestedReceipt.packet.id);
    assert.equal(nestedStoredPacket.metadata.externalResult.summary, nestedSummary);
    assert.equal(nestedStoredPacket.metadata.externalResult.verification, nestedVerification);

    const fullTask = await call("cli_link_create_task", {
      taskId: "full-receipt", title: "Full receipt", goal: "A synthetic full goal.",
      targetAgentId: "worker", replyToAgentId: "controller", maxAttempts: 3,
    });
    const fullClaim = await call("cli_link_claim_task", { taskId: fullTask.id, agentId: "worker", expectedRevision: fullTask.revision });
    const fullResult = await call("cli_link_update_task", {
      taskId: fullTask.id, expectedRevision: fullClaim.revision, status: "completed",
      summary: longSummary, verification: longVerification, projection: "full",
    });
    assert.equal(fullResult.projection, undefined);
    assert.equal(fullResult.task.summary, longSummary);
    assert.equal(fullResult.packet.body, `${longSummary}\n\nVerification: ${longVerification}`);
    assert.ok(Buffer.byteLength(JSON.stringify(updateReceipt), "utf8") < Buffer.byteLength(JSON.stringify(fullResult), "utf8"));

    const routeTask = await call("cli_link_create_task", {
      taskId: "routing-receipt", title: "Routing receipt", goal: "A synthetic routing goal.",
      targetAgentId: "worker", replyToAgentId: "controller",
    });
    const routeClaim = await call("cli_link_claim_task", { taskId: routeTask.id, agentId: "worker", expectedRevision: routeTask.revision });
    const routeReceipt = await call("cli_link_update_task", {
      taskId: routeTask.id, expectedRevision: routeClaim.revision, replyToAgentId: "controller-next", projection: "summary",
    });
    assert.equal(routeReceipt.task.replyToAgentId, "controller-next");
    assert.equal((await call("cli_link_get_task", { taskId: routeTask.id })).routingRevisions, 1);

    const invalidBefore = await readFile(path.join(root, "receipts", "workflow-state.json"));
    const invalid = await rawCall("cli_link_update_task", {
      taskId: routeTask.id, expectedRevision: routeReceipt.task.revision, projection: "invalid",
    });
    assert.equal(invalid.isError, true);
    assert.deepEqual(await readFile(path.join(root, "receipts", "workflow-state.json")), invalidBefore);

    const question = await call("cli_link_update_task", {
      taskId: routeTask.id, expectedRevision: routeReceipt.task.revision, status: "blocked", needsInput: true,
      nextAction: "Which sample should I check?", projection: "summary",
    });
    assert.equal(question.task.needsInput, true);
    const notices = await call("cli_link_read_messages", { toAgentId: "controller-next", taskId: routeTask.id });
    assert.equal(notices.filter(m => m.kind === "question" && m.body.includes(question.task.nextAction)).length, 1);

    const workflow = await call("cli_link_create_workflow", {
      workflowId: "review-receipt", implementationAgentId: "worker", reviewAgentId: "reviewer", replyToAgentId: "controller",
      title: "Implementation receipt", goal: "Complete a synthetic implementation.", reviewGoal: "Review synthetic implementation.",
    });
    const workflowClaim = await call("cli_link_claim_task", {
      taskId: workflow.implementation.id, agentId: "worker", expectedRevision: workflow.implementation.revision,
    });
    const workflowReceipt = await call("cli_link_update_task", {
      taskId: workflow.implementation.id, expectedRevision: workflowClaim.revision, status: "completed",
      summary: "Synthetic implementation result.", projection: "summary",
    });
    assert.equal(workflowReceipt.activatedReview.id, workflow.review.id);
    assert.equal(workflowReceipt.activatedReview.status, "pending");
    assert.equal(workflowReceipt.activatedReview.assignedAgentId, null);
    assert.equal(workflowReceipt.activatedReview.targetAgentId, "reviewer");
    assert.equal(workflowReceipt.activatedReview.replyToAgentId, "controller");
    assert.equal(workflowReceipt.activatedReview.goal, undefined);
  } finally {
    await client.close();
    await rm(root, { recursive: true, force: true });
  }
});
