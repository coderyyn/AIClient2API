# Official model catalogs in the authorized GPT mixed pool

Codex remains the first choice. Existing static allowlists retain their routing semantics, with explicit `notSupportedModels` denials taking precedence for both the requested name and its base name. Editing `supportedModels`, including `addSupportedModels`, no longer clears those denials. Sending an explicit empty `notSupportedModels` array still deliberately removes them.

Only the existing authenticated mixed-pool route may request supplemental official eligibility. Fixed/restricted routes, an explicit official-direct entry, image routes and tool requests do not gain this capability. Luna and Spark aliases cannot gain paid eligibility from a dynamic directory. Luna's static fallback when no OAuth candidate exists remains available. A terminal queue-full/deadline error cannot enter paid fallback.

Supplemental eligibility requires all of the following:

- A native `openaiResponses-custom` credential using the canonical OpenAI endpoint and its effective, verified proxy identity. Remapped adapters and compatible endpoints receive no new privilege.
- The requested GPT text base name in that credential's original `/v1/models` response. The transport is shared with strict official-direct discovery; UI aggregation and configured compatible models are never used as proof.
- An exact price or explicit price alias in the shared `src/plugins/api-potluck/pricing.json`, and an explicit valid speed multiplier when requested. Average estimates and unknown speed modes cannot authorize a send.
- Normal health, quota/recovery, capacity, limits, affinity and caller authorization checks. Directory proof bypasses only the two configured-model filters for that request and credential.

Raw directories use a five-second cache scoped to effective credentials, generation and proxy identity. Concurrent requests coalesce, the cache holds at most 128 entries, and at most four raw directory requests run concurrently. A selection has a bounded discovery window. Failure or expiry removes supplemental eligibility. Results are never written into an account's allowlist.

GPT-6.3 Astra Fast requires visibility of `gpt-6.3-astra`, the reviewed two-times multiplier, and sends `model=gpt-6.3-astra` with `service_tier=priority`. Base-name requests with explicit priority use the same price requirement. GPT-6.3 Ultrafast is rejected. New dynamic Ultrafast variants are not inferred from directory names.

At entry and immediately before a supplemental send, verify plain text, the original time budget, credential, provider generation, endpoint, proxy, catalog, pricing, quota and caller authorization. Tool results, media, incomplete eligibility and terminal queue outcomes cannot create a paid attempt. Supplemental requests have a single send. Redirects, adapter retries and credential switches are disabled. Caller cancellation propagates to unary and streaming transport. A timeout after dispatch is an unknown upstream outcome and never justifies another paid send.

Pricing uses the trusted server-side catalog selection and the confirmed provider. The local cost estimate and projected usage use the same resolved model and service tier. An explicit base request served at priority is priced as priority. A confirmed downgrade to default uses the base price. Discovery is unmetered model listing and does not create a generation attempt.

The separately prepared offline recovery source compiles `DYNAMIC_OFFICIAL_CATALOG_ENABLED=false`. It rejects supplemental eligibility at discovery, cached capability use and final send, regardless of old switches or cached entries. Historical static Luna fallback and explicit official direct routing retain their existing checks. It does not dynamically expand Luna/Spark fallback or bypass terminal queue decisions. Both source sets share the state and shutdown protocol; see `provider-state-safety.md`.

`tests/gpt-mixed-catalog.test.js` uses a short-lived loopback upstream behind a synthetic Axios transport to exercise actual native adapter sends. It covers normal/Fast/priority, catalog failure and account separation, denials, Codex priority, terminal queues, expiry, credential/proxy changes and revocation before dispatch. Existing mixed-routing, explicit-direct, quota and pricing suites remain the related regression gates. No production catalog or model call is required by these tests.
