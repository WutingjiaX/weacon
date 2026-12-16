# task-delete

2026-12-11 桌面终端回执损坏时通过 Platform 核实待删除 Task 的占用，继续上报其他终端退出。

2026-12-01：Task runtime 回收包含 Antigravity 准备、执行和等待问答；停止所属 ACP 进程后
再删除 Task 目录。Task 内登记与事件投影随目录清理；原生全局会话保留，本期不提供完整
原生删除生命周期。payload、callback 与通知语义保持不变。

异步删除一个 task 的本地目录。请求 payload 为 `{ taskId, name? }`，同步返回
`{ started: true }`；Agent 后台终止 Task Shell、清理 Git worktree，并递归删除
`~/.weacon/tasks/<taskId>`。最终通过 durable callback outbox 上报 `done` 或 `failed`，
Platform 收到 `done` 后删除 owner-scoped task 记录并推送平台通知。

User 历史会话引用先持久取消并清理，阻止下载中或重启后的迟到请求重建消费 Task 的资料目录。

2026-11-02：Task runtime 回收包含 dsh 准备/执行/等待交互；等待所属 runtime 退出后再释放工作区。
dsh 原生 session/附件及运行元数据位于 Task sessions 下，随 Task 删除；无新 callback/通知或 migration。


## 本地终端 Task 边界（2026-11-13）

平台删除本地 Task 只隐藏平台元数据并保留原生身份 tombstone，不下发本 action。Agent 分派前拒绝对已登记本地 Task 执行目录删除；用户 cwd、原生 session 和 Git worktree 不受影响。

登记协议与只读约束见[本地终端对话接入](../../docs/guidance/local-terminal-chats.md)。本次新增类型隔离，不改变既有托管 Task 的 payload/result/callback。

## 临时对话清理（2026-11-20）

删除接收阶段同步封禁该 Task 的临时 manifest；后台停止 Task runtime 后，再校验
开机/进程启动身份并回收持久 journal 中的临时进程组，确认退出才删除 Task 目录。
reset-temporary 在准备和最终发布前均校验工作区存在、删除/归档状态；删除期间以及
目录已经释放后拒绝临时发布，迟到重置不能重建 sessions 孤儿目录。
普通 Task、payload/result、durable done/failed callback 与原通知语义保持。
需升级 weacon-agent；Platform 的临时能力门禁先部署，weacon-cli 无变化。

Task delete 同步封禁 legacy Task 槽与所有 mainChatId 临时槽，停止各 scope journal 的残留 writer 后删除工作区。

## 桌面终端占用（2026-12-10）

接收异步删除前与桌面启动共用 Task 锁。Agent 读取私有启动回执并核对存活进程和启动代次。
可读回执只参与所属 Task 的占用检查。存在无法读取或归属不明的回执时，Agent 使用当前
设备绑定通过本地对话 API 的 `workspace-idle` 操作核对目标 Task 的平台启动记录。
确认目标空闲后接受删除。目标仍被占用、未确认退出或平台无法完成核实时，返回现有格式的失败。
桌面 Provider Home 由用户管理，工作区回收不删除其中的原生历史。
Platform 在 Task 锁内检查 launch 回执中的终端退出时间。Agent 只在核对进程退出后回报，
一条损坏的回执保留待处理，其余回执继续上报。沿用原 action 的执行记录和失败反馈，无新增 callback 或通知。
先部署支持按 Task 核实占用的 Platform，再升级 Agent。旧版 Platform 无法确认损坏回执时继续阻止删除。

## Changelog

- 2026-12-15 托管 Task 恢复原删除路径，终端占用校验和原生历史保护不变。详见[桌面对话的 Task 边界](../../ACTION.md#desktop-mounted-task)。
