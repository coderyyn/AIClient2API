# Codex 非流式无内容重试

首版只用于实际 Codex OAuth 的 pool 普通文本请求。配置 tools（包括空数组）、工具历史、图像/音频、previous_response_id、conversation 或入站 turn-state 的请求均不启用。流式客户端请求不启用。

`CODEX_NO_CONTENT_TIMEOUT_MS` 可通过服务配置或环境变量设置正数，默认 45000ms。文本和拒绝算有效内容；reasoning 只记进展。观察到工具、图像或未知非文本事件后永久关闭本请求的重放。完整 SSE 继续由原 `parseNonStreamResponse` 聚合和补全。

预算从 HTTP 入口的单调时钟开始，包含初始排队（含已验证 edge lease 的等待时长），共 110 秒。第一尝试的无内容计时最多使用剩余预算，第二尝试必须有完整的配置窗口才启动。已经有有效内容的长响应不受此预算截断。整个请求最多两次实际上游发送，底层 overload/rejected-field 重发也占用次数。

无内容超时使用 `CODEX_NO_CONTENT_TIMEOUT`；完成空内容、空断流和预算耗尽使用 `CODEX_NO_CONTENT`，并携带原因。它们跳过账号错误计数，不伪装成客户端取消或成功。

首次无内容超时可以在原选号 deadline 过期后对不同真实账号做一次即时选号。完成空内容的重试仍遵守原 deadline。原 deadline 不重置；即时选号没有空位或前排已有请求时立即结束，不等待、不回原账号、不跨 provider、不降模型。账号以现有 `codexAccountKey` 判断，身份未知不重放。旧读取退出并释放账号插槽后才选号，Key lease 留到整个请求结束。

请求审计显式记录 TTFT、reasoning 进展、无内容原因、是否禁用重放及换号结果，不新增 prompt/输出/凭据日志。已知失败 usage 进入现有 attempt 合并链路；成功尝试决定业务计费，每次已知 usage 保留账号归属，未知 usage 不补零。

账号的 `retryPolicy=strict` 继续优先执行既有严格决策表：无内容与无内容超时不跨号重放。观察器关闭重放后，额度/过载分类仍保留冷却信息，但不能重新打开重放。即时换号同时检查请求的共享总尝试上限与客户端首字节边界。
