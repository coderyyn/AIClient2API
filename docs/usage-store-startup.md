# Usage SQLite 启动与维护

`UsageEventStore.snapshot()` 新增 `phaseMs`：初始化、metadata/首次 COUNT、回填、索引、启动总时长、snapshot raw/pending COUNT、projection snapshot、compact、prune。耗时使用单调时钟；维护耗时是本进程累计值，`maintenance` 同时给出批次数与最大单批耗时。它们通过现有 usage store snapshot 传递，不改变 pending、projection lag 或 readiness 的含义。

新增的 schema 都是附加项：

- `runtime_usage_store_meta`：精确 `dedupe_count`，以及回填 version/cursor/high-water。
- 三个 `*_v1` trigger：dedupe insert/delete 维护计数；raw insert 保证 dedupe 存在。
- raw projected/pending 部分索引及 projection 状态索引。

首次迁移每批最多回填 250 行。回填写入与 cursor 在同一事务提交；重启从 durable cursor 继续，完成后原子写 version。回填完成前 worker 不处理外部请求，避免返回部分计数。首次 COUNT 和建索引仍可能较贵，不能把重复启动的速度当成首次迁移保证。

计数由 SQLite trigger 维护，不依赖新 JS writer；回滚到旧版本后的 insert/prune 同样更新 durable counter。重新升级会检查 trigger 定义和 metadata 完整性，缺失时重建计数并重新回填。旧版本无需删除这些附加 schema。此兼容性覆盖仓库已有的旧 writer SQL，不包含手工篡改 metadata 或任意替换数据库。

compact 每次最多删除 250 个已完成 raw event 及其 projection/marker；prune 按 rowid high-water 每次最多检查 250 个 dedupe 行，只删除过期且无 raw event 的记录。批次之间让出消息处理；控制 worker 启动不等待 retention 全部结束。清理后的 raw 数会逐步下降，pending 与 dedupe 精确计数始终保持原含义。prune 完成响应仍给出此次实际删除总数。

批次限制是行数限制，不是硬实时延迟保证：磁盘、SQLite checkpoint 和读事务可能增加单批耗时。FULL synchronous、WAL、单 writer、retention 和投影去重语义保留。清理总耗时可能比原大事务增加，换取批次之间能处理消息。

隔离合成基准入口为 `tests/runtime-usage-startup.benchmark.mjs`，参数依次是证据目录、worker 文件、规模、标签，可追加 `--stabilize` 等后台 compact 完成后再测重复启动。它拒绝覆盖既有 fixture，不读取生产数据库。基准按行数和数据分布生成数据，不按文件体积填充。
