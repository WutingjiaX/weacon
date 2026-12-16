# `task-add-repo`

## 功能与契约

为已存在的 task 增加一个 managed repository worktree。payload 为
`{ taskId, name, branch, branchName }`：`branch` 是新增仓库的 base 分支，
`branchName` 是该 task 已有的工作分支名。

Agent 会刷新并解析 base，随后执行
`git worktree add -b <branchName> <task>/worktree/<name> <baseRef>`。task、repo
名称必须防路径穿越；task worktree 必须存在；目标目录或分支已存在时失败。
远端基线拉取与 [`task-create`](./task-create.md) 共用按 Git 共享目录划分的刷新队列和 ref 冲突重试规则。

成功接收立即返回 `{ started:true, taskId, repo, branchName }`。后台通过 callback
报告 `started`，最终报告 `done` 或 `failed`。`done` payload 携带
`{ taskId, repo:{name,branch}, branchName, dest, base }`。Platform 仅在收到
`done` 后把仓库写入 task 状态，并将单仓任务中尚未显式保存工作路径的历史对话固定
到原仓库，避免任务变为多仓后 cwd 含义漂移。

## 上下游依赖

- 上游：Platform task 右侧 Worktree 面板。
- 实现：`weacon-agent/src/actions/tasks.ts`，由 `src/actions/index.ts` 分发。
- 下游：文件、Git、Shell、Composer 目录和 chat turn 均从更新后的 task repos 工作。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-15 | 托管 Task 中已有桌面对话时，添加仓库仍按原权限和工作区规则执行。详见[桌面对话的 Task 边界](../../ACTION.md#desktop-mounted-task)。 |
| 2026-12-11 | 与 `task-create` 共用远端基线刷新队列，避免并发拉取更新同一个远端跟踪 ref。 |
| 2026-07-28 | 新增为已有 task 关联仓库的能力。 |


## 本地终端 Task 边界（2026-11-13）

本地终端 Task 不接受托管仓库添加；Platform 与 Agent 在副作用前拒绝该类型。原有普通 Task 的多 repo 语义保持不变。

登记协议与只读约束见[本地终端对话接入](../../docs/guidance/local-terminal-chats.md)。本次新增类型隔离，不改变既有托管 Task 的 payload/result/callback。
