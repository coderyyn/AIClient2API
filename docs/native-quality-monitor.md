# Sol 指纹检测

服务端内置、默认关闭，不依赖本机定时任务，不导入任何历史结果。它给出 ModelTrace 统计归因，不证明模型身份或业务能力；不会修改账号健康、权重、路由、冷却、额度或订阅。管理页在现有用量卡片内分别展示账号健康和指纹状态，保留刷新、下载和账号管理操作。

## 安全与预算

- 仅控制进程运行。每 3 小时固定 UTC 窗口（00:00、03:00……），无补测、无追赶。每个自动窗口只执行一次。手动任务需要在管理页单独确认，消耗订阅额度，不占自动窗口也不参与基线和保持率。两种任务不能并行。
- 每窗重新发现当前可用 Codex OAuth，按真实账号身份去重；身份、凭据、代际或策略冲突拒绝该账号。账号必须有明确凭据路径、有效且一致的账号/subject 信息及有效期。不会扫描其他凭据目录、刷新 OAuth 或调用账号模型目录。
- 同账号出现多个不同 UUID 时，即使凭据一致也视为容量归属冲突并拒绝：现有业务按 UUID 持有容量，诊断不能假定这些 UUID 已共享同一账号容量，或通过改变业务并发来解决。完全相同 UUID 的重复记录去重为一号。
- 每个账号在每个自动窗口或每次确认的手动任务内，至多发送三道不同的题目，同号串行；默认全局并行 2，可通过受鉴权管理入口在 1–4 间调整。任何一条失败即结束该账号本轮；没有重试、补发、换号、官方 API 或其他提供商兜底。
- SQLite `synchronous=FULL`，在任何发送前一次事务预占三个挑战。未知提交、崩溃、取消或重启均不归还预算。固定窗口不含发布 epoch，版本切换不能重置同窗预算。
- 独立 180 秒控制租约，5 秒续期；单次请求本地 90 秒、Go socket 最多 95 秒。旧租约过期后才能接管；旧运行标为 `abandoned_unknown`，原预占与未知结果保留。每次控制进程启动重新关闭，人工启用后仍跳过当前窗。
- Redis 原子取得**目标账号**总容量、nonLuna 容量并消费共享 RPM。已有业务或排队者优先。仅在 Redis 明确表示容量繁忙且尚未取得租约时，每秒重新检查同一题的准入条件，最多等候 180 秒。等待不进入业务队列，不扣 RPM，不向上游发送。配额、健康、身份、代理、进程就绪、配置、自动时窗或租约校验失败立即停止该账号本轮。未知结果不重试，取消不退 RPM。
- 执行进程就绪还需主控报告的完整预期拓扑、实际 ready 集合、每个进程的新鲜 boot/心跳及实际配置 revision 一致；只看到旧配置 ACK 或一部分存活进程不足以派发。
- 诊断仅在独立请求体中固定 `gpt-6-sol`，不改共享 adapter 或账号字段。Luna-only 的模型重映射不进入诊断；显式 Sol 禁止和可用性限制仍保留。该例外不能用于业务请求。

## 手动检测

打开用量页后，点击「立即检测」或单号的「检测」。选择账号时可查看跳过原因和最大请求数。预览不发送挑战。确认后任务在服务端运行，关闭页面不会取消任务。重复点击或响应丢失时按原任务编号查询进度，不自动重发。取消会停止该任务的后续发送，已消耗的题次和 RPM 不退回。暂停服务端巡检会同时停止手测，必须由正式目标的运维入口重新启用。

手动任务在监测私库的 settings 内独立保存，按任务编号和账号代际追踪。控制进程中断时未确认的发送保留为未知，不自动接着发。手测记录与自动观测分开，单次手测偏离不影响历史异常判定。自动与手动执行均不换号、不补发、不走付费兜底。

## 单次物理发送

控制进程在发题前根据现有配置选定唯一通道，失败后不会切换。业务已为 Codex 启用 TLS 转发时使用一次性 HTTP socket 访问就绪的本机专用入口 `/internal/native-quality`。业务未启用时，控制进程按题启动镜像内同一 Go 程序的 `--native-quality-once-v1` 模式，仅用父子进程私有管道传输，不监听端口，不修改业务配置。握手成功后再次确认身份与租约，才写入一条请求。子进程退出后释放租约，暂停、超时或父进程消失时取消。

两条通道均限定 POST、固定 `https://chatgpt.com/backend-api/codex/responses` 和已核验的显式代理。管道只接受 Sol 流式挑战的指定头集合，不把账号和代理凭据放在进程参数或环境变量里。不使用 Axios、OAuth 初始化、共享 adapter 的发送方法、请求原文采集或计费钩子。失败记录仅允许固定分类，保留已有的观察格式，不保存上游回复或错误原文。

该入口始终新建经已验证代理的 TLS 连接。H2 只调用一次 `ClientConn.RoundTrip`，不用共享缓存；HTTP/1 直接写一次请求、读一次响应，不经过 `http.Transport` 的隐式重发。307、401、429、5xx、GOAWAY、RST、连接错误均直接结束。内部模式由专用入口决定，不接受用户头控制；`X-Aiclient-Quality-*` 不会向上游转发。HTTP/HTTPS CONNECT 状态严格等于 200，HTTPS 代理先验证代理 TLS；代理失败不会直连。业务原传输保持原行为。

**8192 是观察目标，不是已实现的上游硬限额。** Codex 现有兼容逻辑会去除不支持的 `max_output_tokens`；本功能不会先发送不支持字段再重试。实际可保证的是 90 秒客户端超时、2 MiB 响应字节限制及零重试。脱敏状态公开 `hardOutputTokenLimit=null`，记录上游提供的实际输出 token 聚合；上游未给 usage 时该数未知。超过本地限制的输出无效，绝不会作为正常样本。

## 判定和纵向指标

只读取内置校验库并核对固定 SHA256；损坏时关闭该轮，不下载、不更新缓存。三条不同挑战均必须收到原始 SSE 的单一 `response.completed`、`status=completed`、返回模型严格为 Sol、完整 assistant 文本；拒绝截断、缺少终态、refusal、工具调用、矛盾模型、delta/最终文本不一致。不会用 `[DONE]`、文本 done 或 EOF 合成完成。

纯整数格式、每个值 1–355，294 / 311 / 329 各允许 ±5% 数量误差。必须三个有效输出、相同库/策略，归因权重 ≥0.95 且前两名分差 ≥0.90；不满足即未知（细分低置信、无效、容量、错误、缺测等）。

两个相邻一致 Sol 窗口建立正常基线。此前有过异常的身份保留原历史并单列，排除组不会因恢复而自动纳入。首次高置信其他模型归因标“待复核”，连续两个相邻一致轮次才确认；恢复也需连续两轮。缺测打断连续性。首次异常候选的时间不随以后确认、恢复或复发移动。始终保留监测开始到首异常前的业务量，并单列正常基线建立到其后首次异常或当前的用量。账号级用量观测必须在一小时内，无独立时间或存在失效标记均跳过。恢复保留首次异常和复发记录。

24h、72h、7天只统计已成熟的账号代际。退出、停用和缺测者保留分母；缺口归未知，尚未确认的异常候选归未知。恢复不算连续保持。策略、库、模型、账号代际分别分段，另列正常对照、排除对照、单列观察、曾波动队列。

业务量只消费现有受控运行事件中的不可变代际、去重 attempt ID 和原生 Codex 成功 usage 数值，不使用邮箱累计减法。诊断不经过该事件链。新增独立来源 boot/序号和静默水位元数据，不修改用量库 schema、永久账本协议或计费处理。必须所有执行进程序号连续、无在途请求、无完成回调/钩子/持久化积压，且水位覆盖截止点，才可标完整；重启、旧版、缺号、积压、缺 token 字段或过期水位均标未知。实时截止点通常领先最近静默水位，显示未知是正常的保守结果，页面数字只表示已收到的去重事件。

监控数据仅含哈希、UUID、代际、模型、时间、数值和私有标签；不存密钥、邮箱、代理地址、原文或挑战输出。

## 受控启停与发布接管

本功能不自动写任何正式配置。正式部署需提供独立持久化私有目录（Linux 0700、同运行 UID，文件 0600），不得放入 `configs`、用量库或候选快照中：

```text
NATIVE_QUALITY_MONITOR_STORE=/app/private/native-quality
NATIVE_QUALITY_MONITOR_TARGET=<正式容器 hostname>
NATIVE_QUALITY_MONITOR_RELEASE=<正式候选的 40 位提交 SHA>
```

还必须是 `RUNTIME_WORKER_ROLE=control`、`RUNTIME_MULTI_WORKER_ENABLED=true`，发布 SHA 必须与镜像内 `REVISION` 文件一致。候选使用 `NATIVE_QUALITY_MONITOR_CANDIDATE=true`，或省略正式目标/版本授权。目标、发布版本、当前进程 nonce 和本机进程权限共同约束启用；复制启用记录/配置到候选或新进程不能派发。旧版本无该功能，默认也不派发。

在主控完成自动化验证、独立验收和正式切换后，**同一维护窗口**暂停唯一旧本机生产订阅监测，核对运行、排队、锁和未知结果已无在途，再在目标容器内运行：

```sh
node scripts/ops/native-quality-monitor.mjs status
node scripts/ops/native-quality-monitor.mjs enable --target <hostname> --release <sha> --legacy-quiesced
node scripts/ops/native-quality-monitor.mjs status
```

`--legacy-quiesced` 是运维对已完成旧任务静默核验的记录，不会代替核验，也不会改本机任务。CLI 不要求新口令，不读生产密钥；依赖容器/服务器权限。启用返回下一个固定 UTC 窗口时间，当前窗跳过，不回填。没有匿名 HTTP 启用端点，现有管理端认证不能绕过。

CLI 从受保护的、仍存活的控制进程绑定读取实际 worker 角色和正式运行条件；`docker exec` 无需人为补控制 worker 的角色环境变量。容器级目标/发布变量仍必须匹配镜像及该绑定。

停止可用 `node scripts/ops/native-quality-monitor.mjs pause` 或页面暂停。CLI 先持久化停止标记，控制进程在至多下次 5 秒轮询、活动请求通常 1 秒检查内取消；须持续读取 `status`，直至 `running=false`、租约释放。页面暂停会等待取消、落盘与释放完成。关 sidecar 前先排空监测，服务 shutdown 已按此顺序执行。回滚时先停止并确认原生监测静默，再由主控恢复旧调度一次；本功能不自行恢复旧任务。

管理端接口均经过既有认证：

| 接口 | 行为 |
|---|---|
| `GET /api/native-quality` | 脱敏状态、最近自动窗口、下次排期、手测任务、业务覆盖和保持率 |
| `POST /api/native-quality/pause` | 停发、取消、等待排空并回读 |
| `POST /api/native-quality/manual/preview` | 只读检查可用账号与跳过原因，返回短时任务编号、可选范围和最多请求数 |
| `POST /api/native-quality/trigger` | 仅接受预览后的明确确认 `{taskId,uuids,confirmed:true}`。同一编号和选择重复提交只返回原任务，范围变化拒绝 |
| `GET /api/native-quality/manual/{id}` | 查看单号或批量任务的进度和结果 |
| `POST /api/native-quality/manual/{id}/cancel` | 仅取消指定手动任务 |
| `POST /api/native-quality/annotation` | `{uuid, label, cohort, priorFluctuation}`，独立私有映射。对已建立映射的账号须传服务端 currentBindings 给出的 generation 和 segment |
| `POST /api/native-quality/parallel` | `{maxParallel:1..4}`，仅调度并行参数 |

用私有映射把现有 Test 标签绑定既有 UUID；Test-1/2 选择“排除正常基线”，Test-3/4/5 选择“单列观察”，曾波动者勾选“曾波动”。Test-5 自报当前正常仍只是注记。产品代码、测试与文档不包含五个生产账号的 UUID、邮箱或凭据，不改账号字段。

### 身份与恢复

监测代际由实际请求采用的账号主体生成摘要，不依赖调度配置里的状态字段。同主体换令牌沿用监测记录，不同主体分别建基线。账号标注跟随代际，使用量只归给发送时对应的代际及策略。订阅日期与套餐名仅供展示。检测使用该账号最近一小时内成功获取的官方额度，核实适用的 5 小时、周额度和配置上限。显式拒绝、登录过期、额度耗尽、刷新失败后沿用的历史额度、身份不一致或额度不足以确认时跳过。准入和实际发送前均重新校验，不依赖其他账号刷新产生的全局时间。控制进程使用执行进程一致的 Redis 启动标识，不加入业务恢复计数。只有控制端和执行端的静默水位、积压、序号均可确认时才能显示完整覆盖。

控制进程异常退出后，替代进程等待旧的 180 秒租约过期再接管已有数据库，不补测旧窗口，接管后保持关闭。运维回读需要同时满足 running=false、quiescent=true、releaseUncertain=false。释放未确认会持续停发，不能通过重启或再次 enable 清除。先核对 Redis 租约、上游请求及未明消费，再由运维单独处理。监测不自动修改官方额度或调度配置。

## 隔离验证

新增 `tests/native-quality-*.test.mjs` 使用 Node 原生测试器；只用唯一系统 TEMP 下的合成配置、合成凭据/事件、私有 SQLite 和 loopback HTTP。Redis 测试要求任务自有 `network=none` Redis，以及共享其网络命名空间的短时测试容器，设置 `NATIVE_QUALITY_ISOLATED_REDIS=true`，不接收任意 Redis URL。

```powershell
$env:NATIVE_QUALITY_TEST_TEMP = '<本次私有 TEMP>/fixtures'
# 仅在隔离 git-archive 副本的根目录创建合成构建元数据，禁止覆盖真实 checkout。
('1' * 40) | Set-Content -LiteralPath ./REVISION
node --test tests/native-quality-monitor.test.mjs tests/native-quality-api.test.mjs tests/native-quality-manual.test.mjs tests/native-quality-fleet.test.mjs
```

Go `quality_test.go` 覆盖 H2/HTTP1 单次发送、307、不完整/取消、代理拒绝和内部入口隔离；使用本地缓存依赖、`GOPROXY=off GOSUMDB=off` 和 `docker build --network=none`。不得为验证访问真实账号或配置。独立验收、生产容器/Redis、真实终端与费用、生产自然用量连续性和实际浏览器视觉仍须主控分别标明证据，不能用合成测试宣称生产已放行。
