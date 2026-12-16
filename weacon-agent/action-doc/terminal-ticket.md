# `terminal-ticket`

## 功能与契约

为 Task 下指定的持久 Shell，或 DevBox home 下的 owner Shell，签发 30 秒有效、单次消费的
attach 票据，也可执行受限的终端控制操作。该 action 只能由 Platform 已完成 session、
Task/DevBox owner 和 agent owner 校验的专用 terminal route 调用，始终要求绑定 key Bearer 鉴权。

payload：

- list：`{ taskId, operation: "list" }`
- create/rename：`{ taskId, shellId, name, operation: "create" | "rename" }`
- attach/status/restart/terminate：`{ taskId, shellId, operation }`
- DevBox Shell：`{ taskId: "devbox-shell", shellId: "default", workspace: "home", operation: "attach" | "restart" | "terminate" }`
- Coding Agent 临时安装 Shell：`{ taskId: "devbox-setup-<provider>", shellId: "default", workspace: "home", operation: "attach" | "restart" | "terminate" }`

安装 Shell 的 provider 白名单为 claude-code/codex/traex/pi/dsh；DSH 复用同一 owner 鉴权、
断开清理与票据规则。旧 Agent 不接受 dsh 安装 Shell，需先升级 Agent。该入口继续不产生完成通知。

省略 `shellId` 时使用 `default`，兼容旧版唯一 Shell 调用。
每个 Task 最多创建 4 个 Shell；创建、attach、重启、终止和 Task 清理按 Task 串行，
避免并发越过容量限制或在 purge 时重新创建会话。
除兼容旧版的 `default` Shell 外，attach/restart 不会隐式创建不存在的 Shell；新增
Shell 必须先显式调用 create，避免绕过容量限制或在终止后被静默重建。

`purge` / `restore` 仅供 Platform 删除 Task 的两阶段清理使用：purge 在终止后写
tombstone，阻止并发 attach；数据库删除失败时 restore 撤销 tombstone。专用
terminal API 不接受这两个内部 operation。

attach result 为
`{ ticket, taskId, expiresAt, running: true, generation }`；控制操作返回
`{ taskId, running, generation }`。

## 持久会话

每个 `taskId + shellId` 映射到一个稳定的 `tmux` session。真实 Shell 和执行中的命令由 tmux
持有；`node-pty` 只运行临时的 `tmux attach-session` 客户端。浏览器、WebSocket
或 weacon-agent 断开时只销毁 attach 客户端，不终止 Task Shell。

会话没有 idle/hard timeout，直到用户调用 restart/terminate 或 DevBox
操作系统停止 tmux。restart 终止旧 session 并在 Task worktree 创建新 session；
terminate 终止并删除 session；非默认 Shell 必须再次显式 create 才能连接。

`devbox-shell` 以 DevBox 用户 home 为 cwd，关闭弹窗或浏览器只 detach，重新打开时
继续同一 tmux 会话和历史。`devbox-setup-*` 只用于 Coding Agent 安装，浏览器连接
断开后会自动终止并删除，避免临时安装 Shell 长期残留。home workspace 只接受这两类
固定 taskId、`default` shellId 及 attach/restart/terminate，不允许浏览器自定义作用域。

一个 Task 同时只有一个 attach controller，新连接接管并关闭旧连接。ticket 绑定
metadata generation；restart/terminate 清空待消费 ticket，旧票据不能进入新
generation。重新 attach 会先回放 tmux 最近 5000 行、最多 1 MiB 的 scrollback。
会话关闭 tmux mouse mode，鼠标拖动由 xterm 用于文本框选和复制，避免拖动
被编码成终端输入并误触 tmux UI。持久 scrollback 仍由 tmux 保存；旧会话在
下次 attach 时自动覆盖该选项。浏览器滚轮通过独立 `scroll` 控制消息驱动 tmux
copy-mode，不会退化为 Shell 上下方向键输入。

metadata 保存在 `~/.weacon/task-terminals/<taskHash>.json`。session 名只使用
taskId 的 SHA-256 摘要，不把外部字符串传入 tmux target。创建或重启 Shell 前，
Agent 检测 tmux。缺失时默认提示安装。只有操作员显式设置 `WEACON_INSTALL_TMUX=1`，
且机器支持 apt-get 和 root 或免密 sudo 时，才按需安装。并发请求共享同一次安装。
终端操作只向发起者即时返回结果，不产生独立执行记录或完成通知。

## 安全边界

Task worktree 只决定初始 cwd，不构成文件系统沙箱；Shell 拥有 weacon-agent
操作系统用户的权限。浏览器不得直连 agent，Platform 把 agent ticket 包进
短期签名 gateway token，经同域 `/terminal-ws` 转发。

显式 `--ws` 设备使用同域 `/agent-channel-ws` 的终端 stream；gateway token 额外绑定
`transport:reverse-ws` 与 `agentId`。Platform 的 WS gateway 经该设备已认证连接转发，
Agent 只连接本机 `/terminal` 消费既有单次 ticket，不接受远端指定目标地址。
票据、owner 校验、Shell 容量、generation、tmux 与 detach/restart/terminate 行为不变；
断线仅关闭 attach，重连重新签票后恢复。旧 direct HTTP/SSE 设备继续使用原终端链路。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-16 | 自托管默认要求预装 tmux，自动安装需要操作员在设备侧开启。 |
| 2026-12-15 | 托管 Task 中的桌面对话不影响 Shell 票据签发，保留 owner 校验。详见[桌面对话的 Task 边界](../../ACTION.md#desktop-mounted-task)。 |
| 2026-11-12 | 将 dsh 加入 Coding Agent 安装 Shell 的固定作用域白名单，其余终端协议保持。 |
| 2026-11-08 | 仅为 reverse-ws 设备增加复用 Agent 出站连接的终端 stream，保持原 ticket 与 tmux 契约，不改变普通终端路径。 |
| 2026-09-15 | 增加 owner-scoped `devbox-shell` home 终端；浏览器断开只 detach，供 DevBox 页弹窗重新续接。 |
| 2026-08-10 | 非默认 Shell 必须显式 create；attach/restart 不再隐式创建已终止或不存在的 Shell。 |
| 2026-08-04 | 关闭 Task tmux mouse mode，恢复 xterm 原生文本框选和复制，避免拖动误触 tmux UI。 |
| 2026-08-03 | Task tmux 开启 mouse mode，滚轮与触控板滚动 scrollback 而不再转成方向键。 |
| 2026-07-27 | 创建 Shell 前自动检测并安装 tmux，并发请求复用同一安装。 |
| 2026-07-27 | 改为 Task 唯一 tmux Shell，支持永久 detach/attach、restart、terminate。 |
| 2026-07-27 | 首次增加同域 gateway、ticket、PTY WebSocket。 |


## 本地终端 Task 边界（2026-11-13）

本地终端 Task 不签发 Task Shell 票据，不通过登记元数据获得远程终端控制权。设备所有者单独使用既有 DevBox 终端的授权规则保持不变。

登记协议与只读约束见[本地终端对话接入](../../docs/guidance/local-terminal-chats.md)。本次新增类型隔离，不改变既有托管 Task 的 payload/result/callback。
