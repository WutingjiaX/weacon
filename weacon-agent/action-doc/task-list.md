# `task-list`

## 功能与契约

列出 `~/.weacon/tasks` 下 task 目录以及每个 task 的 worktree repo，用于 platform 对磁盘状态做校对和兜底；task 元数据主数据仍以 platform DB 为准。

无 payload；返回 `{ tasks: [{ taskId, repos: string[] }] }`，task 与 repo 均按名称排序。目录不存在时返回 `{ tasks: [] }`，不报错。

这是只读即时状态，没有独立成功/失败结论，不接入执行记录和通知；本地 audit log 仍统一记录。

## 上下游依赖

- 上游：platform task 状态校对/兜底流程。
- 实现：`weacon-agent/src/actions/tasks.ts` 的 `taskList`，由 `src/actions/index.ts` 分发；读取 `identity.ts` 定义的 tasks 根目录。
- 下游：只提供 `task-create` 所生成磁盘目录的视图，不替代 platform DB，也不修改 chat/session 状态。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-07-13 | 新增本机 task/worktree 只读列表。 |
