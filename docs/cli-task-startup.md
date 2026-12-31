# Open a native CLI with a pending task

The terminal create and open APIs accept an optional `taskId`. The task must still be pending, have an attempt available, belong to the same project and working directory, and be unassigned or reserved for this terminal's agent. An open window is never stopped or restarted by this option.

The task reference is stored with this launch only and passed as the native CLI's initial prompt. Before spawning, the runner checks the task again. The CLI must read and claim the task through CLI Link itself. A successful launch does not mean the task has been claimed or executed. Model, effort, permission and session settings still follow the per-window preferences.

Owned Codex launches mark the CLI Link MCP server as required. Native startup waits for this server before the first model turn, so the initial task instructions do not arrive without their pickup and reporting tools. A failed MCP startup remains a startup failure; it must not be reported as a successfully connected worker. This also applies when resuming a saved session.

In the workbench, a pending task for a stopped registered CLI offers **Reopen CLI with this task**. Already running windows keep their existing pickup instructions. The next ordinary reopen does not repeat the previous startup task. Repeated requests use the existing request ID deduplication and revision checks.

This is the supported equivalent of the previous one-off resume scripts. It does not yet convert the coordinator's legacy headless workers into interactive terminals, and does not bypass native workspace trust or permission prompts.
