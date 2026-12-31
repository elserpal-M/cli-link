# CLI Link technical reference

[简体中文](../README.md) | [English overview](../README.en.md) · [Windows x64 release notes (Chinese)](release-0.3.110.zh-CN.md)

This guide covers the Windows panel, native clients, the optional coordinator and the MCP contract. Run source commands from the repository root. For the portable build, start with the [three-step guide](../README.en.md#quick-start).

| If you need to… | Start here |
| --- | --- |
| Understand where data goes | [Architecture](#architecture-and-data-boundaries) · [Gemini Web](#gemini-web) |
| Set up a checkout or attach a client | [Source setup](#source-setup-and-updates) · [MCP transport](#connecting-an-mcp-client) · [Tools](#mcp-tools) |
| Operate interactive windows | [Dashboard](#local-task-and-review-dashboard) · [Channels](#independent-cli-windows-and-channels) · [Permissions](#new-window-channel-and-access-choices) |
| Diagnose a quiet window | [Reminders](#automatic-task-reminders) · [Turn recovery](#optional-interrupted-turn-recovery) · [Compaction](#native-context-compaction) · [Desktop wake](#wake-the-desktop-controller) |
| Delegate or recover work | [Roles](#role-combinations) · [Coordinator](#background-coordinator) · [Submission](#submitting-work-from-desktop-or-cc) · [Handoff](#failover-and-recovery) |
| Maintain a build | [Validation](#validation) · [Report a problem](../README.en.md#feedback) |

## Architecture and data boundaries

The browser panel is a local view of windows and tasks. Native clients keep their own conversations and execution permissions. Participants use the Model Context Protocol (MCP) to claim work and return results. The optional coordinator schedules eligible Codex CLI and Claude Code (CC) profiles. A running terminal, a delivered notification and a task claim are three different observations.

Project state, task mailboxes, checkpoints and review packets are kept in the configured local data directory (`shared` for the source setup, `data` by default in a portable installation). Model requests go to whichever saved channel you selected for that window. Opening the panel never starts a model.

**Cross-session read** is off by default. For chats in the same app, use its native history or references first. Use CLI Link across apps or when native tools cannot provide the context you need.

In settings, paste a copied chat reference to share just that chat, or enable sharing for whole clients. Turning off client sharing leaves individual grants in place. All MCP windows using that data directory can read shared chats across projects. Archived lookup applies to Codex. Antigravity App history depends on available local exports. A missing export leaves a gap in the record. Visible text can still include private information. Stopping the panel or rolling back to a version without sharing controls pauses reads. Saved grants resume when a compatible writable panel starts again. [跨会话只读](DESKTOP-CLI-LINK.zh-CN.md)

**Outbound redaction** is off by default. In Desktop channel diagnostics, enable it separately for each channel that uses the local proxy. The proxy replaces recognized credentials with stable placeholders for that run and rejects undecodable or invalid requests locally. It cannot filter a direct connection, identify every private value or prevent the model from seeing ordinary prompt and file content. See [channel limits and redaction](../DESKTOP_WORKFLOW.md#channel-limits-and-local-redaction).

Earlier versions used the names Agent Bridge and Kelivo Project Context MCP. Existing storage paths and configuration keys remain compatible. The updater also accepts the previous portable package naming scheme. Attribution remains in [NOTICE.md](../NOTICE.md).

## Gemini Web

Prepare the bundled extension in the panel, then load it as an unpacked extension. For standalone use, grant a dedicated, shareable folder or select an existing file MCP service. Neither project linking nor a separate practice server is required. The built-in tools read or create UTF-8 text files by name in that folder (up to 256 KiB each). They do not list directories, descend into subfolders, overwrite or delete files. External file services enforce their own limits.

File settings are shared across ordinary Gemini tabs. Project access is scoped to one linked tab and one project. Disconnecting a project does not revoke file access. Keep the panel running for collaboration and check the inbox before repeating any operation whose delivery is uncertain.

For trusted projects only, enable automatic tool execution, insertion and sending, then choose one pickup or continuous pickup. Both modes accept only **new research tasks addressed to this tab after activation**. One-shot mode waits up to 30 minutes. Continuous mode waits for the previous return to be confirmed and the page to be idle before taking another item. Stopping pickup does not cancel work already claimed. See [Gemini Web (Chinese)](GEMINI-WEB.zh-CN.md).

## Window operations

- **Open a CLI window.** Pick Codex, Claude Code or Antigravity CLI, its compatible channel or supported login option, a working directory and an optional model. The CLI opens in Windows Terminal; each window keeps its own configuration, hooks and CLI Link identity. Channel and login support differs by client; see [Antigravity](ANTIGRAVITY.zh-CN.md) for its API and Google-account scope.
- **Save startup choices.** Keep native manual selection, or save workspace trust and supported welcome/sandbox confirmations for this window's next launch and task dispatch. Execution permissions stay separate. See [启动选择](STARTUP-CHOICES.zh-CN.md).
- **Find and organize windows.** Search within the selected client, load older sessions when needed, and archive eligible selections in a batch. Open a window's conversation details to preview or manage its native history. External CLI recordings without a registered window are read-only; running or unconfirmed windows are protected. Desktop uses its own native conversation controls. See [CLI 会话历史](CLI-HISTORY.zh-CN.md).
- **Link Desktop context.** A CLI window can keep several Desktop conversations as context sources and switch the current one without restarting its session. See [多个 Desktop 关联同一个 CLI](DESKTOP_ASSOCIATIONS.md).
- **Type in it, or dispatch work to it.** A window is an ordinary interactive CLI. When you'd rather hand it a job, dispatch a task and copy the panel's pickup instruction into that window.
- **Add instructions while work runs.** Corrections and review focus queue against the task and are received explicitly, without spending another attempt.
- **Schedule a send.** The local scheduler can dispatch a fresh CLI task or message an exact existing conversation through HTTP, MCP or a command-line request. It persists independently of Desktop; keep the computer and scheduler running. See [定时发送](SCHEDULED-SENDS.zh-CN.md).
- **Hand work to another session.** A compact handoff carries the goal, workspace, latest checkpoint and instruction ownership to a fresh session.
- **Swap the roles.** Codex and Claude can each implement or review. The executor and reviewer are separate registered participants, each in its own window or conversation.

## Source setup and updates

For Windows x64, download `cli-link-0.3.110-windows-x64.zip` and its matching `.zip.sha256` and `.zip.build.json` from the same pre-release. Verify the checksum against both records, extract the complete package to a writable directory and double-click `Start.cmd`. Node.js is bundled; no global Node or npm installation is needed to open the panel. `Stop.cmd` stops that installation's panel. Git, Windows Terminal, a supported channel source and model CLIs are installed separately as needed; CC Switch is not required just to open the panel. See the [portable guide](PORTABLE.zh-CN.md).

Run `./Start.cmd --create-shortcuts` once from PowerShell in that directory to add **CLI Link** to your desktop and Start menu. Both entries keep using the installation-root launcher after upgrades or rollback. Existing shortcuts to another installation are left in place.

For a source checkout, install Node.js 22.13 or newer and use:

```text
npm ci
npm run doctor
npm run dashboard -- --project default
```

Upgrading a source checkout? If you previously omitted the project, pass your existing project ID to `--project` and the coordinator's `-Project` option. The new default is `default`. Keep your existing data directory. Portable installations continue to use the project in `config.json`.

Keep the existing project and data root when reopening an earlier installation. Open the loopback address shown by your launcher. The port may differ from 4318 if another installation is already running.

1. **New CLI window** — choose client, channel, directory, optional model, then **Create and open window**.
2. **Dispatch work** — give the task a goal and pick that window as its execution CLI. Or skip this and just type in the window.
3. The task card shows **Waiting for CLI pickup** until the executor reads and claims it. Supported windows can receive an automatic reminder. If that is unavailable, copy **Pickup instruction** into the window.
4. Watch the result on the card. Use **Add instruction** to correct course, **Handoff** to move the work elsewhere.
5. Click the current channel in the window list to switch compatible running Codex or Claude windows. The next request uses the new channel. Model changes, Magpie switches and unsupported runners need a normal stop and **Resume session**.

Download builds marked **Pre-release** manually from [GitHub Releases](https://github.com/elserpal-M/cli-link/releases). Use `releaseId` in the matching `.zip.build.json` to distinguish builds with the same version number. A writable panel with an update source configured checks for stable releases on startup and every 24 hours.

Open **More → Updates** to check the version and update status. Finish active tasks before choosing **Install update**. The installer verifies the portable package and restores the previous version if startup fails. Configuration and task data stay in their own directories. Source checkouts provide detection and a release-page link. [版本检测与升级](UPDATES.zh-CN.md)

### Platform and client limits

- **Windows only.** Window management requires Windows Terminal and locally installed native CLIs.
- **Automatic npm discovery covers Windows x64.** Unusual installation locations need an explicit native executable path. Other platforms and ARM layouts have not been verified.
- **Task reminders default on for supported new windows.** Existing windows retain their saved choice. An idle Claude window can be woken by addressed work or mail; Codex uses its supported native queue. If reminders are disabled or unavailable, use the task's pickup instructions. See **Automatic task reminders** below.
- **Codex hooks require native trust.** Updated CLI Link runners trust their exact owned hooks before launch; external or older windows may need `/hooks`. Codex activity has no in-turn mailbox reminder.
- **Antigravity App and CLI are separate clients.** A first interactive CLI prompt can precede MCP loading. App chats have completed pickup and return, but automatically bringing a specific existing chat to the foreground, Google-account setup and real-provider recovery still need separate verification. See [Antigravity (Chinese)](ANTIGRAVITY.zh-CN.md).
- **Experimental Codex interruption.** Enable native control when opening a stopped Codex window. An ordinary running TUI cannot attach to it. An interrupt targets one turn. Independent background commands can continue.

## Local task and review dashboard

The homepage lists windows. Choose a client to scope windows, history, search and task records. Open **Task records** for occasional result review: its gallery groups a delivery with associated reviews and revisions, rather than showing another copy of the window list. Open a record to read the result, code references and verification; process details and receipts remain collapsed. Recent records are the default, with older history and full-catalog search available on demand. Light and dark themes share the same layout and detail-pin behavior. Live refresh pauses when the page is hidden or Live is unchecked, preserving drafts and open details.

While CLI windows or background channel settings are visible, compatible saved channel metadata refreshes with Live enabled and when you return to the page. Window selections and unsaved edits stay in place; a removed channel is marked unavailable. Manual refresh shows progress and its result, including when the list is unchanged.

The process listens only on IPv4 loopback. The window list covers projects in this data directory while each task keeps its own project identity. Use `--port` to select a free port, `--root` to select a different CLI Link data directory, and `--read-only` for a spectator panel. Start the coordinator separately when background CLI execution is needed.

Open **Handoff** to check ownership or prepare another session to continue. It reads a compact context packet and offers a fresh copy for the next agent; clipboard denial exposes selectable text. Reading and copying never start a model, change the task or add attempts. The packet includes the goal, workspace/baseline, recorded terminal/model, latest explicit checkpoint, one latest result, instruction ownership and references. If any required context is shortened, `requiresFullTaskBeforeAction` and `truncatedPaths` require the next agent to read `cli_link_get_task` before acting. A task whose recorded processes have exited is displayed as interrupted; unknown Desktop ownership is not treated as a dead process.

The language selector switches between Simplified Chinese and English and remembers the choice locally. Task briefs and report text retain their original language. Each claim snapshots the assigned agent, CLI/Desktop runtime, and explicitly requested model. A CLI-reported model is labelled separately; CLI defaults and older records without evidence remain unrecorded. Registration changes do not rewrite past execution identities. If a registration changes before claim, the coordinator selects again before starting a worker.

Activity keeps up to 80 fixed operation categories, elapsed time, and reply/tool counters for the latest attempt. Completion and interruption retain that attempt; the next claim starts a fresh timeline. The overview does not contain instruction bodies or terminal output. Raw worker event JSON, hidden reasoning, tool parameters, raw tool output, stderr, environment variables, and mailboxes are excluded from the viewer.

### Instructions and continuation

Choose **Add instruction** on a task or review to supply a correction, review focus, or missing information. Instructions stay queued until the current executor explicitly receives them with `cli_link_receive_task_instructions`, or the next claim receives them. Current-run receipt checks the task, owner, revision and attempt; it does not claim again or spend another attempt. Receipt alone does not prove that the change was completed. Repeated submissions do not duplicate work.

Completion with unread instructions returns the task to the queue; a new instruction can authorize at most the next attempt without resetting the counter. Reopening an implementation makes its previous review historical and waits if that review is running. Cancelled tasks and the 32-instruction limit require a new task.

The local write endpoints accept task-scoped instructions and explicit continuation requests, with current-revision checks, a per-server control token and an exact same-origin JSON request. This is a loopback local application, not a remote authentication service or a public/reverse-proxied endpoint.

#### Change executors after a stop

Expand **Handoff**, read the current blocking reason and saved work, then choose **Queue continuation**. Select an eligible registered Codex or Claude executor; its terminal and current model are shown together. Optional instructions join the existing task instructions. Available attempts are retained. If the budget is exhausted, an unchecked **Add one execution attempt** authorization must be selected before the request can proceed; this grants only one additional attempt and never resets the counter.

A running coordinator can dispatch a `runtime=cli` target to a new native window or claim it for a headless worker. If the coordinator is stopped, the request stays pending. Desktop and native `runtime=external` targets claim work in their own active sessions; queuing does not wake them, except that a window with automatic pickup enabled may be reminded.

The same action is available as `cli_link_continue_task`. Supply the current task and agent registration revisions, target agent, a unique `requestId`, and optional `body` / `allowAdditionalAttempt`. Read `cli_link_get_handoff.continuation` for current eligible choices. The server rechecks execution ownership, dependencies and independent-review requirements in the write transaction. Live or unknown execution, completed/cancelled tasks and reviews awaiting their implementation cannot be taken over through this action. Workspace, checkpoint, previous execution identity, results and received instructions are retained.

On an uncertain network response, retry the same complete request: it confirms the original action without another budget grant, including after a dashboard restart or task claim. The panel keeps that request locked until it can be confirmed. Confirm the original outcome before sending a changed payload under a new request ID. No provider settings are changed.

#### Resume the current attempt

A blocked task can also continue in its original live native window. When the fresh handoff reports both `continuation.allowed` and `continuation.resumeCurrentAttempt`, choose **Continue task** or call `cli_link_continue_task` with that original executor. This resumes the current claim and attempt, even when its attempt budget is used up; it does not grant another attempt. The CLI receives a queued instruction and must incorporate it and confirm receipt with `cli_link_receive_task_instructions` before reporting completion. Another task in that window, a changed run, an unconfirmed process or unread recovery context prevents this path. An enabled automatic inbox can deliver the instruction; a request receipt does not prove the CLI has received or finished it.

Continuing an implementation keeps its dependent review tied to the new result. A blocked review remains blocked and requires its own explicit continuation; spent attempts and automatic review-round limits are retained. Earlier review results keep their original code and execution identity.

### Independent CLI windows and channels

From **Windows**, create a Windows Terminal window for Codex, Claude Code or Antigravity CLI. Choose a compatible saved channel, working directory and optional model. Codex and Claude support CC Switch or Magpie connections; see [Antigravity](ANTIGRAVITY.zh-CN.md) for its API configuration and separate App integration. Each managed terminal has its own CLI home and native conversation. Creating an unassigned window opens the interactive CLI without sending a model prompt.

Managed CLI terminals opened for the same project by an Antigravity App controller share a Windows Terminal window, one tab per terminal. Grouping does not merge task claims or conversations. Registration or dispatch from the App binds the chat for inbox delivery and idle wake. Discovery alone does not enroll every recent chat.

CLI Link stores each window's CLI home and optional add-ons in `.agent-bridge/cli` under the user profile. Set `KELIVO_BRIDGE_CLI_HOME` to choose another storage root for new windows; existing windows keep their recorded directory and session. Native executables are found separately in common npm installations and PATH.

For an unusual location, set `KELIVO_BRIDGE_CODEX_BIN` or `KELIVO_BRIDGE_CLAUDE_BIN` in the **user environment** before starting or resuming the CLI. See the [CLI reference](CLI-REFERENCE.zh-CN.md) for the lookup order and examples.

Claude windows share their projects directory with the Claude directory configured in CC Switch. This gives CC Switch the same conversation files for browsing and deletion, while channel settings, credentials, hooks and CLI Link identity remain separate. The shared directory also includes Claude's per-project automatic memory. Existing private histories are migrated before the CLI starts, after checking conflicts and retaining a projects.bridge-backup copy; active windows join on their next launch.

Exit the corresponding CLI before deleting its conversation in CC Switch. Deleting a shared session leaves CLI Link's task results and handoffs intact and makes the original session unavailable to resume; CLI Link does not restore that deleted session from a migration backup. CC Switch does not delete the separate migration backups. Resume through CLI Link to retain that window's selected channel and task connection; a plain CC Switch resume uses the normal global CLI configuration.

#### Native startup and activity hooks

A new window can apply the saved startup choices, including workspace trust and supported welcome screens. Any remaining native authentication or approval prompt stays in the terminal. A running process does not by itself mean that the agent has claimed a task.

Interactive Claude windows include `--allow-dangerously-skip-permissions`, so bypass permissions is available in the mode selector. This keeps the saved default mode and allows the user to switch when needed; it does not put a window into bypass by itself. A custom launcher can still choose an initial mode. Existing windows receive the option when their native session is next resumed; a running CLI does not reload launch arguments.

CLI Link installs Claude hooks in that window's own home while preserving existing settings. Its card and `cli_link_list_terminals` with `projection=summary` expose the last activity, such as working or waiting for input. During an active turn, tool boundaries and Stop deliver a short reminder to read targeted CLI Link messages and queued task instructions. The agent confirms receipt through CLI Link; the hook never claims work or acknowledges it on the agent's behalf. Only event names, tool names, times and receipt IDs are retained. An activity observation is separate from process liveness and is not proof of provider health.

Codex windows report the same activity through Codex's own native hooks, written to `hooks.json` in that window's isolated `CODEX_HOME`. CLI Link subscribes to `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PermissionRequest`, `Stop`, `PreCompact`, `PostCompact`, `Interrupt` and `SessionEnd`. Child events are rejected even when they share the root session ID. Pending messages and queued instructions remain visible in the card without hook-driven mailbox reminders; a compacted root session receives the current task's restoration directions described below.

Codex reports an interrupted turn instead of a failed one and has no `StopFailure` equivalent, so a Codex card never shows the error phase. Hooks require a Codex build with hook support, where `codex features list` reports `hooks` as stable; older builds simply report no activity.

Before launching a supported Codex CLI, the current CLI Link runner trusts the exact hooks it installs in that window's owned home. Older or externally joined windows may still require `/hooks`; reopen an owned window through CLI Link to load the current runner. Hook trust follows the hook's contents, so the command carries no run ID and remains byte-identical across resumes; the launching CLI process carries its own run in its environment instead. User and project hook layers retain their own trust decisions.

Reload the CLI Link MCP connection after upgrading to discover `cli_link_receive_task_instructions`. Newly launched Claude and Codex windows get their hooks automatically. Without automatic pickup, a queued mailbox message does not start a model turn; the optional reminders are described below.

The 0.3.110 Pre-release fixes a five-second hook timeout seen when many windows were active at once. An activity event still does not confirm receipt of an instruction.

Assign work to the window's registered agent ID. A `task_ready` notification is queued for that native `runtime=external` participant. The executor reads the current task and claims it before execution. **Task reminders** below can tell an opted-in Claude or Codex window that its own work is waiting; creating a notice alone does not send it to a model or claim the task.

Newly launched CLI Link-owned windows bind task claims to their verified native run, including both the runner and CLI processes. This also works with automatic pickup disabled. A task cannot be handed to another executor while either process is alive; after both exit, the usual handoff and attempt-budget rules apply. Existing unbound claims and manually joined external clients still require confirmation of their owner before takeover. Launch or resume a stopped window after upgrading to load this binding.

#### Routing, saved channels and history

A window's channel is clickable directly in the window list: click its name, then choose the new channel. Running Claude and newly launched Codex windows can switch between compatible CC Switch channels without restarting. The next request uses the saved connection; an in-flight request and its bounded compatibility retry retain their original route. Codex windows started by an older runner need one normal reopen after upgrading to enable this feature.

A switch involving Magpie, or changes to model and launch options, require stopping and resuming the window. A stopped window's quick channel choice is saved for **Resume session**, preserving the recorded native conversation. An unconfirmed submission reuses its original request before allowing another choice.

The current CLI card also offers **Delete permanently** without expanding conversation history. Confirm the displayed title and full session ID. A changed session or version clears an unsent confirmation; an unconfirmed request retries the same target. Running or uncertain sessions remain protected by the existing history API. A stopped window whose native session was deleted is hidden from the normal list after refresh, including external deletion through CC Switch. Task results remain available; the small internal registration is not a restored conversation.

The collapsed **CLI channels** settings choose a coordinator fallback independently for each CLI client. An agent-specific channel binding takes precedence, including without `--bootstrap`. For an unbound profile, the fallback applies both to the coordinator's next visible native window and to an explicit `--headless` worker. Clearing it lets a new native window use the current compatible CC Switch channel; only headless execution falls back to the coordinator's environment-based configuration.

These settings do not change existing windows, a running process, or the separate channel choice in the panel's new-window form. A registered model override takes priority over the selected channel's saved model; if neither supplies one, the CLI uses its default. Claims, checkpoints and results retain the channel/model used for that attempt.

CLI Link reads compatible saved connections from CC Switch and Magpie without changing either tool's global selection or Desktop configuration. Credentials are resolved inside the launch process; the panel and workflow store retain only public channel metadata. See [Magpie compatibility](magpie-channels.zh-CN.md).

Changing a channel manager's global provider does not change an already open CLI Link window. Use that window's channel control; it shows whether a running change or a stop/resume is available.

#### Add-ons and external sessions

If the user's Claude configuration has the stop_early_end.py Stop add-on installed, CLI Link copies only that add-on into each Claude terminal home and keeps its counter separate. An explicitly installed CLI Link copy under the CLI installation's addons/claude-stop-hook directory is used when the current user configuration has no usable registration for it; a script file alone never enables the add-on. Missing scripts and malformed optional source settings do not prevent the CLI from starting. Its Python invocation uses UTF-8 on Windows. Other user hooks and each window's permissions are preserved. This add-on detects certain premature end-of-turn responses; it does not retry network failures, repair quota errors or wake an idle CLI.

For an already open Codex or Claude window, expand **Join from an existing window**, add the displayed CLI Link MCP configuration to that window's own CLI home, then reconnect MCP or resume the same native conversation if the client requires a restart. Ask the agent to join the displayed project with its own identity and read the current handoff. An external session participates through CLI Link tools; arbitrary pre-existing console input cannot be attached or injected from the panel.

Window management currently uses Windows Terminal and the locally installed native CLIs. CLI Link-owned windows can be opened concurrently with separate channels. Give parallel implementation work separate worktrees; review the combined changes before integration.

New managed terminals use Windows Terminal's default profile and reload the normal user environment. This preserves the user's terminal appearance when the controller's tool environment disables colors. Windows Terminal preferences remain managed by the user.

### Automatic task reminders

**Notify the AI about new tasks** is enabled by default for supported new windows; existing windows retain their saved choice. Change it when creating a window or editing a stopped one. The window receives reminders about tasks assigned to it and pending feedback for its current work. Manual pickup remains available; channel hot-switching is independent.

Claude windows use Claude Code's documented `asyncRewake` hooks, loaded at the next launch or resume. While the session is idle, a local process checks every 3 seconds without model requests, for at most 24 hours per idle activation. It requests a new turn in the same session only for new mail or work addressed to that window; repeated unread items do not create repeated turns, and error, authorization and exited states stop the wait. Idle wakeup for replies and answers was verified in a real CC controller/executor round trip on 2026-09-25. That run did not test pickup of a newly assigned task on an idle window.

Codex windows use the native queue when the installed Codex provides it. The local monitor checks for addressed work and queues a short reminder into the recorded session; a queued receipt means the command accepted it. Codex builds without the supported queue keep manual pickup.

<details>
<summary>Delivery and compatibility</summary>

- Notices contain task IDs and tool directions, without task text or credentials. The agent still uses the normal claim, message acknowledgement and instruction receipt tools; a wake or queue receipt is a request, not proof of reading.
- Each unresolved event is announced once per run. Broadcasts and other windows' messages never wake a window. Unread coordinator notices for a task that has since moved to another controller no longer wake the previous one.
- Claude runs that enabled the earlier Channels research-preview adapter keep it until relaunched; new launches no longer use it and need no confirmation inside Claude Code.

</details>

### Optional interrupted-turn recovery

New supported CLI windows have **Recovery guard** selected by default; existing choices are preserved. Enable or pause it for an exact window from its row or the guard dialog. Eligible ordinary rate limits, account concurrency errors, disconnects and 524 timeouts use the saved interval, defaulting to 1 second, with no two-attempt cap or additional 30/90-second backoff. Codex sends on the detecting pass after verification; Claude waits its saved interval in the asynchronous failure hook. Zero duration means no time limit.

Explicit quota, authentication, permission and policy refusals, user stops, changed claims and uncertain delivery prevent automatic continuation. See [recovery guards](recovery-guard.md).

<details>
<summary>Compatibility and limits</summary>

- The hooks were exercised with Claude Code 2.1.270 and a local mock API in a non-interactive stream-json session. The full interactive Windows Terminal recovery path remains unverified.
- Each Codex failed turn and each Claude recovery plan can be consumed once. A newer prompt, permission request, tool event, ended session or changed task claim cancels a pending continuation. Passive idle notifications preserve it. Ordinary retries do not reset a task’s attempt budget or extend the configured recovery deadline.
- The panel shows whether the guard is waiting or needs manual attention. A recovery attempt does not itself trigger `/compact`. Codex CLI recovery uses official failed-turn metadata and the existing session's native queue; Codex Desktop can separately opt into [result wakeup](desktop-wake.md).

</details>

### Native context compaction

For a new or stopped Codex, Claude or Antigravity CLI window, **Auto-compaction window (tokens)** accepts 100,000–1,000,000 tokens. New windows default to 200,000 when the threshold is omitted. Clearing the field or passing `autoCompactTokens: null` uses CLI defaults. Existing records and older create-request replays retain their settings. Codex receives `-c model_auto_compact_token_limit=<tokens>`; Claude uses `--autocompact` (2.1.221 or later). Native environment overrides and disabled-compaction settings keep their precedence. This does not enlarge the model's context limit.

Supported managed windows can also apply a new threshold while running. CLI Link waits for the turn to finish, then reloads the same native conversation and confirms the value through its startup receipt. Codex and Antigravity may remain unconfirmed until the next normal input; no extra model request is sent just to obtain confirmation. Tasks, attempts, checkpoints, channel and permissions are retained. See [native compaction (Chinese)](QUICKSTART.zh-CN.md#原生自动压缩).

CLI Link observes Claude and Codex root-session `PreCompact` / `PostCompact` events and shows whether compaction started or completed, including automatic versus manual triggers. It stores only state, trigger and time, never the summary.

`SessionStart(source=compact)` restores the current task ID and attempt with directions to reread its latest handoff and checkpoint. A task that completed, was cancelled or changed owners is not continued from the old claim. Child hooks carrying `agent_id` or a separate child transcript cannot change this activity or receive task context. In Claude windows, compaction cancels pending recovery without resetting the continuous deadline or launching a model turn.

Native compaction follows context usage. Repeated provider failures do not establish that context is full, so CLI Link still does not force `/compact` after a failure count. Codex retains the selected channel's `model_context_window` and `model_auto_compact_token_limit_scope`; an unset window threshold also preserves its `model_auto_compact_token_limit`. Saving a threshold or testing native control flow with synthetic model responses is not proof of a real provider conversation being compacted.

For **Antigravity App**, the collaboration service discovers up to 40 non-archived chats active in the last 14 days across projects. Idle auto-compaction is a separate opt-in setting, off on a fresh install. Use the global threshold or a per-chat override. The App checks the current model before issuing its native compaction command. See [App controls (Chinese)](ANTIGRAVITY.zh-CN.md#app-近期聊天发现自动压缩与上下文用量).

### New-window channel and access choices

New windows created from the panel default to the current compatible CC Switch provider and its model when available. Otherwise select a compatible saved channel explicitly, including Magpie; CLI Link does not pick an arbitrary provider. A channel or model chosen in the current form takes priority. Refreshing the catalog does not replace a manual channel choice; existing windows keep their saved channel. Coordinator-created windows follow the agent binding and coordinator fallback described above. Both channel sources are read-only.

For new Codex windows, **Sandbox** defaults to **Workspace write** (`workspace-write/on-request`). Choose **Read only** (`read-only/never`) to inspect a repository. Check the native window after launch and on reopen. **Full access** (`danger-full-access/never`) allows writes outside the workspace without approval.

The Claude form uses a **Permissions** selector, including an explicit `bypassPermissions` choice. The API and existing records also support `fullAccess`: when no explicit client permission is saved, it selects Claude `bypassPermissions`/`default` or the corresponding Codex settings. Explicit permissions take precedence. Legacy records without `fullAccess` keep their saved native settings; renaming or resuming them does not silently reset permissions. These settings apply to that window's next launch.

The [Codex config reference](https://developers.openai.com/codex/config-reference/) documents the threshold. The [Codex hook reference](https://developers.openai.com/codex/hooks/) exposes `Interrupt`, without a `StopFailure` provider-error payload. An interruption alone never authorizes recovery; the Codex guard reads the official latest failed-turn metadata and checks the current native activity and task claim before sending.

### Wake the Desktop controller

In **Connections & settings**, use **Connect wakeup** for the corresponding Codex Desktop task, then paste the copied setup request into that task. Once connected, **Wake on results** pauses or resumes notification delivery. Completed, review-ready or blocked delegated work with that agent as `replyToAgentId` can continue the idle Desktop task once; its model and provider remain unchanged. The local panel process handles waiting without model polling. See [setup and delivery behavior](desktop-wake.md).

### Optional CLI output window

Open **Execution → Open CLI output** to view a task in its own window, with pause, follow-output, and a next-run instruction box. It is an output viewer, not an interactive system shell or an attachment to an existing native Claude/Codex terminal. The managed worker remains in the background.

Public assistant text capture is **off by default**. Opt in for new coordinator runs with `--terminal-output`, or on Windows with `manage-coordinator.ps1 -Action start -TerminalOutput`. Only public assistant messages and final result summaries are captured, with terminal control characters removed and known-secret patterns masked. The latest 80 entries, at most 24,000 characters, are retained locally. Public text can still quote work content: enable it only for tasks whose output should be visible. Restart a stopped coordinator to change this option; older output cannot be reconstructed.

### Role combinations

| Situation | Task assignment |
| --- | --- |
| Codex Desktop directs, Claude Code executes or reviews | Register Desktop as the controller; assign the CLI task to Claude. |
| Claude directs, Codex executes or reviews | Register the controller independently; assign the CLI task to Codex. The same result and instruction controls apply. |
| CC directs, a visible CC window executes | Open the executor with `scripts/open-claude-task.mjs`; with checks, the controller settles the report with `scripts/settle-native-task.mjs`. Cross-review still uses the review workflow. |
| Codex and Claude split implementation | Create separately scoped tasks/workflows with explicit owners and isolated worktrees; use one output window per CLI task, then review the combined work before integration. |
| A person answers a question or requests a second review | Add a task instruction; the next bounded turn receives the preserved work and instruction history. |
| Only one provider is available | Use a fresh review session when allowed, or require a different provider with `requireCrossReview`. |

Roles are attached to tasks, not fixed to a product. The coordinator serializes its default scheduled passes; `--parallelism` can opt into bounded independent-workflow execution. The panel can display multiple task sessions, but this feature does not introduce parallel writes to a shared worktree, automatic integration, or a new multi-controller scheduler.

## Background coordinator

The coordinator is an opt-in local scheduler for Codex and Claude CLI profiles. Interactive windows do not need it. Preview one scheduling pass without starting a model:

```text
run-coordinator.cmd --project default --once
```

Replace `--once` with `--bootstrap --execute --watch` to schedule authorized work continuously. It chooses an available CLI, prefers the other provider for review, and waits when no eligible channel is available. Native executable paths can be overridden with `CODEX_BIN` and `CLAUDE_BIN`; model selection otherwise follows each CLI's existing configuration.

An executing coordinator opens a real interactive Claude Code or Codex CLI window by default for every selected CLI profile, including implementation, research, coordination and review tasks, with or without a controller. A task targeted at a `runtime=cli` profile transfers to its new window only while the task, agent registration and selected channel revisions still match. Existing `runtime=external` or `runtime=desktop` reservations stay with their owners. The window appears in the CLI list, receives the startup task and claims it itself; the coordinator does not claim on its behalf. `--headless` explicitly selects background workers. Preview uses the same routing rules.

New coordinator-launched Claude windows use permission mode `default` (`plan` for reviews); new Codex windows use `workspace-write` (`read-only` for reviews) and `on-request` approval. `--native-effort`/`--native-permission-mode` override Claude only; `--native-codex-effort`/`--native-sandbox`/`--native-approval-policy` override Codex only. Effort follows the CLI setting unless specified; a Claude bypass choice is never translated to Codex. These choices affect new windows only. The selected channel and model are retained. `--native-auto-compact-tokens` optionally overrides the shared new-window threshold. The PowerShell manager exposes corresponding `-Native*` parameters. Codex startup dispatch still works without its queue addon; automatic later pickup is shown as unavailable in that case.

### Reservations and verification

Known launch failure blocks without spending an attempt and releases the new-window reservation (preserving an explicitly selected CLI profile). An uncertain launch stays reserved.

A task whose window exits before claiming becomes blocked and releases its reservation; an unknown window after two minutes, or an unclaimed starting/running window after fifteen minutes, blocks while retaining the reservation. The wait starts at the later of launch and the task's latest return to pending. Earlier checkpoints, attempts and next action remain.

`--native-max-windows` (1-16, default 2, per project) limits unfinished reserved windows whose process has not exited; blocked/uncertain windows still hold a slot. Further tasks stay pending. Existing `open-claude-task.mjs` windows share that cap and retain their receipt/replay contract.

Native review claims retain cross-client requirements and compare the worktree to the implementation snapshot; completion checks that the review snapshot has not changed and that the exact window run still owns the claim. A result with a reply controller still uses explicit controller settlement.

For a native result without a reply controller, the executing coordinator runs the configured checks before completing the task and releasing its dependent review. Failed checks or a changed report snapshot block the task; surviving check processes are never duplicated and do not prevent unrelated work from being selected. Synthetic regression results are not proof of a real provider round trip or an installed release.

### Parallelism and process management

Use `--parallelism 2` when independent workflows should start together. Parallel scheduling is opt-in and capped at eight tasks; it selects at most one task per workflow, CLI agent and channel.

`--bootstrap` discovers and refreshes stable worker identities for compatible saved CC Switch channels. Their bindings persist and still take precedence on later runs without `--bootstrap`. A missing saved channel keeps its existing binding and is marked unavailable; bootstrap does not move that agent to another channel or reactivate an operator-paused agent. Two Codex channels bound to different saved connections can run concurrently. Each task keeps its own isolated worktree and the same claim, lease, verification, and result rules as a serial pass.

On Windows, use the hidden process manager:

```powershell
.\manage-coordinator.ps1 -Action start -Project default -NativeEffort xhigh -NativePermissionMode default
.\manage-coordinator.ps1 -Action start -Project default -Headless
.\manage-coordinator.ps1 -Action status
.\manage-coordinator.ps1 -Action stop
```

Pass `-Parallelism 2` to the manager when independent workflows should use two bound CLI channels together; the default is `1`.

One coordinator owns a CLI Link data root. The manager watches only the selected project. It stays idle without model calls when no task is pending. Stop terminates its process tree and retains task state and partial work. It is not installed as a Windows service or login task; the machine must remain awake, and the manager must be started again after a reboot.

## Submitting work from Desktop or CC

For Desktop as the active controller, register its conversation with `runtime=desktop`, set `replyToAgentId` to that ID, and set `reviewAgentId` to the same ID when Desktop will review. Set `implementationAgentId=claude-code` to reserve implementation for CC. An explicit assignment waits if that agent is unavailable; omit it for automatic CLI failover. Standalone tasks use `targetAgentId` instead. See [Desktop workflow](../DESKTOP_WORKFLOW.md) for question/answer and review continuation.

A Claude Code window can also be the controller. It creates tasks under its own `runtime=external` ID, with `replyToAgentId` set to itself and `targetAgentId` set to the executor. `node scripts/open-claude-task.mjs <data root> <input.json>` opens a visible CC executor for a task, optionally with `checks` and `timeoutMs`. A task with checks that is reported complete waits in `awaiting_review` until the controller runs `scripts/settle-native-task.mjs`; `timeoutMs` only reports overdue work and never stops the window. See [CC controller](cc-controller.md) and [native task result ownership](native-task-results.md).

### Isolated workflows

For an isolated review, call `cli_link_prepare_task` before asking a reviewer to claim it. Use the returned workspace and revision. Native dispatch prepares the review automatically. The example below uses a placeholder for the source directory; replace it with the absolute path to your repository.

Call `cli_link_create_workflow` with the selected project, a concrete goal, source `cwd`, and `baseRef` (default `HEAD`). The source must be a Git repository. Work starts from the committed baseline in a detached worktree under `shared/.workspaces`; uncommitted source changes are not copied. Supply acceptance checks as structured commands:

```json
{
  "project": "default",
  "title": "A bounded local change",
  "goal": "Implement the requested change and satisfy its acceptance criteria.",
  "cwd": "<repository-root>",
  "checks": [{"command": "node", "args": ["--test"], "timeoutMs": 120000}],
  "maxAttempts": 8,
  "maxReviewRounds": 3,
  "requireCrossReview": false
}
```

Use `cli_link_list_tasks` / `cli_link_get_task` for progress and `cli_link_list_packets` / `cli_link_get_packet` for results. `changes_requested` returns the implementation to its queue with the review findings. Approved review completes the workflow; integration, push, and deployment remain separate actions. Kelivo can read and publish the same packets on demand; it is not launched automatically.

## Failover and recovery

Save a short checkpoint at useful milestones, rather than another transcript. The assigned executor can call `cli_link_save_checkpoint` with the current task revision and attempt. CLI workers are prompted to emit one complete public assistant JSON object, outside code fences or prose:

```json
{"type":"bridge_checkpoint","summary":"Completed work","verification":"Checks and remaining limits","nextAction":"The next useful step"}
```

The field limits are 1600, 1000 and 700 characters respectively; only `summary` is required. Checkpoints are explicit shared work notes and persist even when optional CLI output is disabled. Hidden reasoning, tool output and ordinary final results are not checkpoint sources. An error does not replace the last checkpoint. Each checkpoint retains its original attempt and execution identity after reassignment; its `attemptStartSnapshot` is the attempt's starting state, not a verified snapshot of the files at the milestone.

Read `cli_link_get_handoff` first after a disconnect. Its process observation is advisory: a live runner or worker means follow that execution; missing Desktop process identity means confirm the owner; a completed task means use its existing result.

For confirmed exited processes, `cli_link_recover_tasks` accepts `taskId` to reconcile just that task. Recovery retains attempt budgets. A new executor claims the saved worktree and receives the checkpoint plus all received instructions. The optional current Git snapshot is a separate read-only observation, skipped while an execution is active and never atomic with task state. These fresh sessions reuse explicit context; native session resume and recovery of hidden reasoning are not provided.

- Channel errors and failing acceptance checks cool down the selected agent for 30 seconds, doubling to at most 15 minutes. Another eligible channel can take over the saved worktree immediately.
- A successful connection does not prove model quality. Set `quality=degraded` to stop new assignments to that agent; heartbeat refreshes preserve the setting. Reset to `normal` or `unknown` after deciding to use it again.
- With one eligible provider, a fresh session can perform review and the result is labelled `same_provider`. Set `requireCrossReview=true` to wait for the other provider instead. An older implementation with no recorded execution identity blocks that review for input; rerun the implementation to establish its identity before resuming the review.
- Explicit role assignments are respected by scheduling and direct claims. Desktop may reassign a pending or blocked task with `cli_link_update_task.targetAgentId`, or set it to `null` to restore automatic selection.
- Attempts and review rounds are bounded. Read the current handoff and use `cli_link_continue_task` for an eligible blocked task. It preserves the attempt when the original live execution can continue; an exhausted budget requires explicit authorization for one additional attempt.
- Dead coordinator locks are reclaimed. An implementation is retried only after its recorded coordinator and worker are both gone. Interrupted reviews are blocked for inspection. Unconfirmed process termination never triggers an automatic retry.
- Reviews use restricted tools and compare tracked files, staged changes, untracked files, and HEAD against the implementation snapshot. Any detected change blocks approval. Worktrees isolate normal work; this is not an OS security boundary for arbitrary shell commands or a sandbox against malicious agents.
- Desktop and external interactive reviews also compare the workspace snapshot at claim and completion. A worker can request input (`needsInput=true`) to pause without a channel penalty. Read the latest handoff and pass the answer in `body` to `cli_link_continue_task` for the same task and eligible executor. A message alone does not resume the task.

Workflow tasks, agents, messages, and completion packets commit together to `workflow-state.json`. Legacy workflow folders are imported on the first write; their files are retained. Existing standalone packets stay in `packets/`. The packet API reads both stores, preserving Kelivo compatibility.

## Connecting an MCP client

The server speaks MCP over `STDIO`. Point a client at `src/server.mjs` with your Node executable:

```text
Command: <path to node>
Arguments: <path to this checkout>\src\server.mjs
Transport: STDIO
```

Some clients reject a command path containing spaces, such as a default `Program Files` Node installation. Use the bundled wrapper instead — it resolves the server next to itself and uses the Node on `PATH`, so the checkout can live anywhere:

```text
Command: cmd
Arguments: /c | <path to this checkout>\run-bridge-mcp.cmd
Transport: STDIO
```

Existing MCP sessions need to reconnect to discover newly registered tools.

## Validation

Run `npm ci`, `npm run check`, `npm run licenses`, `npm test`, and `npm run doctor`. Doctor and the license audit only run local checks; neither makes a model request. Tests use disposable repositories and fake workers, with no provider traffic. `node scripts/smoke-live.mjs --live` runs a bounded real implementation and review on a synthetic repository, then saves a small local report. Before publishing, review the [release acceptance guide (Chinese)](RELEASE-ACCEPTANCE.zh-CN.md) and `RELEASE_CHECKLIST.md` in the source repository.

Each CLI attempt retains the existing aggregate diagnostics plus the bounded safe activity timeline. Public output is stored separately only when explicitly enabled. [Codex non-interactive mode](https://developers.openai.com/codex/noninteractive/) supplies JSONL events; its stdin prompt is initial input, so this adapter delivers additional instructions through a fresh bounded turn with saved context. The [CLI reference](https://developers.openai.com/codex/cli/reference/#codex-exec) describes `--ephemeral`, model selection, and separate resume commands. Real provider validation remains distinct from synthetic fixtures.

Real active-turn collaboration has been verified locally in both directions — a Claude Code window and a native Codex CLI window, each accepted by an independent Desktop review. Later real runs covered a CC controller → visible CC executor round trip with idle wakeup on both sides, controller-side checks settlement for a visible executor, and a reply-target transfer while a background coordinator worker was running. None of these establishes general channel reliability. See [verified boundary](../DESKTOP_WORKFLOW.md#verified-boundary) for the evidence and its limits.

## MCP tools

State proposals never change accepted project state until the user explicitly confirms them. CLI Link does not read or write Kelivo Hive files.

<details>
<summary>Core task and messaging tools</summary>

- `cli_link_get_project_state`
- `cli_link_list_packets`
- `cli_link_get_packet`
- `cli_link_publish_packet`
- `cli_link_register_agent` / `cli_link_heartbeat_agent` / `cli_link_set_agent_status` / `cli_link_record_agent_failure` / `cli_link_list_agents` / `cli_link_list_terminals` / `cli_link_recommend_agent`
- `cli_link_create_task` / `cli_link_create_workflow` / `cli_link_prepare_task` / `cli_link_list_tasks` / `cli_link_get_task` / `cli_link_claim_task` / `cli_link_update_task` / `cli_link_recover_tasks`
- `cli_link_save_checkpoint` / `cli_link_get_handoff` / `cli_link_continue_task` / `cli_link_add_task_instruction` / `cli_link_receive_task_instructions`
- `cli_link_send_message` / `cli_link_read_messages` / `cli_link_wait_for_message` / `cli_link_ack_message` / `cli_link_get_next_work`
- `cli_link_propose_state_update`
- `cli_link_accept_state_update`

</details>

<details>
<summary>Multi-agent workflow contracts</summary>

- Register each participant with `cli_link_register_agent`. Use `runtime=desktop` for Desktop conversations and `runtime=external` for interactive CLI windows, with a unique agent ID per conversation. Only `runtime=cli` agents can become background workers. Legacy Codex/Claude registrations default to CLI. `cli_link_heartbeat_agent` refreshes local liveness; `cli_link_set_agent_status` controls availability and quality separately. Channels are separate launch settings.
- `cli_link_list_agents` returns `{project, agents, total, limit, hasMore, nextCursor?}` rather than an array. It lists the latest heartbeats first, breaking ties by ascending agent ID. The default is 50 compact records (limit 1–500), including `runtime` and heartbeat health. Request `compact=false` for details such as revision, capabilities, channel and note. `status` filters **effective** availability (stale or cooling-down agents are unavailable); `nameContains` matches IDs or display names case-insensitively. `lastSeenAfter` is exclusive and takes an ISO timestamp with a time zone. Pass `nextCursor` as `cursor` with the same project, filters and compact setting; restart at the first page if membership or order changes.
- `cli_link_list_terminals` returns `{project, terminals, limit, total, hasMore}`. The default `brief` projection lists 20 recent native windows with agent, session and run IDs, timestamps and process observations. Raise `limit` when `hasMore` is true, or target `terminalIds` within a project. Use `summary` for activity, claims, receipts and group ownership, or `full` for native history and channel/model configuration. Discovery does not focus, launch or inject input into a terminal.
- Use `cli_link_create_workflow` for an implementation task plus a dependent review task.
- A headless coordinator claims tasks with an expected revision, launches a bounded CLI session, then records summary and verification with `cli_link_update_task`. Visible native executors claim their own tasks.
- Completing an implementation after any required checks and settlement activates its dependent review and publishes an `implementation_result` packet.
- Use targeted `cli_link_send_message` / `cli_link_read_messages` / `cli_link_ack_message` for bounded handoffs.
- Set `replyToAgentId` on a task or workflow for automatic result, failure, and question delivery. Task state, result packets, and these messages commit together. `cli_link_wait_for_message` waits briefly without consuming messages. A timeout is not completion; cancellation stops only the wait. Prefer result wakeup to repeated waits.

</details>
