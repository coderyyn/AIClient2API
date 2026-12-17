# GPT-6.3 Astra 与 Codex 0.177.3

内置 Codex 默认出站版本与目录协商版本为 0.177.3。固定身份新增 0.177.3 包；已有 0.169.0 / 0.175.0 设置不自动改写。6.3 最低客户端版本为 0.177.0，最终出站身份过旧的账号不参与选择；直连返回本地错误。显式模型 remap/override 继续生效，以最终模型检查客户端兼容性。

静态支持 `gpt-6.3-astra` 和 `gpt-6.3-astra-fast`；Fast 对应 `priority`，不生成或接受 Ultrafast。静态目录不证明特定账号拥有模型权限。已有成功账号目录可用于筛选；目录失败/过期保留未知，不为普通请求新增必查目录，也不自动切换到 API Key。

双协议进入 Codex 后默认 effort 为 low，支持 low/medium/high/xhigh/max。Codex UI Ultra 对应 xhigh，Persistent 对应原生 OAuth wire 的 disabled。官 Key 不接受 disabled；Responses Persistent 必须显式给出 `reasoning.experimental.persistent.deadline=24h`、clock 工具并省略 effort；Chat Persistent 返回 400。这里不保证单次连接持续 24 小时。

### 后台等价美元

后台用 `src/plugins/api-potluck/pricing.json` 的模型单价折算。先按最终处理请求的渠道和计费模型计算，再按账号、Key 和日期合计。单价单位为美元 / 百万 token，输入含缓存，缓存命中部分只计缓存读取价。

| 渠道和条件 | 未缓存输入 | 缓存读取 | 输出 |
| --- | ---: | ---: | ---: |
| Codex 订阅 `openai-codex-oauth`，任意长度 | 8 | 0.4 | 40 |
| 官方 API Key，单次输入 ≤ 272,000 | 8 | 0.4 | 40 |
| 官方 API Key，单次输入 > 272,000，整笔适用 | 16 | 0.8 | 60 |

Fast 按对应行再乘 2。Codex OAuth 按最终出站档位计费，`priority` 和 `fast` 计 2 倍，普通档计 1 倍。上游即使回报 `default` 也可能已加速，因此回报只保存在审计的 `attempts[].upstreamServiceTier`，`effectiveServiceTier` 表示计费档位。若上游实际降速，仍按出站档位结算。

官方 API 和自定义 OpenAI 兼容渠道在响应明确返回 `default`、`priority`、`fast` 时按响应档计算，未返回才沿用发送档。自定义渠道的 API 等价金额不能证明服务商的实际收费。汇总缺少足够的逐请求证据时，只将无法还原的部分按基础价估算，后台提示“含估算”。

该金额用于后台对比。套餐余量看官方用量，实际支出看账单。用户页、月限额和准入仍使用原有规则。缓存写入缺少可核验的保留时长和独立 token 字段，暂不额外计费，音频独立计价也未实现。

验证使用 synthetic 数据和本地 HTTP loopback，无真实账号/付费模型调用。Responses 图片、音频内容和现有工具保持透传；未验证真实订阅账号的模型权限、音频推理、Persistent 运行或生产表现。

依据：

- 官方固定源码：[rust-v0.177.3](https://github.com/openai/codex/tree/rust-v0.177.3)，`models-manager/models.json`、`protocol/src/openai_models/reasoning_effort.rs`、`core/src/client.rs`、`login/src/auth/default_client.rs`。
- [官方模型价格与能力](https://developers.openai.com/api/docs/models/gpt-6.3-astra)、[Persistent 指南](https://developers.openai.com/api/docs/guides/persistent-reasoning)。
- AIClient2API `330db51ac8fb0e7d27e441e77b44d0f81b88631e`、CPA `60c4f9a7395c20c140d244740a766158137efbae`；sub2api PR 9376 `e397d7608a592c90e1e7a7be28c2c3a30d5d87cc` 仅作未合并候选参考。
