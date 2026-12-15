# Redis 持久化与已有实例转换

本文是本地候选及未来经授权运维的步骤，不表示现有服务已转换或生产已部署。不要先运行 `compose up` 来升级已有 Redis。旧模板的 `--save "" --appendonly no` 不保存协调状态；本机真实演练中正常重启即丢失额度、预留、去重和租约，见 [演练记录](redis-aof-rehearsal.md)。

## 模板行为与兼容性

两个 Compose 模板均使用 Redis 7：`--appendonly yes --appendfsync everysec --dir /data --appenddirname appendonlydir`，并将整个 `/data` 挂载到命名卷。保留 `--save ""`、`--maxmemory 768mb`、`--maxmemory-policy noeviction`、容器 `mem_limit: 1g` 以及其余服务参数。`save ""` 关闭定时 RDB，AOF 的 RDB preamble/base 文件仍可存在；不能只备份 `.aof` 后缀文件。

默认配置兼容 README 的普通新建流程，不需要新增环境变量。卷按 Compose 项目名隔离（通常为 `<project>_redis-data`），同一项目重建容器复用该卷；改变项目名、工作目录或显式 `-p` 可能创建另一空卷。不能把这个新安装行为用于已有实例的数据迁移。

已有实例或生产必须叠加 `docker/docker-compose.redis-existing.yml`。只有该覆盖文件要求 `REDIS_DATA_VOLUME` 非空且外部卷事先存在，缺失时 `compose config` 失败；不存在的外部卷不会由 Compose 自动创建。每个独立实例使用不同卷；改变项目名或切换模板时明确选同一已验证卷。两个 Redis 进程绝不能同时挂载它为可写。变量非空只证明做出了明确选择，**不证明数据已经迁移**；还必须满足后文备份、恢复、对账门槛。

只读配置核验例子，最后两条仅适用于已完成迁移/恢复核验的已有实例：

```powershell
# 新建环境保持原命令，无需额外变量。
docker compose -f docker/docker-compose.yml config --quiet
docker compose -f docker/docker-compose.build.yml config --quiet
# 已有环境：这里的卷名必须来自已完成恢复验证的实例专属卷。
$env:REDIS_DATA_VOLUME = 'verified-existing-redis-volume'
docker compose -f docker/docker-compose.yml -f docker/docker-compose.redis-existing.yml config --quiet
docker compose -f docker/docker-compose.build.yml -f docker/docker-compose.redis-existing.yml config --quiet
```

默认模板无法自动辨识“真正新建”与“已有易失实例尚未迁移”。省略覆盖文件运行旧环境的 `up` 仍有把原内存数据替换为空卷的风险；这是必须停止的操作，不能把默认命令能运行当作已允许迁移。此处保留新建兼容性，不自动探测或改变现有服务。

这些参数已在本机已有 `redis:7-alpine` 镜像启动验证，无需拉取镜像或升级 Redis。镜像大版本保持 7；旧版 Redis 6 没有相同的多文件 AOF 布局，不在此流程兼容范围内。`CONFIG SET` 仅改变当前进程，命令行启动的 Redis 通常没有可 `CONFIG REWRITE` 的配置文件；必须同步候选启动参数，不能指望在线设置自动保留到下次启动。

## 已有实例：先保住运行中的数据

以下步骤涉及现有实例、备份和服务切换，必须处于相应的明确授权窗口。本次未执行。没有证实备份可恢复前，不停止或重建当前的易失实例，不改 epoch，不删除旧容器、卷或 Redis 键。

1. 只读记录目标容器 ID、镜像 ID/版本、健康和退出状态、Compose 项目、实际挂载的卷名或 bind 路径。`docker inspect` 只输出选定字段，避免输出含凭据的完整环境。经现有安全认证通道读取 `CONFIG GET save appendonly appendfsync dir dbfilename appenddirname appendfilename maxmemory maxmemory-policy`、`INFO persistence`、`INFO memory`、`INFO keyspace`、Redis `TIME` 和各 DB 的键数/必要业务聚合。不要把真实键值、Token 或原始请求存入报告。
2. 核对 Redis 实际 `dir`。镜像声明 `/data` 可能产生匿名卷，但匿名卷并不等于已经落盘；旧模板关闭所有自动保存时，卷可为空。不要把新的空卷挂到旧数据目录上，也不要因换项目名生成另一份存储。若旧 `dir` 不在持久挂载中，优先导出可恢复备份，不能通过重建“补一个卷”。
3. 核对宿主/容器可用磁盘、文件系统权限、UID、cgroup 内存、Redis RSS、AOF 缓冲和 fork/COW 余量。AOF 首次转换/重写和 BGSAVE 均可能 fork；需要旧文件、新 base/incremental、备份和写入增长同时占用空间。没有实测余量就保留现有服务，不盲目压低内存或启动重写。`maxmemory=768mb` 到 `mem_limit=1g` 的差额**不是** COW 安全保证，见 [内存诊断](redis-memory-diagnostics.md)。
4. 先关新请求准入，暂停管理/OAuth 写入，排空业务，记录在途与预留/计量聚合。转换时采用零在途以得到可对账截点；按项目流程核对持久化 backlog 和 spool 连续三次为零。其他连接也不能继续写 Redis。保留当前 epoch、数据库编号、Redis namespace、应用镜像和配置记录。
5. 建立第一份独立恢复锚点：在容量允许且写入冻结后，对旧运行进程显式 `BGSAVE`，单独轮询 `rdb_bgsave_in_progress=0`、`rdb_last_bgsave_status=ok`，核对这次 `LASTSAVE`/完成时间，而不是沿用旧成功状态。复制实际 `dir/dbfilename` 到专属备份目录并记录大小、SHA256。若失败，不停止旧进程。备份应在独立目标以同版本 Redis 验证恢复；恢复验证不得连接应用入口或启动业务写入者。未验恢复的文件只是备份候选。
6. 对仍在运行、数据完整的旧进程，分别执行 `CONFIG SET appendfsync everysec` 和 `CONFIG SET appendonly yes`。这是在线转换；**不要先改启动参数然后重启**。随后单独轮询：`aof_enabled=1`、`aof_rewrite_in_progress=0`、`aof_rewrite_scheduled=0`、`aof_last_bgrewrite_status=ok`、`aof_last_write_status=ok`、`aof_pending_bio_fsync=0`，确认本次首次重写完成、AOF 大小非零、目录和 manifest 有效。写入冻结时，再留出至少一个 everysec 周期并核对状态。`PING` 成功不代表这些条件已满足。
7. 转换或磁盘写失败时继续保留旧内存进程、冻结状态和独立备份，调查原始错误；不能用重建空 Redis 解决。`noeviction` 会拒绝部分写入而不是驱逐额度键，协调失败按现有 fail-closed 路径处理。不要切换成淘汰策略掩盖问题。

运行中复制 Redis 7 的 AOF 目录不能保证多文件一致性。下一阶段停写、正常停止后再复制完整目录；不要把活动增量文件与另一次重写的 manifest 拼起来。

## 固定备份、候选与切换

1. 在上述冻结和落盘条件成立后，按既有批准的单写者交接流程停止旧 Redis，保留原容器和卷，读取退出码、OOM 状态和日志。停不下来或写入状态未知时保留入口闸门，停止切换。生命周期变更各用一条明确 Docker 调用；状态查询与变更分开。
2. 复制**整个实际数据目录**，包括 `appendonlydir` 中 manifest、base（可能为 `.rdb`）、所有 incremental 文件及已生成的 RDB。固定大小、相对路径、SHA256，验证副本与源逐文件一致。备份放在不同故障域；同一磁盘上的副本只用于回退演练。不要复制凭据、应用配置或原始业务数据进仓库。
3. 选择经核验的原挂载卷，或在明确空的新专用外部卷内恢复完整备份。新目标的空目录和所有权必须先只读确认；恢复到新目标，不覆盖唯一备份或借用卷。把恢复内容最终放在 `/data/appendonlydir/...`，不能多套一层 `data` 目录。旧目录布局不同则明确映射，核对 `appendfilename`/`appenddirname`，不能靠重命名猜测。原实例与候选不共享可写目录。
4. 用同一已验证 Redis 7 镜像在隔离回环端口启动候选，参数与模板一致，禁止自动发现/连接已有 Redis。只读核对 `CONFIG GET`、AOF 加载日志、`INFO persistence`、DB 分布、TTL 及截点聚合。损坏、缺文件、尾部截断或 Redis 自动忽略尾部的日志都要停下核查；默认 `aof-load-truncated` 行为不能被视为完整恢复证明。`redis-check-aof` 只能先检查副本，不用 `--fix` 修改唯一备份。
5. 在合成独立状态上验证预留、结算、去重和租约；真实恢复数据只做经授权的只读聚合与账本核对。确认候选后，停止隔离验证写入者，只留下一个正式 Redis 写入者，将 `REDIS_DATA_VOLUME` 固定为这个已验卷，叠加 `docker-compose.redis-existing.yml` 并保存完整 Compose 文件列表，再按原应用交接流程切换。每次后续 config/up 都保留覆盖文件；省略或改项目名导致目标存储不符时立即停止。Compose 网络/项目改变时也要核验实际 `REDIS_URL` 的目标，避免应用继续连旧 Redis。
6. 重启/恢复应用后，验证完整 worker 拓扑、配置收敛 `pendingWorkerCount=0`、Redis 协调 ready、无 backlog/spool 异常，再开入口。业务成功与单纯 Redis PING 分开记录。生产还须原有独立验收与正式授权，本文不代替部署流程。

## 租约、预留、计量及回滚边界

- AOF 保存键和绝对到期时间，重启不会给旧租约重新发完整 TTL；过期 metadata 不能续租。ZSET 可能暂时保留过期成员，不能拿 `ZCARD` 当实时有效租约数。使用现有 Redis 时间域的协调器状态/过期处理。
- 未过期租约、请求映射、去重以及 recovery boot 键也可能恢复。不能假定 Redis `run_id` 变化就使所有业务租约失效。先禁止旧写入者/旧 worker 重返，再让正常 roster、恢复和 TTL 流程收敛；不要手工刷新旧 TTL 或删整个 namespace。
- 日额度的 quota、reservation、dedupe 都在当前 deployment epoch namespace 内；换 epoch 会绕过原来的这组状态。迁移时保持 epoch，不能用换 epoch 清旧租约而同时把预留/额度/去重清零。独立 provider RPM namespace 的存在不代表所有额度都跨 epoch。
- 同 epoch 恢复后，原预留 ID 的结算保持幂等，已结算不能再次释放扣回额度；已持久化的 dedupe 在其 TTL 内有效。本机演练覆盖这些条件，不提供跨 TTL 永久去重保证。reservation 到期不会自动把独立 quota hash 中的 `reserved` 扣回；孤立预留需对照可信账本和请求终态后通过既有语义处理，不能直接 HSET/清零。
- Redis AOF 不能证明上游成功、应用账本、Redis 结算这三者构成原子事务。崩溃窗口或缺失 reservation 时，先标记未知并对账；不要自动重放上游或把未知当失败退款。本次不改业务协调器或数据库。
- `everysec` 接受通常约一秒的未同步窗口，磁盘故障/卡顿可能更长。本机 `SIGKILL` 只终止 Redis 进程，Docker VM/OS 页缓存仍在，不能证明宿主断电零丢失。该候选不提供 Redis HA 或复制。
- 回滚应用/镜像时继续保留最新持久卷及 AOF 参数。原容器若仍以 `--appendonly no` 启动，可能只加载旧 RDB 甚至空库，**不能直接启动它作为数据回滚**。需要用兼容镜像和持久参数重新构造可审查候选，旧卷只允许单写者。
- 新版接受写入后，旧截点备份已经过时。恢复旧备份会撤销后续计量/去重；必须再次冻结、备份最新状态并对账，取得明确的数据恢复决定。不要静默丢弃尾部。代码回退不等于把数据恢复到旧时点。
- 不运行 `FLUSHALL`/`FLUSHDB`、`docker volume prune`、通用容器清理或 `compose down -v`；仅清理自己创建且已核对所有权的演练资源。生产原容器、卷和备份按原回滚保留策略处理。
