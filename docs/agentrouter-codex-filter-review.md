# AgentRouter-Codex-Filter reuse review

Reviewed on 2026-10-25: [alexcarterio/AgentRouter-Codex-Filter](https://github.com/alexcarterio/AgentRouter-Codex-Filter), V10, commit `1ed67613be97ba7756cc37637d69467ffe7c7ce4` (2026-10-25). MIT, Windows/Node.js 24+, no third-party packages. The source, both READMEs and both test files were inspected. Its 48 loopback tests passed on Node.js 24.22.1; this is not proof of a live provider or an existing Desktop connection.

## What applies

This project addresses the same Azure resource-bound item identity failure as CLI Link's verified replay-ID filter. It also distinguishes temporary rate limiting from authentication and exhausted quota, retries selected transport/availability failures, and bounds all retry classes with one total deadline and attempt allowance.

| Behavior | Assessment for CLI Link |
| --- | --- |
| Top-level IDs on ordinary inline messages/function/custom calls and results | Applicable. Unlike the recursive sanitizer in codex-api-compat, this implementation preserves nested business/schema IDs and tool `call_id` pairs. Retain CLI Link's existing checks that the inline content is complete. |
| Every request drops every reasoning item and its encrypted-content include | Do not use as the default. It also discards nonempty reasoning summaries and healthy reasoning caches. The verified CLI Link path keeps them unless the upstream explicitly rejects ciphertext. |
| Requests using compaction, automatic compaction, previous-response/conversation references or item references | The project explicitly rejects these instead of silently erasing context. This boundary is documented, but prevents long existing chats from continuing through the filter. CLI Link's current compatibility rule preserves these fields; unresolved failures need their own recovery path. |
| Temporary token/request throttling on HTTP 400/429 | Useful classification reference. `rate_limit_exceeded` and `exceeded token rate limit` identify a separate failure category. Waiting may allow a temporary throttle to recover. Upstream capacity limits still apply. |
| Retry-After, retry-after-ms, x-ms-retry-after-ms | Useful waiting rules: use the largest applicable server minimum, keep a total deadline, and stop rather than retry early if the remaining deadline is insufficient. |
| Cancellation and combined budgets | Useful invariants: cancellation stops scheduled sends; changing error class does not reset the total attempt allowance. Coordinate with CLI Link's existing client/task recovery so budgets do not multiply silently. |
| Full SSE buffering until response.completed | It permits discarding failed client tool events, but delays all model output, buffers up to 64 MiB, and can repeat upstream built-in tools. Do not introduce this across normal traffic merely to support an HTTP 400 fallback. |
| Retry defaults | Up to 20 additional requests and 30 minutes total; rate limit 20, transport/availability 10 each, Azure resource errors 5, all sharing the total 20. These are finite, but are not a suitable automatic replacement for CLI Link's current narrower retry policy. |
| Local installation/router | Reuses CC Switch as the loopback upstream and rewrites the selected provider's single-line base URL. Independent CODEX_HOME/profile/CLI overrides and cached Desktop connections can bypass it. CLI Link already owns persistent relay lifecycle and routing, so do not install a competing configuration watcher. |

A direct synthetic call to its exported sanitizer confirmed that nested schema IDs, tool pair IDs, current reasoning effort and the original object stay intact; a nonempty reasoning summary is removed with its reasoning item. Separate fixtures confirmed explicit rejection of opaque and automatic compaction, item references and previous-response linkage. No upstream request was used for that comparison.

## Integration decision

Keep the existing CLI Link relay and the independently implemented narrow ID removal plus exact-error, once-only reasoning-ciphertext fallback. Consider the new project's rate-limit classification, server wait minimums, cancellation and combined budget rules when extending that transport for transient failures. Preserve live streaming unless a separately justified buffering mode is selected. Never retry a failed request after response data has already been exposed by a transparent stream.

No upstream source has been copied or installed as a service by this review. Preserve the upstream MIT copyright and license if implementation code is later copied. The existing published package, a saved provider URL, or a health check alone does not establish that Desktop, manual CLI and Bridge CLI requests actually traverse the compatibility service.

## Any Router test boundary

An explicit `error.code=invalid_encrypted_content` qualifies for the existing fallback even when the accompanying text is only a generic HTTP 400 message. A generic HTTP 400 alone does not qualify.

On 2026-10-25, bounded probes with an isolated native Codex client encountered channel availability, request validation and transport failures. The probes produced no successful baseline. Live Any Router compatibility for this fallback remains unverified.
