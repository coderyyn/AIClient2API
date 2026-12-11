# Usage projection 专用协议（本地接入阶段，禁止据此发布）

协议基础与 `api-potluck`、`model-usage-stats` 本地接入由 `USAGE_PROJECTION_ENABLED=true` 门控；需要预先初始化兼容 metadata 和稳定业务 epoch（见 usage-projection-migration.md）。`request-audit` 仍走旧 hook。小链路不能代替完整持续验收，不满足发布条件。

新模式的 control/standalone 必须注册并启用两个计量插件，缺失/配置禁用/初始化失败拒绝 ready；原始初始化 error/code/cause 重抛。运行时必需插件意外 disabled/缺失同样 fatal，保留 pending，不能 complete/ACK 跳过。execution 不是 owner，不适用该要求；legacy 和其他普通插件保留原容错策略。

## 下一阶段接入契约

插件声明 `usageProjection`：

```js
usageProjection: {
    store: new ProjectionWriteStore(db, { initialized: true }),
    async prepare(items, { signal }) { /* 外部幂等准备，无 SQLite writer */ },
    buildDraft(items, prepared) { /* 同步，读取数据库，构造隔离草稿 */ },
    applySql(draft) { /* 同步，计数与 event marker/watermark 同事务 */ },
    publish(draft) { /* 同步，COMMIT 后一次发布内存状态 */ },
    async finalize(draft, prepared) { /* 无 writer 的异步收尾，提交后等待完成 */ },
    finish(prepared) { /* 可选，同步释放 prepare 返回的插件队列 lease */ }
}
```

- `ProjectionWriteStore` 持有专用连接；初始化/schema 必须在置 `initialized=true` 前完成。已有事务不可嵌套。
- BEGIN、buildDraft、applySql、COMMIT、publish 在同一同步调用栈内；禁止回调返回 Promise、安排稍后写入或网络调用。已知 async 回调在调用前拒绝；普通函数返回 thenable 同样拒绝，但插件仍须遵守纯同步约束。
- 拒绝 thenable 时不做 Promise assimilation，不调用自定义 `then`；自定义 `then` getter 最多读取一次，读取本身的副作用无法撤销。对品牌检查确认的 Promise（含跨 realm，排除 Proxy），使用内建 `Promise.prototype.then` 观察 rejection，不读取覆写的 `then`。这不是异步取消机制：普通函数在返回前自行启动的任务仍可能继续，Proxy 包裹的 Promise 也不能安全地替其观察内部 rejection，插件不得返回这类值或启动后台写入。
- prepare 可取消且不能变更已发布内存；网络副作用必须按 event ID 幂等。安全 BEGIN 重试会重新 prepare，成功 SQL 后 ledger ACK 丢失也可能在进程恢复后重放。不能依赖进程内缓存证明幂等。
- buildDraft/applySql 不可提前修改 live 内存；publish 失败属于不可恢复状态，即使数据库已经提交。finalize 失败也默认 fatal，不能盲目回放。
- 仅初始化完成、BEGIN 前后 `inTransaction=false`、精确 `SQLITE_BUSY`、且任何 draft/SQL/publish 未开始时，runner 标记安全重试。扩展 busy、已有事务、SQL/COMMIT/rollback/publish 失败均 fatal，原始 Error/cause 保留，rollback 错误附加。
- 插件依次 prepare/write/publish/finalize，不能持一个连接的 writer 等另一连接或 Redis。普通 hook 不使用本协议。
- prepare 成功返回（包括 undefined）后，每次尝试所有出口恰好调用一次同步 `finish(prepared)`，在 finalize 完成/失败后释放资源，再进行 ledger ACK。prepare 自身抛错时未返回的资源由 prepare 自行 try/finally 释放。finish 禁止 async/Promise/thenable；cleanup 失败取消安全 retry 并 fatal，原错误保留，附加 cleanupError。安全 BEGIN 重试前已 finish 上次 lease。finish 不能调网络或启动异步写入。
- 新协议整批成功或整批失败，fatal 后不再执行后续插件。ledger ACK 出错同样 fatal；原 fatal 不被 ACK 错误覆盖。日志只导出 code/name/message/stack/cause/phase/projectionName 与附加故障，不导出任意属性。

## 重试与关闭

安全 BEGIN 失败经 ledger 保存 pending/attempt 后，单个 timer 自动唤醒。同步 SQLite busy 等待耗时计入预算；默认最多 6 次或 30 秒预算，指数退避上限 30 秒，超预算后保留 pending、每 60 秒低频恢复。`snapshot()` 显示 backoff/recovery/fatal/closed 状态。旧 hook 失败不会新增自动重放。

`drain()` 检查 durable pending（包括尚未到期的 retry），未排空则超时失败。`close()` 默认 drain；`close({drain:false})` 用于停机取消 prepare，清除 timer，并等待正在运行的事务/prepare/ledger ACK。prepare 必须遵守 AbortSignal。关闭超时不代表关闭成功，不得据此关闭数据库。成功关闭后拒绝 schedule；shutdown helper 在 projector 关闭成功后才 checkpoint/close ledger。

drain 的超时仅结束调用方等待，底层任务直到实际退出仍被跟踪。延迟 snapshot 返回后先检查关闭、fatal 与 deadline，再考虑后续读取或 pause。close 必须等待该任务及所有未完成 ACK；超时保留数据库所有权，不能以超时 wrapper 已结束作为成功关闭的依据。

## 未完成项

Potluck 和 modelstats 已有隔离草稿与 reset/persist 插件队列；Potluck 另有幂等 quota prepare/receipt、durable counters/request watermark。maintenance 已将候选扫描移到事务外，250 条批次与 rowid 高水位不变；无候选不抢 writer，短事务重核身份、时间与 pending/raw 状态，失败不推进 cursor/deleted。成功批间 10ms 可取消节流仅提供让锁机会，不保证跨连接公平。最终回滚导出已有本地工具，仍需独立审查；reset 规模上界与完整 Linux 多 worker 持续压力验收未完成。request-audit 的物理幂等仍是既有边界，本阶段未新增 JSONL intent 或重构 audit 持久化。

Potluck 的 BEGIN 到 COMMIT/publish 同步完成，Redis settle/release 在 prepare，月金额发布在 finalize；quota missing 当日/旧格式不视为已结算，保留 pending 和明确错误。带日期 reservation 的已过期历史事件仅在事件账期与 reservation 日期相同且早于今天时分类 expired-history，不补今天 quota。旧 UUID reservation 在 Redis 尚留存时兼容，过期且无法核实则保留 pending。重复 event marker 仍从 durable counters 恢复并继续 finalize；同 request 的多个事件使用持久 max watermark 补差额。token reset 保留 request watermark，只计后续新增差额，不承诺清除已接受未投影事件。

Projection 模式的后台 persist 禁止把 live history/model totals 写回 SQL；其 JSON 标量来自已提交 counters。后续 draft/reset 同时从 SQL 恢复 history/model totals，而不是将可能滞后的 live history 与新 counters 混合。COMMIT 后 publish 失败、fatal ledger ACK 尚未返回的窗口内，真实后台 timer 仍不能倒写事务权威。非 projection 模式保留旧持久化行为。

Modelstats 归一化阶段只读 pending 请求/attempt；草稿深隔离 summary/provider/account/day 与 rate trackers，按事件和 attempt 顺序归约。event/attempt marker 与聚合和 account event row 同 SQL 事务，publish 后才清 pending、更新 rates 和 dirty/version。保留 not_sent/失败空 usage 跳过、成功空 usage 计请求、同 attempt 跨两个 hook 去重及各维 requestCount 规则。token/full reset 在 SQL 提交后发布，保留 marker，不承诺删除已接受未投影事件。

Modelstats 利用 SQL write metrics 的 event/full-state revision 检测提交后未 publish 状态；只有 revision 不一致时才重新读权威 SQL。后台 JSON、后续 draft 和 token reset 都不能用旧 live 覆盖新计量；正常路径不逐批重载全表。重放 marker 也会发布恢复的已提交状态并标 dirty。只读 draft 阶段禁止触发 legacy state 迁移，迁移必须在 ready 前完成。

协议单测：`node --test tests/usage-projection-protocol.test.mjs`，需要真实 `better-sqlite3` binding。synthetic 插件只证明协议反例，不是完整 Linux hooks 验收。
