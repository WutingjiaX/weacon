# `task-automation-retry`

重跑指定 Task 的一个或一组 `task.after_worktree_created` automation step，并按任务内所有
step 的最新本地执行记录重新汇总 setup 终态。

## 输入

单步：

```json
{ "taskId": "<task uuid>", "executionKey": "<repo>:<automation>.<step>" }
```

整组：

```json
{
  "taskId": "<task uuid>",
  "executionKeys": [
    "<repo>:<automation>.<step-a>",
    "<repo>:<automation>.<step-b>"
  ]
}
```

`executionKey` 必须仍存在于任务创建时固化的 automation 快照中。已有 setup 或 retry
正在运行时拒绝重复启动。

## 行为

- 按 `executionKeys` 顺序执行步骤；命令、cwd、超时和 blocking 属性重新取自任务快照，
  不接受调用方覆盖。
- 每次执行继续写入 `executions/automations/<runId>/`，Script Tab 展示各 step 最新一次结果。
- retry 链结束后读取所有已解析 step 的最新记录：
  - 全部为 `succeeded`：回报 `done` + `setupStatus: "succeeded"`。
  - 只有非阻塞 step 未成功：回报 `done` + `setupStatus: "warning"`。
  - 任一阻塞 step 未成功：回报 `failed` + `setupStatus: "failed"`。
- Platform 用该终态更新 `weacon_tasks`；全部成功时清除 `setup_error`、恢复任务为 `ready`，
  因初始化失败而阻塞的首轮对话随即可以创建。
- Codex 插件 Agent 派发将暂存用户输入留在原 Task，setup 重试通过后唤醒同一个 Chat 的首轮队列。
- 用户 Bot 群初始化失败卡片复用本 action，按任务快照顺序重跑未成功步骤，保留原 Task、
  DevBox、已完成步骤和 worktree。Platform 和飞书重试入口均在派发前登记当前 action；
  task lifecycle 与原消息卡片都拒绝旧轮次 callback。该消费逻辑依赖 Platform migration 059，
  不增加 Agent payload/callback 字段。
- 群 Task 的平台重试入口先持久化 action ID、完整 payload 和待派发状态再返回；worker
  通过租约领取，派发前失败可恢复或回到可重试失败态，不提前标记为 dispatched。
  该平台操作独立于 Bot 的入站长连接，Bot 停用/断连时仍可执行。卡片按钮携带每次更新的
  revision，保持新一轮重试可点击，并继续拒绝旧卡片的重复提交。

## 输出

Action 立即确认后台执行已启动：

```json
{
  "started": true,
  "taskId": "<task uuid>",
  "executionKeys": ["<repo>:<automation>.<step>"],
  "steps": []
}
```

## Callback、执行记录与通知

- 持久 callback：`setup-step-started`、`setup-step-finished`、`done`、`failed`、`cancelled`。
- 临时 callback：`setup-step-output`，仅用于实时日志。
- automation 的完整状态和日志以 DevBox 本地文件为准，不把逐步 timeline 持久化到 Platform。
- 终态 callback 负责维护任务 setup lifecycle；Platform 写入失败时返回非 2xx，Agent outbox
  使用同一 `eventId` 自动重投，避免任务永久停留在旧状态。
- retry 不单独派生铃铛通知，Script Tab 与任务状态提供操作反馈。
- 群初始化重试继续更新原卡片。个人 User Bot 新卡片在 Bot 所有者的私聊中更新，原群绑定与 Task 不变。

## 安全约束

- `taskId`、repo 与 cwd 均通过既有任务目录解析和边界校验。
- 不执行调用方传入的任意命令，只执行任务快照中的已解析 step。
- 当前 `/action` 框架鉴权边界不变，仅适用于可信网络。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-15 | 同一托管 Task 存在桌面对话时仍可按原条件重试 setup。详见[桌面对话的 Task 边界](../../ACTION.md#desktop-mounted-task)。 |
| 2026-12-15 | 个人 User Bot 的群初始化脚本重试沿用所有者私聊卡片。历史卡片保留原投递目标，Agent 协议不变。 |
| 2026-12-10 | setup 重试终态可恢复 Codex 插件 Agent 派发待发送的首轮。 |
| 2026-10-22 | Platform 群初始化卡片接入脚本阶段重试，并与平台入口共享 action 隔离及单卡片生命周期；Agent 协议不变。 |
| 2026-07-31 | retry 完成后汇总所有 step 最新状态，并可靠回写任务 setup 终态、解除成功任务的对话门禁。 |


## 本地终端 Task 边界（2026-11-13）

本地终端 Task 没有托管 setup lifecycle，不能重试 automation；Platform 与 Agent 在运行前拒绝，不生成脚本执行记录或完成通知。

登记协议与只读约束见[本地终端对话接入](../../docs/guidance/local-terminal-chats.md)。本次新增类型隔离，不改变既有托管 Task 的 payload/result/callback。
