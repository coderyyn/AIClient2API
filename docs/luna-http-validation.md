# Luna 隔离 HTTP 联调

`tests/luna-pool-http.integration.test.js` 默认跳过。只验证合成本地流量，不连接生产、真实账号、既有 Redis 或外部上游，不需要凭据或付费调用。

## 运行

在仓库根目录使用 PowerShell 7，要求 Docker 中**已经存在** `redis:7-alpine` 和 `aiclient-tests:mainland-8a6849b`。脚本不拉镜像、构建、安装依赖或启动常驻服务。

```powershell
# 默认小样本
pwsh -NoProfile -File tests/fixtures/luna-pool-isolated.ps1

# 优先验证正常完成 + 首次空 ECONNRESET
pwsh -NoProfile -File tests/fixtures/luna-pool-isolated.ps1 -TestNamePattern 'normal unary|first empty reset'

# 显式启用真实时钟 600/min、投递窗口 60 秒
pwsh -NoProfile -File tests/fixtures/luna-pool-isolated.ps1 -Realtime600

# 持续投递 30 分钟，在同一个进程与同一组 Redis 计数器中完成
pwsh -NoProfile -File tests/fixtures/luna-pool-isolated.ps1 -Realtime600 -Minutes 30
```

默认小样本也需要等待全新 Redis 自带的 **60 秒 RPM 恢复安全窗**。不修改时钟、RPM、租约或排队结果。可选负载另有 1 至 30 分钟投递窗口及约 13.49 秒收尾时间。

运行器创建唯一 `luna-smoke-int-...` Redis：`--rm --pull=never --network none`，不发布端口；Node 仅使用 `--network container:<本次 Redis>`。仅挂载临时源码快照，复用测试镜像 `/app/node_modules`，不挂载工作区、真实配置或凭据目录。结束后停止本次 Redis 并删除临时快照。

快照以 `git archive HEAD` 的源码、包清单、Jest/Babel 配置为基础，覆盖运行器中明确列出的本批文件；运行器输出基线提交和源码清单 SHA256。并行实现加入新依赖时须审查并补充 `$overlays`，不能改成复制整个工作区。源码复制中变化即失败。

测试额外要求 `LUNA_POOL_HTTP_ISOLATED=true`、Redis 固定 `127.0.0.1:6379`、当前独占容器的 owner marker，以及只有回环接口的网络空间。不要手工把这些变量指向已有 Redis；使用上述运行器。

## 覆盖与断言

使用[离线容量模型](luna-capacity.md)的 `candidate('phase1')` 生成 A1、A2、B1–B5、C1–C4、D1 共 12 个合成号，保留总并发、Luna/非 Luna 并发、权重及 180 RPM。每个用例重载账号池后核对 `providerWeight`。Potluck Key 设置 214 并发，使用真实分布式 Key 租约。出口和代理元信息为合成数据，实际发送只到回环 HTTP 上游。

调用链为真实 HTTP → `createRequestHandler` → `common` → `service-manager` → `ProviderPoolManager` → `RedisLeaseCoordinator` → 合成 SSE 上游。替换认证初始化、adapter 构造和 UI、日志、插件旁路。选号、限流、租约和重试决策走实际代码。测试显式将出口策略和重试预算设为 `enforce`，并检查每个请求的 `lunaDeadline`。

- 非流式 GPT-6 Luna 正常完成，一次发送、一次计量、一次租约释放。
- 兼容返回 HTTP 200 的截断与未完成响应保留用量，审计分别记录 truncated 和 incomplete。
- strict 同号过载在预算为零时只发一次，允许重试时同号发送两次。核对实际 RPM、使用量、重试频次及一次租约释放。
- 首次零输出 `ECONNRESET` / 超时：不同账号、不同出口组接手，先释放旧租约，最多两次发送，无额外排队或秒级退避。
- 输入含工具、观察到工具或输出文本后连接中断：不跨账号重放。
- 客户端断开：上游连接关闭，租约回收，不再派发、无虚构成功用量。
- 原始 Luna 110 秒预算耗尽：504，零选号派发及 RPM 消耗。
- 真实占满 214 个 phase1 Luna 槽位，确认 HTTP 只排队、未发送；释放一个真实租约后唤醒完成。
- 在同一满槽条件下，先让 HTTP 请求排队，再登记检测等待。只释放目标账号一份容量，核对队列先唤醒也不会抢走它。检测获槽后释放，业务再实际发送一次。两次 RPM 扣减分别对应检测准入和业务发送，只有业务产生 15 个合成 tokens。这里用真实 Redis 检测准入，不发送指纹问题。
- 各用例核查真实 Redis 的 provider/Key 租约和队列清空、重试 reservation 删除、无重复释放，以及真实 RPM send 计数。

可选负载以每 100 毫秒一次为目标按真实时钟投递。合成上游每次延迟 13.49 秒。每次解析 JSON 并校验 `object=response`、`status=completed`、完整期望输出及用量。每分钟检查已结束请求后释放其测试引用，计数器不重置。全程发送量、完整结果、账号释放及 Key 释放均须等于 600 × 分钟数，聚合用量为 9,000 × 分钟数。全池峰值须为 100–214，每号均须遵守并发上限和滚动 RPM 上限。最终成功数在排干后计算。

`rpmWindowUsed` 在收尾结束时读取，所以它通常小于整个投递窗口的发送数；每号峰值租约每 20 毫秒采样，不声称捕获采样间隔内所有瞬间峰值。

计量断言复用 `extractUsage` / `mergeAttemptUsage`，核查实际请求生命周期发出的 unary/stream 用量钩子与 attempt 状态。它不验证生产永久账本、数据库或跨进程插件投递。合成性能结果不能代表真实上游吞吐或成功率。

## 失败定位

保持失败断言，不降低门槛。HTTP 超时会输出合成请求的发送数、请求数、队列及末尾告警；不会保存请求体、图片、认证内容或原始流。若新实现接口尚未合入，先补齐经审查的源码依赖白名单再跑；若链路已进入业务而断言失败，向实现线提供场景、候选 hash、HTTP 状态和失败断言。

## 本次验证记录

2026-12-15 21:59（北京时间），`providerWeight`、重载核对和真实 Key 租约版默认小样本 **9 passed / 1 skipped**，Jest 86.847 秒（包含自然 RPM 恢复窗）；退出码 0。基线 `44eba4a61bd819554020467c690f21ba166189d8`，本次源码清单 SHA256：

```text
FF6FFCF7D9867FD53C61B8C52F16284B177E74A79C90359D28381F1975D464C0
```

未显式启用时，本机直接发现该套件的结果为 10 skipped，未连接 Redis。执行后检查本次临时容器已不存在。

2026-12-15 22:05（北京时间）显式启用 `-Realtime600`，使用 `providerWeight` 的源码快照 `AC36F91177230F2F8E4317FE99C36256EE761B1527BF2E54DDC5D627C6F4DAFC` 通过 10 项测试。60 秒投递 600 个请求，合成上游每次等待 13.49 秒，含排干共 73.51 秒。完整有效 600 条，峰值租约 136，P95 为 13.536 秒，P99 为 13.556 秒，收尾时两类租约和等待队列均清空。

分流核验中 D1 的权重为 25，实际收到 101/600 次。Redis 普通选号优先考虑在途数量，不能把权重当作固定流量分成。该结果用于校准回放，在后续版本上应按相同条件重新验证。永久账本、跨进程插件投递、实际出口与真实上游性能均未验证。
