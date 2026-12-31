# Default dispatch and first-use follow-up

The first checkpoint is `b86914c032f0fa248a29804876f57209f6c4f785`, following
`a2df558`. A failed native reservation now retries with the current profile and
channel selection instead of reusing a receipt for a superseded selection.
Unowned native results with configured checks are settled by the coordinator;
results addressed to a controller keep explicit controller settlement. Existing
snapshot, revision, task scope and surviving check-process protections remain.

Current CLI cards offer permanent conversation deletion with the exact title
and full session ID in the confirmation. Refreshing to a changed session or
version clears an unsent confirmation. An uncertain submitted request retains
its original identity for retry. Running, unknown and read-only sessions keep
the existing protections. The Bridge card and task reports remain after deleting
the conversation.

The next small change makes missing native CLI dependencies actionable on the
window card. `startupFailure` exposes only `executable_missing` or
`terminal_host_missing`, with a second allowlist at the HTTP boundary. The UI
maps them to fixed client-specific installation/path guidance; raw exceptions
and candidate paths are not returned. Starting again clears the old hint through
the existing launch reset. Process observations and launch protections are
unchanged. Windows Terminal guidance says it could not be started, since that
code can also represent a spawn failure.

This checkpoint passed the complete 678-test suite with concurrency 2 (zero
failures, cancellations or skips; 503.815 seconds), syntax checks and independent
code review. A browser check used the actual dashboard and session API with
synthetic transcripts and an execution substitute: cancel, exact deletion,
running-session rejection and refreshed confirmation all passed. It did not
delete real conversations or call a model.

The dependency-hint change passed syntax checks and independent code review.
Its four related test files initially passed 115 of 116 tests: a new test wrongly
expected full terminal-card fields in the intentionally narrow snapshot summary.
After correcting that expectation, the dashboard file passed all 30 tests; the
other files had already passed. The final wording change passed its focused
guidance test. The 678-test result above remains the earlier checkpoint's full
run, not a claimed full run after this small change.

The collaboration audit found existing implementations for changing executors,
swapping implementation/review clients, joining existing windows, parallel
workflows and routing results to the current controller. The remaining work is
combination acceptance against one final version. Headless automatic failover is
distinct from explicit native continuation after the old execution has stopped.
Parallel aggregation is performed by the controller collecting the expected
task packets; there is no automatic fan-in graph or cross-worktree merge.

UI draft4 remains in its separate synthetic draft tree. No UI draft is included
here. Installation, the public update source, real default-dispatch model round
trips, later idle pickup, multiple Desktop clients and complete app restart remain
separate acceptance steps. Local build output alone does not establish them.
