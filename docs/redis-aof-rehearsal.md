# 本地 Redis AOF 真实演练

日期：2026-12-15。基线分支 `customized-branch`，HEAD `44eba4a61bd819554020467c690f21ba166189d8`。共享工作区其他工作线的改动不属于本线。仅修改两个 Compose 模板、一个已授权的已有实例覆盖文件、对应静态测试、独立探针/内存工具与测试、本文档；未部署、未接现有服务、未提交/推送、未发付费请求。

本机已有镜像 `redis:7-alpine` 的 ID 固定为 `sha256:6ab0b6e7381779332f97b8ca76193e45b0756f38d4c0dcda72dbb3c32061ab99`。Docker Engine 28.3.3，Compose v2.39.2-desktop.1。镜像工作目录 `/data`，本轮显式 bind 独立临时目录，不使用匿名卷或已有卷。资源前缀 `d-luna-7a5a8da0-15c0-4356-a4ce-f612cc451100-`，只发布随机 `127.0.0.1` 端口，restart policy 为 `no`。

## 实际结果

1. `volatile` 按 HEAD 旧模板参数 `--save "" --appendonly no --maxmemory 768mb --maxmemory-policy noeviction` 启动。探针直接调用仓库 `RedisLeaseCoordinator.reserve/settle/getPotluckDailyQuota` 和 `EdgeAdmissionCoordinator.tryAcquire/renew/release`；全部是合成 Key/请求。初始写入 13 个键，额度 limit=2，admitted=1、reserved=1，第三请求被拒绝。`docker stop --timeout 30` 后 `docker start`，DBSIZE=0；预留结算变成 missing，旧租约不能续租，同一已完成请求被再次准入且 idempotent=false。正常停止也会丢，不需要发生 OOM。
2. `persistent` 先用同一旧参数和独立空目录建立同样业务状态，再对**仍在运行的进程**在线设置 everysec/AOF。首次重写结束后，`aof_enabled=1`、rewrite/write status 均 ok、pending fsync=0，AOF 大小 2,284 B。正常停止，退出 0、OOMKilled=false；完整 `appendonlydir` 复制到 `restored` 目录，逐文件大小/SHA256 相等。
3. 重建 `persistent` 自身容器，挂原数据目录并使用模板候选 AOF 参数，恢复 admitted=1、reserved=1；原 reservation ID/dedupe、未过期请求映射可用。已经自然过期的 1 秒租约拒绝续租，新请求可获租约。
4. `docker kill --signal KILL` 仅作用于该专用候选，观测退出 137、OOMKilled=false；再启动后重复恢复断言通过。未模拟宿主断电、Docker VM 崩溃、磁盘耗尽或 fsync 故障。
5. `restored` 挂载先前已校验的备份副本，以 AOF 参数在另一个随机回环端口启动，独立恢复 admitted=1、reserved=1，并通过映射/过期租约检查。4 个独立 RESP 客户端并发结算该 pending reservation 8 次：1 次 settled、7 次 idempotent；已结算预留不能再释放扣回额度。再次正常 stop/start 后仍为 admitted=2、reserved=0，重复结算保持幂等，新的超限请求仍被拒绝。
6. `node --test tests/redis-aof-recovery.test.mjs tests/luna-memory-report.test.mjs` 在显式设置已拥有容器、owner、checkpoint 时为 8/8、0 skip；备份恢复和结算后恢复 checkpoint 均实际执行。常规未设置三项 opt-in 时，真实 Redis checkpoint 会 skip，不能据此声称恢复已验证。两个模板及已有实例覆盖文件静态测试精确执行为 3/3。首轮 Jest 用正则路径误匹配 `Temp` 内旧副本，两个旧副本 ESM 解析失败；改用 `--runTestsByPath`，当前测试通过，未修改 Jest 配置或其他工作。
7. 最终模板默认使用项目隔离命名卷、无新必填变量，保留 README 新建兼容性。移除 `REDIS_DATA_VOLUME` 后，两模板 `-p d-luna-fresh-proof ... config --format json` 均成功，卷名为 `d-luna-fresh-proof_redis-data`，挂载 `/data`、AOF everysec。叠加 `docker-compose.redis-existing.yml` 后，两模板缺变量均退出 1；显式指定 `d-luna-verified-volume-not-created` 后两模板解析为 `external: true` 且准确保留该卷名。config 只验证合并配置，不验证卷存在或数据完整；该名字的卷未创建。本轮没有用 Compose 启动 API 或创建正式卷。早期候选曾在基本模板强制必填变量；按集成反馈已将门槛移到已有实例覆盖文件，旧检查不作为最终配置通过证据。

停写截点备份 SHA256（合成数据，不含凭据）：

```text
appendonly.aof.1.base.rdb   2284  B0C5B4580C7DF861F84020351BB71FD20EADEE9AE338501D3DF1409991C65DE7
appendonly.aof.1.incr.aof      0  E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855
appendonly.aof.manifest      88  CA465C5845AD4D4C0A2B4CDA8853EFEB9423CB4242A4EAAA5ECBAA00A4E75492
```

这些哈希是加载备份前的截点；候选加载/测试后文件继续变化，不能把后续文件当作同一备份。恢复的是同 epoch 下的合成日额度与 edge 租约；多 worker roster、生产数据、跨 epoch、永久账本/数据库、跨上游事务、数据损坏修复、真实旧实例的首份 BGSAVE 锚点和外部卷填充操作未验。

## 复现方式：每次状态变更独立运行

探针不会执行任何 Docker 生命周期操作，且只接受下面规则同时匹配的目标：指定 UUID 的 `d-luna-UUID-{volatile,persistent,restored}` 名、两项所有权标签、本地 Redis 7 镜像 ID、唯一回环端口、无自动重启、在本轮临时根下的 `/data` bind。它忽略 `REDIS_URL`，不能指定任意 IP/端口或借用业务卷。合成状态 ID 只存于该临时根 `state.json`。实际旧实例转换另见 [运维流程](redis-persistence.md)，不能把此探针用于生产。

先执行只读镜像检查，再创建独立临时目录；保留变量，仅在本次 PowerShell 中使用：

```powershell
$drillOwner = [guid]::NewGuid().ToString()
$drillRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('d-luna-' + $drillOwner)
$drillImage = (docker image inspect redis:7-alpine --format '{{.Id}}').Trim()
New-Item -ItemType Directory -Path "$drillRoot/volatile", "$drillRoot/persistent", "$drillRoot/restored"
```

以下各行分别执行和核对，不能变成忽略错误的一键脚本：

```powershell
docker create --pull never --name "d-luna-$drillOwner-volatile" --label "com.aiclient.d-luna.owner=$drillOwner" --label com.aiclient.d-luna.purpose=redis-aof-rehearsal --publish 127.0.0.1::6379 --mount "type=bind,source=$drillRoot/volatile,target=/data" --memory 1g $drillImage redis-server --save "" --appendonly no --maxmemory 768mb --maxmemory-policy noeviction
docker start "d-luna-$drillOwner-volatile"
node scripts/ops/redis-aof-probe.mjs seed $drillOwner "d-luna-$drillOwner-volatile"
docker stop --timeout 30 "d-luna-$drillOwner-volatile"
docker start "d-luna-$drillOwner-volatile"
node scripts/ops/redis-aof-probe.mjs lost $drillOwner "d-luna-$drillOwner-volatile"
```

创建 `persistent` 时复用上面的旧参数，但名字和 bind 子目录都换为 `persistent`；不能重用 `volatile` 数据。依次 start、`seed`、`enable-aof`，随后单独运行 `ready` 直到本次首次重写成功。`ready` 是单次检查，失败要查看真实状态，不能无限盲重试。保持短租约已经按 Redis 时间自然到期，再检查后续恢复断言。

正常停止 `persistent`，读取退出码/OOM 状态，复制其完整 `appendonlydir` 到空 `restored` 目录并逐文件核对 SHA256。仅删除已停止的本轮 `persistent` 容器本体，保留目录。用以下参数重建同名容器，挂相同 `persistent` 目录：

```text
redis-server --save "" --appendonly yes --appendfsync everysec --dir /data --appenddirname appendonlydir --maxmemory 768mb --maxmemory-policy noeviction
```

其他 create 参数/所有权标签保持不变，start 后运行 `recovered`。`ready` 核对 fsync 状态且至少经过一个 everysec 周期后，单独 kill 专用候选、读取状态、start、再跑 `recovered`。运行 `restored` 容器则挂 `restored` 备份目录并使用相同 AOF 参数，start 后依次跑 `recovered`、`settle`，正常 stop/start 后跑 `settled`。长映射 fixture 的 TTL 为 10 分钟；超时自然失效时重新用新 owner 从头建立 fixture，不能手改 TTL 绕过断言。

真实 checkpoint 可通过 Node 测试运行，模式应与上面所在阶段匹配：

```powershell
$env:D_LUNA_DRILL_OWNER = $drillOwner
$env:D_LUNA_DRILL_CONTAINER = "d-luna-$drillOwner-restored"
$env:D_LUNA_DRILL_MODE = 'settled'
node --test tests/redis-aof-recovery.test.mjs tests/luna-memory-report.test.mjs
node node_modules/jest/bin/jest.js --runInBand --runTestsByPath tests/runtime-redis-config.test.js
```

可用 `memory` 模式采集**仅本轮专用容器**的 INFO/cgroup-v2 白名单样本，取输出的 `memorySample` 交给离线工具。它不是通用生产采集器；缺少 cgroup-v2 文件时失败，不用 Docker working set 冒充同一口径。没有新增依赖或后台进程。

结束时逐个 stop 自己仍运行的容器，单独 inspect 确认后逐个 rm（不加 `-v`/`-f`）。核对目录绝对路径严格等于 `GetTempPath()/d-luna-本轮UUID`，保留需要的脱敏证据后，用 `Remove-Item -LiteralPath <该绝对路径> -Recurse` 清理自己产物，再复查不存在。不要按名称模糊匹配扫除其他资源。

本轮清理已实际完成：三个专用容器分别正常 stop，退出均 0、OOMKilled=false，然后逐个 rm；只读核对 owner 标签剩余容器=0。临时根实际解析路径与预期 UUID/临时父目录一致、无 reparse point，8 个自身文件随该目录按 `Remove-Item -LiteralPath ... -Recurse` 删除（未加 Force），复查目录不存在。未创建专用 Docker 卷、网络或新镜像，未做通用清理。上面的合成备份哈希与脱敏结果为留存证据；临时 Redis 数据/状态文件不再保留。
