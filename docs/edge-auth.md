# Edge auth deployment

This repository contains a small, independent Node service for NGINX
`auth_request` integration. It is intentionally separate from the main API
workers so disabled or unknown API keys can be rejected before provider,
quota, proxy, and model-routing code runs.

## Phase-one behavior

- Active keys use a configurable high RPM ceiling (default `100000/minute`).
- Disabled, revoked, expired, unknown, malformed, and missing keys are rejected.
- IP RPM is measured in Redis, but enforcement is disabled by default.
- Redis failure uses a bounded local fail-open guard (`120/minute` by default).
- Provider concurrency remains separate. A verified active Edge lease replaces the application key concurrency limiter; unverified headers never bypass it.

## Edge admission leases

`GET /authorize` never waits for capacity. Its total Redis budget is
`EDGE_AUTH_AUTHORIZE_BUDGET_MS` (400ms by default), below the existing NGINX
500ms auth subrequest timeout. Every Redis operation receives the smaller of
the remaining budget and `EDGE_AUTH_REDIS_TIMEOUT_MS` (250ms). The edge Redis
client connection timeout is 300ms and is also covered by the call budget.
Redis transport errors or exhausted budget use the bounded local fail-open
guard; capacity exhaustion is 429 and unknown internal failures are 503.
If an acquisition times out, its result is uncertain: no compensating Redis
write is attempted. Unclaimed-grace reaping on subsequent acquire/await calls
and lease hash TTL/sorted-set expiry scores bound that possible extra reservation. This may temporarily reduce available capacity.
An entirely unreachable edge-auth service remains NGINX 503 (fail-closed).

The authorization response carries server-generated `X-Edge-Request-ID`,
`X-Edge-Key-Hash`, `X-Edge-Lease-ID` and `X-Edge-Lease-Mode`:

- `enforce`: Redis has reserved an active slot. The API verifies
  `/status?keyHash=...&leaseId=...&requestId=...` and claims it atomically.
- `queued`: Redis has reserved a waiting slot. The API calls
  `POST /await {keyHash, leaseId, requestId}` before dispatching any business
  handler, even when `EDGE_ADMISSION_REQUIRED=false` (track-only).
- `fail-open`: an instance-local lease with the same verification, renewal and
  release lifecycle. It does not represent a Redis slot.
- `disabled`: no Edge concurrency lease; application limits apply. This includes
  non-protected requests, which still undergo normal key-state and RPM checks.

The edge authorizer and API share route normalization and protection rules.
Edge-auth checks `X-Edge-Original-URI` (without query parameters) and optionally
`X-Edge-Original-Method`. The repository NGINX location template now forwards
`X-Edge-Original-Method $request_method`; this is an optional enhancement. Older
NGINX snippets use path-only protection, so e.g. GET on a generation path can
receive a lease that expires unclaimed. This change does not modify production.

Every active or waiting authorization is initially in the per-key `unclaimed`
sorted set. `EDGE_ADMISSION_CLAIM_GRACE_MS` defaults to 5000ms. Each `/await` tick
heartbeats its waiting lease; promotion restarts the claim grace. An active
`/await` response or a `/status` validation with matching keyHash **and requestId**
atomically removes the entry, claiming the lease. Status reads without requestId
never claim. Acquire and promote-and-check atomically reap entries strictly past
this deadline: remove all active/waiting/global-waiting membership, delete the
lease and its matching request mapping, and refund reserved RPM at most once.
Reaping is driven by those calls, not a background timer; TTL remains a fallback.
`unclaimedReaped` counts successful reaps. A waiting client must reach `/await`
and keep polling within the claim grace, independently of its queue deadline.

Operational assumption: the application must claim within the grace. If an
application worker stalls longer than `EDGE_ADMISSION_CLAIM_GRACE_MS` (event-loop
block, long GC, host pause) between authorization and claim, or between `/await`
heartbeats, a legitimate request is reaped and then rejected with
`lease_invalid`; an acquired lease validated after its grace is also reported
invalid even if nothing reaped it yet. Raise the grace if such stalls are
expected. In normal operation `unclaimedReaped` should stay near zero, so a
sustained non-zero rate is an alert signal: either applications are stalling,
an application without claim support is deployed (mixed-version rollout in the
wrong order silently removes enforcement), or `EDGE_ADMISSION_ENABLED` is off.

`/await` checks stored key/request ownership, atomically promotes eligible
waiting leases using the **current** policy limit, and returns
`{ok:true,status:"active",keyHash,requestId,leaseId,leaseTtlMs}`. Any edge-auth
instance can advance the queue; there is no shared background promotion poller.
`EDGE_ADMISSION_POLL_MS` defaults to 50ms with small jitter. Ordering is by
queue deadline, not strict FIFO; new arrivals can acquire a newly empty slot.
The deadline starts at authorization, is capped at 300000ms, and cannot be
extended by waiting metadata's extra 30s grace TTL. This grace lets `/await`
distinguish an expired queue deadline from a missing lease. Expired waits return
429 `EDGE_ADMISSION_QUEUE_TIMEOUT` with `Retry-After: 1`, atomically remove the
reservation and refund the original key RPM bucket at most once. Client
cancellation also finalizes/refunds. Redis failure during `/await` returns 503
`edge_admission_unavailable`, logs an event and attempts cleanup; it never
changes into fail-open. TTL bounds cleanup when Redis remains unavailable.
If the key policy disappears during waiting, `/await` finalizes/refunds the lease
and returns 403 `policy_missing`, which the API also maps to 403. Disabled,
revoked or expired policies similarly finalize/refund and return 403 with that
state; absent policies never become unlimited concurrency.

The API installs runtime/audit and finish/close cleanup before verification or
waiting. It does not attach body readers during the wait. With the deployed
`proxy_request_buffering off`, Node/socket buffers exert backpressure on large
uploads; the full body is not buffered by the admission code. Body-size checks
still run in the business handler after admission. This is covered by handler
unit tests for no body reads before rejection; a full large-upload NGINX test
is a separate deployment validation. When a large request body is left unread,
Node may not emit close/aborted promptly after the client disconnects. Such a dead
request can keep its queue position until promotion or queue timeout; if its
`/await` continues polling, its waiting heartbeat also continues. After promotion,
claim grace reaps the lease if no application claims it; if the application has
already claimed it before detecting disconnect, response cleanup/renewal/lease
TTL provide the normal lifecycle fallback. This does not guarantee immediate
cancellation or immediate slot recovery for unread uploads.

Only verified active leases (including valid fail-open leases) bypass the
application key limiter. In track-only mode (`EDGE_ADMISSION_REQUIRED!=true`),
failed **non-queued** lease verification does not reject the request: no verified
lease enters request context, so the application limiter applies, and the original
lease still gets cleanup. Queued leases always wait; timeout/unavailability and
policy/identity rejections still reject the queued request in track-only mode. Protected routes include trailing slashes, provider
prefixes and the dispatcher's embedded Gemini paths/suffixes. The API uses a
305s `/await` timeout bound and binds it to client disconnect; short `/status`,
`/release` and `/renew` calls have 2s timeouts and parse the returned `ok`.
A disconnected wait is audited as 499 only when Node detects the disconnect. Rejected leases still have cleanup
ownership, and rejection never dispatches business work.

Active leases expire after `EDGE_AUTH_LEASE_TTL_MS` (120s by default), renew
at most every 30s (sooner for shorter TTL), and release at response completion.
Renew calls never overlap. Failed renewals beyond the lease TTL record
`edge_lease_lost` and an `edgeLeaseLost` runtime stage count; the ongoing stream
continues as an explicit degraded state. Release/cancel is atomic and
idempotent, checks stored ownership, and deletes the request mapping only if
it still points to that lease. Finalization retains an ownership tombstone for
30s; repeat `/release` within that window returns `{ok:true,alreadyFinalized:true}`
without increasing edge-auth or application release-failure metrics. After the
tombstone expires, a missing lease is no longer distinguishable from an unknown
lease. The application retries release up to three attempts with 100ms/300ms
backoff and a 2s timeout on each call; only exhaustion records `edgeReleaseFailures`.
Normal active completion never refunds RPM.
Request mapping keys now include both key hash and server request ID; active
and waiting sorted-set names are unchanged for compatibility. Old mappings
expire naturally.

Fail-open capacity is **per key, per edge-auth instance**. An explicitly set
`EDGE_AUTH_FAIL_OPEN_MAX_IN_FLIGHT` overrides it; otherwise it uses positive
`edgeAdmissionConcurrencyLimit`, then `concurrencyLimit`, then 1. Leases carry
an expiry, renew locally, and expire in periodic cleanup. A lease releases its
stored key's counter once only; `/status` returns stored identity. Multiple
edge-auth instances do not share this local cap. Metrics expose total
`failOpenInFlight`, `failOpenKeyCount`, queued/promoted/queueTimeout/cancelled,
awaitUnavailable, unclaimedReaped, renewal leaseLost, releaseFailures, and cumulative/max wait
milliseconds through `/status`.

The API trusts Edge headers only when `EDGE_ADMISSION_ENABLED=true`;
`EDGE_ADMISSION_REQUIRED=true` rejects missing leases for enforced keys.
Enforcement therefore requires application `EDGE_ADMISSION_ENABLED=true` on all
workers: when disabled the application does not claim leases, which are reaped
after claim grace on subsequent acquire/await calls (or TTL expiration).
The deployment must ensure external clients cannot bypass trusted NGINX or
spoof its overwritten headers by connecting directly to the API/edge-auth
internal endpoints. Verify network exposure during deployment.

Production NGINX is unchanged by this application correction. Its `/v1/`
600s read timeout is an **idle** timeout, not a total request deadline. For a
non-streaming request, remaining queue wait plus time until first response
byte must remain below 600s. Queue wait alone is bounded to 300s.

## Queue protocol release and rollback

Deploy **all application workers first**, then edge-auth from the same commit.
A new application works with old edge-auth because the old service never
emits `queued`. Legacy fail-open status responses omit request identity; the new
application additionally verifies the key embedded in their generated lease ID
before accepting that legacy format. An old application must not receive new
queued leases. An older application that does not send requestId to `/status`
will not claim new leases, so their grace reaping also removes enforcement.
Keep the normal paired-release, policy-convergence and ingress checks.
Before rollback, set affected keys' queue limits to 0, let existing waiting
requests finish, then roll back edge-auth, and finally the application. Keep
rollback images and verify the waiting count before each cutover. Preserve
`EDGE_ADMISSION_ENABLED=true`; rolling back to an application without claim
support while leaving new edge-auth active allows leases to be reaped after grace. These are
release instructions, not actions performed by the source change.

## Go-live checklist

1. Deploy every API worker first, then the edge-auth image from the same commit (see queue protocol release order above).
2. Replace the deployed `edge-auth-api-directives.conf` with the contents of
   `docker/nginx-edge-auth-api-location.conf` followed by exactly one of
   `docker/nginx-edge-auth-api-observe.conf` (dry-run) or
   `docker/nginx-edge-auth-api-enforce.conf` (rejecting), so the lease headers
   reach the upstream; without this step `edgeAdmissionMode=enforce` keys are
   enforced nowhere. The two add-ons are mutually exclusive because nginx allows
   `limit_req_dry_run` only once per context.
3. Point the API container at the edge-auth service with
   `EDGE_AUTH_INTERNAL_URL=http://edge-auth:18081`; the default
   `http://127.0.0.1:18081` resolves to the API container itself.
4. Set `EDGE_ADMISSION_ENABLED=true`, and only after confirming that leases
   actually arrive, `EDGE_ADMISSION_REQUIRED=true`, together with a deliberate
   `EDGE_AUTH_DEFAULT_KEY_CONCURRENCY`. Enabling `REQUIRED` before the Nginx
   snippet is live rejects every protected request.

## Local smoke test

```powershell
$env:REDIS_URL = 'redis://127.0.0.1:6379/0'
$env:EDGE_AUTH_POLICY_FILE = 'configs/api-potluck-keys.json'
node src/edge-auth/server.js
```

The service listens on `127.0.0.1:18081` by default. `GET /authorize` returns
204 for allowed requests, 401 for missing/unknown keys, and 403 for disabled
keys. Rate/admission rejections are internally encoded as 403 with
`X-Edge-Response-Status: 429`: `auth_request` only accepts 2xx/401/403.
The public NGINX boundary must restore these marked responses to HTTP 429.
`GET /health` returns 200.

## NGINX wiring

Include the `limit_req_zone` and `map` directives from
`docker/nginx-edge-auth.conf` inside the `http {}` block. Include the
complete `docker/nginx-edge-auth-location.conf` (both `/_edge_auth` and
`@edge_auth_denied`) inside each TLS/plain HTTP `server {}` block.
Add these directives to the API locations that should be protected:

Include `docker/nginx-edge-auth-api-location.conf` in each protected API
location. It captures the trusted subrequest's rate marker and redirects local
403s to the internal handler. Only the exact marker `429` becomes a public
429 JSON response; ordinary permission failures remain 403, and invalid keys
remain 401. Client-supplied markers are ignored. `proxy_intercept_errors off`
keeps model-service responses (including 403/429/503) unchanged, and the
internal rate marker is hidden from proxied responses.

Append exactly one of the observe/enforce IP add-ons after the API snippet.
NGINX's own IP rejections remain 429. The restored edge response is:

```json
{"error":{"type":"rate_limit_error","code":"rate_limited","message":"Too many requests. Please retry later."}}
```

No fixed `Retry-After` is added: the internal protocol does not provide a
reliable recovery time. Clients should use bounded backoff with jitter.

`limit_req_dry_run on` means the IP rule records would-be rejections without
blocking. Remove `limit_req_dry_run on` only after selecting an IP policy.

The subrequest forwards Bearer, `x-api-key`, `x-goog-api-key`, and the current
`?key=`/`?api_key=` query values. It also forwards the trusted NGINX
`$remote_addr` as `X-Edge-Client-IP`; do not trust a client-supplied forwarded
IP header in edge-auth.

## Error-semantics rollout and rollback

After explicit production authorization, back up the active snippets and
replace the **server-level location snippet and API directives together**.
Apply the same wiring to all protected locations on domain and public-port
ingresses, including every HTTP/TLS server. Replacing API directives alone
fails `nginx -t` because the named handler would be missing. Check for local
`error_page` overrides when reviewing the effective configuration.
Run `nginx -t` before a graceful reload; if validation fails, restore the
backups without reloading. Retain the backups for rollback and validate again
before reloading a restored configuration. This correction requires no
edge-auth restart or changes to key status, limits or Redis data.

The separate application correction preserves capacity rejections through
provider/model fallback: successful fallback still wins; after all permitted
attempts fail, quota errors take priority over concurrency errors, then other
429s. Capacity failures use HTTP 429 / `PROVIDER_CONCURRENCY_EXHAUSTED` rather
than turning into `PROVIDER_CREDENTIALS_UNAVAILABLE` 503. Truly unavailable
credentials still return 503, and non-429 exceptions propagate unchanged.
Deploy that application change through the normal controlled release and
retain its prior image independently of the NGINX rollback.

Observe entrance status counts separately from application audit outcomes:
entrance-rejected requests never enter the application's request audit.
Correct classification alone does not add capacity or improve success rates.

## Isolated regression tests

```powershell
npx.cmd jest --runInBand tests/provider-pool-fallback-error-semantics.test.js tests/edge-auth-service.test.js tests/service-manager-provider-error-semantics.test.js
```

The real NGINX test uses only synthetic credentials and local mock services.
It requires Docker and an already available NGINX image; it never pulls images
or contacts model APIs. Select a locally available image if needed:

```powershell
$env:EDGE_AUTH_NGINX_TEST_IMAGE = 'nginx:stable-alpine'
node tests/edge-auth-nginx.integration.mjs
```

The runner executes `nginx -t`, checks Codex/Gemini/generic API locations,
tests genuine 401/403, encoded 429, unchanged upstream errors, IP limits,
marker spoofing and internal-location protection, then removes its temporary
container and configuration directory. It binds temporary mock listeners on
host ports reachable from Docker; no production services are used.

## Compose

`docker/docker-compose.edge-auth.yml` is an override-style service definition.
Run it together with the existing compose file after reviewing the image build
and volume paths. It does not modify the active production container or NGINX.

## Ingress correlation and headerless failures

The source templates now capture a NGINX-generated `$request_id` and `$msec`
once in the protected API location's rewrite phase, before `auth_request` and
upstream/body buffering. `X-Edge-Ingress-ID` and `X-Edge-Ingress-Started-At`
replace client values on both the authorization subrequest and the application
proxy. Do not substitute `$http_x_request_id` or another client header.
The authorization service continues generating its own lease/request ID,
including for rejected authorizations. Application `requestId` remains the
existing server-generated billing/deduplication identity. Audit
`correlation.ingressRequestId` joins the layers; `correlation.edgeRequestId`
joins the server authorization and lease, and each audit's `attempts[].attemptId`
joins its upstream attempts. None of these diagnostic fields grants a lease.

The application accepts ingress metadata only from an exact peer in its
`TRUSTED_PROXY_IPS`. Execution/control workers additionally require the existing
authenticated runtime network envelope and match its **original** proxy peer;
worker localhost or a worker role marker alone is insufficient. Configure
`EDGE_AUTH_TRUSTED_PROXY_IPS` for the authorizer's NGINX peer separately.
Access to these trusted proxy endpoints must remain restricted, and their
headers must be replaced by the supplied templates. Untrusted/malformed
metadata is discarded; a verified lease can still supply its own authorization
ID without changing application identity or lease ownership.

For pre-application failures, include `docker/nginx-edge-auth-audit-log.conf`
from `http{}` and explicitly enable the following in each applicable **server{}**
(not just an API location):

```nginx
access_log /var/log/nginx/edge-request-audit.jsonl edge_request_audit;
```

This dedicated JSONL format contains only generated IDs, statuses, timing,
completion and byte counts. It excludes URI/query, IP, authorization/key,
user-agent and request/response content. Keep log permissions/rotation aligned
with the deployment's normal operational policy. The format's
`ingressRequestId` uses `$request_id` directly and does not depend on response
headers. A 408 or 499 before authorization/application may therefore have only
an ingress ID. An empty application ID is explicitly **ingress-only / unknown**;
do not invent an application audit, join on time proximity, or call it a success.
When edge-auth runs but the application never responds, its sanitized
`edge_authorization_terminal` log can provide the ingress-to-authorization join.

These files are deployment templates, not an installed configuration. Deploy
the HTTP log format plus both location snippets together, inspect the effective
configuration, run `nginx -t`, and use the normal authorized graceful reload and
rollback process. Review existing access/error logs separately: adding this
dedicated format does not sanitize an older log format or NGINX error messages.
The Jest template test alone checks the field allowlist; it is not evidence that
production 408/499 logging or NGINX configuration validation has run. The isolated
NGINX runner also validates the log format with `nginx -t`, replaces forged
ingress headers, and checks 200/499/408 records without application response
headers. Run only those added regressions against an **existing** local image:

```powershell
$env:EDGE_AUTH_NGINX_TEST_IMAGE = 'nginx:1.28-alpine'
$env:EDGE_AUTH_NGINX_TEST_CORRELATION_ONLY = '1'
node tests/edge-auth-nginx.integration.mjs
```

The runner uses `--pull=never` and removes its own temporary container/listeners
and directory. This proves the local synthetic boundary, not a production rollout.

## Deadline clock and cross-layer audit contract

For valid trusted timestamps (not in the future and no more than 600 seconds
old), the application maps the rewrite-phase ingress time to its monotonic
clock: `requestEnteredAt = applicationMonotonicEntry - preApplicationMs`.
NGINX and the application need compatible wall clocks for this mapping. The
pre-application interval includes authorization and proxy/buffering waits since
that rewrite marker; it does not reconstruct earlier slow header receipt.
NGINX `requestTime` remains the independent total entrance duration.
Missing, stale, future or untrusted time uses application entry only and records
`timingSource=application-only`, `ingressTimingKnown=false`; unknown entrance
delay is never reported as an observed zero.

Budget elapsed is the union from that monotonic start to now. `/await`, body
read/parse, key/provider waits and retries already occur inside application
elapsed. `edgeAdmissionLease.waitedMs`, individual stage durations and overlapping
wait counters are diagnostic data and must **not** be subtracted again.

`timeline.milestones` are offsets from application entry, distinct from
`timeline.durations`. The audit preserves `bodyReadStart`, `bodyFirstChunk`,
`bodyReadEnd`, `bodyParseStart`, `bodyParsed`, admission/authentication, dispatch,
upstream/output/finalization milestones and bounded attempt timestamps.
For Codex, `upstreamFirstByteMs` and `upstreamCompleteMs` measure the last
attempt from upstream dispatch. Only `upstreamFinishedAtMs` uses the application
clock for the end of that attempt. `finalizationMs` measures the gap from that
milestone to the call to end the response, and `responseFlushMs` measures
the remaining time to local completion. Neither proves client receipt.
Unknown/missing stages remain absent. `luna` only admits `elapsedMs`,
`remainingMs`, `deadlineExceeded`, `retryDecision`, `retryCause`,
`retryBlockedReason`, `attemptCount`; `lunaRouting` only admits hashed
`sourceGroup`/`targetGroup`, `eligibleCount`, `crossGroup`, `reason`,
`budgetRemaining`. Worker transport and compact Luna records retain these
diagnostics. The producer of routing/retry decisions owns their meaning;
audit does not infer a switch from missing fields.

`response.httpStatus` is the observed HTTP status, independently of the last
attempt's `upstreamOutcome` and the server's `deliveryOutcome`. Server deadline
termination records `serverHttpStatus=504` and `LUNA_DEADLINE_EXCEEDED` even if
HTTP 200 headers were already sent; coordination loss records 503 separately.
Neither becomes client cancellation because the response subsequently closes.
Actual downstream cancellation remains `client_aborted`/`client_cancelled`.
The handler clears the request deadline on response finish/close.

New non-stream Codex producers attach a safe `attempts[].upstreamTerminal` enum:
`completed`, `incomplete`, `truncated`, `unknown` or `failed`. The final attempt's
field is preserved through worker transport, full/compact audit and
`response.upstreamTerminal`. This native evidence is separate from the compatible
JSON envelope and HTTP status: a synthetic `completed` envelope does not prove
that the original upstream sent a completion terminal. Explicit `unknown`
(including missing native completion from a new producer) stays unknown;
`incomplete`/`truncated` remain distinct outcomes; `failed` becomes
`upstream_error`. Known usage and the actual HTTP 200 remain unchanged.
The field also qualifies `upstreamOutcome` and non-stream `deliveryOutcome`;
`response.completed` continues describing local HTTP transport completion.
Legacy attempts without this field retain their previous compatibility behavior.
Invalid present values become `unknown` and their raw value is not stored.
Earlier failed/incomplete retries do not replace the final attempt's evidence;
known cancellation, deadline, coordination and HTTP errors retain precedence.

For SSE, a bounded observer (64 KiB per frame, at most 64 indexes per choice or
Gemini candidate set)
retains only terminal flags. HTTP 200/finish and `[DONE]` alone cannot prove
business completion. Known Responses, Chat, Anthropic and Gemini terminals
may complete protocol delivery; in-stream errors fail it, and explicit upstream
incomplete terminals remain incomplete. Missing terminals, unfinished choices,
malformed/oversized/trailing frames or unavailable observation remain unknown
in aggregate status rather than successful. Trailing errors override an earlier
terminal. `length`/`MAX_TOKENS` completion retains `contentTruncated=true` and
`outcome=truncated`: protocol completion does not claim full business content.
Unrecognized protocols/events are conservative; no request/response content is
persisted by this observer, and observation errors do not interrupt writes.
Gemini candidates are tracked across frames, so an ending for candidate 0 cannot
finish a previously observed candidate 1. Explicit indexes support reordered
frames; negative, noninteger, duplicate-in-frame and out-of-range indexes make
the observation unknown. Legacy index-omitting envelopes use array positions.
Every observed candidate must finish, even when terminal frames contain only a
subset. Late `MAX_TOKENS` remains truncated; post-terminal content cannot inherit
success, and later errors override earlier completion. `[DONE]` alone never
finishes an uncompleted candidate.

## Admission regression tests

```powershell
npx jest --runInBand tests/edge-admission.test.js tests/edge-auth-service.test.js tests/request-handler-edge-admission.test.js tests/mainland-edge-server.test.js tests/redis-resp-client.test.js
```

The Lua integration suite skips unless a dedicated local Redis port is explicit.
It uses unique test namespaces and cleans only its own keys, never application
Redis configuration. Example with a disposable container (remove it afterward):

```powershell
docker run --rm -d --name edge-admission-test -p 127.0.0.1:16379:6379 redis:7
$env:EDGE_ADMISSION_TEST_REDIS_PORT = '16379'
npx jest --runInBand tests/edge-admission-redis.integration.test.js
docker stop edge-admission-test
Remove-Item Env:EDGE_ADMISSION_TEST_REDIS_PORT
```
