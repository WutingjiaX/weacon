# `ping`

## 功能与契约

用于 Weacon 平台到子机的轻量存活探测和往返链路验证。无 payload；成功返回 `{ pong: true, ts: <epoch ms> }`。UI 的 Ping 按钮调用此 action。

Platform 的 Restart monitor 也在新实例上报后用 Ping 确认 action 通道恢复，使用
`persist:false`，不单独创建平台执行记录或通知；结果归入 restart-agent 生命周期。

Platform 会先检查 report 租约；过期 agent 直接返回 503。weacon-cli 的进程自愈
每 5 秒从 loopback 请求 agent `/health`，连续六次失败会重启 agent，从而覆盖
“进程仍在、TCP 可连接但 Node HTTP loop 不响应”的半死状态。

`/health` 的可选 `agentPid` 与 `heartbeat` 调度状态还用于识别“HTTP 正常、report
调度停滞”：Agent 先以独立 watchdog 原地恢复，CLI 只对 PID 匹配且调度逾期
120 秒的当前子进程兜底重启，两次此类重启至少间隔 5 分钟。网络上报失败但仍在重试
不算调度停滞；旧 Agent 缺少新字段时沿用 HTTP 检查。此健康接口扩展不改变 Ping result。

Platform 会话运行状态改用 migration 062 的 `runtime_report_at` 判断快照新鲜度；
callback 和反向通道存活只能续设备活跃，不刷新旧的运行列表。

这是纯即时反馈，不接入执行记录和通知：前端只展示 toast，避免为高频、无业务结论的探测制造噪声。本地 action audit log 仍由 `/action` 框架统一记录。

Platform 不写 dispatch 生命周期表，包括失败结果；本地诊断日志异步入队，不等待日志磁盘写入后才返回。

## 上下游依赖

- 上游：platform DevBox 页的 Ping 操作；也可由 `/action` 的直接调用方用于健康检查。
- 实现：`weacon-agent/src/actions/index.ts` 的 `runAction` 分发器，无外部命令或持久化依赖。
- 下游：只返回即时结果，不发送 callback，不依赖 `recordActionOutcome` 或 `composeNotificationTitle`。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-10-28 | 补充心跳原地恢复及 CLI 调度停滞兜底；修正 HTTP 连续失败阈值为六次。Ping 协议、执行记录和通知语义不变。 |
| 2026-10-28 | 移除 Platform dispatch 落库；本地诊断日志改为有界异步写入。 |
| 2026-10-15 | 新增 Restart monitor 内部调用，作为新实例建联的最终校验。 |
| 2026-07-09 | 新增内置存活探测 action。 |
| 2026-07-13 | 明确纯即时反馈不接入执行记录和通知。 |
