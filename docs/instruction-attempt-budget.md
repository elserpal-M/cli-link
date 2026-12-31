# Instructions that preserve an attempt budget

For a handoff or clarification that belongs to the current attempt, set
`preserveAttemptBudget: true` on `cli_link_add_task_instruction` (or
`POST /api/instructions`). This leaves the attempt counter and limit unchanged.
The selected policy is part of the idempotent instruction receipt; retry with
the same request ID, body and policy. Existing callers retain their current behavior.

If an unused allowance was added by mistake, the controller can use
`cli_link_update_task` with the current `expectedRevision` and a lower
`maxAttempts`. The limit must remain at least the number of attempts already
spent. This cannot grant attempts, reset counters, change completed history or
be used by a native executor. The task, instruction receipts and execution history
are retained. Use the existing continuation API for explicitly authorized new attempts.
