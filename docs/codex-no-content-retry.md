# Codex 号池的非流式超时与换号

适用于实际 Codex OAuth 的 pool 非流式、无状态文本请求。Luna 还支持用户消息中完整内嵌的 PNG、JPEG、WebP 或 GIF 数据，原始输入与转换后输入都要通过检查。远程图片、文件引用、音频、tools（含空数组）、工具历史、previous_response_id、conversation 和入站 turn-state 不进入这条重试路径。图片生成和编辑走独立的认证失败恢复。

### 时间与重放边界

根据实际出站模型选择计时方式，fast、ultrafast 沿用所属模型。服务配置或环境变量中的正数 `CODEX_NO_CONTENT_TIMEOUT_MS` 可以覆盖启用计时的首个窗口。

| 模型 | 默认窗口 | 何时结束计时 |
|---|---|---|
| gpt-6-luna | 40 秒 | 第一账号未完成，且仅有可丢弃的本地缓冲文本或没有正文时，允许切换一次。第二账号使用入口预算余额。 |
| gpt-5.6-luna | 55 秒 | 观察到正文便继续等待。只有推理进度时可在超时后使用剩余预算换号。 |
| Sol、Astra | 无主动首字超时 | 慢推理走原传输超时。已收到非成功 HTTP 状态后，错误体仍有读取期限。 |
| 其他模型 | 45 秒 | 保留原无正文保护。 |

拒绝内容、实际工具调用、图像生成、协议否决及不明事件均禁止重放。6 Luna 只丢弃未交付的、已校验形状的文本。若正在接收半行，先等完整边界，仍未合帧则到总截止时终止且不重放。若本地已知无合格替代账号，保留已有的正常生成直至截止。预检不预占并发槽，最终是否有空位仍取决于实际选号。

预算从 HTTP 入口的单调时钟开始，包含初始排队和已验证 edge lease 的等待时长，共 110 秒。Luna 首次超时后按余额换号，其他重试保留原有时间检查。整个受保护请求最多两次实际上游发送，底层 overload/rejected-field 重发也占用次数。更小的尝试上限、客户端取消和 strict 策略继续生效。

无内容超时使用 `CODEX_NO_CONTENT_TIMEOUT`，缓冲正文未完成使用 `CODEX_COMPLETION_TIMEOUT` 和 `completion_timeout`。完成空内容、空断流和预算耗尽使用 `CODEX_NO_CONTENT`，并携带原因。它们跳过账号错误计数，不伪装成客户端取消或成功。

首次无内容超时可以在原选号 deadline 过期后对不同真实账号做一次即时选号。完成空内容的重试仍遵守原 deadline。原 deadline 不重置；即时选号没有空位或前排已有请求时立即结束，不等待、不回原账号、不跨 provider、不降模型。账号以现有 `codexAccountKey` 判断，身份未知不重放。旧读取退出并释放账号插槽后才选号，Key lease 留到整个请求结束。

审计记录 TTFT、推理进展、超时原因及换号结果。`protectionSkipped` 表示未启用保护的原因，`protocolGuard` 区分响应信封、用量、状态、工具、推理及格式等固定类别。历史记录缺少这两个字段时不能反推原始输入或协议内容。已知失败 usage 进入现有 attempt 合并链路，成功尝试决定业务计费，未知 usage 不补零。

### 图片认证失败

仅允许号池内完整且明确的上游 HTTP 401 凭证拒绝触发一次跨账号恢复。已有成功子项不再发送，编辑保留原索引，生成从失败项继续。沿用图片截止时间和重试次数，补发前复核取消、响应状态和剩余时间。不将 520 补发、凭证切换和整批递归叠加。一个批次只触发一次成功交付和客户结算，跨账号成功用量按实际子项区分。

### 协议识别

账号的 `retryPolicy=strict` 继续优先执行既有严格决策表：无内容与无内容超时不跨号重放。观察器关闭重放后，额度/过载分类仍保留冷却信息，但不能重新打开重放。即时换号同时检查请求的共享总尝试上限与客户端首字节边界。

预输出过载仅识别明确 `code=server_is_overloaded` 的 `error.error` 或 `response.failed.response.error`（保留原顶层 error 兼容），输出必须缺省或为 `[]`，输出 token 缺省或为 0。error 中只承认已知标量及 `headers` 内 `retry-after`、`retry-after-ms` 的非负数字字符串；这些提示只用于证明载荷形状，不改变重试次数、等待时间、状态或严格策略。终态中的未知头、否决头、`NO_MORE_RETRY`、工具字段/值及未知嵌套均关闭重放。

外层 `response.headers` 还可包含匹配响应模型的 `openai-model` 或数值型 `x-processing-ms`，均接受单个字符串和非空字符串数组。该兼容规则不会传递到 `error.headers`。

观察器与非流式聚合器按 CR、LF 或 CRLF 分行，CRLF 可跨传输块。预输出过载只有正常读到上游 EOF 才具备重放资格。观察器已收到失败终态（含 quota）后，若本地计时器截断或连接 reset，仍将已收到的数据交原解析器保留首个错误，不用超时/传输错误覆盖原语义；独立的传输中断标志在 unary 错误分类后再次关闭同账号重试、换号及通用重发。正常 EOF 的 quota 恢复、strict 完整过载策略及独立 HTTP 401/429/503 处理保持原规则。客户协议仍使用既有状态/脱敏码映射，过载提示为“服务当前繁忙，请稍后重试”，原始错误语义保留在失败审计中。

传输中断标志独立于 `replayDisabled`，不把已知失败标成未知输出，不改变既有 usage、冷却和计量分支。已知失败 usage 仍可进入失败 attempt 的计量链路；未知 usage 不补零。客户端取消保持 499 和单发，已收到的首错与已知 usage 仅用于原有冷却及失败审计，不恢复重试。

中断时存在未分行残留字节或未解码完整的 UTF-8 字符，无法证明没有后续文本或工具，关闭本次重发资格。固定 `incomplete_line` 类别可进入审计，不持久化残留原文，不伪造成功或 usage。无响应字节或仅有完整已识别的非内容帧时，按模型窗口执行。Luna 允许校验通过的同一响应标识回显，以及仅有推理 token 且总量相符的空输出进度帧。失败终态的判定独立进行。

本规则限于已启用观察器的 Codex pool 普通文本非流式请求，不扩大流式客户端或入站启用范围，不放宽过载载荷与镜像校验。分行兼容沿用每行 JSON 的既有解析方式，并不增加任意多行 SSE data 拼接协议支持。本机合成连接、失败 usage 与内存协调器测试不能代替生产账号恢复、审计落盘或真实 quota 回执验证。

仅容许一次 `error → response.failed` 相同过载镜像对。两帧错误语义及已提供的响应身份必须一致，已提供的序号必须递增。反向、第三条、任意重复终态、顶层/嵌套错误冲突、失败后 completed 或重新 created 均关闭重放。聚合器仍由第一帧抛出原错误，观察器不以后帧覆盖其语义。完整失败 response 按字段及嵌套类型校验。官方 schema 的 `conversation`、`prompt` 仅承认空值，`output_text` 仅承认空字符串。`output:null` 不被视作空输出。

最小诊断保持现有 `noContentReplaySafety` 契约，终态拒绝仍为 `unknown_terminal_field`。服务端只额外输出固定原因，包括 `response_field`、`identity_conflict` 和细分的 `active_*` 类别，每进程每 10 秒最多一条，不输出任意上游键值、请求头、ID 或原文。

失败响应可能回显输出格式和可用工具。结构化文本仅接受本次实际发送的 `json_object` 或相同的 `json_schema`。普通文本请求默认不附带搜索工具。只有出站请求确实包含单个联网 `web_search` 声明、工具选择为自动、失败响应明确提供空输出数组且回显符合[官方声明及默认值](https://github.com/openai/openai-node/blob/befe4b346c34bdc4279259fc72861b79d01d5883/src/resources/responses/responses.ts#L14224-L14251)时，才允许这个非空声明列表。任何实际 `web_search_call`、额外工具或未识别的工具配置均禁止重放。空值 `access_programs`、`moderation`、`prompt_cache_diagnostics` 可以保留。

`replayDisabled` 只表示协议重放边界，不能作为交付证据。只有实际观察到正文或输出项时才保留原 generated 处理；纯控制拒绝的失败经完成钩子释放，不能先结算成功。模拟回执不代表生产配额已释放。

证据边界：本轮生产脱敏计数的 35 个 error 子对象均包含 code/type/message/param 及两种字符串 retry hints，但未保留原始外层，不能据此声称生产双帧或完整外层已获实证。协议参考：[官方 Codex rust-v0.177.3 retry_after.rs](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/tests/suite/retry_after.rs)（error.headers 与两种嵌套）、[公开 issue 53594](https://github.com/openai/codex/issues/53594)（error 后跟 response.failed，同时说明 NO_MORE_RETRY 必须否决）；response 标量/空值参考 [openai-node Response schema](https://github.com/openai/openai-node/blob/master/src/resources/responses/responses.ts)。本地测试仅使用自造载荷及 HTTP loopback，不是生产账号恢复验收。

非流式 `response.incomplete` 在正常 EOF 且 `status=incomplete`、包含真实 `output_text` 时可交付两种客户协议。Responses 保留 incomplete 状态、原因、output 和 usage；Chat 将 max_output_tokens 映射为 length、content_filter 映射为 content_filter，其他原因不冒称 stop。空 incomplete 继续由原解析器报错。断连后的 incomplete 不能转为成功：只有原解析器确认的上游错误可替代传输异常，否则保留原传输失败、单发及已知失败 usage；不改变流式协议、工具或原安全边界。容量与过载重叠时提示也不声称已执行重试。

## Luna 已知配置回显的窄协议子集

新增兼容仅供既有普通文本 unary/pool 策略使用。可信 attempt 的 `plannedModel` 和实际出站 model 都必须为普通 `gpt-6-luna`，出站无 service_tier、store=false、无持久会话，且 `tool_choice:"auto"`。无工具请求的扩展回显必须带空工具数组。若请求只声明了 `{type:"web_search",external_web_access:true}`，扩展回显须匹配该声明。客户端自己声明工具的请求仍被既有入口资格检查拒绝。

扩展响应需要 `response.created → response.in_progress → 零或多个受限 metadata → error → response.failed`，所有事件都有严格递增的安全整数序号。两份 active 都有相同非空 id、相同实际模型、object=response、status=in_progress、usage=null、error=null、output=[]、store=false、background=false 和单个已知默认工具。第二 active 和 failed 的完整配置投影必须与第一份已独立校验的锚点相同；不逐字段拼合锚点。首错仅顶层 error，末错仅 response.error，code/type/message/param/headers 及两种数字字符串 retry hints 必须完整且深度严格相等。错误相等只是必要条件。

只增加以下闭集：

- `content_filters:null`；`frequency_penalty`、`presence_penalty` 仅数值 0，出站相应参数必须缺省或为 0。
- reasoning 的有效 `context:"current_turn"`、`mode:"standard"`；有出站相应配置时还必须匹配。`all_turns`、pro、experimental/persistent 及其他未知键拒绝。
- `tool_usage` 仅 SDK 的 image_gen/web_search 两个族。所有必需计数与已出现的可选 cache/output 明细逐项为数值 0；缺失必需计数、正数、字符串零、未知键或异常结构拒绝。
- 搜索 filters 仅 null、空对象或 `{allowed_domains:null}`，归一化后仍由原工具声明校验检查；空数组和指定域不纳入这次兼容。其余默认值沿用原有 US/medium/live 约束。

字段依据：[固定 openai-node ToolUsage](https://github.com/openai/openai-node/blob/befe4b346c34bdc4279259fc72861b79d01d5883/src/resources/responses/responses.ts#L2020-L2122)、[固定 Reasoning](https://github.com/openai/openai-node/blob/befe4b346c34bdc4279259fc72861b79d01d5883/src/resources/shared.ts#L429-L475)、[固定搜索声明与默认值](https://github.com/openai/openai-node/blob/befe4b346c34bdc4279259fc72861b79d01d5883/src/resources/responses/responses.ts#L14224-L14295)。三个 Azure 配置字段及 current_turn/standard 的公开出现参见 [Bifrost #6419](https://github.com/maximhq/bifrost/issues/6419)。该 Azure 示例为 created→failed→error，tools=[] 且 failed.error=null，只支持这些配置值的公开存在性；不能当作 Codex 顺序、重放保证或 Luna 真实字段证据。

[Codex rust-v0.177.3 的 search_content_types 测试](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/tools/spec_plan_tests.rs#L3774-L3791)显式设置 TextAndImage 模型类型后才得到 text/image。它不证明本适配器省略该字段时的通用默认值，本次仍拒绝该扩展。同样拒绝 prompt_cache_options、billing、context_management 或任意未知内部字段，即使所有快照完全相同。

工具计数 0 不是“从未执行”的证明：SDK 明确说明 web_search 只统计计费搜索，且图像用量可能跳过不完整记录。新增许可同时依赖完整、无正文、无推理或工具事件、无状态副作用的过载拒绝序列；不能用零计数单独授权重放。metadata 扩展路径只接受空/null、闭集速率快照，以及明确通过的纯 prompt omnimod 分类：所有输出 is_blocked 显式 false、分类标志逐项 false，只有已知保护层且数组、键数、标识长度有界。任意未知层/额外字段、动作、缺通过状态或真标志均拒绝；不会将任意 Value 视为安全。HTTP、active、metadata 与任何事件层的 NO_MORE_RETRY、大小写不敏感的 x-should-retry=false（含数组）均否决；已知模型头必须与出站模型一致。

扩展路径只在正常消费结束且原生 HTTP complete=true 后授予许可；首错或超时前缀不提前授予扩展许可。首次授予新增许可时把实际模型和 providerType 绑定到请求策略，二发前重新检查实际出站与 plannedModel，模型改写或换渠道在调用 send 前拒绝。本次组合保留 CR/LF 分行、异常 EOF 和首错保护。非 2xx HTTP headers 与完整读取后的结构化 body 否决均关闭同号和通用换号；读取中断同样关闭，不借 replayDisabled 改变客户计量。合法 active 配置本身不使正文成功、空终态、无内容超时或 quota 路径变为不安全；未完整 EOF 的有字节 reset 不获得新重放许可。没有新增诊断输出。

离线构造入口为 `tests/codex-overload-echo-fixture.js` 的 syntheticEchoPair(0/1/2)。三个完整合成输入经固定 9ff92096 observer 的公开函数对照，可与受控枚举的三个观测对象完全相同；正工具计数、字符串零、未知状态及 persistent 也可产生完全相同观测。因此这种相等只证明观测特征，绝不证明构造中的三个额外键等于历史真实键、真实计数为零、生产全部字段已覆盖或上游绝无隐藏执行。全部新增验证只使用内存合成与本机 loopback，未验证生产。

纯 prompt 分类候选形状来自主控提供的 [CLIProxyAPI #6856](https://github.com/router-for-me/CLIProxyAPI/issues/6856) 和 [Codex #50605](https://github.com/openai/codex/issues/50605) 摘要，速率结构按固定 Codex rust-v0.177.3 rate_limits.rs 的已知形状限定。公开示例中的 NO_MORE_RETRY、任一阻止层必须否决；本轮仅以合成 fixture 验证，不声称它们等于本机生产内部字段。非空分类内容只在内存验证，未持久化任何实际分类键、内容或值。遍历设深度及节点/字符串上限，已有有效正文后不继续做回显投影和否决树遍历。

扩展 active 的 service_tier 必须明确为 default；priority、auto、flex 或缺失均不推断为相同普通档。旧简短失败终态的已知正输入/缓存 usage 保持原校验和失败计量语义；新增完整双帧许可仍要求每份 active/final 的 usage=null，正输入不能借配置扩展获准。


重试否决、协议不安全和实际输出证据分别处理。HTTP/元事件的否决只关闭重试，不停止无内容计时，也不表示交付。未知 active 或风险元数据后仅有空 completed 时仍失败；没有实际正文或输出项的失败不调用成功用量或 generated 钩子。已观察正文、拒绝或工具输出保留原处理；已有失败 usage 进入失败 chunk，未知 usage 不补零。纯控制失败由完成钩子释放模拟配额，不结算成功。明确 is_blocked=true 或任一 category_flags 真标志在旧短镜像和扩展路径均否决。

非 2xx 的有界错误体按 Content-Type 处理；SSE 支持 CR/LF/CRLF 和多行 data，只在内存检查全部帧的 false/NO_MORE_RETRY，保留首错和已知 usage。合并 false 头、严格策略和分类后的处理不能重新打开重试。SSE 错误体未完整读取或帧不可解释时关闭重放；已知无否决的完整状态沿用原分类和冷却。非流式终态、解析失败和缺完成日志仅用固定分类，不打印整帧、上游任意 message、raw 截取或错误堆栈；原有必要审计字段仍保留。两协议隐私 canary 用例不代表历史日志已清理。
