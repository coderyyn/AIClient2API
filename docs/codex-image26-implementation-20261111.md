# GPT Image 2.6 与 Codex 本地实施报告

基线为 customized-branch / 6756a6b。已有 AGENTS.md 工作区修改保留。

## 本地实现

- 新增 gpt-image-2.6、gpt-image-2.6-flare、gpt-image-2.6-sunburst，简写原样传给上游。
- Codex OAuth 与 OpenAI API Key 复用原生图片请求和结果处理。覆盖生成、编辑、Chat/Responses 图片模型调用，保留 complexity、多图和 mask。混合工具及无法转换的内容返回参数错误。
- 流式图片读取实际的 partial_image 与 completed 事件，Responses 转发部分图片事件，Chat 输出最终图片。中断流返回错误。
- 图片请求失败设置禁止重放标记。Codex 流式调用记录完成、失败或中断，API Key Responses 流式路径接入既有额度生命周期。
- Codex 前置元数据最多缓冲 256 个事件、1 MiB。仅收到元数据后断流按失败处理。
- Desktop 已知页面快照转成不可信用户上下文。普通工具结果按既有流程处理。
- 无显式会话标识时，缓存兜底指纹使用初始上下文和首条用户输入。后续工具结果与提醒不改变标识。
- 刷新令牌代次采用持久化独占记录。确定的发送前 DNS/拒绝连接失败可重试，未知结果阻止重复兑换。占用记录通过文件系统独占创建协调同一共享目录上的 worker，并在重启后保留。普通健康检查不会删除记录。
- 2.6 Flare/Sunburst 在唯一价格表中配置官方价格。来源为 https://developers.openai.com/api/docs/models/gpt-image-2.6-flare 和 https://developers.openai.com/api/docs/pricing ，核对日期 2026-11-11。简写没有虚构价格别名，上游不返回实际型号时沿用 missing-price 诊断。

## 离线验证

14 个 Jest 套件、231 个用例通过，另有修改后的元数据专属回归复查。检查覆盖原生图片请求、mock Codex 调用、真实 SSE 格式的合成流、刷新并发占用、重复调用、Desktop 白名单、缓存工具往返，以及旧图片、额度恢复、混合路由、multipart 编辑和计费回归。git diff --check 通过。

终止错误测试中的退役 gpt-5.5 fixture 改成当前支持的 gpt-6-sol，使其能进入待测流处理逻辑。

## 仅核对的工具字段

原生 Responses 输出保留 namespace 和 encrypted_function_args，包含显式 null 和空数组。Chat assistant tool_calls 经 CodexConverter.convertMessages 重建时会丢失两个字段。合成用例复现了差异。按照已确认范围，转换实现未为此修改，修复须单独确认。

## 尚未验证的范围

真实上游出图、账号续期、完整 HTTP 入口矩阵、取消传播及真实多 worker 拓扑仍未验收。mock 测试通过不能证明这些端到端行为。价格估算依赖上游提供图像输入和缓存的模态细分。

刷新占用默认存储于 configs/codex-refresh-journal。测试使用临时目录。回退时保留占用记录，成功刷新后凭据写入失败也不能删除旧代次的保护。

## 真实验收准备

使用真实凭据前需明确请求清单和费用上限。建议覆盖一次生成、一次编辑、一次部分图片流和一次取消或错误。通过正常路由入口核对请求模型、出站模型、返回模型与单次计量。对结果未知的生成不自动重放。账号续期及多 worker 验收使用获授权的隔离环境和可重新授权的测试凭据。
