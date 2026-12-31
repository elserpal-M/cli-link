# CLI window preferences and background visibility

Version 0.3.5 adds separate per-window `model`, `effort`, `permissionMode` (Claude),
`sandbox` and `approvalPolicy` (Codex). Create/configure routes accept these fields.
Omitted fields preserve the prior value; null clears the panel override. No global
configuration or other window is changed. A running window still permits only the
existing channel switch, not a hidden settings restart.

Cards read this window's saved settings and exact native session metadata. Claude's
model-specific effort and permission-mode records are available; Codex `turn_context`
and `thread_settings_applied` records supply model, effort, sandbox and approval in
file order. A settings snapshot with another thread's ID is ignored. If a
settings refresh would grant write access during an identified read-only turn,
the card, heartbeat and resume keep the turn's read-only sandbox and original
approval policy. Model and effort still update. A later settings change after
completion or interruption applies normally. Ordinary read-only launches also
pass the sandbox and any selected approval policy as process-local configuration
so the CLI can reapply them when it reloads its settings. On Windows, a
read-only window without a selected Windows sandbox uses the unelevated
backend for that process. This prevents first-run sandbox setup from switching
the session to workspace write. Manual startup still prompts for workspace
trust when required and does not save the backend choice. Cached
projections are scoped to the file, CLI type and session ID. Full access
(`permission_profile.type = disabled`) and built-in read-only/workspace profiles
are projected to their CLI sandbox modes, including changes made between turns.
Other profiles retain their native kind; resume does not inject
a legacy `--sandbox` argument for them or restore an older full-access choice.
Only `read-only`, `workspace-write` and `danger-full-access` are emitted as
`--sandbox` values. Unknown fields remain unknown. Codex reads the exact session
backward in chunks of at most 2 MiB, joining split JSONL records before decoding.
It keeps the newest valid value for each field and stops once all four Codex
settings are found or the file begins. A long turn cannot hide an earlier setting
and replace it with a home-directory default. Newer partial settings still win
field by field. The bounded cache stores only metadata projections and is refreshed
when the file size or modification time changes. Claude retains its 2 MiB tail read.
The assistant-reported model is displayed separately and does not replace a requested
model suffix such as `[1M]`. Provider identity is not attested by this display.

A panel change remembers the native value it superseded. That old native value cannot
undo the panel change; a later different native choice wins and is retained on resume.
For Codex, a dated turn or applied-settings record newer than the latest channel
preparation or panel configuration also confirms an unchanged native value. This lets
an inherited `max` setting appear after startup instead of remaining unknown. Older,
undated or invalid timestamps cannot acknowledge a later panel edit.
The native runner captures choices before channel preparation and on heartbeats.
Unchanged old transcripts are not treated as new user changes. Native permission values
and supported effort values are passed without silent conversion. Claude 2.1.281 lists
low, medium, high, xhigh and max; ultra is not advertised and is rejected for new saves
rather than silently mapped. An observed unsupported value remains visible.
Codex `max` is also offered and passed through unchanged, as confirmed by native
`gpt-6-astra` session settings; this does not attest to provider-side computation.

Coordinator workers now also appear in the same CLI list, grouped by project and agent,
with links from workbench entries. Native windows take precedence to prevent duplicates.
The list uses recorded settings, or identity-checked live process launch arguments for
older workers. Full process command lines, credentials and prompt bodies are not exposed.
Later in-session changes cannot be inferred from launch arguments. Completed legacy runs
without setting receipts remain unknown. New headless runs retain a settings receipt.
That receipt takes precedence over partial process arguments, so missing parsed fields
cannot erase known settings while the worker is running. Codex sandbox and approval
policy are returned separately, including after the run has completed. Identity-checked
process arguments fill only fields absent from the receipt.

Window launch reservations and native-session changes share a lifecycle lock across
projects. Deleting or archiving shared Claude history cannot race another registered
window's resume. A completed deletion makes a waiting reopen request ask for a new
conversation explicitly; it does not silently recreate the deleted session.

An existing headless process has no attachable native terminal and often no persisted
conversation. Its card therefore provides inspection and related work, not a fake
Open button. The current candidate opens future coordinator tasks in native windows by default;
`--headless` explicitly retains background workers. This does not convert an existing
headless process into an attachable terminal. See [dispatch settings](cc-controller.md).

Pending task detail distinguishes recent native working activity from a missing CLI Link
claim receipt. Activity does not prove the AI has started this specific task; operators
should avoid duplicating a prompt or restarting a working window while its receipt syncs.
