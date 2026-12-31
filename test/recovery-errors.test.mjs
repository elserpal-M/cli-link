import assert from "node:assert/strict";
import test from "node:test";
import { customRetryRule, invalidEncryptedContent } from "../src/recovery-errors.mjs";
import { classifyCodexFailure } from "../src/codex-recovery.mjs";
import { latestTurnEvidence } from "../src/codex-app-client.mjs";
import { desktopRecoveryRuleAllowed, normalizeRecoveryRules } from "../src/recovery-rules.mjs";

const rules = normalizeRecoveryRules(undefined, ["encrypted"]);
const desktop = message => latestTurnEvidence({ turns: [{ id: "failed", status: "failed", error: { message } }] }, rules);

test("encrypted replay variants use the built-in session rule, never a custom or disconnect loop", () => {
  for (const label of ["function output", "function_call_output", "custom tool call output", "tool output", "reasoning", ""]) {
    for (const verb of ["decoded", "parsed"]) {
      const message = `stream disconnected before completion: Encrypted ${label} content could not be decrypted\\nor ${verb}.`;
      assert.equal(invalidEncryptedContent(message), true);
      assert.equal(customRetryRule(message, ["encrypted"]), null);
      const turn = desktop(message);
      assert.equal(turn.failureKind, "invalid_encrypted_content");
      assert.equal(turn.category, "session");
      assert.equal(desktopRecoveryRuleAllowed(turn, rules), true);
      assert.equal(desktopRecoveryRuleAllowed(turn, { ...rules, builtin: ["connection"] }), false);
      const cli = classifyCodexFailure("other", message, rules);
      assert.equal(cli.category, "session"); assert.equal(cli.recovery, "new_session");
      for (const refusal of ["permission denied", "quota exhausted", "policy violation"]) {
        assert.notEqual(desktop(`${message} ${refusal}`).failureKind, "invalid_encrypted_content");
        assert.notEqual(classifyCodexFailure("other", `${message} ${refusal}`, rules).recovery, "new_session");
      }
    }
  }
});

test("unrelated or incomplete decoder messages do not authorize session recovery", () => {
  for (const message of ["Encrypted file content could not be decrypted or decoded", "Function output could not be decoded",
    "Encrypted function output content could not be decrypted", "error decoding response body", "encrypted_content"]) {
    assert.equal(invalidEncryptedContent(message), false);
    assert.notEqual(desktop(message).failureKind, "invalid_encrypted_content");
  }
});
