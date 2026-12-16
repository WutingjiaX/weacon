# `port-kill`

## 功能与契约

终止占用指定 TCP 监听端口的进程。payload 为 `{ pid: number, port: number }`，两者都必须是合法正整数且 port 在有效范围内；成功返回 `{ pid, port, signal:'SIGTERM' }`。

执行前会重新扫描实时监听 socket，仅当相同 PID 仍监听相同端口时才发送 SIGTERM，避免 UI 快照过期或 PID 复用导致误杀。weacon-agent 自身和 weacon-cli supervisor 始终拒绝终止。UI 必须二次确认；该 action 有破坏性且直连使用设备绑定凭据，仅限可信 LAN。

执行记录/通知采用“同步、平台记 outcome”：platform 写 `started` 与 `done`/`failed`，并派生“端口 `<port>` 终止成功/失败”通知。

## 上下游依赖

- 上游：platform DevBox 端口表的 Kill 操作，输入来自最近一次 `port-list` 快照。
- 实现：`weacon-agent/src/actions/ports.ts` 的 `killListeningProcess`，由 `src/actions/index.ts` 分发。
- 下游：实时 `lsof`/`ps` 复核、操作系统 SIGTERM；执行后 UI 应重新调用 `port-list`。
- 横切：platform action route 的 `recordActionOutcome`、action trace、notifications 与 `composeNotificationTitle`。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-07-16 | 新增 PID+端口实时复核、Weacon 进程保护和同步 outcome 通知。 |

- 自托管版更新：直连请求从首次访问起校验设备绑定凭据。未绑定时返回 HTTP 401，执行记录与通知语义保持不变。
