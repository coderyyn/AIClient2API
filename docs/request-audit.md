# Request Audit Observability

`request-audit` adds privacy-safe per-request JSONL audit events for future key/time-window investigations.

## Persisted Data

- request id, timestamp, Beijing date/hour
- potluck key hash and short display prefix, not the full key
- provider, account UUID, sanitized account display
- model, stream flag, outcome/status
- usage: prompt, cached, completion, reasoning, total, cache hit ratio
- approximate context breakdown: instructions, tools, conversation, attachments, metadata, cached input

## Compact local 429 records

`REQUEST_AUDIT_COMPACT_LOCAL_429` defaults to `false`. Deploy compatible readers before enabling it on the audit writers. The JSONL ledger and GPT SQLite projection keep the request and event IDs, original status, Key identity, model, token and cost fields for every eligible rejection. The detail drawer labels these records. A deterministic SHA-256 bucket retains about 1% of complete events across restarts. Rate statistics count the individual records directly.

The rule applies to completed, locally rejected HTTP 429 events with explicit empty attempts, complete capture and zero usage and costs. Upstream evidence, contradictory fields and unrecognized schemas keep the complete record. Switching the flag off restores complete writes for future events. Previously compacted events remain readable.

## Historical conversion and verification

### Optional SQLite retention for Luna

`GPT_REQUEST_AUDIT_LUNA_RETENTION_ENABLED` defaults to `false`. When enabled, the
writer uses the client-requested model and the existing Luna routing aliases.
Ordinary Luna rows and exception receipts expire after 24 hours in the periodic
cleanup. Other models and unknown model names use the configured GPT retention
window (seven days by default). JSONL remains available for its configured lifetime.

The writer retains three detailed exceptions per UTC hour and reason through the
GPT retention window. Additional exceptions keep a recent receipt with billing
dimensions. The authenticated `GET /api/request-audit/luna-exceptions` returns
counts for every distinct exception event and the number of samples. Its optional
`since` (inclusive) and `until` (exclusive) parameters accept UTC ISO timestamps.
`backfillComplete` indicates whether existing rows have been classified. The
normal SQLite summary describes the retained rows. Use the ledger for historical
accounting across expiration.

Cleanup uses resumable batches of 128 and recycles SQLite pages. Disabling the
switch stops the Luna policy for future writes. Recover expired detail from the
original JSONL within its retention window. For a closed-day rehearsal, run
`node scripts/ops/replay-compact-audit.mjs /snapshot/gpt-requests.sqlite YYYY-MM-DD --luna-retention`.
This writes the rehearsal projections in memory and opens the source read-only.

### Replay and rebuild commands

Run the following on the verification host using the application's Node runtime and dependencies. The replay prints aggregate numbers and compares the existing ledger aggregation for each minute of a closed Shanghai business day.

```sh
node scripts/ops/replay-compact-audit.mjs /snapshot/gpt-requests.sqlite YYYY-MM-DD
node scripts/ops/audit-storage.mjs usage /snapshot/usage-events.sqlite
node scripts/ops/audit-storage.mjs rebuild /snapshot/gpt-requests.sqlite /isolated-storage
```

Use a consistent, checkpointed, offline SQLite snapshot for the rebuild. Budget two source-file sizes at the destination for construction and index work, in addition to the source and retained rollback copy. The tool creates a unique directory and publishes `verified.sqlite` after checking application schema, each table row, attempt associations, SQLite sequences, foreign keys and database integrity. Results include elapsed time, converted rows and file bytes. An interrupted run leaves an unpublished candidate. Original compressed JSONL archives keep their existing retention policy.

**Maintenance handoff.** Rehearse against a production-sized isolated copy, including the measured time to restore the original service. For a fresh rebuild during the window, the entire rehearsal plus rollback reserve must fit within 300 seconds. A prebuilt candidate requires a separately verified catch-up of every committed insert, update and deletion in every audit/GLM table up to the final writer boundary. A request timestamp alone cannot identify that boundary.

1. After production authorization, gate ingress and management writes. Enumerate all containers and host processes with writable handles to the main database and its WAL. Drain in-flight requests, the audit queue, hook spool and persistence backlog. Stop the writers and verify the main, WAL and SHM files have no remaining open writers.
2. Retain a consistent rollback set including SQLite sidecars as applicable. Install the verified final database with the original ownership, permissions and mount paths. Keep old and new WAL/SHM files with their respective database. Verify latest records, compact and full detail lookups, GLM totals, health and worker convergence before reopening ingress.
3. Abort in time to reopen the original service within the five-minute window if any gate fails. After traffic resumes, a rollback must first gate and drain again and preserve/reconcile every post-switch commit. A blind file replacement loses those commits.
4. For 24 hours after an authorized cutover, compare audit growth, counts by Key/minute/reason, write errors, projection backlog and disk headroom against the pre-change baseline.

## Query Examples

```text
/api/request-audit/summary?keyHash=sha256:<hash>&since=2026-06-23T17:05:00+08:00&until=2026-06-23T17:25:00+08:00
/api/request-audit/requests?keyHash=sha256:<hash>&since=2026-06-23T17:05:00+08:00&until=2026-06-23T17:25:00+08:00
```

The static report page is available at `request-audit.html`. It is a Chinese-first audit dashboard with:

- summary metrics for request count, prompt tokens, cached tokens, cache hit ratio, completion tokens, and total tokens
- approximate context section proportions similar to Cursor-style token category views
- per-request rows that can expand into a single-request token breakdown
- clear privacy copy that reminds operators raw prompts, full keys, tokens, cookies, and raw images are not persisted

## Accuracy Boundary

OpenAI-compatible usage fields are exact when returned by upstream. Context categories are estimates from request structure and are calibrated to real prompt tokens when available; they are intended to approximate Cursor-style context usage, not to reproduce Codex/Cursor internal source labels exactly.

## Privacy Boundary

Do not store raw prompts, raw images, full API keys, bearer tokens, OAuth tokens, cookies, browser auth state, or full emails. Audit files live under `configs/request-audit/` with a 24 hour default retention. Production deployments that need 35-day requestId replay for usage-stat recompute can set `REQUEST_AUDIT_RETENTION_HOURS=840`; see `docs/usage-ledger.md`.

`ai-monitor` is useful for short-lived protocol conversion debugging because it logs before/after request and response payloads through the normal logger. It currently uses `log-sanitizer`, so image/base64 payloads and oversized strings are summarized instead of being treated as a full raw prompt archive. If raw prompts are ever needed for a specific incident, implement that as a separate explicit danger-mode switch with short retention, isolated access, and a cleanup workflow rather than enabling it by default in `request-audit`.
