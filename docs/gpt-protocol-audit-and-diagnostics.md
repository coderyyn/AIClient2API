# GPT protocol audit and diagnostics

This branch adds three related capabilities without storing business prompts or opaque turn-state values in the normal request ledger.

## Codex turn state

> **[turn-state-disabled 2026-09-23]** The same-turn Turn-State cache reuse feature has been disabled in source (commented out in place, greppable via `[turn-state-disabled 2026-09-23]`). The `codexTurnStateReuseEnabled` credential flag no longer has any effect. Only transparent relaying remains active: a client-supplied `X-Codex-Turn-State` header is forwarded upstream unchanged, and the upstream response's `X-Codex-Turn-State` header is returned to the client unchanged. Nothing is captured, cached, injected, or audited. The description below is kept for historical reference and recovery.

`X-Codex-Turn-State` is accepted from the client, forwarded upstream, captured from the upstream HTTP response, and returned to the client. Client values are forwarded even when server reuse is disabled.

Set `codexTurnStateReuseEnabled: true` on an individual `openai-codex-oauth` credential to enable server reuse. The cache key includes the caller key hash, credential identity and configuration revision, outbound model, original session, and original turn ID. Requests without both an original session and turn ID are pass-through only. Client and response values may be up to 8 KiB and are still relayed opaquely, but the server cache accepts a value only after a successful upstream response and only when its UTF-8 byte length is exactly 292. Cached values stay in bounded memory for 30 idle minutes and are shared between local workers through non-durable IPC. Their length is observable; their value is never written to request audit records or logs.

## Codex client versions and non-streaming requests

The default outbound identity uses `codex-tui/0.177.3`. The account selects its identity independently of the machine's installed CLI. Fixed accounts retain their configured version. GPT-6.3 Astra requires at least `0.177.0`. A fixed `0.169.0` or `0.175.0` account can still serve compatible models. See [GPT-6.3 support](codex-gpt63-support.md) for model aliases, pricing and limitations.

Legacy accounts use the configured or default identity with `CODEX_CLOAKING_ENABLED` on. With this setting off, a recognized inbound client can supply a compatible set of `User-Agent`, `originator`, `version` and beta headers. Authorization and account identity always come from the selected credential.

For eligible plain-text Chat or Responses requests, the original client's `stream` setting determines whether the no-content policy can run. The internal Codex connection still reads SSE. By default the first attempt has 45 seconds to produce usable content. An eligible pool request can switch to a different account on the same provider and model once if there is an immediate slot and enough time left in the 110-second retry budget. The policy permits at most two upstream sends in total. Strict retry policy blocks this switch. Streaming requests, tools, stateful continuations and multimodal inputs are excluded. After usable output or a client cancellation the gateway does not replay the request.

## GPT request records

The request-audit plugin continues to write its JSONL ledger and also projects GPT request metadata into `configs/request-audit/gpt-requests.sqlite` when the native SQLite binding is available. The SQLite projection is retained for seven days and supports cursor pagination.

New schema v6 events persist the final billing model and the per-request USD estimate from the shared `api-potluck/pricing.json` catalog. They also distinguish upstream response-header timing from `clientFirstOutputMs`, the first actual downstream response payload. Legacy records are not repriced at read time.

- `GET /api/request-audit/requests`
- `GET /api/request-audit/requests/:requestId`

Filters include `since`, `until`, `keyHash`, `credential`, `provider`, `model`, `outcome`, and `modelMismatch=true`. A record distinguishes the client-requested, planned, final outbound, and upstream-reported models. Every real upstream attempt has an ID, credential hash, timing, effective reasoning effort and service tier, HTTP result, and upstream-reported model. Missing upstream model evidence remains `null`/unknown.

## GPT diagnostics

The standalone GPT diagnostics page and its audit navigation entry have been removed. The existing usage-query quality checks are unchanged; no new entry is added there. Authenticated administrators can still use the APIs below to create and cancel tasks and read historical runs. Each run accepts up to ten enabled GPT/OpenAI credentials. Each credential is tested against `gpt-6-astra`, `gpt-6-sol`, and `gpt-6-luna` without falling back to another credential. These diagnostics do not establish GPT-6.3 access.

- `POST /api/gpt-diagnostics/runs`
- `GET /api/gpt-diagnostics/runs`
- `GET /api/gpt-diagnostics/runs/:runId`
- `POST /api/gpt-diagnostics/runs/:runId/cancel`
- `GET /api/gpt-diagnostics/capabilities`

New runs use `gpt-diagnostics-v4` and ModelTrace. The planner budgets three challenges per model, or nine probes per credential. Its estimate of 8,192 output tokens per probe is not an enforceable spending limit. OAuth conversion can remove the output limit, and adapter retries can add sends. Use a separately bounded test for a fixed request or cost budget. Completed legacy records remain readable without migration.

ModelTrace uses a bundled, SHA-256-verified candidate bank pinned to commit `df3a0f9d3e054c0dc02d6d586686db8daf8fa7c8`, which includes GPT-6 Sol and Luna. A valid versioned cache is reused; a missing or invalid cache falls back to the bundled bank, with the pinned upstream URL as a final fallback. Its probability is labeled as closed-set attribution, not identity proof. Empty output, upstream model mismatch, and the community `518n-2` reasoning-token pattern are shown as separate passive signals and never change credential health.

The job and each probe run independently of the HTTP request that created the job. Returning HTTP 202 leaves the background work running. Cancelling a run prevents queued probes from sending and signals active requests and retry waits to stop. The audit records explicit cancellation as 499 and probe timeouts as 504, preserving actual upstream HTTP errors. A cancellation cannot refund a request already accepted upstream.

Diagnostic outputs and legacy artifacts are retained for 35 days under `configs/gpt-diagnostics`. Restarting marks queued or running jobs as interrupted. The UI refreshes every five seconds while visible and preserves existing results, expanded evidence and unsent input when a refresh fails. New results record the credential name and channel. Older records can fall back to the credential UUID.
