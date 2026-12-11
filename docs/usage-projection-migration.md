# Usage projection 首升级与回滚契约（准备阶段，禁止据此发布）

本地实现包含离线迁移门禁、bridge producer epoch 与受门控的 Potluck/modelstats 接入；工具不执行生产迁移，也不代表发布验收完成。

## 首升级边界

旧版 request 水位只有进程内 5 分钟缓存。ledger 在投影完成后 compact raw payload 和插件 marker；剩余 eventId 哈希不能恢复 request 身份和用量。因此禁止把既有库的空 watermark 当作历史用量为零，禁止从聚合历史反算水位。

首升级必须停写并排空旧来源，建立持久 `USAGE_PROJECTION_PRODUCER_EPOCH`。新 epoch 的新请求独立计量，旧累计标量保留；跨 epoch 同 request 不自动 max 合并。要求 server 生成 requestId。旧格式、旧 epoch 或早于 cutoff 的迟到事件必须保留 durable pending，并报告 `USAGE_PROJECTION_MIGRATION_REQUIRED`，不得补成当前 epoch 或伪报 drained。

业务 epoch 的权威是计量库 compatibility manifest，环境变量只是启动分发载体，必须匹配持久值。普通 worker/master 重启与普通发布均复用同一持久值；只有受控迁移才切换。`RUNTIME_DEPLOYMENT_EPOCH` 仍用于 Redis coordination/stream namespace 与原 stable eventId，每次发布可以变化，绝不能当作业务 epoch。

当前启动校验由 `USAGE_PROJECTION_ENABLED=true` 门控：master 在创建 single/multi worker 前只读持久 epoch 并通过 child env 传播，api-server 在任何配置/插件迁移前再次校验。缺环境变量时只允许从既有持久权威读取；显式错配、未初始化库、exported 库均拒绝。此门控启用 control/standalone Potluck/modelstats 新协议，仍须完成后续持续验收才能发布。首次新库 compatibility 初始化须显式完成，不能因普通进程启动自动更换业务 epoch。

`RuntimeHookBridge` 在新生成 envelope 上写显式 `usageProducerEpoch`；没有环境 epoch 时写 null。原有 durable replay/spool 的 envelope 不被迁移工具重写。

## 离线 prepare/import

仅在旧 writer 停止、最终 flush 完成且准入和旧 producer 都被 fence 后操作。此要求比普通发布的 <=20 in-flight 更严格：必须 0。

工具入口：`node scripts/usage-projection/prepare-migration.mjs`，需要本机真实 `better-sqlite3` binding；不可用时在隔离 Linux 环境运行。必须显式指定合成/目标文件，不加载默认生产路径。

1. `baseline --db <DB> --keys <keys.json>`：只读输出累计标量摘要 hash。
2. 人工收集至少两个时间严格递增、相同 baseline hash 的最终样本。每个样本中 `inFlight`、`pendingProjections`、`durablePending`、`spooled`、`unacked`、`redisPending`（所有旧 stream consumer group PEL）、`persistenceBacklog`、`runtimeSpooled` 必须数值 0，`writerStopped`、`flushComplete` 必须 true。不能以瞬时 health 代替来源排空证据。
3. `prepare --db <DB> --keys <keys.json> --evidence <evidence.json> --out <manifest.json>`：只读 DB，校验后以独占创建方式写白名单 manifest，不覆盖已有文件。
4. `import --db <DB> --keys <keys.json> --manifest <manifest.json>`：重新核对 baseline，检查 SQLite durable pending 为零，单事务建立 compatibility record 和 manifest 批准的 Key 计量白名单基准。工具只能核验提供的外部排空证据形状；操作者仍须独立核实真实来源。工具不启用插件或重建历史水位。已有 compatibility 的重复 import 不补写 counter；缺基准的既有 active 库必须单独制定受控迁移，禁止把当前 JSON 当作补基准来源。

evidence 字段白名单：`producerEpoch`、`previousEpoch`、ISO `cutoff`、64 位 SHA256 `baselineHash`、`sourceFence`、`samples`。`sourceFence` 包含来源配置标识的 `streamHash`、`spoolHash`、`bridgeHash` 和 `admissionStopped=true`、`oldProducersStopped=true`。samples 包含上一段的数值、布尔字段和 ISO `at`、相同 `baselineHash`。所有样本时间必须不晚于 cutoff。额外输入字段被剔除，禁止把账号、密钥、Cookie、配置正文放进这些标识。

baseline 只包含按 key hash 索引的计量标量白名单和 model 全局 summary 计量字段；不保存完整 key、secret、配置或原始请求。schema 使用附加 `usage_projection_compat` 表。新库可首次初始化；既有 SQL/JSON 计量或已接受事件缺 manifest 时拒绝初始化。相同 epoch 重启保留 compatibility record，不重新设 cutoff。

新协议下，`createKey` 在现有 Potluck mutation 队列中先以 SQLite 事务写入构造时真实初始化的 counters（revision 0），提交后才发布到 live store 并标记 JSON 待持久化；flush 在释放队列后执行，API 仍为原异步接口。SQL 失败不发布 Key，不产生空基准或 dirty Key。`potluck_counter_baselines` 仅记录 key hash、业务 epoch、初始 revision、来源和白名单摘要；后续 projection/reset 更新 counter revision，后台 flush 不改基准或 counter。正常未使用的新 Key 因此可以回滚，无需导出时猜零。实际新增入口为 createKey；重新生成 Key 的入口 regenerateKey 同样串行捕获旧 Key 已提交计量、历史和模型累计，原子建立新 Key 基准后再切换 live 身份。路由没有另一个 Key import/clone 写入口；离线既有 Key 只走上述首迁移 manifest。

回滚 JSON/intent 更新使用同目录随机临时名、`O_EXCL|O_NOFOLLOW` 独占 0600 普通文件，验证单链接后 fsync 文件、rename 并 fsync 目录。固定旧 `.export-tmp` 文件或链接不会复用或清理；恢复依赖持久 intent 和输出摘要，不依赖随机临时名。Linux 真实 fixture 覆盖预置 0644、软链接、硬链接与中断恢复。最终仍需独立窄复验；本轮实现测试不等于发布放行。

## 回滚与返升

已批准的后续方案：停写排空并导出最后已提交计量到旧 JSON/旧表，校验输出 hash 后，单事务标记 `mode=exported` 并安装旧计量表触发器。旧 writer 运行时递增 `legacy_write_revision`；schema/trigger 摘要改变也作为异常。JSON-only 变化必须额外核对规范化计量摘要。

本地离线工具：`scripts/usage-projection/export-rollback.mjs`（Linux，真实 SQLite binding）。该工具尚未完成独立审查和生产验收，禁止据此发布/生产回滚。

1. `baseline --db /absolute/usage.sqlite --keys /absolute/keys.json` 读取一致 SQL 快照，输出 `baselineHash`、epoch 与 revision。所有现存 Key 必须有 durable counters；缺失时拒绝，不能回退 JSON 或猜零。
2. 采集与 prepare 相同的两次最终停写排空/flush 证据，`baselineHash` 使用上一步最终 SQL 输出，`producerEpoch` 使用当前持久 epoch，`previousEpoch` 是来源标识。工具仅校验外部证据形状/摘要，操作者必须独立核实真实 stream PEL、bridge、spool、inflight 都为 0。
3. `export --db /absolute/usage.sqlite --keys /absolute/keys.json --model /absolute/model.json --state /private/export-state --evidence /absolute/evidence.json`。state 必须 0700，仅限离线已停止全部 writer。输出包含现有 Key 配置，可能含凭据，只可在受权限保护的目标环境保存，禁止归档到仓库/报告。
4. 工具先写带规范 hash 的 `intent.json`，使用 SQLite backup API 保留含 WAL 的最终库备份及旧 JSON，阶段为 planned/backed-up/json-written/complete。JSON 在同目录 0600 临时文件中 fsync 后 rename；最终 IMMEDIATE 快照再次核对 source/schema/revision，恢复旧兼容 totals/state/account events，核对 JSON/SQL 后才安装 dirty triggers 并提交 exported。marker、request watermark 不删除。
5. 跨 SQL 与 JSON 不能原子提交；**仅返回 complete 且 intent.phase=complete、所有 hash 一致后才允许旧版启动**。中断时保持 fence，使用完全相同参数重跑；工具核对 intent 摘要、源快照和输出，幂等完成。禁止手动把阶段改为 complete 或恢复发布前整库。exported 后旧 writer 已修改 SQL 或 JSON 时拒绝重跑，不覆盖旧值。

工具严格检查所用表的列白名单和 user_version；旧 schema、未知新版列和无法证明的 account event snapshot 基线均拒绝，需要显式迁移。当前不支持自动 reconcile。`prepare-migration.mjs inspect --db <DB>` 仍可只读检查 exported 标记、SQL revision 和 schema 完整性。

任何 `exported` 库（包括 dirty=0）一律拒绝自动返升。只有独立受控 import/reconcile 可恢复；缺足够 request 级保留证据时不支持原库直接返升。禁止清空 watermark、用过期 counters 覆盖旧 writer 新计量，或恢复发布前整库。

## 验证范围

`node --test tests/usage-projection-migration.test.mjs` 使用真实 SQLite，验证迁移门禁与 bridge 身份。其简化旧表 fixture 仅验证触发器。`tests/usage-projection-export.test.mjs` 另以真实 schema 验证导出、exit73 中断恢复和返升拒绝；`OLD_USAGE_SOURCE` 必须指向固定旧源码 src（本地验证 f1f84c93），真实旧插件读取 7、增量到 10、token reset 到 0 后，新版拒绝启动且工具不覆盖旧值。

`REDIS_URL=<专用Redis> node --test tests/potluck-usage-projection.test.mjs` 使用真实 Potluck、SQLite binding、Redis/Lua 和短时子进程，覆盖已有累计基准、同 request delta、部分 SQL/COMMIT 前后/publish/finalize/ledger ACK 故障、COMMIT 后实际进程退出恢复、reset 保留水位、prepare 取消、quota missing/历史/旧 reservation 格式。没有 REDIS_URL 时这些集成样本明确 skip。

`node --test tests/model-usage-projection.test.mjs` 使用真实 modelstats、SQLite 和进程退出/重启，覆盖同 attempt 两 hook、失败空 usage、维度 requestCount、部分 SQL 回滚保留 pending、reset 失败保留 live、COMMIT 前后错误、publish 与延迟 ledger 故障后的 SQL/JSON 权威、旧 JSON 写入顺序。完整三个插件的单事件管理路由 overlap 另有本轮隔离证据；不能视为持续多 worker 验收通过。

最终计量导出仍需独立窄审；全部 reset 的规模上界和多 worker 持续压力验收仍未完成。`scripts/usage-projection/reset-scale-probe.mjs run /absolute/report.json` 是仅合成临时库的真实管理 HTTP 路由测量入口，计划 10/100/1000 Key、各 30 天历史，独立连接观测 writer 阻塞；单批 500ms 预算超限停止，不能把原子 reset 拆成半成功。当前入口修复了观测 worker 退出，但按两次失败预算停止，未完成测量，不能给出可用上线规模上界。新库显式初始化 API 可首次生成并持久保存随机业务 epoch；普通启动只读既有值，不自动初始化未迁移库。
