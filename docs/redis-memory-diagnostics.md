# Redis / Luna 内存离线检查

`scripts/ops/luna-memory-report.mjs` 只读取显式传入的有界快照，不连接 Redis/Docker/远程，不读应用配置、数据库或凭据，不启动监控。它按来源和脱敏 `series` 分组；缺失样本/字段保持未知，不制定内存上限或认定生产 OOM 根因。输入最多 16 MiB、10000 条；输出仅白名单数值、时间、已审核的来源分类。

```powershell
node scripts/ops/luna-memory-report.mjs --input C:/isolated-evidence/memory.jsonl
# 导入已核实单位的现有历史 incident collector 输出；不会输出 top/命令行等内容。
node scripts/ops/luna-memory-report.mjs --incident-json C:/isolated-evidence/incident-read.json
node --test tests/luna-memory-report.test.mjs
```

`--incident-json` 只适用项目既有 `tooling/incident_read.py` 格式，其 `/proc/meminfo` 数值已被采集器整数除以 1024，单位为 **MiB**，而不是原始 KiB。其他来源必须先规范化，不可猜单位。原文件中的 `oom: []` 仅被输出为“本文件记录数 0”，容器 OOM 状态仍未知。

规范化 JSON/JSONL 每条至少有 ISO 时间、`provenance`（`local-drill` / `historical` / `synthetic`）、脱敏 `series`（小写字母、数字或短横线，最长 48）。每个容器/宿主与每种测量方法保持独立 series，避免把 Docker working set 与原始 cgroup usage 混成一条曲线。可省略未知分组；不要填 0 代表没有采集。以下数字仅为格式示例：

```json
{
  "timestamp": "2026-12-15T03:00:00Z",
  "provenance": "synthetic",
  "series": "api-cgroup",
  "host": {"memAvailableBytes": 1000000, "swapUsedBytes": 0, "psiMemoryFullAvg10": 0},
  "container": {"usageBytes": 500000, "limitBytes": 1000000, "oomKilled": false, "exitCode": 0, "restartCount": 0},
  "redis": {"usedMemoryBytes": 200000, "usedMemoryRssBytes": 300000, "maxmemoryBytes": 700000, "memNotCountedForEvictBytes": 1000, "aofBufferBytes": 1000, "currentCowBytes": 0, "aofCurrentSizeBytes": 8000, "aofBaseSizeBytes": 6000, "evictedKeys": 0},
  "processes": [{"rssBytes": 300000, "heapUsedBytes": 100000, "heapTotalBytes": 150000, "externalBytes": 50000, "arrayBuffersBytes": 40000}],
  "runtime": {"inFlight": 1, "queueDepth": 0, "bigObjectUsedBytes": 10000, "bigObjectBudgetBytes": 100000},
  "disk": {"availableBytes": 9000000}
}
```

检查时区、采样窗和缺口，再比较同一时间样本的容器 usage/limit。工具只对同条记录计算 headroom；容器 limit=0 表示未设置明确限制，不推导无限容量。Redis 被 maxmemory 统计的近似占用是 `used_memory - mem_not_counted_for_evict`，与 RSS/cgroup 限制分别观察。`noeviction` 保护额度键不被逐出，但内存满仍会拒绝业务写入。Lua 运行错误不能推定已执行的所有写入都会回滚，应按现有不确定写入流程处理。

API 的 `NODE_OPTIONS=--max-old-space-size=4096` 是**每个 Node 进程**的 old-space 上限；多个 execution/control/master 的总进程内存、native allocation、HTTP 图片缓冲、IPC/队列、Redis、edge-auth 和系统页缓存都会共用宿主资源。`RUNTIME_BIG_OBJECT_BUDGET_BYTES` 是业务预算，不是容器内存上限。不能把一个 worker 的 heap 当整容器，也不能把配置预算当已占用量。process RSS 合计可能重复计算共享页；`arrayBuffers` 已包含在 `external` 中，不要重复相加。部分 worker 未采集时，工具不输出完整进程合计。

Redis 现有 768 MiB maxmemory / 1 GiB cgroup 仅保留旧参数，不意味着增加 AOF 后容量已经合格。要调整前，需取得同一配置、代表性并发和 AOF rewrite/BGSAVE 窗口的 `memory.current`/`memory.peak`、`memory.events`、Redis RSS/allocator、`mem_not_counted_for_evict`、AOF buffer/current size/base size、current/last COW、磁盘可用量和持久化错误；同时保留宿主 MemAvailable、swap、PSI、内核 OOM/cgroup 事件和容器 restart/OOMKilled。Docker 的 working-set 展示值与 Redis RSS 不相等是可能的，需固定测量口径。空 OOM 列表、正常样本、exit 137 都不能单独证明根因。

AOF 重写时旧/新文件和新增写入会共存，备份又占一份，RAM 中 fork/COW、缓冲和 allocator 也会增加。空间预算应依据实测峰值与增长率、备份保留量、可接受恢复窗口制定，本轮没有用任意系数填入模板，没有扩容、压测到 OOM 或改变生产参数。

## 本轮实际证据及限制

2026-12-15 21:44:42 北京时间（13:44:42 UTC）的本机专用 Redis 合成样本：cgroup usage 8,089,600 B、limit 1,073,741,824 B，Redis used_memory 1,485,776 B、RSS 9,256,960 B、maxmemory 805,306,368 B、AOF buffer 1,792 B、current COW 0、AOF current/base 11,933/2,284 B。只是微小 fixture，不是压力样本，也不是生产容量验证。

本地已有历史文件 `../outputs/takeover-20261214/release-retry-final/incident-read-110904.json` 的单点为 2026-12-15 11:09:03.526 北京时间（03:09:03.526 UTC），通过只读白名单导入：MemAvailable=14,483 MiB、swap used=0、memory PSI full avg10=0、磁盘可用=14,379,307,008 B、文件内 OOM 记录数=0。单位已对照同目录 `tooling/incident_read.py` 核实。该点没有容器 cgroup/各 Node worker/Redis 的对应内存样本；不能据它排除其他时刻的 OOM、泄漏、过载或磁盘问题。

两份样本分组独立输出，历史样本的 `oomKilled.knownSamples=0`；本轮故意 `SIGKILL` 的 Redis 退出 137 且 OOMKilled=false 也仅是演练行为。没有连接已有 Redis、读取生产进程或请求付费上游。
