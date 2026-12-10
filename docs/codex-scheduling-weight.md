# Codex 业务 Key 调度权重

`schedulingWeight` 为 1–100 的整数，默认 1。它只在 Codex 号池有等待请求时，决定当前有等待者的业务 Key 获得空位的概率；同 Key 按入队顺序处理。账号的 `providerWeight` 不参与这次抽签。没有历史配额或用量债务。

Key 并发上限跨渠道合计，0 不限；Key 排队上限只管超过 Key 并发的请求，0 立即 429。在 Codex 号池等待的请求持续占用 Key 名额。正并发上限始终强制执行，管理接口不再读写模式选项。配置文件内保留 `edgeAdmissionMode` / `concurrencyMode` 派生镜像供旧镜像读取。

等待期限在 Key 层开始时初始化一次，后续重试、换号、fallback 都沿用。默认 60000ms，最大 300000ms；新 edge-auth `/status` 与 `/await` 返回实际 `waitedMs`，API 将这段时间扣除，旧 edge-auth 缺字段按 0。Redis 与 API 时钟可能不同，队列传递剩余预算，并在 Redis 内转成本地绝对时间。客户端保留原始期限，晚到结果立即释放。

Codex 使用 Redis 多 Worker 加权队列。Lua 在一个事务内完成禁止插队检查、抽签、候选 RPM 检查和占槽。不可服务的 Key 本轮跳过，继续尝试其他 Key。每 Worker 每渠道一个 pump，75ms 轮询，单次批量认领；每次 Lua 最多抽取 128 次；RPM/冷却使用最小 retryAfter 退避 dispatch，期间保留 75ms 批量 claim 轮询。成功 grant 有 fencing token，只有所属 Worker 可原子认领，未认领 2 秒后回收。请求断开或 Key 租约续租失败取消等待并释放容量。Redis boot 变化返回 `503 COORDINATION_UNAVAILABLE`。

`PROVIDER_POOL_QUEUE_MAX_WAITERS` 配置每渠道等待上限，默认 1000，不包含已授予的槽位。超时与队列满返回 `429 PROVIDER_CONCURRENCY_EXHAUSTED`。luna 的这些错误终止通用渠道链和模型 fallback。混合路由不进入队列，Codex 有等待者时原子排除 Codex 候选。官 key 渠道满仍立即 429，Gemini 原有账号队列保留。无 Redis coordination 的单 Worker 兜底保持原行为，不启用这条队列。

审计 `routing.providerQueueWaitMs`、`routing.providerQueueOutcome` 记录 direct / granted / timeout / cancelled / queue_full / coordination_lost。`GET /api/provider-leases` 增加 `providerQueues`，展示渠道总数、上限和业务 Key 哈希、等待数、权重，不输出 Key 本文。

## 迁移、发版与回滚

生产执行需要单独授权。先在受控环境运行只读预览：

```powershell
node scripts/ops/codex-scheduling-weight-dry-run.mjs --file <备份配置路径>
```

脚本仅输出 Key 名称和计数，不输出 Key 值。发版前暂停管理/OAuth 写入，备份整个 configs 卷并记录当前镜像、提交、健康和 Worker 拓扑；遵守 `docs/ops-backup-and-build.md`、项目蓝绿流程与持久化排空要求。备份是敏感运行数据，留在受控数据目录，不加入 Git。

仅控制 Worker（或独立单进程）加载时执行迁移，先按旧版 canonical 优先规则解析：M1 等待恰好 300000 改为 60000，含停用 Key；M2 旧模式非 enforce 且并发大于 0 时清为 0；M3 根据并发是否大于 0 写 enforce / disabled 镜像。迁移前保存同目录 `.pre-scheduling-<sha256>.bak`，原子落盘后发送现有 `potluck_key_config_sync`，execution Worker 不写文件，edge-auth 通过既有文件轮询读到变更。

Key 级 `schedulingWeight` 存在即表示已迁移。基线 `0700d64` 的 `normalizeKeyData` 先展开 `...keyData`，会保留该未知字段，因此旧版本写回后再次升级不会重复 M1/M2。旧版顶层 `normalizeStore` 丢未知字段，故未使用 store 级标记。

API 与 edge-auth 应发布同一提交并核对四项 Edge Admission 配置；上线后验证配置收敛、队列状态、租约释放及审计。新版 API 配旧 edge-auth 可认领旧字段格式，但旧 edge-auth 缺少 waitedMs 时无法扣除那段历史等待，这是明确的混版本兼容边界，应尽快完成配套切换。

回滚使用旧镜像并保留已迁移配置。canonical `edgeAdmissionMode` 使用 enforce/disabled，旧 `concurrencyMode` 镜像沿用 enforce/shadow 的旧读写格式（上限 0 时 shadow 不产生限流）。模式镜像只保证旧版本可读配置；回滚后没有新的加权号池排队行为。需要恢复旧产品行为时才按备份恢复配置，恢复本身仍需生产授权。保留旧容器、镜像及迁移备份至验收完成。

## 本地验证

Redis 集成测试只使用显式 `RPM_TEST_REDIS_PORT` / `EDGE_ADMISSION_TEST_REDIS_PORT`，不读取生产 Redis。未设置端口自动 skip。定向运行：

```powershell
$env:RPM_TEST_REDIS_PORT='16389'
$env:EDGE_ADMISSION_TEST_REDIS_PORT='16389'
npx jest tests/provider-weighted-queue.test.js tests/potluck-scheduling-policy.test.js tests/edge-admission --runInBand
```

完整门禁使用项目规定的 provider-pool / antigravity / runtime 集合，并排除 Windows 无原生 SQLite binding 的 `runtime-usage-event-store.test.js`。测试结果与比例、开销数字由 `.plans` 验收记录提供。

## 验证边界

仅在本地 Redis 与合成凭据标识上验证，没有生产请求、生产迁移、容器构建或发布。包含两独立 Node 进程的 FIFO、两 coordinator 的 600 次分配、1000 等待者开销、真实 HTTP 跨渠道合计 Key 并发、实际临时 Redis 容器重启。

项目基线的 Antigravity 初始化测试有未等待的后台 probe，可能在断言全通过后触发 Jest `Cannot log after tests are done` 并令进程退出 1；此现象在本次变更前的基线日志也存在。本次仅为 3 个不测试模型发现的初始化 fixture 补上 fetchAvailableModels mock，保留原断言，最终门禁进程退出 0。Windows 未编译 better-sqlite3 原生绑定，额外 SQLite 统计扩测不能完成；不计入通过结论。完整命令、最终计数与这两项限制保存在本次 `.plans/2026-12-10-codex-scheduling-weight.md` 验收记录。
