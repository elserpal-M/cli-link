# CLI Link read-only candidate

This slice adapts the existing CC layout to the real local Dashboard APIs. It is based on `084ce26eb086c90ad5cec28dd9212a2fe1dedf1a` and does not replace the installed UI.

## Included

- All-project task and CLI lists, with both counts loaded on entry.
- Search, project/status filters, task details and associated CLI navigation.
- Task checks settlement and elapsed-limit data when available in a matching-revision handoff.
- Explicit interrupted/unknown execution observations, stale/error notices, configured and reported CLI settings, and the currently linked Desktop source.
- Existing archive boundaries, project-plus-ID identity and existing CLI activity classification.

Counts represent individual unarchived tasks and CLI records. Review tasks count separately; this is not the existing workbench's combined task/packet count. Failed initial reads remain unknown; an earlier successful list may remain visible with a stale notice. Task and handoff responses with different revisions are never merged. Associated CLI details can be read without adding archived windows to the visible count.

`design.css` is a snapshot of the UI CC's v2 `ui-design/live.css` as of 2026-09-25. `live.css` has changed since; the candidate is re-synced only after the user approves a visual direction. `read-view.css` only adjusts behavior and sizing. Final visual approval and remaining management controls are separate work.

## Run locally

From this worktree, with Node.js and the repository dependencies available:

```powershell
node scripts/serve-ui-candidate.mjs 'D:/Bridge Data' 'my-project' '.local/ui-preview-server.json'
```

The receipt reports the selected loopback port and PID. Reuse a running receipt/server rather than starting duplicates. The server forces `readOnly: true`, returns no control token, starts no inbox/wake monitors and accepts no write requests. It has its own listener and does not change the installed Dashboard. The candidate calls only the snapshot, terminal list, panel preferences, task and handoff read endpoints.

## Validation

```powershell
node --test test/ui-read-api.test.mjs test/ui-read-preview.test.mjs
node --check ui-candidate/read-app.js
node --check scripts/serve-ui-candidate.mjs
git diff --check
```

On 2026-09-25, the seven adapter/server tests passed. In-app browser checks verified initial counts, search/project/status filtering, real task details, associated CLI navigation, matching CLI settings, detail close, light/dark appearance and narrow/wide layouts. At 390 and 1280 CSS pixels, document width matched the viewport. No browser warning/error was observed. Independent static review found two issues (stale/hidden associated CLI navigation and missing interrupted/unknown execution display); both were corrected and re-reviewed.

The live UI task used for inspection had no elapsed-limit value, so its browser screen did not exercise that state. Checks/elapsed-limit propagation and revision mismatch are covered by synthetic adapter data. There were no live history deletions, model calls or write-API exercises.

## Next integration boundary

The main CC owns final integration and install; replacing the formal UI requires user approval. The follow-up association slice adds the source list and current source to this read-only candidate; the existing formal CLI controls provide add/select/remove. See `docs/DESKTOP_ASSOCIATIONS.md`. Context-source selection and per-task reply routing remain separate; selecting a Desktop source must not silently transfer all task recipients or change the CC session/settings.
