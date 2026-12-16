# `repo-unlink`

## 功能与契约

解除一个 linked repo 与 Weacon 的关联。payload 为 `{ name:string }`，成功返回 `{ name, path }`。
该 action 只从 `~/.weacon/repositories.json` 删除记录，绝不删除或修改原仓库目录。clone 仓库不能
使用此 action，应继续使用 `repo-delete`。

解除关联会先持有同名 repo 锁，并通过 registry 跨进程写锁提交。已经基于该仓库创建的 task worktree 不受影响，但解除后不能
再用该 repo 创建新 task。

## 执行记录、通知与安全

这是同步、平台记 outcome 的 action。Platform 写入 `started` 与 `done`/`failed`，终态派生
“已解除关联/解除关联失败”通知。直连使用设备绑定凭据，只限可信 LAN。

## 上下游依赖

- 上游：Platform linked repo 行的“解除关联”操作。
- 实现：`weacon-agent/src/repositories/registry.ts`、`actions/index.ts`。
- 下游：解除后 `repo-list` 不再返回该项；原目录与已有 task worktree 保持不变。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-07-24 | 新增安全解除关联，并明确不删除原目录。 |

- 自托管版更新：直连请求从首次访问起校验设备绑定凭据。未绑定时返回 HTTP 401，执行记录与通知语义保持不变。
