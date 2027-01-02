<div align="center">

# CLI Link

**A local Windows coordination dashboard for native AI coding assistants**

Coordinate Codex Desktop, Codex CLI, Claude Code, Antigravity, and Gemini Web while keeping their native windows, providers, and subscriptions—supporting parallel worktrees, session guard, automatic wakeup, snapshot-pinned reviews, and opt-in cross-session context sharing.

[简体中文](README.md) | **English**

`Windows x64` · [`0.3.111 release notes`](docs/release-0.3.111.zh-CN.md) · [`MIT`](LICENSE) · `Portable ZIP (Node.js bundled)`

[Download ZIP](https://github.com/elserpal-M/cli-link/releases) · [Capabilities](#capabilities) · [Supported clients](#supported-clients) · [Quick start](#quick-start) · [Docs](#docs) · [Feedback](#feedback)

</div>

![CLI Link dashboard showing native windows, channels, and task status by project (sample data)](docs/images/windows.png)

## Capabilities

- **Cross-client async orchestration:** Delegate tasks from Codex Desktop, Antigravity App (agy App), or Claude Code to managed terminals running in isolated Git worktrees based on a chosen commit. Append follow-up instructions mid-task, review against the exact delivered snapshot, automatically wake the idle controller chat on completion, or join existing native windows opened outside the dashboard.
- **Session guard and automatic channel fallback:** Three-tier [Session Guard](docs/recovery-guard.md) (global defaults, per-window overrides, and per-channel error rules) across Codex Desktop, Codex CLI, and Claude Code, with configurable retry intervals, failure time limits, and built-in/custom error matching while respecting manual interrupts, auth, and policy refusals. Supports Desktop Goal recovery and reconnect-and-continue, CLI [automatic channel fallback](docs/shared-fallback.zh-CN.md) (stepping through ordered backup providers after final errors or quota exhaustion), invalid-ciphertext/resource-mismatch compatibility handling, and automatic fresh-session handoff for managed Codex CLI.
- **Native windows with live channel switching:** Works with your existing CLIs and desktop apps rather than replacing them. Reads CC Switch (CCS) and local gateway channel and proxy settings so each window can configure its own channel, model, reasoning effort, and sandbox permissions, with live channel hot-switching and CCS routing support. Managed CLIs opened by an agy App controller for the same project automatically group into tabs inside one Windows Terminal window, alongside project-scoped [session history](docs/CLI-HISTORY.zh-CN.md), `Ctrl K` global search, batch organization, and unified window cleanup.
- **Five-client read-only chat sharing:** Off by default and explicitly authorized. Lets MCP-connected windows search and read conversations across Codex Desktop, Codex CLI, Claude Code, agy App, and agy CLI, with one-click chat reference copy for cross-tool handoffs.
- **Gemini Web local extension (experimental):** Bundles an extension built on MCP SuperAssistant G for direct local folder text I/O without an external file server or API key. Linking a tab to a project enables single or continuous research task pickup and delivery back for review.
- **[Local outbound redaction](docs/CHANNEL-DIAGNOSTICS.zh-CN.md):** Opt in per third-party channel for Codex Desktop, Codex CLI, Claude Code, Antigravity CLI, and Antigravity App. Managed CLIs apply the setting automatically. Connect desktop apps and manually started CLIs through the local proxy. Official Google sign-in is unaffected. Codex also supports SSE stream repair.
- **Auto-compaction and image optimization:** Configure idle compaction for Codex CLI and recent agy App chats (last 14 days) with `200k / 320k / 500k` presets and automatic wakeup after `/compact`. Includes [scheduled sends](docs/SCHEDULED-SENDS.zh-CN.md), [WebP image conversion](docs/IMAGE-PATH-WORKFLOW.zh-CN.md), and a large-image compression hook for managed Claude Code windows.
- **Portable and local-first:** Ships as a single Windows x64 ZIP with Node.js bundled, light and dark themes, and [update checks with rollback support](docs/UPDATES.zh-CN.md). Tasks, messages, checkpoints, and review history stay in your local data directory.

## Workflow

```mermaid
flowchart LR
    C["Controller chat<br/>Codex Desktop / agy App / Claude Code"] -->|"Assign tasks · Append instructions"| M["CLI Link Local Service<br/>Tasks · Snapshots · Channels · Session Guard"]
    M -->|"Isolated Git Worktree"| W1["Codex CLI"]
    M -->|"Isolated Git Worktree"| W2["Claude Code"]
    M -->|"Managed terminal"| W3["Antigravity CLI"]
    M -->|"Bundled extension (experimental)"| W4["Gemini Web"]
    W1 -->|"Snapshot & verification"| M
    W2 -->|"Snapshot & verification"| M
    W3 -->|"Result & checkpoint"| M
    W4 -->|"Research notes"| M
    M -->|"Auto-wake idle controller"| C
```

![Task records and review details in dark theme (sample data)](docs/images/review.png)

Each delivery records its Git snapshot, verification output, and review notes. Later edits do not overwrite prior review records, keeping multi-round code review traceable before merge.

## Supported clients

| Client | Primary role | Supported capabilities |
| --- | --- | --- |
| Codex Desktop | Controller / review | In-chat delegation, idle auto-wakeup, session guard & Goal recovery, channel diagnostics & local outbound redaction, read-only chat sharing |
| Codex CLI | Parallel coding / review | Per-window channel/model/effort/sandbox, live channel switching & auto-fallback, worktree isolation, session guard & fresh-session handoff, idle auto-compact |
| Claude Code | Coding / review / controller | Native hook pickup reminders, session guard & auto-fallback, per-window channel & effort overrides, large-image auto-compression, read-only chat sharing & session deletion |
| Antigravity App (agy App) | Controller / scheduling | Auto-discovers recent 14-day chats, auto-binds inbox & wakeup, idle auto-compact, same-project tab grouping |
| Antigravity CLI (agy CLI) | Managed terminal worker | Task claims, checkpoints, result delivery, read-only chat sharing & reference copy |
| Gemini Web (experimental) | Research & notes | Bundled extension for direct local folder I/O and single or continuous research task pickup |

<a name="quick-start"></a>

## Quick start

### 1. Download the portable ZIP

Choose a published version in [GitHub Releases](https://github.com/elserpal-M/cli-link/releases). Under **Assets**, download `cli-link-<version>-windows-x64.zip` with Node.js included. Replace the example filename below with the one you downloaded.

<details>
<summary>Optional: Verify the SHA-256 checksum</summary>

Download the matching `.zip.sha256` and `.zip.build.json` files from the same release into the same folder, then run in PowerShell:

```powershell
$zip = 'cli-link-0.3.111-windows-x64.zip'
$actual = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash
$expected = ((Get-Content -LiteralPath "$zip.sha256" -Raw).Trim() -split '\s+')[0]
$build = Get-Content -LiteralPath "$zip.build.json" -Raw | ConvertFrom-Json
if ($actual -and $actual -eq $expected -and $actual -eq $build.sha256 -and $build.output -eq $zip) {
    'SHA-256 OK'
} else {
    throw 'Verification failed. Download the matching files from the same release.'
}
```

</details>

### 2. Extract and start

Extract the archive into a permanent writable folder and double-click `Start.cmd` to open the local dashboard. `Stop.cmd` stops only the dashboard service without closing running terminals.

### 3. Connect a client

- **Managed CLI:** Click **New CLI window**, choose a channel, model, and Git repository, then dispatch a task and inspect pickup/delivery receipts in **Task records** (see [Quick start](docs/QUICKSTART.zh-CN.md), Chinese).
- **Desktop controller:** Connect [Codex Desktop](docs/RESULT-WAKE-QUICKSTART.zh-CN.md) or [agy App](docs/ANTIGRAVITY.zh-CN.md) to assign work from your chat and wake automatically on results.
- **Gemini Web:** Open **Gemini Web → Prepare extension**, load it following the [extension guide](docs/GEMINI-WEB.zh-CN.md#首次加载与更新), and grant a dedicated folder.

## Local scope and platform support

- Tasks, messages, checkpoints, and reviews are stored locally; opening the dashboard makes no model calls.
- Dispatched tasks and automated pickup send context to your selected providers under their billing terms. Local outbound redaction is off by default and does not replace manual review.
- [Read-only chat sharing](docs/DESKTOP-CLI-LINK.zh-CN.md#跨会话只读) is off by default and requires explicit authorization; MCP windows across projects sharing the same data directory follow the configured policy.
- This preview targets **Windows x64**; other platforms and ARM environments are not yet verified.

## Docs

| Topic | Guides |
| --- | --- |
| Install & updates | [Portable setup & backups](docs/PORTABLE.zh-CN.md) · [Updates & rollback](docs/UPDATES.zh-CN.md) · [Current preview](docs/CURRENT-RELEASE.zh-CN.md) · [0.3.111 release notes](docs/release-0.3.111.zh-CN.md) |
| Client setup | [First task](docs/QUICKSTART.zh-CN.md) · [Result wakeup](docs/RESULT-WAKE-QUICKSTART.zh-CN.md) · [Antigravity](docs/ANTIGRAVITY.zh-CN.md) · [Gemini Web](docs/GEMINI-WEB.zh-CN.md) |
| Guard & channels | [Session guard](docs/recovery-guard.md) · [Desktop recovery](docs/desktop-recovery.md) · [Auto channel fallback](docs/shared-fallback.zh-CN.md) · [Channel diagnostics & redaction](docs/CHANNEL-DIAGNOSTICS.zh-CN.md) |
| Advanced & protocol | [Read-only chat sharing](docs/DESKTOP-CLI-LINK.zh-CN.md#跨会话只读) · [Session history](docs/CLI-HISTORY.zh-CN.md) · [Scheduled sends](docs/SCHEDULED-SENDS.zh-CN.md) · [Image optimization](docs/IMAGE-PATH-WORKFLOW.zh-CN.md) · [CLI reference](docs/CLI-REFERENCE.zh-CN.md) · [English technical reference](docs/TECHNICAL-REFERENCE.en.md) |

The technical reference is in English; the other guides are in Simplified Chinese.

<a name="feedback"></a>

## Feedback

Please open a [GitHub Issue](https://github.com/elserpal-M/cli-link/issues) with your build version (copyable from **More → Updates**), Windows and client versions, and reproduction steps. Mask any sensitive details in screenshots.

## License

CLI Link is released under the [MIT License](LICENSE). Bundled extension and third-party notices are listed in [NOTICE.md](NOTICE.md) and [DEPENDENCY_LICENSES.md](DEPENDENCY_LICENSES.md).

## Community and acknowledgments

Special thanks to the [LINUX DO](https://linux.do/) community and to **Dao Ge (刀哥)** for generously providing substantial community compute support for this project.

- The bundled **CLI Link · Gemini** extension builds on community edition [**MCP SuperAssistant G**](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/tree/v0.3.7) (`v0.3.7`, GPL-3.0-or-later) and ships with `SOURCE-CODE.zip` and full GPL-3.0 notices. Thanks also to Saurabh Patel for the upstream [**MCP SuperAssistant**](https://github.com/srbhptl39/MCP-SuperAssistant) (MIT).
- [**AgentBridge**](https://github.com/raysonmeng/agent-bridge) (`raysonmeng/agent-bridge`, MIT) inspired CLI Link’s early multi-assistant workflow and legacy-compatible package naming.
- Thanks to the contributors behind the Model Context Protocol SDK, Node.js, Sharp / libvips, Lucide, and the open-source fonts used in CLI Link.
