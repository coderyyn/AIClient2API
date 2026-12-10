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

The static report page is available at `request-audit.html` (single file, no frontend build).

### 筛选与深链

页面将白名单筛选以 `replaceState` 写入 URL，刷新可保留筛选和秒精度时间。
`since` 包含起点、`until` 不包含终点；输入框旁标明浏览器时区，API 使用 UTC ISO 时间。
URL 只保存 Key hash，手动输入完整 Key 仅在浏览器计算 hash。
保留管理台 `credential/provider/since/until` 四参数跳转及 `#audit`、`#capture` 视图。
快捷时间窗为 20 分钟、1 小时、6 小时、24 小时和今天；重置恢复全部 Key、最近 20 分钟。
文本输入按 Enter 或应用筛选提交；Key 搜索按名称或 hash 选择后再提交，避免 blur/change 与应用按钮重复发请求。

- `/api/request-audit/requests` 与 `/summary` 支持 `httpStatus`（SQLite `http_status` 列）、`errorClass`（`status.errorClass`）、`queueOutcome`（`routing.providerQueueOutcome` 或 `routing.keyQueueOutcome` 任一匹配），以及既有 Key、凭据、Provider、模型、时间等筛选。
- `GET /api/request-audit/requests/:requestId` 精确查询单条；前端填写 Request ID 后使用此接口，不受时间窗或其他列表筛选限制，并隐藏不适用的时间窗汇总。SQLite 和 JSONL fallback 均支持。
- `GET /api/potluck/key-options` 需要管理端认证，只返回 `keyRef/name/enabled/maskedKey`。不读取用量账本、不做用量或速率聚合。页面使用可搜索的输入框，保留隐藏的 `#keySelect`。
- `/summary` 默认不查询全窗口 request ID 或 diagnostics；显式 `includeDiagnostics=true` 才返回诊断计数。`analysisFreshness` 仍正常返回。
- `/requests` 带 cursor 时省略重复的 `captureFailures` 统计；正常请求的采集完整性排除条件仍保留，页面沿用首屏故障提示。
- JSONL fallback 按时间和 Request ID 最新优先，过滤后再截取上限，补齐凭据、modelMismatch 及新诊断筛选。它会扫描窗口内匹配文件，仍不提供分页或完整窗口保证。

### 列表、详情与原文

列表区分边缘准入、号池并发、明确标记的账号冷却、上游 429 与其他失败，显示真实 `failure.type/code` 和 `status.errorClass`。
排队耗时、超时、重试和精简级别单独标示；短 Request ID 可复制，Key/账号/模型按钮可直接筛选。
账号筛选只使用 `providerUuidHash`，不把邮箱当作凭据 hash。

详情顺序为身份归属、失败/限流/排队诊断、上游调用时间线、折叠的 Token 与计费。
缺失数值显示“未记录”，精简格式明确说明未保留的字段；成功 Luna 摘要仍显示已有 attempts。
SQLite 收录 OpenAI/Codex provider、Codex path 或 GPT 模型，不能解释为只收 GPT 模型。
Luna 异常桶接口仍是时间窗口统计，不能解释为当前 Key 的异常总数。

采集原文入口先通过 `/api/request-audit/captured-request?requestId=...&timestamp=...&metadataOnly=true` 查询可读取性；无可读原文时不显示入口。
新采集元数据查询不解压正文；旧版 fallback 仍需要读取旧文件来确认存在。
原文默认折叠，展开才生成文本，单次最多追加 65,536 个 Unicode 字符（不切开代理对，字符数不等于字节数），使用文本节点避免 HTML 注入；点击“加载更多”逐段追加。
大对象按 JSON token 迭代，避免对整个约 10MiB 对象一次 stringify/转义/插入。
桌面和手机只构建当前可见的一套列表，切换断点时重建。
暗色跟随管理台主题；抽屉打开时背景 inert，支持 Escape、Tab 焦点循环与关闭后还原焦点，切换采集视图会关闭审计抽屉。
手机默认折叠次要指标，可通过“更多指标”展开。

### 本地验证与性能边界

可复现的合成查询基准：`node tests/request-audit-query.benchmark.mjs`。
基准只在内存 SQLite 生成 300,000 行、跨 7 天数据；HTTP 状态索引仅在基准内存库实验，应用 schema 没有新增索引或迁移。
无额外筛选的 7 天同步摘要查询超过 1 秒，已撤下 7 天快捷；保留自定义时间范围输入。

测试需要现有项目依赖（含可加载的 better-sqlite3）以及 Playwright 驱动和 Chromium。
可在项目之外准备 playwright-core；不修改项目依赖。`PLAYWRIGHT_MODULE` 为驱动 index.mjs 的 file URL，`CHROMIUM_EXECUTABLE` 为本机 Chromium 的绝对路径；若已安装 playwright，可省略前者。冒烟完全 mock 网络，不启动服务。

```powershell
node node_modules/jest/bin/jest.js 'tests/request-audit|tests/gpt-request-store|tests/gpt-luna|tests/api-potluck-key-usage-summary' --runInBand --silent
node --test tests/gpt-luna-retention.smoke.mjs
# 按本机已有驱动和浏览器设置 PLAYWRIGHT_MODULE、CHROMIUM_EXECUTABLE 后运行：
node tests/request-audit-ui.smoke.mjs
git diff --check
```

基准默认将 JSON 写到 stdout；需要保留时重定向到临时目录。

## Accuracy Boundary

OpenAI-compatible usage fields are exact when returned by upstream. Context categories are estimates from request structure and are calibrated to real prompt tokens when available; they are intended to approximate Cursor-style context usage, not to reproduce Codex/Cursor internal source labels exactly.

## Privacy Boundary

Do not store raw prompts, raw images, full API keys, bearer tokens, OAuth tokens, cookies, browser auth state, or full emails. Audit files live under `configs/request-audit/` with a 24 hour default retention. Production deployments that need 35-day requestId replay for usage-stat recompute can set `REQUEST_AUDIT_RETENTION_HOURS=840`; see `docs/usage-ledger.md`.

`ai-monitor` is useful for short-lived protocol conversion debugging because it logs before/after request and response payloads through the normal logger. It currently uses `log-sanitizer`, so image/base64 payloads and oversized strings are summarized instead of being treated as a full raw prompt archive. If raw prompts are ever needed for a specific incident, implement that as a separate explicit danger-mode switch with short retention, isolated access, and a cleanup workflow rather than enabling it by default in `request-audit`.
