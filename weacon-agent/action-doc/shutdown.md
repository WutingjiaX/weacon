# `shutdown`

## 功能与契约

关停本机整套 Weacon 托管栈（weacon-agent + weacon-cli）。平台删除 DevBox 时先调用它停止 5 秒上报，避免数据库行被下一次上报重建。无 payload；成功返回 `{ stopping: true }`，表示关停已发起。

agent 读取 `WEACON_CLI_CONTROL_URL` 并调用 weacon-cli 实际回环控制口的 `POST /shutdown`；控制口首选 51777，被占用时 URL 会指向 CLI 启动阶段绑定的空闲端口。weacon-cli 先回复，再给自身发送 `SIGTERM`，通过优雅关停链路停止 agent、控制口和 supervisor。standalone agent 返回 `shutdown: not supervised by weacon-cli (no control url)`。响应后连接可能被切断而表现为 502/fetch 失败，这是调用方必须容忍的预期竞态。

该 action 是删除 DevBox 流程中的同步控制动作，不单独写 action trace/通知，避免与删除流程的最终 UI 结论重复。安全上会终止本机 Weacon 进程栈，仅限可信 LAN，由设备绑定凭据保护。

## 上下游依赖

- 上游：platform DevBox 删除流程；必须在删除 agent 数据前调用。
- 实现：`weacon-agent/src/actions/index.ts` 分发到 `src/actions/agent-control.ts`，依赖 weacon-cli 注入的回环控制地址。与 Update/Restart 互斥，Platform 在 Restart 未确认时拒绝 Shutdown 与删除设备。
- 下游：weacon-cli `/shutdown`、daemon 优雅关停、singleton pidfile 清理；停止后 agent 不再上报。
- 横切：不发送 callback，不派生单独通知；调用方负责将断连解释为潜在成功并完成删除流程。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-10-15 | 与整栈 Restart 增加生命周期互斥，保持先响应后关停的契约。 |
| 2026-07-20 | 兼容 CLI 动态回环控制端口，继续通过注入的控制 URL 关停。 |
| 2026-07-13 | 新增删除 DevBox 前的 Weacon 托管栈关停能力。 |

- 自托管版更新：直连请求从首次访问起校验设备绑定凭据。未绑定时返回 HTTP 401，执行记录与通知语义保持不变。
