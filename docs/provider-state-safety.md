# Provider state, cutover and compatible rollback

Use the regular single-writer deployment procedure. The existing provider file remains authoritative for scheduling. The usage ledger, its schema, and the business event protocol stay unchanged. Provider scheduling counts cannot be used to reconstruct charges.

## Protected startup

With `RUNTIME_MULTI_WORKER_ENABLED=true`, the control process calls `admitProviderFile` under the provider-file lock. Start the primary only after gating ingress, pausing management and OAuth writes, and stopping the previous writer. Candidates must have an isolated configuration snapshot, independent coordination, and the native monitor candidate flag. Never point a candidate at the live provider file.

- Back up the exact provider file and its companion `provider_pools.json.runtime-v1.json` together. On a pristine legacy installation this companion is absent. Preserve business ledgers, WAL files, projection state and spool data in place. Never overwrite newer consumption with a snapshot.
- On first use, only control may initialize a complete legacy file. It preserves saved counters, health and per-account policy. A private companion records the source and target SHA-256 values in a preparing phase. Control atomically replaces the configuration, reads it back, validates the checkpoint and sets the companion active. Execution processes wait for the active marker. An interruption accepts only the exact saved source or prepared target.
- Subsequent starts validate complete per-account metadata, displayed counts and causal health. Mixed legacy and protected entries, lost metadata with an active marker and unreadable files block startup. The hashes describe initial adoption. They cannot detect a rollback of an entire valid pair or the simultaneous loss of both items. Protect the pair using the existing deployment lock and backups.
- The optional external verifier is a separate helper for authenticated records. The running server has no external signing prerequisite. Neither the local adoption receipt nor a clean exit proves that an older writer recorded its last in-memory change. Before the first changeover, drain in-flight work, verify three fresh zero-backlog and zero-spool samples, and compare the old file and ledger after stop. Record any unrecoverable scheduling tail as unknown.
- First adoption keeps existing UUID-scoped Redis limits. Policy edits keep the current generation. Reauthorization, archive, restore, explicit health reset and deletion require the affected accounts to have no live lease, refresh or pending state on the whole fleet. A busy target returns a conflict. A verified change of principal retains static limits, egress policy and consumed scheduling count, but starts fresh health and quota state. Same-principal refresh retains restrictions. Changing a live UUID would detach capacity and quota ownership and returns HTTP 409. Use the credential reauthorization path for a new binding.

## Durable close

Master first quiesces producers, closes proxy ingress, waits for execution workers and retains control IPC. A worker stops monitor admission/cancels sends, stops health/heartbeat/refresh/probe scheduling, waits active handlers and producer work, drains hook transport and actively sends cumulative provider events. It waits for the same incarnation's durable ACK. Control keeps active atomic writes visible in `providerState.pendingTypes`, verifies a complete readback, and only then acknowledges the exact saved snapshot. Changes during an await remain pending for the next batch.

Malformed checkpoints, events, snapshots and ACKs are rejected before merge. Contributions are nonnegative safe integers, cumulative sequences cannot roll back consumption, recovery cannot name an unobserved future frontier, and recovery envelopes carry cumulative source evidence. A local pending contribution cannot be cleared by a future fabricated ACK or one lacking its cumulative usage. Initial and rotated metadata include the complete health register before any save. Lost ACK, disconnect, failed/unknown Redis work, atomic write error or timeout cannot produce successful shutdown. Failure latches survive an eventual later write.

Protected targets must also have matching displayed count and projected causal health. A legacy scalar reset or divergent health display is rejected without altering an inconsistent target. Cold-start counter/health import and quota-only automatic health repair remain confined to standalone mode; protected initialization cannot use those paths to infer continuity.

Master retains terminal snapshots and per-instance shutdown receipts. Missing receipt, nonzero code, signal, disconnect and timeout are machine-visible failures, including after a slot is removed. Normal exit is not inferred by deleting a worker's metrics. Hook batcher/projector explicit drain failures propagate. TLS sidecar shutdown follows cancellation/drain attempts; timeout still exits unsuccessfully and is not a complete-drain certificate.

## Fleet evidence and monitor

Runtime samples include worker role/slot, a master-bound boot, epoch, monotonic sample sequence, wall time and monotonic time. Readiness compares complete per-type policy digests (including identities/generations), key configuration epoch/revision and Redis boot, not just the largest provider revision. Three rounds must advance for every process. Missing/restarted/stale/future processes cannot be zero samples. The master checks raw event source against the source announced by the current process.

Redis recovery uses a master instance, revisioned exact slot roster and per-slot owner/time evidence. An older roster, invalid owner or a second master in the same epoch is rejected while the ownership heartbeat is live. It expires after 20 seconds of silence. A cold restart can reacquire the same epoch without clearing existing quotas, RPM history or leases. An expired/reacquired model-probe owner cannot commit recovery: owner validation is inside the cooldown CAS. Known failures/uncertain releases remain visible to drain.

Native monitoring checks this fleet evidence before send, rejects incomplete/future watermark collections before storage, and invalidates coverage on missing or conflicting attempt identifiers, attribution, completion time or token counts. These are private monitoring annotations, not edits to accounting or the permanent ledger. Parallel preclaim/worker failure cancels peers and awaits every task before marking a window `failed_unknown`; running cannot clear while a peer remains active. Unknown lease release latches stop admission and fail shutdown. Existing shared RPM admission and no-refund semantics remain unchanged.

## Two source sets

The primary source exports both capabilities as `true` in `src/runtime/application-capabilities.js`. The offline recovery source is a complete independent source snapshot with the same safety/ACK/stop protocol; only those two constants are `false`. It is not a runtime configuration profile.

Recovery rejects new dynamic official catalog qualification at entry, cached-grant use and final send. Native monitor startup/tick/direct late transport are also blocked, regardless of old enable files or switches. Explicit official direct routing and historical static Luna fallback when OAuth is unavailable remain intact. Luna/Spark gain no new dynamic fallback, and terminal queue decisions remain terminal. Pricing, shared RPM and scheduling weights are not changed by the recovery difference.

For a rollback after adoption, stop and verify the current writer and reuse its current files with the compatible recovery build. An old binary cannot safely resume the new state protocol. Pause the server monitor before handoff and verify quiet status. Verify the app and edge revisions, four fresh worker samples, provider and key convergence, usage continuity and zero backlog before restoring ingress. The isolated continuity test covers old count 7, primary 9, recovery 12, a second recovery start 15 and primary return 15. It makes no claim about unrecorded legacy activity.

## Queue and delivery checks

Local and shared negative availability snapshots expire by the next known model recovery. Re-check the original absolute deadline after waits, discovery and asynchronous acquisition. A late lease is released by its original owner, with no RPM refund and no escalation into paid fallback. Tests cover an 80 ms recovery inside a 220 ms budget, exact expiry, an oversleep, a late lease and real Redis contention.

Run the focused state, IPC, admission, shutdown and Redis tests on the candidate. Start one control and three execution workers, exercise management changes and a loopback completion, then repeat cold startup and inspect the terminal receipts. Independently validate both capability variants before using the recovery image. Version and acceptance evidence belong to each deployment record.
