# Release checklist

## Windows x64 public-test preparation

The **0.3.111** Windows x64 candidate covers Antigravity App delivery after automatic compaction, observed terminal state, interrupted claims and credential masking. Record the candidate commit, release ID and ZIP digest together. [Current candidate](docs/CURRENT-RELEASE.zh-CN.md) · [Release notes](docs/release-0.3.111.zh-CN.md) · [Acceptance guide](docs/RELEASE-ACCEPTANCE.zh-CN.md) · [Earlier validation history](docs/release-history-through-0.3.109.zh-CN.md)

1. Check the current public `main` of `elserpal-M/cli-link`. Apply the reviewed changes on top of it and verify the new commit has the reviewed tree and the public parent. Preserve `LICENSE`, dependency notices and font licenses. Keep internal history private. Build with `--repository elserpal-M/cli-link --source-commit <public-commit>` and verify the repository, source commit and tag against the build record. If `main` advances, review the new base before publishing. Use a new version, tag and release for each update. Never force-push or replace published assets.
2. On the final candidate, verify first start with an empty configuration, dispatch from Desktop, one result at the intended controller, same-session continuation, channel switching and recovery settings. Check successful upgrade and failed-start rollback against internal and external data roots, including permissions, task attempts, checkpoints and pending receipts. Record which unchanged components are covered by earlier tests.
3. Publish only after approval. Provide the ZIP, the matching `.zip.sha256` and `.zip.build.json`, the installation and rollback guide, known limitations and a feedback contact. Verify an anonymous download against the recorded digest and confirm the feedback route is accessible. Testers download a Pre-release manually. The panel updater offers stable releases.
4. For stable release claims, verify natural recovery, client permission and provider combinations, cold first paint, idle CPU and longer-lived memory. The scope and historical results below identify the remaining acceptance work. [Windows guide](docs/PORTABLE.zh-CN.md) · [Feedback](README.md#test-feedback)

For this candidate, check a natural automatic compaction followed by a result on the same idle conversation. Verify one delivery and one acknowledgement without manual input. Confirm that an exited terminal leaves the original attempt intact. Check masking on synthetic inputs and record the running relay build separately from the panel build.

Check the final ZIP against the [native library inventory](DEPENDENCY_LICENSES.md#windows-image-libraries). Include both GNU license texts, the native package notices and the component versions. Verify access to the corresponding source for the shipped binaries, including build inputs and patches. Provide source access instructions alongside the download and test a compatible library replacement from source.

Review the light theme and interlocking logo before packaging. Capture the Windows list, cards and a narrow window in both themes. Record design approval separately from browser checks. Compare the favicon, header and packaged icon with the shortcut target and its appearance on Windows after installation.

Before handing off this test candidate, check active work and in-flight requests, then complete an authorized maintenance installation. Read back the running host and each relay's release ID. Record an idle Desktop receiving one task, doing work and returning one result. Keep a separate receipt for first use on a second Windows machine. Measure host CPU, sustained memory, CLI Hook timing, prompt injection frequency and Desktop IPC within their recorded scopes.

- In isolated Codex homes, measure first launch, reopen, worker startup, metadata reads and recovery after an interrupted helper. Count temporary Git roots separately from databases and bundled skills. Preserve explicit per-window plugin settings.
- For an installation opting into `CLI_LINK_TERMINAL_HOME_ROOT`, verify the private directory and every launcher, runner and reader during the approved update. Defer the switch if any still uses an older build or lacks the setting it needs. Check the saved path and actual writes for both panel and dispatched windows, reopen the same session, and confirm existing windows keep their paths. Removing the setting affects future windows only. Keep a compatible reader for any homes already created. Keep machine-specific paths out of release assets.
- Compare file events over 48 seconds with matching mailbox, terminal and diagnostic inputs. Record heartbeat writes, poll counts, state changes and watcher errors. Repeat on the installed candidate and report the live workload separately.
- Exercise background registration below and above 8 MiB over several minutes. Check saved timestamps, failed-write retries, memory peaks, total bytes rewritten and retained disk usage. Confirm that late native responses preserve an already observed receipt.
- After a normal restart, verify that guarded Desktop sessions keep their identity and settings and that their check times advance past the 30-second save interval. Record automatic recovery, Goal resumption and natural subagent return separately. Keep local maintenance observations distinct from final package results.

The November 20 [0.3.70 candidate](docs/release-0.3.70.zh-CN.md) adds shared recovery defaults, per-window overrides and channel restrictions. Existing windows keep their saved choices, including active waits, deadlines and uncertain receipts. Supported channel formats include inline provider credentials. Package validation, runtime activation and natural recovery each require their own evidence.

## Historical 0.3.13 public-test preparation

The October 12 baseline passed 1,069 offline tests, syntax and license checks, package inventory, discovery of 33 MCP tools and controller review. Local installation preserved the checked configuration and served the expected HTTP resources. The October 15 recovery follow-up passed 1,143 offline tests and separate focused checks. It verified local rearming with unchanged settings and protection against replay of an earlier uncertain send. Automatic recovery after a new natural failure was outside that rearming check.

The October 20 Windows lock follow-up protects live or uncertain owners and rechecks identity before reclaiming locks after PID reuse. Two approval-hook tests initially exposed slow checks during short lock waits. The focused and full suites passed after the fast path for recent locks was restored. On October 21, an enabled Codex guard began defaulting to a new owned chat after an Azure resource mismatch, unless `restartOnResourceMismatch=false` is saved. This source change had separate package and installation gates.

Desktop restart testing preserved the panel, relay and recovery bindings. A user-configuration checksum changed for an unresolved reason, so the preservation check did not fully pass. Direct MCP use later verified Codex dispatch, checkpointing, controller review, acknowledgement and same-session continuation. The later task followed user input. Unattended idle pickup and simultaneous isolation between Desktop targets still needed separate evidence.

An earlier local build recovered once in the same conversation after a natural Desktop HTTP 429. Explicit Goal restoration was verified separately. Automatic Goal restoration after a natural failure, the 402/manual-continuation/429 sequence, and a positive time-limit cutoff remained unverified.

Isolated Windows package switching and rollback preserved fixture configuration, workflow data and an already running synthetic CLI. `Start.cmd --no-open` reused the healthy host and `Stop.cmd` stopped only the panel. An early fixture failed its stderr assertion before switching. The corrected fixture passed. Public download, the updater UI, real model sessions and visual acceptance remained outside this check.

Independent clean-Windows first use was waived only for the historical 0.3.13 public test and remains **unverified**. Final-build CLI cooperation, stop/resume, multi-Desktop isolation and natural recovery require their own evidence. Detailed private receipts stay outside source and release assets.

Before publishing the test release, confirm the intended public repository, review the source/history and asset contents for private data, retain license/attribution files, align the final source/ZIP/checksums/build record, and include installation/recovery instructions and a feedback entry point. After upload, verify the actual download and hash. GitHub Pre-releases do not enter the stable updater feed. See [release notes](docs/RELEASE-0.3.13.md).

The sections below summarize earlier evidence. Apply each result only to the version and scenario it covered.

## Historical release scope (December 5, 2026)

The Windows home scopes windows and work by client. Native history loads on demand where supported. agy does not expose whole-history management. The 0.3.103 local installation verified the host, a new fixed MCP connection, front-end assets and original-session resumption. The checked tasks, checkpoints, channels and recovery settings were preserved. Long-running MCP and relay connections require separate activation checks.

The 0.3.104 candidate adds task and terminal summaries, external result intake, Any Neon nonstream transport and adoption of stopped Claude Code sessions. Isolated native probes verified tool round trips on synthetic files. Adoption requires a confirmed stopped session, matching working directory, current source metadata and no existing terminal owner. It does not dispatch old work. See [external collaboration](docs/external-collaboration.zh-CN.md).

Native tests with fixed local responses verified automatic channel switching for Claude Code and Codex and same-session compaction-setting reloads for all three CLI clients. Each tested task retained its checkpoint and attempt and produced one final result. Real-provider behavior still needs separate evidence. A separate natural Desktop HTTP 429 recovered after refreshing an obsolete runtime binding. App 2.36.0 completed normal-chat MCP collaboration. A later cold-start and new-chat check verified approval, claim, checkpoint and one final result. Automatic foreground display and inheritance after a change to global permissions remain unverified. See [Antigravity scope](docs/ANTIGRAVITY.zh-CN.md).

The 0.3.83 and 0.3.84 changes reduce repeated channel reads and reuse unchanged display summaries. Full details, control operations and native identity checks remain fresh. Historical HTTP samples still showed slow cold reads for the full guard and task lists. A separate fresh-config package check passed with bundled Node in a path containing spaces and Chinese characters. Isolated headless Edge checks covered themes and client switching. Independent clean-Windows first use, first paint and sustained product CPU and memory remain open.

One historical full regression ran 2,694 tests with 18 failures from stale expectations, incomplete fixtures and a test-specific expiry. The seven affected files passed after fixture corrections, with no product runtime changes. Counts from that follow-up overlap the full run. Syntax and the dependency-license audit also passed.

[0.3.59](docs/RELEASE-0.3.59.zh-CN.md) added live Codex channel changes, direct row channel selection, creator-controller grouping and HTTP 200 SSE ciphertext recovery. [0.3.60](docs/RELEASE-0.3.60.zh-CN.md) simplified the window home and covered the SSE idle-timeout error. 0.3.61 fixes exact-message recovery receipts and the concurrency-limit wording `for user`.

The 0.3.62 baseline introduced paper and graphite layouts, stale-history invalidation, archive-close filtering, recovered browser-storage controls, external-deletion races, Claude clear-context directions and temporary-service recovery. Complete-page Edge checks covered six widths, client scope, forms, direct channel selection, details and themes with isolated HTTP fixtures; these functional checks did not establish user visual acceptance.

The installed [0.3.63 correction](docs/release-0.3.63.zh-CN.md) and its [0.3.64 follow-up](docs/release-0.3.64.zh-CN.md) adjusted browser typography, spacing, controls and the sidebar. Their package, local installation and browser checks retain their individual scope; neither established user visual acceptance. These front-end updates kept the 0.3.62 runner, relay and recovery logic, and did not restart existing native tasks.

The line also includes earlier release of request buffers and shorter inbox snapshot lifetimes. Bounded synthetic checks cover these changes. Whole-product memory savings remain unverified.

The installed conversation-storage change prevents batch archive/restore/delete from being sent when the browser cannot retain the original request. An unread earlier request is recovered before a new selection is sent; confirmed results whose local record could not be cleared remain available for read-only reconciliation. Five regression groups failed against the earlier source. Across 53 relevant cases, 52 passed on the first candidate run; a cross-VM assertion in the new fixture was corrected and two focused cases passed, including the strengthened reload check. The original failed run is retained and overlapping counts are not added.

A host upgrade leaves existing native CLI runners and independent relays running. Check their actual loaded versions separately. Natural recovery also requires its own verification.

The [0.3.65 changes](docs/release-0.3.65.zh-CN.md) were installed on November 11 and remain in the current line: task resumption after CLI exit, explicit continuation of a blocked task in its original native run, Codex MCP readiness, native-tab selection, peak-capacity recovery, client-scoped card creation, idle-inbox read reuse and dependency development-file trimming. The isolated Windows Server first-start/stop check passed for 0.3.67 on November 19. It does not cover a new user's Desktop dispatch/result loop. Full cold startup, longer resource observations, native image replacement adoption and the remaining real-provider scenarios are still open.

On November 8, 0.3.53 with Magpie 0.1.3327 and Codex CLI 0.153.4 resumed one native session after exit. Both processes exited successfully. The exact-output assertion remained failed because of punctuation. A separate no-message check verified native Windows Terminal discovery, repeated open and exit/archive readback. Full interactive panel use, native Claude, natural recovery and clean-Windows first use remained outside these checks.

Use the [current end-to-end acceptance guide](docs/RELEASE-ACCEPTANCE.zh-CN.md) for window management, first use, collaboration, recovery, images and resource observations. Keep source tests, package checks, installed runtime, native scenarios and user visual acceptance distinct. No stable-release claim is supported until required acceptance is complete.

Earlier private maintenance history is outside the publication scope. Review the selected public tree and each release asset for credentials, personal data, local state and private evidence. Preserve required attribution and license notices.

## Final candidate gates

The recovery repair introduced in 0.3.61 saves the client-message ID before sending. An uncertain delivery is checked against that ID in the original queue or conversation. A queued item is awaited, and a missing match leaves delivery uncertain. Isolated native CLI checks covered failed-turn and lost-receipt fixtures. Natural lost-receipt recovery remains unverified.

The next combined candidate must include the approved UI and relevant acceptance evidence. Dependency versions remain locked. Existing startup permissions, native auto-receive, controller grouping and public `cli_link_*` tools remain part of the product; linked context cannot change the launching controller's window group. Shared recovery defaults, window overrides and channel restrictions supersede older fixed one-second/unlimited settings. Automatic channel switching follows the selected shared order after a final eligible client failure; policy blocks and user stops retain their existing boundaries. Antigravity's unverified independent-App foreground behavior and native permission inheritance remain explicit limitations. An upstream preview or dated announcement does not establish API support.

- [ ] Known P0/P1 defects are closed: data loss, incorrect result routing, private-data exposure, duplicate requests/launches, core CLI failures, lost settings and destructive update/rollback failures block release.
- [x] The light/dark UI, task gallery, detail pinning and common 19px titles were accepted and installed in 0.3.103. Shortcut following remains covered by the unchanged launcher and upgrade checks. A new target directory requires its own migration checks.
- [ ] One exact final source commit is linked to the full baseline suite and relevant change verification, syntax checks, license audit, package inventory/hash and MCP discovery. Reused evidence must identify unchanged inputs and its original scope; overlapping runs are not added into a new full-suite total. UI checks cover the window home and its on-demand older conversations/task records across client scope, language, theme and wide/narrow sizes.
- [ ] Disposable data covers archive/restore, deletion cancellation, active/unknown-run protection, failed operations and refresh readback. Work deletion preserves native sessions and project worktrees; native-session deletion removes only the selected eligible history and its indices.
- [ ] Real Codex and Claude runs cover visible interactive windows, panel discovery of background work, persisted model/effort/permissions/compaction settings, dispatch through acknowledged results, and stop/resume.
- [ ] Original-chat MCP, Desktop recovery and multi-Desktop routing evidence retain their actual scope; pending natural events are not replaced with fabricated 402/429 traffic.
- [ ] Picture preparation preserves originals, returns usable paths and documents byte/dimension/count limits. Native Claude Read-hook adoption is verified separately; a smaller WebP does not establish fewer image inputs or a fixed token reduction.
- [ ] Startup, first visible data, idle CPU and longer-lived memory observations cover the actual host, child processes and independent relays. Retain slow samples and do not extrapolate local I/O savings to whole-product gains.
- [ ] A profile without CC Switch verifies Magpie discovery and actual native use. Keep local synthetic-gateway checks distinct from real Magpie and an independent clean Windows environment.
- [ ] Directory migration has a fresh inventory, reviewed plan, backup/rollback and Windows integration checks. Apply only after the agreed shutdown approval and fresh preconditions; read-only preparation does not certify migration.
- [ ] Isolated installation, repeated start, stop, upgrade and rollback preserve configuration, data, sessions and live CLI references. Cover internal and external data roots, task attempts/checkpoints/results, guard rules/channel order, uncertain delivery receipts and an untouched native Goal. Source fixtures and exact-candidate package validation are separate; independent clean-Windows first use remains explicitly unverified unless separately completed.
- [ ] Final source commit, release ID, ZIP, checksums, build record, documentation and authorized publication/download checks agree. No stable-release claim while required real-world acceptance remains open.

## Full-release evidence checklist

- [ ] `LICENSE`, `NOTICE.md`, package metadata, and dependency license summary are present.
- [ ] No credentials, tokens, private chat content, local bridge state, logs, or worktrees are tracked.
- [ ] `npm ci` and `npm run licenses` work from a clean checkout.
- [ ] `npm run check` and `npm test` pass on a clean checkout.
- [ ] `node src/doctor.mjs --json` reports the intended Node, Git, Codex, and Claude executables without model traffic.
- [ ] A disposable Git repository completes implementation and review with fake workers.
- [ ] Two Desktop MCP clients verify isolated reply routing, question/answer resumption, Desktop review ownership, and reconnect delivery with a local fixture CLI.
- [ ] Desktop active-turn cooperation and idle-turn wakeup are described separately; a real Desktop/Claude run is required before claiming provider readiness.
- [ ] A disposable Git repository completes one bounded real Codex run and one bounded real Claude run, or the release clearly labels those adapters unverified.
- [ ] Failure reports identify timeout, authentication, rate limit, unavailable channel, invalid result, and verification failure separately without exposing command output or secrets.
- [ ] Restart recovery is tested with a live worker, an exited worker, and a stale coordinator lock. A finished task releases its runner while the coordinator stays active; unconfirmed termination retains the worker lease and stops subsequent checks.
- [ ] Explicit checkpoints survive interrupted CLI output with capture disabled; stale leases and sequences cannot overwrite newer progress. Handoff reads/copies preserve state and budgets, scoped recovery affects only its task, and reassignment retains workspace, identity and continuing instructions.
- [ ] Handoff truncation requires the full task; unknown execution identity is not treated as dead. Bilingual desktop/mobile checks cover clipboard denial and task switching during a context request.
- [ ] Explicit continuation preserves the workspace, checkpoint, instructions and attempt history; alive/unknown execution and stale task/agent selections are rejected. Budget exhaustion requires one explicit additional attempt. Repeating an uncertain request is a byte-for-byte state no-op, including after a dashboard restart or task claim. Implementation continuation updates a blocked review's dependency without granting it another run. HTTP and MCP controls use the same transaction and respect project/read-only boundaries.
- [ ] Windows install and stop instructions are verified on a clean machine or VM. **Unverified; waived for the 0.3.13 public-test release.**
- [ ] The loopback dashboard scopes task dispatch to its current project, lists Bridge windows across projects, keeps process details collapsed, excludes mailboxes/raw worker streams, and works in both languages on desktop and mobile browsers.
- [ ] Human follow-up instructions require an exact same-origin JSON request and control token; idempotency, revision races, stopped coordinator, and old-review invalidation are verified. Read-only mode refuses writes.
- [ ] Optional public CLI output capture is disabled by default, bounded and masked; the UI distinguishes an output viewer from an interactive native terminal and requested models from reported models.
- [ ] Version detection uses the intended public GitHub release repository, displays the installed version and release notes, and distinguishes a newer release, no update, unavailable source and check failure. Startup/daily checks and the same-origin manual control are verified; read-only mode does not initiate checks.
- [ ] The Windows x64 portable package starts and stops from a path with spaces/non-ASCII characters using bundled Node. One-click installation verifies the exact release asset and every packaged file, rejects unsafe archives and running work, preserves configuration/data, restarts on the same port and recovers from a failed new host. Unconfirmed child termination prevents rollback from starting another host.

## Historical local validation

These checks ran on a development machine. Clean-machine results require a separate run. Detailed evidence stays outside the public package.

- `npm run check`, `npm test`, `npm run licenses`, `npm run doctor` and `npm pack --dry-run` pass locally. Doctor and the license audit make no model requests; tests use disposable repositories and fake workers, with no provider traffic.
- The offline suite covers the durable store, workflow transitions, coordinator failover and locking, disposable worktrees, review isolation and snapshot rejection, handoff/checkpoint/continuation semantics, instruction receipt and races, CLI channel selection, terminal activity, and diagnostic privacy.
- The Desktop protocol path is covered with two MCP clients and a local fixture CLI: question/answer resumption, isolated output, Desktop-owned review, recipient isolation, timestamp-tie acknowledgement, wait cancellation and reconnect delivery.
- The dashboard is covered by an HTTP integration fixture (project isolation, known-secret masking, mailbox/metadata exclusion, method/host/origin rejection, static assets, unchanged workflow state) and by isolated browser checks in both languages across desktop and mobile widths, including clipboard denial and task switching during a context request.
- The version service and related dashboard regression tests passed 37/37 on September 22, 2026 with synthetic GitHub responses and no provider traffic. Isolated browser checks covered an unset source, a newer release, the latest-version state, failed checks, literal release-note text and Chinese/English narrow layouts. That historical build had no public release source configured; newer public candidates use the intended repository above. Portable package validation is recorded separately.
- On September 23, 2026, the Windows x64 portable package passed native checks with bundled Node 22.22.1 and no global Node in the launch environment. Starting, stopping and repeated-start reuse passed in a path with spaces and Chinese characters. The browser installed a 0.2.1 fixture while preserving its port and data. A 0.2.2 fixture that could not start rolled back to 0.2.1 and reported the result in both languages. An earlier package failed its startup deadline and launcher exit-code check. All update responses were local fixtures. The launch test used `--no-open`, so Explorer and default-browser opening still needed separate checks.
- The coordinator manager parses as valid PowerShell and reports its status correctly.
- Two real terminal runs on September 20, 2026 verified keyboard `Ctrl+C` stopping and restart on the same isolated port and data root. Both runs served the expected snapshot and static assets, exited after the keystroke, and released the port. The terminal reported exit code 1 both times; this verifies stopping, not a graceful `server.close` shutdown or a clean-machine install.
- Real active-turn runs with Claude Code and native Codex CLI have received independent Desktop acceptance. See [verified boundary](DESKTOP_WORKFLOW.md#verified-boundary) for what those runs do and do not establish.
- On September 20, 2026, Codex CLI 0.153.4 completed a bounded background task through the normal worker adapter in a disposable repository. The intended file changed, tests were preserved and the result passed independent verification. Compaction and native idle pickup were outside this run.
- A separate Codex CLI 0.153.4 run used local synthetic responses to verify manual compaction, restoration of task and attempt context, and isolation between parent and child compaction state. The fixture used an isolated trust override. Real-provider thresholds and ordinary hook approval remain separate checks.
- Claude Code 2.1.276 automatically compacted, recovered the task identity and delivered verified work on the original attempt in a bounded run. The configured 100,000-token window does not establish an exact trigger. A separate real-provider run in Windows Terminal verified visible compaction and task continuation after one follow-up turn. Its output failed an integer-field assertion, so the full task-validation result remained failed. Unattended compaction while idle was outside that run. See the [Windows validation notes](docs/WINDOWS-VALIDATION.zh-CN.md).
- Opt-in [Desktop result wakeup](docs/desktop-wake.md) is implemented. A targeted result started one real idle Desktop turn on September 17, 2026. That receipt does not establish native CLI automatic pickup, reconnect after a Desktop restart, or the complete fresh dispatch-to-wakeup flow.
- On September 22, 2026, a real Claude Code task timed out on its first attempt and produced a result after one explicitly requested finalization attempt. The bound idle Desktop received that result once, verified it and acknowledged it. Full Desktop restart and clean-Windows installation remained unverified. The [Windows guide](docs/RESULT-WAKE-QUICKSTART.zh-CN.md) includes the reconnect command.
- A real Claude Code 2.1.276 terminal rejected native Channels with `Channels are not currently available` in the tested configuration. MCP initialization and tool discovery succeeded, but the channel-loading flag was ignored. No task or model turn was submitted in this registration preflight; this is a compatibility limit, not automatic-pickup acceptance.

## Validated in a clean local directory and profile

Public source was installed in a fresh Windows directory containing spaces and non-ASCII characters,
with an empty npm cache and an isolated user profile. Dependencies were downloaded from the public
npm registry into physical directories; no existing dependency directory was reused.

- Installation, syntax and license checks, local diagnostics and the complete offline test suite passed.
- The dashboard served its homepage, snapshot and referenced assets, then stopped and restarted on the same loopback port and data root. Its owned processes exited and released the port.
- The MCP entry initialized, listed its tools and answered read-only requests. Its client and command wrapper exited; the wrapper added no stdout output.
- Diagnostics correctly reported Node and Git available and model CLIs absent from the isolated profile. These checks made no model requests.

This verifies a clean directory/profile on the development machine; the clean-machine/VM gate remains open.
That clean-profile run used PID-based termination. The later keyboard `Ctrl+C` check is listed separately above.
Detailed run records stay outside the public package.

## Validated on an independent Windows runner

On September 21, 2026, an earlier GitHub Actions run passed on `windows-2022` with Node 22.23.2. The checkout path contained spaces and Chinese characters, and dependency installation used a new npm cache.

- Locked dependency installation, syntax checks, all 402 offline tests (zero failures or skips), and dependency license checks passed. No model credentials or provider calls were used.
- The dashboard started twice with the same empty data directory and port, served the expected assets and empty project, then released its processes and port after each stop.
- A real stdio MCP client initialized, discovered tools, queried the empty task list, and closed its server process. The downloaded report matched the run, source commit and script hash; all seven checks and scratch/process cleanup passed.
- The first CI attempt failed 35 of 401 tests. Windows short-path aliases caused the worktree identity comparison and a launcher assertion to reject the same physical directory. The fix compares resolved directories while retaining the exact commit check; the expanded suite then passed. The original failure remains recorded.

This verifies the automated path on a separate Windows host. The runner includes preinstalled tools; it does not prove installation of every prerequisite on a blank OS, an actual Desktop connection, visible terminal/UI behavior, or keyboard `Ctrl+C`. These interactive gates remain open. The report artifact is retained for seven days; the run and source commit identify the tested revision even after artifact expiry.

## Remaining evidence for broader release claims

- Retain the intended public release repository in the final build and verify an actual published download when it exists. The [portable package](docs/PORTABLE.zh-CN.md) implements one-click installation; local fixture checks must be distinguished from a real public-release download and from a blank Windows desktop installation.
- Independent clean-Windows desktop acceptance remains unverified. The waiver belonged only to the historical 0.3.13 public-test release. The [Windows validation procedure](docs/WINDOWS-VALIDATION.zh-CN.md) remains available for prerequisite installation, Desktop connection, visible UI/native terminal behavior, and keyboard stop/restart checks. Keep those separate from older automated CI evidence and the current required acceptance.
- A fresh bounded Claude worker-adapter run from a disposable Git repository, and release-time revalidation of the Codex background path recorded above.
- A fresh end-to-end automatic pickup run: dispatch to an idle opted-in Claude window, native receipt and claim, execution, formal result, then wakeup of its bound idle Desktop task. Check each boundary with the same task and attempt.
- Precise token-trigger classification. Independent Windows Terminal observation is now recorded above; the configured window and completion after a follow-up input do not establish an exact 100000-token boundary or proactive compaction while idle. Keep the separate visible run's business-result validation failure explicit.
- Codex compaction continuation with a real provider and ordinary per-home hook approval. The native identity and product-hook checks above establish the bounded integration path with synthetic responses; they do not establish real token thresholds, provider behavior, cold resume or a visible Windows Terminal experience.
- Fresh evidence for every gate above, recorded at release time rather than inherited from development runs.
