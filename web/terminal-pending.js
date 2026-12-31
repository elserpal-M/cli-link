const allowed = new Set(["agentType", "channelId", "channelMode", "cwd", "title", "model", "effort", "permissionMode", "sandbox", "approvalPolicy", "autoReceive", "recover", "channelDiagnostics", "autoCompactTokens", "fullAccess", "startup", "deferOpen", "requestScope", "requestId", "taskId", "project", "expectedRevision", "expectedSessionVersion", "applyToRunning",
  "enabled", "expectedNativeSessionId", "expectedSessionId", "expectedRunId", "expectedNativeContactVersion", "action", "sessionId", "confirmSessionId", "removeEmptyWindow", "deleteWindow", "windowGroup"]);
const storageFailure = () => Object.assign(new Error("The browser could not save or read the pending window request. Check the window list before trying again."), { pendingStorage: true });

// One tab's outstanding requests survive reloads. The server scope also travels with each
// request, so a different installation at the same URL cannot receive an old creation.
export function terminalPending(scope, storage) {
  if (!/^[a-f0-9]{64}$/.test(scope)) throw storageFailure();
  const prefix = `cli-link-terminal-request:${scope}:`;
  function validate(value) {
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !allowed.has(key))
      || value.requestScope !== scope || !/^[a-z0-9][a-z0-9._-]{0,95}$/i.test(value.requestId ?? "")) throw storageFailure();
    return value;
  }
  return {
    scope,
    read(key) {
      try {
        const raw = storage.getItem(prefix + key);
        if (raw === null) return null;
        if (raw.length > 10000) throw storageFailure();
        return validate(JSON.parse(raw));
      } catch { throw storageFailure(); }
    },
    write(key, value) {
      try {
        if (value) storage.setItem(prefix + key, JSON.stringify(validate(value)));
        else storage.removeItem(prefix + key);
      } catch { throw storageFailure(); }
    },
  };
}
