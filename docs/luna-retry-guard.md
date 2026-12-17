# Luna 出口观察与共享重试预算

本模块是可选的本地实现。`lunaRetry.egressMode` 与 `lunaRetry.budgetMode` 分别支持 `off`、`shadow`、`enforce`，缺省均为 `off`；`lunaRetry.retryEgressMode` 缺省为 `prefer`。没有修改真实配置、账号出口或生产服务。

## 作用范围与接口

- 普通首发以 `requestContext.lunaDeadline` 为非流式号池标记，仅对 Codex OAuth 的 Luna 候选生效。工具类请求可以参与首发出口健康调度。重放资格仍取决于内容、工具、会话状态、strict、总次数和剩余时间。
- 换号入口为 `getCodexNoContentAlternative(config, model, { providerType, providerUuid, signal, allowExpiredDeadline, retryCause })`。只有 `retryCause` 为 `timeout` 或 `ECONNRESET` 才记录出口故障。其他安全备选仍计入共享重试预算。
- 仍要求不同规范化 `codexAccountKey`，排除同一实际账号的所有 UUID。优先健康且有余量的不同固定出口，同组健康账号可即时回落。原 provider/model/plan/quota/RPM/cooldown/generation/strict/fair-queue/lease 限制继续由原路径执行。
- 备选没有新的等待队列。强制策略的附加选择阶段最多 750ms，受原请求取消和 Luna 剩余期限约束；各次观察自身的等待上限默认 150ms。失败或迟到授权不能成为可发送的账号授权。
- 审计读取 `requestContext.requestAudit.lunaRouting` 的 `sourceGroup`、`targetGroup`、`eligibleCount`、`crossGroup`、`reason`、`budgetRemaining`。group 是 `sha256:` 哈希。reason 使用有限代码，不复制异常原文、地址、账号或请求内容。

## 出口状态

以规范化 `PROXY_ID` 的哈希分组，不修改绑定，也不读取代理地址。未配置 `PROXY_ID` 的账号共用 direct 哈希组。此标识代表配置组，不证明不同标识背后一定是不同物理公网 IP。

默认 60 秒有限窗内，按规范化实际账户的哈希去重统计 timeout/completion timeout/ECONNRESET。单账户故障产生 suspect 降权；至少两个不同账户故障才打开该组的保护。重复的同一次 attempt 不重复计数。默认冷却 10 秒，加 ±20% 抖动，重复故障指数退避，最多 60 秒；故障 dedup 窗内至多保留 4096 个事件 token，分组故障证据按有限账户集合保存。

普通首发保留全部合格候选，携带出口健康优先级进入实际准入。Redis 在核对实时 RPM、并发、冷却和队列约束后才选择可发送账号。健康组或探测号满额时，其他合格账号仍可获得请求。排队后的派发沿用入队时的优先级。该排序不允许新来请求绕过已有等待者。

冷却结束后半开恢复，一组只允许一个 probe owner。取消、改选其他账号或请求结束时释放 owner，成功只清除自己仍持有的版本。迟到成功不能清除新故障。probe 使用正常业务请求和正常准入，不额外调用上游。`egressMode=enforce` 时重试不借用半开组。

所有候选仍经过原有健康、账号策略和模型过滤。Redis 中的余量来自当前 epoch 的总租约及 `:luna` 子组活跃集合；没有配置并发上限的账号不推测实际物理容量，只受原有准入和新增重试上限约束。

## 仅重试优先换出口

`lunaRetry.retryEgressMode` 支持 `prefer`（缺省）和 `off`，与 `egressMode`、`budgetMode` 相互独立。`prefer` 只排列安全换号时的备选账号，不影响普通首发，也不改变账号绑定的出口：

1. 其他出口中当前观察为健康的账号；
2. 其他出口中 suspect、open 或 half_open 的账号；
3. 原出口的其他账号，作为最后备选。

每一档仍由原有准入检查 RPM、并发、冷却和额度，没有立即可用的账号才进入下一档，不新增等待或发送次数。`egressMode` 和 `budgetMode` 均为 `off` 时没有健康观察，重试只在本地按“其他出口、原出口”排列，不访问 Redis；观察已开启但暂时不可用时也按此排列。`egressMode=enforce` 时 open、half_open 出口仍不参与重试，其余同样先排其他出口。任一其他策略为 `enforce` 且观察不可用时，不再换号重试。

未配置该字段就按 `prefer` 生效，无需写入配置；停用时设为 `off`。管理接口提交 `lunaRetry` 会整体替换，停用时须带上原有的两个 mode 和自定义参数。旧版本不认识这个字段，会把整个 `lunaRetry` 当作非法配置并关闭观察；若曾显式写入，回退镜像前先移除。

## 跨 worker 预算

Lua 使用 Redis TIME，在协调器原 namespace 下的独立 `:luna-retry:v1` 键中原子维护预算。只读取原 `:active:openai-codex-oauth:<uuid>`、其 `:luna` 子集合以及 `:weighted:<boot>:openai-codex-oauth:waiting`，不改动这些准入键。预算由同一 epoch 的所有 worker 共享；不是跨部署永久限额，epoch 改变会开始新窗口。

默认值：

| 参数 | 默认值 | 含义 |
| --- | ---: | --- |
| windowMs | 60000 | 滑动统计窗 |
| failureAccounts | 2 | 出口保护所需不同故障账户数 |
| cooldownMs / maxCooldownMs | 10000 / 60000 | 冷却与退避上限 |
| maxRetryRatio | 0.1 | 以逻辑正常业务首发数为基数的重试比例 |
| retryBurst | 1 | 启动/低流量保留的有限突发量 |
| maxConcurrentRetries | 4 | 全池重试并发上限 |
| maxConcurrentRetriesPerGroup | 2 | 每出口重试并发上限 |
| reserveNormalSlots | 1 | 每次重试至少留下的已知普通业务槽位 |
| redisTimeoutMs | 150 | 特性等待上限，不缩短共享 Redis 客户端超时 |
| probeTtlMs | 110000 | 半开 owner 最长有效期 |

可用频次为 `floor(normalStarts * maxRetryRatio) + retryBurst - reservedOrSentRetries`。先看普通公平队列，再看频次、全池并发、出口并发和出口余量。多个 worker 的未发送预算预留也从该组可用余量扣除，防止同时看到相同空闲槽位。

换号时预算预留后仍须取得目标账号租约。strict 同号过载重试则继续持有原租约，在第二次 RPM 扣减前申请相同的共享重试预算，不重复申请账号槽。若预算拒绝，保留原上游错误，不生成第二次尝试。两种路径均受单请求发送上限和总截止约束。

尚未开始上游尝试时释放预留会退还该次频次。尝试开始后按可能已发送保留频次，结束或取消只释放并发。本地开始事实会随释放传入，避免 Redis 发送标记丢回复后误退频次。所有毫秒配置要求整数。活动集合和预留记录的存活时间覆盖当前最长授权，后续短授权不能使已有授权提前失效。

每个请求固定经过校验的策略和协调器 namespace。热重载只影响新请求；旧请求的释放继续使用原协调器/namespace，不触碰新 epoch 的预算。特性自己的超时不销毁共享 Redis socket。迟到/不确定的 reserve 或 probe 按 token 在原 namespace 幂等回收，原生命令与迟到回收登记到协调器 pendingOperations 供 drain 等待。

普通业务的遥测失败不拒绝首发；强制模式的重试在 Redis 不可用、未 ready 或 recovering 时拒绝，不回退到各 worker 独立的本地预算。观察写丢失会令正常首发基数偏少，预算趋于保守；不能把观察缺口报告为完整健康覆盖。

## 影子观察与配置管理

观察示例（仅示例，未写入真实配置）：

```json
{"lunaRetry":{"egressMode":"shadow","budgetMode":"shadow"}}
```

egress shadow 保留原始首发和备选账号选择，只报告当前已知候选的观察结果；`retryEgressMode=prefer` 独立生效，会调整重试备选顺序。budget shadow 在实际账号选出后按实际出口记预留、发送、并发及频次，即使该请求在 enforce 下会被拒绝，也继续计入；`shadow_<reason>` 表示这次计算的结果。因此影子计数能反映实际重试放大，但不是强制模式的等价流量回放：它包含 would-denied 请求，也不能预测强制跨出口后的延迟、成功率或反事实账号负载。

影子预算在取得账号后检查整个合格目标出口组，补回本次已占用的一个槽，避免重复扣减。两个时间点之间仍可能出现并发变化。这些记录只反映观察时的条件。

现有管理接口在取得保存锁后读取最新共享策略。省略整个对象时保留锁内最新值，避免旧请求将已关闭的策略重新启用。显式传入对象则完整替换，省略的 `egressMode`、`budgetMode` 为 off，省略的 `retryEgressMode` 为 prefer。非法字段、类型、范围或 mode 在共享配置变更和文件写入前返回 400。磁盘或 IPC 中非法对象会关闭全部三个策略；之后保存任何配置都会把三个 `off` 写入磁盘，修正时须重新提交完整对象。

`lunaRetry: null` 或删除文件字段后 reload 可复位；同步事件有显式 reset 标记，兼容不带此字段的旧/部分事件。旧事件或过期 revision 不能清除/重新开启新策略。独立回退可以只把其中一个 mode 改成 off；全部回退须把 `egressMode`、`budgetMode`、`retryEgressMode` 都显式设为 off；删除字段只恢复缺省，换出口优先仍会生效。正在执行的请求仍按其原策略完成资源回收。

## 验证入口与边界

离线：

```powershell
node ./node_modules/jest/bin/jest.js --runTestsByPath tests/luna-retry-routing.test.js tests/luna-retry-config.test.js --runInBand
```

真实 Lua/并发：仅在主控创建的新隔离 Redis 上显式指定端口，测试不会发现或回退到既有 Redis：

```powershell
$env:LUNA_RETRY_TEST_REDIS_PORT = '<isolated-port>'
node ./node_modules/jest/bin/jest.js --runTestsByPath tests/luna-retry-redis.integration.test.js --runInBand
Remove-Item Env:LUNA_RETRY_TEST_REDIS_PORT
```

每例使用独立 epoch，仅删除该 epoch 的测试键。包括真实 coordinator lease 子限额余量、两个 worker 的预算竞争、普通队列优先、影子频次/并发、有限窗、半开 owner、陈旧成功、取消、丢失 sent marker、宿主时钟偏差和 Redis 故障。离线测试不替代真实 Lua 验收；隔离 Redis 不替代生产或真实付费业务结果。本批未做上游调用、生产变更、安装或配置启用。
