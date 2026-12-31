# Default visible dispatch follow-up

The review and fixes after this initial implementation are recorded in the
[default dispatch and first-use follow-up](dispatch-followup-20260928.md). The validation below belongs to the
initial `a2df558` checkpoint.

This candidate follows `36b5050`. Its code is not included in the earlier
0.3.13 ZIP (`f23cce19f1e17d23f5d9`) and has not been installed or exercised
against a real CLI/provider. The earlier 656-test result belongs to that baseline.

The coordinator now defaults to native Claude/Codex windows for CLI profiles,
including reviews, explicit profile assignments and tasks without a controller.
Existing external/Desktop reservations remain with their owners. `--headless`
(or `native: false` for callers) retains background execution. The bounded live
smoke script explicitly retains that mode; it is not a native-window acceptance test.

Task reservation transfers check task revision, profile revision, runtime and
channel selection under the workflow lock. The terminal is persisted before
reservation/launch, then the real runner checks window ownership again. Native
claims/results retain their exact run lease and review snapshot checks. No
coordinator claim or background worker is substituted for a native launch.

New permissions default to Claude `default` / Codex `workspace-write,on-request`;
reviews default to Claude `plan` / Codex `read-only,on-request`. Client-specific
overrides are separate and do not modify existing windows. Unknown launches
retain reservations, and both clients participate in the existing window cap and
stalled-window recovery. The Claude helper keeps its prior receipt/replay contract.

Validation: nine affected suites passed 195/195 (354.741 seconds, concurrency 2),
covering coordinator, terminals, workflow, channel integration, Codex roundtrip,
Desktop, reply transfer, controller linking and worker lists. Two additional
selection regressions passed 2/2: a changed-and-restored fallback channel revision
and preservation of an explicitly selected CLI profile after known launch failure.
`npm run check`, `npm run check:controller`, the PowerShell parser and
`git diff --check` passed. Tests used Node 22.22.1, isolated repositories and
synthetic launch/worker dependencies; no real CLI/model was started.

This follow-up was tested locally with synthetic launch and worker dependencies.
Real window focus, model round trips, idle pickup and multi-Desktop interaction
remain separate acceptance work.
