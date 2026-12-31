# 0.3.13 local candidate

The 656-test build described below is an earlier checkpoint. The current source
includes [default visible dispatch](native-visible-default-20260928.md), the
[default dispatch and first-use follow-up](dispatch-followup-20260928.md), work deletion, conversation management,
and the [UI4 interface connected to real controls](UI4-ACCEPTANCE.zh-CN.md).
Match each ZIP to its build receipt; the earlier release
`f23cce19f1e17d23f5d9` does not contain these later changes.

This candidate combines the previously implemented native visible dispatch, scoped stalled-window recovery, the 200000-token default for newly created terminals, the CLI Link MCP display name, and the recovery-session catalog. Explicit compaction settings and saved sessions keep their existing behavior. Recovery controls support Desktop; Claude and Codex CLI sessions are discoverable only.

UI4 uses the existing task, window and conversation APIs; the design draft's simulated store is not used. Local collaboration coverage and its remaining real-client limits are listed in [collaboration acceptance](COLLABORATION-ACCEPTANCE.zh-CN.md). The MCP service now reports the version from its own package metadata rather than the old hard-coded `0.1.0`.

Building this candidate does not install it, switch an existing portable release, reload a Desktop client, or validate a real provider round trip. Complete the visible dispatch, idle pickup, result settlement and client-reconnect acceptance against the same final installed version before claiming those combinations are ready.

The earlier native-fix suite had 648 passes and one existing checkpoint-wait timeout; the unchanged timeout case passed in isolation. Catalog integration then passed its 64 affected tests. Those historical runs are distinct from the final candidate validation and remain recorded as such.

The earlier integrated-tree validation on 2026-09-28 passed all 656 tests with `node --test --test-concurrency=2` (zero failures, cancellations or skips; 364.789 seconds). Limiting concurrency reduced Windows timing pressure; no test timeout was changed. `npm run check` and `npm run check:controller` passed. `npm run licenses` checked 100 packages with no missing licenses (88 MIT, 3 BSD-3-Clause, 8 ISC, 1 BSD-2-Clause). Those checks and that batch's lack of independent review are historical; they do not describe validation of the later UI4 or MCP-version changes. Current build, review and acceptance receipts must identify their exact source and package.

Use [runtime entrypoint guidance](runtime-entrypoints.zh-CN.md) when preparing a future installation. Preserve the previous release, data root, project identities and per-client tool permissions.
