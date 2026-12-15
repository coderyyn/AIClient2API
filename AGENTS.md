# AIClient-2-API Custom Branch Notes

## Branch Scope

- Private changes belong to the customized line. In the main checkout the local branch is `customized-branch` and its upstream is `fork/yyn/customized-branch`. Verify the actual checkout and tracking ref before working. A branch name does not authorize switching or pushing.
- Upstream strategy is soft hard-fork (decided 2026-07-06): do NOT spend effort keeping `origin/main` mergeable. Review the upstream log roughly quarterly and only cherry-pick protocol/security fixes that matter to the production deployment (Codex + Antigravity Gemini models). Re-evaluate a one-time merge only if upstream ships a needed major feature (new provider support, Codex protocol change).
- Last upstream review baseline: `origin/main` `342f1ebc` (2026-12-10). Selected partial ports: Key log sanitization and log-download errors (`b9cf9a30`, `6f48fde0`), plugin route authentication/path boundaries (`f0ad3891`), Gemini stream termination/SSE tails (`1309f051`, relevant `344bbe8e`), and UTF-8 auth body decoding (`59f3a7f2`). Preserve local security-hardening, public Potluck routes, thoughtSignature empty blocks and provider scheduling customizations.
- Explicitly excluded: system prompt override/append (`47248747`); new Gemini CLI User-Agent model additions (account risk); static free-tier whitelist and per-account model UI; full trusted-plugin/model-spec/quota refactors; optional Codex recovery/reasoning/retry changes. TOS persistence, quota parsing and dynamic catalog changes require a separate plan.
- Treat request body limit from upstream `main` as baseline. Keep local-only features here: log stats/sanitization, image interface enhancements, provider weight, usage/cache observability, and future private customizations.

## 项目交接与验收

- 在目标仓核对根目录、当前分支、上游和已有差异。以 `git worktree list` 为准，各工作树分别留证。旧外围目录和历史工作树路径不代表当前仓库。通用分工、审查、授权和停止条件遵循用户级规则。
- 按请求入口、实际派发、响应终态和审计回执核对受影响的链路。区分自然观察、模拟负载、真实上游验证、部署和业务交付。交接保留候选版本、验证条件、失败证据和下一步，按缺口恢复。
- 获得发布授权后先读 `docs/ops-release-fast-path.md`。下列部署、验收与回退条件继续生效。

## Safety

- Do not persist server credentials, API keys, OAuth tokens, cookies, raw prompts, raw images, or browser auth state in docs, tests, logs, commits, or `.plans`.
- Usage and diagnostics may store hashes, aggregate token counts, provider UUIDs, model names, dates, and cache hit ratios.

## Production Blue-Green Deployment

- Build traceable images with `scripts/ops/build-image.sh`; verify the `yyn.base_commit` label before rollout.
- Use `scripts/ops/blue-green-deploy.sh` for dry-run, protected candidate snapshot, health checks, and Nginx upstream preview. It is a lightweight candidate-preflight tool, not automatic active-active blue-green.
- A candidate container is only an intermediate verification step. When the user explicitly requests updating the local or production container, the workflow must continue through the formal container cutover and verify that the active container runs the requested commit; stopping after candidate startup/health checks is incomplete. Stop at the candidate only when the user explicitly requests validation, preflight, or a candidate-only smoke test.
- For local updates, preserve the normal local service port and replace or switch the named primary container after candidate verification.
- For local container updates, issue each lifecycle mutation (create, stop, rename, start) as a short, explicit Docker call; run inspect, health polling, and HTTP verification as separate read-only calls. Avoid a single PowerShell command that dynamically reconstructs the full container environment from docker inspect while also mutating and polling. This is a reviewability convention, not a guarantee that Docker commands will be accepted.
- For production updates, complete the approved Nginx/upstream handoff, edge-auth/operational adjustments, active-container verification, and rollback-state retention.
- Candidate `prepare` requires a reachable `REDIS_URL` and explicitly enables multi-worker mode; never validate a production candidate in fallback single-worker mode.
- Production uses a single-writer handoff: the control worker writes provider configuration, execution workers receive revisioned `provider_config_sync`, and stale provider-state events are rejected.
- Before traffic switch, verify `/runtime/health` shows complete worker topology and provider config convergence with `pendingWorkerCount=0`.
- Do not directly restart or replace the active container while writing mounted config. Pause management/OAuth writes, perform the documented manual Nginx handoff, retain rollback state, and obtain explicit production authorization.
- During an authorized release or maintenance window, after the Nginx ingress gate is verified and management/OAuth writes are paused, require `persistenceBacklog=0` and `runtimeHooks.spooled=0` in three consecutive samples before stopping the active writer. Up to 20 in-flight requests (0–20) are pre-authorized for cutover without another confirmation: at 1–20 requests, proceed once persistence is clear rather than waiting for the drain deadline. Record the count and possible interrupted-request upper bound; use a 30-second stop bound for this case and accept exit 137 only when the forced decision was recorded and OOM is false. At 21 or more requests, or while persistence is pending, continue waiting within the drain deadline and retain the old service if it cannot drain. An explicit `--max-forced-in-flight 0` still requires zero in-flight requests.

## Edge Admission Rollout

- Edge Admission needs four things at once; any one missing means `edgeAdmissionMode=enforce` keys are enforced nowhere: an edge-auth image from the same commit, the deployed Nginx snippet replaced by `docker/nginx-edge-auth-api-location.conf` so the lease headers reach upstream, `EDGE_AUTH_INTERNAL_URL=http://edge-auth:18081` (the default `127.0.0.1` points at the API container itself), and `EDGE_ADMISSION_ENABLED=true` plus `EDGE_ADMISSION_REQUIRED=true` on the API container. Turn `REQUIRED` on only after leases are confirmed to arrive.
- Per-IP rate limits come from exactly one add-on included after the location snippet: `docker/nginx-edge-auth-api-observe.conf` (dry-run) or `docker/nginx-edge-auth-api-enforce.conf` (rejecting at 1200r/m per IP). They must not be combined, because nginx rejects a duplicate `limit_req_dry_run` in one context.
- The steps and the lease lifecycle are documented in `docs/edge-auth.md`.

## Testing

- 行为变更先用对应 Jest、Node 或集成用例复现。改动后先定向验证，再对最终业务候选完成项目约定的完整回归。镜像构建测试仅覆盖部分路径。
- `scripts/ops/build-image.sh` gates the build on `tests/provider-pool-`, `tests/antigravity-`, and `tests/runtime-`. It runs with `--runInBand` because several pool suites share the real `configs/usage-cache.json` fixture and race in parallel workers; `tests/runtime-usage-event-store.test.js` is excluded because the Windows host has no compiled `better-sqlite3` binding. `SKIP_TEST_GATE=1` is for emergency rebuilds of an already-verified commit only.
- `package.json` 中的 `test:unit`、`test:integration`、`test:summary` 引用的 `run-tests.js`、`test-summary.js` 当前缺失。已有依赖可用时用 `npm test -- --runInBand <路径>` 运行 Jest。Node、Redis、HTTP 等专项按实际改动和项目门禁另验。

## Docker Build Notes

- The Dockerfile builds the Go TLS sidecar in a builder container.
- Historical evidence (2026-08-11, Windows Docker Desktop): `proxy.golang.org` was unreachable and `goproxy.cn` reachable. Re-check connectivity first; if `proxy.golang.org` is blocked, build with:
  `docker build --build-arg GOPROXY=https://goproxy.cn,direct -t <tag> .`
- If `goproxy.cn` is also unavailable, retry through the host proxy. Do not pass `127.0.0.1:7890` as `HTTP_PROXY`/`HTTPS_PROXY`; inside the build container that address points to the container itself.
- If the Windows host proxy is listening on local port `7890`, pass it as `http://host.docker.internal:7890`, for example:
  `docker build --build-arg HTTP_PROXY=http://host.docker.internal:7890 --build-arg HTTPS_PROXY=http://host.docker.internal:7890 -t <tag> .`
- The Node stage forwards those build arguments to npm explicitly. For local Docker Desktop builds, use the same proxy for npm dependency downloads when direct registry access is slow or unreliable:
  `BUILD_HTTP_PROXY=http://host.docker.internal:7890 ./scripts/ops/build-image.sh`
- A proxy may improve reliability or large-download throughput, but do not assume it is always faster. Keep the registry unchanged unless a project-approved mirror is available; never commit proxy credentials or authenticated proxy URLs.
- On remote Linux servers, especially overseas hosts, use direct build by default and verify connectivity from the host/container before adding any proxy or alternate `GOPROXY`. Do not reuse Windows-only `127.0.0.1:7890` or `host.docker.internal:7890` settings on remote servers.

## Remote Ops Notes

- When running remote Linux commands from Windows PowerShell, avoid inlining complex Bash snippets that contain `$(...)`, pipes, regexes, nested quotes, or here-docs. PowerShell may parse them locally before SSH sends them.
- For complex remote operations, prefer writing a temporary script locally, uploading it with `scp`, executing it remotely, then deleting it. This is the default for production data repair or multi-step Docker operations.
- Before replacing the authorized remote container, record the current image and health, build from `git archive HEAD` rather than the working tree, rename the old container as a timestamped backup, then verify Docker health and `/health`.
- Container source verification should account for Docker build context and Windows CRLF versus Linux LF differences. Prefer comparing targeted runtime files or building from the current commit tag instead of relying on raw file hashes alone.

## Usage Data Repair

- Treat `/app/configs/usage-cache.json` as official usage/quota cache data and `/app/configs/model-usage-stats.json` as local potluck token statistics. Do not present potluck statistics as official OpenAI quota.
- Production data repairs must follow: read-only scan, sanitized summary, backup target file, single-target patch, TTL/timestamp check, then container health verification.
- Permanent API Potluck usage ledgers are maintained by `scripts/usage-ledger/daily-usage-ledger.mjs` and documented in `docs/usage-ledger.md`. Daily JSONL is permanent; hourly JSONL and request-audit requestId detail are retained for 35 days in production. Generated ledgers and request-audit JSONL are sensitive production data and must not be committed.
- Pricing and model aliases live only in `src/plugins/api-potluck/pricing.json`, shared by `cost-estimator.js` and the ledger script. Never re-introduce a second inline pricing table.
- The ledger script's daily `reconcile` command cross-checks ledger vs request-audit vs potluck stats and writes `permanent-usage-ledger/reconciliation/latest.json`; the admin UI surfaces it via `GET /api/potluck/reconciliation`. Deviation handling is page-flag plus logs only - no IM alert push by user decision (2026-07-06).
- Config volume backups (`scripts/ops/backup-configs.sh`) and clean git-archive image builds (`scripts/ops/build-image.sh`) are documented in `docs/ops-backup-and-build.md`. Hand-patching a running image is emergency-only.
- If using potluck data to restore a usage card, mark the data as local/stale rather than healthy official quota. Preserve the original refresh failure in `lastRefreshError` and use `staleUsage=true`.
- After editing `usage-cache.json`, check its `timestamp`. If it is stale, the UI may ignore the cache and trigger a fresh upstream refresh that overwrites the repair.
- Duplicate emails in provider-level weekly stats can be legitimate when the same account appears under multiple provider types such as `openai-codex-oauth` and `openaiResponses-custom`, or after provider UUID migration. Account-level UI should prefer email/account identity aggregation and keep provider UUIDs as drill-down detail.
