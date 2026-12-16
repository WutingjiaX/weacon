# `task-script-*`

## 功能与契约

任务级受管脚本 actions。每个任务 repo 独立读取任务快照
`scripts/snapshots/<repo>/.weacon/script.json`，脚本入口必须位于同一快照的
`.weacon/scripts/`；仓库 worktree 内的 `.weacon` 永远不参与解析。Platform 只传
`taskId + repoName + scriptId`，不能传任意命令。脚本以 detached process group
运行，生命周期独立于 Chat。

## Actions

- `task-script-list`：payload `{ taskId }`，按 repo 返回 `{ repos, errors }`。每个 script 包含声明、运行状态、runId、PID、配置变更标记和该进程组监听端口；单 repo 配置错误通过 `errors` 隔离返回。
- `task-script-start`：payload `{ taskId, repoName, scriptId }`，返回持久化 runtime。同一三元组已有经过身份确认的 active run 时幂等返回，不重复启动。
- `task-script-stop`：payload `{ taskId, repoName, scriptId, runId? }`，返回停止后的 runtime。先向独立进程组发 `SIGTERM`，超时后 `SIGKILL`；`runId` 防止停止页面刷新后出现的新实例。
- `task-script-restart`：payload 同 stop，停止旧实例后重新读取最新配置、创建新 run 并返回 runtime。
- `task-script-logs`：payload `{ taskId, repoName, scriptId, stream?, cursor?, limit? }`，返回 `{ runId, stream, content, cursor, nextCursor, eof }`；单次最多读取 256 KiB。

## 配置

```json
{
  "version": 1,
  "scripts": [{
    "id": "dev",
    "name": "Dev Server",
    "entry": "dev.sh",
    "cwd": ".",
    "args": [],
    "env": {},
    "restart": "never",
    "stopTimeoutSeconds": 10
  }]
}
```

`entry` 是 Platform 生成的快照内部字段，相对于
`<task>/scripts/snapshots/<repo>/.weacon/scripts/`；`cwd` 相对于 worktree repo 根。
两者都做 realpath 边界校验。进程 detached；当前实例指针仍保存在
`~/.weacon/tasks/<taskId>/scripts/<repo>/<script>/state.json`，agent 重启后通过持久化
runId 和进程环境重新认领。

每次 start/restart 都创建不可覆盖的独立执行目录：

```text
~/.weacon/tasks/<taskId>/executions/scripts/<repo>/<script>/<runId>/
├── metadata.json
├── stdout.log
└── stderr.log
```

`metadata.json` 记录实际 entry/args、cwd、PID、PGID、runId、时间、状态和退出结果；状态变化会同时更新当前实例指针与该 run 的历史记录。

首版 `restart` 只接受 `never`；UI 的“重启”是显式停止旧 run 后按最新配置启动，不提供无人值守自动拉起。

## 安全与进程生命周期

- task/repo/script id 均经格式和 worktree 边界校验；entry、cwd 再做 realpath 校验，拒绝路径和 symlink 越界。
- 只执行配置声明的文件，不接受 Platform 传入的 command、entry、cwd 或 env。
- stdout/stderr 直接落盘，agent 重启不会关闭输出 pipe；停止操作覆盖整个 process group。
- agent 重启后通过 PID 存活状态和 `WEACON_SCRIPT_RUN_ID` 环境重新确认。无法确认时标记 unknown，绝不按一个可能复用的 PID 发信号。
- `/action` 使用设备绑定凭据，有副作用的 start/stop/restart 仅限可信 LAN，并由 Platform task owner 校验保护入口。

## 执行记录与通知

- `task-script-start`、`task-script-stop`、`task-script-restart` 是同步有结论 action。Platform 调用 `recordActionOutcome` 写入 `started → done/failed`，并派生包含 `repoName/scriptId` 的成功或失败通知。
- `task-script-list` 和 `task-script-logs` 是高频只读轮询，刻意加入 ephemeral action 集合，不写 action trace、不发送通知，避免状态和日志轮询制造噪声。

## 上下游依赖

- 上游：Task 右侧 `TaskScripts` 组件和 owner-scoped `/api/tasks/:taskId/scripts` routes。
- 实现：`weacon-agent/src/scripts/manager.ts`，由 `src/actions/index.ts` 分发。
- 下游：宿主机 process group、`~/.weacon/tasks/<taskId>/scripts/` 当前态、`executions/scripts/` 历史记录，以及现有 `listListeningPorts`。
- 横切：Platform `dispatchTaskScript`、`recordActionOutcome`、action trace、notifications 与 `composeNotificationTitle`。

## Platform 共享 Task 只读入口

Platform 共享 Task 观察者可调用 list/logs，并查看 task-automation-list；start/stop/restart 和 automation scan/retry/cancel 继续要求 owner 权限。

用户 Bot 群初始化重试由 Platform 以 Bot owner 身份调用只读 `task-automation-list`，
按原 Task 快照中的步骤顺序筛选未成功项，再派发 `task-automation-retry`。
不读取当前仓库配置，也不允许卡片传入命令或覆盖脚本内容。

仅调整 Platform 授权与消费方式，Agent payload/result、执行记录与通知语义保持不变，无需升级 Agent。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-15 | 托管 Task 中的桌面对话不阻断其 Script 操作，本地分支仍拒绝。详见[桌面对话的 Task 边界](../../ACTION.md#desktop-mounted-task)。 |
| 2026-10-22 | Platform 群初始化卡片复用只读 automation list 选择原任务未完成步骤；Agent 协议及权限不变。 |
| 2026-10-14 | 共享 Task 观察者开放受限只读查询，写入及执行权限保持隔离。 |
| 2026-07-23 | 每个 start/restart 使用独立 run 目录，持久化命令、PID/PGID、状态及 stdout/stderr。 |
| 2026-07-22 | 新增多 repo Task Script 发现、进程托管、日志、端口、手动启停/重启及同步 outcome 通知。 |


## 本地终端 Task 边界（2026-11-13）

本地终端 Task 的 Script 查询和运行操作在服务入口拒绝，不执行 dispatch、recordActionOutcome 或通知，避免把非托管目录当作平台工作区。原有普通 Task 的操作及记录语义保持不变。

登记协议与只读约束见[本地终端对话接入](../../docs/guidance/local-terminal-chats.md)。本次新增类型隔离，不改变既有托管 Task 的 payload/result/callback。

- 自托管版更新：直连请求从首次访问起校验设备绑定凭据。未绑定时返回 HTTP 401，执行记录与通知语义保持不变。
