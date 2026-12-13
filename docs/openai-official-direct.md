# 官方 OpenAI 显式直连模型策略

仅已通过认证、拥有 Potluck `pool` 权限的请求可使用此策略。资格绑定认证插件返回的原始 `configSyncEpoch` / `configSyncRevision`，版本快照缺失、已过期或请求期间版本改变时直接拒绝，不转入旧目录路径。唯一附加情况是真实 execution 冷启动仍为 `null+0`：仅原 `validateKey` 结果对象可持有模块私有 WeakMap 授权证明，核对原 Key 对象、Key ID hash、启用/全池/未手锁和策略快照；复制或伪造的对象不能放行。用量计数变化不属于策略变化，首次配置同步后不再使用冷启动证明。入口须通过 `model-provider` header、provider 路径或合法 `provider:model` 前缀显式选择精确的 `openaiResponses-custom` / `openai-custom`；多个来源须一致。默认提供商、AUTO 混合入口、fixed/restricted、其他协议及图片请求不获得新权限。

合并配置和实际 adapter 的地址须为 HTTPS `api.openai.com/v1`，允许尾斜线、标准端口 443 和域名大小写规范化；拒绝其他端口、userinfo、query、fragment、伪域及异常路径。Responses 保留其真实默认地址；Chat 不推定默认地址。节点中冲突的 `MODEL_PROVIDER` 不获得名单外放行；实际 serviceConfig 必须使用选中池类型，构造后再次核对真实 OpenAI adapter。会改写最终请求地址的 TLS sidecar 不获得名单外放行。

第一次主池选择时，符合条件的官方凭据不再受过时 `supportedModels` 限制。第三方兼容凭据仍按原静态名单参与选择；保留原调度、健康、禁用、负名单（含 Fast 基名）、配额、Key 并发、排队和 lease。主池选不到时，mixedProviderPools、providerFallbackChain 和 modelFallback 仍走原策略，不接收放行能力。自定义模型映射不能创建或转移放行资格。

只有实际依赖名单外放行的选择绑定首次原始模型、调用方、凭据 UUID 和有效配置指纹。在第一次主池筛选、进入账号等待前记录有效凭据指纹；每个名单外候选必须持有本次初选 Map 的自身指纹，后来恢复的非 Map 节点只能按原正名单参与。出队后或发送前凭据、地址、健康、负名单及业务 Key 配置版本改变即终止。前缀按有效目标池获取账号与业务 Key 容量；本地账号 slot 同 Redis lease 一样按请求登记所有权，选择/适配器构造失败、重复释放、close/finally 均只回收本请求实际获取的资源。名单外首次发送失败后禁止 adapter 内部递归重放、换号及跨池重试。普通已在名单内的请求保留原重试策略，后续重试不能新建名单外资格。明确 `404 model_not_found` 只结束当前模型请求，不计入整号错误；真实鉴权、配额和限流处理仍保留。Fast 使用已有的 `gpt-6.3-astra-fast` → 基础模型 + `priority` 转换，响应实际档位继续决定计价；不修改计费表。

## GET /v1/models

同样要求显式入口、真实认证和 pool 权限。只选择一份健康官方凭据查询真实目录，每个 GET 最多一次上游请求；不在 POST 前查询目录，也不写回配置。返回 header `X-Model-Catalog-Scope: selected-official-credential`，表示单号目录，不代表全部账号的目录并集或已实测可调用。

缓存 TTL 为 5 秒、最多 128 项，按调用方 hash、有效凭据/UUID/配置指纹及版本隔离，并合并同项并发。响应逐次复制；单次查询有 5 秒超时、2 MiB 大小限制、无重定向，错误只返回通用信息。没有后台任务。目录查询禁用环境代理，遵循选中节点的配置代理（包含绑定代理及 `PROXY_POOLS_FILE_PATH`）；绑定解析失败、配置代理不可满足或要求无法支持的 TLS sidecar 时拒绝出站，不回退直连。

仅当基础模型存在且未被否决时补充已支持的 6.3 Fast 别名。同池兼容凭据原有的静态目录能力保留，相关条目标记 `catalog_source: configured_compatible_credential`，不冒充官方实时目录。本地自定义目录条目保留原元数据，新增本地条目标记 `catalog_source: configured_custom_model`；目录可见性不授予自定义映射绕过权限。模型 ID 可含冒号，仅剥离已确认合法的首段 provider 前缀。只有兼容凭据、非显式入口、fixed/restricted 等情况保持旧目录行为。

## 本地验证边界

`tests/openai-official-direct-http.test.js` 使用真实本机 HTTP 入口、真实转换器和两类 OpenAI adapter；仅在 Axios transport 把官方目标重定向到本机 HTTP fixture。认证、无关 provider 和 TLS sidecar 为 fixture，不使用真实账号或外网。

覆盖 Chat/Responses × 两池 × unary/stream、Fast/上游降档计价、白/负名单、第三方与入口冲突、fixed/restricted、自定义映射/图片、重试/热变更、目录隔离/并发合并/超时/无重定向/失败恢复，以及协调器候选筛选和 lease 释放。真实代理解析测试仅截获出站配置，不连接代理；候选筛选只投影相关有效字段，永久测试确认不会复制整个 providerPools/无关配置。协调器使用内存 fixture；没有连接真实 Redis、执行付费模型调用或生产验证。

## 本次名单外请求的失败计量

只有实际使用本次名单外放行并绑定的请求适用：明确 `model_not_found`、本地策略拒绝或其他失败，且未观察到任何可信原生内容、工具/副作用或用量进展时，不触发 `onContentGenerated`。失败 attempt 和完成审计保留，不重放；完成事件释放配额，次数保持为零。

无输出失败的服务内部谓词会在完成响应附加私有 Symbol 标记；RuntimeHookBridge 只对该标记保留固定的 `official_direct_no_output_failure` 枚举，供 Potluck projection 识别流式 HTTP 200 中的真实失败。JSON 字段不能伪造该标记，不包含上游原文，不覆盖顶层具体审计错误。已观察到文本、工具或用量进展，以及名单内的历史路径，保持原有计量行为。本项不修改计费模型或价格表。
