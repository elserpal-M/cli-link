# Incomplete-stream recovery

This dated note describes the October 21 behavior. Since 0.3.51, ordinary
recoverable errors, including supported overload failures, use the saved
recovery interval without the former 30/90-second delays or ordinary
two-attempt cap. See the [current guard contract](recovery-guard.md) and
[0.3.51 candidate notes](RELEASE-0.3.51.zh-CN.md). Historical details below
do not describe the current retry budget.

Codex CLI recovery recognizes both `stream closed before response.completed`
and the network errors `Transport error: network error: error decoding response body`
or `error sending request for url` when they
follow `stream disconnected before completion:` in official failed-turn error
metadata. The latter can arrive with `codexErrorInfo: "other"`.

These confirmed failures send one continuation on the detecting pass, without
the ordinary 30/90-second delay or two-attempt limit. They retain the existing
continuous recovery history and any explicitly saved duration limit. New
recovery configurations default to no duration limit (`maxMinutes: 0`). Owned
runner completion events trigger a check; a one-second local timer provides a
fallback. This does not promise a fixed queue or model response latency.

The same prefix followed by the standalone word `overloaded` is classified as
`serverOverloaded` without a custom rule when the native error class (such as
`other`) is otherwise unknown and the metadata has no HTTP status. It is not one
of the immediate failures above: it uses that class's ordinary 30/90-second delay
and two-attempt limit. An explicit HTTP status, any other structured class, and
quota, authentication or policy wording in the same metadata keep their own
classification. This check reads the metadata after decoding JSON escapes once,
so an escaped line break, tab or `\uXXXX` letter cannot split or hide that
wording. If a letter or space is still escaped after that decode (nested
encoding), the failure stays unknown.

The latest failed turn, matching owned process, native activity, task claim and
durable delivery receipt are still required. Authentication, quota, approval,
manual interruption, unrelated errors and uncertain delivery are not converted
into these retries. Only sanitized classifications leave the metadata reader.
