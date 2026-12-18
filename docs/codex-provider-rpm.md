# Codex provider RPM

## Behavior

`openai-codex-oauth` provider configuration accepts `rpmLimit`, a non-negative
safe integer. Missing or `0` disables the limiter on an existing account. New
accounts (OAuth, credential scan and the add form) start at `rpmLimit` 200,
`lunaRpmLimit` 180, `nonLunaRpmLimit` 20, `lunaConcurrencyLimit` 5 and
`nonLunaConcurrencyLimit` 2; `concurrencyLimit` defaults to the group sum. Blank
or `0` in the add form means these defaults. Existing accounts are not migrated.
Other provider types do not
show this field. The editor and create form use the existing provider API and
revisioned worker synchronization. Credential manifest hashes include the limit.

The limit covers actual model-send attempts in a rolling 60-second window,
including stream/unary calls, same-account overload/rate-limit/compatibility
retries, and model-based health checks/prewarming. Usage/catalog/OAuth calls are
excluded. Attempts consume a permit before sending and never refund it. This
does not impose a per-second burst limit, and does not guarantee zero upstream
429s or increase upstream account quota.

All client Keys, models and workers share the Redis counter for one
`providerType + UUID`. Duplicate provider entries for the same upstream account
do **not** share a counter. Check account uniqueness before enabling production.

Redis Lua uses server time and atomically expires old entries, checks capacity
and records a unique attempt. Candidate checks do not consume permits; the send
gate remains authoritative after selection races. Window keys expire after 120
seconds of inactivity. Small recovery metadata keys persist independently of
concurrency leases; do not delete these keys during ordinary lease recovery.
Changing limits preserves the current window, including when lowering a limit.

RPM keys use a stable namespace independent of `RUNTIME_DEPLOYMENT_EPOCH`.
`PROVIDER_RPM_NAMESPACE` specifies the complete Redis key prefix; its default is
`aiclient2api:provider-rpm-shared`, derived from the fixed `aiclient2api` runtime
prefix. The keys are:

- `<namespace>:epoch`: recovery deadline (Unix milliseconds).
- `<namespace>:<sha256(providerType:UUID)>:window`: rolling send attempts.
- `<namespace>:<sha256(providerType:UUID)>:last-send`: recovery metadata.

All standalone, selection and weighted-queue Lua checks use this same namespace.
Concurrency leases, queues and other runtime state retain their deployment epoch.
Blue/green or candidate processes with the same namespace therefore count their
combined sends against the same account RPM limit. Keep the namespace identical
across releases; use a distinct value for independent installations sharing Redis.

Runtime synchronization initializes an independent 60-second recovery guard on
the first startup of this stable namespace. Existing guards/windows are not reset
by worker restarts, deployment epoch changes or concurrency lease recovery.
Missing namespace data or loss of a recent window while last-send metadata remains
triggers a full 60-second guard. A guard refusal is local 429; unavailable Redis is
local 503, never per-worker fallback or unlimited admission. A standalone process
without Redis can run with the limit disabled; enabling it fails closed.

The first upgrade from deployment-scoped RPM keys starts with an empty stable
namespace and incurs one 60-second protection period. No old counters are copied.
Subsequent normal releases preserve the window and do not restart protection.
Changing `PROVIDER_RPM_NAMESPACE` or losing Redis data incurs protection again.

## Routing and observability

Exhausted candidates are skipped. A send-time refusal releases its provider
lease and tries another candidate within the existing route. Fixed/restricted
Key rules remain in force. No new queue is introduced, and RPM-rejected UUIDs
stay excluded for the remainder of that request. No switch occurs after visible
stream output. Local refusals do not trigger upstream cooldown or account health
penalties; health checks blocked locally report `skipped`.

For non-streaming Luna requests in the Codex OAuth pool, a legacy send-gate
denial before any model attempt may hand off initial admission at most twice
(subject to the configured credential-switch maximum). Each handoff releases
the previous account slot and selects a different eligible account immediately
within the same model and provider. It keeps the original request deadline,
Key lease, queue priority and no-content protection. No new wait, mixed-provider
fallback or upstream retry is allowed by this admission path. A previous response
binding, a strict-policy denial, RPM recovery, or evidence of an earlier attempt
blocks the handoff. No capacity preserves the RPM 429 and `Retry-After`.
Coordination loss remains a 503.

For these Luna requests the weighted queue also counts unclaimed grants
against the account and Luna headroom when making its next selection. This
covers grants in the same dispatch batch and grants awaiting another worker.
An ineligible queue head keeps its original deadline and position. A grant
that is cancelled or expires before claim does not consume RPM. A claimed
lease can still race another sender, so the atomic send check stays in force.
The 60-second window uses Redis admission time. Network transit can change
the number of requests observed in a receiving server's own 60-second window.

The Luna audit fields `rpmRejections` and `rpmReselections` count denied initial
permits and completed handoffs separately from upstream attempts and retries.
`rpmSelectionOutcome` records the immediate selection separately, preserving
the original Key and provider queue outcomes. These fields survive Luna
summary compaction. Use the original JSONL for exception
details when the SQLite projection contains only a sampled receipt.

Client responses use `PROVIDER_RPM_LIMIT_EXCEEDED`, HTTP 429 and integer-second
`Retry-After`. Responses contain no account email. The provider list/detail API
adds a read-only `rpm` object with `limit`, `used`, `allowed`, `retryAfterMs`,
`nextAvailableAt` (Unix milliseconds), and `recovering`; failures expose an error
instead of inventing a usage count. This runtime object is hidden from editable
provider fields.

Request audit includes `providerRpmRejections` with hashed provider UUID, phase
(`selection` or `send`), code, limit, usage and retry delay. These entries are not
upstream attempts. Count final request outcomes separately from candidate
rejections and upstream attempts. An eventual successful switch can have local
rejection entries and still be a successful business request.

## Verification

The focused Jest tests include real Redis Lua concurrency/window/recovery tests,
mock upstream stream/unary retries, routing restrictions, HTTP errors, provider
API validation/status, configuration synchronization and health-check skipping.

For the real Redis tests set `RPM_TEST_REDIS_PORT` to an **isolated local test
Redis**. The suite uses unique `rpm-test-*` namespaces and deletes only those
namespaces, including their explicit isolated RPM prefix. Never point it at production. Example PowerShell:

```powershell
$env:RPM_TEST_REDIS_PORT = '16389'
npx.cmd --no-install jest --runInBand tests/provider-rpm-redis.integration.test.js
```

## Production release gate

Implementation does not automatically change production configuration. Obtain
the separate production authorization required by the approved plan and project
AGENTS.md before deploying or changing the account limit.

1. Record current app/edge image revisions, provider config revision and worker
   manifest hashes; back up the configuration and matching rollback images.
2. Verify `donerzafer10@gmail.com` maps to exactly one active Codex provider UUID;
   inspect other representations of the account as well. Stop account activation
   if duplicate entries could bypass its intended aggregate limit.
3. Deploy paired app/edge images using the repository's release procedure, with
   RPM disabled. Wait for healthy topology, complete config convergence and at
   least 60 seconds after RPM guard initialization.
4. Set only the verified provider's `rpmLimit` to `180` through the management
   API/editor. Confirm the revised manifest/config reaches every worker and the
   provider status shows `limit: 180` with recovery complete.
5. Observe at least 30 minutes without paid synthetic model probes. Compare final
   successful requests/minute, actual upstream attempt counts in rolling windows,
   upstream 429s, local RPM 429s, client aborts and latency. Verify no rolling
   window exceeds 180 admitted attempts and no routing escape/retry loop occurs.
   Finalized-request audit can lag in-flight attempts, so reconcile after drain.
6. To disable, set `rpmLimit: 0` and verify worker convergence. For a code rollback,
   restore the matched app/edge images and backed-up provider configuration. Do
   not clear Redis counters to make an account appear available.

Current delivery is local implementation and verification; production activation
and the 30-minute observation remain release actions.
