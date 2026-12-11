# Beeip 重试与取消复验（2026-12-11）

基线：`3af1fa7d`，兼容参照：`713db7ad`。本次仅本地离线 mock、假时钟和测试；未 push、merge、访问生产、调用付费接口或修改真实配置。汇总证据见同目录 `2026-12-11-beeip-retry-abort-evidence.json`。

原始 Jest JSON、日志和并发测量保留在本机 `%TEMP%/beeip-review-source-<run-id>`，不随源码提交。

以下 1–8 节保留上一轮历史证据；其中无 reset 的永久等待、pending acquire 主动取消和最终测试范围由第 9 节更新。

## 1. B1：冷却和上游预算

- 去掉 `poolDeadlineRetry` 对 `shouldAttemptCredentialSwitch` 的旁路。pool 等待重试同样受 `maxRetries`、请求级上游尝试预算和 Codex 重试窗口约束；等待后窗口过期会释放刚拿到的 slot，停止上游请求。
- pool 的零、负数、过去日期、缺失、乱码 Retry-After 回退到现有 `RATE_LIMIT_COOLDOWN_MS` / `RATE_LIMIT_COOLDOWN_JITTER_MS` 策略，沿用现有最大冷却配置，不再用另一组 Codex 常量作为 pool 默认。正数 Retry-After 仍按现有上游提示处理。
- 配额耗尽优先使用上游正文 reset；五天重置不再截为 300 秒。pool 选号及等待可行性检查排除重置前的配额账号；没有 reset 的配额耗尽等待显式恢复，不按短冷却重新尝试。
- 等待者重查间隔加入独立抖动（100–500ms）。
- 定向证据：Retry-After=0 和缺失分别只调用 **3 次**（maxRetries=2，上游预算=3），每两次间隔 **>=3000ms**；两类配额耗尽均只调用 **1 次**，重置保留 **432000000ms**。
- 20 个并发、上游延迟 500ms、40 秒窗口、确定性随机种子：**60 次**调用，重试阶段任意连续 100ms 内峰值 **9 次**。最初同时进入的 20 次请求仍产生 **20 次初始峰值**，不能把 9 写成包含首次请求在内的全程峰值。对照终验提供的数据为 240 次、峰值 20；本轮未重跑该旧版全量压力样本。

## 2. B2：等待可行性与原始错误

- 新增仅供 Codex pool 使用的可行性判断：候选需满足 plan、模型、启用和健康要求；slot 满载可以等待释放，冷却/配额重置必须早于剩余 deadline。
- 所有候选在 deadline 内都不可能恢复时立即结束；保留捕获到的原始选号错误。长冷却及 free plan 仍返回 `429 / code=429 / details.reason=CODEX_QUOTA_EXHAUSTED`，不改成并发超时。
- 等待期间禁用、配额变为五天不可恢复会提前退出，Key lease 随失败释放；分布式 acquire 正在等待时用内部取消信号结束排队，外部客户端取消仍为 499。
- 假时钟用例覆盖初始长冷却/free、150ms 后禁用或耗尽、满载后释放、短冷却后恢复、40 秒原 deadline、取消。新增不可恢复用例在 600ms 观察点前均已退出。

## 3. B3：固定 Key 兼容

- `RATE_LIMIT_COOLDOWN_ENABLED=false` 时，pool 的短暂 429 仅写请求内冷却表，不写全局账号冷却，固定 Key 可以继续使用同一账号。
- `=true` 时仍写账号冷却，固定 Key 返回 `FIXED_CREDENTIAL_UNAVAILABLE`，保留原有行为。
- 两种配置均有定向测试；关闭冷却的用例已在 `3af1fa7d` 复现失败。

## 4. B4：断开后的账号标记

- Unary/stream 的取消提前返回移到账户 quota、冷却、健康标记之后；取消只跳过后续换号和重试。
- Codex adapter 仍抛 `499 REQUEST_ABORTED`，同时内部保留已经收到的上游错误供外层标记。否则真实 adapter 会先吞掉 quota 429，只有 mock handler 测试通过仍不足以验收。
- 覆盖 unary/stream × Codex、openaiResponses-custom、Gemini CLI、Antigravity 的断开标记；另用真实 Codex service + mock Axios 验证两种模式。
- 本地 RPM/策略拒绝属于未发送的请求，取消时在释放 slot 后直接退出，不启动备用选号；该保护也有 unary/stream 先失败再通过的用例。
- Codex 普通请求和 image edit 的 attempt 均收尾为 `client_aborted`，不再停留 `started`。

## 5. 其他问题与队列位置

- `capacityExhausted` 的历史累计会让后续轮次一直等待：在每次 pool 等待重查前清空本轮诊断，保留单轮 fallback 聚合语义。
- 诊断 `attempts` 最多保留 32 项；有 80 次选择的上限测试。
- 账号禁用期间不再等待完整 deadline；正在 weighted acquire 的 waiter 也有提前取消测试。
- **仍保留冷却边界重新入队**：当其他账号到达冷却恢复点，需要刷新候选集合，目前会结束本轮 weighted waiter 并重新入队。权重和原始 deadline 保留，但原队列位置/等待年龄会丢失，频繁冷却可能影响公平性。保留队列 ID 同时动态更新 Redis 候选集合需要修改加权队列协议，本轮未扩大到该改造。普通满载等待不会每 100ms 重新入队。

## 6. 失败用例与验证数字

- 新增回归在 `3af1fa7d` 源码回放：26 failed、1 passed、50 因筛选 skipped。B1/B2/B3/B4 都有实际失败。weighted pending 用例补齐显式 signal 后单独重新对照基线，仍以“未提前结束”的断言失败；源码逐字节恢复。
- 最终定向验证（3 个改动测试文件 + image-edits-multipart）：4 suites、**163 passed / 0 failed / 0 skipped**。
- 指定完整套件只运行一次：**176 suites passed、1 failed、1 skipped；1639 tests passed、1 failed、2 skipped，共 1642**，耗时约 38 秒。
- 唯一失败：`service-manager-provider-error-semantics.test.js` 的 `keeps Gemini Key concurrency scoped to pool routing` 静态源码断言，为已明确的基线失败。本轮未放宽断言。其余列出的基线失败本次未复现。
- 全套完成后的静态对比发现无等待 pool 仍受 3af1fa7d 的策略改动影响，随后追加配置门禁、请求级等待标识及取消后的本地 RPM 提前退出保护，并最终运行上面的 163 项定向验证。按“全套只跑一次”要求没有再次运行全套，因此 **1639/1/2 对应追加兼容门禁前的源码**，不能称最终提交的完整全套结果。新增无等待兼容 4 项在 713db7ad 上对照均通过，在追加门禁前的实现上均失败；另补了 2 项缓存服务等待配置与当前请求不一致的测试。
- `git diff --check` 通过。

完整命令：

```text
npx jest tests/provider-pool- tests/runtime- tests/codex tests/api-potluck tests/potluck- tests/request-audit tests/upstream- tests/service-manager --runInBand --silent --json --outputFile=.plans/review-final-tests.json
```

## 7. 验证边界

- 所有压力数字来自离线本地 slot/mock 上游与假时钟，不能当作真实上游吞吐或真实 Redis 多 worker 压测。
- 取消、晚到 grant、账号 slot 与 Key lease 释放由现有 runtime/provider queue 用例和新增定向用例覆盖；未执行真实跨进程租约故障注入。
- 最终提交的无等待兼容门禁和本地 RPM 取消保护只做了定向复验，完整套件没有重复执行。
- 未做生产配置迁移，未改 group 路由策略，未新增源文件。

## 8. 非 pool 路径相对 713db7ad 的变化

不能笼统描述为“非 pool 完全无变化”。本次功能保留非 pool 的选号、冷却配置及 Codex 同账号一次 429 重试策略；但贯通取消信号后，group/固定 Key/其他 provider 的可取消等待会提前退出并使用 `499 REQUEST_ABORTED`，不再继续等待或换号。换号前账号 slot 提前幂等释放，请求级 Key lease 保持到请求结束。客户端断开后仍处理已知 quota/冷却/健康标记，再跳过重试；attempt 和审计终态收尾为 `client_aborted`。流式已发出数据后不换号。未配置 pool 等待时间时继续走原始即时选号路径，不进入新增等待器，并保留 713db7ad 的 Codex 同账号一次 429 重试和后续换号等待；新 pool 策略仅在 queueTimeoutMs>0 时启用，请求级 Symbol 标识避免缓存 service 沿用其他 Key 的等待配置。


## 9. B5 与小项复修（基线 19bc978b）

- B5：仅当 quota 恢复时间有限且尚未到期时，才加入选号前的 blocked。无恢复时间或无效时间的 quota 标记不再把可行性视为永久不可恢复，继续由原有配额过滤器按实际用量复核和恢复。
- 上游 `usage_limit_reached` 无 reset 时，pool 路径复用 `getRateLimitCooldownRecoveryTime` 及 `RATE_LIMIT_COOLDOWN_MS` / max / jitter 配置；默认恢复时间为约 30 秒，写入有限时间。上游明确 reset 仍优先使用且不截短。group、非 Codex 和无等待路径未加入这一分支。
- 三个复现均以最终回归测试在 `19bc978b` 源码回放确认：①本地用量 100% 后变为 0% 并清空选号快照，旧版 503，修复版选中；②反序列化的历史 null、缺失字段、无效日期标记，旧版均为 503，修复版均重新选中并标健康；③上游无 reset 配额耗尽一小时后新请求，旧版 503，修复版选中，且已写约 30000ms 的有限恢复时间。生产无需先修改这些历史标记即可重新评估；本轮未访问或修改生产配置。
- a：有限 quota 标记排除全部候选时，保留 `429 / code=429 / CODEX_QUOTA_EXHAUSTED` 的配额错误语义；不再经 null 转为 503。等待器已捕获的原始 429 对象继续原样返回。加强原有 quota-during-wait 用例后，旧版返回 503，修复版通过。
- b：删除 100ms 可行性轮询对正在进行的选号的主动取消。选号由自身 deadline 和外部取消约束，只有轮次之间才决定继续等待；2 秒慢选号打桩在 50ms 后变为暂不可行，旧版丢失结果，修复版保留原 grant，未重复选号或释放。原有“禁用后取消 pending acquire”测试改为“保留 pending，外部取消返回 499”。此要求覆盖上一轮主动取消行为；local slot 轮询仍会在轮次间发现禁用或 quota 变化并提前结束。
- c：文档本机 Temp 绝对路径已改为 `%TEMP%/beeip-review-source-<run-id>`；证据仅保留相对测试文件名、聚合计数和合成数据，原始 Jest JSON 不提交。
- 最终回归在基线回放：**7 failed / 1 passed / 39 skipped**，其中三个 B5 场景、慢选号和等待期间 quota 429 都有实际失败。源码随后逐字节恢复。
- 定向验证：**4 suites passed；170 tests passed / 0 failed / 0 skipped**。
- 最终源码的指定完整套件只运行一次，另包括 image-edits-multipart：**177 suites passed / 1 failed / 1 skipped；1732 tests passed / 1 failed / 2 skipped，总计 1735**。唯一失败仍为 `service-manager-provider-error-semantics / keeps Gemini Key concurrency scoped to pool routing` 已知基线静态断言；没有放宽测试。B1–B4、流式输出后不换号、499、取消及 lease/slot 用例通过。
- 验证限制：慢混合池为本地打桩，未做真实 Redis 多 worker / 真实上游验收；正在进行的选号即使候选后来全部不可用，也可能保留到原 deadline，此为本轮明确要求。无 reset 的 quota 使用有限默认冷却，不代表已确认上游额度恢复；后续请求仍按原配额过滤和请求重试预算执行。
