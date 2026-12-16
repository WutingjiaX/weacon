# `repo-clone`

## 功能与契约

将 Git 仓库克隆到 `~/.weacon/repos/<name>`。payload 为 `{ url: string, name?: string }`：`url` 必填；`name` 默认取 URL 最后一段并去掉 `.git`。名称不可含 `/`、`\`，也不可为 `.`/`..`。成功接收后立即返回 `{ started: true, name }`，实际 clone 在后台异步排队执行；单个 agent 最多同时运行 3 个 clone。

## Callback、执行记录与通知

所有 callback 携带平台下发的同一 `actionId`，通过 `sendCallback` 发往 `POST <WEACON_URL>/api/callback`：

- `queued`：仅等待执行槽时发送 `{ name, url, position, concurrency:3 }`。
- `started`：获得执行槽并启动 Git 后发送 `{ name, url }`。
- `progress`：Git stdout/stderr 增量，约 500ms 聚合、严格有序，payload 为 `{ name, url, seq, stream:'stdout'|'stderr', text }`。
- `done`：`{ name, url, ok:true, defaultBranch:string|null }`。
- `failed`：`{ name, url, ok:false, error }`。

DevBox 按 `actionId` 把完整时间线写入本地 audit JSONL；Platform 只在
`weacon_action_dispatches` 保留一行生命周期索引，详情通过 `action-history` 实时读取，
不把 progress 明细写入 RDS。`done`/`failed` 派生一次成功/失败通知，不为 progress
产生通知。standalone 无 `WEACON_URL` 时仍写本地 audit log，但不回调平台。

每条 callback 在网络发送前进入 `~/.weacon/callback-outbox/`，使用稳定 `eventId` 重试；platform 发布/断网不会丢失终态，重复投递由 platform 唯一键消重。

开发机详情的仓库状态根据 `repo-list.busyRepos` 更新。点击「执行历史」的刷新按钮，可查看新发起的 clone 及最新时间线。

## 运行与安全约束

- 目标已存在或逻辑名与 linked repo 重复时立即拒绝，不覆盖。
- 同仓库名只有一个磁盘操作。跨进程锁位于 `~/.weacon/repo-locks/<name>.json`；锁被占用时返回 `repo operation already in progress: <name>`。
- agent 内 clone 队列固定最多 3 个并发；排队期间仍持有仓库名称锁。
- Linux 上优先通过 `ionice -c2 -n7 nice -n10 git clone` 降低 CPU 和磁盘调度优先级；缺 `ionice` 时退化为 `nice`，两者都缺失时直接运行 Git，不因可选系统工具阻断 clone。
- clone 写入 `~/.weacon/repo-cloning/<name>-<token>`，完整成功后原子 rename 到 repos，避免半成品被 `repo-list` 展示。失败、优雅退出或陈旧锁回收时清理临时目录。
- agent 收到 SIGTERM/SIGINT 时停止并等待活动 Git，避免更新后遗留孤儿进程。
- 不设总时长上限；连续 5 分钟没有 stdout/stderr 才终止，失败原因为 `repo-clone: no new git output for 5 minutes`。
- Git 子进程显式归一 `HOME`，默认 `GIT_SSH_COMMAND='ssh -o StrictHostKeyChecking=accept-new'`；可用 `WEACON_GIT_SSH_COMMAND` 覆盖以指定 key。
- 使用 argv 形式启动 Git，不让 URL 经过 shell。该 action 写磁盘且直连使用设备绑定凭据，仅限可信 LAN。

## 上下游依赖

- 上游：platform 仓库页 Add/Clone 操作，经 agent action route 下发。
- 实现：`weacon-agent/src/actions/index.ts`、`repo-runtime.ts`、`identity.ts`、`callback.ts`、`logger.ts`；依赖子机 Git/SSH。
- 下游：创建 `repo-list` 可见的仓库；为 `task-create` 提供 worktree 基仓；锁状态由 `repo-list` 消费，删除由 `repo-delete` 复用锁保护。
- 横切：platform callback registry、action trace、notifications 和 clone 通知文案。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-07-13 | 新增 clone 到 `~/.weacon/repos`。 |
| 2026-07-13 | 改为带 `actionId` 的 `started`→`done`/`failed` 异步 callback。 |
| 2026-07-13 | 归一 HOME/Git SSH 环境，支持 `WEACON_GIT_SSH_COMMAND`。 |
| 2026-07-16 | 移除固定总超时，改为连续 5 分钟无输出超时，并实时回传有序 progress。 |
| 2026-07-16 | 引入跨进程锁、独立临时目录、原子 rename、陈旧锁回收和优雅退出清理。 |
| 2026-07-16 | 完成时识别远端 symbolic HEAD 并回传 `defaultBranch`。 |
| 2026-07-17 | callback 改为本地 outbox + `eventId` 幂等投递，支持 platform 蓝绿切换期间续传。 |
| 2026-07-24 | repo 名称空间与 linked repo registry 统一，避免同名冲突。 |
| 2026-07-28 | 详细时间线改为 DevBox 本地 JSONL 唯一事实源，Platform 仅保存单行生命周期索引。 |
| 2026-07-28 | 增加并发为 3 的 clone 队列，并在 Linux 上降低 Git 的 CPU/IO 调度优先级。 |
| 2026-12-02 | 开发机详情的 clone 执行记录改为手动刷新，仓库进度继续读取 `repo-list` 的锁状态。 |

- 自托管版更新：直连请求从首次访问起校验设备绑定凭据。未绑定时返回 HTTP 401，执行记录与通知语义保持不变。
