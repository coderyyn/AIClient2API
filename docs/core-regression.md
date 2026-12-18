# 核心业务回归

## 离线入口

Windows PowerShell 7，在仓库根目录执行。需要本机 Docker Desktop 及已有的 `redis:7-alpine` 和 `aiclient-tests:mainland-hardened` 镜像。测试镜像需要在 /app/node_modules 提供与候选匹配的 Jest、Babel、sharp 和 better-sqlite3。

```powershell
pwsh -NoProfile -File scripts/ops/core-regression.ps1 -Revision HEAD
pwsh -NoProfile -File scripts/ops/core-regression.ps1 -Revision HEAD -Full
```

第一条用于定向验证。第二条包含同一组核心用例并执行仓库 Jest 全量回归。每次最终业务版本更新都要跑全量。记录提交、测试覆盖包 SHA256、依赖镜像 ID 和结果。两种模式都先运行入口自身的 Node 测试。其他原生 Node、Go、浏览器及性能专项按受影响路径另跑。

业务代码来自指定 Git 提交。仅显式覆盖当前目录下的 `scripts/ops/core-regression.mjs`、`tests/core-regression.test.mjs`、`tests/core-business-http.test.js`。未提交的业务修改不会被测到。尚未提交的业务候选要先固定隔离快照，单独核验变更文件清单与哈希后再使用相同容器入口。不得把其他工作区变更一起打包。

每轮新建无外网、无暴露端口、无业务挂载的 Redis 和 Node 容器，Redis 使用随机所有者标记，等待真实 RPM 保护期。源码压缩包只读挂载，测试写入在临时 Node 容器内。若异常中断，按本轮唯一的 luna-smoke-int 名称和镜像核对残留，勿停止其他任务。入口不启动或替换正式服务。

## 通过条件

| 链路 | 核心断言 |
|---|---|
| gpt-6-luna、gpt-5.6-luna | Responses、Chat 各测流式和非流式，正文、终态、模型、派发次数、计量钩子和租约释放。另测两轮工具调用 ID 匹配 |
| gpt-image-2 | 经辅助模型的 image_generation，检查工具模型和生成结果，解码 PNG 并检查资源归还 |
| gpt-image-2.6 | 核对原生生成端点、模型和可解码图片。编辑另测 JSON、Multipart、多图、失败和重复交付 |
| 官方 Key 非 Luna | 独立官方适配器的 HTTP 回环、Fast 档位和混合路由，检查上游请求、响应和计量 |
| 异常与账号池 | Redis 真实租约、冷却、截止时间、断开、已交付内容禁止重放、终态错误、失败后释放 |

核心套件缺失、没有通过用例、非预期跳过、Jest 非零退出或隔离检查失败均不通过。只豁免明确命名的 Luna 每分钟 600 请求实时负载用例。常规 Jest 配置不运行依赖外部服务的 api-integration.test.js。模拟认证、可控回环上游和钩子观察不能证明真实账号权益、真实费用或生产持久化。

## 真实请求单独验收

仅在已授权的候选环境和业务通道进行，先核对版本和来源。不要把上面的离线入口指向真实 Redis。正式容器的旧版本结果不能替代当前候选。测试账号只用仍有效的访问凭据，不在隔离副本刷新生产授权。缺来源、权限或不能限制发送时，记录阻塞并停止相应付费步骤。

每次业务候选至少串行验证 Luna 文本、gpt-image-2、gpt-image-2.6、明确走官方 Key 的非 Luna 文本。各用例单独核对实际派发渠道及模型、发送次数、客户端可用结果、审计终态及计量。生图须解码并核对数量及尺寸。限制每例一次实际出站，禁止静默换号、换模型或自动补发，遇到 429 停止，断流或超时记为未知。记录脱敏状态、哈希和计数，不保存凭据、原始请求、回复正文或原图。
