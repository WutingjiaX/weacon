# `task-git`

## 功能与契约

只读查看 task worktree 内选中仓库的 Git 状态。仓库路径取自本机 `worktree-repos.json`，相对于 `~/.weacon/tasks/<taskId>/worktree/`，支持嵌套的 `targetPath`。没有清单的旧 Task 仅按请求的仓库名检查同名目录。已存在的清单（包括空清单）用于确定仓库映射，清单不可读时返回整批错误。路径必须位于真实 worktree 根目录内，执行 Git 前验证目标目录是自己的 Git 工作树根。查询不修改清单，也不根据磁盘上的其他仓库重新推断映射。

payload 支持以下 operation：

- `{ operation?:'summary', taskId, repos:string[], refreshRemote?:boolean }`：返回 `{ repositories:[{name,branch,ahead,behind,remoteSynced,remoteSyncing,files}] }`。查询立即使用本地远端跟踪引用计算 `HEAD` 相对 upstream 可 push / pull 的 `ahead` / `behind`。`refreshRemote` 默认为 `true`，会启动去重的后台 fetch；轮询时传 `false` 只读取状态，避免重复 fetch。`remoteSynced` 表示最近一次后台 fetch 的结果，首次查询为 `null`；`remoteSyncing` 表示 fetch 是否仍在执行。失败时仍返回基于本地缓存的计数；未配置 upstream 时计数与同步结果均为 `null`、`remoteSyncing` 为 `false`。`files` 包含工作区全部 tracked/untracked 变更的 `{path,status,additions,deletions}`，二进制文件的增减为 `null`；提交历史通过 `commits` operation 独立查询。
- `{ operation:'diff', taskId, repo, path }`：仅允许读取当前确有变更的文件，返回 `{repo,path,diff,truncated}`。diff 最多 1 MiB，超过时 `truncated:true`；未跟踪文件以 `/dev/null` 为基线。
- `{ operation:'remote-status', taskId, repos:string[] }`：仅返回后台 fetch 的 `{name,remoteSynced,remoteSyncing}` 内存状态，不执行 Git 命令，也不启动新的 fetch，供 Platform 轻量轮询使用。
- `{ operation:'status', taskId, repos:string[] }`：仅返回仓库变更路径与状态，`additions/deletions` 为 `null`，不查询分支或执行 fetch。
- `{ operation:'commits', taskId, repo, limit?:number }`：独立查询最近提交，默认 10 条，最多 50 条。

`summary`、`status` 和 `remote-status` 保留 `repositories` 中的成功结果，并在有仓库查询失败时增加 `repositoryErrors:[{name,error}]`。两组结果各自保持请求顺序，错误说明不含宿主机绝对路径。全部仓库不可用时仍返回这组错误，`repositories` 为空。无仓库请求仍仅返回空 `repositories`。`remote-status` 只核对目录与 Git 元数据并读取已有 fetch 状态，无 Git 调用。`diff` 和 `commits` 的单仓库失败仍返回 `ok:false`。请求参数不合法、清单不可读或查询进程故障仍是 action 级错误。

新版 Platform 识别可选错误列表，展示不可用的仓库及原因。实际目录恢复后刷新即可重新检查。旧 Platform 可读取成功仓库，忽略新增字段。新版 Platform 继续处理旧 Agent 的结果，逐仓库降级需要更新 Agent。建议先升级 Platform 再升级 Agent，无需升级 weacon-cli 或执行数据库迁移。

Git 命令不经过 shell，禁用交互式凭据提示；普通命令 15 秒超时，summary 的后台 fetch 单独限制在 5 秒，同一仓库同一时间最多执行一个。fetch 状态最多缓存 256 个仓库并按最近访问时间淘汰。fetch 只更新远端跟踪引用，不修改 index 或 worktree，也不阻塞 summary 响应或返回宿主机绝对路径。

## 执行隔离与负载保护

Agent 按需拉起一个常驻查询子进程，通过 IPC 等待结果；路径检查、Git 调用和结果解析均在子进程内执行，主进程不执行工作区同步文件操作。该隔离不改变 HTTP 请求等待结果的方式，不新增任务 ID、callback 或轮询协议。

- 相同参数的在途查询共用一个 Promise；status、summary、diff 对同一真实仓库目录的在途 status 共用扫描结果。完成后立即移除，不缓存完成结果，避免隐藏用户刚做的修改。
- 所有 `task-git` 的 status、diff、fetch、分支与提交命令共享 2 个执行槽和最多 64 个等待槽；这不是整台机器其他 Git 操作的限流器。队列满时返回 `ok:false` 的 busy 错误。
- 最多接收 32 个不同的在途查询，超出时立即返回 busy。每个查询从接收开始最多等待 45 秒，包含排队时间；截止由 Agent 主进程监督，避免查询子进程自身阻塞时定时器也无法执行。
- 任一查询整轮超时或查询进程异常时，清理整个查询进程并让所有在途查询返回失败；POSIX 下同时终止其进程组中的 Git/SSH 等后代进程。等待旧进程退出后，下次查询自动重新拉起，后台 fetch 内存状态从未知开始。
- Agent 优雅退出时停止查询服务并回收子进程；父进程退出或 IPC 断开时同样清理。空闲查询进程不阻止 Agent 退出。

子进程仍共享宿主机 CPU 和磁盘。隔离主线程与限制并发降低查询影响。宿主机 IO 故障仍可能影响 `/health` 的其他路径。

## 执行记录与通知

同步、只读即时查询，不进入平台执行记录，不派生通知。

## 上下游依赖

- 上游：Platform task 右侧 Git 面板及其 owner-scoped API。
- 实现：`weacon-agent/src/actions/git.ts`，由 `src/actions/index.ts` 分发；`git-query-service.ts` 管理查询进程生命周期，`git-query-worker.ts` 调用 `git-query.ts`，`git-command-scheduler.ts` 限制 Git 并发并合并 status。
- 下游：只读取 `task-create` 建立的 worktree。

## Platform 共享 Task 只读入口

Platform 共享 Task 观察者可查看状态、diff 与提交；服务端重新校验 task/agent/repo 归属，并强制 refreshRemote=false，不触发远端 fetch。

仅调整 Platform 授权与消费方式，Agent payload/result、执行记录与通知语义保持不变，无需升级 Agent。

## Changelog

| 日期 | 变更 |
| --- | --- |
| 2026-12-15 | 桌面对话不改变所属托管工作区的 Git 操作权限。详见[桌面对话的 Task 边界](../../ACTION.md#desktop-mounted-task)。 |
| 2026-12-03 | 校验登记路径与真实 Git 根目录，批量查询通过可选 `repositoryErrors` 隔离单仓库故障，兼容没有仓库清单的旧 Task。 |
| 2026-10-30 | Git 查询迁至独立进程，增加在途合并、全局 Git 并发限制、有界队列及主进程截止与异常回收；保留原 payload/result。 |
| 2026-10-14 | 共享 Task 观察者开放受限只读查询，写入及执行权限保持隔离。 |
| 2026-08-06 | summary 立即返回本地状态，远端 fetch 改为去重的后台刷新。 |
| 2026-07-28 | summary fetch 后返回相对 upstream 的 ahead / behind 提交数及同步状态。 |
| 2026-07-17 | 新增 summary 与按文件 diff。 |


## 本地终端 Task 边界（2026-11-13）

本地终端 Task 仅由登记器采集分支元数据；本 action 不因登记 cwd 而获得对用户目录的浏览权限。Platform 和 Agent 拒绝以本地 Task 为目标的托管 Git 查询。

登记协议与只读约束见[本地终端对话接入](../../docs/guidance/local-terminal-chats.md)。本次新增类型隔离，不改变既有托管 Task 的 payload/result/callback。
