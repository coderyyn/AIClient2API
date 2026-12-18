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

### 全模型看板

请求审计页的时间、Key、模型、Provider、终态和高级条件作用于整页。点击指标切换全局分类，点击趋势图时段只缩小明细。可从管理台或旧链接 `/request-audit.html#dashboard` 进入。

- 统一查询通过管理员接口 `GET /api/request-audit/summary?unified=1` 返回请求数、用量、费用、采集故障、请求趋势与快照。列表向 `/api/request-audit/requests?unified=1` 传入同一组条件和 `snapshot`，可另传 `cursor`、`limit`、`minute`（趋势时段起点）和 `minuteCategory=failed`。旧接口不传 `unified` 时保留原查询路径。
- 趋势始终覆盖完整时间窗。`dashboard.bucketMinutes` 为每段分钟数：12 小时内 1，24 小时内 5，更长 60。`points[].minute` 为各段起点，首尾两段可能不完整。图中请求数与未成功共用刻度，可切换为单看未成功或失败率。单看失败时点击时段只列未成功请求。
- 统一查询支持重复参数，例如 `provider=a&provider=b&outcome=success`。业务 Key（`keyHash`）、Provider（`provider`）、模型（`model`）和状态（`outcome`）同维取并集，跨维取交集。去重后模型最多 5 个，其他各 100 个，超限返回 400。旧单值链接仍有效。业务 Key 查询仅传哈希或 `unknown`。
- `dashboard.options` 与 `dashboard.optionCounts` 按 `keys/providers/models/outcomes` 返回候选列表和各值请求数。每项统计保留时间窗、指标和其他筛选，忽略本维选择，排除采集失败。每维最多返回 1,000 项，超限时 `meta.optionsLimited` 为真。下拉另合并管理端 Key 目录，零请求的 Key 也能选择。
- 生成请求包含图片、非 GPT 和未分配请求，排除模型列表、用量查询和内部诊断。应用外拒绝不可见。采集失败单列。Provider 未分配只表示缺少最终归属，不能据此推断请求未发送。
- 以应用开始时间加响应时长确定完成分钟，证据不足时回退到审计时间。时间范围含开始、不含结束。模型可匹配请求、实际、计划、发出或上游报告的任一名称。不同维度取交集，同一请求可能命中多个模型名称，不能跨名称相加。
- 按请求 ID 去重，保留最早记录的终态。成功率只算 `status.outcome=success`。HTTP 200 仍可能流失败、超时或取消。最终 429 按准入、Key 容量、号池、上游、冷却、其他互斥归因。上游 429 尝试次数单独计数。5xx 包括流开始后记录的内部 503/504，超时与服务错误可重叠。
- 只统计审计可证实的失败后再发送，排除未发送和不同图片子任务。换号需要相邻重试的凭据哈希不同。重试恢复还需要后续尝试成功、请求最终成功。适配器未上报或超出审计保留的尝试不可见。首输出使用下游首个输出耗时，P95 按有效样本计算，缺值不补零。
- 默认手动刷新，可选每 60 秒刷新。每个查询线程最多保留 6 个快照，有效期 5 分钟。新写入不改变已有页序，快照过期或页内记录被替换、清理时返回 409。SQLite 不可用时统一接口返回 503。显示费用按审计渠道纠正，用量结算以原有账本为准。
- `audit_metrics` 在写主表的事务内更新，先计算重试等指标再精简 Luna 明细。首次启动按主表行号每批 128 条，仅回填最近 24 小时；历史未入库的模型和已丢弃的尝试无法还原。`meta.updating` 表示仍在回填，`historicalPartial` 表示查询早于连续覆盖起点或保留窗口。回滚旧版本时旧查询仍可能读到新加入的非 GPT 行，应保留数据库备份。再次升级会按变更记录修复索引。
- 官方 Key 今日费用只在有明确未发送、零用量和零费用等证据时，才在终态去重前排除拒绝记录。无法确认归属或缺少计价依据时保留未知。

以下 `/api/request-audit/dashboard` 只读接口为兼容旧调用方保留，使用独立 JSONL 索引。

| GET 路径 | 参数 | 返回内容 |
| --- | --- | --- |
| 根路径 | `minutes=20/60/360`，可选 `keyHash,model,provider,outcome` | 筛选选项、汇总、分钟序列、覆盖信息和快照版本 |
| `/requests` | `version`，可选 `minute,category,offset,limit`，每页最多 100 | 匹配总数和当前页，仅允许请求数类指标 |
| `/detail` | `version,id` | 该快照范围内的单条审计详情，不读取采集原文 |

控制进程首次打开看板时才创建一个读取线程，不给执行进程、审计写入、Redis 或计费增加同步操作。每批约 32 MiB 或 450 毫秒，优先活动文件尾部。缓存按文件身份和游标增量更新，每分钟复用最近三种筛选的统计。相同条件合并并缓存 2 秒，最多 8 个不同在途查询，运行时积压超过 500 时暂缓，忙时返回旧快照或 503。最多保留 15 万条，单行上限 1 MiB，快照最多 96 份、有效期约 5 分钟，空闲 5 分钟释放线程。共享 CPU、磁盘和内存仍有开销。停用入口无需迁移数据，关闭插件或退出进程时释放临时索引。

本地验证使用合成数据，无需上游或生产凭据。

```powershell
node --test tests/request-audit-dashboard.test.mjs tests/request-audit-unified.test.mjs
node tests/request-audit-unified-browser.smoke.mjs
node tests/request-audit-unified.benchmark.mjs
node node_modules/jest/bin/jest.js --runInBand --runTestsByPath tests/request-audit-dashboard-api.test.js
node tests/request-audit-dashboard-ui.smoke.mjs
node tests/request-audit-dashboard.benchmark.mjs
```

浏览器测试与下文审计冒烟共用驱动配置。基准使用本机回环 HTTP、异步模拟队列及真实审计存储，对照关闭、冷启动、单页刷新、八页同条件和八页不同条件。它不能替代部署后对执行请求尾延迟、持久化积压和内存的自然观察。

### 筛选与深链

页面将白名单筛选以 `replaceState` 写入 URL，刷新可保留筛选和秒精度时间。
`since` 包含起点、`until` 不包含终点；输入框旁标明浏览器时区，API 使用 UTC ISO 时间。
URL 只保存 Key hash，手动输入完整 Key 仅在浏览器计算 hash。
保留管理台 `credential/provider/since/until` 四参数跳转及 `#audit`、`#capture` 视图。
快捷时间窗为 20 分钟、1 小时、6 小时、24 小时和今天，另可用“自定义”填写起止时间，点应用后生效，最长 31 天；重置恢复全部 Key、最近 20 分钟。
模型、Provider、终态、快捷时间和 Key 选定即生效，文本条件变更后统一查询。

- `/api/request-audit/requests` 与 `/summary` 支持 `httpStatus`（SQLite `http_status` 列）、`errorClass`（`status.errorClass`）、`queueOutcome`（`routing.providerQueueOutcome` 或 `routing.keyQueueOutcome` 任一匹配），以及既有 Key、凭据、Provider、模型、时间等筛选。
- `GET /api/request-audit/requests/:requestId` 精确查询单条；无时间条件的旧 Request ID 链接可独立读取详情，整页的 Request ID 条件仍与其他条件取交集。SQLite 和 JSONL fallback 均支持。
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
兼容接口的历史口径包括 OpenAI/Codex Provider、Codex 路径或 GPT 模型。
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
无额外筛选的 7 天同步摘要查询超过 1 秒，已撤下 7 天快捷；保留自定义时间范围。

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
