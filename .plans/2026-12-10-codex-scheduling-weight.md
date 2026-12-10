# Codex 号池「业务 Key 调度权重」实施计划（定稿 v2）

> v2 吸收 astra 评审（2026-12-10）。**「v2 修订」一节优先于下文 v1 设计中与之冲突的内容。**

## v2 修订（必须遵守）
1. **禁止插队要原子**：「检查队列是否为空→直接占槽」必须在同一 Lua 内完成（enqueue-or-acquire），不能先查后占。所有 Codex 占槽路径都要遵守：原生 `acquireSlot`、`acquireSlotFromMixedPool`、`gpt-mixed-routing.js` 中直接 `coordination.acquire`（约 190 行）。混合路由（非 luna 模型）不排队：Codex 队列非空时从混合候选中剔除 Codex 候选（只能用官 key 或 429），不得抢 Codex 空位。
2. **推荐调度方式——Lua 原子「抽签＋占槽」，取消跨 Worker 轮次交接**：入队时把等待者的规范化候选（含 rpmLimit、group 限额、affinity/routedProviderKey 等 acquire 所需参数）写入 Redis；任一 Worker 的 pump 调 dispatch Lua：清理过期/已取消等待者 → 在有等待者的 Key 中按权重抽签 → 取队头 → 用其存储的候选在同一脚本内执行 RPM 检查与占槽（把现有 ACQUIRE/RPM 脚本逻辑抽成可复用 Lua 片段）→ 成功则把租约写入该等待者记录（grant，带 fencing token），出队；该队头不可服务（候选全满或 RPM 满）则本轮临时排除这个 Key，继续抽签，直到占到槽位或所有 Key 都不可服务才退避（遵守最小 retryAfter）。等待者所属 Worker 轮询自己的 grant（或用 pub/sub 唤醒）后认领；认领前再次校验 bootId、deadline、未取消，失败则释放租约。grant 未在 claim TTL 内被认领（Worker 死亡）时由清理逻辑释放租约。若实现中发现该方案不可行，可改用别的方案，但必须满足：fencing token、无重复占槽、过期结果释放、Redis 恢复（bootId 变化）后清理且返回现有 503、无租约泄漏，并在报告中说明理由。
3. **断开要事件驱动**：监听请求 abort/close 事件立即 Lua 出队；若已拿到 grant 则释放。`scope.closed` 只作兜底检查。
4. **pump 开销可控**：每 Worker 每渠道一个 pump；有等待者时才运行；释放租约时唤醒；退避与轮询间隔需在测试中量化 1000 个等待者时的 Redis 调用量。
5. **Key 并发覆盖**：Key 并发租约要在选路之前统一获取一次（覆盖 fixed、restricted、pool、混合、原生 Codex），号池层等待期间一直持有；租约晚到、续租失败（`request-handler.js` 约 403 行目前只告警）时取消号池排队并按失败处理。改动保持外科式，不重写无关路由。
6. **等待预算**：每个请求只初始化一次总期限 `deadlineAt = Key 层开始等待时刻 + 等待时间`，之后重试、换号、fallback 都不得重置。edge-auth 侧直接准入 `waitedMs=0`，排队准入为 `promotedAt - createdAt`（两者用同一时钟源写入）；本地 potluck limiter 按实际等待区间累计；两层都经历时累加实际区间，不重复计。旧 edge-auth 缺字段按 0，并补测试。
7. **luna 不回退**：号池排队超时/队列满产生的 429 是终止错误，不进入 `provider-pool-manager.js` 通用 fallback 链（约 4648 行起的渠道链/模型映射）或任何官 key 回退。v1 风险一节中「或仅在号池排队超时后触发」作废：luna 一律不回退官 key（无 Codex 候选时的 HEAD 现有行为保留）。
8. **迁移**：只由控制 Worker（单写者）执行，原子落盘后经现有 Redis 配置同步通知 Worker，edge-auth 通过文件轮询感知。迁移标记必须扛得住旧版本重写：`normalizeStore` 会丢顶层字段，所以先核实旧版本是否保留 Key 级未知字段；能保留就用 Key 级标记（如 `schedulingWeight` 是否存在）；不能保留就在文档写明「回滚再升级会对当时等于 300000 的 Key 再执行一次 M1」。M2 必须先按旧版 canonical 优先于 legacy 的规则解析出旧模式和上限再判断，判断之后才派生新的模式镜像。
9. **模式字段清理要全**：key-manager 的 API 白名单和序列化、Redis 同步字段、edge-auth policy、`getKeyEdgeAdmissionMode`、`request-handler.js` 约 118 行的无租约豁免、UI 列表摘要和编辑弹窗。上限为 0 的 Key 继续带 `disabled` 头，并保持本地策略校验；fail-open 前的归一化不得把 0 变成默认值。文档写明：镜像字段只保证旧版本能读配置，回滚后不会有新的排队行为。
10. **补充测试**：确定性竞态（两个 Worker 同时入队/占槽）；慢 acquire；跨进程 FIFO；异构候选（被抽中的 Key 不可服务时跳过）；1000 个等待者时的 Redis 开销；断开与成功同时发生；Worker 死亡后 grant 被回收；Redis 重启；续租失败；结束后 Redis 零残留；真实请求跨渠道合计 Key 并发；预算不被重置；luna 走完整 fallback 链仍不到官 key；迁移遇 canonical/legacy 冲突；旧版本写回后再升级；edge/API 混版本。

仓库：AIClient-2-API，基线提交 `0700d64`（生产同版本）。在独立 worktree 实现；主工作区有另一会话未提交的 Codex 出口加固改动（含 `lunaCapacityFallback`），本次不引入、不依赖。

## 已确认规则（用户拍板）
- 取消 Key 的 Enforce/Shadow/Disabled 模式，所有 Key 一套规则；上线即生效，无开关。
- Key 并发上限（跨渠道合计）：0=不限；>0 限制。排队上限：只管超过 Key 并发后排几个，0=超并发立即 429；号池层排队不看它。
- 等待时间（总期限）：号池满时在号池层最多等这么久，扣掉 Key 层已排时间；号池层不额外设上限（Key 字段本身已有 300000 上限，保留）。
- 新字段 `schedulingWeight`（UI「调度权重」），正整数 1–100，默认 1，与账号 `providerWeight` 无关。
- 空位分配：只在当前有等待者的 Key 中按权重抽签（概率∝权重），同 Key FIFO；不做历史用量。
- Key 并发与号池排队都生效；号池层等待的请求占用 Key 并发名额。
- 号池层有人排队时，新请求不能直接拿空位，必须进队。
- 按 providerType 独立排队；本次只做 `openai-codex-oauth`。官 key（`openaiResponses-custom`）等其他渠道保持满即 429；Gemini antigravity 现有按账号排队保持不变。
- 每渠道号池层队列总上限默认 1000（可配置），满即 429。
- 超时返回 `429 PROVIDER_CONCURRENCY_EXHAUSTED`（调用方依赖它转 edge）。
- luna 在 Codex 号池满时只排队，不回退官 key（保持 HEAD 行为：只要有 Codex OAuth 候选就不走混合路由）。

## 取证结论（已核实）
1. 号池满两种错误：全部候选 RPM 满 → `acquire` 抛 `PROVIDER_RPM_LIMIT_EXCEEDED`（带 retryAfterMs）；其余 → `PROVIDER_CONCURRENCY_EXHAUSTED`。两者都进队列。
2. Key 层排队在两处：主进程 potluck `key-concurrency-limiter.js`（本地可量）与 edge-auth 容器（nginx auth_request + 主进程 `/await`/`/status` 认领，见 `src/handlers/request-handler.js` `validateEdgeAdmissionLease`）。edge-admission Redis 租约 hash 已有 `createdAt`；让 `/status` 与 `/await` 返回 `waitedMs`（edge-auth 侧用 Redis TIME 计算 promotedAt/now - createdAt），主进程据此扣减；旧 edge-auth 缺字段按 0。无需改 nginx。
3. 生产 104 Key 全为 `routingMode=pool`；HEAD 中 luna 不会混路由到官 key（`gpt-mixed-routing.js` codexFirst 分支）。
4. 旧版本读配置：缺 `edgeAdmissionMode` 默认 `disabled`（=不限）。因此 M3 不删字段，改为写时按「并发上限>0→`enforce`，否则`disabled`」派生镜像字段（含 legacy `concurrencyMode`），读时忽略模式。这样回滚旧版本行为与新规则一致，无需恢复备份即可回滚（仅 `schedulingWeight` 可能被旧版本丢弃）。

## 设计
### A. 号池层加权队列（Redis，多 Worker 共享）
- 新模块（如 `src/runtime/provider-weighted-queue.js`）+ `redis-lease-coordinator.js` 新 Lua 脚本，命名空间沿用 coordinator 的 epoch/bootId 前缀，Redis 恢复（bootId 变化）沿用现有 `COORDINATION_UNAVAILABLE` 503 处理。
- 每 providerType 的数据：等待者总表（ZSET by deadline，用于总上限与过期清理）、有等待者的 Key 集合及权重（HASH keyId→weight）、每 Key FIFO 列表（ZSET by 入队序号）、等待者元数据（keyId、workerId、deadline，TTL=deadline+宽限）、当前「轮次」持有者（短 TTL，避免多 Worker 同时抽签）。
- 入队：`acquire` 前先检查该渠道是否已有等待者；有则直接入队（禁止插队）；无则直接 `acquire`，失败（上述两种错误）再入队。总数≥上限 → 立即 429。
- 调度：每 Worker 每渠道一个 pump（定时 ~50–100ms + 本地 release 时唤醒）。Lua `claim-turn`：清理过期等待者 → 若无有效轮次，用调用方传入的随机数按权重在有等待者的 Key 中抽签 → 取该 Key 队头 → 设为轮次（TTL 1–2s）。轮次属于本 Worker 的等待者时由本 Worker 用该请求自己的 candidates/leaseOptions 调 `acquire`：成功→出队、清轮次、立刻下一轮；仍满→清轮次（等待者保留队头位置）并退避。轮次属于其他 Worker → 本 Worker 不动，等对方处理或轮次过期。
- 期限：号池层 deadline = 请求开始排 Key 层的时间 + Key 等待时间；即 `queueTimeoutMs - keyLayerWaitedMs`，≤0 直接 429。
- 客户端断开（`getProviderLeaseScope(store).closed` / abort）立即 Lua 出队；抢到租约但已断开/已超时 → 立即 release，无泄漏。
- 无 Redis coordination（单 Worker 兜底模式）：保持现状（满即 429），写明。
- 接入点：`provider-pool-manager.js` `_acquireCoordinatedLease` 对 `openai-codex-oauth` 候选走新队列（`acquireSlot` 原生路径）；antigravity 原逻辑不变；混合路由 `selectMixedRoute` 的非 luna 跨类型 acquire 不排队（保持现状）。
- 所需请求上下文：Key 标识（keyId 或 keyHash）、`schedulingWeight`、`queueTimeoutMs`、Key 层已等毫秒；无 Key（非 potluck 请求）时用权重 1、全局默认期限（复用 Gemini 默认或配置）。

### B. Key 层
- `key-manager.js`：新增 `schedulingWeight` 校验/默认/持久化/对外 policy 输出（含 edge-auth 读取的文件、Redis 配置同步）；新建 Key 默认等待 60000；模式字段按上面 M3 派生，管理 API 不再接受/要求模式；去掉「enforce 必须并发>0」的校验。
- `key-concurrency-limiter.js`：删除 shadow 分支，limit>0 即强制（分布式/本地）。记录 Key 层已等毫秒到请求上下文。
- `edge-auth`：policy 不再看模式，limit>0 即准入；`/status`、`/await` 返回 `waitedMs`；`edge-auth-service.js` `_failOpenDecision` 未填上限（0）视为不限，不再按 1 放行。
- 主进程认领 edge 租约后把 `waitedMs` 写入请求上下文。
- 确保 Key 并发租约在号池层等待期间一直持有（检查 `acquirePotluckKeyConcurrencyLeaseIfNeeded` 与号池 acquire 的先后）。

### C. 可观测与 UI
- 审计（`src/plugins/request-audit/audit-event.js`）新增 `providerQueueWaitMs`、`providerQueueOutcome`（direct/granted/timeout/cancelled/queue_full/coordination_lost）。
- 状态接口：在现有 runtime/provider 状态接口中按渠道返回 `{ keyId(脱敏/名称), waiting, weight }` 与总数、上限。
- UI：Key 编辑弹窗加「调度权重」输入，去掉模式选项；i18n。
- 全局队列上限配置项（如 `PROVIDER_POOL_QUEUE_MAX_WAITERS`，默认 1000）。

### D. 数据迁移（只实现+本地验证；生产执行另行授权）
- 在 key-manager 加载时一次性迁移，store 级标记（如 `migrations.schedulingWeightV1`）防重复：
  - M1：等待时间严格等于 300000 → 60000（启用与停用都改），其他值不动。
  - M2：旧模式非 enforce 且并发上限>0 → 并发上限清 0（生产恰为 3 个 Key；用规则而非硬编码名称）。
  - M3：模式字段按新规则派生（不删除）。
- 另提供 dry-run 脚本 `scripts/ops/` 下输出脱敏差异汇总（只打印计数和 Key 名称，不打印 key 值），以及发版前备份步骤写入文档。

## 测试（Jest + 本地 Redis，`npx jest <路径>`）
覆盖交接 12 条验收：权重 10:1 ≥500 次分配±20%；单 Key 能打满无多余排队；Key 层+号池层总等待≤期限且错误码不变；并发与排队上限都为 0 的 Key 在号池层排队；并发 20 排队 0 的第 21 个立即 429；全局队列满立即 429；断开立即出队且名额/槽位释放；Redis fail-open 不限并发 Key 放行；官 key 渠道满仍立即 429；≥2 Worker（两个 coordinator 实例共用 Redis）比例与期限成立；迁移只改应改字段；luna 满时排队不走官 key；现有 Gemini 排队、Key 层排队、edge-auth 测试全部通过；最后跑 `scripts/ops/build-image.sh` 的测试门禁集合（`tests/provider-pool-`、`tests/antigravity-`、`tests/runtime-`，`--runInBand`）。

## 风险
- 96 个原非 Enforce Key 号池满时从立即 429 变为最多排 60s。
- 无开关，回滚 = 旧镜像；因 M3 保留镜像字段，旧版本可直接读迁移后配置。
- 与未提交的 Codex 出口加固改动合并时冲突（`provider-pool-manager.js`、`redis-lease-coordinator.js`、`service-manager.js`、`gpt-mixed-routing.js`），且其 `lunaCapacityFallback` 必须对 luna 关闭或仅在号池排队超时后触发。

## 实施补充（2026-12-10）

- v2 优先：取消轮次交接。`provider-weighted-queue-lua.js` 包装现有 acquire/release/RPM Lua 为函数，dispatch 原子占槽；无 group 参数存在于基线 acquire，保留基线规范化参数、affinity、routedProviderKey、RPM 与 model cooldown/probe。
- 队列按 bootId 隔离，批量 pump 同时 dispatch 和所属 Worker 认领，单次最多 128 次抽签；不可服务 Key 本轮排除。grant claim TTL 为 2 秒，fencing token 原子认领后元数据删除，避免重复认领。
- 现场实测 Docker Redis 时钟比 Windows 快约 1.4 秒。实现通过剩余预算转换 Redis deadline，Key 层保留一次性本地 deadline，不直接跨时钟比较绝对值；edge 等待时间完全使用 Redis TIME。
- 旧版 normalizeKeyData 展开未知字段，故采用 schedulingWeight 存在作为 Key 级迁移标记；顶层标记不可用。只控制 Worker 迁移，先备份/原子落盘再发送配置同步。
- potluck 独立页面既有 UI 全中文且未加载 i18n，本次沿用页面语言并为共用 i18n 字典补充中英 schedulingWeight 文案。


## 接续实现最终验收（2026-12-10 13:01）

- 工作分支 `yyn/codex-scheduling-weight`，HEAD/基线均为 `0700d64`。未 commit/push，未 SSH、生产写入、真实付费调用或构建发布。仅在本 worktree 编辑。
- v2 1/2：原生 acquireSlot → _acquireCoordinatedLease → acquireWeighted；mixed pool 与 gpt-mixed-routing 的 acquire 统一经过 coordinator ACQUIRE Lua 的队列门禁，非 luna 不排队且不能插队。新增 Lua 包装复用原 acquire/release/RPM 逻辑，原子抽签并授予租约，保留规范化候选和 affinity/routedProviderKey/model cooldown/probe。
- v2 3/5：request aborted / response close 立即中止 scope 并 Lua 取消；统一选路前一次 Key 租约，覆盖 fixed/restricted/pool、Codex/官 Key/Gemini。续租失败传递对应请求 scope（避免共享 Key poller 的 ALS 归属串线），撤销号池等待，活动请求也返回 503。晚到 Key / provider grant 均释放。
- v2 4：每 Worker/Codex 渠道一个 75ms pump；RPM 等阻塞时按最小 retryAfter 退避 dispatch，继续批量 claim；release 唤醒。每次最多 128 次抽签，防止 Lua 独占 Redis。
- v2 6：请求级 deadline 只初始化一次；edge waitedMs 缺失为 0，已验证的 edge 等待只累计一次，本地 limiter 直接准入 0ms、排队只记实际间隔；晚到或重试不重置期限。
- v2 7：luna 有符合条件的 Codex 候选时禁用通用 fallback；timeout/queue_full 的 terminalProviderQueue 穿透渠道链与模型 mapping。无符合条件 Codex 候选仍保留既有 mixed fallback。
- v2 8/9：控制 Worker 执行 M1/M2/M3，先备份、原子落盘再发 potluck_key_config_sync；execution 不迁移文件。canonical 优先后再派生镜像，schedulingWeight Key 级标记保留旧写回兼容。API/序列化/UI 去除模式选项；0 上限在健康和 fail-open 路径均为 disabled，不产生 Key 并发限流。legacy concurrencyMode 沿用 enforce/shadow 的旧镜像格式，供旧版读取，上限 0 的 shadow 不限流。
- v2 10：确定性同时到达、两独立 Node 进程 FIFO、异构候选跳过、1000 等待者、慢 acquire、abort 与成功竞态、Worker 死亡 grant 回收、owner/fence 仅认领一次、boot 变化、Key 续租失败、零残留、HTTP 跨渠道 Key 并发、预算不重置、完整 luna fallback、迁移与混版本均有回归。

### 新鲜测试结果

环境：`RPM_TEST_REDIS_PORT=16389`、`EDGE_ADMISSION_TEST_REDIS_PORT=16389`，使用本任务临时 redis:7-alpine。

```powershell
npx jest tests/provider-pool- tests/antigravity- tests/runtime- --runInBand --testPathIgnorePatterns=tests/runtime-usage-event-store.test.js
```

最终 65 suites passed、1 suite skipped；544 passed、0 failed、2 skipped，进程 exit 0。已有基线为 540 passed、0 failed、2 skipped。

```powershell
npx jest tests/edge-auth-service.test.js tests/edge-admission tests/request-handler-edge-admission.test.js tests/request-handler-provider-leases.test.js tests/potluck-key-concurrency-limiter.test.js tests/potluck-key-concurrency-ui-source.test.js tests/potluck-key-ui-layout-source.test.js tests/potluck-key-config-sync-ack.test.js tests/potluck-scheduling-policy.test.js tests/api-potluck-key-routing.test.js tests/gpt-mixed- tests/provider-weighted-queue.test.js tests/gemini-restricted-routing.test.js tests/gemini-elastic-http-error-response.test.js tests/gemini-diagnostics.test.js --runInBand
```

最终 20 suites passed；246 passed、0 failed、0 skipped，进程 exit 0。旧 related 基线仅覆盖其中部分文件，为 103 passed、0 failed、8 skipped；本次启用了真实 Redis 集成并增加验收用例，数量不可逐项直接相减。

- 两 coordinator / 两 Worker：固定随机种子，600 次分配 heavy=543、light=57，10:1 权重实测比 9.526315789473685:1，在 8–12 范围内；每 Key FIFO，最终 provider leases=0、weighted keys=0。
- 两实际 Node 子进程共享 Redis 的 FIFO 用例通过。
- 1000 等待者 / 2 Worker：450ms 内 7 次 pump Redis 调用，poll=75ms；此数不含一次性的 1000 次 enqueue 与取消调用。
- 真实临时 Docker Redis 重启 smoke：status=503、code=COORDINATION_UNAVAILABLE、命名空间残留键=0。
- 独立于项目源码执行 better-sqlite3 :memory: 打开仍报缺少 native binding；额外 SQLite 使用统计扩测已停止，不纳入通过计数，也未改/安装原生依赖。
- 基线 Antigravity 初始化测试存在 Cannot log after tests are done（baseline-gate.log 同样有证据）；3 个只测初始化的 fixture 补上 fetchAvailableModels mock 后最终 gate exit 0。未改生产 Antigravity 行为或削弱断言。
- 新引入断言失败：最终为 0。门禁原有后台日志问题已修复测试夹具；SQLite 环境限制仍存在。
- `git diff --check` 通过。

### 实现索引

- 原子队列与 claim：src/runtime/provider-weighted-queue-lua.js:3；客户端取消、deadline、pump：src/runtime/provider-weighted-queue.js:36、90。
- coordinator 公共 acquire 禁插队：src/runtime/redis-lease-coordinator.js:68、829；weighted 接口：936、961、969；Key renew scope：1390、1525。
- 号池入口：src/providers/provider-pool-manager.js:2114、2587、2608；luna/fallback：4581。
- 统一 Key 租约和预算：src/services/service-manager.js:543、1355、1497；HTTP 断开/lease loss：src/handlers/request-handler.js:239、412。
- 实际 Key 等待：src/plugins/api-potluck/key-concurrency-limiter.js:34、88；edge 等待：src/edge-auth/edge-admission.js:146、165；fail-open 0：src/edge-auth/edge-auth-service.js:220。
- 迁移：src/plugins/api-potluck/scheduling-policy.js:7、key-manager.js:1667；UI/管理序列化：static/potluck.html:1933、api-routes.js:95、key-manager.js:2835。
- 状态与审计：src/services/ui-manager.js:129、src/plugins/request-audit/audit-event.js:388。
- 测试：tests/provider-weighted-queue.test.js，tests/fixtures/provider-weighted-worker.mjs，tests/gpt-mixed-service-manager.test.js:167，tests/api-potluck-key-routing.test.js:1023。

### 偏离与边界

- 无 Redis 的单 Worker 兜底保持原先满即 429；新队列依赖 Redis，与定稿一致。
- Lua 每次最多 128 次尝试，更多 Key 分后续 pump 继续处理；这是控制脚本开销的有界批处理。
- 回滚 legacy concurrencyMode 用 shadow 表示不限，canonical 用 disabled；仅为旧读写格式兼容，界面与新策略不使用模式开关。
- 没有生产灰度/迁移、真实账号验收、Docker 镜像构建、浏览器 UI 人工视觉验收；均不声称完成。
- 本次未跟踪的 .plans 脚本、JSON 与日志清理，仅保留本文件；仓库原先跟踪的 current.md/runlog.md/summary.md/questions.md/status.json 与 archive 不作删除。


### 最终工作区与清理

本次测试 Redis `codex-weight-test-redis` 与 `codex-weight-resume-restart` 已删除（含其匿名卷），复查没有 codex-weight 容器。本次 .plans 未跟踪临时文件均已删除，保留本计划和仓库原有跟踪文件。未提交。

`git status --short`：

```text
 M src/edge-auth/edge-admission.js
 M src/edge-auth/edge-auth-service.js
 M src/handlers/request-handler.js
 M src/plugins/api-potluck/api-routes.js
 M src/plugins/api-potluck/key-concurrency-limiter.js
 M src/plugins/api-potluck/key-manager.js
 M src/plugins/request-audit/audit-event.js
 M src/providers/provider-pool-manager.js
 M src/runtime/provider-lease-scope.js
 M src/runtime/redis-lease-coordinator.js
 M src/services/service-manager.js
 M src/services/ui-manager.js
 M static/app/i18n.js
 M static/potluck.html
 M tests/antigravity-initialization-concurrency.test.js
 M tests/api-potluck-key-routing.test.js
 M tests/edge-admission-redis.integration.test.js
 M tests/edge-auth-service.test.js
 M tests/gpt-mixed-service-manager.test.js
 M tests/potluck-key-concurrency-limiter.test.js
 M tests/potluck-key-concurrency-ui-source.test.js
 M tests/provider-pool-fallback-error-semantics.test.js
 M tests/provider-pool-redis-coordination.test.js
 M tests/request-handler-edge-admission.test.js
?? .plans/2026-12-10-codex-scheduling-weight.md
?? docs/codex-scheduling-weight.md
?? scripts/ops/codex-scheduling-weight-dry-run.mjs
?? src/plugins/api-potluck/scheduling-policy.js
?? src/runtime/provider-weighted-queue-lua.js
?? src/runtime/provider-weighted-queue.js
?? tests/fixtures/provider-weighted-worker.mjs
?? tests/potluck-scheduling-policy.test.js
?? tests/provider-weighted-queue.test.js
```

`git diff --stat`（Git 默认不含尚未跟踪的 9 个新增文件）：

```text
 src/edge-auth/edge-admission.js                    |  17 +++-
 src/edge-auth/edge-auth-service.js                 |  15 +--
 src/handlers/request-handler.js                    |  20 +++-
 src/plugins/api-potluck/api-routes.js              |   7 +-
 src/plugins/api-potluck/key-concurrency-limiter.js |  40 ++++----
 src/plugins/api-potluck/key-manager.js             |  45 +++++----
 src/plugins/request-audit/audit-event.js           |   2 +
 src/providers/provider-pool-manager.js             |  25 ++++-
 src/runtime/provider-lease-scope.js                |   3 +-
 src/runtime/redis-lease-coordinator.js             | 103 ++++++++++++++++++---
 src/services/service-manager.js                    |  76 +++++----------
 src/services/ui-manager.js                         |   2 +-
 static/app/i18n.js                                 |   2 +
 static/potluck.html                                |  64 ++++++-------
 .../antigravity-initialization-concurrency.test.js |   6 ++
 tests/api-potluck-key-routing.test.js              |  52 ++++++++++-
 tests/edge-admission-redis.integration.test.js     |  11 +++
 tests/edge-auth-service.test.js                    |   7 +-
 tests/gpt-mixed-service-manager.test.js            |  62 +++++++++++++
 tests/potluck-key-concurrency-limiter.test.js      |  23 ++++-
 tests/potluck-key-concurrency-ui-source.test.js    |   5 +-
 .../provider-pool-fallback-error-semantics.test.js |   1 +
 tests/provider-pool-redis-coordination.test.js     |  50 ++++++++++
 tests/request-handler-edge-admission.test.js       |  26 +++++-
 24 files changed, 499 insertions(+), 165 deletions(-)
```


## 2026-12-10 阻断项修复复验（implementation sub-agent）

只在当前 worktree 修改，未 commit/push、SSH、改全局配置或调用付费 API。

### 修复与回归用例

1. 排队期限只限制等待：`src/runtime/provider-weighted-queue.js:46,74` 移除占槽前 deadline 拒绝，直接租约先返回；Lua `src/runtime/provider-weighted-queue-lua.js:63` 先原子尝试无人排队直接占槽，再判断过期。`src/services/service-manager.js:551` 不再在成功 Key 占槽后拒绝过期预算，改为将 deadline 传入 limiter；`src/plugins/api-potluck/key-concurrency-limiter.js:53,104` 仅在真正需要等待时拒绝过期预算。用例：`expired queue deadline still allows an idle pool and a retry direct lease`；`expired budget permits immediate Key admission with limit %s`（0、1）。
2. edge 单次续租失败只告警：`src/handlers/request-handler.js:418` 恢复 TTL 容忍；仅在号池等待计数大于 0，且 TTL 到期或 status 明确 invalid 时取消队列。`src/runtime/provider-weighted-queue.js:61,87` 维护请求级等待计数；`src/handlers/request-handler.js:244` 已有 headers 后只 destroy，不追加错误 JSON。用例：`renew ok=false warns and lets an in-flight response complete`；`edge renewal %s only cancels confirmed lost provider queue`（transient、invalid、ttl）；`coordination loss after SSE headers never appends error JSON`。
3. fail-open unlimited：`src/edge-auth/edge-auth-service.js:219` 先按 canonical 优先解析 Key 上限，0 直接 disabled；override 仅作用于正上限。用例：`explicit fail-open cap never overrides unlimited canonical concurrency`；`positive canonical fail-open limit honors override`。
4. mixed Antigravity：`src/providers/provider-pool-manager.js:2150,2154` 恢复调用 `_acquireCoordinatedLease`，保留原先 `acquireWithProviderQueue` 账号队列。用例：`mixed Antigravity candidates retain coordinated per-account queue acquisition`。
5. 回收 grant：`src/runtime/provider-weighted-queue-lua.js:80,135` pump 返回 expiredIds（含已删除或租约缺失）；`src/runtime/provider-weighted-queue.js:103` 立即以 429 / claim_expired 结束等待，不再空等总期限。用例：`live waiter whose grant claim expired terminates immediately and releases Key`。测试暂停所属 Worker 的 pump，验证 Redis 中已有 grant 并按 Redis TIME 等待 claimUntil，避免原测试的调度竞态。
6. 补充完整服务链与资源释放：`tests/gpt-mixed-service-manager.test.js:198,240` mock 终止错误链和真实 Redis 满池超时链，均通过 getApiServiceWithFallback，最终 429，不创建 official Key adapter；真实 Redis 用例还断言 Key 名额可重新获取。`tests/request-handler-edge-admission.test.js:406,428` handler close 和真实 HTTP socket disconnect 均断言 Key active、provider slots 从 1 归零。`tests/potluck-scheduling-policy.test.js:7` 剔除目标迁移字段后，对迁移前后整个其余对象执行 toEqual，未放宽断言。

### 执行结果

- 修复前 RED：`RPM_TEST_REDIS_PORT=16389 npx jest tests/provider-weighted-queue.test.js tests/gpt-mixed-service-manager.test.js tests/edge-auth-service.test.js tests/request-handler-edge-admission.test.js tests/provider-pool-redis-coordination.test.js tests/potluck-scheduling-policy.test.js --runInBand --silent`：5 suites failed / 1 passed；7 tests failed / 110 passed / 0 skipped，14.87s。
- 第一轮 GREEN（同上，增加 HTTP close 用例）：6 suites passed；118 tests passed / 0 failed / 0 skipped，15.081s。
- 门禁：`RPM_TEST_REDIS_PORT=16389 npx jest tests/provider-pool- tests/antigravity- tests/runtime- --runInBand --testPathIgnorePatterns tests/runtime-usage-event-store.test.js --silent`：65 suites passed / 1 skipped；545 tests passed / 0 failed / 2 skipped，10.131s。跳过的 runtime-openai-quota-redis 随后在最终定向命令设置 QUOTA_TEST_REDIS_PORT 后通过；runtime-usage-event-store 按任务要求排除。
- 关联全量：`RPM_TEST_REDIS_PORT=16389 npx jest edge-auth potluck gpt-mixed request-handler weighted-queue --runInBand --silent`：26 suites passed / 5 failed；336 tests passed / 37 failed / 0 skipped，93.844s。失败套件：api-potluck-persistence、api-potluck-key-usage-summary、potluck-monthly-usd-limit、potluck-request-rate-store、request-audit-potluck-link。明确错误包括 `Could not locate the bindings file`（better-sqlite3 / Node 24.12.0 / ABI node-v137-win32-x64）；persistence 同时出现超时和衍生计数断言失败，未单独证明每条失败均由绑定缺失导致，不能声称整体全绿。未安装依赖或改动测试规避环境问题。
- 完整真实 Redis 服务链单独验证：`RPM_TEST_REDIS_PORT=16389 npx jest tests/gpt-mixed-service-manager.test.js --runInBand --silent`：1 suite passed；13 tests passed / 0 failed / 0 skipped，1.292s。
- 最终定向（RPM_TEST_REDIS_PORT、EDGE_ADMISSION_TEST_REDIS_PORT、QUOTA_TEST_REDIS_PORT 均为 16389）：`npx jest tests/provider-weighted-queue.test.js tests/gpt-mixed-service-manager.test.js tests/edge-auth-service.test.js tests/request-handler-edge-admission.test.js tests/provider-pool-redis-coordination.test.js tests/potluck-scheduling-policy.test.js tests/edge-admission-redis.integration.test.js tests/runtime-openai-quota-redis.test.js --runInBand --silent`：8 suites passed；144 tests passed / 0 failed / 0 skipped，16.038s。此前一次新 grant 回收用例暴露测试竞态，修正为受控 pump 和 Redis TIME 后通过，未放宽断言。
- `git diff --check`：通过。

结论：六项修复和定向验收已完成；关联回归因上述环境/持久化失败，未满足“全部通过”的整体完成条件，交主会话处理。测试容器和本轮临时日志将在交付前删除。

`git diff --stat`（整个现有功能工作区，包含此前实现，Git 默认不含未跟踪新增文件）：

```text
 src/edge-auth/edge-admission.js                    |  17 ++-
 src/edge-auth/edge-auth-service.js                 |  16 +--
 src/handlers/request-handler.js                    |  33 +++++-
 src/plugins/api-potluck/api-routes.js              |   7 +-
 src/plugins/api-potluck/key-concurrency-limiter.js |  42 ++++----
 src/plugins/api-potluck/key-manager.js             |  45 +++++---
 src/plugins/request-audit/audit-event.js           |   2 +
 src/providers/provider-pool-manager.js             |  21 +++-
 src/runtime/provider-lease-scope.js                |   3 +-
 src/runtime/redis-lease-coordinator.js             | 103 +++++++++++++++++--
 src/services/service-manager.js                    |  73 ++++---------
 src/services/ui-manager.js                         |   2 +-
 static/app/i18n.js                                 |   2 +
 static/potluck.html                                |  64 +++++-------
 .../antigravity-initialization-concurrency.test.js |   6 ++
 tests/api-potluck-key-routing.test.js              |  52 +++++++++-
 tests/edge-admission-redis.integration.test.js     |  11 ++
 tests/edge-auth-service.test.js                    |  20 +++-
 tests/gpt-mixed-service-manager.test.js            | 104 +++++++++++++++++++
 tests/potluck-key-concurrency-limiter.test.js      |  23 ++++-
 tests/potluck-key-concurrency-ui-source.test.js    |   5 +-
 .../provider-pool-fallback-error-semantics.test.js |   1 +
 tests/provider-pool-redis-coordination.test.js     |  59 +++++++++++
 tests/request-handler-edge-admission.test.js       | 114 ++++++++++++++++++++-
 24 files changed, 660 insertions(+), 165 deletions(-)
```

清理复查：临时 Redis 容器 codex-weight-fix-redis 已 docker rm -f -v 删除，docker ps -a 名称过滤无结果；本轮 8 个 fix-*.log 已按绝对工作区路径逐个删除并复查不存在；最终 git diff --check 通过。

## 生产事故修复（2026-12-10）

范围：仅当前 worktree，基线 HEAD `edae754`；未 commit/push、SSH、生产操作或写入凭据。生产已回滚，本节是本地修复和测试证据，不代表已重新发布。

### 根因与修改

- 根因：`ensureLoaded()` 在外层加载 try 内调用同步原子写；`atomicWriteFileSync()` 使用 `writeFileSync(fd, ...)`，security-hardening 仅按路径授权，数字 fd 被解释为 configs 外路径而拒绝。异常进一步进入加载 catch，把整份 Key 存储替换成空对象。
- 正常持久化：`persistIfDirty()` 使用 `atomicWriteFile()`，先以 configs 下临时路径调用 `fs.promises.open()`，再调用返回的 `FileHandle.writeFile()/sync()/close()`，最后路径 rename；没有调用被拦截的 `fs.writeFileSync(number)`。新增真实安全钩子测试同时执行 `updateKeyName()`，覆盖该异步落盘路径并断言 `persistencePending=false`。
- `src/utils/file-lock.js:123`：同步原子写改成 `writeFileSync(tempPath, data, {encoding, mode, flag:'wx'})`，再以路径 `openSync(tempPath,'r+')`、fsync、close、rename；保留同目录原子替换、0600 和独占临时文件，未放宽任何安全钩子。关闭 fd 时也正确处理 fd=0。
- `src/plugins/api-potluck/key-manager.js:1672`：在独立 try 中迁移副本；configs 下按路径写 `.pre-scheduling-<hash>.bak` 并核验备份内容；原子落盘成功后才替换待加载对象。迁移、备份或写盘失败只记录 error，继续 normalize 原始对象，下次进程启动再次尝试；不会把迁移副本留在内存。
- `src/plugins/api-potluck/key-manager.js:1692`：先将已持久化数据赋给控制 Worker 的 keyStore，再发布配置同步；同步发布异常也单独记录 error，不再清空 Key 存储。
- 仍只有 control / 单进程迁移写盘，execution 不迁移、不写文件，通过 `applyKeyStoreSyncEvent()` 更新已有内存。新增真实用例先将 execution 加载为旧配置，再验证迁移事件可更新 weight、并发和排队时间且不改变落盘内容。
- 检查 `scheduling-policy.js` 与 `api-routes.js`：两者均无 `writeFile/openSync/atomicWrite/rename` 文件写调用；管理路由沿用 key-manager 的已有异步持久化入口，没有另一个新增 fd/越界写入口。

### 一致性窗口与行为

选择同等安全的同步路径方案，没有采用 30s deferred dirty 方案：迁移副本 → 备份核验 → 临时路径写入/fsync/rename → keyStore 赋值 → 同步事件，全部在一个同步调用中完成。控制 Worker 的请求事件不能在其间插入，因此没有新增的 30s/60s 调度等待窗口；对控制 Worker 可观察的内存/文件窗口是 0 个事件循环轮次。写盘失败则内存、文件都保留原配置，短期沿用旧并发/排队值，下一次启动重试。

执行 Worker 原配置到新配置的间隔是现有 IPC 传输/应用时间；新启动 execution 若在 rename 后加载文件，会直接得到新值，已加载旧值的 execution 则由事件更新。edge-auth 的现有策略 watcher 默认 `EDGE_AUTH_POLICY_POLL_MS=1000`，健康事件循环下最多一个 1000ms 轮询周期加文件读取/策略应用耗时内切换；其间沿用旧策略。重启后的初次策略加载会直接读取新文件。

不能把上述 1000ms 称为故障条件下的硬上界：文件系统挂起、进程暂停、IPC 不通或发布器异常时，没有可证明的有限最长时长。此次修复没有新增异步一致性延迟或放宽发布门禁；正式切流前必须确认 potluck Key 配置 epoch/revision 与所有 execution 收敛（`pendingWorkerCount=0`），并确认 edge-auth 已加载新策略。仅在该门禁满足、且接受健康运行时短暂沿用旧策略的条件下可切流；本次没有执行生产验证，不能把 IPC/edge 收敛写成生产已通过。

### 真实 RED / GREEN 与回归

新增 `tests/potluck-scheduling-security-hardening.test.js:10`，参数化测试名：`%s keeps the key store usable and respects durable configuration ordering`，模式为 success、write-failure（注入 rename 写盘失败）、backup-failure（备份目标为目录）、execution、publish-failure。每例独立 Node 子进程、真实导入 `security-hardening.js` 安装生产钩子，再从真实插件函数调用 `listKeys()` 触发 ensureLoaded，没有 mock 安全判定或 key-manager；为隔离 cwd 夹具，在启用钩子前预加载模块与原生 SQLite binding，ensureLoaded、同步/异步写入及配置应用均发生在钩子启用后。success 同时校验备份原文、文件迁移字段、事件记录、execution 应用和 edge-auth 策略读取。

| 命令 | suites | tests passed / failed / skipped | 结果 |
| --- | --- | --- | --- |
| 修复前 `npx jest tests/potluck-scheduling-security-hardening.test.js --runInBand --silent` | 1 failed | 1 / 4 / 0 | RED；实际出现 `plugin_security_denied`、`fs.writeFileSync` target=`3`、`Failed to load key store`，Key 数量 0 而非 1；execution 场景通过 |
| 修复后 `npx jest tests/potluck-scheduling-security-hardening.test.js tests/api-potluck-key-routing.test.js tests/potluck-scheduling-policy.test.js tests/file-lock-timeout-cleanup.test.js --runInBand --silent` | 4 passed | 39 / 0 / 0 | GREEN；最终含 execution sync、edge policy 和异步 FileHandle 写入断言，2.438s |
| `npx jest tests/provider-pool- tests/antigravity- tests/runtime- --runInBand --testPathIgnorePatterns tests/runtime-usage-event-store.test.js --silent` | 65 passed / 1 skipped | 545 / 0 / 2 | 7.831s；runtime-openai-quota-redis 因未设置 QUOTA_TEST_REDIS_PORT 跳过两例；runtime-usage-event-store 按任务要求排除 |
| `npx jest potluck edge-auth --runInBand --silent` | 24 passed | 256 / 0 / 0 | 25.477s；此前受 SQLite binding 影响的 persistence/usage 等套件现全部通过 |
| `git diff --check` | - | - | 通过 |

测试夹具均使用合成 Key；`.scheduling-hardening-*` 临时目录已由各测试 finally 清理，工作区 configs 下复查无残留。未启动长期进程，未使用远程服务或生产配置。
