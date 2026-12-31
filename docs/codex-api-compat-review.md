# codex-api-compat reuse review

Reviewed on 2026-10-25: [Lester0504/codex-api-compat](https://github.com/Lester0504/codex-api-compat), commit `fce8f0217307638a603a1c4db3a5cb38255edc5f` (2026-10-17). It is an independent MIT project using Node.js 22+ with no third-party dependencies. Its 20 local tests passed. Those tests use loopback mock servers; they do not establish coverage of a particular provider or existing chat.

The project does address Azure replay identities and transient rate-limit/high-demand failures. Its broad sanitizer removes `previous_response_id`, encrypted-reasoning include flags, all nested `id` and `encrypted_content` fields beneath `input`, and all nested `item_reference` array entries. This differs from CLI Link's verified inline-item-ID filter.

| Component | Reuse assessment |
| --- | --- |
| Inline history ID cleanup | Applicable, but retain the narrow type-aware implementation already tested against real AG failures. |
| Recursive deletion of IDs/ciphertext/references | Do not adopt wholesale. A local comparison confirms removal of a nested tool schema's `properties.id` while `required: ["id"]` remains, and removal of the only payload of opaque compaction. Tool `call_id` and IDs inside argument/output strings are preserved by upstream; do not misstate this as deletion of all tool links. |
| Invalid ciphertext handling | Use the separate, exact-error, once-only reasoning-cache fallback after a demonstrated failure. Healthy requests should retain encrypted reasoning. |
| SSE event parsing and output boundary | Useful reference: complete event framing, CRLF/fragmentation, checking only error envelopes, and no replay after output. CLI Link already has tested SSE forwarding/observation; extend it only for a concrete gap. |
| Retry-After and heartbeat | Potentially reusable when transport retries are explicitly enabled, with existing cancellation/deadline/attempt accounting. |
| Default three-second unlimited retries | Do not import as a default. They can hide quota/authentication/other failures from the existing recovery controller or stack with its retries. |
| Numeric error-code normalization | Keep as a candidate for a separately reproduced schema issue; no need to alter all successful responses for the current bug. |
| Standalone proxy process | Technically easy to run, but wholesale embedding duplicates CLI Link's existing relay, authorization, logs, lifecycle and routing controls. |

Prefer selective adaptation within the existing provider-level relay. The MIT notice must accompany any copied code; this review and the independently implemented narrow filter do not vendor upstream code. Retain CLI Link's local access controls, credential passthrough, fixed trusted upstream, bounded metadata logs and original-history protection.

The existing CLI `new_session` category contains both Azure resource mismatch and three equivalent encrypted-content error forms. The former has a verified ID-only fix; the recovered ciphertext counterexample requires giving up the invalid reasoning cache. Generic HTTP 400, `previous_response_id`/reference-only state, opaque compaction, token limits, quota, network errors and authentication are not interchangeable with either case. No index-repair operation has been shown necessary by these tests.
