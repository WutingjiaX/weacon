# `exec`

## 功能与契约

在子机 shell 中执行一条命令，用于演示 Weacon 的开放式本机执行能力。

- payload：`{ cmd: string }`，`cmd` 必填；缺失时返回 `exec: missing payload.cmd`。
- result：`{ stdout, stderr }`。
- 运行约束：超时 60 秒，`maxBuffer` 为 4 MiB。
- 执行形态：同步即时返回；当前没有稳定业务消费方，不接入执行记录和通知。本地 audit log 仍会记录输入与输出。
- 安全：该 action 可执行任意本机命令。`/action` 使用设备绑定凭据。直连仅限可信网络，请勿向公网开放。新增执行能力应优先评估能否复用更窄、更安全的现有 action，不应复用 `exec` 绕过明确契约。

## 上下游依赖

- 上游：开发调试或 `/action` 直接调用方；无正式平台 UI 依赖。
- 实现：`weacon-agent/src/actions/index.ts`，依赖 Node.js `child_process.exec` 和子机 shell。
- 下游：子机操作系统及命令环境；不发送 callback，不依赖平台 outcome 或通知文案。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-07-09 | 新增 shell 命令执行示例 action。 |

- 自托管版更新：直连请求从首次访问起校验设备绑定凭据。未绑定时返回 HTTP 401，执行记录与通知语义保持不变。
