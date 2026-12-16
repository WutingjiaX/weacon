# `repo-delete`

## 功能与契约

删除 `~/.weacon/repos/<name>` 下一个已管理仓库。payload 为 `{ name: string }`；只接受一级目录名，拒绝包含 `/`、`\` 或值为 `.`/`..` 的输入。成功返回 `{ name }`。仓库不存在或目标不是目录时失败，绝不删除 repos 根目录或其外部路径。

同名仓库持有活动操作锁时返回 `repo operation already in progress: <name>`，不会碰 clone 临时目录或已完成仓库。
linked repo 会明确拒绝并要求使用 `repo-unlink`，防止删除用户已有目录。该操作不可逆，UI 必须二次确认，且仅限可信 LAN。

执行记录/通知采用“同步、平台记 outcome”：platform 写 `started` 与 `done`/`failed`，终态向仓库所属人派生删除成功/失败通知。

## 上下游依赖

- 上游：platform 仓库行的 Delete 操作，输入通常来自 `repo-list`。
- 实现：`weacon-agent/src/actions/index.ts`、`repo-runtime.ts`、`identity.ts`，递归删除受根目录约束的路径。
- 下游：删除后 `repo-list` 不再返回该仓库；依赖同 `repo-clone` 的跨进程锁防并发破坏。
- 横切：platform `recordActionOutcome`、action trace、notifications 和 repo-delete 通知文案。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-07-14 | 新增受路径约束的仓库递归删除，并接入同步 outcome 和通知。 |
| 2026-07-16 | 删除前检查活动仓库锁，避免与 clone 并发。 |
| 2026-07-24 | 拒绝删除 linked repo，关联仓库只能安全解除关联。 |
