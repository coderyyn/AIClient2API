# API Key 月度重置时间

`quotaResetDay` 为每月基准日，实际重置时间为该日期的次日 12:00，按 `quotaResetTimezone`（默认 `Asia/Shanghai`）计算。例如 11 号对应 12 号中午；短月先截到月末，再取次日中午。上月月底形成的本月 1 日中午也属于有效候选；恰好到点则进入下一周期。

排序、混合池距重置不足 72 小时的优先窗口、月度额度冷却和用量页面使用同一计算函数。

OpenAI Responses key 收到明确的额度耗尽错误后，按配置日期暂停至次日中午。到期后由一个真实业务请求尝试，跨 worker 通过 Redis 版本比较原子占用。一次尝试发送一次上游调用，其他业务请求选择其他可用账号。请求成功完成后清除额度等待状态，再次耗尽则重新按月度日期处理。

到期尝试仍无额度、超时或中断，从结果确认时间起再等 24 小时。尝试期间进程退出时，以尝试开始时间加 24 小时作为再次开放时间。明确的 401/403 暂停并等待人工处理。无效重置日期或时区保持暂停。

`openaiQuotaRecovery` 持久化阶段、版本、更新时间及下次开放时间，阶段为 `waiting`、`attempting`、`blocked` 或 `normal`。Redis 在成功后保留正常状态版本，防止旧配置重新引入已结束的冷却。管理操作修改额度状态时须同步更新共享状态，不能仅改变健康字段。时间为本地配置规则，上游余额恢复通过业务请求确认。

## 已有冷却的只读迁移清单

在能够只读访问生产配置的受保护环境中运行：

```sh
node scripts/ops/plan-quota-reset-migration.mjs /root/ai_client_configs/provider_pools.json
```

工具不写配置、不发模型请求，也不输出密钥或原始错误文本。只有明确的旧月度冷却原因、有效故障时间、与旧算法完全一致的恢复点、新恢复点尚未过去且账号处于启用未归档不健康状态时，才输出 `action: update`。其余输出 `review`，不推断恢复。

工具也识别错误原因为 `Upstream quota exhausted; recovery requires explicit reset or verification`、恢复时间为空的 OpenAI Responses 账号。清单输出 `proposedRecoveryTime` 和 `proposedQuotaRecovery`，根据故障时间计算恢复点。已到期的记录进入等待单次业务尝试状态。已有恢复状态的记录跳过，应用时同时设置两个字段，并保留 `isHealthy=false`，由到期恢复机制开放业务尝试资格。

执行迁移需独立生产授权。先保存限权备份，再逐条复查当前状态与清单一致，通过现有管理 API 修改 `scheduledRecoveryTime`，保留健康、启用、错误计数及其他配置。使用更新 API 时须保留管理模型列表字段，避免部分更新清空目录。更新后核对配置落盘、所有 worker 的配置版本收敛及服务健康；不直接编辑运行中的共享配置。部署前应重新生成清单，不能复用旧清单覆盖后来发生的故障。
