# Luna 候选离线验证工具

本工具只做本地虚拟时钟计算，不发送请求、不启动服务、不读取真实配置或生产日志，费用为 0。它不调用业务调度器，不能证明真实链路已通过压测，也不能授权灰度或上线。账号只使用 A1、A2、B1–B5、C1–C4、D1。

## 复跑

在仓库根目录运行，使用已有 Node/Jest，无需安装依赖：

```powershell
node node_modules/jest/bin/jest.js tests/luna-capacity.test.js tests/luna-capacity-cli.test.js --runInBand
node scripts/ops/luna-capacity.js --scenario baseline --phase phase1 --require-target
```

默认计算 14 个合成场景、三组容量，对照 current / phase1 / phase2。默认仅向 stdout 输出 JSON。要保存全部证据：

```powershell
if (-not (Test-Path -LiteralPath 'outputs/luna-local-20261215')) {
    New-Item -ItemType Directory -Path 'outputs/luna-local-20261215' | Out-Null
}
node scripts/ops/luna-capacity.js --scenario all --phase all --out outputs/luna-local-20261215/luna-capacity-results.json --report docs/luna-capacity-results.md
```

`outputs/` 已在仓库 `.gitignore` 中。结果 JSON 不放在脚本目录，也不提交。输出参数只允许上述本地目录下 `luna-capacity-*.json`，报告只允许 `docs/luna-capacity-*.md`；父目录须事先存在。

退出码：0 仅表示模拟守恒且未发现超限/泄漏；1 为参数、输入或本地 IO 错误；2 为加了 `--require-target` 后仍未达到完整交付目标；3 为模型不变量失败。正常目标要求 30 个到达分钟各 600 条 Luna、18,000 条全部完整结束，不能用接纳或 HTTP200 代替。

## 可选脱敏影子输入

```powershell
node scripts/ops/luna-capacity.js --events tests/luna-capacity-events.jsonl --phase all --trace
```

随附示例包含读体 50 秒、安全换号、不允许重放、残缺200、取消、图片和探测。示例只有六条 Luna，不是 600/分钟的负载证据。`--trace` 最多保留十万条匿名状态事件；截断会标记 `traceTruncated`。

输入是显式指定的 JSONL，仅允许 `tests/` 或 `scripts/ops/` 中命名为 `luna-capacity-*.jsonl` 的普通本地文件（最多16 MiB、10万事件）。拒绝网络地址、UNC、越界目录、符号链接/目录跳转和任意额外字段；不自动寻找、转换或读取生产文件。请在外部先脱敏，再明确指定输入。本工具不知道真实请求与代号的映射。

每行必填：

|字段|含义|
|---|---|
|`atMs`|相对入口时间，0 ≤ 值 < 1,800,000|
|`kind`|`luna` / `nonLuna` / `image` / `probe`|
|`firstMs`|实际发送后首次有输出时间（毫秒），不是40秒计时预算|
|`durationMs`|实际发送后完整响应耗时；必须不小于 `firstMs`|

可选字段：`bodyMs`（读体耗时）、`cancelAfterMs`（入口后取消）、`faultMs`（尝试故障时刻）、`preferredAccount`（只接受12个代号）、`pinAccount`（禁止偏好回落）、`safeToReplay`（默认文本允许，图片/探测始终禁止）、`outcomes`（最多两次尝试的终态）。时间必须为有限非负数；除入口时刻外最大3,600,000毫秒。

`outcomes` 允许 `complete`、`safe_failure`、`partial_failure`、`http200_incomplete`、`invalid_terminal`、`empty`、`truncated`。只有 `complete` 算完整交付。未指定尝试终态时默认 `complete`；第二次尝试重用相同服务时间参数。这是可审查的模型假设，不会解析真实响应或判断真实副作用。

不要加入 prompt、图片、账号、邮箱、request ID、IP、代理URL、凭据或原始响应；未通过校验的值不回显。JSON 内保留输入与脚本 SHA-256，可核对复跑是否使用同一候选。

## 模型范围与历史数字

- 每个场景都是 600 新 Luna/分钟 × 30 个虚拟分钟；排空后按到达分钟统计完整交付，同时另外列出真实虚拟墙钟分钟的完成数。其他文本、图片和探测另计。
- 上午的13.49 / 13.37 / 21.49秒与下午的12.32 / 11.68 / 20.10秒是高负载分钟的每新Luna累计尝试耗时 mean/P50/P95。模型近似成单次请求分布；真实高分钟约1次尝试/请求，不足以恢复单请求分布和相关性。
- 历史168/200为同时占槽P95/P99，非秒。非L峰20为并发，非RPM。额外非L采用每15秒一波20条、每条10秒（80/分钟）的显式假设；并发需求峰20，但受实际候选15个普通非L分组槽和共用总槽限制，可能排队。
- 合成分布按1000等权排序样本三段线性插值，固定P50/P95，解出低端点匹配均值；上端点上午26秒、下午25秒为假设，顺序按 `(i*73)%1000` 打散。完整公式在结果报告中。
- 一期 214 总槽。二期只给 A/C 六号的 Luna 与总槽各加 2 至 226。current 使用 12 月 15 日配置快照，九号总槽 64，B3/B4/D1 不限，总体均未设分组上限，权重均为 1。业务安全策略在三组中相同。
- v2 根据本地 Redis 联调校准普通选号。无显式偏好时先选在途最少的可用账号，再用平滑权重近似并列排序。权重不代表承接比例。真实路径还受亲和性、混合路由、历史用量和并发请求时序影响。回放与实际发送分布应分开验证。
- 入口110秒总预算；读体不占槽；首次上游发送后40秒做完成/安全重放检查。已输出或不可重放则继续等完整结束。第二次共享总预算，不增加一个110秒预算。5.6 Luna规则不在模拟范围。
- 离线模型保留旧版空槽基线，按正常业务、重试、探测的顺序分配。图片和探测都占非 Luna 分组及总槽，探测全池 4、每号 1，不受普通文本开关影响。该模型不含新版非抢占式检测优先或实际混合路由的直接拒绝行为，不能据此预测新策略覆盖率或批准生产分组。验收须用真实 Redis、队列与混合 HTTP。
- 降级假设：排队每轮最多20秒、入口未结束请求最多1200，明确记录失败/拒绝。20秒并非已经实现的业务配置；它避免拥塞时让排队耗尽完整交付预算。
- 回放按滚动分钟限制全池重试 60 次、每出口 18 次，重试并发全池 4、每出口 2，保留 1 个正常槽。运行时使用[动态重试预算](luna-retry-guard.md)，开关默认关闭。固定预算在启动期可能偏宽，稳定 600 次/分钟时少 1 次。
- 模型未运行 Redis，也未模拟跨进程预留、故障去重、动态熔断或半开。A/B/C/D 是合成出口。实际 110 秒截止只覆盖非流式 Luna 号池业务，回放对其他类别也统一使用 110 秒。

## 结果与证据

[结果摘要](luna-capacity-results.md) 保留候选矩阵、三个容量对照、失败原因、模型假设及实际路径缺口。完整 JSON 按需生成，包含：

- Luna、其他文本、图片、探测分别统计的到达/接纳/完整/失败/拒绝与分母；
- 首次/重试队列P95、未发送排队失败P95、完整成功P95/P99/最大值和全部终态P95/P99；
- 尝试放大、每号滚动RPM与类/总槽峰值、组累计占槽秒、每分钟Luna到达队列完整率；
- 全池/出口重试并发和滚动计数、40秒保留/换号次数、超限与泄漏证据。

`baseline` 与 `latency_12_32` 是正常近似；`extreme_tail` 单独注入5%的180/240秒故障，不能混为历史正常长尾。`congestion` 把服务时间乘4；`admission_burst` 将每分钟600条集中同时到达且服务240秒，专门验证入口拥塞。其他场景覆盖图片/探测、B组重置/临期、D热点、慢读体、断开和重试压力。

所有结论仅对同一模型、输入与预算成立。真实路径仍需独立验证完整结束、取消传播、Redis租约、真实出口、动态重试预算和背压；模拟不能替代真实业务验证。
