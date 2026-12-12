# Codex 非流式无内容重试

首版只用于实际 Codex OAuth 的 pool 普通文本请求。配置 tools（包括空数组）、工具历史、图像/音频、previous_response_id、conversation 或入站 turn-state 的请求均不启用。流式客户端请求不启用。

`CODEX_NO_CONTENT_TIMEOUT_MS` 可通过服务配置或环境变量设置正数，默认 45000ms。文本和拒绝算有效内容；reasoning 只记进展。观察到工具、图像或未知非文本事件后永久关闭本请求的重放。完整 SSE 继续由原 `parseNonStreamResponse` 聚合和补全。

预算从 HTTP 入口的单调时钟开始，包含初始排队（含已验证 edge lease 的等待时长），共 110 秒。第一尝试的无内容计时最多使用剩余预算，第二尝试必须有完整的配置窗口才启动。已经有有效内容的长响应不受此预算截断。整个请求最多两次实际上游发送，底层 overload/rejected-field 重发也占用次数。

无内容超时使用 `CODEX_NO_CONTENT_TIMEOUT`；完成空内容、空断流和预算耗尽使用 `CODEX_NO_CONTENT`，并携带原因。它们跳过账号错误计数，不伪装成客户端取消或成功。

首次无内容超时可以在原选号 deadline 过期后对不同真实账号做一次即时选号。完成空内容的重试仍遵守原 deadline。原 deadline 不重置；即时选号没有空位或前排已有请求时立即结束，不等待、不回原账号、不跨 provider、不降模型。账号以现有 `codexAccountKey` 判断，身份未知不重放。旧读取退出并释放账号插槽后才选号，Key lease 留到整个请求结束。

请求审计显式记录 TTFT、reasoning 进展、无内容原因、是否禁用重放及换号结果，不新增 prompt/输出/凭据日志。已知失败 usage 进入现有 attempt 合并链路；成功尝试决定业务计费，每次已知 usage 保留账号归属，未知 usage 不补零。

账号的 `retryPolicy=strict` 继续优先执行既有严格决策表：无内容与无内容超时不跨号重放。观察器关闭重放后，额度/过载分类仍保留冷却信息，但不能重新打开重放。即时换号同时检查请求的共享总尝试上限与客户端首字节边界。

预输出过载仅识别明确 `code=server_is_overloaded` 的 `error.error` 或 `response.failed.response.error`（保留原顶层 error 兼容），输出必须缺省或为 `[]`，输出 token 缺省或为 0。error 中只承认已知标量及 `headers` 内 `retry-after`、`retry-after-ms` 的非负数字字符串；这些提示只用于证明载荷形状，不改变重试次数、等待时间、状态或严格策略。终态中的未知头、否决头、`NO_MORE_RETRY`、工具字段/值及未知嵌套均关闭重放。

外层 `response.headers` 还可包含匹配响应模型的 `openai-model` 或数值型 `x-processing-ms`，均接受单个字符串和非空字符串数组。该兼容规则不会传递到 `error.headers`。

仅容许一次 `error → response.failed` 相同过载镜像对。两帧错误语义及已提供的响应身份必须一致，已提供的序号必须递增。反向、第三条、任意重复终态、顶层/嵌套错误冲突、失败后 completed 或重新 created 均关闭重放。聚合器仍由第一帧抛出原错误，观察器不以后帧覆盖其语义。完整失败 response 按字段及嵌套类型校验。官方 schema 的 `conversation`、`prompt` 仅承认空值，`output_text` 仅承认空字符串。`output:null` 不被视作空输出。

最小诊断保持现有 `noContentReplaySafety` 契约：终态拒绝仍为 `unknown_terminal_field`。服务端只额外输出固定原因 `top_level_field`、`response_field`、`error`、`headers`、`identity_conflict`、`duplicate_conflict`、`output_usage`，每进程每 10 秒最多一条；不输出任意上游键值、请求头、ID 或原文。

失败响应可能回显输出格式和可用工具。结构化文本仅接受本次实际发送的 `json_object` 或相同的 `json_schema`。普通文本请求默认附带一个 `web_search` 声明。只有出站请求确实包含该默认声明、工具选择为自动、失败响应明确提供空输出数组且回显符合[官方声明及默认值](https://github.com/openai/openai-node/blob/befe4b346c34bdc4279259fc72861b79d01d5883/src/resources/responses/responses.ts#L14224-L14251)时，才允许这个非空声明列表。任何实际 `web_search_call`、额外工具或未识别的工具配置均禁止重放。空值 `access_programs`、`moderation`、`prompt_cache_diagnostics` 可以保留。

`replayDisabled=true` 的不安全终态失败仍可能经 `onContentGenerated` 计一次请求。单发、错误审计与账号未标记成功不能证明客户额度已经释放。判断计量结果应核对请求水位和额度回执。

证据边界：本轮生产脱敏计数的 35 个 error 子对象均包含 code/type/message/param 及两种字符串 retry hints，但未保留原始外层，不能据此声称生产双帧或完整外层已获实证。协议参考：[官方 Codex rust-v0.177.3 retry_after.rs](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/tests/suite/retry_after.rs)（error.headers 与两种嵌套）、[公开 issue 53594](https://github.com/openai/codex/issues/53594)（error 后跟 response.failed，同时说明 NO_MORE_RETRY 必须否决）；response 标量/空值参考 [openai-node Response schema](https://github.com/openai/openai-node/blob/master/src/resources/responses/responses.ts)。本地测试仅使用自造载荷及 HTTP loopback，不是生产账号恢复验收。
