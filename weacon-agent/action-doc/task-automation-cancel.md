# `task-automation-cancel`

取消指定 Task 当前正在执行的 `task.after_worktree_created` automation 或 retry 链路。

## 输入

```json
{ "taskId": "<task uuid>" }
```

## 行为

- 向当前 step 的整个进程组发送 `SIGTERM`，5 秒后仍未退出则发送 `SIGKILL`。
- 当前 step 结束后不再启动后续 step。
- 不删除 Task、worktree 或已创建的对话。
- 没有运行中的 automation 时幂等成功，返回 `cancelled: false`。

## 输出

```json
{ "taskId": "<task uuid>", "cancelled": true }
```


## 本地终端 Task 边界（2026-11-13）

本地终端 Task 的运行权归用户 CLI，不可通过本 action 取消其工作；Platform 与 Agent 拒绝本地 Task 目标，不向原终端进程发送信号。

登记协议与只读约束见[本地终端对话接入](../../docs/guidance/local-terminal-chats.md)。本次新增类型隔离，不改变既有托管 Task 的 payload/result/callback。

## Changelog

- 2026-12-15 托管 Task 内已有桌面对话时，取消操作仍只针对原 automation。详见[桌面对话的 Task 边界](../../ACTION.md#desktop-mounted-task)。
